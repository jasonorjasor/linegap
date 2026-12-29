-- The live picks database. It is rebuilt from the append-only JSONL files, which stay the permanent record.
-- src/js/picks_db.js fills the tables. The views below answer the questions behind /results.

DROP VIEW IF EXISTS pick_labels;
DROP VIEW IF EXISTS pick_results;
DROP VIEW IF EXISTS latest_grades;
DROP VIEW IF EXISTS regraded_picks;
DROP TABLE IF EXISTS picks;
DROP TABLE IF EXISTS grades;
DROP TABLE IF EXISTS closes;
DROP TABLE IF EXISTS updates;

-- One row per saved line gap. kind: 'pick' (best), 'good', 'tracked' (saved, never posted),
-- or 'test' (a private test of another rule: never posted, and left out of /results).
-- The columns after has_details are NULL when a detail was not known, or not saved yet.
CREATE TABLE picks (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('pick', 'good', 'tracked', 'test')),
  rules TEXT NOT NULL,
  day TEXT NOT NULL,                 -- NBA game date (Eastern)
  tip TEXT NOT NULL,                 -- UTC
  tip_hour_eastern INTEGER NOT NULL,
  locked_at TEXT,
  event_id TEXT,
  player_id TEXT,
  player TEXT,
  stat TEXT,
  side TEXT NOT NULL CHECK (side IN ('More', 'Less')),
  line REAL NOT NULL,                -- PrizePicks
  books_line REAL,
  main_books INTEGER,
  side_chance REAL,                  -- The books' fair chance of our side
  has_details INTEGER NOT NULL,
  team TEXT,
  opponent TEXT,
  minutes_to_tip REAL,
  lineup_status TEXT,
  lineup_role TEXT,
  injuries_known INTEGER,
  injury_status TEXT,
  big_teammates_out INTEGER,
  big_teammates_in_doubt INTEGER,
  newest_move_minutes REAL,
  team_spread REAL,
  game_total REAL,
  schedule_known INTEGER,
  team_back_to_back INTEGER,
  opponent_back_to_back INTEGER,
  stat_group TEXT,
  same_game_picks INTEGER
);
CREATE INDEX picks_by_kind ON picks (kind, rules);

-- Every grade ever written, in order. A correction is a new row, never an edit.
CREATE TABLE grades (
  seq INTEGER PRIMARY KEY,
  pick_id TEXT NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('win', 'loss', 'push', 'void')),
  void_reason TEXT,
  actual REAL,
  minutes REAL,
  started INTEGER,
  overtime INTEGER,
  version INTEGER,
  graded_at TEXT
);
CREATE INDEX grades_by_pick ON grades (pick_id, seq);

-- Where the lines stood just before tip.
CREATE TABLE closes (
  pick_id TEXT PRIMARY KEY,
  closed_at TEXT,
  missing INTEGER NOT NULL,
  prizepicks_line REAL,
  prizepicks_moved INTEGER,
  books_line REAL,
  side_chance REAL,
  clv_chance REAL,                   -- Closing-line value: above 0 means the books moved toward our side
  clv_line REAL,
  at_tip TEXT                        -- The chance above against the bar the pick had to meet (src/js/tip_status.js)
);

-- Good picks that turned bad after they were posted: 'turned' (the books stopped favoring them) or 'gone' (every line taken down).
CREATE TABLE updates (
  pick_id TEXT NOT NULL,
  why TEXT NOT NULL CHECK (why IN ('turned', 'gone')),
  flagged_at TEXT NOT NULL,
  side_chance REAL,
  books_line REAL,
  prizepicks_line REAL
);

CREATE VIEW latest_grades AS
SELECT pick_id, result, void_reason, actual, minutes, started, overtime, version, graded_at
FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY pick_id ORDER BY seq DESC) AS newest FROM grades)
WHERE newest = 1;

-- Picks whose result changed at any point.
CREATE VIEW regraded_picks AS
SELECT DISTINCT pick_id
FROM (SELECT pick_id, result, LAG(result) OVER (PARTITION BY pick_id ORDER BY seq) AS before FROM grades)
WHERE result <> before;

-- One row per pick with its newest result and closing look. result is 'open' until it is graded.
CREATE VIEW pick_results AS
SELECT p.*,
  COALESCE(g.result, 'open') AS result, g.void_reason, g.actual, g.minutes, g.started, g.overtime,
  CASE WHEN c.missing = 0 THEN 1 ELSE 0 END AS has_close, c.prizepicks_moved, c.clv_chance, c.clv_line,
  c.side_chance AS tip_chance, c.books_line AS tip_books_line, COALESCE(c.at_tip, 'No price to check') AS at_tip
FROM picks p
LEFT JOIN latest_grades g ON g.pick_id = p.id
LEFT JOIN closes c ON c.pick_id = p.id;

