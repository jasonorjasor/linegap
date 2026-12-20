// Shared market definitions: preflight, Python analytics, context, and grading.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bytes = fs.readFileSync(path.resolve(__dirname, '../../config/stat_markets.json'));
const registry = JSON.parse(bytes);
if (registry.version !== 'stat-markets-v1' || !registry.markets || typeof registry.markets !== 'object') {
  throw new Error('Unsupported stat-market registry');
}
const names = new Map();
const normalize = value => typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').toLowerCase() : '';
for (const [canonical, market] of Object.entries(registry.markets)) {
  if (!Array.isArray(market.aliases) || !['simple', 'fantasy', 'derived'].includes(market.type)
    || (market.type === 'derived' ? !['2PM', '2PA'].includes(market.formula)
      : !Array.isArray(market.keys) || !market.keys.length || market.keys.some(key => typeof key !== 'string'))) {
    throw new Error(`Invalid stat-market definition: ${canonical}`);
  }
  for (const label of [canonical, ...market.aliases]) {
    const key = normalize(label);
    if (!key || (names.has(key) && names.get(key) !== canonical)) throw new Error('Conflicting stat-market names');
    names.set(key, canonical);
  }
}
function canonicalStatType(value) { return names.get(normalize(value)) || null; }
module.exports = { canonicalStatType, MARKET_NAMES: Object.keys(registry.markets), STAT_MARKET_VERSION: registry.version,
  STAT_MARKET_HASH: crypto.createHash('sha256').update(bytes).digest('hex') };
