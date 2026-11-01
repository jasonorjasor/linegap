# Current-season collection and readiness

Implemented October 25, 2026. This first batch adds current-season inputs and reproducible shadow observations. It does not promote projections or establish an improvement in hit rate.

## Running collection

`npm start` now defaults to **shadow collection**, unless `BOT_MODE=live` is explicitly configured. Shadow mode does not log in to Discord or write `seenProps.json`, `postedProps.jsonl`, or `gradedProps.jsonl`.

```powershell
# One shadow poll; no Discord credentials needed.
npm run collect:once

# Observe the returned board and analyze at most one prop.
npm run collect:once -- --limit 1

# Feed-only health check, with no NBA analysis or context refresh.
npm run collect:once -- --limit 0 --no-context-refresh --output-dir reports/feed-check

# Explicit opt-in to the existing Discord workflow.
npm start -- --live
```

`--once` exits after a poll. Provider/network/storage failures exit nonzero; individual analysis failures are recorded while other candidates continue. `--limit N` limits analysis, not observation: remaining returned candidates receive `deferred` records. Continuous polling retains the overlap guard.

Live mode still requires Discord credentials and all readiness checks. Recoverable outbox/exactly-once delivery is separate work: a send followed by a disk failure can leave an uncertain delivery. This batch records intent before sending and marks seen-state only after successful send/append, but does not claim crash-safe exactly-once messaging.

## Versioned season policy

`config/analytics_policy.json` is shared by Python and Node. `NBA_SEASON=auto` uses the event's date in `America/New_York` and the existing July rollover convention. A configured season such as `2026-27` must match the target event. Grading shares the same convention while preserving its own historical selection.

Prediction inputs use **regular-season games only**. Requests specify a cutoff through the preceding league date; returned rows are filtered locally too. Same-day/future observations and explicitly tagged preseason are excluded. The endpoint's `Player_ID`/`Game_ID` aliases are normalized.

With fewer than six current-season games, up to twenty previous regular-season games can backfill the research sample. Existing chronological score weights are retained; this is not a fitted shrinkage model. The sample counts and source seasons are saved, confidence is marked fragile, and live delivery is blocked. Once six current-season games are available, backfill stops. Clean current-season and current-target-team games must independently meet the minimum.

Six games is an operational readiness floor inherited from the existing sample requirement, not proof of calibration. Learned minutes/role blending, confirmed starters, and availability ingestion remain later work. Target team currently comes from provider metadata with its source retained; missing team information blocks live eligibility instead of silently trusting a prior-season matchup.

## Gates and freshness

| Check | Default |
|---|---|
| Market | Explicit NBA standard full-game duration; missing/partial duration is unsupported |
| Identity | Player, stat, opponent, finite nonnegative numeric line, aware start time |
| Pregame horizon | More than 60 seconds before tip, no more than 72 hours ahead |
| Received-board freshness | 300 seconds, rechecked after analysis |
| Analytics freshness | 300 seconds; future timestamps rejected |
| Current history age | Latest game within 21 days |
| Prior backfill | At most 20 games; history older than 400 days flagged |
| Player readiness | At least 6 clean current-season and current-target-team games |
| Enabled context | Current season/policy, within TTL, no post-cutoff game rows; both teams have at least 6 games |

Fresh receipt does not prove when the provider priced a quote or guarantee it remains executable. Raw provider fields are retained for research. These limits are versioned operational choices, not optimized model thresholds.

Stale/wrong-season context is excluded from calculation and blocks live eligibility when context is enabled. Research analytics can still be saved with explicit reasons. Disabled pace/opponent/rest/role components produce zero adjustment. Current target team overrides historical-team inference; play-type lookup uses the target season.

Player/season/date-cutoff log caches are short lived and shared across props. Empty successful current-season responses permit backfill; a timeout remains an error. Analytics caches expire and invalidate when context, team, or model/configuration changes.

