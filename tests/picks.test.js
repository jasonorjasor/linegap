const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-picks-'));
const { fetchLines, readLines } = require('../src/js/propline');
const { RULES, findCandidates, lockGames } = require('../src/js/picks');
const { createPicksService, files, readJsonl, shouldPull } = require('../src/js/picks_service');

const NOW = Date.parse('2026-12-20T23:00:00Z'); // 3 p.m. Pacific
const TIP = '2026-12-20T23:30:00Z';
const side = (name, point, price, extra = {}) => ({ name, point, price, player_id: 'nba:1', description: 'Test Player', ...extra });
const pair = (point, over, under, extra) => [side('Over', point, over, extra), side('Under', point, under, extra)];
const book = (key, markets) => ({ key, markets });
const market = (outcomes, extra = {}) => ({ key: 'player_rebounds', line_type: 'main', outcomes, ...extra });

function event({ id = 'e1', tip = TIP, books } = {}) {
  return {
    id, commence_time: tip, away_team: 'Away', home_team: 'Home',
    bookmakers: books || [
      book('prizepicks', [market(pair(8.5, -137, -137, { dfs_odds_type: 'standard' })), market(pair(6.5, -137, -137, { dfs_odds_type: 'goblin' }))]),
      book('draftkings', [market(pair(9.5, -110, -110)), market(pair(8.5, -140, 110), { line_type: 'alternate' })]),
      book('fanduel', [market(pair(9.5, -115, -105)), market(pair(8.5, -135, 105), { line_type: 'alternate' })]),
      book('pinnacle', [market(pair(9.5, -400, 150))]), // Takes too big a cut to count as a line
      book('somebook', [market(pair(12.5, -110, -110))]), // Not one of the books used
    ],
  };
}

test('reads each standard PrizePicks line beside the books\' own line and price', () => {
  const [prop, ...rest] = readLines([event()], NOW);
  assert.equal(rest.length, 0, 'goblin lines are left out');
  assert.equal(prop.line, 8.5);
  assert.equal(prop.booksLine, 9.5);
  assert.equal(prop.mainBooks, 2);
  assert.equal(prop.priceBooks, 2);
  assert.ok(Math.abs(prop.chance - 0.5457) < 0.001); // Middle of 55.1% and 54.1%
  assert.equal(prop.stat, 'Rebounds');
  assert.equal(prop.playerId, '1');
});

test('games that started, live games and unclear lines are skipped', () => {
  assert.equal(readLines([event({ tip: '2026-12-20T22:00:00Z' })], NOW).length, 0);
  assert.equal(readLines([{ ...event(), live: true }], NOW).length, 0);
  const two = event();
  two.bookmakers[0].markets.push(market(pair(9.5, -137, -137, { dfs_odds_type: 'standard' })));
  assert.equal(readLines([two], NOW).length, 0);
});

test('the rules take the books\' side once per player and need the books\' price to agree', () => {
  const base = { tip: TIP, eventId: 'e1', player: 'A', stat: 'Points', mainBooks: 3, priceBooks: 2 };
  const found = findCandidates([
    { ...base, playerId: '1', line: 20.5, booksLine: 21.5, chance: 0.55 },
    { ...base, playerId: '1', stat: 'Rebounds', line: 5.5, booksLine: 6.5, chance: 0.6 }, // Bigger gap for the same player
    { ...base, playerId: '2', line: 10.5, booksLine: 9.5, chance: 0.49 }, // Less, books give Less 51%: not enough
    { ...base, playerId: '3', line: 10.5, booksLine: 9.5, chance: 0.47 }, // Less at 53%
    { ...base, playerId: '4', line: 10.5, booksLine: 10.5, chance: 0.7 }, // No gap
    { ...base, playerId: '5', line: 10.5, booksLine: 12.5, mainBooks: 1, chance: 0.7 }, // One book
    { ...base, playerId: '6', line: 10.5, booksLine: 12.5, chance: null, priceBooks: 0 }, // Nobody prices the PrizePicks line
  ]);
  const by = Object.fromEntries(found.map(f => [f.playerId, f]));
  assert.deepEqual(Object.keys(by).sort(), ['1', '2', '3', '6']);
  assert.equal(by[1].stat, 'Rebounds');
  assert.equal(by[1].pick, true);
  assert.equal(by[2].pick, false);
  assert.equal(by[3].side, 'Less');
  assert.equal(by[3].pick, true);
  assert.equal(by[6].pick, false);
});

