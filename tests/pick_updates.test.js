const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'linegap-updates-'));
const { createPicksService, files, readJsonl } = require('../src/js/picks_service');
const { findUpdates } = require('../src/js/pick_updates');
const { buildUpdateEmbed, createPosts } = require('../src/js/posts');
const { summarize } = require('../src/js/picks_results');

const TIP = '2026-12-24T00:00:00Z'; // 4 p.m. Pacific
const NOW = Date.parse('2026-12-23T18:05:00Z');
const others = [2, 3, 4, 5, 6, 7];

/** A game where every other player is always listed. `me` is { line, books, price } for player 1, or null when the lines are down. */
function game(me, { rest = others } = {}) {
  const pair = (id, point, over = -110, under = -110, extra = {}) => [['Over', over], ['Under', under]].map(([name, price]) => ({ name, point, price, player_id: `nba:${id}`, description: `Player ${id}`, ...extra }));
  const all = [...rest.map(id => ({ id, line: 10.5, books: 10.5 })), ...(me ? [{ id: 1, ...me }] : [])];
  const book = key => ({ key, markets: all.flatMap(p => [
    { key: 'player_points', line_type: 'main', outcomes: pair(p.id, p.books) },
    ...(p.price ? [{ key: 'player_points', line_type: 'alternate', outcomes: pair(p.id, p.line, ...p.price) }] : []),
  ]) });
  return {
    id: 'e1', commence_time: TIP, away_team: 'Away', home_team: 'Home', live: false,
    bookmakers: [{ key: 'prizepicks', markets: all.map(p => ({ key: 'player_points', line_type: 'main', outcomes: pair(p.id, p.line, -137, -137, { dfs_odds_type: 'standard' }) })) }, book('draftkings'), book('fanduel')],
  };
}
const GOOD = { line: 10.5, books: 11.5, price: [-135, 105] };
const record = { id: 'x', kind: 'good', eventId: 'e1', playerId: '1', player: 'Player 1', stat: 'Points', side: 'More', line: 10.5, booksLine: 11.5, sideChance: 0.54, tip: TIP, day: '2026-12-23', game: 'Away at Home' };
const why = (event, r = record, sent) => findUpdates([r], [event], NOW, sent).map(u => u.why);

test('a pick is flagged only when the books are against it or every line is gone', () => {
  assert.deepEqual(why(game(GOOD)), []);
  assert.deepEqual(why(game({ line: 11.5, books: 11.5 })), [], 'PrizePicks moved to the books: the pick got better');
  assert.deepEqual(why(game({ line: 10.5, books: 10.5 })), [], 'the gap closed at 50%');
  assert.deepEqual(why(game({ line: 10.5, books: 10.5 }, {}), { ...record, side: 'Less' }), []);
  assert.deepEqual(why(game({ line: 10.5, books: 9.5, price: [110, -140] })), ['turned']);
  assert.deepEqual(why(game({ line: 9.5, books: 9.5 })), ['turned'], 'the books crossed, with no price at our number');
  assert.deepEqual(why(game({ line: 9.5, books: 9.5 }), { ...record, side: 'Less' }), [], 'the same move helps a Less pick');
  assert.deepEqual(why(game({ line: 10.5, books: 11.5, price: [110, -140] })), [], 'one odd price, but the books\' line is still on our side');
  assert.deepEqual(why(game({ line: 10.5, books: 10.5 }), record).length, 0);
  assert.deepEqual(why(game(null)), ['gone']);
  assert.deepEqual(why(game(null, { rest: [2, 3] })), [], 'a half-empty answer proves nothing');
  assert.deepEqual(findUpdates([record], [], NOW), [], 'the game is missing from the answer');
});

test('each reason is posted once, never after tip, and never for best or saved-only picks', () => {
  assert.deepEqual(why(game({ line: 9.5, books: 9.5 }), record, [{ id: 'x', why: 'turned' }]), []);
  assert.deepEqual(why(game(null), record, [{ id: 'x', why: 'turned' }]), ['gone']);
  assert.deepEqual(why(game({ line: 9.5, books: 9.5 }), record, [{ id: 'x', why: 'gone' }]), []);
  assert.deepEqual(findUpdates([record], [game(null)], Date.parse(TIP)), []);
  for (const kind of ['pick', 'tracked', 'test']) assert.deepEqual(why(game(null), { ...record, kind }), []);
});

