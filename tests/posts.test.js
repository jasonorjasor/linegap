const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-posts-'));
const { goodPicks } = require('../src/js/picks');
const { createPicksService, files, readJsonl } = require('../src/js/picks_service');
const { buildPicksEmbed, buildRecapEmbed, channelFor, createPosts } = require('../src/js/posts');

const NOW = Date.parse('2026-12-22T18:05:00Z'); // 10:05 a.m. Pacific
const TIP = '2026-12-23T00:00:00Z'; // 4 p.m. Pacific
const prop = (id, extra = {}) => ({ tip: TIP, eventId: 'e1', playerId: String(id), player: `P${id}`, stat: 'Points', line: 10.5, booksLine: 11.5, mainBooks: 2, chance: 0.54, priceBooks: 1, ...extra });

test('good picks need 53%, take the strongest first, and have no limit', () => {
  const props = [prop(1), prop(2, { chance: 0.525 }), prop(3, { chance: 0.57 }), prop(4), prop(5), prop(6, { tip: '2026-12-22T18:00:00Z', chance: 0.6 })];
  assert.deepEqual(goodPicks(props, { now: NOW }).map(p => p.playerId), ['3', '1', '4', '5']);
  assert.deepEqual(goodPicks(props, { now: NOW, taken: new Set(['2026-12-22|3', '2026-12-22|1']) }).map(p => p.playerId), ['4', '5']);
  assert.equal(goodPicks(Array.from({ length: 40 }, (_, i) => prop(i)), { now: NOW }).length, 40);
  assert.equal(goodPicks(props, { now: NOW })[0].id, '2026-12-22|3|Points|good');
});

const outcome = (name, point, price, extra) => ({ name, point, price, player_id: 'nba:1', description: 'Test Player', ...extra });
const market = (point, over, under, line_type, extra) => ({ key: 'player_points', line_type, outcomes: [outcome('Over', point, over, extra), outcome('Under', point, under, extra)] });
const event = { id: 'e1', commence_time: TIP, away_team: 'Away', home_team: 'Home', bookmakers: [
  { key: 'prizepicks', markets: [market(8.5, -137, -137, 'main', { dfs_odds_type: 'standard' })] },
  ...['draftkings', 'fanduel'].map(key => ({ key, markets: [market(9.5, -110, -110, 'main'), market(8.5, -140, 110, 'alternate')] })),
] };

test('a day: one early post with no extra requests, the best pick before tip, then one recap when all is graded', async () => {
  let time = NOW;
  const sent = [];
  const extras = [];
  let recapFails = true;
  const service = createPicksService({
    key: 'k', now: () => time, log: () => {},
    fetchLinesImpl: async () => ({ events: Date.parse(TIP) > time ? [event] : [], remaining: 900 }),
    fetchLineupsImpl: async () => { extras.push('lineups'); return { data: { games: [] }, remaining: 899 }; },
    fetchInjuriesImpl: async () => { extras.push('injuries'); return { data: { players: [] }, remaining: 898 }; },
    context: async () => null,
    grade: async due => due.map(d => ({ id: d.id, result: 'win', actual: 12, version: 2 })),
    posts: {
      picks: async (tier, picks, record, early) => { sent.push([tier, picks.length, early.size]); buildPicksEmbed(tier, picks, record, early); },
      recap: async (day, tiers, totals) => { if (recapFails) { recapFails = false; throw new Error('Discord is down'); } sent.push(['recap', day, tiers.map(t => t.day.win), totals.map(t => [t.posted, t.all.win])]); },
    },
  });
  await service.tick();
  assert.deepEqual([sent, extras], [[['good', 1, 0]], []]);
  time += 30 * 60000;
  await service.tick();
  assert.equal(sent.length, 1, 'the same player is not posted again');
  time = Date.parse(TIP) - 25 * 60000;
  await service.tick();
  assert.deepEqual(sent[1], ['best', 1, 1]);
  assert.deepEqual(extras, ['lineups', 'injuries']);
  time = Date.parse(TIP) + 5 * 60000;
  await service.tick();
  assert.equal(sent.length, 2, 'no recap before grading');
  time = Date.parse(TIP) + 4.1 * 3600000;
  await service.tick(); // Graded, but Discord is down
  time += 30 * 60000;
  await service.tick();
  await service.tick();
  assert.deepEqual(sent.slice(2), [['recap', '2026-12-22', [1, 1], [[1, 1], [1, 1], [1, 1]]]]);
  assert.deepEqual(readJsonl(files.picks).map(r => r.kind), ['good', 'pick']);
});