-- pick_results with a label for each way the record is split. Rows saved before details existed say so.
CREATE VIEW pick_labels AS
SELECT r.*,
  CASE WHEN tip_hour_eastern < 19 THEN 'before 7 p.m.' WHEN tip_hour_eastern < 21 THEN '7 to 8:59 p.m.' ELSE '9 p.m. or later' END AS by_tip_time,
  CASE WHEN NOT has_details THEN 'no details saved' WHEN minutes_to_tip IS NULL THEN 'unknown'
    WHEN minutes_to_tip < 20 THEN 'under 20' WHEN minutes_to_tip < 30 THEN '20 to 29' WHEN minutes_to_tip < 120 THEN '30 min to 2 hours'
    WHEN minutes_to_tip < 240 THEN '2 to 4 hours' WHEN minutes_to_tip < 480 THEN '4 to 8 hours' ELSE '8 hours or more' END AS by_minutes_to_tip,
  CASE WHEN NOT has_details THEN 'no details saved' ELSE COALESCE(lineup_status, 'unknown') END AS by_lineup,
  CASE WHEN NOT has_details THEN 'no details saved' ELSE COALESCE(lineup_role, 'not listed') END AS by_role,
  CASE WHEN NOT has_details THEN 'no details saved' WHEN NOT injuries_known THEN 'unknown' ELSE COALESCE(injury_status, 'not listed') END AS by_injury,
  CASE WHEN NOT has_details THEN 'no details saved' WHEN big_teammates_out IS NULL THEN 'unknown' WHEN big_teammates_out > 0 THEN 'yes' ELSE 'no' END AS by_teammate_out,
  CASE WHEN NOT has_details THEN 'no details saved' WHEN big_teammates_in_doubt IS NULL THEN 'unknown' WHEN big_teammates_in_doubt > 0 THEN 'yes' ELSE 'no' END AS by_teammate_in_doubt,
  CASE WHEN NOT has_details THEN 'no details saved' WHEN newest_move_minutes IS NULL THEN 'unknown'
    WHEN newest_move_minutes < 30 THEN 'within 30 min' WHEN newest_move_minutes < 120 THEN '30 min to 2 hours' ELSE 'over 2 hours' END AS by_line_move,
  CASE WHEN main_books IS NULL THEN 'unknown' WHEN main_books < 4 THEN '2 or 3' WHEN main_books < 6 THEN '4 or 5' ELSE '6 or 7' END AS by_books,
  CASE WHEN books_line IS NULL OR line = 0 THEN 'unknown' WHEN ABS(books_line - line) / line < 0.05 THEN 'under 5%'
    WHEN ABS(books_line - line) / line < 0.1 THEN '5 to 10%' WHEN ABS(books_line - line) / line < 0.2 THEN '10 to 20%' ELSE '20% or more' END AS by_gap,
  CASE WHEN side_chance IS NULL THEN 'unknown' WHEN side_chance < 0.52 THEN 'under 52%' WHEN side_chance < 0.55 THEN '52 to 55%'
    WHEN side_chance < 0.58 THEN '55 to 58%' ELSE '58% or more' END AS by_chance,
  CASE WHEN NOT has_details THEN 'no details saved' WHEN team_spread IS NULL THEN 'unknown'
    WHEN ABS(team_spread) < 5 THEN 'under 5' WHEN ABS(team_spread) < 10 THEN '5 to 9.5' ELSE '10 or more' END AS by_spread,
  CASE WHEN NOT has_details THEN 'no details saved' WHEN game_total IS NULL THEN 'unknown'
    WHEN game_total < 220 THEN 'under 220' WHEN game_total < 232 THEN '220 to 231.5' ELSE '232 or more' END AS by_total,
  CASE WHEN NOT has_details THEN 'no details saved' WHEN NOT schedule_known THEN 'unknown'
    WHEN team_back_to_back THEN 'player''s team' WHEN opponent_back_to_back THEN 'opponent only' ELSE 'neither' END AS by_back_to_back,
  CASE WHEN NOT has_details THEN 'no details saved' ELSE COALESCE(stat_group, 'unknown') END AS by_stat_type,
  side AS by_side,
  CASE WHEN NOT has_details THEN 'no details saved' WHEN same_game_picks >= 2 THEN '2 or more' ELSE '1' END AS by_same_game,
  CASE WHEN NOT has_close OR clv_chance IS NULL THEN 'no closing look' WHEN clv_chance > 0.005 THEN 'moved toward our side'
    WHEN clv_chance < -0.005 THEN 'moved away' ELSE 'about the same' END AS by_closing_value,
  at_tip AS by_at_tip,
  CASE WHEN NOT has_close THEN 'no closing look' WHEN prizepicks_moved IS NULL THEN 'unknown' WHEN prizepicks_moved THEN 'yes' ELSE 'no' END AS by_prizepicks_move,
  CASE WHEN result = 'open' THEN 'not graded yet' WHEN started IS NULL THEN 'unknown' WHEN started THEN 'yes' ELSE 'no' END AS by_started,
  CASE WHEN result = 'open' THEN 'not graded yet' WHEN overtime IS NULL THEN 'unknown' WHEN overtime THEN 'yes' ELSE 'no' END AS by_overtime,
  CASE WHEN kind <> 'good' THEN 'good picks only' WHEN day < '2026-12-23' THEN 'before updates started'
    WHEN EXISTS (SELECT 1 FROM updates u WHERE u.pick_id = r.id) THEN 'flagged' ELSE 'not flagged' END AS by_flagged
FROM pick_results r;
