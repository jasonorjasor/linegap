# Repair decisions

Recorded September 30, 2026. Scope: repair-plan steps 2 and 3. Entries document the selected behavior, alternatives, costs, and verification. The existing fantasy repair and uncommitted SQL work are preserved. Projections remain research-only.

## D01 — Match event identity before computing a grade

**Decision:** use a verified NBA game ID when supplied; otherwise require the scheduled league date and expected opponent. Convert aware start times to an explicit league timezone, default `America/New_York`. Do not substitute a nearby game's result or infer a reschedule from proximity. Missing/ambiguous evidence stays unresolved.

**Reason:** an unresolved record can be retried; a plausible but incorrect label contaminates every downstream model comparison. The old ±1/±2-day search could choose a previous day's different opponent. Explicit IDs can identify a rescheduled game without relying on date guesses.

**Tradeoff:** strict matching may leave more records unresolved until event metadata is available. Name/date matching is necessary for legacy alerts because they lack NBA IDs; a PrizePicks prop ID is not an NBA game ID. Naive timestamps are rejected for event matching rather than silently assigned a timezone.

**Verification:** back-to-backs, midnight UTC, explicit offsets, repeated opponents, wrong opponents, missing/duplicate IDs, naive times, postponed dates, and exact-date fixtures.

## D02 — Box-score evaluation is distinct from platform settlement

**Decision:** persist grading version, matched NBA game ID/player ID, matching basis, and `settlementBasis: nba_box_score_comparison`; `platformSettlementVerified` remains false. Remove the five-minute automatic-void heuristic. Zero participation is unresolved without official participation/settlement evidence. Positive minutes use the recorded stat total for internal evaluation.

**Reason:** minutes alone cannot establish PrizePicks injury/reboot eligibility. The platform's current [DNP/reboot guidance](https://www.prizepicks.com/help-center/dnps-reboots-and-ties) distinguishes non-participation and more-specific reboot cases. A player with positive minutes is not automatically void solely for playing fewer than five minutes.

**Tradeoff:** this does not automate PrizePicks reboots or certify actual payouts. No existing platform outcomes are replaced. Future platform confirmation needs its own trusted source; this phase prevents the bot from overstating what a box score proves.

## D03 — Preserve history; make corrections explicitly reviewable

**Decision:** normal grading still processes pending active alerts. Add dry-run, all-history/regrade, cached-game-log input, and separate output options, plus a change comparison. Reports and SQL read archives without moving them. Existing settled grades are reconsidered only with an explicit regrade option.

**Reason:** automatically rewriting 40K+ alerts would obscure the original model record and mix corrected labels with legacy predictions. Cached NBA rows allow deterministic offline verification without dependence on live endpoints.

**Tradeoff:** a dry-run comparison of all real historical grades is complete only where authoritative box-score data has been supplied or successfully fetched. Missing data is reported, not fabricated. A later historical-correction stage remains responsible for a comprehensive reconciliation.

## D04 — One chronology policy across Python and SQLite

**Decision:** latest grade = greatest timezone-normalized `gradedAt` at microsecond precision, then greatest canonical event hash for exact timestamp ties. Reject missing/naive grade timestamps. Retain all distinct grade events and full raw JSON in SQL.

**Reason:** insertion order makes backfills regress outcomes; lexical ISO timestamps disagree across offsets. Shared helpers prevent the reports and SQL from selecting different latest events. Exact-time conflicts are deterministic and surfaced as quality flags; a hash is a tie-breaker, not evidence that one conflicting result is more authoritative.

**Tradeoff:** timestamps are still only as reliable as the producer. Conflicting equal-time grades warrant review. Legacy schema migration cannot recreate raw fields never stored; a JSONL reimport can restore them.

## D05 — Separate record populations and use a fixed observation policy

**Decision:** show latest-alert, unique-line, and player-game/stat observations separately. Unique-line identity includes player, stat, side, event, and line. Player-game/stat sampling selects the earliest posted alert, rather than whichever was graded last. Collapse grade events before window/coverage filtering and select representatives before projection/confidence eligibility filters.

