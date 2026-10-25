const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { POLICY, POLICY_HASH, collectFeed, researchStore, contextIsStale } = require('../src/js/collection');
const { parseCollectionOptions, buildPostedAlertRecord } = require('../src/js/index');

const ROOT = path.resolve(__dirname, '..');
const AS_OF = '2026-10-25T18:00:00Z';
const EVENT = '2026-10-26T02:00:00Z';
const CLOCK = Date.parse(AS_OF);
function cleanupTemporary(directory) {
  assert.ok(path.resolve(directory).startsWith(`${path.resolve(os.tmpdir())}${path.sep}`));
  assert.ok(path.basename(directory).startsWith('pp-'));
  fs.rmSync(directory, { recursive: true, force: true });
}
function feed(attributes = {}, extra = []) {
  return { data: [{ id: 'prop', attributes: { duration: 'full_game', odds_type: 'standard', line_score: 20.5,
    stat_type: 'Points', description: 'DAL', start_time: EVENT, ...attributes },
    relationships: { new_player: { data: { id: 'p' } } } }, ...extra],
    included: [{ type: 'new_player', id: 'p', attributes: { display_name: 'Test Player', team: 'LAL', league_id: 7 } }] };
}
function analytics(overrides = {}) {
  return { generatedAt: AS_OF, modelVersion: POLICY.version, policyHash: POLICY_HASH,
    inputProvenance: { season: '2026-27' }, dataQuality: { liveEligible: true, reasons: [] }, ...overrides };
}
function memoryStore() {
  const events = [], snapshots = [];
  return { events, snapshots, append: value => events.push(value), snapshot: value => { snapshots.push(value); return `snapshot-${snapshots.length}`; } };
}
const decision = () => ({ shouldPost: true, recommendation: 'over', score: 8, tier: 'best_bet' });
async function run(options = {}) {
  const store = memoryStore();
  let calls = 0;
  const summary = await collectFeed({ feed: feed(), observedAt: AS_OF, now: () => CLOCK,
    analyze: async () => { calls += 1; return analytics(); }, decide: decision, store, ...options });
  return { summary, store: options.store || store, calls };
}

test('shadow records the entire board before analysis and never delivers', async () => {
  let deliveries = 0;
  const { summary, store } = await run({ deliver: async () => { deliveries += 1; } });
  assert.equal(summary.selected, 1);
  assert.equal(deliveries, 0);
  assert.equal(store.events[0].eventType, 'poll_started');
  assert.equal(store.events[1].reason, 'shadow_only');
  assert.equal(store.snapshots.length, 2);
});

test('unchanged candidates are still recorded and evaluated on later polls', async () => {
  const store = memoryStore();
  await run({ store }); await run({ store });
  assert.equal(store.events.filter(e => e.eventType === 'candidate_decision').length, 2);
});

test('partial, unknown duration and nonstandard markets are recorded without analysis', async () => {
  for (const attributes of [{ duration: 'first_half' }, { duration: undefined }, { odds_type: 'demon' }]) {
    const { calls, summary, store } = await run({ feed: feed(attributes) });
    assert.equal(calls, 0); assert.equal(summary.unsupported, 1);
    assert.match(store.events[1].reason, /unsupported/);
  }
});

test('invalid quote identities, league, times, lines, and near-tip quotes do not reach analysis', async () => {
  for (const attributes of [{ league_id: 1 }, { start_time: '2026-10-25T18:00:30Z' }, { start_time: '2026-10-26T02:00:00' },
    { line_score: '20.5' }, { line_score: null }, { description: null }]) {
    const { calls, summary } = await run({ feed: feed(attributes) });
    assert.equal(calls, 0); assert.equal(summary.pass + summary.unsupported, 1);
  }
});

test('stale observations and future observations are not analyzed', async () => {
  for (const now of [() => CLOCK + 301000, () => CLOCK - 1]) {
    const { calls, store } = await run({ now });
    assert.equal(calls, 0); assert.equal(store.events[1].reason, 'observation_stale_or_invalid');
  }
});

