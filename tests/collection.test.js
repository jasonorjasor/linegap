const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { POLICY, POLICY_HASH, collectFeed, researchStore, contextIsStale, quoteDetails, formatPollSummary } = require('../src/js/collection');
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

function relatedFeed(name = 'Full', attributes = {}) {
  const data = feed({ duration: undefined, ...attributes });
  data.data[0].relationships.duration = { data: { type: 'duration', id: '11' } };
  data.included.push({ type: 'duration', id: '11', attributes: { name } });
  return data;
}

test('current provider duration relationship admits a supported full-game quote', async () => {
  const { calls, summary, store } = await run({ feed: relatedFeed() });
  assert.equal(calls, 1); assert.equal(summary.selected, 1);
  assert.equal(store.events[1].quote.marketScopeSource, 'included_duration_relationship');
  assert.equal(store.events[1].quote.durationEvidence.resourceName, 'Full');
});

test('missing, partial and unknown related durations stay unsupported', async () => {
  for (const name of ['1H', '2H', '1Q', 'mystery', null]) {
    const { calls, summary } = await run({ feed: relatedFeed(name) });
    assert.equal(calls, 0); assert.equal(summary.unsupported, 1);
  }
  const data = relatedFeed(); data.included = data.included.filter(row => row.type !== 'duration');
  assert.equal((await run({ feed: data })).calls, 0);
});

test('contradictory and duplicate duration evidence fails closed', async () => {
  const cases = [relatedFeed('1H', { duration: 'full_game' }), relatedFeed('Full', { duration: 'first_half' })];
  const duplicate = relatedFeed(); duplicate.included.push({ type: 'duration', id: '11', attributes: { name: 'Full' } });
  const wrongType = relatedFeed(); wrongType.data[0].relationships.duration.data.type = 'stat_type';
  const unresolved = relatedFeed('Full', { duration: 'full_game' }); unresolved.included.pop();
  for (const data of [...cases, duplicate, wrongType, unresolved]) assert.equal((await run({ feed: data })).calls, 0);
});

test('posted scope retains the same relationship evidence used during analysis', () => {
  const data = relatedFeed(); const projection = data.data[0];
  const quote = quoteDetails(projection, data.included);
  const record = buildPostedAlertRecord({ propId: quote.propId, playerName: quote.playerName, attr: projection.attributes,
    decision: { recommendation: 'over' }, analytics: {}, marketProjection: projection, marketIncluded: data.included });
  assert.equal(record.marketScope, 'full_game');
  assert.equal(record.marketScopeSource, 'nba_league_7_feed');
  assert.equal(record.marketScopeEvidenceSource, quote.marketScopeSource);
  assert.deepEqual(record.durationEvidence, quote.durationEvidence);
  assert.equal(projection.attributes.duration, undefined);
});

test('provider stat alias reaches analysis canonically while retaining the raw label', async () => {
  let received;
  const { summary, store } = await run({ feed: feed({ stat_type: 'Blocked Shots' }),
    analyze: async quote => { received = quote; return analytics(); } });
  assert.equal(summary.analyzed, 1); assert.equal(summary.selected, 1);
  assert.equal(received.statType, 'Blocks'); assert.equal(received.sourceStatType, 'Blocked Shots');
  assert.equal(store.events[1].quote.rawAttributes.stat_type, 'Blocked Shots');
  const posted = buildPostedAlertRecord({ propId: 'p', playerName: 'Test', attr: received.rawAttributes,
    decision: { recommendation: 'over' }, analytics: {} });
  assert.equal(posted.statType, 'Blocked Shots'); assert.equal(posted.canonicalStatType, 'Blocks');
});

test('unsupported stats are rejected before Python and do not consume the analysis budget', async () => {
  const data = feed({ stat_type: 'Dunks' });
  data.data.push({ ...feed().data[0], id: 'supported' });
  const { calls, summary, store } = await run({ feed: data, maxAnalyses: 1 });
  assert.equal(calls, 1); assert.equal(summary.unsupported, 1); assert.equal(summary.selected, 1);
  assert.deepEqual(summary.unsupportedStats, { Dunks: 1 });
  assert.equal(store.events[1].reasonCode, 'unsupported_stat');
});

test('stale nonstandard markets retain both reasons without inflating missed-standard coverage', async () => {
  const data = feed({ odds_type: 'demon' }, [
    { ...feed().data[0], id: 'standard' },
    { ...feed({ stat_type: 'Dunks' }).data[0], id: 'dunks' },
  ]);
  const { calls, summary, store } = await run({ feed: data, now: () => CLOCK + 301000 });
  assert.equal(calls, 0); assert.equal(summary.unsupported, 2); assert.equal(summary.pass, 1);
  assert.deepEqual(summary.unsupportedOddsTypes, { demon: 1 });
  assert.equal(summary.freshness.beforeAnalysis, 1);
  assert.equal(summary.additionalReasons.observation_stale_or_invalid, 2);
  assert.deepEqual(store.events[1].reasonCodes, ['unsupported_odds_type', 'observation_stale_or_invalid']);
  assert.equal(Object.values(summary.reasons).reduce((a, b) => a + b, 0), summary.fetched);
});

