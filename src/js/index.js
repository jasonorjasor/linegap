require('dotenv').config();
const { Client, GatewayIntentBits, EmbedBuilder } = require('discord.js');
const fetch = require('node-fetch');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { POLICY, POLICY_HASH, digest, timestamp, seasonForTime, contextIsStale, collectFeed, researchStore } = require('./collection');

const REQUIRED_ENV_VARS = ['DISCORD_TOKEN', 'CHANNEL_ID'];
const LOG_LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };
const LOG_LEVEL = process.env.LOG_LEVEL || 'info';
const POLL_INTERVAL_MS = parsePositiveInteger(process.env.POLL_INTERVAL_MS, 300000);
const PYTHON_BIN = process.env.PYTHON_BIN || 'python';
const PYTHON_TIMEOUT_MS = 60000;
const CONTEXT_REFRESH_TIMEOUT_MS = 180000;
const SEND_DELAY_MS = 2000;
const MIN_RECOMMENDATION_SCORE = parsePositiveNumber(process.env.MIN_RECOMMENDATION_SCORE, 6.5);
const MIN_SAMPLE_SIZE = parsePositiveInteger(process.env.MIN_SAMPLE_SIZE, 6);
const BEST_BET_SCORE = parsePositiveNumber(process.env.BEST_BET_SCORE, 8.0);
const WATCHLIST_SCORE = parsePositiveNumber(process.env.WATCHLIST_SCORE, 6.5);
const CONTEXT_CACHE_TTL_HOURS = parsePositiveNumber(process.env.CONTEXT_CACHE_TTL_HOURS, 24);
const CONTEXT_ENABLE_PACE = parseBoolean(process.env.CONTEXT_ENABLE_PACE, true);
const CONTEXT_ENABLE_OPPONENT = parseBoolean(process.env.CONTEXT_ENABLE_OPPONENT, true);
const CONTEXT_ENABLE_REST = parseBoolean(process.env.CONTEXT_ENABLE_REST, true);
const CONTEXT_ENABLE_ROLE = parseBoolean(process.env.CONTEXT_ENABLE_ROLE, true);
const BASE_DIR = path.resolve(__dirname, '..', '..');
const PYTHON_DIR = path.join(BASE_DIR, 'src', 'py');
const DATA_DIR = path.join(BASE_DIR, 'data');
const ACTIVE_DATA_DIR = path.join(DATA_DIR, 'active');
const SEEN_FILE = path.join(ACTIVE_DATA_DIR, 'seenProps.json');
const POSTED_ALERTS_FILE = path.join(ACTIVE_DATA_DIR, 'postedProps.jsonl');
let TEAM_CONTEXT_CACHE_FILE = path.resolve(process.env.CONTEXT_CACHE_FILE || path.join(ACTIVE_DATA_DIR, 'teamContextCache.json'));
const PRIZEPICKS_DEVICE_ID_FILE = path.join(ACTIVE_DATA_DIR, 'prizepicksDeviceId.json');
let prizePicksDeviceId = process.env.PRIZEPICKS_DEVICE_ID || null;
const PRIZEPICKS_COOKIE = process.env.PRIZEPICKS_COOKIE || '';
const PRIZEPICKS_URLS = [
  'https://api.prizepicks.com/projections?league_id=7&per_page=250&single_stat=true',
  'https://api.prizepicks.com/projections?league_id=7&per_page=250&single_stat=true&state=CA',
  'https://api.prizepicks.com/projections?league_id=7&per_page=250&single_stat=true&game_mode=pickem',
];
const PRIZEPICKS_USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 13_6) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.3 Safari/605.1.15',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0 Safari/537.36',
];
const PRIZEPICKS_HEADERS_BASE = {
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
  'Cache-Control': 'no-cache',
  Pragma: 'no-cache',
  Origin: 'https://app.prizepicks.com',
  Referer: 'https://app.prizepicks.com/',
  'X-Requested-With': 'XMLHttpRequest',
  'Sec-Fetch-Site': 'same-site',
  'Sec-Fetch-Mode': 'cors',
  'Sec-Fetch-Dest': 'empty',
  'Sec-CH-UA': '"Chromium";v="122", "Not(A:Brand";v="24", "Google Chrome";v="122"',
  'Sec-CH-UA-Mobile': '?0',
  'Sec-CH-UA-Platform': '"Windows"',
};
const PRIZEPICKS_BACKOFF_MS = parsePositiveInteger(process.env.PRIZEPICKS_BACKOFF_MS, 300000);
let prizePicksBackoffUntil = 0;
let prizePicksUaIndex = 0;

let client = null;
let collectionOptions = null;

function buildPrizePicksHeaders() {
  prizePicksDeviceId = prizePicksDeviceId || loadPrizePicksDeviceId();
  const ua = PRIZEPICKS_USER_AGENTS[prizePicksUaIndex % PRIZEPICKS_USER_AGENTS.length];
  const cookieHeader = PRIZEPICKS_COOKIE ? { Cookie: PRIZEPICKS_COOKIE } : {};
  return {
    ...PRIZEPICKS_HEADERS_BASE,
    'User-Agent': ua,
    ...cookieHeader,
    'X-Device-ID': prizePicksDeviceId,
  };
}

let seenProps = loadJsonObject(SEEN_FILE, 'seen props');
const statCache = {};
let isRunning = false;
let pollTimer = null;
let contextRefreshPromise = null;

