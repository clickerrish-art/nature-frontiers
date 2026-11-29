# Nature Frontiers completion ledger

Reviewed implementation commits: `d2cf23d1e339a2e7607091efdae79abfda2f592c` (root-cause fix), `f49db2eeef150cae50a08afdaf9e57d143215ad1` (boundary-test count correction)
Branch: `codex/nf-durable-publisher-api`
PR: [#30](https://github.com/clickerrish-art/nature-frontiers/pull/30) — must remain open, draft and unmerged.
Scope: Nature Frontiers Facebook + Instagram automation only. No SonicVhibez changes.

## Current exact-head evidence

- Prior exact-head run `46299322053` on `5f2ab155aec6870c411c3b1485a44a267930a607` failed in `workers/nature-frontiers-publisher/worker-api.test.mjs`, step 14 (SQLite-backed content, rights, approvals and durable reservation API). Later test steps were skipped because this required step failed.
- Root cause confirmed by source inspection: the review-evidence route selected only `id, media_sha256, status`, then read `item.caption` and `item.caption_sha256`. Both required fields were absent from the row, so valid exact-caption hash evidence was rejected.
- Implementation commit `d2cf23d1e339a2e7607091efdae79abfda2f592c` changes the review-evidence SELECT to include `caption` and `caption_sha256`. Hash comparisons remain strict and unchanged.
- The root-cause commit adds regression coverage for UTF-8/Unicode, CRLF line endings, tabs, trailing whitespace, punctuation, empty/whitespace-only rejection, and a 10,000-character caption boundary. It asserts exact caption persistence and SHA-256 over UTF-8 bytes. Follow-up commit `f49db2eeef150cae50a08afdaf9e57d143215ad1` updates the expected content-list count to include the new long-caption fixture.
- Exact-head CI for the updated branch head is pending; no test is marked PASS until its run and logs are inspected.

## Authoritative remaining-work ledger

| ID | Status | Evidence / remaining dependency | Next action |
|---|---|---|---|
| A — exact caption hash | INCOMPLETE | Root cause fixed in `d2cf23d1e339a2e7607091efdae79abfda2f592c`; exact-head test result pending. | Inspect the new publisher Worker validation run; fix any remaining root cause without weakening hashes. |
| B — publisher API regression suite | INCOMPLETE | Prior run `46299322053` failed at API test step 14; later steps skipped. | Require the entire API suite and all following required workflow steps to pass. |
| C — D1 schema and migrations | INCOMPLETE | Five publisher migrations exist; parity with shared lifecycle schema and migration provenance not yet fully established. | Reconcile schema, indexes, constraints and migration lineage read-only; add offline parity tests. |
| D — Facebook shared D1 adapter | INCOMPLETE | `scripts/publish-facebook.mjs` still reads/writes `data/campaigns.json`, GitHub Contents campaign state, circuit-breaker JSON and JSON audit. | Replace active reservation/attempt/reconciliation state with shared D1 API after A–C pass; retain campaign configuration/history safely. |
| E — Instagram shared D1 adapter | INCOMPLETE | `scripts/publish-instagram.mjs` still uses `createGitHubInstagramStateStore` and `data/instagram-publishing-state.json`. | Replace active reservation/attempt/reconciliation state with the same shared D1 API after A–C pass. |
| F — remove active JSON reservation dependencies | INCOMPLETE | Both active platform paths still depend on GitHub JSON state. | Prove both adapters use D1 exclusively; no JSON fallback on D1 failure. |
| G — scheduling and recovery | INCOMPLETE | Shared API reservations/reconciliation exist, but full scheduler, lock ownership/release, backoff and restart recovery integration is not verified. | Implement after D–F, with deterministic offline concurrency/restart tests. |
| H — integrated platform matrix | INCOMPLETE | API lifecycle covers Facebook and Instagram targets, but not the required full cross-platform matrix, provider mutation assertions or all concurrency/expiry/restart cases. | Add full positive/negative and ambiguous-response matrix after integration. |
| I — security and operations audit | INCOMPLETE | Local auth, webhook and fail-closed tests exist; production identity, permissions, secrets, dashboard and observability remain unverified. | Complete source-level audit, then separately record externally authorized checks. |
| J — exact-head CI | INCOMPLETE | Latest known run `46299322053` failed; exact-head run for `d2cf23d1e339a2e7607091efdae79abfda2f592c` pending. | Inspect every required run, job, step, skip and warning at the final head. |
| K — production checks | NOT TESTED | No deployment, remote D1/R2 mutation, live Meta call or publication authorized/performed. | Keep blocked until explicit authorization and independent environment evidence. |

## Safety and project boundaries

- Publishing stays disabled; dry-run stays enabled; emergency stop stays active.
- No Worker deployment, remote Cloudflare resource invocation, staging/production D1/R2 mutation, or Facebook/Instagram publication.
- No paid services or infrastructure.
- Fail closed on uncertain configuration, identity, rights, approval, integrity or persistence.
- PR #30 must remain open, draft and unmerged. Never modify `main`, reset, rebase, force-push or destroy history.
- Preserve campaign configuration, audit history, migration history and safety tests.
- Production readiness and risk-free operation are not claimed.

## Next exact action

Inspect the new exact-head publisher Worker validation run for `d2cf23d1e339a2e7607091efdae79abfda2f592c`. If A passes, proceed to the remaining publisher API regression failures and D1 schema reconciliation; do not start D/E integration until A–C are verified.
