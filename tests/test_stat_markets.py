import json
import os
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'src/py'))
from stat_markets import STAT_MAP, STAT_MARKET_HASH, canonical_stat_type, get_stat_config
from prop_utils import compute_game_total
from nba_stats import compute_analytics
from grade_props import grade_alert
from team_context import get_allowance_key, compute_opponent_bias


class StatMarketTests(unittest.TestCase):
    def test_all_labels_match_node_and_python(self):
        labels = list(STAT_MAP) + [' blocked   shots ', 'BLOCKS', 'Dunks', 'Blocked Attempts', None]
        script = "const m=require('./src/js/stat_markets');process.stdout.write(JSON.stringify({hash:m.STAT_MARKET_HASH,names:JSON.parse(process.argv[1]).map(m.canonicalStatType)}))"
        result = json.loads(subprocess.check_output(['node', '-e', script, json.dumps(labels)], cwd=ROOT, text=True))
        self.assertEqual(result['hash'], STAT_MARKET_HASH)
        self.assertEqual(result['names'], [canonical_stat_type(label) for label in labels])

    def test_blocks_alias_does_not_confuse_blocked_attempts(self):
        self.assertEqual(canonical_stat_type('Blocked Shots'), 'Blocks')
        self.assertEqual(compute_game_total({'BLK': 3, 'BLKA': 1}, get_stat_config('Blocked Shots')), 3)
        self.assertEqual(compute_game_total({'BLK': 3, 'BLKA': 1}, get_stat_config('Blocked Attempts')), 1)
        self.assertIsNone(get_stat_config('Dunks'))

    def test_prior_supported_stat_units_are_preserved(self):
        row = dict(PTS=20, REB=5, AST=4, STL=1, BLK=2, TOV=3, FGM=8, FG3M=3, FGA=18, FG3A=7)
        for label, expected in [('Pts+Rebs+Asts', 29), ('Fantasy Score', 38), ('Fantasy Points', 38),
                                ('3 Pointers Made', 3), ('Two Pointers Made', 5), ('2 Pointers Attempted', 11)]:
            self.assertEqual(compute_game_total(row, get_stat_config(label)), expected)

    def test_alias_gets_the_same_nonzero_opponent_adjustment(self):
        opponent = {'opponentAllowance': {'blended': {'stocks': 12}}}
        league = {'opponentAllowance': {'blended': {'stocks': 8}}}
        self.assertEqual(get_allowance_key('Blocked Shots'), 'stocks')
        canonical = compute_opponent_bias('Blocks', opponent, league, allow_playtype=False)
        self.assertNotEqual(canonical[0], 0)
        self.assertEqual(compute_opponent_bias('Blocked Shots', opponent, league, allow_playtype=False), canonical)

    def test_alias_computes_identical_analytics(self):
        rows = []
        for index in range(10):
            date = datetime(2026, 3, 10) - timedelta(days=index * 2)
            rows.append(dict(PTS=20, REB=5, AST=4, STL=1, BLK=2, TOV=3, FGA=18, FTA=5, MIN_FLOAT=30,
                             GAME_DATE_DT=date, GAME_DATE=date.isoformat(), MATCHUP='LAL vs. DAL', WL='W'))
        frame = pd.DataFrame(rows)
        canonical = compute_analytics(frame, 'Blocks', 1.5, context_cache=None)
        alias = compute_analytics(frame, 'Blocked Shots', 1.5, context_cache=None)
        self.assertEqual(alias, canonical)
        self.assertEqual(alias['mean'], 2)

    def test_legacy_raw_alias_grades_for_both_sides_without_rewriting_the_alert(self):
        frame = pd.DataFrame([dict(BLK=2, MIN_FLOAT=30, GAME_DATE_DT=datetime(2026, 3, 11), MATCHUP='LAL vs. DAL')])
        for side, outcome in [('over', 'win'), ('under', 'loss')]:
            alert = dict(alertId=side, statType='Blocked Shots', line=1.5, recommendedSide=side,
                         startTime='2026-03-11T19:00:00-07:00', game='DAL')
            result = grade_alert(alert, {'ok': True, 'df': frame})
            self.assertEqual(result['result'], outcome)
            self.assertEqual(result['finalValue'], 2)
            self.assertEqual(result['alert']['statType'], 'Blocked Shots')
            self.assertEqual(alert['statType'], 'Blocked Shots')

    def test_cli_alias_keeps_source_label_and_missing_columns_are_not_unsupported_markets(self):
        with tempfile.TemporaryDirectory(prefix='pp-market-') as directory:
            data = []
            for index in range(8):
                data.append(dict(Player_ID=123, Game_ID=str(22500000 + index), GAME_DATE=f'2026-10-{24-index:02}',
                                 MATCHUP='LAL vs. DAL', MIN=30, PTS=20, REB=5, AST=4, STL=1, BLK=2, TOV=3,
                                 FGA=18, FTA=5, FGM=8, FG3M=3, FG3A=7, WL='W'))
            source = Path(directory) / 'logs.json'
            fixture = dict(fetchedAt='2026-10-25T18:00:00Z', players={'Test Player|2026-27': dict(playerId=123, games=data)})
            environment = {**os.environ, 'NBA_SEASON': 'auto', **{f'CONTEXT_ENABLE_{name}': 'false' for name in ['PACE', 'OPPONENT', 'REST', 'ROLE']}}
            command = [sys.executable, 'src/py/nba_stats.py', 'Test Player', 'Blocked Shots', '1.5', 'DAL',
                       '2026-10-26T02:00:00Z', '--as-of', '2026-10-25T18:00:00Z', '--player-team', 'LAL', '--game-logs', str(source)]
            source.write_text(json.dumps(fixture))
            result = subprocess.run(command, cwd=ROOT, env=environment, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
            payload = json.loads(result.stdout)
            self.assertEqual(payload['statType'], 'Blocks')
            self.assertEqual(payload['sourceStatType'], 'Blocked Shots')
            self.assertEqual(payload['analytics']['mean'], 2)
            for row in data:
                del row['BLK']
            source.write_text(json.dumps(fixture))
            result = subprocess.run(command, cwd=ROOT, env=environment, capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(json.loads(result.stdout)['errorCode'], 'missing_stat_fields')


if __name__ == '__main__':
    unittest.main()
