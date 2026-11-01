import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import patch

import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'src/py'))
import nba_stats
from prediction_inputs import prediction_sample
from prop_utils import _prepare_game_log_frame, get_game_log
from season_policy import POLICY, aware_time, context_problem, resolve_season
from team_context import compute_context_for_prop, compute_opponent_bias, parse_game_hint
from playtype_context import compute_playtype_bias

AS_OF = '2026-10-25T18:00:00Z'
EVENT = '2026-10-26T02:00:00Z'


def rows(count=8, year=2026):
    base = datetime(year, 10, 24)
    return [{'Player_ID': 123, 'Game_ID': str(22500000 + index), 'GAME_DATE': (base - timedelta(days=2 * index)).strftime('%b %d, %Y'),
             'MATCHUP': 'LAL vs. DAL', 'MIN': 30, 'PTS': 30, 'REB': 5, 'AST': 4, 'STL': 1, 'BLK': 1,
             'TOV': 2, 'FGM': 10, 'FGA': 20, 'FG3M': 3, 'FG3A': 8, 'FTM': 7, 'FTA': 8, 'WL': 'W'} for index in range(count)]


def fixture(count=8, prior=8):
    return {'fetchedAt': AS_OF, 'players': {
        'Test Player|2026-27': {'playerId': 123, 'games': rows(count)},
        'Test Player|2025-26': {'playerId': 123, 'games': rows(prior, 2025)}}}


