"""Line history: brings the bot's saved line checks to this computer and keeps them in one database.

  python src/py/line_history.py sync                                 download, check, back up, load, then clear old copies on the server
  python src/py/line_history.py status
  python src/py/line_history.py show "2026-12-23 15:05" "Haliburton"  the lines saved at that moment, Pacific time

It never asks PropLine for anything. The downloaded files are the record; the database is built from them and can be remade.
A file is cleared from the server only 14 days after it was checked and backed up here, and only while both copies still match it.
The lines belong to PropLine's customers, so they stay in a private folder outside this repository.
"""

import gzip
import hashlib
import io
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tarfile
from contextlib import closing, contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[2]
PACIFIC = ZoneInfo('America/Los_Angeles')
KEEP = timedelta(days=14)
NAME = re.compile(r'(\d{8})/\1T\d{6}Z\.jsonl\.gz')  # The only names ever read, written or cleared
BATCH = 100
WAIT = 150  # Seconds a second sync waits for the first

SCHEMA = '''
create table if not exists files(name text primary key, sha256 text not null, bytes integer not null, verified_at text not null, cleared_at text);
create table if not exists loaded(name text primary key);
create table if not exists looks(event text, at text, tip text, home text, away text, seen text, cover text, primary key(event, at)) without rowid;
create table if not exists players(id text primary key, name text) without rowid;
create table if not exists slots(id integer primary key, event text, book text, market text, player text, team text, kind text, number real,
                                 unique(event, book, market, player, team, kind, number));
create table if not exists changes(slot integer, at text, status text check (status in ('listed', 'gone', 'not saved')), value text,
                                   primary key(slot, at)) without rowid;
'''
# status: 'listed' has the prices in value. 'gone' means we looked and it was not there.
# 'not saved' means the bot stopped keeping that number, so nothing is known about it from then on.


class Problem(Exception):
    pass


def settings():
    """Environment first, then the project's .env."""
    found = {}
    if (ROOT / '.env').exists():
        for line in (ROOT / '.env').read_text('utf-8').splitlines():
            key, sep, value = line.partition('=')
            if sep and key.strip().startswith('LINES_'):
                found[key.strip()] = value.strip().strip('"\'')
    found |= {k: v for k, v in os.environ.items() if k.startswith('LINES_')}
    found = {k: os.path.expanduser(v) for k, v in found.items()}
    home = Path(found.get('LINES_HOME') or Path.home() / 'Documents' / 'NBA Line History')
    return dict(host=found.get('LINES_SSH_HOST'), key=Path(found.get('LINES_SSH_KEY') or Path.home() / '.ssh' / 'linegap_railway'),
                known=Path(found.get('LINES_SSH_KNOWN_HOSTS') or Path.home() / '.ssh' / 'linegap_known_hosts'),
                folder=found.get('LINES_REMOTE') or '/data/lines', home=home, backup=Path(found.get('LINES_BACKUP') or home / 'backup'))