test('an ungraded pick holds the recap only until the next morning', async () => {
  fs.rmSync(files.state, { force: true });
  fs.rmSync(files.grades, { force: true });
  const recaps = [];
  const service = createPicksService({ key: 'k', log: () => {}, posts: { recap: async (day, tiers, totals) => { recaps.push(buildRecapEmbed(day, tiers, totals).toJSON()); } } });
  await service.recapDue(Date.parse('2026-12-23T09:00:00Z'), {});
  assert.equal(recaps.length, 0);
  await service.recapDue(Date.parse('2026-12-23T17:05:00Z'), {});
  assert.match(recaps[0].description, /not graded yet/);
});

test('a long list is split into posts that fit Discord', async () => {
  const sent = [];
  const main = { name: 'main', send: async ({ embeds }) => sent.push(embeds[0].toJSON()) };
  const posts = createPosts({ channels: { fetch: async () => main } }, { CHANNEL_ID: 'main' });
  const picks = Array.from({ length: 23 }, (_, i) => ({ ...prop(i), side: 'More', sideChance: 0.54, game: 'Portland Trail Blazers at Oklahoma City Thunder' }));
  await posts.picks('good', picks, { win: 0, loss: 0 }, new Map());
  assert.equal(sent.length, 3);
  assert.ok(sent.every(e => e.description.length < 4096));
});

test('posts read clearly, and each goes to its own channel when that channel exists', async () => {
  const pick = { ...prop(1), side: 'More', sideChance: 0.54, game: 'Away at Home' };
  const best = buildPicksEmbed('best', [pick], { win: 2, loss: 0 }, new Map([['1', { stat: 'Points', side: 'More', line: 9.5 }]])).toJSON();
  assert.match(best.description, /Posted earlier in good picks: Points More 9.5/);
  assert.match(best.footer.text, /Best picks so far: 2-0/);
  const tally = { win: 0, loss: 0, push: 0, void: 1 };
  const recap = buildRecapEmbed('2026-12-22', [{ name: 'Best picks', rows: [{ pick, grade: { result: 'void', reason: 'left_first_half', actual: 4 } }], day: tally }],
    [{ name: 'Best picks', posted: 9, all: { ...tally, win: 5, loss: 2 } }, { name: 'Good picks', posted: 1, all: { ...tally, win: 0, loss: 0 } }]).toJSON();
  assert.equal(recap.fields[0].value, 'Best picks: **5-2** (71.4%), 9 posted\nGood picks: **0-0**, 1 posted');
  assert.match(recap.title, /Tuesday, December 22/);
  assert.match(recap.description, /void, left in the first half/);

  const text = name => ({ name, isTextBased: () => true, isThread: () => false });
  const channels = new Map([['1', text('best-picks')], ['2', text('general')], ['3', text('prizepick-good-picks')]]);
  const main = { ...text('main'), guild: { channels: { fetch: async () => channels } } };
  const client = { channels: { fetch: async id => (id === 'main' ? main : text(`id ${id}`)) } };
  const env = { CHANNEL_ID: 'main' };
  assert.equal((await channelFor(client, 'best', env)).name, 'best-picks');
  assert.equal((await channelFor(client, 'good', env)).name, 'prizepick-good-picks');
  assert.equal((await channelFor(client, 'recap', env)).name, 'main');
  assert.equal((await channelFor(client, 'recap', { ...env, RECAP_CHANNEL_ID: '9' })).name, 'id 9');
});
