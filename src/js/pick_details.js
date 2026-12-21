// What is saved beside each pick when it is made, so later tests can show which details matter.
// Nothing here changes which picks are made. The rules live in picks.js.

const TEAMS = {
  'Atlanta Hawks': 'ATL', 'Boston Celtics': 'BOS', 'Brooklyn Nets': 'BKN', 'Charlotte Hornets': 'CHA', 'Chicago Bulls': 'CHI',
  'Cleveland Cavaliers': 'CLE', 'Dallas Mavericks': 'DAL', 'Denver Nuggets': 'DEN', 'Detroit Pistons': 'DET', 'Golden State Warriors': 'GSW',
  'Houston Rockets': 'HOU', 'Indiana Pacers': 'IND', 'LA Clippers': 'LAC', 'Los Angeles Clippers': 'LAC', 'Los Angeles Lakers': 'LAL',
  'Memphis Grizzlies': 'MEM', 'Miami Heat': 'MIA', 'Milwaukee Bucks': 'MIL', 'Minnesota Timberwolves': 'MIN', 'New Orleans Pelicans': 'NOP',
  'New York Knicks': 'NYK', 'Oklahoma City Thunder': 'OKC', 'Orlando Magic': 'ORL', 'Philadelphia 76ers': 'PHI', 'Phoenix Suns': 'PHX',
  'Portland Trail Blazers': 'POR', 'Sacramento Kings': 'SAC', 'San Antonio Spurs': 'SAS', 'Toronto Raptors': 'TOR', 'Utah Jazz': 'UTA',
  'Washington Wizards': 'WAS',
};
const COMBOS = new Set(['Pts+Rebs+Asts', 'Pts+Rebs', 'Pts+Asts', 'Rebs+Asts', 'Blks+Stls', 'Fantasy Score']);
const SMALL_LINE = 1.5; // 0.5 and 1.5 lines (blocks, steals, threes) win or lose on one play
const BIG_MINUTES = 20; // A teammate who plays this much a game changes the minutes and shots left for others
const OUT = new Set(['out', 'out_first_half', 'doubtful', 'suspended', 'injured_list']);
const IN_DOUBT = new Set(['questionable', 'game_time_decision', 'day_to_day']);

const round = (value, places = 1) => (value === null || value === undefined || !Number.isFinite(value) ? null : Math.round(value * 10 ** places) / 10 ** places);
const middle = values => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const m = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[m] : (sorted[m - 1] + sorted[m]) / 2;
};

function statKind(stat, line) {
  const combo = COMBOS.has(stat);
  const small = line <= SMALL_LINE;
  return { group: small ? 'small line' : combo ? 'combo' : 'single', combo, smallLine: small };
}

/** The player's team and the game's two teams, from the lineups, the NBA's player list or PrizePicks' team name, in that order. */
function teamsOf(record, { event, lineup, context }) {
  const home = TEAMS[event?.home_team] || lineup?.teams?.find(t => t.home)?.team_abbr || null;
  const away = TEAMS[event?.away_team] || lineup?.teams?.find(t => !t.home)?.team_abbr || null;
  const listed = lineup?.teams?.find(t => (t.players || []).some(p => p.player_id === `nba:${record.playerId}`));
  const team = listed?.team_abbr || context?.players?.[record.playerId]?.[0] || TEAMS[record.extra?.team] || null;
  const side = team && team === home ? 'home' : team && team === away ? 'away' : null;
  return { team, home, away, side, opponent: side === 'home' ? away : side === 'away' ? home : null };
}

function lineupOf(record, lineup, team) {
  if (!lineup) return { status: 'unknown', role: null, playerStatus: null, why: 'no lineup posted for this game' };
  const side = lineup.teams?.find(t => t.team_abbr === team);
  if (!side) return { status: 'unknown', role: null, playerStatus: null, why: 'team not found in the lineup' };
  const player = (side.players || []).find(p => p.player_id === `nba:${record.playerId}`);
  return { status: side.status === 'confirmed' ? 'confirmed' : side.status === 'expected' ? 'expected' : 'unknown', role: player?.role || null, playerStatus: player?.status || null, updatedAt: side.updated_at || null };
}

