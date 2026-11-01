// Pure collection workflow plus append-only, content-addressed research storage.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { canonicalStatType, STAT_MARKET_VERSION } = require('./stat_markets');
const POLICY_PATH = path.resolve(__dirname, '../../config/analytics_policy.json');
const POLICY = JSON.parse(fs.readFileSync(POLICY_PATH, 'utf8'));
const POLICY_HASH = crypto.createHash('sha256').update(fs.readFileSync(POLICY_PATH)).digest('hex');

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
  return value;
}
function digest(value) {
  return crypto.createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}
function timestamp(value) {
  if (typeof value !== 'string' || !/(Z|[+-]\d\d:\d\d)$/i.test(value)) return NaN;
  return Date.parse(value);
}
function seasonForTime(value) {
  const time = timestamp(value);
  if (!Number.isFinite(time)) throw new Error('Invalid timezone-aware event time');
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: 'numeric',
  }).formatToParts(new Date(time)).map(p => [p.type, p.value]));
  const year = Number(parts.year) - (Number(parts.month) < POLICY.seasonRolloverMonth ? 1 : 0);
  const season = `${year}-${String((year + 1) % 100).padStart(2, '0')}`;
  const configured = String(process.env.NBA_SEASON || 'auto').trim();
  if (configured && configured.toLowerCase() !== 'auto' && configured !== season) throw new Error('NBA_SEASON conflicts with event season');
  return season;
}
function contextIsStale(metadata, now, ttlHours = POLICY.contextTtlHours) {
  if (!metadata || metadata.season !== seasonForTime(new Date(now).toISOString()) || metadata.policyVersion !== POLICY.version) return true;
  const age = now - timestamp(metadata.generatedAt);
  return !Number.isFinite(age) || age < 0 || age > ttlHours * 3600000;
}
const TEAMS = new Set('ATL BOS BKN CHA CHI CLE DAL DEN DET GSW HOU IND LAC LAL MEM MIA MIL MIN NOP NYK OKC ORL PHI PHX POR SAC SAS TOR UTA WAS'.split(' '));
function teamCode(value) {
  if (typeof value !== 'string') return null;
  const code = value.trim().toUpperCase();
  const normalized = ({ PHO: 'PHX', GS: 'GSW', NY: 'NYK', NO: 'NOP', SA: 'SAS' })[code] || code;
  return TEAMS.has(normalized) ? normalized : null;
}
function marketScopeDetails(projection, included = []) {
  const attr = projection?.attributes || {};
  const reference = projection?.relationships?.duration?.data;
  const matching = reference?.type === 'duration' && reference.id
    ? included.filter(row => row?.type === 'duration' && row.id === reference.id) : [];
  const directPresent = attr.duration !== undefined && attr.duration !== null && attr.duration !== '';
  const full = value => typeof value === 'string' && ['full_game', 'full', 'game'].includes(value.trim().toLowerCase());
  const linkedName = matching.length === 1 ? matching[0].attributes?.name : null;
  // A conflicting, missing, or ambiguous declared relationship must not be overridden.
  const valid = reference ? reference.type === 'duration' && matching.length === 1 && full(linkedName)
    && (!directPresent || full(attr.duration)) : directPresent && full(attr.duration);
  return { marketScope: valid ? 'full_game' : 'unknown',
    marketScopeSource: reference ? 'included_duration_relationship' : directPresent ? 'projection_duration_attribute' : 'missing_duration',
    durationEvidence: { attribute: attr.duration ?? null, relationship: reference || null,
      resourceName: linkedName, matchingResources: matching.length } };
}
function quoteDetails(projection, included) {
  projection = projection && typeof projection === 'object' ? projection : {};
  included = included.filter(item => item && typeof item === 'object');
  const attr = projection.attributes && typeof projection.attributes === 'object' ? projection.attributes : {};
  const playerId = projection.relationships?.new_player?.data?.id;
  const player = included.find(item => item.type === 'new_player' && item.id === playerId);
  const playerAttr = player?.attributes || {};
  const teamId = player?.relationships?.team?.data?.id || player?.relationships?.new_team?.data?.id;
  const team = included.find(item => ['team', 'new_team'].includes(item.type) && item.id === teamId)?.attributes || {};
  const scope = marketScopeDetails(projection, included);
  return { propId: String(projection.id || ''), playerName: playerAttr.display_name || playerAttr.name || null,
    providerPlayerId: playerId || null, playerTeam: teamCode(playerAttr.team) || teamCode(playerAttr.team_abbreviation) || teamCode(team.abbreviation),
    opponent: attr.description || null, statType: canonicalStatType(attr.stat_type) || attr.stat_type || null,
    sourceStatType: attr.stat_type || null, statMarketVersion: STAT_MARKET_VERSION, line: attr.line_score,
    startTime: attr.start_time || null, ...scope, oddsType: attr.odds_type || null,
    leagueId: attr.league_id ?? playerAttr.league_id ?? projection.relationships?.league?.data?.id ?? '7',
    leagueSource: 'requested_nba_league_7_feed', rawAttributes: attr };
}
function quoteIssues(quote, observedAt, now) {
  const issues = [];
  // Stable market exclusions come first; age remains independently visible.
  if (String(quote.leagueId) !== '7') issues.push('unsupported_league');
  if (quote.oddsType !== 'standard') issues.push('unsupported_odds_type');
  if (quote.marketScope !== 'full_game') issues.push('unsupported_market_scope');
  if (!quote.propId || typeof quote.playerName !== 'string' || !quote.playerName.trim() || typeof quote.statType !== 'string'
    || !quote.statType.trim() || !teamCode(String(quote.opponent || '').trim().replace(/^(?:@|vs\.?)\s*/i, ''))) issues.push('missing_market_identity');
  if (typeof quote.statType === 'string' && quote.statType.trim() && !canonicalStatType(quote.statType)) issues.push('unsupported_stat');
  if (typeof quote.line !== 'number' || !Number.isFinite(quote.line) || quote.line < 0) issues.push('invalid_line');
  const age = now - timestamp(observedAt);
  if (!Number.isFinite(age) || age < 0 || age > POLICY.observationTtlSeconds * 1000) issues.push('observation_stale_or_invalid');
  const start = timestamp(quote.startTime);
  if (!Number.isFinite(start)) issues.push('invalid_start_time');
  else {
    if (start - now <= POLICY.pregameCutoffSeconds * 1000) issues.push('pregame_cutoff');
    if (start - now > POLICY.maxEventLeadHours * 3600000) issues.push('event_too_far');
    try { seasonForTime(quote.startTime); } catch { issues.push('season_mismatch'); }
  }
  return issues;
}
function quoteIssue(quote, observedAt, now) { return quoteIssues(quote, observedAt, now)[0] || null; }

