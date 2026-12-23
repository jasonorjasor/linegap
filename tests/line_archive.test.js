const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { gunzipSync } = require('zlib');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'linegap-lines-'));
const { createLineArchive } = require('../src/js/line_archive');
const { fetchLines, readLines } = require('../src/js/propline');
const { createPicksService, files, readJsonl } = require('../src/js/picks_service');

const NOW = Date.parse('2026-12-20T23:00:00Z');
const TIP = '2026-12-20T23:30:00Z';
const pair = (point, over, under, extra) => [['Over', over], ['Under', under]].map(([name, price]) => ({ name, point, price, player_id: 'nba:1', description: 'Test Player', ...extra }));
const market = (outcomes, extra = {}) => ({ key: 'player_rebounds', line_type: 'main', outcomes, ...extra });
const event = (extra = {}) => ({
  id: 'e1', commence_time: TIP, away_team: 'Away', home_team: 'Home', live: false,
  bookmakers: [
    { key: 'prizepicks', markets: [market(pair(8.5, 100, 100, { dfs_odds_type: 'standard' })), market(pair(6.5, 100, 100, { dfs_odds_type: 'goblin' }), { line_type: 'alternate' }), market(pair(12.5, 100, 100, { dfs_odds_type: 'demon' }), { line_type: 'alternate' })] },
    ...['draftkings', 'fanduel'].map(key => ({ key, markets: [market(pair(9.5, -110, -110)), market([...pair(8.5, -140, 110), ...pair(10.5, 120, -150)], { line_type: 'alternate' })] })),
  ],
  ...extra,
});
const response = events => async () => ({ ok: true, headers: new Map([['x-daily-remaining', '900']]), body: (async function* chunks() { yield Buffer.from(JSON.stringify(events)); }()) });
const folder = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lines-'));
const read = file => gunzipSync(fs.readFileSync(file)).toString().trim().split('\n').map(line => JSON.parse(line));
const all = dir => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => e.name);

test('a check is saved whole, with every PrizePicks line and what it covered', async () => {
  const archive = createLineArchive({ folder: folder(), free: () => 1e9 }).begin(NOW);
  const games = [event(), event({ id: 'started', commence_time: '2026-12-20T22:00:00Z' }), event({ id: 'live', live: true })];
  const { events } = await fetchLines({ key: 'k', fetchImpl: response(games), alsoAt: new Map([['nba:1|player_rebounds', new Set([10.5])]]), onGame: archive.add });
  const file = archive.finish();
  assert.match(file, /20261220[\\/]20261220T230000Z\.jsonl\.gz$/);
  const [head, game, end, ...rest] = read(file);
  assert.equal(rest.length, 0, 'started and live games are left out');
  assert.deepEqual(end, { end: true, games: 1 });
  assert.equal(head.at, '2026-12-20T23:00:00.000Z');
  assert.deepEqual(head.cover.periods, ['full']);
  assert.deepEqual(game.extra_numbers, { 'nba:1|player_rebounds': [10.5] });
  assert.deepEqual(game.bookmakers[0].markets.map(m => m.outcomes[0].dfs_odds_type), ['standard', 'goblin', 'demon']);
  assert.deepEqual(game.bookmakers[1].markets[1].outcomes.map(o => o.point), [8.5, 8.5, 10.5, 10.5]);
  // The picks see exactly what they saw before
  const plain = await fetchLines({ key: 'k', fetchImpl: response(games), alsoAt: new Map([['nba:1|player_rebounds', new Set([10.5])]]) });
  assert.deepEqual(events, plain.events);
  assert.deepEqual(readLines(events, NOW), readLines(plain.events, NOW));
});

test('saving stops before the disk fills, says so once, and starts again when there is room', () => {
  const dir = folder();
  const said = [];
  let space = 1e9;
  const save = (archive, time) => { const check = archive.begin(time); check.add(event()); return check.finish(); };
  const small = createLineArchive({ folder: dir, maxBytes: 100, free: () => space, log: line => said.push(line) });
  assert.equal(save(small, NOW), null);
  assert.equal(save(small, NOW + 1000), null);
  assert.equal(said.length, 1);
  assert.match(said[0], /Picks carry on as normal/);
  const archive = createLineArchive({ folder: dir, free: () => space, log: line => said.push(line) });
  space = 1000;
  assert.equal(save(archive, NOW), null);
  assert.match(said[1], /nearly full/);
  assert.deepEqual(all(dir), []);
  space = 1e9;
  assert.ok(save(archive, NOW));
  assert.deepEqual(all(dir), ['20261220T230000Z.jsonl.gz']);
});

async function run(lineArchive, fetchLinesImpl) {
  for (const file of [files.picks, files.grades, files.closes, files.state]) fs.rmSync(file, { force: true });
  const posted = [];
  const service = createPicksService({
    key: 'k', now: () => NOW, log: () => {}, context: async () => null, posts: { picks: async (kind, picks) => { posted.push(picks.length); }, recap: async () => {} }, lineArchive,
    fetchLinesImpl: fetchLinesImpl || (options => fetchLines({ ...options, fetchImpl: response([event()]) })),
    fetchLineupsImpl: async () => ({ data: {}, remaining: 899 }), fetchInjuriesImpl: async () => ({ data: {}, remaining: 898 }), grade: async () => [],
  });
  const result = await service.tick();
  return { result, posted, saved: readJsonl(files.picks) };
}

test('picks are the same with saving on, off, or failing in every way', async () => {
  const off = await run(null);
  assert.equal(off.saved.filter(r => r.kind === 'pick').length, 1);
  assert.equal(off.posted.length, 1);
  const dir = folder();
  assert.deepEqual(await run(createLineArchive({ folder: dir, free: () => 1e9 })), off);
  assert.equal(all(dir).length, 1);
  const blocked = path.join(folder(), 'file');
  fs.writeFileSync(blocked, 'not a folder');
  const said = [];
  assert.deepEqual(await run(createLineArchive({ folder: path.join(blocked, 'lines'), log: line => said.push(line) })), off);
  assert.match(said[0], /could not be saved/);
  assert.deepEqual(await run(createLineArchive({ folder: folder(), log: () => {}, free: () => { throw new Error('no disk'); } })), off);
  assert.deepEqual(await run({ begin: () => ({ add() { throw new Error('broken'); }, finish: () => null }) }), off);
});

test('a response that breaks off saves nothing', async () => {
  const dir = folder();
  const cut = JSON.stringify([event(), event({ id: 'e2' })]).slice(0, -40);
  const { result } = await run(createLineArchive({ folder: dir, free: () => 1e9 }), options => fetchLines({
    ...options, fetchImpl: async () => ({ ok: true, headers: new Map(), body: (async function* chunks() { yield Buffer.from(cut); }()) }),
  }));
  assert.match(result.error, /incomplete/);
  assert.deepEqual(all(dir), []);
});
