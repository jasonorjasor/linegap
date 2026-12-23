import gzip
import json
import sys
import tempfile
import unittest
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src' / 'py'))
import line_history as lines

DAY = datetime(2026, 12, 23, tzinfo=timezone.utc)


def side(point, price, **extra):
    return dict(name='Over', point=point, price=price, player_id='nba:1', description='Test Player', **extra)


def check(at, standard=8.5, goblin=6.5, alternates=(8.5,), extra=None, books=('draftkings',), event='e1', end=True):
    market = lambda kind, outcomes: dict(key='player_rebounds', line_type=kind, outcomes=outcomes)
    pp = [market('main', [side(standard, 100, dfs_odds_type='standard')])] if standard else []
    if goblin:
        pp.append(market('alternate', [side(goblin, 100, dfs_odds_type='goblin')]))
    game = dict(id=event, commence_time='2026-12-23T23:30:00Z', home_team='Home', away_team='Away', extra_numbers=extra or {}, bookmakers=[
        dict(key='prizepicks', markets=pp),
        *(dict(key=b, markets=[market('main', [side(9.5, -110)]), market('alternate', [side(p, -140) for p in alternates])]) for b in books)])
    rows = [dict(version=1, at=f'2026-12-23T{at}:00.000Z', cover=dict(periods=['full'])), game] + ([dict(end=True, games=1)] if end else [])
    return f'20261223/20261223T{at.replace(":", "")}00Z.jsonl.gz', b''.join(gzip.compress(json.dumps(r).encode() + b'\n') for r in rows)


class FakeServer:
    def __init__(self, *files):
        self.files, self.cleared, self.spoil = dict(files), [], {}

    def manifest(self):
        return {n: lines.sha(b) for n, b in self.files.items()}

    def fetch(self, names):
        self.asked = list(names)
        return {n: self.spoil.get(n, self.files[n]) for n in names}

    def clear(self, names):
        self.cleared += names
        for n in names:
            del self.files[n]


