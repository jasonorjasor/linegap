// The SQL side of the pick record. The JSONL files stay the permanent record; this database is a copy built from them,
// so it can be deleted or redesigned at any time without losing a pick. Tables and views: sql/picks_schema.sql.
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { TIP_STATUS, tipStatus } = require('./tip_status');

const SCHEMA = path.resolve(__dirname, '..', '..', 'sql', 'picks_schema.sql');
const FIRST_RULES = '2026-12-20'; // Records from before the rules version was saved
const EASTERN_HOUR = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' });

const orNull = value => (value === undefined || value === null || Number.isNaN(value) ? null : value);
const flag = value => (value === true ? 1 : value === false ? 0 : null);
const text = value => (value === undefined || value === null ? null : String(value));

function pickRow(p) {
  const d = p.details;
  return {
    id: p.id, kind: p.kind, rules: p.rules || FIRST_RULES, day: p.day, tip: p.tip, tip_hour_eastern: Number(EASTERN_HOUR.format(new Date(p.tip))),
    locked_at: p.lockedAt, event_id: text(p.eventId), player_id: text(p.playerId), player: p.player, stat: p.stat, side: p.side,
    line: p.line, books_line: p.booksLine, main_books: p.mainBooks, side_chance: p.sideChance, has_details: d ? 1 : 0,
    team: d?.game?.team, opponent: d?.game?.opponent, minutes_to_tip: d?.timing?.minutesToTip,
    lineup_status: d?.lineup?.status, lineup_role: d?.lineup?.role, injuries_known: d ? flag(Boolean(d.injuries?.known)) : null,
    injury_status: d?.injuries?.own?.status, big_teammates_out: d?.injuries?.bigOut, big_teammates_in_doubt: d?.injuries?.bigInDoubt,
    newest_move_minutes: d?.prices?.newestMoveMinutes, team_spread: d?.game?.teamSpread, game_total: d?.game?.total,
    schedule_known: d ? flag(Boolean(d.game?.backToBack)) : null, team_back_to_back: flag(d?.game?.backToBack?.team),
    opponent_back_to_back: flag(d?.game?.backToBack?.opponent), stat_group: d?.stat?.group, same_game_picks: d?.sameGame?.picks,
  };
}

const gradeRow = (g, i) => ({
  seq: i + 1, pick_id: g.id, result: g.result, void_reason: g.reason, actual: g.actual, minutes: g.minutes,
  started: flag(g.started), overtime: flag(g.overtime), version: g.version, graded_at: g.gradedAt,
});

const closeRow = (c, pick) => ({
  pick_id: c.id, closed_at: c.closedAt, missing: c.missing ? 1 : 0, prizepicks_line: c.prizepicksLine, prizepicks_moved: flag(c.prizepicksMoved),
  books_line: c.booksLine, side_chance: c.sideChance, clv_chance: c.clv?.chance, clv_line: c.clv?.line,
  at_tip: pick ? TIP_STATUS[tipStatus(pick, c)].name : null,
});

const updateRow = u => ({ pick_id: u.id, why: u.why, flagged_at: u.at, side_chance: u.chance, books_line: u.booksLine, prizepicks_line: u.prizepicksLine });

function insert(db, table, rows, or = '') {
  if (!rows.length) return;
  const columns = Object.keys(rows[0]);
  const statement = db.prepare(`INSERT ${or} INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
  for (const row of rows) statement.run(...columns.map(column => orNull(row[column])));
}

/** Replaces everything in the database in one transaction: a failure leaves the last good copy in place. */
function load(db, { picks, grades, closes, updates = [] }) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(fs.readFileSync(SCHEMA, 'utf8'));
    insert(db, 'picks', picks.map(pickRow));
    insert(db, 'grades', grades.map(gradeRow));
    const byId = new Map(picks.map(p => [p.id, p]));
    insert(db, 'closes', closes.map(c => closeRow(c, byId.get(c.id))), 'OR REPLACE'); // The newest look counts
    insert(db, 'updates', updates.map(updateRow));
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return db;
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; } // A half-written last line from a crash is skipped
  });
}

const databaseFile = files => path.join(path.dirname(files.picks), 'picks.sqlite3');

/** Rebuilds the database from the saved files and returns it open. Close it when done. */
function build(files) {
  const data = { picks: readJsonl(files.picks), grades: readJsonl(files.grades), closes: readJsonl(files.closes), updates: files.updates ? readJsonl(files.updates) : [] };
  const file = databaseFile(files);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const attempt = () => {
    const db = new DatabaseSync(file, { timeout: 5000 });
    try { return load(db, data); } catch (error) { db.close(); throw error; }
  };
  try {
    return attempt();
  } catch (error) {
    if (!/not a database|malformed/i.test(error.message)) throw error;
    fs.rmSync(file); // Only a copy: a damaged one is made again
    return attempt();
  }
}

/** An in-memory database, for tests and one-off summaries. */
const inMemory = data => load(new DatabaseSync(':memory:'), data);

/** Runs one typed query against a fresh copy. The connection cannot write. */
function query(files, sql) {
  build(files).close();
  const db = new DatabaseSync(databaseFile(files), { readOnly: true });
  try { return db.prepare(sql).all().map(row => ({ ...row })); } finally { db.close(); }
}

module.exports = { build, inMemory, query };