The prediction CLI uses **cache-only play-type data**. Fresh, matching-season entries can contribute; otherwise a documented baseline fallback is used. Repairing the ID mismatch no longer triggers an unexpected fan-out of slow Synergy requests during a prop calculation. A dedicated bounded refresh workflow is deferred. Offline supplied inputs disable play-type network access entirely.

## Stored research evidence

Default root: `data/active/research/`; override with `RESEARCH_DATA_DIR` or `--output-dir`.

- `snapshots/<sha256>.json`: immutable board, analytics, and complete selected input snapshots. Identical content is reused; corrupt existing content fails clearly.
- `events/YYYY-MM-DD.jsonl`: poll starts/completions, candidate decisions, delivery outcomes, and failures, with UTC date filenames.
- `game_logs/`: expiring input-fetch cache, separate from immutable snapshots.

The full returned board is stored before analysis. Every returned candidate receives `selected`, `pass`, `unsupported`, `error`, or `deferred`. Shadow `selected` means a qualified research decision, not delivery. Provisional records retain the ungated `researchDecision` alongside readiness reasons.

Reporting version 2 adds primary and overlapping rejection reasons, before/after-analysis quote expiry, and separate delivery outcomes. Node/Python share `config/stat_markets.json`, including the `Blocked Shots` alias. See [market names and scan reporting](MARKET_REPORTING.md) for counter definitions and verification.

Records retain source-code hash, policy/hash, actual thresholds/flags, NBA player identity, source season/counts, fetched-at timestamps, and hashes. Analytics snapshots include every selected game and the exact accepted context; live posted records retain snapshot references.

Coverage means all quotes in the returned response, not a certified complete provider universe. `providerCoverage` retains total/pagination metadata and explicit incomplete/unknown status. The existing `per_page=250` request remains; a multi-page adapter awaits verification of the live provider contract.

Research JSONL is single-writer append-only. Interrupted polls or partial trailing records still need reconciliation; raw board snapshots and poll markers expose incomplete work. Multi-writer locking and automatic crash reconciliation are not included.

403 failures enter cooldown after the first blocked response. 429 honors a longer `Retry-After`; requests have a 15-second timeout. These controls do not bypass provider access restrictions or turn failures into empty successful boards.

## Offline replay and checks

```powershell
npm run test:readiness
npm run test:collection
npm test

node src/js/index.js --shadow --once --feed fixture-feed.json --game-logs fixture-logs.json --as-of 2026-10-25T18:00:00Z --output-dir reports/offline-shadow
```

`--feed` requires one shadow poll. `--as-of` requires supplied feed and logs. Supplied logs never fall back to NBA network; missing player/season entries are errors. They also bypass network context refresh. `--context-cache PATH` selects an input context snapshot; missing/stale enabled context remains a readiness failure. Set all four `CONTEXT_ENABLE_*` flags to `false` explicitly to test a context-free baseline; that configuration is saved.

The log-file contract is the existing grading fixture shape: `{"fetchedAt":"...","players":{"Player Name|2026-27":{"playerId":123,"games":[...]}}}`. Include all needed regular-season rows and the prior-season entry when backfill is needed. Rows contain `GAME_DATE`, `MATCHUP`, `MIN`, traditional NBA stat fields, player/game IDs, and `WL`; explicit non-regular `SEASON_TYPE` rows are excluded. `tests/collection.test.js` contains a complete synthetic no-network Node→Python→snapshot example.

Supplied inputs support deterministic fixtures; they do not prove historical information availability. Retain true source provenance. Network-backed historical as-of calls are rejected rather than recreated from today's responses.

## Scope and verification limits

Original histories, SQL populations, score weights, projection probability mathematics, and settlement policy remain intact. Prediction-side under-five-minute `dnp` semantics, the inconsistent rate/mean estimator, actual availability/minutes modeling, corrected historical labels, and prospective evaluation remain later stages.

October 25 bounded checks returned a PrizePicks 403, a successful current-season NBA player log, and a successful 30-team current-season context build. Evidence is in ignored `reports/season_readiness*`. This verifies available NBA paths and explicit feed failure handling; it does not verify full live operation or Discord delivery.
