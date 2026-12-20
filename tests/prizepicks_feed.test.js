const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Response } = require('node-fetch');
const { createPrizePicksClient, FeedError, safeFailure, retryDelay } = require('../src/js/prizepicks_feed');
const { checkFeed } = require('../src/js/check_feed');
const { checkOddsApi } = require('../src/js/check_odds_api');

const CLOCK = Date.parse('2026-10-31T18:00:00Z');
const board = { data: [{ id: 'test' }], included: [], meta: { total: 1 } };
function setup(status, body, responseHeaders = {}) {
  let time = CLOCK;
  const requests = [];
  const client = createPrizePicksClient({ now: () => time, headers: () => ({ 'X-Test-Secret': 'private-header' }),
    fetch: async (url, options) => {
      requests.push({ url, options });
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: responseHeaders });
    } });
  return { client, requests, advance: ms => { time += ms; } };
}

test('one canonical request returns the original board and bounds body/time/redirects', async () => {
  const { client, requests } = setup(200, board);
  assert.deepEqual(await client.getBoard(), board);
  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /^https:\/\/api\.prizepicks\.com\/projections\?/);
  assert.equal(requests[0].options.timeout, 15000);
  assert.equal(requests[0].options.redirect, 'manual');
  assert.ok(requests[0].options.size > 0);
});

test('DataDome denial produces useful redacted evidence, no URL variants or automatic challenge requests', async () => {
  const { client, requests } = setup(403, { url: 'https://geo.captcha-delivery.com/interstitial/?cid=secret-challenge' });
  await assert.rejects(client.getBoard(), error => {
    assert.equal(error.code, 'provider_challenge');
    assert.equal(error.details.challenge, 'datadome');
    assert.equal(error.details.status, 403);
    assert.equal(error.details.retryAt, new Date(CLOCK + 300000).toISOString());
    assert.doesNotMatch(JSON.stringify(safeFailure(error)), /secret-challenge|private-header|captcha-delivery/);
    return true;
  });
  await assert.rejects(client.getBoard(), error => error.code === 'provider_cooldown' && !error.details.requestSent);
  assert.equal(requests.length, 1);
});

test('generic 403 does not guess CAPTCHA, rate limiting, location, or account cause', async () => {
  const { client } = setup(403, 'Forbidden');
  await assert.rejects(client.getBoard(), error => error.code === 'provider_forbidden' && error.details.challenge === null);
});

test('Cloudflare HTML challenges are classified without suggesting cookie extraction', async () => {
  const { client } = setup(403, '<script src="/cdn-cgi/challenge-platform/x"></script>');
  await assert.rejects(client.getBoard(), error => error.details.challenge === 'cloudflare' && !/cookie/i.test(error.message));
});

test('a challenge returned with HTTP 200 never becomes a successful empty board', async () => {
  const { client } = setup(200, { url: 'https://geo.captcha-delivery.com/interstitial/?cid=private' });
  await assert.rejects(client.getBoard(), error => error.code === 'provider_challenge' && error.details.status === 200);
});

test('ordinary player/market text containing captcha is not an access challenge', async () => {
  const data = { data: [{ id: '1', attributes: { description: 'captcha' } }], included: [] };
  assert.deepEqual(await setup(200, data).client.getBoard(), data);
});

test('429 is rate limiting even when its response mentions a CAPTCHA', async () => {
  const { client, requests } = setup(429, 'captcha', { 'Retry-After': '900' });
  await assert.rejects(client.getBoard(), error => error.code === 'provider_rate_limited'
    && error.details.retryAt === new Date(CLOCK + 900000).toISOString());
  assert.equal(requests.length, 1);
});

test('Retry-After supports seconds and HTTP dates while respecting the minimum', () => {
  assert.equal(retryDelay('900', CLOCK, 300000), 900000);
  assert.equal(retryDelay(new Date(CLOCK + 900000).toUTCString(), CLOCK, 300000), 900000);
  for (const input of [null, '', ' ', '0', '-10', 'garbage', new Date(CLOCK - 1000).toUTCString()]) {
    assert.equal(retryDelay(input, CLOCK, 300000), 300000);
  }
});