function increment(counts, key) {
  key = String(key ?? 'unknown');
  Object.defineProperty(counts, key, { value: (Object.hasOwn(counts, key) ? counts[key] : 0) + 1,
    enumerable: true, configurable: true, writable: true });
}

function recordDecisionSummary(summary, record) {
  const code = record.reasonCode || record.reason;
  increment(summary.reasons, code);
  for (const reason of new Set(record.reasonCodes || [])) if (reason !== code) increment(summary.additionalReasons, reason);
  for (const reason of new Set(record.qualityReasons || [])) increment(summary.qualityReasons, reason);
  if (code === 'unsupported_odds_type') increment(summary.unsupportedOddsTypes, record.quote.oddsType);
  if (code === 'unsupported_stat') increment(summary.unsupportedStats, record.quote.sourceStatType || record.quote.statType);
  if (code === 'observation_stale_or_invalid') summary.freshness[record.analysisStartedAt ? 'afterAnalysis' : 'beforeAnalysis'] += 1;
  if (record.researchDecision?.shouldPost && record.status !== 'selected') summary.scoreQualifiedButBlocked += 1;
}

function formatPollSummary(summary) {
  const reasons = summary.reasons || {};
  const lines = [
    `Fetched ${summary.fetched} | analyzed ${summary.analyzed} | selected ${summary.selected} | delivered ${summary.delivered}`,
    `Skipped: nonstandard=${reasons.unsupported_odds_type || 0}, unsupported_stats=${reasons.unsupported_stat || 0}, data_quality=${reasons.data_quality || 0}, quote_age_before=${summary.freshness?.beforeAnalysis || 0}, quote_age_after=${summary.freshness?.afterAnalysis || 0}, model_pass=${reasons.model_pass || 0}, errors=${summary.error}, deferred=${summary.deferred}`,
  ];
  if (Object.keys(summary.unsupportedStats || {}).length) lines.push(`Unsupported stats: ${JSON.stringify(summary.unsupportedStats)}`);
  if (Object.keys(summary.unsupportedOddsTypes || {}).length) lines.push(`Nonstandard lines: ${JSON.stringify(summary.unsupportedOddsTypes)}`);
  if (Object.keys(summary.qualityReasons || {}).length) lines.push(`Quality reasons (overlapping counts): ${JSON.stringify(summary.qualityReasons)}`);
  if (Object.keys(summary.additionalReasons || {}).length) lines.push(`Additional exclusions (overlapping counts): ${JSON.stringify(summary.additionalReasons)}`);
  const mainReasons = new Set(['unsupported_odds_type', 'unsupported_stat', 'data_quality', 'observation_stale_or_invalid',
    'model_pass', 'analysis_budget', 'qualified', 'shadow_only']);
  const otherReasons = Object.fromEntries(Object.entries(reasons).filter(([reason]) => !mainReasons.has(reason)));
  if (Object.keys(otherReasons).length) lines.push(`Other reasons: ${JSON.stringify(otherReasons)}`);
  if (summary.scoreQualifiedButBlocked) lines.push(`Score-qualified but blocked by other checks: ${summary.scoreQualifiedButBlocked}`);
  if (summary.delivery?.failed || summary.delivery?.skipped) lines.push(`Delivery: failed=${summary.delivery.failed}, skipped=${summary.delivery.skipped}, skip_reasons=${JSON.stringify(summary.delivery.skipReasons)}`);
  return lines;
}