test('quote freshness is checked again after slow analysis', async () => {
  let time = CLOCK;
  const { store } = await run({ now: () => time, analyze: async () => { time += 301000; return analytics(); } });
  assert.equal(store.events[1].reason, 'observation_stale_or_invalid');
});

test('quality, generation timestamp, and season gate a high-scoring result', async () => {
  for (const result of [analytics({ dataQuality: { liveEligible: false, reasons: ['prior_season_backfill'] } }),
    analytics({ generatedAt: '2026-10-25T17:00:00Z' }), analytics({ inputProvenance: { season: '2025-26' } }),
    analytics({ generatedAt: undefined }), analytics({ generatedAt: EVENT })]) {
    const { summary, store } = await run({ analyze: async () => result });
    assert.equal(summary.selected, 0); assert.equal(store.events[1].status, 'pass');
    assert.equal(store.events[1].researchDecision.score, 8);
  }
});

test('model pass, unsupported stat, and analysis failures are all recorded', async () => {
  for (const analyze of [async () => ({ success: false, errorCode: 'unsupported_stat' }),
    async () => { throw new Error('NBA timeout'); }, async () => null]) {
    const { store } = await run({ analyze });
    assert.ok(['unsupported', 'error'].includes(store.events[1].status));
    assert.equal(store.events.at(-1).eventType, 'poll_completed');
  }
  const { store } = await run({ decide: () => ({ shouldPost: false, skipReason: 'sample too small' }) });
  assert.equal(store.events[1].reason, 'sample too small');
});

test('analysis budget preserves records for all deferred candidates', async () => {
  const data = feed(); data.data.push({ ...data.data[0], id: 'second' });
  const { summary, store } = await run({ feed: data, maxAnalyses: 0 });
  assert.equal(summary.deferred, 2);
  assert.equal(store.events.filter(e => e.status === 'deferred').length, 2);
});

test('provider coverage does not mistake a paginated window for a complete board', async () => {
  const data = feed(); data.meta = { total: 1000, total_pages: 4 }; data.links = { next: 'page-2' };
  const { store } = await run({ feed: data, maxAnalyses: 0 });
  assert.equal(store.events[0].providerCoverage.complete, false);
  assert.equal(store.events[0].providerCoverage.returned, 1);
  const unknown = await run({ maxAnalyses: 0 });
  assert.equal(unknown.store.events[0].providerCoverage.complete, null);
});

test('same-season analytics from a different policy cannot qualify', async () => {
  const { store } = await run({ analyze: async () => analytics({ policyHash: 'old-policy' }) });
  assert.equal(store.events[1].reason, 'analytics_policy_mismatch');
});

test('malformed individual records do not prevent other candidates being recorded', async () => {
  const data = feed({}, [null, { id: 'bad' }]);
  const { store } = await run({ feed: data });
  assert.equal(store.events.filter(e => e.eventType === 'candidate_decision').length, 3);
  await assert.rejects(run({ feed: {} }), /Malformed/);
});

test('failure to persist a decision prevents external delivery', async () => {
  let delivered = false;
  const store = memoryStore();
  store.append = record => { if (record.eventType === 'candidate_decision') throw new Error('disk full'); };
  await assert.rejects(run({ mode: 'live', store, deliver: async () => { delivered = true; } }), /disk full/);
  assert.equal(delivered, false);
});

test('live delivery failures are recorded after a durable decision', async () => {
  const { store } = await run({ mode: 'live', deliver: async () => { throw new Error('Discord unavailable'); } });
  assert.equal(store.events[1].eventType, 'candidate_decision');
  assert.equal(store.events[2].delivered, false);
  assert.equal(store.events[2].error, 'Discord unavailable');
});

test('context metadata requires current season, version, and freshness', () => {
  const meta = { season: '2026-27', policyVersion: POLICY.version, generatedAt: AS_OF };
  assert.equal(contextIsStale(meta, CLOCK), false);
  for (const change of [{ season: '2025-26' }, { policyVersion: 'old' }, { generatedAt: EVENT }, { generatedAt: 'bad' }]) {
    assert.equal(contextIsStale({ ...meta, ...change }, CLOCK), true);
  }
});