**Reason:** grading retries are not extra observations; line movement is not an independent game. Selecting representatives after seeing coverage/outcomes introduces an avoidable selection effect. Missing event identity falls back to the individual alert ID instead of merging unrelated missing-date rows.

**Tradeoff:** player-game/stat rows are not independent across different stats or players in the same game. Their labels describe a defined sampling policy, not a claim of statistical independence. Historical results will differ from the old prop-ID/latest-graded policy.

## D06 — Report eligibility and legacy formula limitations honestly

**Decision:** raw result totals stay separate from projection-eligible wins/losses; both numerator and denominator use the same eligible population. Reject non-finite/out-of-range probabilities. Mark legacy fantasy grades/predictions as uncorrected and exclude them from projection calibration unless explicitly requested. Preserve existing probability estimator semantics for now and label this limitation.

**Reason:** mixed field coverage previously allowed win rates above 100%. Adding archives increases coverage gaps and legacy formula exposure, so these must be explicit. Corrected labels alone cannot repair predictions produced with the old formula.

**Tradeoff:** fewer usable calibration rows, especially fantasy. The void/push-conditioned probability redesign belongs to step 5, so this phase fixes record accounting without quietly changing model mathematics.

## D07 — Atomic imports, versioned migration, explicit rebuild

**Decision:** validate all explicitly requested sources, accept UTF-8 BOMs, reject non-finite values/invalid required identities/enums/nested ID mismatches, and import the complete source set in one transaction. Recover legacy IDs using the original `propId|postedAt|line|recommendedSide` formula when all four validated fields exist; never assign arbitrary replacement IDs. Log import counts and source hashes. Migrate the existing schema transactionally with `PRAGMA user_version`; reject unknown future versions. Rebuild via a separate temporary database and atomic replacement after successful import/checks, never by deleting the existing database first.

**Reason:** partial archive imports give misleading research populations. Repeated imports must remain idempotent and older backfills must not regress latest outcomes. Python's [SQLite transaction documentation](https://docs.python.org/3/library/sqlite3.html) notes that `executescript` can commit pending work, so migration transaction boundaries will be explicit.

**Tradeoff:** strict validation can expose historical inconsistencies that require repair rather than silently dropping them. Incremental imports retain historical rows removed from source files; an explicit rebuild is the exact selected-source copy. Rebuild requires temporary disk space and closed external database readers.

## Execution order and verification

1. Shared history/identity/chronology helpers and their regression tests.
2. Grading match rules, provenance, offline dry-run and comparison.
3. Projection/confrontation/grading report population repairs.
4. SQLite schema migration, multi-file import, rebuild and validation.
5. Fixture CLI tests, full local checks, full-history imports/reports to separate artifacts, repeat imports and database integrity checks.
6. Update README/FIX_PLAN and this decision log with actual outcomes and remaining limits.

No original JSONL file is scheduled for mutation during verification. Live posting and model score-weight changes are outside this request.

## Participation follow-up decisions

### D08 — Validate court intervals; never infer absence from missing events

Use NBA GameRotation stints, validated against full box-score minutes and five-player team coverage for the entire finalized game. Check quarters 3/4 and overtime. NBA play-by-play is a fallback for positive on-court evidence only; missing events, bench technicals, and absent player rows do not establish non-participation. Quarter-filtered traditional box scores are excluded: a live request for one quarter returned a player with 25:01 minutes. Rotation availability is intermittent, so unsuccessful requests are retried and incomplete evidence remains unknown.

Cache finalized per-game data once for all alerts, with a 24-hour refresh for valid rotations and a 15-minute refresh for partial evidence. Retain source timestamps/hashes and allow supplied offline fixtures without live fallback. Validation costs an extra full-game box score but prevents a silently truncated rotation feed from creating false reboots. A missing game-log row alone cannot prove a DNP. An alert with a supplied NBA game ID can use the full-roster fallback only after verifying date, opponent, membership, and zero participation; otherwise it remains unresolved.

### D09 — Store inferred settlement separately from box-score results

