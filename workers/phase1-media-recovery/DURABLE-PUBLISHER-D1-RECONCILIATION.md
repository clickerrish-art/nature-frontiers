# Durable publisher schema reconciliation and local D1 test gate

**Updated:** 2026-11-29  
**Status:** <strong>Migration source recovered; local D1 harness executed successfully in GitHub Actions.</strong>  
**Safety:** source recovery and code-only changes. No staging/production D1, R2, Worker deployment, Meta API, or provider mutation was performed.

## 1. Active implementation branch

- Repository: `clickerrish-art/nature-frontiers`
- Branch: `codex/nf-durable-publisher-api`
- PR: [#30](https://github.com/clickerrish-art/nature-frontiers/pull/30), keep OPEN / DRAFT / UNMERGED.
- No change to `main`.

## 2. Authoritative clean-bootstrap migration source recovered

Recovered the complete 19-file clean-bootstrap migration set from:

- Source repository: `clickerrish-art/nature-frontiers-private`
- Source branch: `codex/nf-licensed-stock-media-pipeline`
- Source PR: [#15](https://github.com/clickerrish-art/nature-frontiers-private/pull/15), OPEN / DRAFT / UNMERGED.
- Reviewed source branch head: `50518c6dd7b6c7db8024463a4a488a0b6e28b3bf`.
- Source PR base: `codex/job-4c-plan-only-reconstruction` at `a36f32e86c1868f79dd57547d4619cc6e82a6d00`.
- Source manifest path: `migrations/manifest.json`, Git blob `6643026dde9168cefca2e289099f1a94b13506d6`.

All 19 SQL files have been copied byte-for-byte into:

`workers/phase1-media-recovery/test-fixtures/durable-publisher-migrations/`

The folder contains:
- `0001_initial.sql` through `0019_publisher_system_actor_audit.sql`;
- `source-manifest.json`, preserved byte-for-byte from the source branch;
- `fixture-manifest.json`, pinning all 19 source SHA-256 values and the final source branch head;
- `PROVENANCE.md`, recording the source branch, blob SHAs, migration introduction commits, and historical-ledger limitations.

This is a test fixture directory, not the active production migration directory. The recovered files have not been applied to any remote database.

### Ordered clean-bootstrap lineage

1. `0001_initial.sql`
2. `0002_application_hardening.sql`
3. `0003_worker_auth_content.sql`
4. `0004_content_audit_uniqueness.sql`
5. `0005_immutable_content_history.sql`
6. `0006_media_rights_approval_immutability.sql`
7. `0007_campaign_workspace.sql`
8. `0008_system_safety_controls.sql`
9. `0009_meta_token_encryption.sql`
10. `0010_job4c_plan_lifecycle.sql`
11. `0011_meta_instagram_unified_login.sql`
12. `0012_licensed_stock_media.sql`
13. `0013_temporary_media_publication_receipts.sql`
14. `0014_private_media_stream_approval.sql`
15. `0015_private_media_approval_immutability.sql`
16. `0016_durable_publisher_lifecycle.sql`
17. `0017_publisher_event_sequence_fix.sql`
18. `0018_publisher_worker_run_integrity.sql`
19. `0019_publisher_system_actor_audit.sql`

### Lifecycle migration provenance

| Migration | Original Git blob SHA | Source history |
|---|---|---|
| 0016 durable publisher lifecycle | `0839c9752d3c52ec41fe961c518ce852353219cb` | Schema implementation `4275d7fe3e34daa4d76739958bf7232401a46cb9`; registration `8100cad90fea5b8ed220cddf5d8299c3e9e1c840`. |
| 0017 publisher event sequence fix | `3f0b2b73b3801214ac0abbc9a73f12a53eee6557` | Forward-only fix after a disposable-D1 attempt-reservation test exposed job/attempt event-sequence collision. |
| 0018 worker-run integrity | `5e113b368c55e623c82dee8ec95aa33a3972588d` | Added in `44c3dbfed2d21a17b13db9943686fe7bc2ee5f77`; manifest registration `1a736a6f3ebb2034310493c281687ac0e6998566`. |
| 0019 system actor audit | `82f8177e4f84399247a90fefb76f293155becc41` | Actor implementation `de5e867689975835acf02343ee39cea844c0b248`; registration `15856fe965db78e1891917073b088dc0c20c756f`; final checksum repair `0141050dea90274431921bfe8b543f6f6c9d6e56`. |

### Source manifest caveat

The original manifest's `sourceHeadAtReview` points to `c776713b61ffbce729cb27f658cbccd7344ecb49`. Inspecting that exact Git tree shows only migrations 0001–0017. Migrations 0018 and 0019 were added later on the same source branch. The source manifest field was not advanced when its list was extended.

The fixture manifest therefore records the final source branch head `50518c6dd7b6c7db8024463a4a488a0b6e28b3bf` and preserves the original declared head separately. The local integration script recomputes SHA-256 from the exact copied file bytes and fails before migration apply if any file differs from the source manifest.

### 0010 numbering caveat

The PR #15 clean-bootstrap sequence uses:
- `0010_job4c_plan_lifecycle.sql`, inherited from PR #15's base;
- `0011_meta_instagram_unified_login.sql`, copied byte-for-byte from PR #14's original 0010 source;
- licensed-media migrations 0012–0015;
- durable publisher migrations 0016–0019.

Other refs contain distinct files also numbered 0010. This is a reviewed clean-bootstrap order for the PR #15 branch only. It is not authorization to retarget/merge PR #14 or #15, rewrite existing migration ledgers, or apply this sequence to an existing database.

## 3. Historical staging/production migration provenance remains unresolved

The source branch's read-only migration-history report records:
- Staging custom `nf_schema_migrations`: exactly one row, `0009_meta_token_encryption.sql`; the observed schema had additional objects with no corresponding ledger rows.
- Production: neither `nf_schema_migrations` nor `d1_migrations` exists.

Therefore the recovered 19-file set is authoritative as a **source-controlled clean-bootstrap manifest**, not as proof of what was historically applied to staging or production. Do not backfill, relabel, or infer historical applied migrations from it.

## 4. Local D1 harness implemented in PR #30

Added:
- `wrangler.local-d1.toml`: synthetic D1 UUID `00000000-0000-0000-0000-000000000001`; only one D1 binding; no account ID, R2 binding, cron trigger, or staging/production database ID.
- `publisher-lifecycle-local-d1-test-entry.js`: a separate local-only Worker entrypoint with a guarded batch-rollback probe; it delegates normal publisher API routes to the existing rehearsal entrypoint.
- `publisher-lifecycle-local-d1.integration.mjs`: verifies the exact 19-file SHA-256 manifest, applies migrations with Wrangler `--local`, seeds synthetic fixtures, starts Wrangler local Worker, and exercises the real D1 binding.

The local test sequence now covers:
1. Exact 19-file fixture inventory and SHA-256 validation; fresh local migration apply, a second no-op apply, and the 19-row migration health gate.
2. Migration failure atomicity in a second disposable local D1 database: an intentionally invalid migration creates a table and inserts a row before failing; the test confirms neither the partial table nor migration-ledger row survives. The corrected migration is then replayed and verified exactly once.
3. Fail-closed safety controls, owner authentication, foreign-owner rejection, exact-payload hash mismatch, invalid worker ID, idempotent job creation, and planner behavior.
4. Current-approval eligibility revalidation before job approval, lease claim, attempt reservation and media preparation. Revoked approval receipts block claims, media preparation and new job creation; revoked media-rights evidence blocks new job creation. The media handoff independently binds its read-only lookup to the exact receipt ID, content, platform, source revision hash, rights hash, and current receipt.
5. Approval and media-rights expiry boundaries: expired timestamps and timestamps equal to SQLite `CURRENT_TIMESTAMP` both reject lease claims. Expiry triggers are restored after the isolated boundary probes.
6. Content revision supersession: inserting a newer revision revokes the older exact-hash approval, and the existing job's claim is rejected.
7. Fail-closed media preparation when the private R2 binding is absent, plus confirmation that no dispatch route is exposed.
8. Real D1 `batch()` rollback with injected failures at later statements: lease claim + worker-run insert; attempt reservation at both the attempt-insert and final job-transition statements; interruption at both the job-transition and final worker-run statements; owner-confirmed recovery at worker-run closure; owner lease release at worker-run closure; and both scheduled lease-reaper branches. Each failure is followed by database reads proving the transaction left no partial state.
9. Concurrent claims: exactly one winner and one conflict for the same job.
10. Wrong lease token rejection, release rejection while an attempt is reserved, successful owner-only lease release, stale-token rejection, cancellation and terminal-state protection.
11. Attempt-limit enforcement, explicit no-provider-dispatch owner reconciliation, retry eligibility, and both lease-expiry recovery branches.
12. Append-only event history, immutable publisher-job identity, immutable worker-run identity, immutable attempt history, and contiguous event sequence numbers.
13. Worker restart against the same local D1 and persisted event-history read-back.
14. Provider mutation disabled throughout; no R2 binding, cron, account ID, Meta credentials, or remote D1 config in the local Worker.

The CI workflow invokes this script on PR #30 changes. It pins Wrangler `4.169.0` and uses `--local` for D1 migration apply, D1 execute and Worker dev. The migration-failure probe uses its own temporary config, unique synthetic D1 ID and temporary persistence directory. The harness does not use the private source branch's staging-bound `wrangler.toml` or its remote phase-2 smoke config. The local-only principal override is accepted only when `NF_PUBLISHER_LOCAL_D1_TESTS=true` is set in the local test configuration.

**Comprehensive Phase 1 local D1 failure-test status: PASS** on exact PR head `54dbd3ab00db4ed192fe52fdd4bf422add78165f`. GitHub Actions push run [46285215225](https://github.com/clickerrish-art/nature-frontiers/actions/runs/46285215225) and PR validation runs [46285220103](https://github.com/clickerrish-art/nature-frontiers/actions/runs/46285220103), [46285219968](https://github.com/clickerrish-art/nature-frontiers/actions/runs/46285219968), and [46285219977](https://github.com/clickerrish-art/nature-frontiers/actions/runs/46285219977) completed successfully. The local D1 integration step passed after executing the migration failure/replay probe, expiry and supersession cases, and all injected lifecycle batch failures. The same CI job passed all 33 Phase 1 tests and the subsequent publisher, Meta webhook, and Instagram safety suites. No publisher or Meta credentials were exposed. This is local SQLite/D1-emulator evidence only; it does not establish remote Cloudflare D1 parity or historical staging/production state.

## 5. Current gate

| Gate | Status |
|---|---|
| Exact 0016–0019 source files and Git provenance | <strong>RECOVERED</strong> |
| Full 0001–0019 clean-bootstrap source chain | <strong>RECOVERED</strong> |
| Source manifest SHA-256 values copied | <strong>PASS</strong> — all 19 hashes verified in CI |
| Source-head pointer discrepancy | IDENTIFIED and documented |
| Historical staging/production applied migration history | BLOCKED / NOT RECOVERABLE from available ledgers |
| Local-only D1 config and Worker test entrypoint | IMPLEMENTED |
| Local D1 integration script | IMPLEMENTED; comprehensive failure coverage PASS |
| Actual local D1 migration apply and lifecycle execution | <strong>PASS</strong> — comprehensive failure suite on run 46285215225 and PR validations |
| Real remote D1 parity | NOT_TESTED; not part of this gate |
| Staging/production changes | NONE; NOT AUTHORIZED |

**Phase 1 local D1 lifecycle failure-test gate: CLOSED — PASS.** The four remaining test groups listed in the preceding plan are now implemented and passed on the exact PR head above. No further local D1 failure-test work is currently outstanding in this scope. Remote Cloudflare D1 parity and historical staging/production migration provenance remain NOT_TESTED / BLOCKED and are separate gates; do not touch remote resources without a separately reviewed, cost-confirmed authorization.


## 6. Exact-hash private media handoff verification

The media handoff regression suite now exercises the Worker-native preparation boundary with an in-memory private-R2 test double and a valid synthetic PNG fixture:

- A current approved job reads the exact private object key and rechecks the exact approval receipt, source payload hash, media hash, rights-evidence hash, destination scope and expiry before object retrieval.
- The retrieved bytes are SHA-256 verified before decoding. Full image decode is represented by the injected test decoder, then the Worker adapter returns `PREPARED_NOT_DISPATCHED`.
- The adapter's dispatch function is asserted to reject with `PROVIDER_DISPATCH_DISABLED` / HTTP 403.
- The actual `/api/publisher/jobs/:id/prepare` route is exercised through the rehearsal Worker entrypoint with fake D1 and an in-memory R2 binding; it returns `PREPARED_NOT_DISPATCHED`, and the nonexistent `/dispatch` route returns 404.
- The route test replaces network fetch with a hard failure and confirms that no provider network call occurs.
- Corrupted object bytes are rejected before the decoder runs.
- A rights record that excludes the selected platform and an expired rights record are both rejected before any R2 read.

**Exact-head offline CI: PASS** — workflow [46287412605](https://github.com/clickerrish-art/nature-frontiers/actions/runs/46287412605), tested PR merge checkout `c99cf61e705fe2c04d94f16fab7639057a5ee661` containing PR head commit `41c4d17fe0ba1293457adbe17c3353c5b24448f4`. The dedicated job reported 6 tests, 6 passed, 0 failed, 0 skipped.

This is deterministic module-level evidence using an in-memory R2 double. It does **not** establish a real Cloudflare R2 binding, deployed Worker runtime decoding, public media delivery, or provider publishing. No Cloudflare R2, D1, Worker deployment, Meta API or provider mutation was used.


## 7. Temporary Instagram media delivery revalidates the exact approval receipt

A security review of the temporary Instagram feed-image endpoint found that it rechecked the approved job and current media-rights evidence, but did not independently join the exact approval receipt at media-fetch time. A signed URL could therefore remain usable until its short expiry if the receipt were revoked after preparation.

The endpoint now joins `approval_receipts` by the job's exact `approval_receipt_id`, content ID, platform, approved decision, source-revision payload hash and rights-evidence hash. It also requires the receipt to remain unrevoked and unexpired at fetch time. This is in addition to the existing private-R2 object-key, media-hash, rights-scope, rights-expiry, HMAC signature and five-minute URL lifetime checks.

Regression coverage:
- Valid signed temporary Instagram media URL returns the exact bytes and matching SHA-256 response header.
- Revoked or expired approval receipt produces a not-found response before any R2 object read.
- The exact approval-and-rights SQL join is also executed against the disposable local D1 lifecycle fixture, verifying that the query is valid SQLite/D1 SQL and selects the current receipt.

**Offline media handoff tests: PASS** — [workflow 46288050874](https://github.com/clickerrish-art/nature-frontiers/actions/runs/46288050874), 8 tests passed, 0 failed, 0 skipped.

**Exact-source full Worker/platform validation: PASS** — [workflow 46288050916](https://github.com/clickerrish-art/nature-frontiers/actions/runs/46288050916). The full job completed every step successfully, including the disposable local D1 lifecycle harness, health/media/webhook routes, SQLite-backed content/rights/approval/reservation tests, Instagram API and media contracts, cross-platform pre-publish gate, fail-closed publishing controls, and CI credential-exposure check.

**Publishing safety: PASS** — [workflow 46288050933](https://github.com/clickerrish-art/nature-frontiers/actions/runs/46288050933). The safety suite passed; Facebook publisher, Instagram publisher and Instagram preflight remained skipped. No provider publishing occurred.

**OAuth scope isolation: PASS** — [workflow 46288050881](https://github.com/clickerrish-art/nature-frontiers/actions/runs/46288050881). The mocked/scope-isolation test passed; no live Meta OAuth or platform request was made.

These results are offline/local-only verification. They do not prove a deployed Cloudflare Worker, remote D1 parity, a real R2 binding, external Instagram media-fetch behavior, or publishing permission. No deployment, remote D1/R2 mutation, provider request or publishing action was performed.