function researchStore(root) {
  const snapshots = path.join(root, 'snapshots');
  fs.mkdirSync(snapshots, { recursive: true });
  return {
    snapshot(value) {
      const content = JSON.stringify(canonical(value));
      const id = crypto.createHash('sha256').update(content).digest('hex');
      const target = path.join(snapshots, `${id}.json`);
      if (fs.existsSync(target)) {
        if (fs.readFileSync(target, 'utf8') !== content) throw new Error(`Corrupt research snapshot ${id}`);
      } else {
        const temp = `${target}.${crypto.randomUUID()}.tmp`;
        try { fs.writeFileSync(temp, content, { flag: 'wx' }); fs.renameSync(temp, target); }
        finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
      }
      return id;
    },
    append(record) {
      const date = new Date(timestamp(record.observedAt)).toISOString().slice(0, 10);
      const directory = path.join(root, 'events');
      fs.mkdirSync(directory, { recursive: true });
      fs.appendFileSync(path.join(directory, `${date}.jsonl`), `${JSON.stringify(record)}\n`, 'utf8');
    },
  };
}

function providerCoverage(feed) {
  const rawTotal = feed.meta?.total ?? feed.meta?.total_count;
  const reportedTotal = rawTotal !== null && rawTotal !== undefined && Number.isSafeInteger(Number(rawTotal)) && Number(rawTotal) >= 0 ? Number(rawTotal) : null;
  const pages = Number(feed.meta?.total_pages ?? feed.meta?.pagination?.total_pages) || null;
  const hasNextPage = Boolean(feed.links?.next);
  const complete = hasNextPage || (reportedTotal !== null && reportedTotal > feed.data.length) || pages > 1
    ? false : reportedTotal === feed.data.length ? true : null;
  return { returned: feed.data.length, reportedTotal, reportedPages: pages, hasNextPage, complete };
}