test('403 honors a longer Retry-After too', async () => {
  const { client } = setup(403, 'Forbidden', { 'Retry-After': '600' });
  await assert.rejects(client.getBoard(), error => error.details.retryAt === new Date(CLOCK + 600000).toISOString());
});

test('cooldown allows a later attempt only after expiry', async () => {
  const { client, requests, advance } = setup(403, 'Forbidden');
  await assert.rejects(client.getBoard());
  advance(299999); await assert.rejects(client.getBoard());
  assert.equal(requests.length, 1);
  advance(1); await assert.rejects(client.getBoard());
  assert.equal(requests.length, 2);
});

test('401, 500 and redirects are HTTP failures with no fallback queries', async () => {
  for (const status of [401, 500, 302]) {
    const { client, requests } = setup(status, 'not data', { location: 'https://example.com/private' });
    await assert.rejects(client.getBoard(), error => error.details.status === status);
    assert.equal(requests.length, 1);
  }
});

test('invalid JSON and malformed successful board shapes fail closed', async () => {
  for (const body of ['<html>Not JSON</html>', 'null', '{}', '{"data":{}}', '{"data":[],"included":{}}']) {
    await assert.rejects(setup(200, body).client.getBoard(), error => error.code === 'provider_invalid_feed');
  }
  assert.deepEqual(await setup(200, { data: [] }).client.getBoard(), { data: [] });
});

test('timeouts and network errors do not leak underlying URLs or tokens', async () => {
  for (const type of ['request-timeout', 'body-timeout', 'system']) {
    const client = createPrizePicksClient({ fetch: async () => {
      throw Object.assign(new Error('https://example.com/?token=secret'), { type });
    } });
    await assert.rejects(client.getBoard(), error => {
      assert.equal(error.code, type === 'system' ? 'provider_network_error' : 'provider_timeout');
      assert.doesNotMatch(JSON.stringify(safeFailure(error)), /token|secret/);
      return true;
    });
  }
});

test('diagnostic success reports coverage without claiming live analytics or whole-board completeness', async () => {
  const result = await checkFeed({ getBoard: async () => ({ ...board, meta: { total: 10 } }), now: () => CLOCK });
  assert.equal(result.exitCode, 0); assert.equal(result.report.boardReceived, true);
  assert.equal(result.report.returned, 1); assert.equal(result.report.complete, false);
});

test('diagnostic uses nonzero exit codes for access blocks and operational errors', async () => {
  for (const [code, exitCode] of [['provider_challenge', 2], ['provider_rate_limited', 2], ['provider_timeout', 1]]) {
    let calls = 0;
    const result = await checkFeed({ getBoard: async () => { calls += 1; throw new FeedError(code, 'safe'); } });
    assert.equal(result.exitCode, exitCode); assert.equal(result.report.boardReceived, false);
    assert.equal(result.report.code, code); assert.equal(calls, 1);
  }
});

test('unclassified diagnostic failures are redacted', async () => {
  const result = await checkFeed({ getBoard: async () => { throw new Error('cookie=secret'); } });
  assert.equal(result.exitCode, 1); assert.doesNotMatch(JSON.stringify(result), /secret/);
});

const event = { id: 'event1', sport_key: 'basketball_nba', commence_time: '2026-10-31T23:00:00Z' };
function oddsData(overrides = {}) {
  return { ...event, bookmakers: [{ key: 'prizepicks', markets: [{ key: 'player_points',
    last_update: '2026-10-31T17:59:00Z', outcomes: [
      { name: 'Over', description: 'Test Player', point: 20.5 },
      { name: 'Under', description: 'Test Player', point: 20.5 },
    ] }] }], ...overrides };
}
function oddsRequest(events = [event], data = oddsData()) {
  const urls = [];
  return { urls, request: async url => {
    urls.push(url);
    return new Response(JSON.stringify(urls.length === 1 ? events : data), { status: 200,
      headers: { 'x-requests-remaining': '497', 'x-requests-last': '3' } });
  } };
}

