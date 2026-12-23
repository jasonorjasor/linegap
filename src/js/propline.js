// Gets NBA prop lines from PropLine (https://prop-line.com/docs) with the owner's own key.
// One request returns every upcoming game. PropLine's data stays on this computer or server and is never committed.
const API = 'https://api.prop-line.com/v1/sports/basketball_nba';
// The books the pick rules use. Changing this list changes the picks, so it needs a new rules version.
const BOOKS = ['draftkings', 'fanduel', 'pinnacle', 'betmgm', 'betrivers', 'fanatics', 'hardrock'];
// Saved with each pick so they can be tested later. They come in the same request and are never used to make picks.
const SAVED_BOOKS = ['underdog', 'sleeper', 'dabble', 'parlayplay', 'pick6', 'prophetx', 'onexbet', 'eplay24', 'bovada', 'thescorebet', 'fliff'];
// Books that copy another book's prices. They are never requested and never counted as a book of their own.
const COPY_OF = Object.freeze({
  unibet: 'betrivers', betparx: 'betrivers', ballybet: 'betrivers',
  courtside: 'draftkings', dk_predictions: 'draftkings',
  bet99: 'sportzino',
});
const MAX_HOLD = 0.12; // A book taking a wider cut than this says little about the real chance.
const TIMEOUT_MS = 60000;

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
const MARKET_OF = Object.fromEntries(Object.entries(MARKETS).map(([key, stat]) => [stat, key]));
const GAME_MARKETS = ['spreads', 'totals'];
const REQUESTED = ['prizepicks', ...BOOKS, ...SAVED_BOOKS].filter(book => !COPY_OF[book]);

class PropLineError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

const HEADERS = key => ({ Accept: 'application/json', 'Accept-Encoding': 'gzip', 'User-Agent': 'linegap/1.0', 'X-API-Key': key });

async function ask(path, { key, fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
  if (!key) throw new PropLineError('PROPLINE_API_KEY is not set');
  const response = await fetchImpl(`${API}/${path}`, { headers: HEADERS(key), signal: AbortSignal.timeout(timeoutMs) });
  const left = Number.parseInt(response.headers.get('x-daily-remaining'), 10);
  const remaining = Number.isFinite(left) ? left : null;
  if (!response.ok) {
    const reason = { 401: 'the key was not accepted', 403: 'the plan does not include this', 429: 'no requests are left today' }[response.status] || 'it failed';
    throw new PropLineError(`PropLine said ${reason} (HTTP ${response.status})`, response.status);
  }
  return { response, remaining };
}

/**
 * Reads a JSON list one item at a time, so a large response never sits in memory whole.
 * The structural characters are plain ASCII, which never appear inside a multi-byte UTF-8 character.
 */
async function* listItems(chunks) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  let parts = null; // Pieces of the item being read
  for await (const chunk of chunks) {
    const bytes = chunk instanceof Uint8Array ? chunk : Buffer.from(chunk);
    let start = parts ? 0 : -1;
    for (let i = 0; i < bytes.length; i += 1) {
      const c = bytes[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (c === 92) escaped = true; // backslash
        else if (c === 34) inString = false;
        continue;
      }
      if (c === 34) inString = true;
      else if (c === 123 || c === 91) { // { [
        if (depth === 1 && !parts) { parts = []; start = i; }
        depth += 1;
      } else if (c === 125 || c === 93) { // } ]
        depth -= 1;
        if (depth === 1 && parts) {
          parts.push(bytes.subarray(start, i + 1));
          yield JSON.parse(Buffer.concat(parts).toString('utf8'));
          parts = null;
          start = -1;
        }
      }
    }
    if (parts && start >= 0) parts.push(Buffer.from(bytes.subarray(start)));
  }
  if (depth !== 0) throw new PropLineError('PropLine sent an incomplete list of games');
}

const KEEP_EVENT = ['id', 'commence_time', 'home_team', 'away_team', 'live'];
const KEEP_MARKET = ['key', 'period', 'line_type', 'suspended_at', 'team', 'last_update'];
const KEEP_OUTCOME = ['name', 'description', 'point', 'price', 'player_id', 'player_team', 'dfs_odds_type', 'side', 'last_seen_at', 'last_change_at'];
const only = (object, keys) => Object.fromEntries(keys.filter(k => object[k] !== undefined).map(k => [k, object[k]]));