class Server:
    """The bot's disk, over SSH with this tool's own key. No web address is involved."""

    def __init__(self, host, key, known, folder):
        if not host:
            raise Problem('LINES_SSH_HOST is not set in .env')
        if not re.fullmatch(r'/[\w/.-]+', folder):
            raise Problem(f'{folder} is not a folder name this tool accepts')
        if ' ' in str(known):
            raise Problem('LINES_SSH_KNOWN_HOSTS cannot have a space in its path')  # ssh would read it as two files
        self.folder = folder
        # The server's own key must match the one saved at setup, so nothing else can stand in for it
        self.ssh = [shutil.which('ssh') or 'ssh', '-i', str(key), '-o', 'IdentitiesOnly=yes', '-o', f'UserKnownHostsFile={known.as_posix()}',
                    '-o', 'StrictHostKeyChecking=yes', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20', host]

    def run(self, command, names=()):
        done = subprocess.run([*self.ssh, command], input=''.join(f'{n}\n' for n in names).encode(), capture_output=True, timeout=600,
                              creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        if done.returncode:
            raise Problem(f'The server did not answer as expected: {done.stderr.decode(errors="replace").strip()[-300:] or done.returncode}')
        return done.stdout

    def manifest(self):
        """{name: sha256} for every finished file."""
        out = self.run(f'if [ -d {self.folder} ]; then cd {self.folder} && find . -type f -name "*.jsonl.gz" -exec sha256sum {{}} +; fi').decode()
        rows = (line.split('  ./', 1) for line in out.splitlines() if '  ./' in line)
        return {name: sha for sha, name in rows if NAME.fullmatch(name)}

    def fetch(self, names):
        """{name: bytes}. Read in memory, so nothing in the download can choose where it is written."""
        with tarfile.open(fileobj=io.BytesIO(self.run(f'cd {self.folder} && tar cf - -T -', names))) as tar:
            return {m.name: tar.extractfile(m).read() for m in tar if m.isfile() and m.name in set(names)}

    def clear(self, names):
        self.run(f'cd {self.folder} && xargs -r rm -f --', names)


def read(body):
    """(what the check covered, its games) from one file. Raises Problem unless the file is whole."""
    try:
        head, *games, end = (json.loads(line) for line in gzip.decompress(body).decode('utf-8').splitlines())
    except (OSError, EOFError, ValueError) as error:
        raise Problem(f'damaged: {error}') from None
    if head.get('version') != 1 or end.get('end') is not True or end.get('games') != len(games):
        raise Problem('not a whole file')
    return head, games


sha = lambda body: hashlib.sha256(body).hexdigest()
matches = lambda path, want: path.exists() and sha(path.read_bytes()) == want


def write(path, body):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + '.tmp')
    temporary.write_bytes(body)
    temporary.replace(path)


def connect(home):
    home.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(home / 'lines.sqlite', timeout=30)
    db.executescript(SCHEMA)
    return db


@contextmanager
def one_at_a_time(home, wait=WAIT):
    """Holds a lock while syncing, so two runs never write the same files. The system lets go of it if a run is stopped."""
    home.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(home / 'sync.lock', timeout=wait, isolation_level=None)) as lock:
        try:
            lock.execute('begin exclusive')
        except sqlite3.OperationalError as error:
            if 'locked' not in str(error):
                raise
            raise Problem('another sync is still running') from None
        yield


def slots_of(game):
    """{(book, market, player, team, kind, number): prices} for one game.

    PrizePicks lines are kept by type and main lines whole, because a check always covers all of them.
    Other lines get a slot per number, because the bot keeps only some numbers.
    """
    out = {}
    for book in game['bookmakers']:
        for market in book['markets']:
            for o in market['outcomes']:
                kind = o.get('dfs_odds_type') or 'standard' if book['key'] == 'prizepicks' else market.get('line_type') or 'main'
                number = None if book['key'] == 'prizepicks' or kind == 'main' else o.get('point')
                key = book['key'], market['key'], o.get('player_id') or '', market.get('team') or '', kind, number
                price = [o.get('name'), o.get('point'), o.get('price'), bool(market.get('suspended_at')), o.get('payout_multiplier')]
                out.setdefault(key, []).append(price)
    return {k: json.dumps(sorted(v, key=json.dumps), separators=(',', ':')) for k, v in out.items()}


def numbers_kept(game):
    """{(player, market): numbers} the bot kept other lines at in this check."""
    out = {}
    for book in game['bookmakers']:
        if book['key'] == 'prizepicks':
            for market in book['markets']:
                for o in market['outcomes']:
                    if o.get('dfs_odds_type') == 'standard':
                        out.setdefault((o.get('player_id'), market['key']), set()).add(o['point'])
    for key, points in (game.get('extra_numbers') or {}).items():
        out.setdefault(tuple(key.split('|')), set()).update(points)
    return out