test('a flagged pick gets one update and is crossed out in its own post, and a failed step is tried again', async () => {
  let time = NOW;
  let event = game(GOOD);
  let requests = 0;
  let sendFails = false;
  let editFails = false;
  const sent = [];
  const edits = [];
  const channel = {
    send: async ({ embeds }) => { if (sendFails) throw new Error('Discord is down'); sent.push(embeds[0].toJSON()); return { id: `m${sent.length}`, channelId: 'c' }; },
    messages: { edit: async (id, { embeds }) => { if (editFails) throw new Error('Discord is down'); edits.push([id, embeds[0]]); } },
  };
  const service = createPicksService({
    key: 'k', now: () => time, log: () => {}, context: async () => null, grade: async () => [],
    fetchLinesImpl: async () => { requests += 1; return { events: [event], remaining: 900 }; },
    fetchLineupsImpl: async () => ({ data: {}, remaining: 900 }), fetchInjuriesImpl: async () => ({ data: {}, remaining: 900 }),
    posts: createPosts({ channels: { fetch: async () => channel } }, { CHANNEL_ID: 'c' }),
  });
  const next = async () => { time += 30 * 60000; await service.tick(); };
  await service.tick();
  assert.equal(sent.length, 1);
  await next();
  assert.deepEqual([sent.length, edits.length], [1, 0], 'nothing changed');

  event = game({ line: 9.5, books: 9.5 });
  sendFails = true;
  await next();
  assert.deepEqual([sent.length, edits.length], [1, 0]);
  sendFails = false;
  editFails = true;
  await next();
  assert.deepEqual([sent.length, edits.length], [2, 0]);
  assert.match(sent[1].description, /no longer favor/);
  editFails = false;
  await next();
  assert.deepEqual([sent.length, edits.length, edits[0][0]], [2, 1, 'm1'], 'the edit is tried again, the update is not repeated');
  assert.match(edits[0][1].description, /~~\*\*Player 1\*\* Points \*\*More 10.5\*\*~~\n[\s\S]*no longer favor/);
  assert.equal(edits[0][1].title, sent[0].title);

  event = game(null);
  await next();
  await next();
  assert.deepEqual([sent.length, edits.length], [3, 2]);
  assert.match(edits[1][1].description, /no longer favor[\s\S]*took this player's lines down/);
  assert.equal(edits[1][1].description.split('~~').length, 3, 'crossed out once');
  assert.equal(requests, 7, 'one request per check, as before');
  const [pick] = readJsonl(files.picks);
  assert.deepEqual([pick.line, pick.side, readJsonl(files.picks).length], [10.5, 'More', 1], 'the saved pick never changes');
});

test('flagged picks still count and have their own group on the results page', () => {
  const pick = id => ({ ...record, id, rules: '2026-12-22', mainBooks: 2 });
  const { totals, sets } = summarize({
    picks: [pick('a'), pick('b')], grades: [{ id: 'a', result: 'loss' }, { id: 'b', result: 'win' }], closes: [],
    updates: [{ id: 'a', why: 'turned', at: TIP }, { id: 'a', why: 'gone', at: TIP }],
  });
  assert.deepEqual([totals[1].posted, totals[1].win, totals[1].loss], [2, 1, 1]);
  const groups = sets[1].splits.find(s => s.name.startsWith('Flagged')).groups;
  assert.deepEqual(groups.map(g => [g.name, g.win, g.loss]), [['flagged', 0, 1], ['not flagged', 1, 0]]);
});

test('ten flagged picks fit one Discord post', () => {
  const long = { ...record, player: 'Kentavious Caldwell-Pope', stat: 'Pts+Rebs+Asts', game: 'Portland Trail Blazers at Oklahoma City Thunder' };
  const text = buildUpdateEmbed(Array.from({ length: 10 }, () => ({ record: long, why: 'turned', chance: 0.47, booksLine: 9.5, prizepicksLine: 9.5 }))).toJSON().description;
  assert.ok(text.length < 4096);
  assert.match(text, /Books now give More 47% at 10.5 \(was 54%\)\. Books' line is now 9.5 \(was 11.5\)\. PrizePicks is now at 9.5\./);
});