class LineHistory(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home, self.backup = Path(folder.name) / 'home', Path(folder.name) / 'backup'

    def sync(self, server, days=0):
        self.said = []
        return lines.sync(server, self.home, self.backup, now=DAY + timedelta(days=days), say=self.said.append)

    def at(self, when, **want):
        with closing(lines.connect(self.home)) as db:
            found = lines.state(db, 'e1', f'2026-12-23T{when}:00.000Z')
        return {(k[0], k[4], k[5]): v[1] for k, v in found.items()}

    def test_files_are_checked_backed_up_and_loaded_once(self):
        server = FakeServer(check('15:05'), check('15:35'))
        self.assertEqual(self.sync(server), dict(new=2, loaded=2, cleared=0, bad=0))
        for name, body in server.files.items():
            self.assertEqual((self.home / 'raw' / name).read_bytes(), body)
            self.assertEqual((self.backup / name).read_bytes(), body)
        self.assertEqual(self.sync(server), dict(new=0, loaded=0, cleared=0, bad=0))

    def test_the_server_keeps_files_for_14_days_after_the_backup(self):
        server = FakeServer(check('15:05'))
        self.sync(server)
        self.assertEqual(self.sync(server, days=13)['cleared'], 0)
        self.assertEqual(self.sync(server, days=14)['cleared'], 1)
        self.assertEqual(server.files, {})
        self.assertEqual(self.sync(server, days=15), dict(new=0, loaded=0, cleared=0, bad=0))

    def test_a_lost_or_damaged_copy_is_replaced_and_its_14_days_start_again(self):
        name, body = check('15:05')
        server = FakeServer((name, body))
        self.sync(server)
        (self.backup / name).write_bytes(b'damaged')
        self.assertEqual(self.sync(server, days=20), dict(new=1, loaded=0, cleared=0, bad=0))
        self.assertEqual((self.backup / name).read_bytes(), body)
        self.assertEqual(self.sync(server, days=33)['cleared'], 0)
        self.assertEqual(self.sync(server, days=34)['cleared'], 1)

    def test_a_bad_download_is_refused_and_tried_again(self):
        name, body = check('15:05')
        server = FakeServer((name, body))
        server.spoil[name] = body[:-20]
        self.assertEqual(self.sync(server), dict(new=0, loaded=0, cleared=0, bad=1))
        self.assertFalse((self.home / 'raw' / name).exists())
        server.spoil = {}
        self.assertEqual(self.sync(server)['new'], 1)

    def test_a_file_that_is_not_whole_is_never_loaded_or_cleared(self):
        server = FakeServer(check('15:05', end=False))
        self.assertEqual(self.sync(server)['bad'], 1)
        self.assertEqual(self.sync(server, days=30)['cleared'], 0)

    def test_gone_and_not_saved_are_told_apart(self):
        self.sync(FakeServer(
            check('15:05', alternates=(8.5,)),
            check('15:35', standard=7.5, goblin=None, alternates=(7.5,)),  # PrizePicks moved, so 8.5 is no longer kept
            check('16:05', standard=7.5, goblin=None, alternates=()),  # 7.5 was looked for and is not there
            check('16:35', standard=7.5, goblin=None, alternates=(), extra={'nba:1|player_rebounds': [8.5]}, books=())))
        self.assertEqual(self.at('15:10')['draftkings', 'alternate', 8.5], 'listed')
        after = self.at('15:40')
        self.assertEqual((after['draftkings', 'alternate', 8.5], after['draftkings', 'alternate', 7.5], after['prizepicks', 'goblin', None]), ('not saved', 'listed', 'gone'))
        self.assertEqual(self.at('16:10')['draftkings', 'alternate', 7.5], 'gone')
        last = self.at('16:40')
        self.assertEqual((last['draftkings', 'alternate', 8.5], last['draftkings', 'main', None], last['prizepicks', 'standard', None]), ('gone', 'gone', 'listed'))
        self.assertEqual(self.at('15:00'), {})

    def test_only_changes_are_stored(self):
        self.sync(FakeServer(check('15:05'), check('15:35'), check('16:05')))
        with closing(lines.connect(self.home)) as db:
            self.assertEqual(db.execute('select count(*) from changes').fetchone()[0], 4)
            self.assertEqual(db.execute('select count(*) from looks').fetchone()[0], 3)

    def test_a_late_file_gives_the_same_database(self):
        files = [check('15:05'), check('15:35', standard=7.5, alternates=(7.5,)), check('16:05')]

        def dump():
            with closing(lines.connect(self.home)) as db:
                return [db.execute(q).fetchall() for q in (
                    'select s.book,s.kind,s.number,c.at,c.status,c.value from changes c join slots s on s.id=c.slot order by 1,2,3,4', 'select event,at from looks')]

        self.sync(FakeServer(files[0], files[2]))
        self.assertEqual(self.sync(FakeServer(*files))['loaded'], 3)
        late = dump()
        self.home = self.home.with_name('fresh')
        self.sync(FakeServer(*files))
        self.assertEqual(late, dump())

    def test_a_lost_database_is_remade_after_the_server_was_cleared(self):
        server = FakeServer(check('15:05'), check('15:35', standard=7.5))
        self.sync(server)
        self.sync(server, days=14)
        self.assertEqual(server.files, {})
        before = self.at('16:00')
        (self.home / 'lines.sqlite').unlink()
        next((self.home / 'raw').rglob('*.gz')).write_bytes(b'damaged')  # The backup covers this one
        self.assertEqual(self.sync(server)['loaded'], 2)
        self.assertEqual(self.at('16:00'), before)

    def test_a_second_sync_waits_for_the_first(self):
        server = FakeServer(check('15:05'))
        with lines.one_at_a_time(self.home):
            with self.assertRaisesRegex(lines.Problem, 'still running'):
                lines.sync(server, self.home, self.backup, now=DAY, say=print, wait=0.1)
        self.assertEqual(self.sync(server)['new'], 1)

    def test_only_expected_names_are_used(self):
        server = lines.Server('id@host', Path('k'), Path('h'), '/data/lines')
        good = 'a' * 64 + '  ./20261223/20261223T150500Z.jsonl.gz\n'
        server.run = lambda command, names=(): (good + 'b' * 64 + '  ./../picks/picks.jsonl\n' + 'c' * 64 + '  ./20261223/x; rm -rf ..jsonl.gz\n').encode()
        self.assertEqual(server.manifest(), {'20261223/20261223T150500Z.jsonl.gz': 'a' * 64})
        with self.assertRaises(lines.Problem):
            lines.Server('id@host', Path('k'), Path('h'), '/data; rm')
        with self.assertRaises(lines.Problem):
            lines.Server(None, Path('k'), Path('h'), '/data/lines')


if __name__ == '__main__':
    unittest.main()
