// Feed transport and diagnostics. Never log response bodies, cookies, or challenge URLs.
const DEFAULT_URL = 'https://api.prizepicks.com/projections?league_id=7&per_page=250&single_stat=true';
const DEFAULT_BACKOFF_MS = 300000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

class FeedError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'FeedError';
    this.code = code;
    this.details = { code, ...details };
  }
}

function challengeKind(text) {
  if (/captcha-delivery\.com|\bdatadome\b/i.test(text)) return 'datadome';
  if (/cf-chl-|\/cdn-cgi\/challenge-platform|cf_clearance|attention required[^\n]{0,40}cloudflare/i.test(text)) return 'cloudflare';
  if (/captcha|verify (?:that )?you are human|checking your browser/i.test(text)) return 'unidentified';
  return null;
}

function retryDelay(value, now, minimum) {
  if (!value || !String(value).trim()) return minimum;
  const raw = String(value).trim();
  const seconds = /^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : NaN;
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(raw) - now;
  return Number.isFinite(delay) ? Math.max(minimum, delay) : minimum;
}

function safeFailure(error) {
  if (error instanceof FeedError) return { ...error.details, message: error.message };
  // An arbitrary transport exception may contain credentials or a response URL.
  return { code: 'provider_error', message: 'Feed request failed; no board was received.' };
}

function createPrizePicksClient({ fetch, headers = () => ({}), now = Date.now, backoffMs = DEFAULT_BACKOFF_MS } = {}) {
  if (typeof fetch !== 'function') throw new Error('A fetch implementation is required');
  if (!Number.isFinite(backoffMs) || backoffMs <= 0) throw new Error('Invalid feed cooldown');
  let retryAt = 0;
  return {
    async getBoard() {
      const started = now();
      if (started < retryAt) {
        throw new FeedError('provider_cooldown', 'PrizePicks cooldown active; no request was sent.', {
          requestSent: false, retryAt: new Date(retryAt).toISOString(),
        });
      }
      let response;
      let text;
      try {
        response = await fetch(DEFAULT_URL, { headers: headers(), timeout: 15000,
          size: MAX_RESPONSE_BYTES, redirect: 'manual' });
        text = await response.text();
      } catch (error) {
        const timeout = ['request-timeout', 'body-timeout'].includes(error.type) || error.name === 'AbortError';
        throw new FeedError(timeout ? 'provider_timeout' : 'provider_network_error',
          timeout ? 'PrizePicks request timed out; no board was received.' : 'PrizePicks network/read failure; no board was received.',
          { status: response?.status ?? null, requestSent: true });
      }
      const status = response.status;
      const rateLimited = status === 429;
      // Inspect denied/non-JSON responses, not legitimate player or market text.
      let payload;
      try { payload = JSON.parse(text); } catch { /* Classified below. */ }
      const validBoard = payload && Array.isArray(payload.data)
        && (payload.included === undefined || Array.isArray(payload.included));
      const challenge = (!response.ok || !validBoard) ? challengeKind(text) : null;
      if (rateLimited || challenge || status === 403) {
        const delay = retryDelay(response.headers.get('retry-after'), now(), backoffMs);
        retryAt = now() + delay;
        const details = { status, requestSent: true, challenge, retryAt: new Date(retryAt).toISOString() };
        if (rateLimited) throw new FeedError('provider_rate_limited',
          'PrizePicks rate limited the request (429); cooldown active.', details);
        if (challenge) throw new FeedError('provider_challenge',
          `PrizePicks returned an access challenge (${challenge}, HTTP ${status}); no prop data was received. Cooldown is request pacing, not a fix for access.`, details);
        throw new FeedError('provider_forbidden',
          'PrizePicks denied the request (403); the response does not establish why. Cooldown active.', details);
      }
      if (!response.ok) throw new FeedError(status === 401 ? 'provider_unauthorized' : 'provider_http_error',
        `PrizePicks returned HTTP ${status}; no board was received.`, { status, requestSent: true });
      if (!validBoard) throw new FeedError('provider_invalid_feed',
        'PrizePicks returned an invalid board response.', { status, requestSent: true });
      return payload;
    },
  };
}

module.exports = { DEFAULT_URL, FeedError, challengeKind, retryDelay, safeFailure, createPrizePicksClient };