test('games lock shortly before tip, once', () => {
  const props = [1, 2].map(i => ({ tip: TIP, eventId: 'e1', playerId: String(i), player: `P${i}`, stat: 'Points', line: 10.5, booksLine: 11.5, mainBooks: 2, chance: 0.6, priceBooks: 1 }));
  const later = { ...props[0], playerId: '99', eventId: 'e2', tip: '2026-12-21T02:00:00Z' };
  const { events, records } = lockGames([...props, later], { now: NOW });
  assert.deepEqual(events, ['e1']);
  assert.deepEqual(records.map(r => [r.playerId, r.kind, r.rules]), [['1', 'pick', RULES.version], ['2', 'pick', RULES.version]]);
  assert.equal(lockGames(props, { now: NOW, locked: new Set(['e1']) }).records.length, 0);
});

test('each game gives its strongest pick, plus any other at 53%, with no daily cap', () => {
  const prop = (eventId, playerId, chance, more = {}) => ({ tip: TIP, eventId, playerId, player: `P${playerId}`, stat: 'Points', line: 10.5, booksLine: 11.5, mainBooks: 2, chance, priceBooks: 1, ...more });
  const picks = props => lockGames(props, { now: NOW }).records.filter(r => r.kind === 'pick').map(r => r.playerId).sort();
  assert.deepEqual(picks([prop('e1', '1', 0.522), prop('e1', '2', 0.528), prop('e1', '3', 0.525)]), ['2'], 'only the strongest when none is at 53%');
  assert.deepEqual(picks([prop('e1', '1', 0.56), prop('e1', '2', 0.53), prop('e1', '3', 0.529)]), ['1', '2'], 'a strong second pick counts too');
  assert.deepEqual(picks([prop('e1', '1', 0.6), prop('e2', '2', 0.521), prop('e2', '3', 0.519)]), ['1', '2'], 'games do not compete');
  assert.deepEqual(picks([prop('e1', '1', 0.515)]), [], 'a game with nothing at 52% gives nothing');
  assert.deepEqual(picks([prop('e1', '1', 0.45, { booksLine: 9.5 }), prop('e1', '2', 0.54)]), ['1', '2'], 'Less picks are ranked by their own side');
  assert.equal(picks(Array.from({ length: 12 }, (_, i) => prop(`e${i}`, String(i), 0.52))).length, 12);
});

// One game's books' chances, and the ones that should be posted, strongest first
const ONE_GAME = [
  { chances: [0.529, 0.524], posted: [0.529] },
  { chances: [0.54, 0.532, 0.525], posted: [0.54, 0.532] },
  { chances: [0.519], posted: [] },
];

for (const { chances, posted } of ONE_GAME) {
  test(`one game with ${chances.map(c => `${(c * 100).toFixed(1)}%`).join(', ')} gives ${posted.map(c => `${(c * 100).toFixed(1)}%`).join(', ') || 'nothing'}`, () => {
    const props = chances.map((chance, i) => ({ tip: TIP, eventId: 'e1', playerId: String(i), player: `P${i}`, stat: 'Points', line: 10.5, booksLine: 11.5, mainBooks: 2, chance, priceBooks: 1 }));
    for (const order of [props, [...props].reverse()]) { // The order the lines arrive in must not matter
      const { records } = lockGames(order, { now: NOW });
      assert.deepEqual(records.filter(r => r.kind === 'pick').map(r => r.sideChance), posted);
      assert.equal(records.length, chances.length, 'the rest are still saved as tracked');
    }
  });
}

test('requests are spent only in game hours, on game days, and while the props board keeps its share', () => {
  assert.equal(shouldPull({}, NOW).pull, true);
  assert.equal(shouldPull({}, Date.parse('2026-12-20T12:00:00Z')).pull, false); // 4 a.m. Pacific
  assert.equal(shouldPull({ noGamesLeft: '2026-12-20' }, NOW).pull, false);
  assert.equal(shouldPull({ remaining: 300, remainingDay: '2026-12-20' }, NOW).pull, false);
  assert.equal(shouldPull({ remaining: 300, remainingDay: '2026-12-19' }, NOW).pull, true); // A new allowance since then
});

