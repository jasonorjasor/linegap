// The look before every tip time: one request each, none when a check is already planned, and no effect on picks or closing looks.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-tips-'));
const { createPicksService, files, nextClose, nextRun, readJsonl, shouldPull } = require('../src/js/picks_service');

const at = text => Date.parse(`${text}-08:00`); // Pacific
const DAY = '2026-12-23T';
const game = (tip, bookmakers = []) => ({ id: `g${tip}`, commence_time: new Date(at(tip)).toISOString(), live: false, bookmakers });
const local = time => new Date(time - 8 * 3600000).toISOString().slice(11, 16);
const state = () => JSON.parse(fs.readFileSync(files.state, 'utf8'));

beforeEach(() => fs.rmSync(path.dirname(files.state), { recursive: true, force: true }));

/** Runs the real scheduler and service from one time to another with a pretend clock. Returns the time of every odds request. */
async function run({ from, to, games, saving = true, fail = () => false, remaining = 900, before = {}, posts = null, log = () => {} }) {
  let time = at(from);
  const asked = [];
  const service = createPicksService({
    key: 'k', now: () => time, log, posts, grade: async () => [], context: async () => null,
    fetchLineupsImpl: async () => ({ data: null, remaining }), fetchInjuriesImpl: async () => ({ data: null, remaining }),
    lineArchive: saving ? { begin: () => ({ add() {}, finish() {} }) } : null,
    fetchLinesImpl: async () => {
      asked.push(local(time));
      if (fail(local(time))) throw new Error('down');
      return { events: games.filter(g => Date.parse(g.commence_time) > time), remaining };
    },
  });
  fs.mkdirSync(path.dirname(files.state), { recursive: true });
  fs.writeFileSync(files.state, JSON.stringify(before));
  while (true) {
    const next = nextRun(fs.existsSync(files.state) ? state() : {}, time);
    if (next.at > at(to)) return asked;
    time = Math.max(next.at, time + 1000);
    await service.tick({ regular: next.regular });
  }
}

test('every tip time gets one look shortly before it, with nothing locked', async () => {
  const games = ['16:00', '16:00', '16:30', '17:00', '18:00', '19:30'].map(t => game(`${DAY}${t}:00`));
  const asked = await run({ from: `${DAY}15:00:00`, to: `${DAY}19:45:00`, games });
  const extra = asked.filter(t => !/:(05|35)$/.test(t));
  assert.deepEqual(extra, ['15:50', '16:20', '16:50', '17:50', '19:20']); // Two 4:00 games share one
  assert.equal(readJsonl(files.picks).length, 0);
  assert.equal(readJsonl(files.closes).length, 0);
});

test('a tip that already has a :05 or :35 check 5 to 15 minutes before it gets no extra request', async () => {
  for (const [tip, extra] of [['16:10', []], ['16:15', []], ['16:20', []], ['16:40', []], ['16:45', []], ['16:25', ['16:15']], ['16:09', ['15:59']]]) {
    const asked = await run({ from: `${DAY}15:30:00`, to: `${DAY}16:50:00`, games: [game(`${DAY}${tip}:00`)] });
    assert.deepEqual(asked.filter(t => !/:(05|35)$/.test(t)), extra, tip);
  }
});

test('a failed look is tried once more 5 minutes before tip', async () => {
  const games = [game(`${DAY}16:00:00`)];
  assert.deepEqual(await run({ from: `${DAY}15:30:00`, to: `${DAY}16:00:00`, games, fail: t => t === '15:50' }), ['15:35', '15:50', '15:55']);
  assert.deepEqual(await run({ from: `${DAY}15:30:00`, to: `${DAY}16:00:00`, games, fail: t => t >= '15:50' }), ['15:35', '15:50', '15:55']);
});

test('a bot that restarts at 8 minutes before tip still gets its look', async () => {
  const before = { tips: [new Date(at(`${DAY}16:00:00`)).toISOString()], lastPull: new Date(at(`${DAY}15:35:00`)).toISOString() };
  assert.deepEqual(await run({ from: `${DAY}15:52:00`, to: `${DAY}16:00:00`, games: [game(`${DAY}16:00:00`)], before }), ['15:55']);
});

test('late and early tips are looked at outside the usual hours, and the 300 stop still holds', async () => {
  const late = [game(`${DAY}21:30:00`)];
  assert.deepEqual(await run({ from: `${DAY}20:30:00`, to: `${DAY}21:30:00`, games: late }), ['20:35', '21:20']);
  const early = [game('2026-12-24T06:30:00')];
  assert.deepEqual(await run({ from: `${DAY}20:30:00`, to: '2026-12-24T06:30:00', games: early }), ['20:35', '06:20']);
  assert.deepEqual(await run({ from: `${DAY}20:30:00`, to: `${DAY}21:30:00`, games: late, remaining: 300 }), ['20:35']);
  assert.equal(shouldPull({ remaining: 300, remainingDay: '2026-12-24' }, at(`${DAY}21:20:00`), { beforeTip: true }).pull, false);
  assert.equal(shouldPull({}, at(`${DAY}21:20:00`)).pull, false, 'other checks keep their hours');
});

test('no extra requests where lines are not being saved', async () => {
  assert.deepEqual(await run({ from: `${DAY}15:30:00`, to: `${DAY}16:00:00`, games: [game(`${DAY}16:00:00`)], saving: false }), ['15:35']);
});