def state(db, event, at):
    """{slot key: (slot id, status, prices, since)} at one moment."""
    return {(b, m, p, t, k, n): (i, s, v, since) for i, b, m, p, t, k, n, s, v, since in db.execute(
        '''select s.id,s.book,s.market,s.player,s.team,s.kind,s.number,c.status,c.value,max(c.at) from slots s join changes c on c.slot=s.id
           where s.event=? and c.at<=? group by s.id''', (event, at))}


def load(db, name, body):
    """Adds one check. Only what changed since the last check is stored."""
    head, games = read(body)
    at = head['at']
    for game in games:
        event, seen = str(game['id']), {}
        for book in game['bookmakers']:
            times = [o['last_seen_at'] for m in book['markets'] for o in m['outcomes'] if o.get('last_seen_at')]
            if times:
                seen[book['key']] = max(times)
            db.executemany('insert or ignore into players values(?,?)', {(o['player_id'], o.get('description')) for m in book['markets'] for o in m['outcomes'] if o.get('player_id')})
        before, now, kept = state(db, event, at), slots_of(game), numbers_kept(game)
        db.execute('insert or replace into looks values(?,?,?,?,?,?,?)', (event, at, game['commence_time'], game['home_team'], game['away_team'],
                   json.dumps(seen), json.dumps(head['cover'])))
        new = {k: ('listed', v) for k, v in now.items()}
        for key, (_, status, _, _) in before.items():
            _, market, player, _, _, number = key
            if key not in now:
                looked = number is None or number in kept.get((player, market), ())
                new[key] = ('gone' if looked else 'not saved', None)
        for key, value in new.items():
            old = before.get(key)
            if old and (old[1], old[2]) == value:
                continue
            slot = old[0] if old else db.execute('insert into slots(event,book,market,player,team,kind,number) values(?,?,?,?,?,?,?)', (event, *key)).lastrowid
            db.execute('insert into changes values(?,?,?,?)', (slot, at, *value))
    db.execute('insert into loaded values(?)', (name,))


def saved_copy(name, home, backup):
    """The file from this computer: the main copy, or the backup when the main one is damaged."""
    for folder in (home / 'raw', backup):
        try:
            body = (folder / name).read_bytes()
            read(body)
            return body
        except (OSError, Problem):
            continue
    raise Problem('both copies on this computer are damaged')


def load_new(db, home, backup):
    """Loads checked files not loaded yet, oldest first. A file older than the newest one loaded means starting the database over."""
    # From the files themselves, so a lost database is remade even after the server's copies were cleared
    names = sorted({n for folder in (home / 'raw', backup) for p in folder.glob('*/*.jsonl.gz') if NAME.fullmatch(n := p.relative_to(folder).as_posix())})
    done = {n for n, in db.execute('select name from loaded')}
    todo = [n for n in names if n not in done]
    if todo and done and todo[0] < max(done):
        with db:
            for table in ('loaded', 'looks', 'slots', 'changes'):
                db.execute(f'delete from {table}')
        todo = names
    for name in todo:
        with db:
            load(db, name, saved_copy(name, home, backup))
    return len(todo)


def sync(server, home, backup, now=None, say=print, wait=WAIT):
    with one_at_a_time(home, wait):
        return sync_now(server, home, backup, now, say)