test('one pull locks, saves and posts picks; a failed post loses nothing; finished games are graded', async () => {
  let time = NOW;
  const posted = [];
  const logs = [];
  const service = createPicksService({
    key: 'k', now: () => time, log: line => logs.push(line),
    fetchLinesImpl: async () => ({ events: [event()], remaining: 900 }),
    fetchLineupsImpl: async () => ({ data: { games: [] }, remaining: 899 }),
    fetchInjuriesImpl: async () => ({ data: { players: [] }, remaining: 898 }),
    context: async () => null,
    posts: { picks: async (tier, picks) => { posted.push([tier, picks]); throw new Error('Discord is down'); }, recap: async () => {} },
    grade: async due => due.map(d => ({ id: d.id, result: 'win', actual: 10 })),
  });
  const first = await service.tick();
  assert.equal(first.picks.length, 1);
  assert.equal(posted.length, 1);
  assert.ok(logs.some(line => line.includes('Posting failed')));
  assert.equal(readJsonl(files.picks).length, 1);
  time += 30 * 60000;
  await service.tick();
  assert.equal(readJsonl(files.picks).length, 1, 'the same game is not locked twice');
  time += 4 * 3600000;
  await service.tick();
  assert.deepEqual(readJsonl(files.grades).map(g => g.result), ['win']);
});

test('a losing More graded before the early-exit rule is checked once more, and the old grade line stays', async () => {
  const [record] = readJsonl(files.picks);
  const more = { ...record, side: 'More' };
  fs.writeFileSync(files.picks, `${JSON.stringify(more)}\n`);
  fs.writeFileSync(files.grades, `${JSON.stringify({ id: more.id, result: 'loss' })}\n`);
  const asked = [];
  const service = createPicksService({ key: 'k', log: () => {}, grade: async due => { asked.push(...due); return due.map(d => ({ id: d.id, result: 'void', reason: 'left_first_half', version: 2 })); } });
  const later = Date.parse(more.tip) + 5 * 3600000;
  await service.gradeDue(later);
  await service.gradeDue(later);
  assert.equal(asked.length, 1);
  assert.ok('team' in asked[0]);
  assert.deepEqual(readJsonl(files.grades).map(g => g.result), ['loss', 'void']);
});

test('the key goes only in a header, and PropLine errors say what happened without it', async () => {
  let asked;
  const fetchImpl = async (url, options) => { asked = { url, options }; return { ok: false, status: 429, headers: new Map([['x-daily-remaining', '0']]) }; };
  await assert.rejects(fetchLines({ key: 'secret-key', fetchImpl }), error => error.status === 429 && !error.message.includes('secret'));
  assert.doesNotMatch(asked.url, /secret/);
  assert.equal(asked.options.headers['X-API-Key'], 'secret-key');
  await assert.rejects(fetchLines({ key: '' }), /not set/);
});

test('the private test keeps players the price check drops, without touching the real picks', () => {
  const base = { tip: TIP, eventId: 'e1', mainBooks: 3, priceBooks: 2 };
  const props = [
    { ...base, playerId: '1', player: 'A', stat: 'Rebounds', line: 7, booksLine: 7.5, chance: null, priceBooks: 0 }, // Biggest gap, no price
    { ...base, playerId: '1', player: 'A', stat: 'Points', line: 20.5, booksLine: 21.5, chance: 0.54 },
    { ...base, playerId: '2', player: 'B', stat: 'Points', line: 10.5, booksLine: 11.5, chance: 0.56 }, // Already a best pick
    { ...base, playerId: '3', player: 'C', stat: 'Points', line: 10.5, booksLine: 11.5, chance: 0.5 }, // Nothing passes
  ];
  const { records, tests } = lockGames(props, { now: NOW });
  assert.deepEqual(records.map(r => [r.playerId, r.stat, r.kind]), [['2', 'Points', 'pick'], ['3', 'Points', 'tracked'], ['1', 'Rebounds', 'tracked']]);
  assert.deepEqual(tests.map(r => [r.id, r.kind, r.side, r.rules]), [['2026-12-20|1|Points|test', 'test', 'More', '2026-12-22-prices-first']]);
});

