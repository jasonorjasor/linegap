# PrizePicks feed-access investigation

Investigated October 31, 2026 (America/Tijuana). This is an access diagnosis and a vendor evaluation plan, not a claim that unattended collection is repaired.

## Conclusion

The original standalone Node request received an access challenge. Normal navigation in the existing Chrome session then returned 908 projections (187 standard). After the user supplied a current cookie, the same Node path returned 1,011 projections, restoring local feed access for the tested session. One saved-response shadow cycle successfully analyzed a candidate, which remained unselected under current-season data-quality gates. A paid provider is not required for this demonstrated local path. Session lifetime and unattended cloud operation remain unverified; successful Discord login is a separate signal.

## Evidence and its limits

- The user's run connected to Discord and refreshed 2026–27 context, then received HTTP 403 with a `geo.captcha-delivery.com/interstitial/` response URL.
- One additional direct request using the existing first-request headers returned HTTP 403, classified `provider_challenge` / `datadome`, with no board. Checked at `2026-11-01T03:04:45.271Z`, which is October 31 locally. Safe output: `reports/feed_access_2026-10-31/direct_check.txt`.
- This is not a demonstrated 429 rate limit. The response does not reveal whether IP reputation, client behavior/signature, session state, or another rule caused the challenge. The domain/body identify the challenge family; no TLS cause, account ban, or geographic restriction is proven. DataDome's [response-handling documentation](https://docs.datadome.co/reference/validate-request) describes challenge responses being returned instead of contacting an application's backend.
- **Corrected configuration finding:** a proper `dotenv` parse confirms that `.env` contains a configured PrizePicks cookie, including DataDome and Cloudflare-clearance cookie names. The initial ad-hoc inspection incorrectly reported it absent because it did not handle spaces around `=`. The application uses `dotenv` correctly and sends the configured cookie. A mocked transport confirmed exact header/runtime equality without any network request or cookie disclosure. The file's last-modified timestamp is March 20, 2026; this indicates an old configuration file, not a proven cookie expiry. No configured device override or The Odds API key was found. Values and credentials were not printed or changed.
- No official public developer contract for this projections endpoint was found in the reviewed PrizePicks documentation. The published [terms, section 16](https://www.prizepicks.com/help-center/terms-of-service) restrict automated access and security workarounds. This investigation does not establish an authorized official integration. Provider access or express permission should be established for unattended use.
- No cloud-hosted request was tested. Hosting would change the execution environment, not automatically confer data access.

## What the code was doing

The Node collector used `node-fetch` against `/projections`, with a 250-row response limit, browser-style headers, an optional cookie/device ID, and guessed fallback query variants (`state=CA`, `game_mode=pickem`). After 403 it stopped that cycle and entered an in-memory cooldown; later cycles could rotate user-agent strings. It logged a raw response snippet and suggested browser cookies for some Cloudflare responses, but did not recognize the actual DataDome response. There was no evidence that the fallback variants, rotation, or cookie advice resolved this failure.

The configured cookie is read once at startup and passed as a fixed `Cookie` header. There is no cookie jar, response-cookie update workflow, or synchronization with a normal browser. Signing in and completing a CAPTCHA in the browser does not update this `.env` value. The fresh 403 was therefore not proof of a missing-cookie bug: the transport includes the configured cookie and was denied. Stale/rejected session state, changed client/network context, or provider enforcement changes are hypotheses; the response alone does not distinguish them. DataDome [documents the cookie as one request-legitimacy input](https://docs.datadome.co/docs/cookie-session-storage); the cookie is not a permanent API credential.

With the user's 1,800,000 ms polling interval, regular polls occur every 30 minutes. The five-minute cooldown is a minimum request delay; it does not create a five-minute retry timer. Cooldowns reset with the process and are not a persistent access circuit breaker.

## Changes made during this investigation

1. Extract the feed transport into `src/js/prizepicks_feed.js`, shared by normal collection and the direct diagnostic. Keep the original first-request header signature for a comparable test. Remove identity rotation and guessed query fallbacks; make one canonical request per attempted poll.
2. Classify challenge, generic forbidden, rate-limit, authentication, network, timeout, HTTP, and malformed-feed failures separately. Do not substitute empty boards for failed responses. Respect a longer `Retry-After` on both denials and rate limits.
3. Bound requests to 15 seconds and 8 MiB, and do not automatically follow redirects into challenge pages. Avoid logging response bodies, cookies, or challenge URLs. Preserve safe structured failure metadata in research events.
4. Add `npm run feed:check`. It makes one direct check with the same transport; it does not log into Discord, query NBA analytics, or write posted/graded/seen history. Normal configuration may initialize a missing device-ID cache. Direct Node exit codes are 0 for a valid returned board, 2 for blocked/cooldown access, and 1 for other failures; package runners may surface any failure as nonzero.
5. Add `npm run feed:check:odds`, an optional vendor sample check. It requires a separately obtained `THE_ODDS_API_KEY`; no account was created and no subscription was purchased. It does not integrate or select a new production feed.
6. Use the installed Discord library's `Events.ClientReady` constant in the main collector to remove its deprecated `ready` listener warning. This warning was unrelated to feed access; other standalone entrypoints were outside this repair.

## Alternative providers reviewed

These are independent vendors, not official PrizePicks APIs. Published coverage/pricing is a vendor claim until authenticated responses are tested against the visible board. Do not assume access rights or platform settlement verification from a bookmaker name.

| Provider | Published offer | Assessment |
| --- | --- | --- |
| [The Odds API](https://the-odds-api.com/) | Free 500 credits/month; $30/month for 20,000. [Coverage](https://the-odds-api.com/sports-odds-data/bookmaker-apis.html) explicitly lists `prizepicks` in `us_dfs`, with demons/goblins in alternate markets. | Best documented first sample to test; actual key entitlement, NBA coverage, freshness and missing markets remain unverified. Use the hyphenated domain; similarly named domains are different services. |
| [prizepicksapi.com](https://prizepicksapi.com/pricing) | Advertises 1,000 requests/month free with no card, all leagues/tiers, and five-minute-delayed free streaming. Lists up to 200 rows/request. | A potential $0 experiment, with a very short claimed history beginning October 28, 2026. [Terms](https://prizepicksapi.com/terms) explicitly say unaffiliated. Its documented keyless demo returned HTTP 200 and two rows marked demo; this does **not** verify live access, provenance, completeness, or operational reliability. |
| [OddsLink](https://oddslink.app/pricing/) | Free 1,000 requests/month, but no player props on Free or $24 Starter; $49 Growth includes props. | Its free plan does not meet this project's player-prop requirement. |
| [SportsGameOdds](https://sportsgameodds.com/pricing) | Free tier lists nine bookmakers that do not include PrizePicks; PrizePicks appears explicitly under $299 Pro. $99 Rookie lists more books without enumerating them all. | Do not infer free PrizePicks entitlement from general player-prop marketing. Confirm which paid tier actually includes it before considering payment. |

The independent PrizePicks API [documentation](https://prizepicksapi.com/docs) says active records may remain current for up to 30 minutes and exposes freshness/status fields. Its free stream's five-minute delay can conflict with this project's five-minute freshness gate. Any adapter would need to enforce actual source age, pagination, standard/full-game scope, player/event identity, and available sides. No such adapter was activated here.

## Credit budget for the recommended first test

The Odds API's [reference](https://the-odds-api.com/liveapi/guides/v4/) provides zero-credit event discovery and a separate event-odds endpoint. The sample requests only `prizepicks` and points/rebounds/assists; its documented cost is up to three returned markets times one bookmaker group, or three credits. Quota headers are reported. No blind retries or scanning of every game is performed.

Illustrative monthly calculation, not a measured bill: eight games, three returned markets, and one bookmaker group cost 24 credits per complete slate snapshot. Once a day for 30 days is 720 credits. Every 30 minutes for a ten-hour daily window is 14,400 credits/month. Actual consumption depends on games and markets returned. Therefore 500 free credits can support a bounded evaluation, but not this broad continuous schedule. Hosting cost and data cost are separate.

## Free collection design: volume is different from refresh frequency

A request/credit is not one prop. A market request can contain many players. The Odds API's 500 credits could, for example, cover five games times three returned markets once daily for 30 days (450 credits). Assuming ten available player lines per market, that is 4,500 prop observations; that player count is illustrative, not measured coverage. Repeated checks of one prop are repeated observations, not additional distinct opportunities.

For the independent service's advertised 1,000 requests/month and 200 projection records/page, use `pages = ceil(filtered projection count / 200)`. Budget `pages × snapshots/day × days`, then reserve requests for errors, reconciliation, and targeted verification. Example monthly plans below reserve at least 100 requests and assume a ten-hour daily collection window over 30 days. They do not promise those counts are available or sufficiently fresh.

| Filtered props per snapshot | Pages | Snapshots/day | Requests/month | Approximate spacing within window |
| --- | --- | --- | --- | --- |
| 200 | 1 | 30 | 900 | 20 minutes |
| 400 | 2 | 15 | 900 | 40 minutes |
| 600 | 3 | 10 | 900 | 60 minutes |
| 1,000 | 5 | 6 | 900 | 100 minutes |

For example, 600 props checked ten times/day over 30 days yield 180,000 prop observations using 900 requests. This is not 180,000 unique props. Filter to NBA, supported full-game stats, and eligible sides/standard tiers; page completely and deduplicate while preserving provider timestamps. Cache NBA history/context separately so each new quote does not trigger another NBA fetch. Cached lines must retain their real age; caching cannot certify that an offer remains available between observations.

### Streaming is bounded too

The independent service's stream charges one request per connection, but its [reference](https://prizepicksapi.com/docs#live-stream-sse) says it closes each connection after about 285 seconds, then requires reconnecting. A ten-hour/day stream over 30 days needs about 3,780 connections, exceeding the free allowance even before snapshots. A two-hour/day window needs about 780 connections; adding one daily three-page, 600-prop snapshot gives about 870 requests/month. These are estimates assuming normal reconnects, not verified usage or a delivery guarantee. The free stream is delayed five minutes, which conflicts with the collector's five-minute source-freshness limit once ingestion lag is included. Treat it as research input unless fresh offers are independently revalidated; do not relabel delayed data as current.

Persist stream cursors and reconcile snapshots rather than counting on an unlimited open connection. Do not assume every event carries enough identity/scope data to analyze without a baseline. Authenticate and measure a small sample before implementing this architecture.

### Direct-access options to evaluate separately

The cookie plumbing is already active; restoring reliable direct access is not proven impossible, but it is not a code fix established by current evidence. A legitimate session renewal could change the result temporarily, while continuing to require manual maintenance. Normal browser operation is technically different from standalone HTTP requests, but a browser collector would require its own supported access basis, session handling, compute budget, and recovery from interactive challenges. Neither approach has been implemented or verified here. Direct permission/partner access is another avenue; no external contact has been made. Avoid committing to browser automation, paid infrastructure, or a provider rewrite before defining the required refresh latency and measuring a successful data path.

## How to run the diagnostics

From the repository directory:

```powershell
npm run feed:check
```

For the optional vendor sample, obtain your own free key at [The Odds API](https://the-odds-api.com/), place it in local `.env` as `THE_ODDS_API_KEY=...`, then run:

```powershell
npm run feed:check:odds
```

The latter selects one future NBA event within 72 hours and checks three markets. It reports valid line counts, market timestamps within five minutes, and quota headers without printing the key. No key means zero requests. No sample means only that this event/market check failed or lacked current coverage, not that the provider has no other NBA lines. A successful sample is still not a working provider adapter, historical grading reconciliation, or complete-board verification.

## Next decision

Start with a free authenticated sample and compare it to the user's current browser board. If coverage is adequate, design a separate provider adapter retaining source identity, provider timestamps, explicit scope/sides, and exact event identity. Keep it in shadow mode first and define a monthly credit cap and polling window before continuous collection. A single successful response is insufficient evidence of long-term reliability. Do not buy a plan or deploy the bot merely to see whether access improves.

The later browser check led to a successful renewed-cookie Node test, described below. Continue bounded shadow collection and measure session reliability before considering a provider switch; vendor sampling remains an alternative if direct access becomes unreliable.

## Validation

All syntax/compile checks and 175 tests passed: the existing 151 plus 24 feed/vendor regression tests. Coverage includes redacted challenge evidence, no fallback/redirect requests, 429 versus 403 classification, Retry-After dates/seconds, cooldown expiry, malformed successful responses, network errors, credential redaction, vendor identity/market/freshness checks, bounded request counts, and no-key zero-request behavior. Help commands were also checked without network access.

Preservation hashes confirm all 13 checked state/history files, including eight original active/archive JSONL files and the SQLite analytics copy, are unchanged. No Discord login or message was attempted during diagnostics. The user configuration was not edited, no paid service was activated, and no substitute production provider was enabled. Evidence is under ignored `reports/feed_access_2026-10-31/`, including `verification.json`, `tests_final.txt`, and `history_before.json`. Code/document changes remain local for review.

## Session recovery follow-up

### Successful normal browser data path

Using the existing signed-in Chrome session, one normal navigation to the same canonical `/projections?league_id=7&per_page=250&single_stat=true` URL returned valid JSON containing 908 projections, 187 of them `standard`, and 70 included resources. The response reported one page. HTTP status was not separately captured. No CAPTCHA was completed by the agent, credentials were not exported, and no wager or deposit action was taken. Native browser control then stopped because the tool could not verify the active URL confidently; no further UI actions were attempted that turn.

This narrows the failure: the endpoint still serves data in the user's browser session, while the Node request using the old saved cookie was challenged. It does not isolate cookie state versus browser/client context. A future one-shot test with a renewed cookie is needed. A browser success does not certify provider permission or guarantee automated-browser/cloud reliability.

### Actual response schema repair

The live response does not set `attributes.duration`. It links `relationships.duration.data = {type: 'duration', id: '11'}` to an included duration record whose name is `Full`. The previous strict parser would have marked these legitimate full-game records as unsupported even after feed access recovered.

The collector and posted-alert builder now share this scope resolver and retain the evidence used. They accept an unambiguous linked Full resource, preserve the explicit-attribute path for existing records, and reject missing/partial/unknown/conflicting/duplicate declared duration evidence. The numeric ID alone is never treated as proof of scope. Existing historical alerts are not relabeled. No scope or score thresholds were relaxed.

### Private local cookie refresh

`npm run session:update` prompts locally for hidden input, rejects multiline/invalid/oversized values and cookie arguments, preserves unrelated environment settings, writes a private backup under ignored `data/active/session_backups/`, and replaces `.env` atomically. Duplicate or multiline cookie declarations require manual review. It sends no requests and does not synchronize with Chrome or claim to solve an access challenge. The actual `.env` has not been modified during implementation.

User steps for the remaining diagnostic:

1. In the working Chrome session, open the [same feed URL](https://api.prizepicks.com/projections?league_id=7&per_page=250&single_stat=true).
2. Open Developer Tools with F12, select Network, and reload once. Select the `projections` request.
3. In Headers → Request Headers, copy only the `cookie` value. Treat it as a credential. Do not use “Copy as cURL,” put it into a shell command, or paste it into chat. Complete any interactive challenge yourself through the normal browser UI.
4. From the repository, run `npm run session:update`, paste into its hidden prompt, and press Enter.
5. Run `npm run feed:check` once. Share only its redacted diagnostic output. The output now states whether a cookie is configured without showing its value. A still-running bot needs a restart to read a changed `.env`.

If the request succeeds, first run shadow collection and inspect scope/data-quality gates. If the same challenge persists, the evidence does not support further blind retries; browser/client context or provider enforcement remains unresolved. The subsequent successful cookie test is recorded below; an automatic browser collector was not implemented.

**Pre-refresh verification:** all syntax/compile checks and 187 tests pass: 132 Python, 23 collection, 24 feed/vendor, and eight session-update tests. The original posted-alert `marketScopeSource` field remains compatible; the new `marketScopeEvidenceSource` and `durationEvidence` record how the scope was resolved. Before applying the supplied cookie, all 14 checked files, including the real `.env`, eight original JSONL history sources, and the SQLite analytics copy, retained their hashes. Safe evidence and final test output are under `reports/session_recovery_2026-10-31/`. Two additional files were introduced for this follow-up: `src/js/update_session.js` and `tests/session_update.test.js`; changes remain local.

### Successful user-supplied session refresh

The user supplied a current Cookie header as a local attachment. It was validated privately and applied with the checked update helper; no cookie value was echoed or logged. The old `.env` was backed up under ignored `data/active/session_backups/`, all non-cookie settings were verified unchanged, and a fresh Node process loaded the updated value.

One direct request at `2026-11-01T03:27:21.237Z` (October 31 locally) returned valid JSON with 1,011 projections and one reported page. This is successful standalone Node feed access. No reported total was supplied, so complete provider coverage is not certified. Same code/network plus a renewed cookie strongly supports rejected saved session state as the immediate issue; it does not prove a particular expiration timestamp or exclude future client/enforcement changes.

A shadow cycle used this saved response, with one analysis allowed and no additional PrizePicks request. Results: 1,011 recorded candidates, one analyzed, zero errors, 798 unsupported, 212 deferred, one data-quality pass, and zero deliveries. The analyzed Jayson Tatum PRA quote resolved Full scope from the included relationship; NBA analytics completed but reported insufficient clean/current-season/current-team/context coverage and prior-season backfill. Readiness gates remained active. The cycle did not validate live Discord delivery or predictive accuracy.

Only `.env` changed among the 14 monitored existing state/configuration files; all history and the SQLite analytics copy remain unchanged. `.env`, private backups, and generated evidence are ignored by Git. No paid provider, subscription, wager, or Discord message was used. Safe results: `session_refresh_result.json`, `fresh_cookie_check.json`, `shadow_check.txt`, and `recovery_result.json` under the follow-up reports directory. This successful check does not establish how long the session will remain accepted.
