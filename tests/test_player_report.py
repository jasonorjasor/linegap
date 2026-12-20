import json
import sys
import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src" / "py"))
import player_report as report  # noqa: E402

PLAYERS = [
    {"id": 1, "name": "Nikola Jokić", "team": "DEN"},
    {"id": 2, "name": "Jalen Brunson", "team": "NYK"},
    {"id": 3, "name": "Jalen Duren", "team": "DET"},
    {"id": 4, "name": "Shai Gilgeous-Alexander", "team": "OKC"},
    {"id": 5, "name": "Gary Payton II", "team": "GSW"},
]
NOW = datetime(2026, 12, 20, 12, tzinfo=UTC)


def row(day, points, home=True, **stats):
    base = {"GAME_DATE_DT": f"2026-11-{day:02d}T00:00:00.000", "MATCHUP": "NYK vs. BOS" if home else "NYK @ BOS", "MIN_FLOAT": 30.0,
            "PTS": points, "REB": 0, "AST": 0, "STL": 0, "BLK": 0, "TOV": 0, "FGM": 0, "FGA": 0, "FG3M": 0, "FG3A": 0}
    return base | stats


def build(rows, stat="Points", line=20.5, current=True):
    return report.build_report(PLAYERS[1], stat, line, rows, "2026-27", current, NOW.isoformat())


class FindPlayerTests(unittest.TestCase):
    def test_accents_case_hyphens_ids_and_partial_names(self):
        for query, expected in (("nikola jokic", 1), ("JOKIĆ", 1), ("shai gilgeous alexander", 4), ("jal bru", 2), ("3", 3), ("gary payton", 5)):
            self.assertEqual(report.find_player(query, PLAYERS)["id"], expected, query)

    def test_unclear_or_unknown_names_are_explained(self):
        for query, message in (("jalen", "Several players"), ("nobody", "No current NBA player"), ("", "Enter a player"), ("!!", "Enter a player"), ("999", "No current")):
            with self.assertRaisesRegex(report.ReportError, message):
                report.find_player(query, PLAYERS)


class ReportTests(unittest.TestCase):
    def test_counts_averages_ties_and_home_away(self):
        rows = [row(day, points, home=day % 2 == 0) for day, points in enumerate([30, 20, 10, 20, 25, 15], 1)]
        result = build(rows, line=20)
        last5, season = result["windows"]
        self.assertEqual((last5["label"], last5["games"], last5["over"], last5["under"], last5["tie"]), ("Last 5", 5, 1, 2, 2))
        self.assertEqual((season["over"], season["under"], season["tie"], season["average"], season["median"]), (2, 2, 2, 20, 20))
        self.assertEqual([(s["label"], s["games"]) for s in result["splits"]], [("Home", 3), ("Away", 3)])
        self.assertEqual([g["value"] for g in result["games"]], [15, 25, 20, 10, 20, 30])  # Newest first

    def test_short_seasons_do_not_claim_a_longer_window(self):
        self.assertEqual([w["label"] for w in build([row(1, 20), row(2, 30)])["windows"]], ["Season"])

    def test_fantasy_score_subtracts_turnovers(self):
        rows = [row(1, 20, REB=5, AST=5, STL=1, BLK=1, TOV=4)]
        self.assertEqual(build(rows, "Fantasy Score", 30)["games"][0]["value"], 35.5)

    def test_rejects_unsupported_stats_and_bad_lines(self):
        for stat, line in (("Dunks", 1), ("Fouls Drawn", 1), ("Points", -1), ("Points", 201), ("Points", float("nan")), ("Points", float("inf"))):
            with self.assertRaises(report.ReportError):
                build([row(1, 20)], stat, line)

    def test_chart_handles_one_game_zeroes_ties_and_negative_scores(self):
        with tempfile.TemporaryDirectory() as folder:
            for i, (rows, stat, line) in enumerate((([row(1, 0)], "Points", 0), ([row(1, 0, TOV=3), row(2, 5)], "Fantasy Score", 1.5))):
                path = Path(folder) / f"{i}.png"
                report.draw_chart(build(rows, stat, line), path)
                self.assertTrue(path.read_bytes().startswith(b"\x89PNG"))


class LoadingTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder, self.calls = folder.name, []

    def fetch(self, player_id, season, **_):
        self.calls.append(season)
        return pd.DataFrame([row(1, 20)]) if season in self.seasons else pd.DataFrame()

    def load(self, now=NOW):
        return report.load_games(2, now, self.folder, self.fetch)

    def test_reuses_recent_games_then_refreshes(self):
        self.seasons = {"2026-27"}
        self.load()
        self.load(NOW + timedelta(minutes=29))
        self.assertEqual(len(self.calls), 1)
        self.load(NOW + timedelta(minutes=31))
        self.assertEqual(len(self.calls), 2)

    def test_damaged_cache_is_fetched_again(self):
        self.seasons = {"2026-27"}
        self.load()
        next(Path(self.folder).glob("games_*.json")).write_text("{broken", encoding="utf-8")
        self.assertEqual(len(self.load()[0]), 1)

    def test_falls_back_to_last_season_and_says_so(self):
        self.seasons = {"2025-26"}
        rows, season, is_current, _ = self.load()
        self.assertEqual((season, is_current, self.calls), ("2025-26", False, ["2026-27", "2025-26"]))
        self.seasons = set()
        with self.assertRaisesRegex(report.ReportError, "No games found"):
            self.load(NOW + timedelta(hours=1))


if __name__ == "__main__":
    unittest.main()
