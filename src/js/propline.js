// Gets NBA prop lines from PropLine (https://prop-line.com/docs) with the owner's own key.
// One request returns every upcoming game. PropLine's data stays on this computer or server and is never committed.
const API = 'https://api.prop-line.com/v1/sports/basketball_nba';
const BOOKS = ['draftkings', 'fanduel', 'pinnacle', 'betmgm', 'betrivers', 'fanatics', 'hardrock'];
const MAX_HOLD = 0.12; // A book taking a wider cut than this says little about the real chance.
const TIMEOUT_MS = 30000;

// PropLine's market names, and the names this bot uses everywhere else.
const MARKETS = {
  player_points: 'Points', player_rebounds: 'Rebounds', player_assists: 'Assists', player_threes: '3-PT Made',
  player_blocks: 'Blocks', player_steals: 'Steals', player_blocks_steals: 'Blks+Stls', player_turnovers: 'Turnovers',
  player_points_rebounds_assists: 'Pts+Rebs+Asts', player_points_rebounds: 'Pts+Rebs', player_points_assists: 'Pts+Asts',
  player_rebounds_assists: 'Rebs+Asts', player_fantasy_score: 'Fantasy Score',
  player_field_goals_attempted: 'Field Goals Attempted', player_field_goals_made: 'Field Goals Made',
  player_threes_attempted: '3-PT Attempted', player_twos_made: 'Two Pointers Made', player_twos_attempted: 'Two Pointers Attempted',
  player_free_throws_made: 'FT Made', player_free_throws_attempted: 'FT Attempted',
  player_offensive_rebounds: 'Offensive Rebounds', player_defensive_rebounds: 'Defensive Rebounds',
};

class PropLineError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function fetchLines({ key, fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
  if (!key) throw new PropLineError('PROPLINE_API_KEY is not set');
  const query = new URLSearchParams({ markets: Object.keys(MARKETS).join(','), bookmakers: ['prizepicks', ...BOOKS].join(',') });
  const response = await fetchImpl(`${API}/odds?${query}`, {
    headers: { Accept: 'application/json', 'User-Agent': 'pp-bot/1.0', 'X-API-Key': key },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const left = Number.parseInt(response.headers.get('x-daily-remaining'), 10);
  const remaining = Number.isFinite(left) ? left : null;
  if (!response.ok) {
    const reason = { 401: 'the key was not accepted', 403: 'the plan does not include this', 429: 'no requests are left today' }[response.status] || 'it failed';
    throw new PropLineError(`PropLine said ${reason} (HTTP ${response.status})`, response.status);
  }
  const events = await response.json();
  if (!Array.isArray(events)) throw new PropLineError('PropLine sent something other than a list of games');
  return { events, remaining };
}

function chanceOf(price) {
  return price < 0 ? -price / (100 - price) : 100 / (100 + price);
}

const median = values => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

/**
 * Each standard PrizePicks line for a game that has not started, with:
 * - booksLine: the middle of the books' own main lines, and mainBooks: how many books set one
 * - chance: the books' fair chance of More at the PrizePicks line itself, and priceBooks: how many books price it
 */
function readLines(events, now = Date.now()) {
  const props = [];
  for (const event of events) {
    const tip = Date.parse(event.commence_time);
    if (event.live || !Number.isFinite(tip) || tip <= now) continue;
    const slots = new Map();
    const slot = (player, market) => {
      const id = `${player}|${market}`;
      if (!slots.has(id)) slots.set(id, { prizepicks: new Map(), mains: new Map(), prices: new Map() });
      return slots.get(id);
    };
    for (const book of event.bookmakers || []) {
      if (book.key !== 'prizepicks' && !BOOKS.includes(book.key)) continue;
      for (const market of book.markets || []) {
        if (!MARKETS[market.key] || (market.period && market.period !== 'full') || market.suspended_at || market.line_type === 'milestone') continue;
        const pairs = new Map(); // `player|point` -> { Over, Under }
        for (const outcome of market.outcomes || []) {
          const player = outcome.player_id;
          if (!player || !['Over', 'Under'].includes(outcome.name) || typeof outcome.point !== 'number') continue;
          if (book.key === 'prizepicks' && outcome.dfs_odds_type !== 'standard') continue; // Goblins and demons pay differently
          const id = `${player}|${outcome.point}`;
          if (!pairs.has(id)) pairs.set(id, { player, name: outcome.description, point: outcome.point });
          pairs.get(id)[outcome.name] = outcome.price;
        }
        for (const pair of pairs.values()) {
          const here = slot(pair.player, market.key);
          if (book.key === 'prizepicks') { here.prizepicks.set(pair.point, pair.name); continue; }
          if (![pair.Over, pair.Under].every(price => typeof price === 'number' && Math.abs(price) >= 100)) continue;
          const over = chanceOf(pair.Over);
          const under = chanceOf(pair.Under);
          const type = market.line_type || 'none';
          // The books' own line ignores books taking an unusual cut. Prices at the PrizePicks line keep them, as the tested rule did.
          if (type === 'main' && over + under - 1 >= -0.01 && over + under - 1 <= MAX_HOLD) here.mains.set(book.key, pair.point);
          // A main line wins over the same number on the alternate ladder.
          const prices = here.prices.get(pair.point) || new Map();
          const rank = { main: 0, alternate: 1, none: 2 }[type] ?? 2;
          if (!prices.has(book.key) || rank < prices.get(book.key).rank) prices.set(book.key, { rank, more: over / (over + under) });
          here.prices.set(pair.point, prices);
        }
      }
    }
    for (const [id, here] of slots) {
      if (here.prizepicks.size !== 1) continue; // None, or more than one standard line: nothing clear to compare
      const [[line, name]] = here.prizepicks;
      const [player, market] = id.split('|');
      const mains = [...here.mains.values()];
      const chances = [...(here.prices.get(line) || new Map()).values()].map(price => price.more);
      props.push({
        eventId: String(event.id), tip: new Date(tip).toISOString(), game: `${event.away_team} at ${event.home_team}`,
        playerId: player.replace(/^nba:/, ''), player: name, stat: MARKETS[market], line,
        booksLine: mains.length ? median(mains) : null, mainBooks: mains.length,
        chance: chances.length ? median(chances) : null, priceBooks: chances.length,
      });
    }
  }
  return props;
}

module.exports = { BOOKS, MARKETS, PropLineError, fetchLines, readLines };