class SeasonReadinessTests(unittest.TestCase):
    def setUp(self):
        self.environment = patch.dict(os.environ, {'NBA_SEASON': 'auto'})
        self.environment.start()
        self.addCleanup(self.environment.stop)

    def test_league_timezone_rollover_and_js_parity(self):
        for value, expected in [('2026-07-01T00:00:00Z', '2025-26'), ('2026-07-01T05:00:00Z', '2026-27'), (EVENT, '2026-27')]:
            self.assertEqual(resolve_season(value), expected)
            script = "process.stdout.write(require('./src/js/collection').seasonForTime(process.argv[1]))"
            actual = subprocess.check_output(['node', '-e', script, value], cwd=ROOT, text=True)
            self.assertEqual(actual, expected)

    def test_explicit_wrong_or_invalid_season_is_rejected(self):
        for season in ['2025-26', '2026-29', 'junk']:
            with patch.dict(os.environ, {'NBA_SEASON': season}), self.assertRaises(ValueError):
                resolve_season(EVENT)

    def test_naive_event_time_is_rejected(self):
        with self.assertRaises(ValueError):
            resolve_season('2026-10-25T19:00:00')

    def test_opponent_prefixes_and_aliases_are_normalized(self):
        self.assertEqual(parse_game_hint('vs. PHO'), 'PHX')
        self.assertEqual(parse_game_hint('@ DAL'), 'DAL')

    def test_endpoint_aliases_are_normalized(self):
        frame = _prepare_game_log_frame(pd.DataFrame(rows(1)), 'Regular Season')
        self.assertEqual(frame.iloc[0]['PLAYER_ID'], 123)
        self.assertIn('GAME_ID', frame)

    def test_invalid_minutes_are_not_silently_turned_into_dnp(self):
        for value in [None, 'garbage', float('nan'), float('inf'), -1, '12:99', True]:
            frame = pd.DataFrame(rows(1))
            frame['MIN'] = value
            with self.subTest(value=value), self.assertRaises(ValueError):
                _prepare_game_log_frame(frame, 'Regular Season')

    def test_true_zero_and_clock_minutes_remain_valid(self):
        for value, expected in [('0:00', 0), (0, 0), ('25:30', 25.5)]:
            frame = pd.DataFrame(rows(1)); frame['MIN'] = value
            self.assertEqual(_prepare_game_log_frame(frame, 'Regular Season').iloc[0]['MIN_FLOAT'], expected)

    def test_prior_backfill_is_bounded_and_provisional(self):
        frame, metadata = prediction_sample(123, 'Test Player', EVENT, AS_OF, offline=fixture(2, 25))
        self.assertEqual((metadata['currentGames'], metadata['priorGames']), (2, 20))
        self.assertEqual(len(frame), 22)
        self.assertTrue(metadata['provisional'])
        self.assertIn('prior_season_backfill', metadata['reasons'])

    def test_sufficient_current_games_do_not_require_prior_inputs(self):
        data = fixture()
        del data['players']['Test Player|2025-26']
        _, metadata = prediction_sample(123, 'Test Player', EVENT, AS_OF, offline=data)
        self.assertEqual(metadata['priorGames'], 0)
        self.assertFalse(metadata['provisional'])

    def test_missing_offline_season_never_fetches(self):
        with patch('prediction_inputs.get_game_log') as fetch, self.assertRaises(ValueError):
            prediction_sample(123, 'Test Player', EVENT, AS_OF, offline={'players': {}})
        fetch.assert_not_called()

    def test_future_rows_and_preseason_are_not_used(self):
        data = fixture()
        future = dict(rows(1)[0], GAME_DATE='Oct 26, 2026', Game_ID='999')
        preseason = dict(rows(1)[0], SEASON_TYPE='Pre Season', Game_ID='998')
        data['players']['Test Player|2026-27']['games'] += [future, preseason]
        frame, metadata = prediction_sample(123, 'Test Player', EVENT, AS_OF, offline=data)
        self.assertEqual(metadata['currentGames'], 8)
        self.assertTrue((frame['GAME_DATE_DT'].dt.date <= datetime(2026, 10, 24).date()).all())

    def test_wrong_player_and_wrong_season_rows_fail(self):
        for changes in ({'Player_ID': 999}, {'GAME_DATE': 'Oct 24, 2025'}):
            data = fixture()
            data['players']['Test Player|2026-27']['games'][0].update(changes)
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                prediction_sample(123, 'Test Player', EVENT, AS_OF, offline=data)

    def test_api_failure_is_not_hidden_by_prior_fallback(self):
        with patch('prediction_inputs.get_game_log', side_effect=ValueError('endpoint timeout')) as fetch:
            with self.assertRaisesRegex(ValueError, 'endpoint timeout'):
                prediction_sample(123, 'Test Player', EVENT, AS_OF)
            self.assertEqual(fetch.call_count, 1)

    def test_player_log_cache_reuse_and_expiry(self):
        frame = _prepare_game_log_frame(pd.DataFrame(rows()), 'Regular Season')
        with tempfile.TemporaryDirectory() as temporary, patch('prediction_inputs.get_game_log', return_value=frame) as fetch:
            prediction_sample(123, 'Test Player', EVENT, AS_OF, cache_dir=temporary)
            cache_file = next(Path(temporary).glob('*.json'))
            payload = json.loads(cache_file.read_text())
            later = aware_time(payload['fetchedAt']) + timedelta(seconds=1)
            _, meta = prediction_sample(123, 'Test Player', EVENT, AS_OF, cache_dir=temporary, now=later)
            self.assertTrue(meta['sources'][0]['cacheHit'])
            self.assertEqual(fetch.call_count, 1)
            prediction_sample(123, 'Test Player', EVENT, AS_OF, cache_dir=temporary,
                              now=later + timedelta(seconds=POLICY['analyticsCacheTtlSeconds'] + 1))
            self.assertEqual(fetch.call_count, 2)

    def test_empty_success_is_distinct_from_fetch_failure(self):
        with patch('prop_utils.time.sleep'), patch('prop_utils.playergamelog.PlayerGameLog') as endpoint:
            endpoint.return_value.get_data_frames.return_value = [pd.DataFrame()]
            self.assertTrue(get_game_log(123, season='2026-27', season_types=('Regular Season',), allow_empty=True).empty)
            with self.assertRaises(ValueError):
                get_game_log(123, season='2026-27', season_types=('Regular Season',))

    def test_context_rejects_old_season_old_schema_future_and_stale(self):
        base = {'season': '2026-27', 'policyVersion': POLICY['version'], 'generatedAt': AS_OF}
        self.assertIsNone(context_problem(base, '2026-27', AS_OF))
        for changes, reason in [({'season': '2025-26'}, 'context_wrong_season'),
                                ({'policyVersion': 'old'}, 'context_old_version'),
                                ({'generatedAt': EVENT}, 'context_from_future'),
                                ({'generatedAt': '2026-10-22T18:00:00Z'}, 'context_stale')]:
            self.assertEqual(context_problem({**base, **changes}, '2026-27', AS_OF), reason)

    def test_disabled_opponent_produces_zero(self):
        bias, details = compute_opponent_bias('Points', {'opponentAllowance': {'blended': {'points': 120}}},
                                             {'opponentAllowance': {'blended': {'points': 100}}}, enabled=False)
        self.assertEqual(bias, 0)
        self.assertTrue(details['disabled'])

    def test_all_disabled_context_components_are_zero(self):
        frame = _prepare_game_log_frame(pd.DataFrame(rows()), 'Regular Season')
        cache = {'season': '2026-27', 'teams': {'LAL': {}, 'DAL': {}}, 'league': {}}
        result = compute_context_for_prop(frame, [], 'Points', 'DAL', EVENT, cache,
            enable_pace=False, enable_opponent=False, enable_rest=False, enable_role=False)
        self.assertEqual([result[k] for k in ('paceBias', 'opponentBias', 'restBias', 'roleBias', 'contextBias')], [0] * 5)

    def test_context_with_games_after_cutoff_is_rejected(self):
        cache = {'season': '2026-27', 'policyVersion': POLICY['version'], 'generatedAt': AS_OF,
                 'teams': {'LAL': {'latestGameDate': '2026-10-25'}}}
        self.assertEqual(context_problem(cache, '2026-27', AS_OF), 'context_after_cutoff')

    def test_context_receives_player_id_target_team_and_season(self):
        frame = _prepare_game_log_frame(pd.DataFrame(rows(1)), 'Regular Season')
        cache = {'season': '2026-27', 'teams': {'BOS': {}, 'DAL': {}}, 'league': {}}
        with patch('team_context.compute_playtype_bias', return_value=(0, {'fallbackUsed': True})) as playtype:
            result = compute_context_for_prop(frame, [], 'Points', 'DAL', EVENT, cache,
                enable_pace=False, enable_rest=False, enable_role=False, player_team_override='BOS')
        self.assertEqual(result['inputs']['playerTeam'], 'BOS')
        self.assertEqual(playtype.call_args.kwargs['player_id'], 123)
        self.assertEqual(playtype.call_args.kwargs['season'], '2026-27')

    def test_prediction_playtype_cache_does_not_trigger_requests(self):
        with patch('playtype_context.load_cache', return_value=None), patch('playtype_context.ensure_playtype_cache') as refresh:
            _, details = compute_playtype_bias(stat_family='points', player_id=123, opponent_team='DAL', team_name_map={},
                ttl_hours=24, min_share=.08, min_poss=25, max_types=3, season='2026-27', refresh_allowed=False)
        self.assertEqual(details['fallbackReason'], 'playtype_cache_unavailable')
        refresh.assert_not_called()

    def run_cli(self, data, extra=(), stat='Points', context=None, enabled=False):
        with tempfile.TemporaryDirectory() as temporary:
            file = Path(temporary) / 'input.json'
            file.write_text(json.dumps(data), encoding='utf-8')
            context_file = Path(temporary) / 'context.json'
            if context is not None:
                context_file.write_text(json.dumps(context), encoding='utf-8')
            argv = ['nba_stats.py', 'Test Player', stat, '20.5', 'DAL', EVENT, '--as-of', AS_OF,
                    '--player-team', 'LAL', '--game-logs', str(file), '--context-cache', str(context_file), *extra]
            stream = io.StringIO()
            with patch.object(sys, 'argv', argv), contextlib.redirect_stdout(stream), patch.multiple(nba_stats,
                CONTEXT_ENABLE_PACE=enabled, CONTEXT_ENABLE_OPPONENT=enabled, CONTEXT_ENABLE_REST=enabled, CONTEXT_ENABLE_ROLE=enabled):
                try:
                    nba_stats.main()
                except SystemExit:
                    pass
            return json.loads(stream.getvalue())

    def test_cli_serializes_actual_inputs_and_readiness(self):
        result = self.run_cli(fixture())
        self.assertTrue(result['success'])
        analytics = result['analytics']
        self.assertTrue(analytics['dataQuality']['liveEligible'])
        self.assertEqual(analytics['inputProvenance']['season'], '2026-27')
        self.assertEqual(len(analytics['inputSnapshot']['games']), 8)
        self.assertEqual(analytics['projectionFamilyStatus'], 'watch_only')

    def test_cli_prior_backfill_cannot_become_live_eligible(self):
        analytics = self.run_cli(fixture(2))['analytics']
        self.assertFalse(analytics['dataQuality']['liveEligible'])
        self.assertEqual(analytics['projectionConfidenceBand'], 'fragile')

    def test_cli_missing_endpoint_fields_are_explicit(self):
        result = self.run_cli(fixture(), stat='Blocked Attempts')
        self.assertFalse(result['success'])
        self.assertEqual(result['errorCode'], 'missing_stat_fields')
        self.assertIn('BLKA', result['error'])

    def test_cli_stale_context_is_excluded_from_calculation(self):
        cache = {'season': '2025-26', 'policyVersion': POLICY['version'], 'generatedAt': AS_OF, 'teams': {}}
        analytics = self.run_cli(fixture(), context=cache, enabled=True)['analytics']
        self.assertFalse(analytics['dataQuality']['liveEligible'])
        self.assertIn('context_wrong_season', analytics['dataQuality']['reasons'])
        self.assertEqual(analytics['contextScoreDelta'], 0)


if __name__ == '__main__':
    unittest.main()
