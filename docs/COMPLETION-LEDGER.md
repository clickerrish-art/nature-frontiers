# Nature Frontiers completion ledger

Reviewed source HEAD: `0b8cba7cabb7e9498da38949c355ff71b2928aba`
Branch: `codex/nf-durable-publisher-api`
PR: [#30](https://github.com/clickerrish-art/nature-frontiers/pull/30) — must remain open, draft and unmerged.
Scope: Nature Frontiers Facebook + Instagram durable publisher only.

Status definitions: **PASS** means evidence exists at the stated SHA; **INCOMPLETE** means code or integration remains; **NOT TESTED** means no valid evidence; **BLOCKED** means an external permission, runtime or owner action is required.

## Engineering ledger

| ID | Requirement | Status | Evidence at reviewed HEAD | Next exact action |
|---|---|---|---|---|
| SEC-01 | Role-separated Worker authentication | PASS (tested cases only) | Run `46298076828`: missing, invalid, expired and tampered bearer tokens, wrong-role rejection and duplicate identity configuration assertions ran before the failing test at line 202. | Complete full route authorization matrix after API regression passes. |
| SEC-02 | Independent reviewer identity | INCOMPLETE | Worker derives reviewer from verified token; forged body identity is ignored. The review-evidence test fails before completing this path. | Resolve review-evidence 400 and pass independent-review/approval tests. |
| API-01 | Durable content, rights, review, approval and reservation API | INCOMPLETE | Worker routes and SQLite tests exist; exact-head run `46298076828` failed at `worker-api.test.mjs:202`, actual HTTP 400, expected 200. | Resolve the exact review-evidence validation failure; run remaining API assertions. |
| API-02 | Idempotency, concurrency and ambiguous recovery | INCOMPLETE | Test assertions exist after line 202 and were skipped on the failed run. | Verify them on a passing exact-head run. |
| FB-01 | Facebook adapter uses D1 reservations | INCOMPLETE | `scripts/publish-facebook.mjs` still reads/writes `data/campaigns.json` using GitHub Contents API. | Replace active state/reservation path with durable API; preserve campaign, rights and safety gates. |
| IG-01 | Instagram adapter uses D1 reservations | INCOMPLETE | `scripts/publish-instagram.mjs` still uses `createGitHubInstagramStateStore`; publisher writes reservation/recovery state there. | Integrate durable API and remove GitHub JSON state dependency from active publishing path. |
| MED-01 | Exact-byte media validation | PASS (local fixtures only) | Run `46298076828` local D1 lifecycle step passed; FFmpeg decoded PNG/JPEG/H.264 MP4 fixtures and rejected corrupt input. Four-format HTTP handoff passed; negative cases rejected. | Add adapter-to-Worker integration tests; do not claim remote Cloudflare binding validation. |
| MIG-01 | Disposable local migration/lifecycle rehearsal | PASS (separate Phase 1 lifecycle only) | Run `46298076828` reported 19 migration hashes, rollback, concurrency, recovery, expiry boundaries and restart persistence PASS. | Separately verify publisher Worker's own migration chain and schema parity; no staging/production mutations. |
| WEB-01 | Signed Meta webhook and duplicate-event protection | PASS (route tests) | Exact-head run `46298076828` health/media/webhook test step passed. | Preserve regression coverage. |
| CI-01 | Exact-head Worker validation | FAIL | Run `46298076828` on `0b8cba7cabb7e9498da38949c355ff71b2928aba`; failed at line 202 with HTTP 400 instead of 200. | Fix review-evidence regression and rerun exact-head CI. |
| CI-02 | Publishing safety workflow | PASS (publisher jobs skipped) | Run `46298076895` succeeded; safety tests passed; Facebook and Instagram publisher jobs skipped. | Keep dispatch disabled; this is not live integration evidence. |
| CI-03 | Media handoff workflow | PASS | Run `46298076814` succeeded; 10/10 tests passed. | Retain exact-head evidence. |
| CI-04 | Meta OAuth validation workflow | PASS | Run `46298076815` succeeded. | Does not prove publishing scopes or live publishing. |
| SCH-01 | Scheduling based on durable reservations | INCOMPLETE | No integrated adapter/scheduler evidence yet. | Enforce approval, rights expiry, idempotency and held/dead-letter recovery on D1 state. |
| E2E-01 | Integrated Facebook + Instagram 25-case matrix | INCOMPLETE | API tests are partial; publisher adapters remain on GitHub JSON state. | Exercise real integrated routes and transitions for both destinations. |
| D1-01 | Publisher migration parity with authoritative schema | NOT TESTED | No staging/production mutation permitted; local publisher API test currently fails. | Verify against authoritative source snapshot using disposable local DB only. |
| META-01 | Actual Page/account identity, token and publishing permissions | NOT TESTED | CI did not perform live publishing; preflight/publisher jobs were skipped. | Owner-authorized read-only verification; never expose credentials in chat. |
| RUNTIME-01 | Cloudflare Worker/D1/R2 binding verification | NOT TESTED | Local FFmpeg and D1 tests do not validate remote bindings. | Requires separate authorized, cost-controlled runtime test boundary. |
| PROD-01 | Live publication and remote read-back | BLOCKED | No live dispatch authorization; safety controls must remain fail-closed. | Separate explicit owner release authorization after all engineering gates pass. |

## Safety invariants

- No deployment, staging/production D1 mutation, staging/production R2 mutation or live Meta publishing was performed in this audit.
- Publishing remains disabled; dry-run remains enabled; emergency stop remains active.
- PR #30 remains open, draft and unmerged.
- Nature Frontiers remains separate from SonicVhibez.
- Passing tests are not production evidence; no claim of zero risk is made.

## Next sequential action

Resolve the exact HTTP 400 in `workers/nature-frontiers-publisher/worker-api.test.mjs`. The Worker now emits distinct safe error codes for media-hash mismatch, caption-hash mismatch and incomplete review checks; the regression assertion includes the returned error code. Then inspect the next exact-head CI result before starting Facebook/Instagram adapter integration.
