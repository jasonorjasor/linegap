const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-details-'));
const { compactEvent, fetchLines, listItems, readGame, readLines } = require('../src/js/propline');
const { describe, statKind } = require('../src/js/pick_details');
const { closeOf, createPicksService, files, nextClose, readJsonl } = require('../src/js/picks_service');
const { RULES } = require('../src/js/picks');
const { breakEven, summarize, text, verdict } = require('../src/js/picks_results');

const NOW = Date.parse('2026-12-20T23:00:00Z'); // 3 p.m. Pacific
const TIP = '2026-12-20T23:30:00Z';
const side = (name, point, price, extra = {}) => ({ name, point, price, player_id: 'nba:1', description: 'Test Player', last_seen_at: '2026-12-20T22:55:00Z', last_change_at: '2026-12-20T22:00:00Z', ...extra });
const pair = (point, over, under, extra) => [side('Over', point, over, extra), side('Under', point, under, extra)];
const market = (outcomes, extra = {}) => ({ key: 'player_rebounds', line_type: 'main', outcomes, ...extra });
const game = (key, outcomes) => ({ key, line_type: 'main', outcomes });

function event({ tip = TIP, ppLine = 8.5, dkLine = 9.5 } = {}) {
  return {
    id: 'e1', commence_time: tip, away_team: 'Boston Celtics', home_team: 'New York Knicks', home_team_logo_url: 'x',
    bookmakers: [
      { key: 'prizepicks', markets: [market(pair(ppLine, -137, -137, { dfs_odds_type: 'standard', player_team: 'Boston Celtics' })), market(pair(6.5, -137, -137, { dfs_odds_type: 'goblin' }))] },
      { key: 'draftkings', markets: [
        market(pair(dkLine, -110, -110)), market(pair(8.5, -140, 110), { line_type: 'alternate' }), market(pair(12.5, 300, -500), { line_type: 'alternate' }),
        market([{ name: '10+ Rebounds', price: 200, player_id: 'nba:1' }], { line_type: 'milestone' }),
        game('spreads', [{ name: 'NY Knicks', point: -6.5, price: -110 }, { name: 'BOS Celtics', point: 6.5, price: -110 }]),
        game('totals', [{ name: 'Over', point: 224.5, price: -110 }, { name: 'Under', point: 224.5, price: -110 }]),
      ] },
      { key: 'fanduel', markets: [market(pair(9.5, -115, -105)), market(pair(8.5, -135, 105), { line_type: 'alternate' }),
        game('spreads', [{ name: 'New York Knicks', point: -5.5, price: -110, side: 'home' }, { name: 'Boston Celtics', point: 5.5, price: -110, side: 'away' }])] },
      { key: 'unibet', markets: [market(pair(11.5, -110, -110))] }, // Copies BetRivers: never a book of its own
      { key: 'underdog', markets: [market(pair(9.5, -120, -105))] },
      { key: 'sleeper', markets: [market(pair(8.5, 100, 100))] },
    ],
  };
}

test('a large list is read one game at a time, across chunk edges, strings and accents', async () => {
  const games = [{ id: 1, name: 'Luka Dončić [x] {y} "z" \\' }, { id: 2, list: [[1], { a: ']' }] }];
  const bytes = Buffer.from(JSON.stringify(games));
  const chunks = [];
  for (let i = 0; i < bytes.length; i += 3) chunks.push(bytes.subarray(i, i + 3)); // Splits the two-byte č too
  const read = [];
  for await (const item of listItems(chunks)) read.push(item);
  assert.deepEqual(read, games);
  await assert.rejects(async () => { for await (const _ of listItems([Buffer.from('[{"a":1}')])); }, /incomplete/);
});

test('keeping only what the bot uses leaves the rule\'s numbers unchanged, and copies never count as books', () => {
  const full = readLines([event()], NOW);
  const small = readLines([compactEvent(event())], NOW);
  const rule = p => [p.line, p.booksLine, p.mainBooks, p.chance, p.priceBooks];
  assert.deepEqual(small.map(rule), full.map(rule));
  assert.equal(full[0].mainBooks, 2, 'unibet and the pick\'em apps are not counted');
  const compact = compactEvent(event());
  assert.equal(compact.home_team_logo_url, undefined);
  assert.ok(!compact.bookmakers.some(b => b.key === 'unibet'));
  const dk = compact.bookmakers.find(b => b.key === 'draftkings').markets;
  assert.ok(!dk.some(m => m.line_type === 'milestone'));
  assert.ok(!dk.some(m => m.outcomes.some(o => o.point === 12.5)), 'alternate lines away from PrizePicks\' number are dropped');
  assert.ok(compactEvent(event(), new Map([['nba:1|player_rebounds', new Set([12.5])]])).bookmakers.find(b => b.key === 'draftkings')
    .markets.some(m => m.outcomes.some(o => o.point === 12.5)), 'unless a pick waiting on its closing look needs them');
});