Retain `result` as the original NBA box-score comparison. Add `participation` evidence and a versioned `settlement` assessment. Infer a reboot only for an explicit single-player NBA full-game MORE market, first-half participation, validated absence after halftime and in overtime, and a losing MORE comparison. Winning MORE, LESS, partial-game markets, and later returns are evaluated separately. A tie remains a push for the existing analytics convention; it is not automatically converted to a reboot. Verified zero participation can produce an inferred DNP. These are rule-based inferences using the [published NBA reboot guidance](https://www.prizepicks.com/reboots), not platform-confirmed settlements.

New alerts persist full-game NBA feed provenance. Legacy alerts lacking market scope require an explicit research override; ambiguous eligibility stays for review. Separate summary/recap counts expose inferred settlements without relabeling box-score history or automatically fitting projections on inferred platform labels. Cases with unavailable participation data can be retried during the grading window even when a box-score result already exists.

Only stat types supported by the full-game grader and valid MORE/LESS sides are assessed, excluding unknown attempt-based markets. Complete DNP assessments stop routine retries; explicit regrading that loses previously supported evidence requires review. These choices reduce unnecessary API requests and prevent an outage from erasing an evidence-backed assessment. Rotations establish court participation, not the reason a player left, and this feature has no platform lineup settlement feed.

### D10 — Reuse SQL raw snapshots for new evidence

Schema 2 already retains the complete grading JSON, so participation/settlement fields import without new nullable columns or a migration. Add a descriptive settlement query using SQLite JSON functions and validate assessment enums on import. The existing latest-event chronology still selects each alert's newest evidence, and original JSONL stays authoritative. This keeps the optional database reproducible and avoids making the bot depend on SQL for live grading.

## Implementation outcomes

### Earlier stages 1–3

- Steps 2 and 3 implemented locally. Report sampling and SQL views share the same keys and ordering. The Node grading wrapper forwards review arguments and reads the separate summary. Recap text identifies box-score evaluation without claiming verified platform settlement.
- **Legacy identity choice:** 999 posted records predate saved IDs. Keeping the original ID formula imported them without losing their links to grade events. Full import: 41,573 posted alerts, 42,468 events, 41,316 latest outcomes. These counts include archived files.
- **Population verification:** SQL and Python agree on every latest event hash and every representative: 32,723 unique lines, 23,675 player-game/stat observations. No equal-time result conflicts were found in the current dataset.
- **Repeat import:** zero new/updated posts and zero new grade events; all 42,468 grade events recognized as duplicates. Integrity is `ok`; foreign-key violations are zero. Import metadata records hashes of all eight source files.
- **Migration verification:** a copy of the previous active-only database retained 6,970 posts, 6,782 events, and 6,713 latest alerts. All migrated events correctly reported missing raw snapshots because the old schema never saved them. Invalid migrations roll back schema changes; failed rebuilds preserve the previous database.
- **History protection:** all eight active/archive JSONL file hashes were unchanged after testing/import/reporting. The prior analytics database is preserved in `reports/step23/props_active_before.sqlite3`; the default derived database is refreshed through the checked rebuild workflow.
- **Grading review:** offline CLI fixtures demonstrate a loss-to-win correction and a settled-to-unresolved `needs_review` case. Only the supported correction enters `acceptedGrades.jsonl`. Cached-input mode makes no live NBA fetches. No real historical grades were rewritten and no Discord messages were sent.
- **Research interpretation:** the full-history player-game/stat confrontation sample has 15,550 complete non-tied pairs: posted sides win 54.8%, projection-preferred sides 52.8%. These use legacy box-score labels, exclude legacy fantasy predictions, and do not establish profitability or independent sample size. They support retaining research-only projections; model promotion/weight changes were not made.
- **Checks:** all syntax/compile checks and 65 regression tests pass. Separate artifacts and reconciliation evidence are under ignored `reports/step23/`. Comprehensive authoritative historical regrading remains step 7; probability estimator/season/context repairs remain step 5.

### Participation follow-up

- **Checks:** all syntax/compile checks and 107 tests pass, including 40 participation tests. Coverage includes one-second returns, halftime boundaries, overtime, truncated/conflicting feeds, missing identities, bench events, retries/cache, DNP fallback, prior-assessment protection, recap rendering, SQL validation rollback, and offline Node-to-Python grading/import.
- **Live verification:** NBA game `0022000180` returned 24 roster players and 56 rotation rows, with date `2021-01-15`. Jaylen Brown's first-half 15.55 and second-half 9.4667 minutes matched 25:01 overall; second-half participation is established. No PrizePicks settlement was queried or claimed.
- **Offline integration:** four isolated alerts retained raw loss/win/loss/unresolved results while producing inferred reboot/win/loss/DNP assessments. Grading, projection, confrontation, and SQL summaries agreed. The fixture SQL import was idempotent with integrity `ok` and zero foreign-key violations.
- **Preservation:** all eight active/archive JSONL hashes remain unchanged. The real SQLite database retains 41,573 posted alerts, 42,468 events, and 41,316 latest outcomes, all currently `legacy_unassessed` for the new settlement field. No synthetic fixture data was mixed into the real database. No live Discord messages were sent.
- **Limits:** historical market eligibility and policy dates need review before any correction dataset is adopted. NBA rotations can be unavailable or incomplete; those cases remain unknown. Full-roster DNP fallback requires a supplied NBA game ID; date/opponent-only alerts missing from PlayerGameLog remain unresolved. Season/context and projection probability repairs remain stage 5. Evidence and demonstrations are in ignored `reports/participation_followup/`.


## Live-season readiness — October 25, 2026

### D11 — Resolve seasons from event time and share the policy

**Decision:** use the target NBA event's league-local date, the established July rollover convention, and a shared versioned policy file. `NBA_SEASON=auto` is the default; an explicit season conflicting with the event is an error. Grading retains historical selection and shares the date-to-season convention. Normalize real PlayerGameLog ID aliases at ingestion.

**Why:** changing a hardcoded year would leave the same rollover failure next season. Event time also keeps historical fixtures and current collection from silently using different seasons. The installed endpoint signature and a bounded live response verified the date filter and `Player_ID`/`Game_ID` schema.

### D12 — Treat prior-season backfill as provisional research

**Decision:** predictions use only regular-season history through the preceding league date. Below six current-season games, permit up to twenty prior regular-season games, retaining existing chronological score weights. Save counts/seasons and mark confidence fragile. Backfilled samples cannot qualify for live posting; clean current-season and current-target-team coverage must also meet six games. Backfill stops when six current-season observations exist.

**Why:** there is no validated new-season blending model yet. Inventing a numeric score penalty would imply evidence we do not have. This supplies analyzable cold-start records while preventing an old role from creating confident live alerts. The floor is an operational minimum, not a statistical guarantee; learned blending and availability/minutes modeling remain separate experiments.

### D13 — Enforce explicit scope, cutoffs, and freshness

**Decision:** require explicit standard full-game scope, market identity, finite line, aware start time, and a supported pregame horizon. Recheck a received-board age of at most five minutes and the one-minute pre-tip cutoff after analysis. Reject wrong-season/stale/future context; retain reasons and base research analytics. Use the supplied target team, with provenance, rather than silently relying on the old team. Inputs missing required endpoint fields fail clearly.

**Why:** a successful HTTP response alone does not make a recommendation timely or prove the scope of a market. Current defaults are versioned conservative operational limits, not optimized predictive thresholds. The target team is provider metadata, not a newly implemented official roster/availability service. Received-at age is not an asserted provider pricing timestamp. The 21-day current/400-day prior age limits are recorded and can be evaluated later.

### D14 — Collect the entire returned response before analysis; default to shadow

**Decision:** persist the raw returned board first, then record every candidate as selected/pass/unsupported/error/deferred, including unchanged lines. Store immutable content-addressed input/analytics snapshots, source/policy/configuration hashes, and actual thresholds/flags. Shadow requires no Discord login and never writes legacy posted/graded/seen state. Explicit live mode retains the existing dispatcher with recorded intent and success-only seen updates. A limited analysis budget defers remaining candidates rather than dropping them.

**Why:** selected-alert history cannot evaluate a new selection policy across skipped opportunities. Default shadow begins new-season evidence collection without treating this batch as delivery hardening or model promotion. JSONL and local content-addressed files fit the existing source-of-truth architecture; SQL schema/populations stay stable until a dedicated research-data import is designed.

**Limits:** the existing 250-row provider request is retained. Pagination metadata identifies incomplete/unknown coverage; this is complete logging per returned response, not certified whole-provider coverage. A persisted board exposes an interrupted poll but does not implement automatic crash reconciliation. Discord send/write uncertainty and multi-writer archiving remain stage 4.

### D15 — Fix context controls and bound network/cache behavior

**Decision:** disabling opponent context returns zero before baseline computation. Forward normalized NBA player identity, target team, and season. Expire/version analytics caches and reuse short-lived player/season/date-cutoff logs across props. Stale context is excluded, and refreshed context writes atomically. Prediction-time play-type lookup is cache-only, with explicit baseline fallback; offline fixtures never fetch. Stop after a 403, respect a longer 429 Retry-After, and bound provider requests to fifteen seconds.

**Why:** fixing the ID mismatch would otherwise activate a large network fan-out inside a sixty-second prop subprocess. Cached-only advanced context makes that behavior explicit until a bounded refresh worker exists. Errors must remain errors, rather than masquerading as an empty new season. These controls improve reproducibility and failure handling without claiming to remove provider access restrictions.

**Bounded live evidence:** October 25 checks returned a successful 2026–27 NBA player log (two rows with the expected fields) and a successful thirty-team current-season context build. PrizePicks returned 403 on its first request; the shadow collector recorded failure and entered cooldown. No Discord messages or history rewrites were performed. Full verification logs and health responses are under ignored `reports/season_readiness*`; operating instructions and remaining limits are in `docs/SEASON_READINESS.md`.

**Final verification:** syntax/compile checks and 151 tests passed: 107 existing, 25 Python readiness, and 19 Node collection. Tests cover source/season/clock/field failures, provisional backfill, cache expiry, disabled features, policy mismatches, incomplete provider coverage, storage-before-delivery, and a credential-free offline Node→Python→snapshot workflow. All eight original active/archive JSONL hashes still match the preserved pre-repair snapshot. This verification did not relabel real history or send live Discord messages.

## Feed access investigation — October 31, 2026

### D16 — Diagnose denied access without treating cooldowns as a remedy

**Decision:** use one canonical direct request, retain the original first-request headers for comparison, remove user-agent rotation and guessed state/game-mode fallback queries, classify response failures, honor longer Retry-After values, and store only safe failure metadata. Add a feed-only diagnostic and replace the main bot's deprecated Discord ready listener with `Events.ClientReady`.

**Why:** the observed 403 contains a DataDome challenge rather than a prop board. This does not establish ordinary rate limiting or a specific TLS/IP/location cause. Existing raw snippets exposed challenge identifiers; cookie advice was not a verified fix. A bounded request and clear diagnosis make the failure reviewable without introducing access workarounds. The direct October 31 check again returned 403/DataDome. Request pacing remains necessary but does not establish permission or access. Runtime cooldowns remain in-memory, not persistent across restarts.

### D17 — Verify a vendor sample before changing feeds or hosting

**Decision:** research documented providers and add an optional The Odds API sample diagnostic, limited to one event, three standard markets, and at most two calls. Require the user's own key, expose quota/freshness, redact credentials, and leave production feed selection unchanged. Do not create accounts, buy subscriptions, or activate a substitute provider. The investigation and primary sources are in [docs/FEED_ACCESS_INVESTIGATION.md](docs/FEED_ACCESS_INVESTIGATION.md).

**Why:** free hosting does not solve data access. General free-tier marketing can omit PrizePicks or player props; paid coverage and request budgets need checking. The Odds API documents PrizePicks and a free test allowance, but there is no configured key to verify live entitlement. A newer independent service advertises free access and returned a clearly marked demo; that is not evidence of live coverage or dependable provenance. Any future adapter needs timestamps, pagination, explicit scope/tiers/sides, event identity, and shadow validation before live posting. No provider is assumed official or licensed merely because it advertises PrizePicks data.

**Verification:** all syntax/compile checks and 175 tests passed (151 previous plus 24 feed/vendor regressions). Thirteen checked state/history files, including eight original JSONL sources and the SQLite analytics copy, retain their hashes. One direct live request returned 403/DataDome; the independent service's keyless endpoint returned only marked demo rows. The optional authenticated vendor command reported a missing key and sent zero requests. No accounts, subscriptions, Discord messages, production-provider switches, or historical rewrites were made. Evidence: `reports/feed_access_2026-10-31/`.

### D18 — Correct the cookie audit and budget observations explicitly

**Finding correction:** the initial hand-written `.env` inspection missed whitespace around `=` and incorrectly said no cookie was configured. Parsing with the same `dotenv` library as the application confirms a configured cookie. A mocked transport verifies it is sent exactly, without network calls or disclosure. The March 20 file-modification date does not prove expiry. The application retains a static startup cookie and does not update it from browser sessions or response cookies; the October 31 challenge therefore cannot be blamed on absent cookie plumbing. The investigation report is corrected; the real `.env` remains untouched.

**Decision:** evaluate free collection against a target refresh latency, filtered board size, and monthly reserve, rather than treating credits as props or assuming a paid plan is required. A 600-row, three-page snapshot ten times/day for 30 days would use 900 of the independent vendor's advertised 1,000 requests, before validation of live coverage/freshness. Its stream reconnects after about 285 seconds, so continuous streaming is not a one-request/month shortcut. Cookie renewal or browser-based access remain unverified technical possibilities, not promised fixes. Details and calculated examples are in the investigation; safe evidence is `cookie_wiring_check.json` and `free_budget_analysis.json` under `reports/feed_access_2026-10-31/`.

### D19 — Follow observed schema without guessing full-game scope

**Evidence:** normal navigation to the exact endpoint in the user's existing Chrome session returned 908 projections (187 standard) and a related `duration` record named Full, referenced by projection relationships. The response lacks the direct duration attribute expected by the collector. This establishes a browser data path and reveals a second problem independent of the Node 403. Browser control subsequently stopped because the tool could not verify the active URL; credentials were not exported and no further UI actions were issued.

**Decision:** resolve explicit or linked duration through one shared helper; retain provenance in research quotes and posted alerts. Reject conflicting, partial, missing, or ambiguous declared relationships. Do not hardcode duration ID 11 as full game or rewrite old history. The actual included name is the evidence. Repairing access without this parser change would leave valid full-game candidates incorrectly unsupported.

### D20 — Make session renewal private, reversible, and separately testable

**Decision:** provide a hidden-input local `session:update` command with strict validation, lossless dotenv round-trip checks, an ignored private backup, and atomic replacement of only the cookie setting. Do not accept cookies on the command line, expose them in output, automatically send requests, or alter the real `.env` during implementation. The next live diagnostic requires the user to copy a current cookie privately from their working browser, then run one redacted feed check. Existing bot processes must restart to load it.

**Why:** the cookie is wired correctly but static and old; a normal browser now demonstrably receives the feed. A renewed-session experiment is more informative than assuming payment is necessary or building an unverified browser collector. Browser tooling stopped before session export, so a manual handoff is necessary for this step. A fresh cookie may or may not restore standalone Node access and is not promised as an unattended solution. Safe instructions and browser evidence are in the investigation and `reports/session_recovery_2026-10-31/`.

**Verification:** syntax/compile checks and all 187 tests pass (132 Python, 23 collection, 24 feed/vendor, eight session-update). A serialization regression caught an existing provenance contract: retain posted `marketScopeSource= nba_league_7_feed` and add `marketScopeEvidenceSource` for the resolution method, with full duration evidence. All 14 checked state/history/configuration files are unchanged, including the real `.env`; no Discord messages were sent. Normal Chrome received the board, but restored Node access remains unverified until the manual session-refresh test. Final evidence: `reports/session_recovery_2026-10-31/verification.json`.

### D21 — Retain the direct feed after a successful private session refresh

**Evidence:** a user-supplied current Cookie header was validated and applied locally using the update helper, with a private ignored backup and all non-cookie settings preserved. One fresh Node request returned 1,011 projections. A bounded saved-response shadow cycle then recorded all 1,011, analyzed one, reported zero errors, and sent no Discord messages. The candidate's linked Full scope was recognized; insufficient current-season/current-team/context coverage and prior-season backfill kept it unselected. Among 14 monitored pre-existing files, only the intended `.env` changed; history and SQLite hashes remain unchanged.

**Decision:** keep the direct data path and existing readiness gates. A paid substitute is not required for this demonstrated local session. Do not infer permanent access, an exact cookie-expiration cause, complete provider coverage without totals, or cloud reliability from one success. Measure session lifetime during ordinary bounded shadow operation. No extra real requests, provider purchases, or live posting were needed for the integration check. Safe evidence: `reports/session_recovery_2026-10-31/recovery_result.json`.

## Market coverage and reporting — October 31, 2026

### D22 — Share market definitions across preflight, analytics, context, and grading

**Decision:** move the 46 existing stat labels and unchanged numeric definitions into `config/stat_markets.json`, add only the verified `Blocked Shots` → `Blocks` → `BLK` alias, and load that registry from Node and Python. Normalize case/whitespace; reject unfamiliar stats before Python. Preserve raw provider labels in research quotes and retain posted `statType` for history compatibility, adding canonical names and version metadata. Include the registry hash in collection configuration/cache provenance. Resolve the alias in grading without rewriting or automatically regrading history.

**Why:** three Blocked Shots props in the audited live run failed solely because the provider label differed from the existing Blocks label; a fourth aged out before analysis. A one-sided Node fix would still leave raw posted labels ungradable. Shared definitions avoid that drift and save subprocess work on unsupported stats. Dunks remains unsupported because no validated dunk field exists in the current source. `Blocked Attempts` uses `BLKA` and must not be conflated with blocks. Missing required columns in an otherwise supported NBA market are `missing_stat_fields`, not an unknown-market classification. Existing numeric formulas and scoring thresholds remain unchanged.

### D23 — Separate primary exclusions, overlapping causes, and delivery outcomes

**Decision:** keep existing summary counters and add reporting version 2 with stable primary reason codes, additional quote exclusions, overlapping data-quality counts, raw-stat/odds-type breakdowns, analysis timestamps, before/after-analysis expiry, score-qualified exclusions, and separate delivery skip/error counters. Print readable console lines and retain the complete structured research events. Prioritize static market exclusions before age while recording both. Preserve detailed model-pass text under one stable machine code.

**Why:** the old `unsupported=692/pass=361` did not distinguish nonstandard offers, unknown names, insufficient early-season evidence, or processing delays. Stale nonstandard offers obscured the count of otherwise supported lines lost to age. One primary reason per candidate keeps accounting reconcilable; overlapping causes must remain explicitly non-additive. A selected candidate and a successfully delivered Discord alert are different steps. Delivery instrumentation does not repair send/write uncertainty or implement an outbox.

**Scope and evidence:** offline preflight of the saved 1,053-line response found 824 nonstandard offers, six standard Dunks offers, and 223 supported standard offers, including all four Blocked Shots lines. With a zero analysis budget these 223 were deferred; this is not proof they would qualify. A 301-second replay rejected those 223 for age while retaining age as an additional exclusion on unsupported offers. No score weights, six-game readiness gates, five-minute age limit, or projection influence changed. Batching repeated Python work is the next bounded change. See `docs/MARKET_REPORTING.md` and ignored `reports/market_normalization_2026-10-31/` for details and verification.

**Verification:** all syntax/compile checks and 201 tests passed (139 Python, 30 collection, 24 feed/vendor, eight session-update). Fourteen new tests cover the registry and reporting; the existing offline Node→Python workflow now also exercises a Blocked Shots quote. One existing readiness assertion was updated to distinguish missing NBA columns from an unsupported market. A separate comparison confirms all 46 previous numeric definitions match their pre-change values. Ten monitored files retain their hashes, including all eight active/archive JSONL sources, the real SQLite database, and the current `.env`. Verification made no provider requests, sent no Discord messages, and performed no real-data grading or SQL import.