/**
 * One game with only what the bot uses: PrizePicks' standard lines, every main line, the alternate lines at PrizePicks' numbers
 * (and at `alsoAt`, for picks waiting on their closing look), and the main game spread and total.
 * The rules' numbers come out the same as from the full game; tests check that.
 */
function compactEvent(event, alsoAt = new Map()) {
  const points = new Map([...alsoAt].map(([id, set]) => [id, new Set(set)]));
  const add = (id, point) => { if (!points.has(id)) points.set(id, new Set()); points.get(id).add(point); };
  for (const book of event.bookmakers || []) {
    if (book.key !== 'prizepicks') continue;
    for (const market of book.markets || []) {
      for (const o of market.outcomes || []) if (o.dfs_odds_type === 'standard' && o.player_id) add(`${o.player_id}|${market.key}`, o.point);
    }
  }
  const bookmakers = [];
  for (const book of event.bookmakers || []) {
    if (COPY_OF[book.key] || !REQUESTED.includes(book.key)) continue;
    const markets = [];
    for (const market of book.markets || []) {
      const game = GAME_MARKETS.includes(market.key);
      if (!(MARKETS[market.key] || game) || market.line_type === 'milestone' || (market.period && market.period !== 'full')) continue;
      if (game && (market.line_type !== 'main' || market.team)) continue; // Game spread and total only, not team totals
      let outcomes = market.outcomes || [];
      if (book.key === 'prizepicks') outcomes = outcomes.filter(o => o.dfs_odds_type === 'standard');
      else if (market.line_type !== 'main' && !game) outcomes = outcomes.filter(o => points.get(`${o.player_id}|${market.key}`)?.has(o.point));
      if (outcomes.length) markets.push({ ...only(market, KEEP_MARKET), outcomes: outcomes.map(o => only(o, KEEP_OUTCOME)) });
    }
    if (markets.length) bookmakers.push({ key: book.key, markets });
  }
  return { ...only(event, KEEP_EVENT), bookmakers };
}

/** The game as it is saved for later: the compact game, but with every PrizePicks line, and the extra numbers that were kept. */
function archiveEvent(event, compact, alsoAt = new Map()) {
  const all = (event.bookmakers || []).filter(book => book.key === 'prizepicks').map(book => ({
    key: book.key,
    markets: (book.markets || []).filter(market => MARKETS[market.key] && market.outcomes?.length)
      .map(market => ({ ...only(market, KEEP_MARKET), outcomes: market.outcomes.map(o => only(o, [...KEEP_OUTCOME, 'payout_multiplier'])) })),
  }));
  const extra = Object.fromEntries([...alsoAt].map(([id, points]) => [id, [...points]]));
  return { ...compact, extra_numbers: extra, bookmakers: [...all, ...compact.bookmakers.filter(book => book.key !== 'prizepicks')] };
}

/** Every upcoming game's lines in one request. `alsoAt` keeps alternate lines at extra numbers: Map of `nba:id|market` to a Set of numbers.
 * `onGame` gets each game as it is saved for later; an error there never reaches the picks. */
async function fetchLines({ key, fetchImpl, timeoutMs, alsoAt, onGame } = {}) {
  const read = event => {
    const compact = compactEvent(event, alsoAt);
    if (onGame) try { onGame(archiveEvent(event, compact, alsoAt)); } catch { /* The picks matter more */ }
    return compact;
  };
  const query = new URLSearchParams({ markets: [...Object.keys(MARKETS), ...GAME_MARKETS].join(','), bookmakers: REQUESTED.join(',') });
  const { response, remaining } = await ask(`odds?${query}`, { key, fetchImpl, timeoutMs });
  let events = [];
  if (response.body && typeof response.body[Symbol.asyncIterator] === 'function') {
    for await (const event of listItems(response.body)) events.push(read(event));
  } else {
    const all = await response.json();
    if (!Array.isArray(all)) throw new PropLineError('PropLine sent something other than a list of games');
    events = all.map(read);
  }
  return { events, remaining };
}

/** Today's and tomorrow's lineups, every game in one request. */
async function fetchLineups(options) {
  const { response, remaining } = await ask('lineups', options);
  return { data: await response.json(), remaining };
}

/** The league's injury report in one request. */
async function fetchInjuries(options) {
  const { response, remaining } = await ask('injuries', options);
  return { data: await response.json(), remaining };
}