test('the request asks for the saved books and game lines, and is read from a stream', async () => {
  let url;
  const body = (async function* stream() { yield Buffer.from(JSON.stringify([event()])); }());
  const { events } = await fetchLines({ key: 'k', fetchImpl: async u => { url = u; return { ok: true, headers: new Map(), body }; } });
  assert.match(url, /bookmakers=prizepicks%2Cdraftkings.*underdog/);
  assert.match(url, /spreads%2Ctotals/);
  assert.doesNotMatch(url, /unibet|betparx|ballybet|courtside|dk_predictions|bet99/);
  assert.equal(events.length, 1);
});

test('saved details: books by name, price ages, the apps, the game and the player\'s place in it', () => {
  const [prop] = readLines([compactEvent(event())], NOW);
  assert.deepEqual(Object.keys(prop.extra.mains).sort(), ['draftkings', 'fanduel']);
  assert.equal(prop.extra.mains.draftkings.changedMinutes, 60);
  assert.equal(prop.extra.mains.draftkings.seenMinutes, 5);
  assert.deepEqual(prop.extra.saved.underdog, { line: 9.5, over: -120, under: -105, atLine: null });
  assert.deepEqual(prop.extra.saved.sleeper.atLine, [100, 100]);
  assert.deepEqual(readGame(compactEvent(event())), { homeSpread: -6, spreadBooks: 2, total: 224.5, totalBooks: 1 });

  const record = { ...prop, side: 'More', sideChance: 0.5457, lockedAt: new Date(NOW).toISOString(), kind: 'pick' };
  const lineups = { games: [{ event_id: 'e1', teams: [
    { team_abbr: 'BOS', home: false, status: 'confirmed', players: [{ player_id: 'nba:1', role: 'bench', status: 'confirmed' }] },
    { team_abbr: 'NYK', home: true, status: 'expected', players: [] }] }] };
  const injuries = { players: [
    { player_id: 'nba:2', player_name: 'Big Starter', team_abbr: 'BOS', status_code: 'out' },
    { player_id: 'nba:3', player_name: 'Rotation Guy', team_abbr: 'BOS', status_code: 'questionable' },
    { player_id: 'nba:4', player_name: 'Other Team', team_abbr: 'NYK', status_code: 'out' },
    { player_id: 'nba:1', player_name: 'Test Player', team_abbr: 'BOS', status_code: 'probable', injury_type: 'Ankle' }] };
  const context = { players: { 1: ['BOS', 20, 24.1], 2: ['BOS', 25, 34.2], 3: ['BOS', 25, 12] }, playedYesterday: ['BOS'] };
  const details = describe(record, { event: event(), game: readGame(compactEvent(event())), lineups, injuries, context, sameGame: { picks: 2, gaps: 3 } });
  assert.equal(details.timing.minutesToTip, 30);
  assert.deepEqual([details.lineup.status, details.lineup.role], ['confirmed', 'bench']);
  assert.deepEqual(details.injuries.own, { status: 'probable', detail: 'Ankle' });
  assert.deepEqual(details.injuries.teammates.map(t => t.name), ['Big Starter', 'Rotation Guy']);
  assert.deepEqual([details.injuries.bigOut, details.injuries.bigInDoubt], [1, 0]);
  assert.deepEqual(details.gap, { points: 1, percent: 11.8, sideChance: 0.5457 });
  assert.deepEqual([details.game.team, details.game.opponent, details.game.teamSpread, details.game.total], ['BOS', 'NYK', 6, 224.5]);
  assert.deepEqual(details.game.backToBack, { team: true, opponent: false });
  assert.deepEqual(details.prices.mainBooks, ['draftkings', 'fanduel']);
  assert.equal(details.stat.group, 'single');

  const bare = describe(record, {});
  assert.deepEqual([bare.lineup.status, bare.injuries.known, bare.game.backToBack, bare.game.team], ['unknown', false, null, 'BOS']);
});

test('stat types: singles, combos and small lines', () => {
  assert.equal(statKind('Points', 22.5).group, 'single');
  assert.equal(statKind('Pts+Rebs+Asts', 30.5).group, 'combo');
  assert.equal(statKind('Blocks', 0.5).group, 'small line');
  assert.equal(statKind('3-PT Made', 1.5).group, 'small line');
  assert.equal(statKind('3-PT Made', 2.5).group, 'single');
});

test('the closing look measures whether the books moved toward our side', () => {
  const record = { id: 'x', side: 'Less', line: 10.5, booksLine: 9.5, sideChance: 0.55 };
  const look = { minutesToTip: 9.5, prizepicksLine: 10, booksLine: 9, mainBooks: 4, atPickLine: { chance: 0.42, priceBooks: 3 }, atCurrentLine: { chance: 0.47, priceBooks: 3 } };
  const close = closeOf(record, look, NOW);
  assert.deepEqual([close.sideChance, close.clv.chance, close.clv.line, close.prizepicksMoved], [0.58, 0.03, 0.5, true]);
  assert.equal(closeOf(record, null, NOW).missing, true);
});