function parsePositiveInteger(value, fallback) {
  if (!value) {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parsePositiveNumber(value, fallback) {
  if (!value) {
    return fallback;
  }
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function loadPrizePicksDeviceId() {
  try {
    if (fs.existsSync(PRIZEPICKS_DEVICE_ID_FILE)) {
      const raw = fs.readFileSync(PRIZEPICKS_DEVICE_ID_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.deviceId === 'string' && parsed.deviceId.trim()) {
        return parsed.deviceId.trim();
      }
    }
  } catch (error) {
    // Ignore and regenerate below.
  }

  const deviceId = crypto.randomUUID();
  try {
    ensureParentDir(PRIZEPICKS_DEVICE_ID_FILE);
    fs.writeFileSync(PRIZEPICKS_DEVICE_ID_FILE, JSON.stringify({ deviceId }), 'utf8');
  } catch (error) {
    // Ignore persistence errors; still return the generated id.
  }
  return deviceId;
}

function parseBoolean(value, fallback) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  return !['0', 'false', 'no', 'off'].includes(String(value).trim().toLowerCase());
}

function getLogLevelValue(level) {
  return Object.prototype.hasOwnProperty.call(LOG_LEVELS, level)
    ? LOG_LEVELS[level]
    : LOG_LEVELS.info;
}

function log(level, scope, message, extra) {
  const configuredLevel = getLogLevelValue(LOG_LEVEL);
  const messageLevel = getLogLevelValue(level);
  if (messageLevel > configuredLevel) {
    return;
  }

  const line = `[${scope}] ${message}`;
  if (level === 'error') {
    console.error(line, extra ?? '');
  } else if (level === 'warn') {
    console.warn(line, extra ?? '');
  } else {
    console.log(line, extra ?? '');
  }
}

function validateEnv() {
  const missing = REQUIRED_ENV_VARS.filter((name) => !process.env[name]);

  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }
  if (!Number.isFinite(POLL_INTERVAL_MS) || POLL_INTERVAL_MS <= 0) {
    throw new Error(`POLL_INTERVAL_MS must be a positive integer. Received: ${process.env.POLL_INTERVAL_MS}`);
  }
  if (BEST_BET_SCORE < WATCHLIST_SCORE) {
    throw new Error('BEST_BET_SCORE must be greater than or equal to WATCHLIST_SCORE.');
  }
  if (!Number.isFinite(CONTEXT_CACHE_TTL_HOURS) || CONTEXT_CACHE_TTL_HOURS <= 0) {
    throw new Error(`CONTEXT_CACHE_TTL_HOURS must be a positive number. Received: ${process.env.CONTEXT_CACHE_TTL_HOURS}`);
  }
}

function loadJsonObject(filePath, label) {
  if (!fs.existsSync(filePath)) {
    log('info', 'startup', `No ${label} file found; starting with empty state.`);
    return {};
  }

  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) {
      log('warn', 'startup', `${label} file is empty; starting with empty state.`);
      return {};
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('JSON root must be an object');
    }
    return parsed;
  } catch (error) {
    log('error', 'startup', `Failed to parse ${path.basename(filePath)}; starting with empty state.`, error.message);
    return {};
  }
}

function ensureParentDir(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

function saveSeenProps(nextSeenProps) {
  ensureParentDir(SEEN_FILE);
  fs.writeFileSync(SEEN_FILE, JSON.stringify(nextSeenProps, null, 2));
}

function appendPostedAlert(record) {
  ensureParentDir(POSTED_ALERTS_FILE);
  fs.appendFileSync(POSTED_ALERTS_FILE, `${JSON.stringify(record)}\n`, 'utf8');
}

function loadContextCacheMetadata() {
  if (!fs.existsSync(TEAM_CONTEXT_CACHE_FILE)) {
    return null;
  }

  try {
    const raw = JSON.parse(fs.readFileSync(TEAM_CONTEXT_CACHE_FILE, 'utf8'));
    return {
      generatedAt: raw.generatedAt || null,
      season: raw.season || null,
      source: raw.source || null,
      policyVersion: raw.policyVersion || null,
    };
  } catch (error) {
    log('warn', 'context', 'Failed to read team context cache metadata.', error.message);
    return null;
  }
}

function isSameLocalDay(a, b) {
  return a.getFullYear() === b.getFullYear()
    && a.getMonth() === b.getMonth()
    && a.getDate() === b.getDate();
}

function isContextCacheStale(metadata) {
  return contextIsStale(metadata,
    Date.now(), CONTEXT_CACHE_TTL_HOURS);
}

function isContextEnabled() {
  return CONTEXT_ENABLE_PACE || CONTEXT_ENABLE_OPPONENT || CONTEXT_ENABLE_REST || CONTEXT_ENABLE_ROLE;
}

function refreshContextCache() {
  return new Promise((resolve, reject) => {
    let output = '';
    let errors = '';
    let settled = false;

    const py = spawn(PYTHON_BIN, [path.join(PYTHON_DIR, 'refresh_team_context.py')], {
      cwd: BASE_DIR,
      env: { ...process.env, CONTEXT_CACHE_FILE: TEAM_CONTEXT_CACHE_FILE },
    });

    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      py.kill();
      reject(new Error(`Context refresh timed out after ${CONTEXT_REFRESH_TIMEOUT_MS}ms.`));
    }, CONTEXT_REFRESH_TIMEOUT_MS);

    py.stdout.on('data', (data) => {
      output += data.toString();
    });

    py.stderr.on('data', (data) => {
      errors += data.toString();
    });

    py.on('error', (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      reject(error);
    });

    py.on('close', (code) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);

      if (errors.trim()) {
        log('warn', 'context', `refresh stderr: ${errors.trim()}`);
      }

      if (code !== 0) {
        reject(new Error(output.trim() || `Context refresh exited with code ${code}`));
        return;
      }

      try {
        resolve(JSON.parse(output.trim()));
      } catch (error) {
        reject(new Error(`Invalid context refresh output: ${error.message}`));
      }
    });
  });
}