test("another tip's look leaves a locked game's closing look to its own time", async () => {
  const tip = new Date(at(`${DAY}16:03:00`)).toISOString();
  const pick = { id: 'p1', eventId: `g${DAY}16:03:00`, playerId: '1', stat: 'Points', line: 20.5, side: 'More', sideChance: 0.55, booksLine: 21.5, tip, day: '2026-12-23', kind: 'gap' };
  const before = { pending: { [pick.eventId]: { tip, closeAt: new Date(at(`${DAY}15:53:00`)).toISOString() } }, tips: [new Date(at(`${DAY}16:00:00`)).toISOString(), tip],
    lastPull: new Date(at(`${DAY}15:35:00`)).toISOString(), lockedEvents: [] };
  fs.mkdirSync(path.dirname(files.picks), { recursive: true });
  fs.writeFileSync(files.picks, `${JSON.stringify(pick)}\n`);
  assert.equal(nextClose(before, at(`${DAY}15:40:00`)), at(`${DAY}15:50:00`));
  const asked = await run({ from: `${DAY}15:40:00`, to: `${DAY}16:03:00`, games: [game(`${DAY}16:00:00`), game(`${DAY}16:03:00`)], before });
  assert.deepEqual(asked, ['15:50', '15:53']);
  const [close, ...more] = readJsonl(files.closes);
  assert.deepEqual([close.id, close.closedAt, more.length], ['p1', new Date(at(`${DAY}15:53:00`)).toISOString(), 0]);
});

// One player whose books' line is a point above PrizePicks, with one book pricing More at 56% at PrizePicks' number: a best pick.
const pickGame = (tip, player) => {
  const market = (key, point, over, under) => ({ key, markets: [{ key: 'player_points', line_type: 'main', outcomes: [['Over', over], ['Under', under]]
    .map(([name, price]) => ({ name, point, price, player_id: `nba:${player}`, description: `Player ${player}`, dfs_odds_type: 'standard' })) }] });
  return { ...game(tip, [market('prizepicks', 20.5, 100, 100), market('draftkings', 21.5, -110, -110), market('fanduel', 21.5, -110, -110), market('betmgm', 20.5, -140, 110)]),
    home_team: 'Home Team', away_team: 'Away Team' };
};
const bestPosts = () => {
  const sent = [];
  return { sent, picks: async (tier, picks) => { if (tier === 'best') sent.push(...picks.map(p => p.player)); }, updates: async () => {}, edit: async () => {}, recap: async () => {} };
};
const lockTimes = () => Object.fromEntries(readJsonl(files.picks).filter(r => r.kind === 'pick').map(r => [r.playerId, local(Date.parse(r.lockedAt))]));

test('when the check that makes the best picks fails, the look before tip makes and posts them once', async () => {
  const games = [pickGame(`${DAY}16:00:00`, 1)];
  const span = { from: `${DAY}15:00:00`, to: `${DAY}16:00:00`, games };
  let posts = bestPosts();
  await run({ ...span, posts });
  assert.deepEqual([lockTimes(), posts.sent], [{ 1: '15:35' }, ['Player 1']], 'a normal night');
  for (const [failed, made] of [[['15:35'], '15:50'], [['15:35', '15:50'], '15:55']]) {
    fs.rmSync(path.dirname(files.state), { recursive: true, force: true });
    posts = bestPosts();
    await run({ ...span, posts, fail: t => failed.includes(t) });
    assert.deepEqual([lockTimes(), posts.sent], [{ 1: made }, ['Player 1']], `failed at ${failed}`);
  }
});

test('once missed picks are made, the next look only saves the closing look', async () => {
  const lines = [];
  await run({ from: `${DAY}15:00:00`, to: `${DAY}16:00:00`, games: [pickGame(`${DAY}16:00:00`, 1)], fail: t => t === '15:35', log: line => lines.push(line) });
  assert.match(lines.at(-1), /Closing look saved for 1 locked lines/);
});

test('making missed picks leaves a later game to its own check', async () => {
  const games = [pickGame(`${DAY}16:00:00`, 1), pickGame(`${DAY}16:30:00`, 2)];
  await run({ from: `${DAY}15:00:00`, to: `${DAY}16:30:00`, games, fail: t => t === '15:35' });
  assert.deepEqual(lockTimes(), { 1: '15:50', 2: '16:05' });
});

test('a line that first shows up after a good check is still not picked at the look before tip', async () => {
  const late = pickGame(`${DAY}16:00:00`, 1);
  const { bookmakers } = late;
  late.bookmakers = [];
  await run({ from: `${DAY}15:00:00`, to: `${DAY}16:00:00`, games: [late], fail: t => { if (t === '15:50') late.bookmakers = bookmakers; return false; } });
  assert.deepEqual(lockTimes(), {});
});

test('a check skipped to save requests says so in the log', async () => {
  const lines = [];
  const before = { remaining: 300, remainingDay: '2026-12-23', tips: [new Date(at(`${DAY}15:50:00`)).toISOString()], lastPull: new Date(at(`${DAY}15:05:00`)).toISOString() };
  const asked = await run({ from: `${DAY}15:30:00`, to: `${DAY}15:36:00`, games: [], before, log: line => lines.push(line) });
  assert.deepEqual(asked, []);
  assert.deepEqual(lines, ['[picks] Check skipped: only 300 PropLine requests left today.']);
});