test('locking saves details with two extra requests; the closing pull saves the closing look and never locks', async () => {
  let time = Date.parse('2026-12-20T22:50:00Z'); // 40 minutes before tip
  const asked = [];
  const later = { ...event({ tip: '2026-12-21T00:00:00Z' }), id: 'e2' };
  const service = createPicksService({
    key: 'k', now: () => time, log: () => {},
    fetchLinesImpl: async () => { asked.push('odds'); return { events: [compactEvent(event()), compactEvent(later)], remaining: 900 }; },
    fetchLineupsImpl: async () => { asked.push('lineups'); return { data: { games: [] }, remaining: 899 }; },
    fetchInjuriesImpl: async () => { asked.push('injuries'); return { data: { players: [] }, remaining: 898 }; },
    context: async day => { asked.push(`nba ${day}`); return { players: {}, playedYesterday: [] }; },
    grade: async () => [],
  });
  const first = await service.tick();
  assert.equal(first.locked, 1);
  assert.deepEqual(asked, ['odds', 'lineups', 'injuries', 'nba 2026-12-20']);
  const [saved] = readJsonl(files.picks);
  assert.equal(saved.extra, undefined);
  assert.equal(saved.detailsVersion, 1);
  assert.equal(saved.details.timing.minutesToTip, 40);
  assert.deepEqual(saved.details.sameGame, { picks: 1, gaps: 1 });
  const state = JSON.parse(fs.readFileSync(files.state, 'utf8'));
  assert.equal(state.pending.e1.closeAt, '2026-12-20T23:20:00.000Z');
  assert.equal(nextClose(state, time), Date.parse('2026-12-20T23:20:00Z'));

  // The closing pull: the second game is now 40 minutes away, but only a regular pull may lock it.
  time = Date.parse('2026-12-20T23:20:00Z');
  asked.length = 0;
  const closing = await service.tick({ regular: false });
  assert.deepEqual([closing.closed, asked], [1, ['odds']]);
  assert.equal(readJsonl(files.picks).length, 1, 'nothing new locked');
  const [close] = readJsonl(files.closes);
  assert.equal(close.minutesToTip, 10);
  assert.equal(close.clv.chance, 0);
  assert.deepEqual(await service.tick({ regular: false }), { skipped: 'no closing look waiting' });
});

test('the extra requests stop while the props board needs what is left', async () => {
  fs.rmSync(files.picks, { force: true });
  fs.rmSync(files.state, { force: true });
  const asked = [];
  const service = createPicksService({
    key: 'k', now: () => Date.parse('2026-12-20T23:05:00Z'), log: () => {},
    fetchLinesImpl: async () => ({ events: [compactEvent(event())], remaining: 300 }),
    fetchLineupsImpl: async () => { asked.push('lineups'); return { data: {}, remaining: 299 }; },
    fetchInjuriesImpl: async () => { asked.push('injuries'); return { data: {}, remaining: 298 }; },
    context: async () => null,
  });
  await service.tick();
  assert.deepEqual(asked, []);
  const [saved] = readJsonl(files.picks);
  assert.deepEqual([saved.details.lineup.status, saved.details.injuries.known], ['unknown', false]);
});

test('results keep every pick, count did-not-play apart, flag small groups and never claim a profit early', () => {
  const picks = Array.from({ length: 6 }, (_, i) => ({ id: String(i), kind: 'pick', rules: RULES.version, day: '2026-12-21', tip: TIP, side: 'More', line: 10.5, booksLine: 11.5, mainBooks: 3, sideChance: 0.56 }));
  const grades = [
    { id: '0', result: 'win' }, { id: '1', result: 'loss' }, { id: '2', result: 'void', reason: 'left_first_half' }, { id: '3', result: 'push' },
    { id: '4', result: 'loss' }, { id: '4', result: 'win' }, // Regraded: the newest line counts and the regrade is shown
  ];
  const summary = summarize({ picks, grades, closes: [{ id: '0', clv: { chance: 0.02, line: 0.5 } }] });
  const [mine] = summary.sets;
  assert.deepEqual([mine.overall.win, mine.overall.loss, mine.overall.void, mine.overall.push, mine.overall.open], [2, 1, 1, 1, 1]);
  assert.equal(summary.regraded, 1);
  const old = { ...picks[0], id: 'old', rules: '2026-12-20' };
  const both = summarize({ picks: [old, ...picks], grades: [{ id: 'old', result: 'loss' }, ...grades], closes: [] }).sets;
  assert.deepEqual(both.map(s => [s.overall.win, s.overall.loss]), [[2, 2], [0, 0], [2, 1], [0, 1], [2, 2]], 'best, good, best under each rules version, all line gaps');
  assert.equal(mine.overall.enough, false);
  assert.match(verdict(mine.overall, summary.breakEvens), /too few.*Not shown to be profitable/);
  assert.equal(mine.splits.find(s => s.name === 'Lineup when locked').groups[0].name, 'no details saved');
  assert.match(text(summary), /regraded/);
  assert.match(text(summary), /1 void \(1 left in the first half\)/);
  assert.equal(Math.round(breakEven('flex', 6) * 1000) / 10, 54.2);
  const many = { decided: 400, win: 220, loss: 180, enough: true, range: [0.5, 0.6] };
  assert.match(verdict(many, summary.breakEvens), /still includes break-even/);
});