// PropLine's code for a status ("out"), or the same from its text ("Day-To-Day" -> "day_to_day")
const statusOf = p => p.status_code || String(p.status || '').trim().toLowerCase().replace(/[\s-]+/g, '_') || null;

function injuriesOf(record, injuries, team, context) {
  if (!injuries) return { known: false, own: null, teammates: [], bigOut: null, bigInDoubt: null };
  const players = (injuries.players || []).map(p => ({ ...p, status_code: statusOf(p) }));
  const ownRow = players.find(p => p.player_id === `nba:${record.playerId}`);
  const mpg = id => context?.players?.[String(id).replace(/^nba:/, '')]?.[2] ?? null;
  const teammates = players
    .filter(p => team && p.team_abbr === team && p.player_id !== `nba:${record.playerId}` && (OUT.has(p.status_code) || IN_DOUBT.has(p.status_code)))
    .map(p => ({ name: p.player_name, status: p.status_code, mpg: mpg(p.player_id) }))
    .sort((a, b) => (b.mpg ?? -1) - (a.mpg ?? -1));
  const big = teammates.filter(t => t.mpg !== null && t.mpg >= BIG_MINUTES);
  return {
    known: true,
    own: ownRow ? { status: ownRow.status_code, detail: [ownRow.injury_type, ownRow.detail].filter(Boolean).join(', ') || null } : null,
    teammates,
    bigOut: context ? big.filter(t => OUT.has(t.status)).length : null,
    bigInDoubt: context ? big.filter(t => IN_DOUBT.has(t.status)).length : null,
  };
}

function pricesOf(extra = {}) {
  const mains = extra.mains || {};
  const prices = extra.prices || {};
  return {
    mainBooks: Object.keys(mains).sort(),
    priceBooks: Object.keys(prices).sort(),
    newestMoveMinutes: round(Math.min(...Object.values(mains).map(m => m.changedMinutes).filter(Number.isFinite))),
    middleMoveMinutes: round(middle(Object.values(mains).map(m => m.changedMinutes))),
    oldestSeenMinutes: round(Math.max(...Object.values(mains).map(m => m.seenMinutes).filter(Number.isFinite))),
    prizepicksMoveMinutes: extra.prizepicks?.changedMinutes ?? null,
    books: mains,
    atLine: prices,
  };
}

/**
 * Everything saved beside one locked record.
 * sources: { event, game (from readGame), lineups, injuries, context, sameGame: { picks, gaps } }. Any of them can be missing.
 */
function describe(record, { event = null, game = null, lineups = null, injuries = null, context = null, sameGame = null } = {}) {
  const lockedAt = Date.parse(record.lockedAt);
  const lineup = lineups?.games?.find(g => String(g.event_id) === String(record.eventId)) || null;
  const teams = teamsOf(record, { event, lineup, context });
  const spread = game?.homeSpread ?? null;
  const teamSpread = spread === null || !teams.side ? null : teams.side === 'home' ? spread : -spread;
  const played = context?.playedYesterday ? new Set(context.playedYesterday) : null;
  const gap = record.booksLine - record.line;
  return {
    timing: { minutesToTip: round((Date.parse(record.tip) - lockedAt) / 60000) },
    lineup: lineupOf(record, lineup, teams.team),
    injuries: injuriesOf(record, injuries, teams.team, context),
    prices: pricesOf(record.extra),
    gap: { points: round(gap, 2), percent: round((Math.abs(gap) / record.line) * 100), sideChance: round(record.sideChance, 4) },
    game: {
      team: teams.team, opponent: teams.opponent, side: teams.side,
      teamSpread, total: game?.total ?? null, spreadBooks: game?.spreadBooks ?? 0,
      backToBack: played ? { team: teams.team ? played.has(teams.team) : null, opponent: teams.opponent ? played.has(teams.opponent) : null } : null,
      seasonMinutes: context?.players?.[record.playerId]?.[2] ?? null,
    },
    stat: statKind(record.stat, record.line),
    sameGame,
    savedBooks: record.extra?.saved || {},
  };
}

module.exports = { BIG_MINUTES, SMALL_LINE, TEAMS, describe, statKind };
