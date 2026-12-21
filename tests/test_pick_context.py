import sys
import unittest
from pathlib import Path

import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src" / "py"))
import pick_context  # noqa: E402


class Frames:
    def __init__(self, frame):
        self.frame = frame

    def get_data_frames(self):
        return [self.frame]


class ContextTests(unittest.TestCase):
    def test_minutes_use_only_games_before_the_day(self):
        asked = {}

        def fetch(**options):
            asked.update(options)
            return Frames(pd.DataFrame([{"PLAYER_ID": 1, "TEAM_ABBREVIATION": "BOS", "GP": 20, "MIN": 31.26}]))

        self.assertEqual(pick_context.minutes_before("2026-12-20", fetch), {"1": ["BOS", 20, 31.3]})
        self.assertEqual(asked["date_to_nullable"], "12/19/2026")

    def test_back_to_backs_stop_at_the_first_season_type_with_games(self):
        calls = []

        def fetch(**options):
            calls.append(options["season_type_all_star"])
            return Frames(pd.DataFrame([{"TEAM_ABBREVIATION": "NYK"}, {"TEAM_ABBREVIATION": "BOS"}]))

        self.assertEqual(pick_context.played_on("2026-12-19", fetch), ["BOS", "NYK"])
        self.assertEqual(calls, ["Regular Season"])


if __name__ == "__main__":
    unittest.main()