def sync_now(server, home, backup, now, say):
    now = now or datetime.now(timezone.utc)
    there = server.manifest()
    with closing(connect(home)) as db:
        known = {n: (s, datetime.fromisoformat(v)) for n, s, v in db.execute('select name,sha256,verified_at from files')}
        # A copy that no longer matches is downloaded again while the server still has it
        want = [n for n in sorted(there) if n not in known or not matches(home / 'raw' / n, there[n]) or not matches(backup / n, there[n])]
        got = bad = 0
        for i in range(0, len(want), BATCH):
            bodies = server.fetch(want[i:i + BATCH])
            for name in want[i:i + BATCH]:
                body = bodies.get(name)
                try:
                    if body is None or sha(body) != there[name]:
                        raise Problem('the download does not match the server')
                    read(body)
                    for folder in (home / 'raw', backup):
                        write(folder / name, body)
                        if not matches(folder / name, there[name]):
                            raise Problem('the copy on this computer does not match')
                except Problem as error:
                    say(f'{name}: {error}. The server keeps it.')
                    bad += 1
                    continue
                with db:  # The 14 days start again when a copy had to be replaced
                    db.execute('insert or replace into files values(?,?,?,?,null)', (name, there[name], len(body), now.isoformat()))
                known[name] = there[name], now
                got += 1
        loaded = load_new(db, home, backup)
        old = [n for n in sorted(there) if n in known and known[n][0] == there[n] and now - known[n][1] >= KEEP
               and matches(home / 'raw' / n, there[n]) and matches(backup / n, there[n])]
        for i in range(0, len(old), BATCH):
            server.clear(old[i:i + BATCH])
            with db:
                db.executemany('update files set cleared_at=? where name=?', [(now.isoformat(), n) for n in old[i:i + BATCH]])
    say(f'{got} new files, {loaded} loaded, {len(old)} cleared from the server after {KEEP.days} days.' + (f' {bad} had problems.' if bad else ''))
    return dict(new=got, loaded=loaded, cleared=len(old), bad=bad)


def local(at):
    return datetime.fromisoformat(at).astimezone(PACIFIC).strftime('%b %d %I:%M %p PT')


def status(home, say=print):
    with closing(connect(home)) as db:
        n, size, first, last = db.execute('select count(*),coalesce(sum(bytes),0),min(name),max(name) from files').fetchone()
        looks, latest = db.execute('select count(*),max(at) from looks').fetchone()
        changes = db.execute('select count(*) from changes').fetchone()[0]
    say(f'{n} checks saved ({size / 1e6:.1f} MB), {looks} game looks, {changes:,} changes.' + (f' Last check {local(latest)}.' if latest else ''))


def show(home, when, name, say=print):
    moment = datetime.fromisoformat(when)
    moment = moment if moment.tzinfo else moment.replace(tzinfo=PACIFIC)
    at = moment.astimezone(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
    with closing(connect(home)) as db:
        ids = {i: n for i, n in db.execute('select id,name from players') if n and name.lower() in n.lower()}
        for event, looked, tip, home_team, away in db.execute('select event,max(at),tip,home,away from looks where at<=? group by event', (at,)).fetchall():
            if datetime.fromisoformat(tip) <= moment:
                continue
            rows = [(k, v) for k, v in state(db, event, at).items() if k[2] in ids]
            if rows:
                say(f'\n{away} at {home_team}, checked {local(looked)}')
            for (book, market, player, _, kind, number), (_, status, value, since) in sorted(rows, key=lambda r: (r[0][2], r[0][1], r[0][0] != 'prizepicks', r[0][0], r[0][4], r[0][5] or 0)):
                prices = ', '.join(f'{side} {point:g} ({price:+g})' if price is not None else f'{side} {point:g}' for side, point, price, *_ in json.loads(value)) if value else status
                say(f'  {ids[player]} {market.removeprefix("player_")} | {book} {kind}{"" if number is None else f" {number:g}"}: {prices}, since {local(since)}')


def main(args):
    s = settings()
    if args[:1] == ['sync']:
        result = sync(Server(s['host'], s['key'], s['known'], s['folder']), s['home'], s['backup'])
        return 1 if result['bad'] else 0
    if args[:1] == ['status']:
        status(s['home'])
    elif args[:1] == ['show'] and len(args) == 3:
        show(s['home'], args[1], args[2])
    else:
        print(__doc__)
    return 0


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    try:
        sys.exit(main(sys.argv[1:]))
    except (Problem, subprocess.TimeoutExpired, OSError) as error:
        sys.exit(f'Line history: {error}')