test('CLI defaults to shadow and rejects ambiguous or unsafe fixture options', () => {
  assert.equal(parseCollectionOptions([]).mode, process.env.BOT_MODE || 'shadow');
  for (const argv of [['--feed', 'file'], ['--live', '--shadow'], ['--live', '--no-context-refresh'], ['--once', '--limit', '-1']]) {
    assert.throws(() => parseCollectionOptions(argv));
  }
});

test('missing duration is never persisted as confirmed full-game scope', () => {
  const record = buildPostedAlertRecord({ propId: 'p', playerName: 'Test', attr: { line_score: 20, stat_type: 'Points' },
    decision: { recommendation: 'over' }, analytics: {} });
  assert.equal(record.marketScope, 'unknown');
});

test('snapshot storage is repeatable and detects corrupt content', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-research-'));
  try {
    const store = researchStore(directory);
    const id = store.snapshot({ b: 2, a: 1 });
    assert.equal(store.snapshot({ a: 1, b: 2 }), id);
    fs.writeFileSync(path.join(directory, 'snapshots', `${id}.json`), '{}');
    assert.throws(() => store.snapshot({ a: 1, b: 2 }), /Corrupt/);
  } finally { cleanupTemporary(directory); }
});

test('offline shadow CLI runs Python end-to-end without credentials or legacy-state writes', { timeout: 20000 }, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-shadow-'));
  const historyPaths = ['seenProps.json', 'postedProps.jsonl', 'gradedProps.jsonl'].map(file => path.join(ROOT, 'data/active', file));
  const before = historyPaths.map(file => fs.existsSync(file) ? fs.readFileSync(file) : null);
  try {
    const games = Array.from({ length: 8 }, (_, i) => ({ Player_ID: 123, Game_ID: String(22500000 + i),
      GAME_DATE: `2026-10-${String(24 - i).padStart(2, '0')}`, MATCHUP: 'LAL vs. DAL', MIN: 30,
      PTS: 30, REB: 5, AST: 4, STL: 1, BLK: 1, TOV: 2,
      FGM: 10, FGA: 20, FG3M: 3, FG3A: 8, FTA: 8, WL: 'W' }));
    const data = feed({}, [{ ...feed().data[0], id: 'half', attributes: { ...feed().data[0].attributes, duration: 'first_half' } }]);
    fs.writeFileSync(path.join(directory, 'feed.json'), JSON.stringify(data));
    fs.writeFileSync(path.join(directory, 'logs.json'), JSON.stringify({ fetchedAt: AS_OF,
      players: { 'Test Player|2026-27': { playerId: 123, games } } }));
    const result = spawnSync(process.execPath, ['src/js/index.js', '--once', '--shadow', '--as-of', AS_OF,
      '--feed', path.join(directory, 'feed.json'), '--game-logs', path.join(directory, 'logs.json'),
      '--output-dir', path.join(directory, 'output')], { cwd: ROOT, encoding: 'utf8',
      env: { ...process.env, DISCORD_TOKEN: '', CHANNEL_ID: '', NBA_SEASON: 'auto',
        CONTEXT_ENABLE_PACE: 'false', CONTEXT_ENABLE_OPPONENT: 'false', CONTEXT_ENABLE_REST: 'false', CONTEXT_ENABLE_ROLE: 'false' } });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const events = fs.readFileSync(path.join(directory, 'output/events/2026-10-25.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    const decisions = events.filter(e => e.eventType === 'candidate_decision');
    assert.equal(decisions.length, 2);
    assert.equal(decisions[0].status, 'selected', JSON.stringify(decisions[0]) + result.stdout + result.stderr);
    assert.equal(decisions[1].status, 'unsupported');
    assert.equal(events.filter(e => e.eventType === 'candidate_delivery').length, 0);
    const snapshot = JSON.parse(fs.readFileSync(path.join(directory, 'output/snapshots', `${decisions[0].analyticsSnapshotId}.json`)));
    assert.equal(snapshot.nbaPlayerId, 123);
    assert.equal(snapshot.inputSnapshot.games.length, 8);
    historyPaths.forEach((file, i) => assert.deepEqual(fs.existsSync(file) ? fs.readFileSync(file) : null, before[i]));
  } finally { cleanupTemporary(directory); }
});