test('summary distinguishes expiry before and after analysis and score-qualified exclusions', async () => {
  let time = CLOCK;
  const data = feed({}, [{ ...feed().data[0], id: 'later' }]);
  const { summary } = await run({ feed: data, now: () => time,
    analyze: async () => { time += 301000; return analytics({ dataQuality: { liveEligible: false, reasons: ['prior_season_backfill'] } }); } });
  assert.equal(summary.analyzed, 1); assert.equal(summary.pass, 2);
  assert.deepEqual(summary.freshness, { beforeAnalysis: 1, afterAnalysis: 1 });
  assert.equal(summary.scoreQualifiedButBlocked, 1);
  assert.deepEqual(summary.qualityReasons, { prior_season_backfill: 1 });
});

test('quality reasons overlap but count each candidate once per reason', async () => {
  const { summary, store } = await run({ analyze: async () => analytics({ dataQuality: { liveEligible: false,
    reasons: ['insufficient_current_season_games', 'prior_season_backfill', 'prior_season_backfill'] } }) });
  assert.equal(summary.pass, 1); assert.equal(summary.reasons.data_quality, 1);
  assert.deepEqual(summary.qualityReasons, { insufficient_current_season_games: 1, prior_season_backfill: 1 });
  assert.equal(summary.scoreQualifiedButBlocked, 1);
  assert.equal(store.events[1].researchDecision.score, 8);
  const text = formatPollSummary(summary).join('\n');
  assert.match(text, /data_quality=1/); assert.match(text, /overlapping/); assert.match(text, /Score-qualified/);
});

test('model passes get a stable code while keeping the original explanation', async () => {
  const { summary, store } = await run({ decide: () => ({ shouldPost: false, skipReason: 'Score 6.1 below threshold' }) });
  assert.equal(summary.reasons.model_pass, 1);
  assert.equal(store.events[1].reason, 'Score 6.1 below threshold');
  assert.equal(store.events[1].reasonCode, 'model_pass');
});

test('delivery attempt errors and duplicate skips are separate from selected counts', async () => {
  const skipped = await run({ mode: 'live', deliver: async () => ({ delivered: false, reason: 'already_delivered' }) });
  assert.equal(skipped.summary.selected, 1); assert.equal(skipped.summary.delivered, 0);
  assert.equal(skipped.summary.delivery.skipped, 1);
  assert.deepEqual(skipped.summary.delivery.skipReasons, { already_delivered: 1 });
  const failed = await run({ mode: 'live', deliver: async () => { throw new Error('Discord unavailable'); } });
  assert.equal(failed.summary.delivery.attempted, 1); assert.equal(failed.summary.delivery.failed, 1);
  assert.equal(failed.summary.error, 0); assert.equal(failed.summary.selected, 1);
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
    const data = feed({}, [
      { ...feed().data[0], id: 'half', attributes: { ...feed().data[0].attributes, duration: 'first_half' } },
      { ...feed().data[0], id: 'blocks', attributes: { ...feed().data[0].attributes, stat_type: 'Blocked Shots', line_score: 0.5 } },
    ]);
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
    assert.equal(decisions.length, 3);
    assert.equal(decisions[0].status, 'selected', JSON.stringify(decisions[0]) + result.stdout + result.stderr);
    assert.equal(decisions[1].status, 'unsupported');
    assert.equal(decisions[2].status, 'selected', JSON.stringify(decisions[2]) + result.stdout + result.stderr);
    assert.equal(decisions[2].quote.statType, 'Blocks');
    assert.equal(decisions[2].quote.sourceStatType, 'Blocked Shots');
    const blocksSnapshot = JSON.parse(fs.readFileSync(path.join(directory, 'output/snapshots', `${decisions[2].analyticsSnapshotId}.json`)));
    assert.equal(blocksSnapshot.mean, 1);
    assert.equal(events.filter(e => e.eventType === 'candidate_delivery').length, 0);
    const snapshot = JSON.parse(fs.readFileSync(path.join(directory, 'output/snapshots', `${decisions[0].analyticsSnapshotId}.json`)));
    assert.equal(snapshot.nbaPlayerId, 123);
    assert.equal(snapshot.inputSnapshot.games.length, 8);
    historyPaths.forEach((file, i) => assert.deepEqual(fs.existsSync(file) ? fs.readFileSync(file) : null, before[i]));
  } finally { cleanupTemporary(directory); }
});
