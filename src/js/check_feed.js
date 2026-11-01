const { safeFailure } = require('./prizepicks_feed');

async function checkFeed({ getBoard, now = Date.now } = {}) {
  const checkedAt = new Date(now()).toISOString();
  try {
    const board = await getBoard();
    const { providerCoverage } = require('./collection');
    return { exitCode: 0, report: { checkedAt, ok: true, provider: 'prizepicks_direct',
      boardReceived: true, ...providerCoverage(board),
      note: 'This verifies one returned response, not complete board coverage, analytics, or Discord delivery.' } };
  } catch (error) {
    const failure = safeFailure(error);
    const blocked = ['provider_challenge', 'provider_forbidden', 'provider_unauthorized', 'provider_rate_limited', 'provider_cooldown'].includes(failure.code);
    return { exitCode: blocked ? 2 : 1, report: { checkedAt, ok: false,
      provider: 'prizepicks_direct', boardReceived: false, ...failure } };
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length) {
    console.log('Usage: npm run feed:check\nOne direct PrizePicks board request; no NBA analytics, Discord login, or posting/grading writes.');
    process.exitCode = args.length === 1 && args[0] === '--help' ? 0 : 1;
    return;
  }
  const { fetchPrizePicksData } = require('./index');
  const result = await checkFeed({ getBoard: fetchPrizePicksData });
  console.log(JSON.stringify({ ...result.report, session: { cookieConfigured: Boolean(process.env.PRIZEPICKS_COOKIE) } }, null, 2));
  process.exitCode = result.exitCode;
}

if (require.main === module) main().catch(() => {
  console.error('Feed diagnostic failed before completion.'); process.exitCode = 1;
});
module.exports = { checkFeed };