async function ensureContextCacheFresh() {
  if (!isContextEnabled()) {
    return;
  }

  const metadata = loadContextCacheMetadata();
  if (!isContextCacheStale(metadata)) {
    return;
  }

  if (contextRefreshPromise) {
    return contextRefreshPromise;
  }

  log('info', 'context', 'Refreshing daily team context cache.');
  contextRefreshPromise = refreshContextCache()
    .then((result) => {
      if (!result?.success) {
        throw new Error(result?.error || 'Unknown context refresh failure');
      }
      log('info', 'context', `Team context cache refreshed for season ${result.season}.`);
    })
    .catch((error) => {
      log('warn', 'context', 'Context refresh failed; continuing with cached or base model only.', error.message);
    })
    .finally(() => {
      contextRefreshPromise = null;
    });

  return contextRefreshPromise;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function classifyPythonError(result, fallback = 'unknown') {
  const errorText = String(result?.error || fallback).toLowerCase();
  if (errorText.includes('unknown stat type')) {
    return 'unknown_stat_type';
  }
  if (errorText.includes('player not found')) {
    return 'missing_player';
  }
  if (errorText.includes('timed out')) {
    return 'timeout';
  }
  return fallback;
}

function callPython(playerName, statType, line, gameHint, startTime, quote = {}) {
  return new Promise((resolve) => {
    let output = '';
    let errors = '';
    let settled = false;

    const args = [path.join(PYTHON_DIR, 'nba_stats.py'), playerName, statType, String(line)];
    args.push(String(gameHint || ''), String(startTime || ''));
    if (quote.playerTeam) args.push('--player-team', quote.playerTeam);
    if (collectionOptions?.asOf) args.push('--as-of', collectionOptions.asOf);
    if (collectionOptions?.gameLogs) args.push('--game-logs', collectionOptions.gameLogs);
    args.push('--context-cache', TEAM_CONTEXT_CACHE_FILE);
    args.push('--game-log-cache', path.join(collectionOptions?.outputDir || path.join(ACTIVE_DATA_DIR, 'research'), 'game_logs'));

    const py = spawn(PYTHON_BIN, args, { cwd: BASE_DIR });

    const timer = setTimeout(() => {
      if (settled) {
        return;
      }

      settled = true;
      py.kill();
      log('error', 'python', `Timed out for ${playerName} ${statType} after ${PYTHON_TIMEOUT_MS}ms.`);
      resolve({ success: false, error: 'Python timed out' });
    }, PYTHON_TIMEOUT_MS);

    py.stdout.on('data', (data) => {
      output += data.toString();
    });

    py.stderr.on('data', (data) => {
      errors += data.toString();
    });

    py.on('error', (error) => {
      if (settled) {
        return;
      }

      settled = true;
      clearTimeout(timer);
      log('error', 'python', `Failed to start Python for ${playerName} ${statType}.`, error.message);
      resolve({ success: false, error: `spawn_error:${error.message}` });
    });

    py.on('close', (code, signal) => {
      if (settled) {
        return;
      }

      settled = true;
      clearTimeout(timer);

      if (errors.trim()) {
        log('warn', 'python', `stderr for ${playerName} ${statType}: ${errors.trim()}`);
      }

      if (signal) {
        log('error', 'python', `Process exited via signal ${signal} for ${playerName} ${statType}.`);
        resolve({ success: false, error: `signal:${signal}` });
        return;
      }

      if (!output.trim()) {
        log('error', 'python', `No output returned for ${playerName} ${statType}. Exit code: ${code ?? 'unknown'}`);
        resolve({ success: false, error: code && code !== 0 ? `exit_code:${code}` : 'empty_output' });
        return;
      }

      try {
        const parsed = JSON.parse(output.trim());
        if (code && code !== 0 && parsed.success !== false) {
          parsed.success = false;
          parsed.error = parsed.error || `exit_code:${code}`;
        }
        resolve(parsed);
      } catch (error) {
        log('error', 'python', `Invalid JSON returned for ${playerName} ${statType}.`, error.message);
        resolve({ success: false, error: 'invalid_json' });
      }
    });
  });
}

async function getAnalytics(playerName, statType, line, gameHint, startTime, quote = {}) {
  const contextVersion = fs.existsSync(TEAM_CONTEXT_CACHE_FILE) ? digest(fs.readFileSync(TEAM_CONTEXT_CACHE_FILE, 'utf8')) : 'missing';
  const cacheKey = digest({ playerName, statType, line, gameHint, startTime, team: quote.playerTeam,
    contextVersion, model: collectionOptions?.modelConfig, asOf: collectionOptions?.asOf });
  const cached = statCache[cacheKey];
  if (cached && Date.now() - cached.cachedAt < POLICY.analyticsCacheTtlSeconds * 1000) {
    log('debug', 'python', `Cache hit for ${playerName} ${statType} ${line}.`);
    return cached.analytics;
  }

  log('info', 'python', `Fetching analytics for ${playerName} ${statType} ${line}.`);
  const result = await callPython(playerName, statType, line, gameHint, startTime, quote);

  if (!result || !result.success) {
    const reason = classifyPythonError(result, result?.error ?? 'unknown');
    log('warn', 'python', `Analytics failed for ${playerName} ${statType}. Reason: ${reason}.`);
    return result || { success: false, error: reason };
  }

  for (const [key, entry] of Object.entries(statCache)) {
    if (Date.now() - entry.cachedAt >= POLICY.analyticsCacheTtlSeconds * 1000) delete statCache[key];
  }
  statCache[cacheKey] = { analytics: result.analytics, cachedAt: Date.now() };
  return result.analytics;
}

function getTierLabel(tier) {
  if (tier === 'best_bet') {
    return '🔥 Best Bet';
  }
  if (tier === 'watchlist') {
    return '👀 Watchlist';
  }
  return '⏭️ Skip';
}

function getRecommendationLabel(side) {
  if (side === 'over') {
    return 'Lean Over';
  }
  if (side === 'under') {
    return 'Lean Under';
  }
  return 'Pass';
}

function getRecommendationColor(analytics, tier) {
  if (!analytics || analytics.recommendedSide === 'pass') {
    return 0x808080;
  }
  if (tier === 'best_bet') {
    return analytics.recommendedSide === 'over' ? 0x00ff88 : 0xff6b6b;
  }
  if (tier === 'watchlist') {
    return analytics.recommendedSide === 'over' ? 0x66cc66 : 0xffaa00;
  }
  return 0x808080;
}

function decideRecommendation(analytics) {
  if (!analytics) {
    return {
      shouldPost: false,
      tier: 'skip',
      recommendation: 'pass',
      score: 0,
      skipReason: 'Analytics unavailable.',
    };
  }

  if (analytics.sampleSize < MIN_SAMPLE_SIZE) {
    return {
      shouldPost: false,
      tier: 'skip',
      recommendation: 'pass',
      score: analytics.recommendationStrength || 0,
      skipReason: `Sample too small (${analytics.sampleSize} clean games).`,
    };
  }

  if (analytics.recommendedSide === 'pass') {
    return {
      shouldPost: false,
      tier: 'skip',
      recommendation: 'pass',
      score: analytics.recommendationStrength || 0,
      skipReason: analytics.reasonSummary || 'Analytics recommended pass.',
    };
  }

  if ((analytics.recommendationStrength || 0) < MIN_RECOMMENDATION_SCORE) {
    return {
      shouldPost: false,
      tier: 'skip',
      recommendation: analytics.recommendedSide,
      score: analytics.recommendationStrength || 0,
      skipReason: `Recommendation score ${analytics.recommendationStrength}/10 is below post threshold.`,
    };
  }

  const tier = analytics.recommendationStrength >= BEST_BET_SCORE
    ? 'best_bet'
    : analytics.recommendationStrength >= WATCHLIST_SCORE
      ? 'watchlist'
      : 'skip';

  return {
    shouldPost: tier !== 'skip',
    tier,
    recommendation: analytics.recommendedSide,
    score: analytics.recommendationStrength,
    skipReason: tier === 'skip' ? 'Score did not meet watchlist threshold.' : null,
  };
}

function formatHomeAwaySplit(analytics) {
  const overHome = analytics.homeOverPct ?? 'N/A';
  const underHome = analytics.homeUnderPct ?? 'N/A';
  const overAway = analytics.awayOverPct ?? 'N/A';
  const underAway = analytics.awayUnderPct ?? 'N/A';
  const homeAvg = analytics.homeAvg ?? 'N/A';
  const awayAvg = analytics.awayAvg ?? 'N/A';
  const homeGames = analytics.homeGP ?? 0;
  const awayGames = analytics.awayGP ?? 0;

  return [
    `🏠 Home: **${homeAvg}** avg | O ${overHome}% / U ${underHome}% (${homeGames}G)`,
    `✈️ Away: **${awayAvg}** avg | O ${overAway}% / U ${underAway}% (${awayGames}G)`,
  ].join('\n');
}

function formatProbability(value) {
  if (value === null || value === undefined || Number.isNaN(value)) {
    return 'N/A';
  }
  return `${(Number(value) * 100).toFixed(1)}%`;
}

function formatNumber(value, digits) {
  if (value === null || value === undefined || Number.isNaN(value)) {
    return 'N/A';
  }
  return Number(value).toFixed(digits);
}

function buildEmbed(playerName, attr, lineChangeText, analytics, decision) {
  const line = attr.line_score;
  const color = getRecommendationColor(analytics, decision.tier);
  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(`🏀 PrizePicks NBA - ${playerName}`)
    .setFooter({ text: `PrizePicks NBA • Standard Lines Only • Sample: ${analytics?.sampleSize ?? '?'} clean games` })
    .setTimestamp();

  embed.addFields(
    { name: '📋 Stat', value: attr.stat_type, inline: true },
    { name: '🎯 Line', value: `**${line}**`, inline: true },
    { name: '📈 Movement', value: lineChangeText, inline: true },
    { name: '🏟️ Game', value: attr.description || 'TBD', inline: true },
    {
      name: '⏰ Start',
      value: attr.start_time
        ? new Date(attr.start_time).toLocaleString('en-US', {
          timeZone: 'America/New_York',
          hour: 'numeric',
          minute: '2-digit',
          hour12: true,
        })
        : 'TBD',
      inline: true,
    },
    { name: '🏷️ Tier', value: getTierLabel(decision.tier), inline: true },
  );

  if (!analytics) {
    embed.addFields({ name: '📊 Analytics', value: 'N/A', inline: false });
    return embed;
  }

  const edgeForSide = analytics.recommendedSide === 'under' ? -analytics.edge : analytics.edge;
  const edgePctForSide = analytics.recommendedSide === 'under' ? -analytics.edgePct : analytics.edgePct;
  const edgeSign = edgeForSide >= 0 ? '+' : '';
  const edgePctSign = edgePctForSide >= 0 ? '+' : '';
  const contextDelta = analytics.contextScoreDelta ?? 0;
  const contextDeltaSign = contextDelta >= 0 ? '+' : '';

  embed.addFields({
    name: '🧭 Recommendation',
    value: [
      `**${getRecommendationLabel(decision.recommendation)}**`,
      `Score: **${decision.score}/10**`,
      analytics.reasonSummary || 'No summary available.',
      analytics.contextSummary ? `Context: ${analytics.contextSummary}` : null,
    ].filter(Boolean).join('\n'),
    inline: false,
  });

  embed.addFields({
    name: `⚖️ Over vs Under (L${analytics.hitSampleSize} clean games)`,
    value: [
      `Over:  ${analytics.overBar} **${analytics.overHitRate}%** | Weighted **${analytics.overWeightedPct}%** | Score **${analytics.overScore}/10**`,
      `Under: ${analytics.underBar} **${analytics.underHitRate}%** | Weighted **${analytics.underWeightedPct}%** | Score **${analytics.underScore}/10**`,
      `Pushes: **${analytics.pushes}**`,
    ].join('\n'),
    inline: false,
  });

  embed.addFields({
    name: '📐 Averages and Edge',
    value: [
      `Mean: **${analytics.mean}** | Median: **${analytics.median}** | Std Dev: **${analytics.stdDev}**`,
      `Selected edge: **${edgeSign}${edgeForSide}** (${edgePctSign}${edgePctForSide}% vs line)`,
      `Volatility: **${analytics.volatility}** | Avg Minutes: **${analytics.avgMinutes}**`,
      `Base score: **${analytics.baseScore ?? analytics.recommendationStrength}/10** | Context delta: **${contextDeltaSign}${contextDelta}**`,
    ].join('\n'),
    inline: false,
  });

  if (analytics.projectionMethod || analytics.projectionMean !== undefined) {
    const lowConf = analytics.projectionLowConfidence
      ? `Yes${analytics.projectionConfidenceReasons && analytics.projectionConfidenceReasons.length > 0
        ? ` (${analytics.projectionConfidenceReasons.join(', ')})`
        : ''}`
      : 'No';
    const confidenceBand = analytics.projectionConfidenceBand ?? 'N/A';
    const familyStatus = analytics.projectionFamilyStatus ?? 'N/A';
    embed.addFields({
      name: '🔮 Projection (Full-role)',
      value: [
        `Method: **${analytics.projectionMethod ?? 'N/A'}** | Band: **${confidenceBand}** | Family: **${familyStatus}**`,
        `Low conf: **${lowConf}**`,
        `Proj mins: **${formatNumber(analytics.projectionMinutes, 1)}** | Proj rate: **${formatNumber(analytics.projectionRate, 4)}**`,
        `Proj mean: **${formatNumber(analytics.projectionMean, 2)}** | Std: **${formatNumber(analytics.projectionStd, 2)}**`,
        `P(over): **${formatProbability(analytics.pOverFull)}** | P(under): **${formatProbability(analytics.pUnderFull)}**`,
        `Adj P(over): **${formatProbability(analytics.pOverAdjusted)}** | Adj P(under): **${formatProbability(analytics.pUnderAdjusted)}** | Void: **${formatProbability(analytics.pVoid)}**`,
      ].join('\n'),
      inline: false,
    });
  }

  embed.addFields({
    name: '🏠 Home / Away Split',
    value: formatHomeAwaySplit(analytics),
    inline: false,
  });

  const last5 = analytics.games.slice(0, 5).map((game) => {
    let resultIcon = '➖';
    if (game.over) {
      resultIcon = '✅';
    } else if (game.under) {
      resultIcon = '❌';
    }
    const location = game.home ? '🏠' : '✈️';
    const rest = game.restDays !== null && game.restDays !== undefined ? ` | ${game.restDays}d rest` : '';
    return `${resultIcon}${location} ${game.date} - **${game.value}** (${game.minutes}min)${rest}`;
  }).join('\n');

  embed.addFields({
    name: '🗓️ Last 5 Clean Games',
    value: last5 || 'N/A',
    inline: false,
  });

  if (analytics.flaggedList && analytics.flaggedList.length > 0) {
    const flagged = analytics.flaggedList.map((game) => (
      `⚠️ ${game.date} ${game.matchup} - ${game.minutes}min (${game.flagReason})`
    )).join('\n');

    embed.addFields({
      name: '🚫 Excluded Games',
      value: flagged,
      inline: false,
    });
  }

  return embed;
}

async function fetchPrizePicksData() {
  if (Date.now() < prizePicksBackoffUntil) {
    const waitSeconds = Math.ceil((prizePicksBackoffUntil - Date.now()) / 1000);
    throw new Error(`PrizePicks backoff active for ${waitSeconds}s.`);
  }

  log('info', 'prizepicks', 'Fetching latest props.');
  let sawForbidden = false;
  let lastError = null;

  for (const url of PRIZEPICKS_URLS) {
    const response = await fetch(url, {
      headers: buildPrizePicksHeaders(),
      timeout: 15000,
    });
    if (response.ok) {
      return response.json();
    }
    let bodySnippet = '';
    try {
      const text = await response.text();
      bodySnippet = text ? text.slice(0, 160).replace(/\s+/g, ' ').trim() : '';
      if (bodySnippet) {
        log('warn', 'prizepicks', `Non-OK response body (truncated): ${bodySnippet}`);
      }
      if (text && /cloudflare|cf_clearance|attention required/i.test(text)) {
        log('warn', 'prizepicks', 'Response looks like a Cloudflare challenge. You may need a valid PRIZEPICKS_COOKIE from a browser session.');
      }
    } catch (error) {
      // ignore response body parse errors
    }
    log('warn', 'prizepicks', `PrizePicks request failed with status ${response.status} for ${url}.`);
    if (response.status === 403) {
      sawForbidden = true;
      prizePicksUaIndex = (prizePicksUaIndex + 1) % PRIZEPICKS_USER_AGENTS.length;
      lastError = new Error('PrizePicks request blocked (403).');
      break;
    }
    if (response.status === 429) {
      const retryAfter = response.headers.get('retry-after');
      const seconds = Number(retryAfter);
      const delay = retryAfter && Number.isFinite(seconds) ? Math.max(0, seconds * 1000)
        : Math.max(0, Date.parse(retryAfter) - Date.now()) || PRIZEPICKS_BACKOFF_MS;
      prizePicksBackoffUntil = Date.now() + Math.max(PRIZEPICKS_BACKOFF_MS, delay);
      throw new Error('PrizePicks rate limited (429); cooldown active.');
    }
    lastError = new Error(`PrizePicks request failed with status ${response.status}.`);
  }

  if (sawForbidden) {
    prizePicksBackoffUntil = Date.now() + PRIZEPICKS_BACKOFF_MS;
    throw new Error(`PrizePicks request blocked (403). Backing off for ${Math.round(PRIZEPICKS_BACKOFF_MS / 60000)}m.`);
  }

  throw lastError || new Error('PrizePicks request failed without a response.');
}

async function resolveChannel() {
  try {
    const channel = await client.channels.fetch(process.env.CHANNEL_ID);
    if (!channel || typeof channel.send !== 'function') {
      throw new Error('Configured channel is not a text channel');
    }
    return channel;
  } catch (error) {
    log('error', 'discord', 'Failed to resolve Discord channel.', error.message);
    throw error;
  }
}

function buildPlayerMap(data) {
  const playerMap = {};
  for (const item of data.included || []) {
    if (item.type === 'new_player') {
      playerMap[item.id] = item.attributes.display_name;
    }
  }
  return playerMap;
}

function buildAlertId(propId, postedAt, line, recommendedSide) {
  return [propId, postedAt, line, recommendedSide].join('|');
}

function buildPostedAlertRecord({ propId, playerName, attr, lineChangeText, decision, analytics }) {
  const postedAt = new Date().toISOString();
  const duration = String(attr.duration || '').toLowerCase();
  const marketScope = ['full_game', 'full', 'game'].includes(duration) ? 'full_game' : 'unknown';
  return {
    alertId: buildAlertId(propId, postedAt, attr.line_score, decision.recommendation),
    postedAt,
    propId,
    playerName,
    statType: attr.stat_type,
    line: attr.line_score,
    lineChangeText,
    recommendedSide: decision.recommendation,
    tier: decision.tier,
    score: decision.score,
    game: attr.description || null,
    startTime: attr.start_time || null,
    league: 'NBA',
    marketScope,
    marketScopeSource: 'nba_league_7_feed',
    nbaPlayerId: analytics.nbaPlayerId,
    modelVersion: analytics.modelVersion,
    policyHash: analytics.policyHash,
    analytics: {
      generatedAt: analytics.generatedAt,
      nbaPlayerId: analytics.nbaPlayerId,
      modelVersion: analytics.modelVersion,
      policyHash: analytics.policyHash,
      dataQuality: analytics.dataQuality,
      inputProvenance: analytics.inputProvenance,
      contextFlags: analytics.contextFlags,
      fantasyScoringVersion: analytics.fantasyScoringVersion,
      sampleSize: analytics.sampleSize,
      hitSampleSize: analytics.hitSampleSize,
      mean: analytics.mean,
      median: analytics.median,
      stdDev: analytics.stdDev,
      edge: analytics.edge,
      edgePct: analytics.edgePct,
      overHitRate: analytics.overHitRate,
      underHitRate: analytics.underHitRate,
      overWeightedPct: analytics.overWeightedPct,
      underWeightedPct: analytics.underWeightedPct,
      overScore: analytics.overScore,
      underScore: analytics.underScore,
      baseScore: analytics.baseScore,
      finalScore: analytics.finalScore,
      minutesBaseline: analytics.minutesBaseline,
      minutesRegimeCounts: analytics.minutesRegimeCounts,
      dnpRateWeighted: analytics.dnpRateWeighted,
      limitedRateWeighted: analytics.limitedRateWeighted,
      roleRiskPenalty: analytics.roleRiskPenalty,
      projectionMethod: analytics.projectionMethod,
      projectionConfidenceBand: analytics.projectionConfidenceBand,
      projectionFamilyStatus: analytics.projectionFamilyStatus,
      projectionMinutes: analytics.projectionMinutes,
      projectionRate: analytics.projectionRate,
      projectionMean: analytics.projectionMean,
      projectionStd: analytics.projectionStd,
      projectionSampleSizeFull: analytics.projectionSampleSizeFull,
      projectionSampleSizeLimited: analytics.projectionSampleSizeLimited,
      pOverFull: analytics.pOverFull,
      pUnderFull: analytics.pUnderFull,
      pOverAdjusted: analytics.pOverAdjusted,
      pUnderAdjusted: analytics.pUnderAdjusted,
      pVoid: analytics.pVoid,
      projectionLowConfidence: analytics.projectionLowConfidence,
      projectionConfidenceReasons: analytics.projectionConfidenceReasons,
      projectionInputs: analytics.projectionInputs,
      paceAdjustment: analytics.paceAdjustment,
      opponentAdjustment: analytics.opponentAdjustment,
      restAdjustment: analytics.restAdjustment,
      roleAdjustment: analytics.roleAdjustment,
      contextScoreDelta: analytics.contextScoreDelta,
      contextSummary: analytics.contextSummary,
      contextInputs: analytics.contextInputs,
      reasonSummary: analytics.reasonSummary,
    },
  };
}

function parseCollectionOptions(argv = process.argv.slice(2)) {
  const options = { mode: process.env.BOT_MODE || 'shadow', once: false,
    outputDir: path.resolve(process.env.RESEARCH_DATA_DIR || path.join(ACTIVE_DATA_DIR, 'research')),
    maxAnalyses: Infinity, noContextRefresh: false };
  const values = { '--feed': 'feed', '--output-dir': 'outputDir', '--game-logs': 'gameLogs',
    '--as-of': 'asOf', '--context-cache': 'contextCache', '--limit': 'maxAnalyses' };
  let explicitMode = null;
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--once') options.once = true;
    else if (flag === '--no-context-refresh') options.noContextRefresh = true;
    else if (flag === '--shadow' || flag === '--live') {
      const mode = flag.slice(2);
      if (explicitMode && explicitMode !== mode) throw new Error('Choose one collection mode');
      explicitMode = mode; options.mode = mode;
    } else if (values[flag]) {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`);
      options[values[flag]] = value;
    } else throw new Error(`Unknown collection option: ${flag}`);
  }
  if (!['shadow', 'live'].includes(options.mode)) throw new Error('BOT_MODE must be shadow or live');
  if (options.maxAnalyses !== Infinity) {
    if (!/^\d+$/.test(String(options.maxAnalyses))) throw new Error('--limit must be a nonnegative integer');
    options.maxAnalyses = Number(options.maxAnalyses);
    if (!Number.isSafeInteger(options.maxAnalyses)) throw new Error('--limit is too large');
  }
  if (options.feed && (!options.once || options.mode !== 'shadow')) throw new Error('--feed requires --once --shadow');
  if (options.asOf && (!options.feed || !options.gameLogs || !Number.isFinite(timestamp(options.asOf)))) throw new Error('--as-of requires a timezone-aware time and offline --feed/--game-logs');
  if (options.noContextRefresh && options.mode !== 'shadow') throw new Error('Context refresh may only be bypassed in shadow mode');
  options.outputDir = path.resolve(options.outputDir);
  if (options.gameLogs) options.noContextRefresh = true;
  return options;
}

function buildModelConfig() {
  const sources = ['src/js/index.js', 'src/js/collection.js', 'src/py/nba_stats.py', 'src/py/prediction_inputs.py',
    'src/py/season_policy.py', 'src/py/prop_utils.py', 'src/py/team_context.py', 'src/py/playtype_context.py'];
  return { version: POLICY.version, policyHash: POLICY_HASH,
    sourceHash: digest(sources.map(file => [file, fs.readFileSync(path.join(BASE_DIR, file), 'utf8')])),
    minimumScore: MIN_RECOMMENDATION_SCORE, minimumSample: MIN_SAMPLE_SIZE,
    bestBetScore: BEST_BET_SCORE, watchlistScore: WATCHLIST_SCORE,
    season: process.env.NBA_SEASON || 'auto', contextTtlHours: CONTEXT_CACHE_TTL_HOURS,
    contextFlags: { pace: CONTEXT_ENABLE_PACE, opponent: CONTEXT_ENABLE_OPPONENT, rest: CONTEXT_ENABLE_REST, role: CONTEXT_ENABLE_ROLE },
    playtypeConfig: Object.fromEntries(['ENABLE_PLAYTYPE_OPPONENT_BIAS', 'PLAYTYPE_CACHE_TTL_HOURS',
      'OPPONENT_BASELINE_WEIGHT', 'OPPONENT_PLAYTYPE_WEIGHT', 'OPPONENT_PLAYTYPE_MIN_SHARE',
      'OPPONENT_PLAYTYPE_MIN_POSS', 'OPPONENT_PLAYTYPE_MAX_TYPES'].map(key => [key, process.env[key] || null])) };
}

async function fetchPrizePicksProps() {
  const options = collectionOptions;
  const store = researchStore(options.outputDir);
  const clock = options.asOf ? () => timestamp(options.asOf) : Date.now;
  let observedAt = new Date(clock()).toISOString();
  try {
    const feed = options.feed ? JSON.parse(fs.readFileSync(options.feed, 'utf8').replace(/^\uFEFF/, '')) : await fetchPrizePicksData();
    observedAt = new Date(clock()).toISOString();
    const result = await collectFeed({ feed, observedAt, now: clock, mode: options.mode, maxAnalyses: options.maxAnalyses,
      modelConfig: { ...options.modelConfig, inputMode: options.feed ? 'supplied_feed' : 'provider_feed' }, store,
      analyze: quote => getAnalytics(quote.playerName, quote.statType, quote.line, quote.opponent, quote.startTime, quote),
      decide: decideRecommendation,
      deliver: async record => {
        const quote = record.quote;
        const previous = seenProps[quote.propId];
        if (previous?.line === quote.line && previous?.startTime === quote.startTime) return { delivered: false, reason: 'already_delivered' };
        const analytics = JSON.parse(fs.readFileSync(path.join(options.outputDir, 'snapshots', `${record.analyticsSnapshotId}.json`), 'utf8'));
        const channel = await resolveChannel();
        const { quoteIssue } = require('./collection');
        const issue = quoteIssue(quote, observedAt, Date.now());
        if (issue) return { delivered: false, reason: issue };
        const text = previous && previous.line !== quote.line ? `Moved from ${previous.line}` : 'New';
        const embed = buildEmbed(quote.playerName, quote.rawAttributes, text, analytics, record.researchDecision);
        const message = await channel.send({ embeds: [embed] });
        const posted = buildPostedAlertRecord({ propId: quote.propId, playerName: quote.playerName,
          attr: quote.rawAttributes, lineChangeText: text, decision: record.researchDecision, analytics });
        posted.discordMessageId = message.id;
        posted.research = { pollId: record.pollId, candidateId: record.candidateId,
          feedSnapshotId: record.feedSnapshotId, analyticsSnapshotId: record.analyticsSnapshotId };
        appendPostedAlert(posted);
        const next = { ...seenProps, [quote.propId]: { line: quote.line, startTime: quote.startTime, messageId: message.id } };
        saveSeenProps(next); seenProps = next;
        await sleep(SEND_DELAY_MS);
        return { delivered: true, messageId: message.id, alertId: posted.alertId };
      } });
    log('info', 'poll', JSON.stringify(result));
    return result;
  } catch (error) {
    store.append({ eventType: 'poll_failed', observedAt, mode: options.mode, error: error.message });
    throw error;
  }
}

async function runPollCycle() {
  if (isRunning) {
    log('warn', 'poll', 'Previous cycle still running; skipping this interval.');
    return;
  }

  isRunning = true;
  try {
    if (!collectionOptions.noContextRefresh) await ensureContextCacheFresh();
    return await fetchPrizePicksProps();
  } finally {
    isRunning = false;
  }
}

function startPolling() {
  runPollCycle().catch((error) => {
    log('error', 'poll', 'Initial poll failed unexpectedly.', error.message);
  });

  pollTimer = setInterval(() => {
    runPollCycle().catch((error) => {
      log('error', 'poll', 'Scheduled poll failed unexpectedly.', error.message);
    });
  }, POLL_INTERVAL_MS);

  log('info', 'startup', `Polling every ${POLL_INTERVAL_MS}ms.`);
}

async function bootstrap() {
  collectionOptions = parseCollectionOptions();
  if (collectionOptions.contextCache) TEAM_CONTEXT_CACHE_FILE = path.resolve(collectionOptions.contextCache);
  collectionOptions.modelConfig = buildModelConfig();
  seasonForTime(new Date().toISOString()); // Reject a stale explicit season before any request.
  if (collectionOptions.mode === 'shadow') {
    log('info', 'startup', 'Shadow collection: no Discord login, delivery, or legacy posting-state writes.');
    if (collectionOptions.once) await runPollCycle();
    else startPolling();
    return;
  }
  validateEnv();
  client = new Client({ intents: [GatewayIntentBits.Guilds] });
  client.once('ready', async () => {
    log('info', 'startup', `Bot online as ${client.user.tag}.`);
    if (collectionOptions.once) {
      try { await runPollCycle(); }
      catch (error) { log('error', 'poll', error.message); process.exitCode = 1; }
      finally { client.destroy(); }
    } else startPolling();
  });
  client.on('error', error => log('error', 'discord', error.message));
  await client.login(process.env.DISCORD_TOKEN);
}

if (require.main === module) {
  bootstrap().catch(error => { log('error', 'startup', error.message); process.exitCode = 1; });
}

module.exports = {
  parseCollectionOptions,
  buildModelConfig,
  buildPostedAlertRecord,
  buildAlertId,
  buildEmbed,
  decideRecommendation,
  getRecommendationLabel,
  getTierLabel,
};
