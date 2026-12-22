import sys
import unittest
from datetime import UTC, datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src" / "py"))
import grade_picks  # noqa: E402

ROW = {"PTS": 20, "REB": 5, "AST": 5, "STL": 1, "BLK": 1, "TOV": 4, "FGM": 8, "FGA": 15, "FG3M": 2, "FG3A": 5, "FTM": 2, "FTA": 2, "OREB": 1, "DREB": 4, "PF": 2}
NOW = datetime(2026, 12, 21, 13, tzinfo=UTC)


def pick(**extra):
    return {"id": "x", "day": "2026-12-20", "playerId": "1", "stat": "Points", "line": 19.5, "side": "More", "tip": "2026-12-21T00:30:00Z"} | extra


class GradeTests(unittest.TestCase):
    def test_wins_losses_pushes_and_combined_stats(self):
        rows = {"1": ROW}
        self.assertEqual(grade_picks.grade(pick(), rows, NOW)["result"], "win")
        self.assertEqual(grade_picks.grade(pick(side="Less"), rows, NOW)["result"], "loss")
        self.assertEqual(grade_picks.grade(pick(line=20), rows, NOW)["result"], "push")
        self.assertEqual(grade_picks.grade(pick(stat="Pts+Rebs+Asts", line=29.5), rows, NOW)["actual"], 30)
        self.assertEqual(grade_picks.grade(pick(stat="Fantasy Score", line=30), rows, NOW)["actual"], 35.5)

    def test_waits_for_the_game_and_treats_a_missing_player_as_not_playing(self):
        early = datetime(2026, 12, 21, 3, tzinfo=UTC)
        self.assertIsNone(grade_picks.grade(pick(), {"1": ROW}, early))
        self.assertIsNone(grade_picks.grade(pick(), {}, datetime(2026, 12, 21, 8, tzinfo=UTC)))
        self.assertEqual(grade_picks.grade(pick(), {"2": ROW}, NOW)["reason"], "did_not_play")

    def test_one_box_score_request_per_date(self):
        import io
        days = []
        sys.stdin = io.StringIO('[' + ','.join(f'{{"id":"{i}","day":"2026-12-20","playerId":"1","stat":"Points","line":1.5,"side":"More","tip":"2026-12-21T00:30:00Z"}}' for i in range(3)) + ']')
        try:
            grades = grade_picks.main(NOW, lambda day: days.append(day) or {"1": ROW | {"GAME_ID": "g1"}}, lambda game: {"starters": {"1"}, "overtime": False}, lambda game: {"1": 12})
        finally:
            sys.stdin = sys.__stdin__
        self.assertEqual((days, len(grades)), (["2026-12-20"], 3))
        self.assertEqual((grades[0]["started"], grades[0]["overtime"]), (True, False))

    def test_saves_minutes_starts_and_overtime_and_a_failed_box_score_leaves_them_unknown(self):
        row = ROW | {"MIN": 31, "GAME_ID": "g1"}
        graded = grade_picks.grade(pick(), {"1": row}, NOW, lambda game: {"starters": set(), "overtime": True})
        self.assertEqual((graded["minutes"], graded["started"], graded["overtime"]), (31, False, True))
        self.assertIsNone(grade_picks.grade(pick(), {"1": row}, NOW, lambda game: None)["started"])
        did_not_play = grade_picks.grade(pick(), {"2": ROW}, NOW)
        self.assertEqual((did_not_play["result"], did_not_play["minutes"]), ("void", 0))
        self.assertEqual(grade_picks.minutes_of("33:18"), 33.3)

    def test_a_losing_more_is_void_when_the_player_left_in_the_first_half(self):
        rows = {"1": ROW | {"MIN": 17, "WL": "L", "GAME_ID": "g1"}}
        run = lambda half, **extra: grade_picks.grade(pick(**{"line": 25.5} | extra), rows, NOW, None, lambda game: half)
        left = run({"2": 24.0})
        self.assertEqual((left["result"], left["reason"], left["boxScoreResult"], left["actual"]), ("void", "left_first_half", "loss", 20))
        self.assertEqual(run({"1": 0.1, "2": 24.0})["result"], "loss")   # Came back, even for seconds
        self.assertEqual(run({"2": 24.0}, side="Less")["result"], "win")
        self.assertEqual(run({"2": 24.0}, line=10.5)["result"], "win")   # Already over the line
        self.assertEqual(run({"2": 24.0}, line=10.5, side="Less")["result"], "loss")
        self.assertIsNone(run(None))  # Cannot check yet: try again later, never a loss

    def test_zero_minutes_is_void_only_when_no_seconds_were_played(self):
        rows = {"1": ROW | {"MIN": 0, "WL": "W", "GAME_ID": "g1"}}
        facts = lambda minutes: lambda game: {"starters": set(), "overtime": False, "minutes": minutes}
        self.assertEqual(grade_picks.grade(pick(), rows, NOW, facts({"1": 0.0}))["reason"], "did_not_play")
        self.assertEqual(grade_picks.grade(pick(), rows, NOW, facts({"1": 0.07}))["result"], "win")
        self.assertIsNone(grade_picks.grade(pick(), rows, NOW, lambda game: None))

    def test_postponed_and_unfinished_games(self):
        mine, other = {"2": ROW | {"TEAM_ABBREVIATION": "POR"}}, {"2": ROW | {"TEAM_ABBREVIATION": "BKN"}}
        next_day = datetime(2026, 12, 22, 13, tzinfo=UTC)
        self.assertEqual(grade_picks.grade(pick(team="POR"), mine, NOW)["reason"], "did_not_play")
        self.assertIsNone(grade_picks.grade(pick(team="POR"), other, NOW))
        night = datetime(2026, 12, 21, 5, 5, tzinfo=UTC)  # A finished game settles a no-show the same night
        final = {"2": ROW | {"TEAM_ABBREVIATION": "POR", "WL": "W"}}
        self.assertEqual(grade_picks.grade(pick(team="POR"), final, night)["reason"], "did_not_play")
        self.assertIsNone(grade_picks.grade(pick(team="POR"), {"2": ROW | {"TEAM_ABBREVIATION": "POR", "WL": None}}, night))
        self.assertEqual(grade_picks.grade(pick(team="POR"), other, next_day)["reason"], "game_not_played")
        self.assertIsNone(grade_picks.grade(pick(), {"1": ROW | {"WL": None}}, NOW))


if __name__ == "__main__":
    unittest.main()