async function collectFeed({ feed, observedAt, analyze, decide, store, mode = 'shadow', now = Date.now,
  maxAnalyses = Infinity, modelConfig = {}, deliver }) {
  if (!feed || !Array.isArray(feed.data) || (feed.included !== undefined && !Array.isArray(feed.included))) throw new Error('Malformed provider feed');
  if (!['shadow', 'live'].includes(mode)) throw new Error('Invalid collection mode');
  if (!Number.isFinite(timestamp(observedAt))) throw new Error('Invalid observedAt');
  const pollId = crypto.randomUUID();
  // The entire board is durable before any slower analysis or external delivery.
  const feedSnapshotId = store.snapshot(feed);
  const coverage = providerCoverage(feed);
  const summary = { reportingVersion: 2, fetched: feed.data.length, analyzed: 0, selected: 0, pass: 0,
    unsupported: 0, error: 0, deferred: 0, delivered: 0, reasons: {}, additionalReasons: {},
    qualityReasons: {}, unsupportedOddsTypes: {}, unsupportedStats: {}, scoreQualifiedButBlocked: 0,
    freshness: { beforeAnalysis: 0, afterAnalysis: 0 }, delivery: { attempted: 0, failed: 0, skipped: 0, skipReasons: {} } };
  store.append({ eventType: 'poll_started', pollId, observedAt, mode, feedSnapshotId, modelConfig, providerCoverage: coverage });
  for (let index = 0; index < feed.data.length; index += 1) {
    const quote = quoteDetails(feed.data[index], feed.included || []);
    const record = { eventType: 'candidate_decision', pollId, observedAt, mode, feedSnapshotId,
      candidateId: digest({ pollId, index, propId: quote.propId }), quote, modelConfig,
      policyVersion: POLICY.version, policyHash: POLICY_HASH, reportingVersion: 2 };
    record.reasonCodes = quoteIssues(quote, observedAt, now());
    let issue = record.reasonCodes[0];
    if (issue) {
      record.status = issue.startsWith('unsupported') ? 'unsupported' : 'pass';
      record.reason = issue;
    } else if (summary.analyzed >= maxAnalyses) {
      record.status = 'deferred'; record.reason = 'analysis_budget';
    } else {
      summary.analyzed += 1;
      record.analysisStartedAt = new Date(now()).toISOString();
      try {
        const analytics = await analyze(quote);
        if (!analytics || analytics.success === false) {
          record.status = analytics?.errorCode === 'unsupported_stat' ? 'unsupported' : 'error';
          record.reason = analytics?.errorCode || 'analytics_unavailable';
          record.error = analytics?.error || 'Analytics unavailable';
        } else {
          record.analyticsSnapshotId = store.snapshot(analytics);
          record.researchDecision = decide(analytics);
          if (analytics.dataQuality?.liveEligible !== true) {
            record.qualityReasons = analytics.dataQuality?.reasons || ['missing_data_quality'];
          }
          const postAnalysisIssues = quoteIssues(quote, observedAt, now());
          record.reasonCodes.push(...postAnalysisIssues);
          issue = postAnalysisIssues[0];
          const age = now() - timestamp(analytics.generatedAt);
          if (issue) { record.status = 'pass'; record.reason = issue; }
          else if (!Number.isFinite(age) || age < 0 || age > POLICY.analyticsCacheTtlSeconds * 1000) {
            record.status = 'pass'; record.reason = 'analytics_stale_or_invalid';
          } else if (analytics.inputProvenance?.season !== seasonForTime(quote.startTime)) {
            record.status = 'pass'; record.reason = 'analytics_wrong_season';
          } else if (analytics.policyHash !== POLICY_HASH || analytics.modelVersion !== POLICY.version) {
            record.status = 'pass'; record.reason = 'analytics_policy_mismatch';
          } else if (analytics.dataQuality?.liveEligible !== true) {
            record.status = 'pass'; record.reason = 'data_quality';
          } else if (!record.researchDecision.shouldPost) {
            record.status = 'pass'; record.reason = record.researchDecision.skipReason || 'model_pass'; record.reasonCode = 'model_pass';
          } else {
            record.status = 'selected'; record.reason = mode === 'shadow' ? 'shadow_only' : 'qualified';
          }
        }
      } catch (error) {
        record.status = 'error'; record.reason = 'analysis_error'; record.error = error.message;
      }
      record.analysisCompletedAt = new Date(now()).toISOString();
    }
    record.reasonCode = record.reasonCode || record.reason;
    record.reasonCodes = [...new Set([...record.reasonCodes, record.reasonCode])];
    record.evaluatedAt = new Date(now()).toISOString();
    store.append(record); // Failure to record a decision prevents delivery.
    summary[record.status] += 1;
    recordDecisionSummary(summary, record);
    if (record.status === 'selected' && mode === 'live' && deliver) {
      summary.delivery.attempted += 1;
      try {
        const delivery = await deliver(record);
        store.append({ eventType: 'candidate_delivery', pollId, candidateId: record.candidateId, observedAt,
          deliveredAt: new Date(now()).toISOString(), ...delivery });
        if (delivery.delivered) summary.delivered += 1;
        else { summary.delivery.skipped += 1; increment(summary.delivery.skipReasons, delivery.reason || 'not_delivered'); }
      } catch (error) {
        summary.delivery.failed += 1;
        store.append({ eventType: 'candidate_delivery', pollId, candidateId: record.candidateId, observedAt,
          delivered: false, error: error.message });
      }
    }
  }
  store.append({ eventType: 'poll_completed', pollId, observedAt, mode, feedSnapshotId,
    completedAt: new Date(now()).toISOString(), summary, providerCoverage: coverage });
  return { pollId, ...summary };
}

module.exports = { POLICY, POLICY_HASH, canonical, digest, timestamp, seasonForTime, contextIsStale,
  quoteDetails, quoteIssue, quoteIssues, researchStore, collectFeed, providerCoverage, marketScopeDetails, formatPollSummary };
