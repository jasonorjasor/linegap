# Market names and scan reporting

Implemented October 31, 2026. Restart a running bot to load the updated Node code. Commands are unchanged: `npm run collect:once` for one shadow scan, or `npm start -- --live` for the explicitly enabled Discord workflow.

## Shared market definitions

`config/stat_markets.json` defines canonical names, known aliases, and required NBA stat columns or derived formulas. Both Node and Python load this file. The registry retains all 46 previously recognized labels and their numeric definitions; it adds `Blocked Shots` as an alias of `Blocks`, using `BLK`. `Blocked Attempts` still means `BLKA`, a different statistic. Case and repeated whitespace are normalized, but unfamiliar names are not guessed.

Node checks market support before starting Python. Python analytics, team context, and grading use the same mapping. Missing required NBA columns are reported as `missing_stat_fields`, rather than an unsupported market. Dunks remains unsupported because the current player-log source has no validated dunk count. A known market still needs valid source columns, sufficient current-season data, and every other readiness check.

Research quotes contain canonical `statType`, original `sourceStatType`, the raw provider attributes, and `statMarketVersion`. Posted alerts retain the original `statType` for historical compatibility and add `canonicalStatType` plus the registry version. Collection model metadata includes the registry version/hash and source hash for cache invalidation and provenance. Old stored records are not rewritten or automatically regraded. The Python `STAT_MAP` compatibility export remains available to existing callers.

No scoring weights, projection policy, six-game readiness requirements, nonstandard-line policy, or five-minute quote-age limit changed.

## Reading a scan

The console prints a readable summary instead of only a dense JSON line. For example:

```text
[poll] Fetched 1053 | analyzed 133 | selected 0 | delivered 0
[poll] Skipped: nonstandard=..., unsupported_stats=..., data_quality=..., quote_age_before=..., quote_age_after=..., model_pass=..., errors=..., deferred=...
[poll] Unsupported stats: {"Dunks":...}
[poll] Nonstandard lines: {"demon":...,"goblin":...}
[poll] Quality reasons (overlapping counts): {...}
```

This is an illustrative format, not a newly executed live scan. Complete structured summaries are still stored in the research `poll_completed` events, and printed at debug log level. Candidate events retain individual explanations and analysis start/completion timestamps.

| Field | Meaning |
| --- | --- |
| `fetched` | Candidates in the returned response; pagination metadata separately describes coverage. |
| `analyzed` | Attempts that reached Python; includes unsuccessful attempts. |
| `selected` | Passed the score and readiness checks; in shadow mode this does not send a message. |
| `delivered` | Delivery callbacks that reported success. |
| `unsupported` | Primary exclusion is league, odds type, scope, or stat support. |
| `pass` | Primary exclusion is another quote/readiness/score check. |
| `error` | Analysis failed; delivery errors have separate counters. |
| `deferred` | Valid preflight candidate skipped because of the analysis budget. |
| `reasons` | One stable primary reason per candidate. These counts sum to `fetched`. |
| `additionalReasons` | Other known quote exclusions, counted once per candidate/reason. Overlaps primary populations. |
| `qualityReasons` | Reasons from completed analytics with failed live eligibility, even if quote age takes priority. Counts overlap; unanalyzed candidates have no known analytics quality assessment. |
| `unsupportedOddsTypes`, `unsupportedStats` | Breakdowns of their respective primary exclusions. |
| `freshness.beforeAnalysis`, `freshness.afterAnalysis` | Primary observation-age exclusions before/after a Python attempt. Includes invalid/future received times; secondary age exclusions remain in `additionalReasons`. |
| `scoreQualifiedButBlocked` | Research decision met the score/posting thresholds but another check prevented selection. This is not evidence of profitable picks. |
| `delivery` | Attempted callbacks, exceptions, and intentional skips such as duplicates, including skip reasons. |

`pass + unsupported + error + deferred + selected = fetched`. Do not add `analyzed` or `delivered` to that equation: they measure different steps. Do not sum overlapping quality/additional counts as extra candidates. Candidate `reasonCode=model_pass` groups score rejections while `reason` retains the detailed explanation. `reportingVersion: 2` distinguishes these summaries from older logs.

Static market exclusions are primary before age checks. A stale Demon offer is therefore primarily nonstandard, with stale age recorded as an additional exclusion. This makes the count of otherwise supported lines lost to processing delays clearer. The age check still runs before and after analysis and still prevents posting.

Delivery counters describe observed callbacks, not an exactly-once guarantee. A Discord send can succeed before a later local write fails; persisted delivery retries and reconciliation remain separate work.

## Verification and remaining work

Offline preflight of the saved 1,053-line response found 578 Demon lines, 246 Goblin lines, six standard Dunks lines, and 223 standard supported lines, including four Blocked Shots lines. With analysis deliberately disabled, the 223 are deferred, not selected or proven eligible. When the same board is evaluated at age 301 seconds, those 223 are rejected for age; the 830 unsupported offers retain their primary market exclusions and also record their stale age.

The earlier live summary reported 692 unsupported and 361 passes because age checks masked some nonstandard/unknown-stat exclusions. Reclassification changes those counts without establishing a change in provider coverage or predictive quality. Existing live history is preserved.

`npm run test:markets` checks Node/Python registry parity, numeric units, context, analytics, grading, and missing endpoint columns. `npm run test:collection` checks preflight, reason accounting, age before/after analysis, overlapping quality causes, delivery outcomes, and a credential-free Node-to-Python shadow workflow including Blocked Shots. `npm test` runs the complete offline suite.

All syntax/compile checks and 201 tests passed for this batch: 139 Python, 30 collection, 24 feed/vendor, and eight session-update tests. All eight historical JSONL sources, the SQLite database, and current private settings retain their pre-change hashes.

The next bounded improvement is reducing repeated per-prop Python startup and work, while retaining quote-age checks. Early-season blending, availability/minutes modeling, projection consistency, historical corrections, and predictive evaluation remain open. No provider requests, Discord messages, SQL imports, or real-history grading were needed to verify this batch. Local evidence is in ignored `reports/market_normalization_2026-10-31/`.