function chanceOf(price) {
  return price < 0 ? -price / (100 - price) : 100 / (100 + price);
}

const median = values => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

/** Minutes between a time PropLine gave and now, to a tenth. */
const minutesSince = (now, time) => {
  const at = Date.parse(time);
  return Number.isFinite(at) ? Math.round((now - at) / 6000) / 10 : null;
};

/** For each player and market in one game: PrizePicks' standard lines, each book's main line, and each book's price at every number. */
function readSlots(event) {
  const slots = new Map();
  const slot = (player, market) => {
    const id = `${player}|${market}`;
    if (!slots.has(id)) slots.set(id, { prizepicks: new Map(), mains: new Map(), prices: new Map(), saved: new Map(), team: null });
    return slots.get(id);
  };
  for (const book of event.bookmakers || []) {
    const used = book.key === 'prizepicks' || BOOKS.includes(book.key);
    const saved = SAVED_BOOKS.includes(book.key);
    if (COPY_OF[book.key] || !(used || saved)) continue;
    for (const market of book.markets || []) {
      if (!MARKETS[market.key] || (market.period && market.period !== 'full') || market.suspended_at || market.line_type === 'milestone') continue;
      const pairs = new Map(); // `player|point` -> { Over, Under }
      for (const outcome of market.outcomes || []) {
        const player = outcome.player_id;
        if (!player || !['Over', 'Under'].includes(outcome.name) || typeof outcome.point !== 'number') continue;
        if (book.key === 'prizepicks' && outcome.dfs_odds_type !== 'standard') continue; // Goblins and demons pay differently
        const id = `${player}|${outcome.point}`;
        if (!pairs.has(id)) pairs.set(id, { player, name: outcome.description, point: outcome.point, team: outcome.player_team });
        const pair = pairs.get(id);
        pair[outcome.name] = outcome.price;
        if (outcome.last_seen_at && !(pair.seen > outcome.last_seen_at)) pair.seen = outcome.last_seen_at;
        if (outcome.last_change_at && !(pair.changed > outcome.last_change_at)) pair.changed = outcome.last_change_at;
      }
      for (const pair of pairs.values()) {
        const here = slot(pair.player, market.key);
        if (book.key === 'prizepicks') { here.prizepicks.set(pair.point, pair); if (pair.team) here.team = pair.team; continue; }
        const type = market.line_type || 'none';
        if (saved) { // Kept as raw prices. Pick'em apps often post the same price on every line, so no chance is worked out.
          const entry = here.saved.get(book.key) || { at: {} };
          if (type === 'main') Object.assign(entry, { line: pair.point, over: pair.Over ?? null, under: pair.Under ?? null });
          entry.at[pair.point] = [pair.Over ?? null, pair.Under ?? null];
          here.saved.set(book.key, entry);
          continue;
        }
        if (![pair.Over, pair.Under].every(price => typeof price === 'number' && Math.abs(price) >= 100)) continue;
        const over = chanceOf(pair.Over);
        const under = chanceOf(pair.Under);
        // The books' own line ignores books taking an unusual cut. Prices at the PrizePicks line keep them, as the tested rule did.
        if (type === 'main' && over + under - 1 >= -0.01 && over + under - 1 <= MAX_HOLD) here.mains.set(book.key, { line: pair.point, seen: pair.seen, changed: pair.changed });
        // A main line wins over the same number on the alternate ladder.
        const prices = here.prices.get(pair.point) || new Map();
        const rank = { main: 0, alternate: 1, none: 2 }[type] ?? 2;
        if (!prices.has(book.key) || rank < prices.get(book.key).rank) prices.set(book.key, { rank, type, more: over / (over + under), seen: pair.seen, changed: pair.changed });
        here.prices.set(pair.point, prices);
      }
    }
  }
  return slots;
}

/** The books' fair chance of More at one number, and how many books price it. */
function chanceAt(slot, point) {
  const chances = [...(slot?.prices.get(point) || new Map()).values()].map(price => price.more);
  return { chance: chances.length ? median(chances) : null, priceBooks: chances.length };
}

/**
 * Each standard PrizePicks line for a game that has not started, with:
 * - booksLine: the middle of the books' own main lines, and mainBooks: how many books set one
 * - chance: the books' fair chance of More at the PrizePicks line itself, and priceBooks: how many books price it
 * - extra: what is saved beside each pick and never used to make it (books by name, ages of their prices, the pick'em apps)
 */