test('private test picks are saved and graded, but never posted, recapped or counted', async () => {
  for (const file of [files.picks, files.grades, files.closes, files.state]) fs.rmSync(file, { force: true });
  const whole = { key: 'player_points', line_type: 'main' };
  const books = [
    book('prizepicks', [market(pair(8.5, -137, -137, { dfs_odds_type: 'standard' })), { ...whole, outcomes: pair(4, -137, -137, { dfs_odds_type: 'standard' }) }]),
    ...['draftkings', 'fanduel'].map(key => book(key, [market(pair(9.5, -110, -110)), market(pair(8.5, -140, 110), { line_type: 'alternate' }), { ...whole, outcomes: pair(5.5, -110, -110) }])),
  ];
  const posted = [];
  let time = NOW;
  const service = createPicksService({
    key: 'k', now: () => time, log: () => {}, context: async () => null,
    posts: { picks: async (...args) => { posted.push(args); }, recap: async (...args) => { posted.push(args); } },
    fetchLinesImpl: async () => ({ events: time === NOW ? [event({ books })] : [], remaining: 900 }),
    fetchLineupsImpl: async () => ({ data: {}, remaining: 899 }), fetchInjuriesImpl: async () => ({ data: {}, remaining: 898 }),
    grade: async due => due.map(({ id }) => ({ id, result: 'win', version: 2 })),
  });
  await service.tick();
  const saved = readJsonl(files.picks);
  assert.deepEqual(saved.map(r => [r.kind, r.stat]), [['tracked', 'Points'], ['test', 'Rebounds']]);
  assert.ok(saved[1].details);
  time += 5 * 3600000;
  await service.tick();
  assert.equal(readJsonl(files.grades).length, 2);
  assert.deepEqual(posted, []);
  const { summarize } = require('../src/js/picks_results');
  const { sets } = summarize({ picks: saved, grades: readJsonl(files.grades), closes: [] });
  assert.deepEqual(sets.map(s => s.overall.win), [0, 0, 0, 1]);
});

test('the picks that are posted are the ones the per-game rule chose, from the books\' prices to Discord', async () => {
  // The two prices that give More this chance once the book's cut is taken out
  const priced = (point, chance, extra) => pair(point, (-100 * chance) / (1 - chance), (100 * chance) / (1 - chance), extra);
  for (const { chances, posted } of ONE_GAME) {
    for (const file of [files.picks, files.grades, files.closes, files.state]) fs.rmSync(file, { force: true });
    const who = i => ({ player_id: `nba:${i}`, description: `Player ${i}` });
    const books = [
      book('prizepicks', [market(chances.flatMap((_, i) => pair(8.5, -137, -137, { ...who(i), dfs_odds_type: 'standard' })))]),
      ...['draftkings', 'fanduel'].map(key => book(key, [
        market(chances.flatMap((_, i) => pair(9.5, -110, -110, who(i)))),
        market(chances.flatMap((chance, i) => priced(8.5, chance, who(i))), { line_type: 'alternate' }),
      ])),
    ];
    const sent = [];
    const service = createPicksService({
      key: 'k', now: () => NOW, log: () => {}, context: async () => null,
      posts: { picks: async (tier, picks) => { sent.push(...picks.map(p => [tier, p.id, Math.round(p.sideChance * 1000) / 1000])); }, recap: async () => {} },
      fetchLinesImpl: async () => ({ events: [event({ books })], remaining: 900 }),
      fetchLineupsImpl: async () => ({ data: {}, remaining: 899 }), fetchInjuriesImpl: async () => ({ data: {}, remaining: 898 }),
      grade: async () => [],
    });
    await service.tick();
    const saved = readJsonl(files.picks);
    assert.deepEqual(sent.map(([tier, , chance]) => [tier, chance]), posted.map(chance => ['best', chance]));
    assert.deepEqual(sent.map(([, id]) => id), saved.filter(r => r.kind === 'pick').map(r => r.id), 'saved and posted are the same picks');
    assert.equal(saved.length, chances.length);
  }
});
