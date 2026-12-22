import sys
import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src" / "py"))
import matchup  # noqa: E402
import player_report  # noqa: E402

NOW = datetime(2026, 12, 20, 12, tzinfo=UTC)
PLAYER = {"id": 1, "name": "Test Guard", "team": "NYK"}
SHOTS = [[0, 10, 1, "Restricted Area"], [5, 5, 0, "Restricted Area"], [0, 250, 1, "Above the Break 3"], [230, 0, 0, "Corner 3"]]


def line(player, game, opponent, points, minutes=36, result="W"):
    stats = dict.fromkeys(("REB", "AST", "STL", "BLK", "TOV", "PF", "FGM", "FGA", "FG3M", "FG3A", "FTM", "FTA", "OREB", "DREB"), 0)
    return stats | {"PLAYER_ID": player, "GAME_ID": game, "MATCHUP": f"NYK @ {opponent}", "WL": result, "MIN": minutes, "PTS": points}


def tables(**changes):
    defense = {"positions": {"1": "G"}, "stats": {"Points": {"all": {"BOS": [110.0, 4, 30]}, "G": {"BOS": [17.5, 28, 30]}},
                                                  "Rebounds": {"all": {"BOS": [44.0, 9, 30]}}}}
    play_types = {"teams": {kind: {"BOS": [0.9, 3, 30]} for kind in matchup.PLAY_TYPES},
                  "players": {"1": {"Isolation": [0.2, 1.0], "Cut": [0.05, 1.3], "Handoff": [0.1, 0.8], "Spotup": [0.3, 1.1], "Transition": [0.15, 1.2]}}}
    schedule = [["2026-12-20T01:00:00Z", "NYK", "MIA"], ["2026-12-21T00:30:00Z", "LAL", "DEN"], ["2026-12-22T00:30:00Z", "BOS", "NYK"]]
    values = {"defense": defense, "zones": {"Restricted Area": {"BOS": [0.61, 2, 30]}}, "play_types": play_types, "schedule": schedule} | changes
    return {name: lambda season, value=value: value for name, value in values.items()}


class MatchupTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = folder.name

    def build(self, stat="Points", now=NOW, shots=lambda *_: SHOTS):
        return matchup.build_matchup(PLAYER, stat, now, self.folder, shots)

    def test_defense_counts_finished_games_per_game_and_per_36_minutes(self):
        rows = [line(1, game, "BOS", 20, 18) for game in range(5)] + [line(2, game, "BOS", 10) for game in range(5)]
        rows += [line(1, game, "MIA", 30) for game in range(10, 15)] + [line(1, 99, "BOS", 90, result=None)]
        rows += [line(1, game, "UTA", 50) for game in range(20, 24)]  # Too few games to rank
        points = matchup.build_defense(rows, {"1": "G", "2": "C"})["Points"]
        self.assertEqual(points["all"], {"BOS": [30, 1, 2], "MIA": [30, 2, 2]})
        self.assertEqual(points["G"], {"MIA": [30, 1, 2], "BOS": [40, 2, 2]})
        self.assertEqual(points["C"], {"BOS": [10, 1, 1]})

    def test_full_answer_uses_the_next_game(self):
        self.assertEqual(set(matchup.refresh(self.folder, NOW, tables()).values()), {"ok"})
        found, shots = self.build()
        self.assertEqual(found["game"], {"start": "2026-12-22T00:30:00Z", "home": False, "opponent": "BOS"})
        self.assertEqual((found["defense"], found["position"]), ([110.0, 4, 30], {"label": "guards", "allows": [17.5, 28, 30]}))
        self.assertEqual([play["label"] for play in found["plays"]], ["Spot-up", "Isolation", "Transition"])
        rim = found["zones"][0]
        self.assertEqual((rim["attempts"], rim["share"], rim["pct"], rim["allows"]), (2, 0.5, 0.5, [0.61, 2, 30]))
        self.assertEqual(shots, SHOTS)

    def test_rebounds_skip_the_shot_lookup(self):
        matchup.refresh(self.folder, NOW, tables())
        found, shots = self.build("Rebounds", shots=lambda *_: self.fail("must not run"))
        self.assertEqual((found["defense"], found["plays"], found["zones"], shots), ([44.0, 9, 30], [], [], []))

    def test_missing_old_or_failing_data_is_left_out(self):
        def down(*_):
            raise TimeoutError("NBA.com is slow")

        found, shots = self.build(shots=down)
        self.assertEqual((found["game"], found["defense"], shots), (None, None, []))
        results = matchup.refresh(self.folder, NOW, tables() | {"zones": down})
        self.assertEqual((results["defense"], results["zones"]), ("ok", "TimeoutError: NBA.com is slow"))
        self.assertIsNone(self.build()[0]["zones"][0]["allows"])
        self.assertIsNone(self.build(now=NOW + timedelta(hours=49))[0]["game"])

    def test_refresh_reuses_fresh_tables(self):
        matchup.refresh(self.folder, NOW, tables())
        broken = dict.fromkeys(matchup.TABLES, lambda season: self.fail("must not run"))
        matchup.refresh(self.folder, NOW + timedelta(hours=10), broken)

    def test_ranks_read_from_the_nearer_end(self):
        self.assertEqual([matchup.place(rank, 30) for rank in (1, 2, 12, 15, 16, 28, 30)],
                         ["lowest", "2nd lowest", "12th lowest", "15th lowest", "15th highest", "3rd highest", "highest"])

    def test_shot_chart_with_and_without_an_opponent(self):
        for ready in (False, True):
            if ready:
                matchup.refresh(self.folder, NOW, tables())
            found, shots = self.build()
            path = Path(self.folder) / "shots.png"
            matchup.draw_shots(PLAYER, found, shots, path)
            self.assertTrue(path.read_bytes().startswith(b"\x89PNG"))

    def test_a_matchup_problem_never_breaks_the_answer(self):
        report = {"player": PLAYER, "stat": "Not a stat"}
        player_report.add_matchup(report, "unused.png", self.folder)
        self.assertNotIn("matchup", report)


if __name__ == "__main__":
    unittest.main()