function readLines(events, now = Date.now()) {
  const props = [];
  for (const event of events) {
    const tip = Date.parse(event.commence_time);
    if (event.live || !Number.isFinite(tip) || tip <= now) continue;
    for (const [id, here] of readSlots(event)) {
      if (here.prizepicks.size !== 1) continue; // None, or more than one standard line: nothing clear to compare
      const [[line, prizepicks]] = here.prizepicks;
      const [player, market] = id.split('|');
      const mains = [...here.mains.values()].map(main => main.line);
      const { chance, priceBooks } = chanceAt(here, line);
      const age = item => ({ seenMinutes: minutesSince(now, item.seen), changedMinutes: minutesSince(now, item.changed) });
      props.push({
        eventId: String(event.id), tip: new Date(tip).toISOString(), game: `${event.away_team} at ${event.home_team}`,
        playerId: player.replace(/^nba:/, ''), player: prizepicks.name, stat: MARKETS[market], line,
        booksLine: mains.length ? median(mains) : null, mainBooks: mains.length, chance, priceBooks,
        extra: {
          team: here.team,
          prizepicks: age(prizepicks),
          mains: Object.fromEntries([...here.mains].map(([book, main]) => [book, { line: main.line, ...age(main) }])),
          prices: Object.fromEntries([...(here.prices.get(line) || new Map())].map(([book, price]) => [book, { more: Math.round(price.more * 1e4) / 1e4, type: price.type, ...age(price) }])),
          saved: Object.fromEntries([...here.saved].map(([book, entry]) => [book, { line: entry.line ?? null, over: entry.over ?? null, under: entry.under ?? null, atLine: entry.at[line] || null }])),
        },
      });
    }
  }
  return props;
}

/** One player's line and the books' view of it in a game, for the closing look. Null if the game is not in the list. */
function lookAt(events, { eventId, playerId, stat, line }, now = Date.now()) {
  const event = events.find(e => String(e.id) === String(eventId));
  if (!event) return null;
  const here = readSlots(event).get(`nba:${playerId}|${MARKET_OF[stat]}`);
  const mains = here ? [...here.mains.values()].map(main => main.line) : [];
  const standard = here ? [...here.prizepicks.keys()] : [];
  const current = standard.length === 1 ? standard[0] : null;
  return {
    prizepicksLine: current, prizepicksLines: standard.length,
    booksLine: mains.length ? median(mains) : null, mainBooks: mains.length,
    atPickLine: chanceAt(here, line), atCurrentLine: current === null ? null : chanceAt(here, current),
    minutesToTip: Math.round((Date.parse(event.commence_time) - now) / 6000) / 10,
  };
}

/** The players in a game with any line up now, at PrizePicks or at a book that sets its own. */
function playersListed(event) {
  return new Set([...readSlots(event)].filter(([, here]) => here.prizepicks.size || here.mains.size).map(([id]) => id.split('|')[0].replace(/^nba:/, '')));
}

/** The main point spread (home team's number) and game total, as the middle of the rule's books that post them. */
function readGame(event) {
  const spreads = [];
  const totals = [];
  const nickname = name => String(name || '').split(' ').slice(1).join(' ');
  for (const book of event.bookmakers || []) {
    if (!BOOKS.includes(book.key)) continue;
    for (const market of book.markets || []) {
      if (market.line_type !== 'main' || market.team || (market.period && market.period !== 'full') || market.suspended_at) continue;
      for (const o of market.outcomes || []) {
        if (typeof o.point !== 'number') continue;
        if (market.key === 'totals' && o.name === 'Over') totals.push(o.point);
        const home = o.side ? o.side === 'home' : Boolean(nickname(o.name)) && String(event.home_team).endsWith(nickname(o.name));
        if (market.key === 'spreads' && home) spreads.push(o.point);
      }
    }
  }
  return {
    homeSpread: spreads.length ? median(spreads) : null, spreadBooks: spreads.length,
    total: totals.length ? median(totals) : null, totalBooks: totals.length,
  };
}

module.exports = {
  BOOKS, COPY_OF, GAME_MARKETS, MARKETS, MARKET_OF, PropLineError, REQUESTED, SAVED_BOOKS,
  compactEvent, fetchInjuries, fetchLineups, fetchLines, listItems, lookAt, playersListed, readGame, readLines, readSlots,
};
