// Optional vendor evaluation only; this does not switch the bot's data source.
const fetch = require('node-fetch');
const { FeedError, safeFailure } = require('./prizepicks_feed');
const BASE = 'https://api.the-odds-api.com/v4/sports/basketball_nba';
const MARKETS = ['player_points', 'player_rebounds', 'player_assists'];
function quota(headers) {
  return Object.fromEntries(['remaining', 'used', 'last'].map(key => {
    const raw = headers.get(`x-requests-${key}`);
    const value = raw === null || raw === '' ? NaN : Number(raw);
    return [key, Number.isFinite(value) && value >= 0 ? value : null];
  }));
}

async function checkOddsApi({ apiKey, request = fetch, now = Date.now } = {}) {
  const report = { checkedAt: new Date(now()).toISOString(), provider: 'the_odds_api',
    bookmaker: 'prizepicks', ok: false, integrationEnabled: false, requestsSent: 0 };
  if (!apiKey || /^(your_|optional_)/i.test(apiKey)) return { exitCode: 2, report: { ...report,
    code: 'configuration_missing', message: 'Add THE_ODDS_API_KEY to your local .env; do not paste the key into chat.' } };
  async function get(endpoint, parameters = {}) {
    const url = new URL(`${BASE}${endpoint}`);
    url.search = new URLSearchParams({ ...parameters, apiKey }).toString();
    report.requestsSent += 1;
    let response;
    let data;
    try {
      response = await request(url.toString(), { timeout: 15000, size: 8 * 1024 * 1024, redirect: 'manual' });
      report.quota = quota(response.headers);
      if (!response.ok) throw new FeedError('vendor_http_error',
        `The Odds API returned HTTP ${response.status}; no retry was attempted.`, { status: response.status });
      data = await response.json();
    } catch (error) {
      if (error instanceof FeedError) throw error;
      throw new FeedError('vendor_network_or_json_error', 'The Odds API request/read failed; no retry was attempted.');
    }
    return data;
  }
  try {
    const events = await get('/events'); // Documented as zero-credit event discovery.
    if (!Array.isArray(events)) throw new FeedError('vendor_invalid_feed', 'Invalid NBA event listing.');
    const event = events.filter(value => value && value.sport_key === 'basketball_nba'
      && /^[A-Za-z0-9_-]+$/.test(value.id || '') && /(?:Z|[+-]\d\d:\d\d)$/i.test(value.commence_time || '')
      && Date.parse(value.commence_time) > now() + 60000
      && Date.parse(value.commence_time) <= now() + 72 * 3600000)
      .sort((a, b) => Date.parse(a.commence_time) - Date.parse(b.commence_time))[0];
    if (!event) return { exitCode: 2, report: { ...report, code: 'no_upcoming_event',
      message: 'No eligible future NBA event within 72 hours; no odds request was made.' } };
    report.eventId = event.id;
    report.startTime = event.commence_time;
    report.requestedMarkets = MARKETS;
    const data = await get(`/events/${encodeURIComponent(event.id)}/odds`, {
      bookmakers: 'prizepicks', markets: MARKETS.join(','), dateFormat: 'iso', oddsFormat: 'american',
    });
    if (!data || data.id !== event.id || data.sport_key !== 'basketball_nba' || !Array.isArray(data.bookmakers)) {
      throw new FeedError('vendor_invalid_feed', 'Invalid/mismatched NBA event odds response.');
    }
    const books = data.bookmakers.filter(book => book?.key === 'prizepicks');
    const markets = books.flatMap(book => Array.isArray(book.markets) ? book.markets : [])
      .filter(market => MARKETS.includes(market?.key) && Array.isArray(market.outcomes));
    const lines = new Set();
    const freshLines = new Set();
    for (const market of markets) {
      const age = now() - Date.parse(market.last_update);
      const fresh = /(?:Z|[+-]\d\d:\d\d)$/i.test(market.last_update || '')
        && Number.isFinite(age) && age >= 0 && age <= 300000;
      for (const outcome of market.outcomes) {
        if (!outcome || !['Over', 'Under'].includes(outcome.name) || typeof outcome.description !== 'string'
          || !outcome.description.trim() || !Number.isFinite(outcome.point)) continue;
        const key = JSON.stringify([market.key, outcome.description, outcome.point]);
        lines.add(key);
        if (fresh) freshLines.add(key);
      }
    }
    report.linesReturned = lines.size;
    report.linesUpdatedWithinFiveMinutes = freshLines.size;
    report.ok = freshLines.size > 0;
    report.code = report.ok ? 'vendor_sample_available' : 'vendor_sample_unavailable_or_stale';
    report.message = 'One event and three markets tested; absence here does not establish whole-board coverage. This is not a live bot integration.';
    return { exitCode: report.ok ? 0 : 2, report };
  } catch (error) {
    return { exitCode: 1, report: { ...report, ...safeFailure(error) } };
  }
}

async function main() {
  if (process.argv.length > 2) {
    console.log('Usage: npm run feed:check:odds\nUses THE_ODDS_API_KEY from .env. At most two requests and up to three odds credits; no retries or Discord delivery.');
    process.exitCode = process.argv.length === 3 && process.argv[2] === '--help' ? 0 : 1;
    return;
  }
  require('dotenv').config({ quiet: true });
  const result = await checkOddsApi({ apiKey: process.env.THE_ODDS_API_KEY });
  console.log(JSON.stringify(result.report, null, 2));
  process.exitCode = result.exitCode;
}
if (require.main === module) main().catch(() => { console.error('Vendor diagnostic failed.'); process.exitCode = 1; });
module.exports = { checkOddsApi };