test('vendor check without a key makes no requests', async () => {
  const stub = oddsRequest();
  const result = await checkOddsApi({ ...stub, now: () => CLOCK });
  assert.equal(result.exitCode, 2); assert.equal(result.report.code, 'configuration_missing');
  assert.equal(stub.urls.length, 0);
});

test('vendor check tests one event, PrizePicks only, and three markets without leaking the key', async () => {
  const stub = oddsRequest();
  const result = await checkOddsApi({ ...stub, apiKey: 'secret', now: () => CLOCK });
  assert.equal(result.exitCode, 0); assert.equal(stub.urls.length, 2);
  assert.equal(result.report.integrationEnabled, false);
  assert.equal(result.report.linesReturned, 1); // Over and Under are one line.
  assert.equal(result.report.quota.remaining, 497);
  assert.equal(new URL(stub.urls[1]).searchParams.get('bookmakers'), 'prizepicks');
  assert.equal(new URL(stub.urls[1]).searchParams.get('markets'), 'player_points,player_rebounds,player_assists');
  assert.doesNotMatch(JSON.stringify(result), /secret|apiKey=/);
});

test('vendor event discovery ignores started, malformed, non-NBA and distant events', async () => {
  const stub = oddsRequest([{ ...event, commence_time: '2026-10-30T23:00:00Z' },
    { ...event, sport_key: 'americanfootball_nfl' }, { ...event, id: '../../private' },
    { ...event, commence_time: '2027-01-01T23:00:00Z' }, { ...event, commence_time: '2026-10-31T23:00:00' }]);
  const result = await checkOddsApi({ ...stub, apiKey: 'secret', now: () => CLOCK });
  assert.equal(result.report.code, 'no_upcoming_event'); assert.equal(stub.urls.length, 1);
});

test('other bookmakers and alternate markets do not masquerade as PrizePicks standard lines', async () => {
  const data = oddsData();
  data.bookmakers.push({ ...data.bookmakers[0], key: 'fanduel' });
  data.bookmakers[0].markets = [{ ...data.bookmakers[0].markets[0], key: 'player_points_alternate' }];
  const result = await checkOddsApi({ ...oddsRequest([event], data), apiKey: 'secret', now: () => CLOCK });
  assert.equal(result.exitCode, 2); assert.equal(result.report.linesReturned, 0);
});

test('stale/missing/future market timestamps cannot pass the vendor freshness check', async () => {
  for (const stamp of [undefined, '2026-10-31T17:54:59Z', '2026-10-31T18:01:00Z', '2026-10-31T17:59:00']) {
    const data = oddsData(); data.bookmakers[0].markets[0].last_update = stamp;
    const result = await checkOddsApi({ ...oddsRequest([event], data), apiKey: 'secret', now: () => CLOCK });
    assert.equal(result.exitCode, 2); assert.equal(result.report.linesReturned, 1);
    assert.equal(result.report.linesUpdatedWithinFiveMinutes, 0);
  }
});

test('vendor rejects mismatched events and malformed responses', async () => {
  for (const data of [null, { ...oddsData(), id: 'wrong' }, { ...oddsData(), bookmakers: {} }]) {
    const result = await checkOddsApi({ ...oddsRequest([event], data), apiKey: 'secret', now: () => CLOCK });
    assert.equal(result.exitCode, 1); assert.equal(result.report.code, 'vendor_invalid_feed');
  }
});

test('vendor HTTP errors do not retry or expose response bodies and credentials', async () => {
  for (const status of [401, 403, 429, 500]) {
    let calls = 0;
    const result = await checkOddsApi({ apiKey: 'secret', request: async () => {
      calls += 1; return new Response('private-response-secret', { status });
    } });
    assert.equal(result.exitCode, 1); assert.equal(result.report.status, status); assert.equal(calls, 1);
    assert.doesNotMatch(JSON.stringify(result), /secret/);
  }
});

test('vendor network failures redact exception messages', async () => {
  const result = await checkOddsApi({ apiKey: 'secret', request: async () => { throw new Error('?apiKey=secret'); } });
  assert.equal(result.exitCode, 1); assert.equal(result.report.requestsSent, 1);
  assert.doesNotMatch(JSON.stringify(result), /secret/);
});
