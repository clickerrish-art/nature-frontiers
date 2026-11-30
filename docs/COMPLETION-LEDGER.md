# Nature Frontiers completion ledger

Reviewed implementation commits: `d2cf23d1e339a2e7607091efdae79abfda2f592c` (root-cause fix), `f49db2eeef150cae50a08afdaf9e57d143215ad1` (boundary-test count correction)
Branch: `codex/nf-durable-publisher-api`
PR: [#30](https://github.com/clickerrish-art/nature-frontiers/pull/30) — must remain open, draft and unmerged.
Scope: Nature Frontiers Facebook + Instagram automation only. No SonicVhibez changes.

## Current exact-head evidence

- Workflow run `46300714392` checked out commit `f49db2eeef150cae50a08afdaf9e57d143215ad1` (not the subsequently updated PR head `520eb66e01f53eee9b3d787dcc7039c93d027ec8`). Job `141464800202`, step 14 (`node workers/nature-frontiers-publisher/worker-api.test.mjs`) failed at test line 259: expected HTTP 409 but received 400. The full job log confirms this was the wrong-account reservation fixture reaching request validation without the required caption hash. The later workflow steps 15–20 were skipped.
- Implementation commit `ab469d5465bfb6018827e2e77a2f0d807c1b6972` adds the already-computed `captionHash` to the wrong-account reservation request fixture. The expected `wrongAccount.status === 409` assertion and all production validation remain unchanged.
- Exact-head validation is running against `ab469d5465bfb6018827e2e77a2f0d807c1b6972`: publisher Worker validation run `46301762600` (job `141468023847`), staging Meta OAuth validation run `46301762720`, gated publishing safety run `46301762642`, and offline durable publisher media handoff run `46301762632`. The latter run's job completed successfully; the other runs were still in progress at the last inspection. No pending run is marked PASS.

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


## 2026-11-29 baseline refresh and Gate 1 owner-recovery concurrency

This section supersedes the earlier "Next exact action" above. Historical records above are retained.

### Gate 0 — PASS at baseline `a6b88b0abc2a57536dae020c6fe99673fb126d6a`

- Repository: `clickerrish-art/nature-frontiers`; working branch: `codex/nf-durable-publisher-api`.
- PR #30 verified OPEN, DRAFT and UNMERGED; base `codex/instagram-unified-login-setup`; baseline head exactly `a6b88b0abc2a57536dae020c6fe99673fb126d6a`.
- Exact-head Worker validation run `46309660817`, job `141492952946`: PASS. Steps 4–21 completed successfully, including catalogue validation, migration planner/D1 contracts, Worker and adapter syntax, durable publisher API/FB/IG adapters, disposable local-D1 lifecycle, migration rollback, health/media/webhook routes, content/rights/approval/reservation API, Instagram contracts, cross-platform gate, fail-closed controls and credential-exposure check.
- Exact-head read-only Meta OAuth run `46309660795`, job `141492952545`: PASS, steps 4–5.
- Exact-head offline media handoff run `46309660756`, job `141492952927`: PASS, step 4.
- Exact-head gated publishing run `46309660812`: safety job `141492953348` PASS, steps 4–18; Facebook offline contract job `141493020304` step 4 PASS and live Page adapter step 5 SKIPPED; Instagram offline contract job `141493055346` step 4 PASS and live publisher step 5 SKIPPED; read-only SUAT job `141493020331` step 5 SKIPPED. Skipped jobs remain SKIPPED, not PASS.
- User-designated run `46309654970` completed successfully, but was not returned among the workflow runs associated with baseline SHA `a6b88b0...`; it is retained as historical successful evidence, not exact-head proof.
- No live Meta publishing, deployment, or remote D1/R2 mutation was performed during this baseline refresh. No changes were made to `main`.

### Gate 1 — IMPLEMENTED; final exact-head CI pending

**Root cause fixed:** concurrent owner recovery could read the same ambiguous attempt. The attempt row update was conditional, but later statements in the D1 batch depended only on the resulting state. A losing request could therefore return a conflict after creating a duplicate confirmation audit event.

**Implementation:**
- Commit `a08961ab344feed7310b187588578a5ac20bdad3`: dependent target, content and audit writes are now gated by `changes() = 1` from the immediately preceding conditional state transition; success requires all four writes to affect exactly one row. A competing transition returns HTTP 409 without downstream writes. Adds optional second distinct owner identity configuration, validated with the same secret-strength and identity uniqueness checks.
- Commit `9810e165c3ea6c4b014160f085ab83ca91fbcdb6`: adds two-owner concurrent recovery regression assertions, including one HTTP 200, one HTTP 409, winning remote ID and exactly one confirmation audit event attributed to the winning owner.
- Commit `135c5470c042b9c82af9bccda3a9e1e57c16493d`: makes the race deterministic with a test-only barrier that holds both owner requests until both have read the same ambiguous attempt.
- Test file: `workers/nature-frontiers-publisher/worker-api.test.mjs`.
- Exact final source HEAD before this ledger update: `135c5470c042b9c82af9bccda3a9e1e57c16493d`.
- Status remains NOT_TESTED until the Worker validation workflow passes on the exact final HEAD including this ledger update. Do not infer PASS from the baseline workflow.

### Remaining gate statuses at this ledger revision

| Gate | Status | Evidence / blocker | Next action |
|---|---|---|---|
| 0 — Baseline | PASS | Exact baseline PR metadata and exact-head CI above. | No repeat unless source or PR metadata changes. |
| 1 — Concurrency and recovery | NOT_TESTED | Implementation and deterministic two-owner regression committed; exact-head CI pending. | Inspect final-head Worker validation job and logs. |
| 2 — Durable state and adapters | NOT_TESTED | Baseline adapter contract tests pass; all D1/compare-and-swap failure windows are not yet proven. | After Gate 1 passes, continue the full durable-state matrix. |
| 3 — Scheduling and orchestration | NOT_TESTED | Durable production scheduler, lock lifecycle and restart recovery not fully verified. | Implement after Gate 2. |
| 4 — Platform capabilities | NOT_TESTED | Facebook media formats beyond Page text and unsupported Instagram formats remain out of scope unless explicitly implemented. | Complete the capability matrix and avoid unsupported claims. |
| 5 — Cloudflare deployment readiness | BLOCKED | No dedicated live deployment/environment evidence; do not reuse recovered staging DB. | Establish an isolated authorized deployment target and migration provenance. |
| 6 — Meta authentication | NOT_TESTED | OAuth scope-isolation CI passed; live Page identity/token and Instagram SUAT checks remain skipped or unverified. | Perform read-only checks only when configured credentials are available. |
| 7 — Campaign/media readiness | BLOCKED | Campaign/product/asset human approval, final hashes and rights evidence remain incomplete. | Prepare and review actual owner-approved assets. |
| 8 — End-to-end dry run | NOT_TESTED | Complete integrated Facebook then Instagram dry-run not established. | Run after Gates 1–7. |
| 9 — Controlled live verification | SKIPPED | No explicit live-publication authorization; no live Meta request. | Requires separate explicit owner authorization after all prior gates pass. |
| 10 — Monitoring/operations | NOT_TESTED | Full operational alerting and recovery evidence not yet complete. | Verify after integration and isolated deployment readiness. |
| 11 — Final acceptance | BLOCKED | Multiple gates remain NOT_TESTED/BLOCKED/SKIPPED. | No acceptance claim until every required condition is evidenced. |

### Next exact action

Inspect the durable publisher Worker validation workflow triggered by the final ledger commit. Verify the deterministic two-owner recovery test on that exact HEAD, including both HTTP statuses, final attempt state, remote ID and single audit row. Capture exact run/job/step evidence; if it fails, diagnose from logs, fix the root cause and add regression coverage before rerunning.


## 2026-11-29 — run 46310779052 completed; step 15 verified

### Exact run evidence

- Workflow: `Nature Frontiers durable publisher Worker validation`.
- Run ID: `46310779052`; run number 686.
- Checked-out commit: `43e6f244312eb2a93874aefed053a400194a70e7`.
- Job: `worker-and-platform-safety`; job ID `141496510563`; conclusion SUCCESS.
- Steps 4–21 all completed with SUCCESS, including steps 12–20.
- Step 12: `node workers/phase1-media-recovery/publisher-lifecycle-local-d1.integration.mjs` — PASS. Log at 2026-11-29T21:14:46.730Z reported disposable local D1, 19 migration hashes, rollback/replay, concurrency and batch rollback, owner recovery, lease reaping, approval/rights expiry boundaries, worker restart persistence, four-format real-media decode and Facebook/Instagram feed/Reel adapter matrix. All format cases reported `providerMutation:false`; missing object returned 404 and mismatched hash 409.
- Step 13: `npm run test:publisher-schema` — PASS. Log at 21:14:48.037Z confirms migration order, legacy-row preservation, exact-hash upgrade boundary, tables, columns, indexes, foreign keys, CHECK constraints and atomic failed-upgrade rollback.
- Step 14: `node workers/nature-frontiers-publisher/worker.test.mjs` — PASS. Log at 21:14:48.119Z confirms health/media routes and Meta webhook challenge, HMAC, schema, bounded body, minimal idempotent D1 persistence and fail-closed acknowledgements.
- **Step 15: `node workers/nature-frontiers-publisher/worker-api.test.mjs` — PASS.** Log at 21:14:48.215Z: authenticated D1 content, rights, exact-hash approval, fail-closed reservation, target identity, idempotency, ambiguous reconciliation and audit persistence.
- Steps 16–20 also passed: Meta webhook verifier (7/7); Instagram API client (11/11); Instagram campaign/safety (39/39); Instagram media preflight (5/5); read-only Instagram readiness (5/5); prepublish gate (12/12); publishing safety; and no live credentials exposed to CI.
- Run result is PASS for this exact SHA only. It does not prove newer source commits.

### Post-run regression hardening

- Commit `92b8dcff44199463678d23a0a40749445a72aae6` fixes a nondeterministic assertion in the concurrent-owner recovery test: the final content-target read-back now compares the persisted remote media ID with `igRecoveryWinnerRemoteId`, rather than assuming owner one always wins. This preserves the concurrency test's one-winner/one-conflict assertion and correctly validates either legal winner.
- The correction was made after run `46310779052` completed. Therefore that run does NOT test commit `92b8dcf...`.
- PR #30 remains OPEN, DRAFT, UNMERGED; base `codex/instagram-unified-login-setup`.
- Exact-head Worker validation run `46311088614` is now running for commit `92b8dcff44199463678d23a0a40749445a72aae6`. Gate 1 remains NOT_TESTED for the latest HEAD until the deterministic two-owner test passes in that run.

### Updated next action

Inspect run `46311088614`, especially job `worker-and-platform-safety` and step 15. Confirm the deterministic two-owner barrier, exactly one HTTP 200 and one HTTP 409, persisted winning media ID, and exactly one winner-attributed audit row. Record its exact job/step evidence before progressing.


## 2026-11-29 — Gate 1 and Gate 2 exact-head verification; transition to Gate 3

This section supersedes the previous "Next exact action" above. Historical entries are retained.

### Gate 1 — PASS

- The deterministic two-owner Instagram ambiguous-recovery race is implemented in workers/nature-frontiers-publisher/worker-api.test.mjs.
- The D1 batch gates dependent target/content/audit writes on the successful conditional state transition. The competing owner receives HTTP 409; only the winner may confirm the target and append the confirmation audit.
- Exact source run 46311581471 tested commit 8edd3381923ada8883dae622545f0d1224f6d184; step 15 and the full Worker job passed.
- Latest exact-head Worker validation run 46313405825, run number 699, tested commit 412eef317d597967a626565e01a6eda32547a00f; job worker-and-platform-safety ID 141504717659; steps 4–21 all completed successfully. This re-ran the two-owner API regression on the current head.

### Gate 2 — IMPLEMENTED; exact-head offline verification PASS

Implementation commits:
- 4db7d60bab6fc60ebcea535be63a985414fcf0d3: adds migration 0007_instagram_provider_progress.sql; introduces the publisher-authenticated D1 progress endpoint; persists provider_phase and provider_container_id; adds progress audit events; and moves the active Instagram publishing entry point from GitHub JSON state to the shared D1-backed state adapter.
- 14e556d0001f20d92e1e20706f0a6c38f010e8f5: makes Worker health fail closed when either required Instagram progress column is missing and updates the publishing-safety assertion to verify the D1-backed production wiring.
- 412eef317d597967a626565e01a6eda32547a00f: adds direct tests for D1-backed phase transitions, confirmed-container resume, ambiguous-phase refusal, failed-checkpoint behavior and exact health-schema column checks.

Durability and recovery behavior:
- New attempts start at reserved.
- Instagram persists container_creating before the remote container request, then container_created with the returned container ID, then publishing before the remote publish request.
- A confirmed container_created attempt can resume by reusing its persisted container ID; it does not create a second container.
- An interrupted container_creating or publishing attempt is not automatically retried. It is moved to ambiguous owner reconciliation.
- Legacy attempts migrate as legacy_unknown and are not silently treated as safe to resume.
- Retryable container-not-ready/quota outcomes preserve the reserved attempt and confirmed container checkpoint for a later retry.
- D1 checkpoint failure prevents the local campaign state from advancing.

Exact-head verification on commit 412eef317d597967a626565e01a6eda32547a00f:
- Worker validation run 46313405825, job 141504717659: PASS, steps 4–21 all successful. This includes the disposable local-D1 lifecycle, migration schema and rollback, health/media/webhook routes, SQLite-backed content/rights/approval/reservation API, Instagram API/campaign gates, media/readiness contracts, cross-platform prepublish gate, fail-closed controls and CI credential-exposure check.
- Worker validation run 46313400385 on the same exact SHA also completed successfully.
- Gated publishing run 46313405852: safety tests and offline contracts passed. Live Facebook Page adapter, live Instagram publisher and Unified Login SUAT were SKIPPED; these remain unverified live-platform checks.
- Meta OAuth scope-isolation run 46313405888: PASS.
- Exact-hash offline media handoff run 46313405823: PASS.
- No deployment, remote D1/R2 mutation, live Meta publishing request or public post was performed.

### Remaining gate statuses

| Gate | Status | Evidence / blocker | Next action |
|---|---|---|---|
| 0 — Baseline and PR boundaries | PASS | PR #30 remains open/draft/unmerged; no changes to main. | Preserve these boundaries. |
| 1 — Concurrency and recovery | PASS | Exact-head deterministic two-owner regression passed on run 46313405825. | No repeat unless source changes. |
| 2 — Durable state and adapters | PASS — offline | D1 Instagram progress migration, adapter, safe resume/ambiguity handling and tests passed on run 46313405825. | Proceed to scheduler/orchestration integration. |
| 3 — Scheduling and orchestration | NOT_TESTED | Full scheduled execution, owner-scoped lock acquire/release, lease/backoff and restart recovery are not yet proven as one integrated production lifecycle. | Inspect existing scheduler and D1 job/lock implementation; implement missing links without live DB mutation. |
| 4 — Platform capabilities | NOT_TESTED | Full supported media/capability matrix and provider-side behavior not all proven. | Complete offline capability matrix before any live checks. |
| 5 — Cloudflare deployment readiness | BLOCKED | No isolated authorized deployment target and migration provenance evidence. | Keep deployment disabled; obtain explicit environment authorization and verify target provenance first. |
| 6 — Meta authentication | PARTIAL / NOT TESTED LIVE | OAuth scope-isolation CI passed; live Page identity, Instagram readiness and SUAT remain skipped. | Perform read-only checks only when configured credentials and authorization exist. |
| 7 — Campaign/media readiness | BLOCKED | Final owner-approved campaigns, assets, exact hashes and rights evidence remain incomplete. | Prepare and review real assets; do not invent approvals. |
| 8 — End-to-end dry run | NOT_TESTED | Full integrated Facebook then Instagram dry run not established. | Run after Gates 3–7. |
| 9 — Controlled live verification | SKIPPED | No explicit live-publication authorization. | Requires separate explicit owner authorization after all prior gates pass. |
| 10 — Monitoring/operations | NOT_TESTED | Full alerts, operator recovery and deployment observability evidence incomplete. | Verify after isolated deployment readiness. |
| 11 — Final acceptance | BLOCKED | Gates 3–10 remain incomplete, blocked or skipped. | Do not claim 100% or production readiness yet. |

### Next exact action — Gate 3

Inspect the existing scheduled workflow, publisher job/lease tables, worker claim/release/reaper paths and current D1 API. Build one integrated offline test sequence covering scheduled job selection, owner-scoped lock acquisition, idempotent claim, lease expiry, safe retry/backoff, owner-only release, process restart and ambiguous-attempt handling. Preserve the no-live-DB/no-live-Meta boundaries. Do not repeat the completed Gate 1 or Gate 2 suites except as regression tests on the final exact head.


## 2026-11-29 — Gate 3 scheduled lifecycle and Gate 4 media capability evidence

This section supersedes the Gate 3 "Next exact action" above. No deployment or Cron trigger was created.

### Gate 3 — PASS (isolated plan-only / local D1)

Implementation commit: 098c73c418f3a711546e48cd286beb5498704c80.

- Added workers/phase1-media-recovery/publisher-scheduler-plan-only.mjs as a separate scheduled-event wrapper around the existing D1 planner and lease maintenance functions.
- The wrapper requires NF_DURABLE_PUBLISHER_PLAN_ONLY=true, the exact pinned rehearsal D1 target, and the existing safe system controls/migration ledger. It runs planner then lease maintenance, uses ctx.waitUntil, and always reports dispatchEnabled=false and providerMutation=false.
- It is not wired into the publisher API fetch Worker, has no Cron trigger/configuration, and has not been deployed.
- The local-D1-only /__local_test/scheduler-cycle route invokes the scheduled handler inside the ephemeral integration harness; it is unavailable in the normal rehearsal/production entrypoints.
- Unit tests verify disabled behavior, invalid-time rejection, wrong-target rejection, zero D1 writes for an empty plan, and waitUntil registration.
- The full local-D1 integration now invokes the scheduled event (not a direct planner HTTP call) and then exercises schedule selection, job idempotency, exact-hash approval, owner-scoped job listing, concurrent claim (one winner/one conflict), lease ownership/release, attempt reservation, interruption, owner no-dispatch recovery, lease reaping, backoff/attempt limits, append-only event sequence, restart persistence and expiry/supersession boundaries.

**Exact-head verification on 098c73c418f3a711546e48cd286beb5498704c80:**
- Push Worker validation run 46314152450, run number 702, job worker-and-platform-safety ID 141507058123: PASS; steps 4–21 all successful.
- PR Worker validation run 46314147233: PASS; steps 4–21 all successful.
- The disposable local-D1 integration summary explicitly reports scheduledPlanner=PASS, ownerScopedJobListing=PASS, persistentIdempotency=PASS, concurrentClaim=PASS (one winner, one conflict), ownerRelease=PASS, scheduledLeaseRecovery=PASS, scheduledAmbiguousReconciliation=PASS, workerRestartPersistence=PASS, providerMutation=false.
- The full 19-migration clean-bootstrap fixture was checksum-verified and applied only to Wrangler local D1. Migration failure atomicity and corrected replay passed. No remote D1/R2 was queried or changed.

### Gate 4 — PASS (offline media/capability matrix); live provider behavior remains unverified

The same exact-head local-D1 run 46314152450 / job 141507058123 verified four media/platform combinations using actual FFmpeg/ffprobe-generated media bytes and the Worker-native media preparation adapters:

| Platform | Content type | Actual decode | Worker preparation |
|---|---|---|---|
| Facebook | Feed image (PNG) | PASS | HTTP 200, exact SHA-256 |
| Facebook | Reel (H.264 MP4) | PASS | HTTP 200, exact SHA-256 |
| Instagram | Feed image (JPEG) | PASS | HTTP 200, exact SHA-256 |
| Instagram | Reel (H.264 MP4) | PASS | HTTP 200, exact SHA-256 |

- Corrupt media was rejected by FFmpeg as expected.
- Missing private object returned 404; mismatched object hash returned 409; incorrect expected hash returned 409 for all four formats.
- The dispatch route returned 404. Every preparation case reported providerMutation=false.
- This is real media decoding and local-D1 Worker adapter evidence, not a Meta provider upload/publish test.

### Companion workflows on the same exact source SHA

- Gated publishing run 46314152472: safety tests and offline contracts passed. Live Facebook Page adapter, live Instagram publisher and Unified Login SUAT were SKIPPED.
- Meta OAuth scope-isolation run 46314152430: PASS.
- Exact-hash offline media handoff run 46314152494: PASS.

### Updated remaining gate statuses

| Gate | Status | Evidence / blocker | Next action |
|---|---|---|---|
| 0 — Baseline and PR boundaries | PASS | PR #30 open/draft/unmerged; main untouched. | Preserve. |
| 1 — Concurrency and recovery | PASS | Exact-head deterministic two-owner recovery and atomic D1 batch tests passed. | Regression only. |
| 2 — Durable state and adapters | PASS — offline | D1 Instagram progress phases, confirmed-container resume and ambiguous-state hold passed. | Regression only. |
| 3 — Scheduling and orchestration | PASS — isolated plan-only/local D1 | Scheduled planner + lease maintenance, job lifecycle, owner release, recovery and restart passed. No Cron/deployment. | Keep schedule disabled until Gate 5 authorization. |
| 4 — Platform capabilities | PASS — offline | Four-format real media decode and adapter matrix passed; provider mutation disabled. | Live provider capability remains unverified. |
| 5 — Cloudflare deployment readiness | BLOCKED | No authorized target for the current publisher Worker and historical remote D1 migration lineage is not proven; no deployment authorization/cost confirmation. | Complete source/local-D1 compatibility preflight; do not deploy or mutate remote resources. |
| 6 — Meta authentication | PARTIAL / NOT TESTED LIVE | OAuth scope-isolation passed; live Page/Instagram identity and Unified Login SUAT were skipped. | Read-only checks only when valid credentials and authorization exist. |
| 7 — Campaign/media readiness | BLOCKED | Final real campaign assets, exact rights evidence and owner approvals are not established by synthetic local fixtures. | Obtain/verify actual owner-approved assets and platform-specific rights. |
| 8 — Integrated end-to-end dry run | NOT_TESTED | Planner/lease/media preparation and publisher contracts pass separately; full current Facebook and Instagram campaign execution through one integrated job remains unproven. | Build one no-provider-mutation dry-run across the actual publisher entry points after Gate 5–7 prerequisites. |
| 9 — Controlled live verification | SKIPPED | No explicit owner authorization for live publishing. | Separate authorization required after prior gates. |
| 10 — Monitoring/operations | NOT_TESTED | Production alerting, deployed telemetry and operator response evidence incomplete. | Verify after authorized isolated deployment. |
| 11 — Final acceptance | BLOCKED | Gates 5–10 remain blocked, partial, untested or skipped. | Do not claim 100% or production readiness. |

### Next exact action — Gate 5 source/local compatibility

Build a dedicated Wrangler local-D1 harness for workers/nature-frontiers-publisher using a synthetic D1 ID, the exact migrations 0001–0007, and a local-only Worker entrypoint. Apply migrations, verify the API schema/health gate, then exercise content/rights/approval, reservation/progress, idempotency, ambiguity and owner recovery against the real local D1 binding. Keep the harness free of account IDs, remote D1 IDs, R2 bindings, Meta secrets, Cron triggers and provider dispatch. This improves Cloudflare D1 compatibility evidence but does not clear remote deployment authorization or historical staging/production provenance.


## 2026-11-30 — exact-head Gate 5 local publisher D1 harness failure

This entry supersedes the earlier Gate 5 next action. It records the actual result of the dedicated publisher Worker local-D1 harness. Earlier historical entries are retained and are not promoted to current-head evidence.

### Exact source and PR state

- Repository: `clickerrish-art/nature-frontiers`.
- Branch: `codex/nf-durable-publisher-api`.
- Exact tested source SHA: `4bce6a83bd558a65c6cb8e7eb54aa11ea2428c43`.
- Corrective commit under test: `4bce6a83bd558a65c6cb8e7eb54aa11ea2428c43`, message: `fix: resolve local D1 migrations relative to Wrangler config`.
- PR #30: OPEN, DRAFT, UNMERGED; no merge or base-branch change performed.
- Workflow: [run 46316235745](https://github.com/clickerrish-art/nature-frontiers/actions/runs/46316235745), job `worker-and-platform-safety`, job ID `141513644808`; final conclusion FAILURE.

### Exact step results

| Step | Status | Evidence |
|---|---|---|
| 1–11 | PASS | Setup, catalogue, migration planner contracts, syntax, mocked adapter contracts, Phase 1 recovery tests and FFmpeg installation completed successfully. |
| 12 — exact-source durable lifecycle against disposable local D1 | PASS | Integration summary reported 19 migrations, migration hashes, migration failure atomicity/replay, health, exact-hash approval, concurrency, rollback cases, lease/recovery, append-only history, restart persistence and real media decode. Provider mutation=false. |
| 13 — publisher migration schema and failed-upgrade rollback | PASS | `npm run test:publisher-schema` reported migration order, legacy-row preservation, exact-hash upgrade boundary, tables, columns, indexes, foreign keys, CHECK constraints and atomic failed-upgrade rollback PASS. |
| 14 — publisher API against disposable Wrangler local D1 | FAIL | `node workers/nature-frontiers-publisher/local-d1.integration.mjs` failed at line 76: `local D1 migration ledger missing 0001_initial_schema.sql`. Captured Wrangler output: `No migrations to apply!`. |
| 15–22 | SKIPPED | Downstream steps did not execute after step 14 failed. They are NOT PASS and are NOT independently classified as implementation failures. |

### Step 14 diagnosis — observed facts, not an assumed fix

- The harness uses a fresh temporary directory for `--persist-to`, applies migrations, then runs `d1 migrations list` against the same configured local database.
- The configured database name is `nf-publisher-api-local-test`; its ID is synthetic.
- Current Wrangler config blob SHA: `e7b9beba6c5a0a34909ed8df4f8562e1d5341511`; it sets `migrations_dir = "migrations"`.
- The source-controlled directory `workers/nature-frontiers-publisher/migrations` exists and contains migrations `0001_initial_schema.sql` through `0007_instagram_provider_progress.sql`.
- Despite those files existing in the repository, the captured migration-list output contains no expected migration ledger entries and reports `No migrations to apply!`.
- The previous config value `workers/nature-frontiers-publisher/migrations` was corrected to `migrations`, but that edit alone did not make step 14 pass.
- Root cause is NOT YET FULLY ISOLATED. Do not make another speculative path edit or weaken the migration assertion. Inspect Wrangler 4.169.0 config resolution, command output from both apply and list, the resolved migrations directory, local D1 persistence path and migration-ledger contents. Add explicit diagnostics/assertions that prove the resolved source directory and applied ledger.

### Current completion status

| Gate | Status | Current evidence / remaining work |
|---|---|---|
| Repository/PR safety | PASS | Branch and PR metadata rechecked before this ledger update; PR remains open/draft/unmerged. |
| Phase 1 durable lifecycle rehearsal | PASS — isolated local D1 | Exact-head step 12 passed; it is not a substitute for the separate publisher Worker API integration. |
| Publisher migration schema/rollback | PASS — offline schema test | Exact-head step 13 passed; actual Wrangler migration application remains blocked by step 14. |
| Publisher Worker local-D1 bootstrap/health/API | INCOMPLETE | Step 14 fails before Worker health/API assertions. Diagnose and fix without removing the ledger check. |
| Publisher Worker routes/API regression | NOT TESTED in this run | Steps 15–16 skipped. |
| Meta webhook/Instagram/prepublish/fail-closed/CI-secret gates | NOT TESTED in this run | Steps 17–22 skipped. |
| Prior Gate 1–4 evidence | HISTORICAL / REQUIRES FINAL-HEAD RECONFIRMATION WHERE SOURCE CHANGED | Earlier ledger entries record passing runs on earlier SHAs. Do not silently treat those as proof for later source changes. |
| Dashboard integrated browser acceptance | NOT TESTED | Requires a synthetic end-to-end browser workflow and server integration evidence. |
| Backup/restore and operational runbooks | NOT TESTED | Must be exercised with disposable resources and documented. |
| Live Meta identity/OAuth/provider verification | BLOCKED / NOT TESTED LIVE | Requires separately authorized account access; no credentials in CI. |
| Deployment/production release | BLOCKED | Explicitly prohibited by current scope; no deployment or remote mutation. |

### Next exact action

Before any edit, reverify branch/PR head and fetch current blobs. Diagnose why Wrangler 4.169.0 reports zero migrations even though the seven source files exist. Determine whether the config is loaded, the resolved migrations directory, whether `--persist-to` is honored by the D1 migration commands, and what the list command actually returns. Add a regression check for the discovered cause, commit only to `codex/nf-durable-publisher-api`, then wait for and inspect the new exact-head workflow. Do not run steps 15–22 manually around the failed workflow gate and do not weaken the assertion.


## 2026-11-30 — exact-head Worker validation PASS; migration-ledger correction verified

This entry supersedes the preceding Gate 5 failure status for commit `4bce6a83bd558a65c6cb8e7eb54aa11ea2428c43`. The prior failure remains historical evidence; the corrective test was verified without weakening the migration assertion.

### Exact source and workflow evidence

- Repository: `clickerrish-art/nature-frontiers`.
- Branch: `codex/nf-durable-publisher-api`.
- Exact tested source SHA: `a22c146641b73a1d5cf98e9f1f4067d625c20223`.
- Commit: `test: verify applied D1 migrations from local ledger`.
- Worker validation run `46316839275`, job `worker-and-platform-safety`, job ID `141515551729`: **SUCCESS**. The job log confirms checkout of the exact SHA above. Steps 1–22 all completed successfully; no downstream step was skipped.
- Companion PR-triggered Worker validation run `46316842813` was also associated with this commit and progressed through the same test sequence; the designated run `46316839275` is the recorded acceptance run for this cycle.

### Exact step results

| Step | Status | Evidence |
|---|---|---|
| 1–11 | PASS | Setup, catalogue, migration/D1 contracts, syntax, mocked durable adapters, Phase 1 recovery tests and zero-cost FFmpeg installation. |
| 12 — exact-source durable lifecycle against disposable local D1 | PASS | 19-migration local lifecycle; migration hashes, failure atomicity/replay, health, authenticated access, exact-hash approval, scheduling planner, owner-scoped listing, persistent idempotency, concurrent claim (one winner/one conflict), batch rollback, owner-only release, lease reaping, ambiguous recovery, append-only audit sequence, expiry/supersession boundaries and restart persistence. |
| 13 — publisher migration schema and failed-upgrade rollback | PASS | Migration order, legacy-row preservation, exact-hash upgrade boundary, tables, columns, indexes, foreign keys, CHECK constraints and atomic rollback. |
| 14 — publisher API against disposable Wrangler local D1 | PASS | Seven expected migrations discovered before apply; applied `d1_migrations` ledger queried directly and verified; Worker health and required schema passed; invalid bearer failed closed. |
| 15 — health, media and signed Meta webhook routes | PASS | Health/media routes and webhook challenge, HMAC, schema, bounded body, idempotent D1 persistence and fail-closed acknowledgement tests. |
| 16 — SQLite-backed content, rights, approvals and durable reservation API | PASS | Authenticated content, rights, exact-hash approval, fail-closed reservation, target identity, idempotency, ambiguous reconciliation and audit persistence. |
| 17 — Meta webhook verifier | PASS | 7/7 tests. |
| 18 — Instagram API and campaign gates | PASS | Instagram API 11/11; campaign/safety 42/42. All provider calls mocked; no Instagram request sent. |
| 19 — Instagram media and read-only readiness contracts | PASS | Media preflight 5/5; read-only readiness 5/5. Meta calls mocked; no publish endpoint called. |
| 20 — cross-platform prepublish gate | PASS | 12/12 tests. |
| 21 — fail-closed publishing controls | PASS | Emergency-stop, feature-branch, Facebook opt-in, approval and offline-only safety assertions passed. |
| 22 — credential exposure guard | PASS | Confirmed no publisher or Meta credentials exposed to this CI job. |

### Step 12 and Step 14 log details

- Step 12 used Wrangler local D1 only. The integration reported 19 migration hashes, migration failure atomicity and replay, scheduler planning, idempotency, concurrent claims, owner release, lease recovery, ambiguous reconciliation, append-only history, expiry boundaries and restart persistence.
- FFmpeg fully decoded PNG, JPEG and H.264 MP4 fixtures. Facebook feed/Reel and Instagram feed/Reel media preparation each returned HTTP 200 with exact SHA-256. Corrupt media was rejected; missing private media returned 404; mismatched media hashes returned 409. All cases reported `providerMutation=false`; the dispatch route returned 404.
- Step 14 log summary: `migrationSet=7`, `migrationLedger=PASS`, `workerHealth=PASS`, `requiredSchema=PASS`, `publishingEnabled=false`, `dryRun=true`, `emergencyStop=true`, `unauthenticatedApi=FAIL_CLOSED`, `remoteD1=false`, `remoteR2=false`, `metaCredentials=false`, `providerMutation=false`.
- The corrective migration check now distinguishes Wrangler's pending-file list from the applied D1 ledger. The previous assertion against the post-apply pending list was the test defect; the corrected assertion checks the actual `d1_migrations` rows. This exact-head result proves the correction.

### Companion workflow evidence

- Offline media handoff run `46316842743`: PASS.
- Meta OAuth scope-isolation run `46316842774`: PASS.
- Gated publishing run `46316842834`: safety job PASS; offline Facebook and Instagram contract jobs PASS. Live Facebook Page adapter, live Instagram publisher and Unified Login SUAT were SKIPPED, not PASS.
- No deployment, remote D1/R2 access or mutation, Cron activation, Meta provider request or publication occurred.

### Gate status and next pointer

- CI steps 1–22 on source SHA `a22c146641b73a1d5cf98e9f1f4067d625c20223`: **PASS**.
- Publisher Worker Wrangler local-D1 bootstrap, seven-migration ledger, health and API authentication: **PASS — isolated local D1**.
- Durable lifecycle, schema/rollback, webhook, content/rights/approval/reservation and offline platform contracts: **PASS for the tests executed**. This does not establish live Meta provider behavior or production operation.
- External platform verification: **BLOCKED / NOT TESTED LIVE**. Live Page/Instagram identity, actual provider permissions, upload/publish and SUAT remain unverified or skipped.
- Cloudflare deployment/remote migration provenance: **BLOCKED**; deployment and remote D1/R2 operations remain prohibited.
- Dashboard browser E2E, disposable backup/restore and operational monitoring/runbooks: **NOT TESTED**.
- Campaign-specific owner-approved media, rights and exact approvals: **BLOCKED** until supplied and reviewed.
- PR #30 remains required to stay OPEN, DRAFT and UNMERGED; `main` remains untouched.

**Single next-gate pointer — Gate 2: integrated publisher state audit.** Inspect all active Facebook and Instagram call paths and their D1 adapter call sites; verify rights revocation/expiry, review and approval invalidation, exact target/content/hash binding, idempotency, concurrent reservations, D1 write failures, ambiguous outcomes, audit completeness and restart behavior. Confirm no active GitHub-JSON fallback can authorize or resume a publication when D1 is unavailable. Add only missing regression coverage and the smallest required implementation change. Do not repeat completed CI steps 1–22 unless a relevant source change invalidates their evidence.


## 2026-11-30 — exact-head baseline refresh and Gate 2 audit start

### Repository and PR verification

- Repository: `clickerrish-art/nature-frontiers`.
- Branch: `codex/nf-durable-publisher-api`.
- Exact PR head: `81941d556566d619dda51cd1d3e39fab8c241a6c`.
- PR #30: OPEN, DRAFT, UNMERGED; base remains `codex/instagram-unified-login-setup`.
- No changes to `main`, no merge, rebase, reset, force-push, deployment, remote D1/R2 mutation, Cron activation or live Meta publishing.

### Exact-head workflow evidence

The following runs are associated with the supplied exact head and completed successfully:

| Workflow | Run ID | Job ID | Conclusion | Step evidence |
|---|---:|---:|---|---|
| Nature Frontiers durable publisher Worker validation | 46318019514 | 141519360245 | PASS | Steps 1–22 all completed SUCCESS; no skipped steps in this required sequence. |
| Nature Frontiers durable publisher Worker validation | 46318024389 | 141519375426 | PASS | Steps 1–22 all completed SUCCESS; no skipped steps in this required sequence. |
| Durable publisher media handoff tests | 46318024384 | 141519375381 | PASS | Test step 4 completed SUCCESS. |
| Nature Frontiers staging Meta OAuth validation | 46318024482 | 141519375562 | PASS | Syntax step 4 and Facebook OAuth scope-isolation step 5 completed SUCCESS. |
| Nature Frontiers publishing (gated) | 46318024370 | 141519375279 | PASS | Safety steps 4–18 completed SUCCESS. |

The gated publishing workflow also contains intentional external/live verification skips; these are not promoted to PASS:
- Instagram preflight job 141519435708: offline contracts step 4 PASS; Unified Login SUAT step 5 SKIPPED.
- Facebook publisher job 141519435838: offline durable publisher contract step 4 PASS; live Facebook Page adapter step 5 SKIPPED.
- Instagram publisher job 141519484669: offline durable publisher contract step 4 PASS; live Instagram publisher step 5 SKIPPED.

The Worker validation steps include catalogue validation, migration/D1 contracts, syntax, mocked FB/IG adapter contracts, disposable local D1 lifecycle, publisher schema/rollback, Wrangler local D1 API, health/media/webhook routes, content/rights/approval/reservation API, Meta webhook verifier, Instagram API/campaign/media/readiness contracts, cross-platform prepublish gate, fail-closed controls and CI credential isolation. Mocked contracts remain MOCKED; no live provider behavior is inferred.

### Gate 2 — integrated durable publisher state audit

Status: INCOMPLETE; source inspection underway. No Gate 2 completion claim is made by the baseline CI alone.

Files inspected at this head:
- `scripts/publish-facebook.mjs`
- `scripts/facebook-durable-publisher.mjs`
- `scripts/publish-instagram.mjs`
- `scripts/instagram-durable-publisher.mjs`
- `scripts/instagram-state-store.mjs`
- `scripts/durable-publisher-api.mjs`

Initial source observations requiring full route/adapter/test tracing:
- Facebook entry point calls the shared durable publisher API and the Facebook durable executor. The executor binds approved content, caption hash, media hash, target Page ID and idempotency key to a D1 reservation; it audits before dispatch and holds transport/uncertain outcomes for owner reconciliation. The inspected executor currently dispatches a Page `/feed` message request; media upload/preparation is not evidenced by this call path and must be reconciled against the platform capability scope rather than assumed.
- Instagram entry point calls the shared durable API, and its active campaign state store is `createDurableInstagramStateStore`, which advances container creation, persisted container ID and publish phases through the D1 progress API. The legacy GitHub JSON store remains defined in `scripts/instagram-state-store.mjs`; its active use or reachability must be searched across all runtime entry points and tests before classifying JSON state as non-authoritative.
- Instagram script also reads a local JSON circuit-breaker file as an additional stop condition. The durable executor independently reads the shared API circuit breaker; determine whether the JSON read is merely conservative configuration or can affect recovery/authorization.
- Exact rights revocation/expiry, approval invalidation, reservation expiry, D1 write-failure and all transition/audit failure windows remain to be verified at the Worker route and SQL transaction level.

### Next exact action

Continue Gate 2 without editing: inspect the Worker API routes and D1 SQL for reservation creation, approval/rights revalidation, provider progress, reconciliation, owner recovery/release and append-only audit; search all active runtime imports/call sites for GitHub JSON state stores and circuit-breaker JSON. Map each required guarantee to an existing exact-head test or a concrete missing regression. Only then make the smallest proven correction.


## 2026-11-30 — exact-head expired-rights checkpoint regression verified

### Repository, PR and source identity
- Repository: `clickerrish-art/nature-frontiers`.
- Branch: `codex/nf-durable-publisher-api`.
- Source commit SHA: `45859229cfc14a8c3fda7eb609b48e5b7bbac54f`.
- Workflow run: [46319599728](https://github.com/clickerrish-art/nature-frontiers/actions/runs/46319599728).
- Job: `worker-and-platform-safety`, job ID `141524388094`.
- Checkout SHA: `d83d6e9c9c6e72024ce72d1251ea7f90715dc469`, the PR merge checkout combining source SHA `45859229cfc14a8c3fda7eb609b48e5b7bbac54f` with base SHA `dec6a1075c01b5b20a87f47cfec130c4a972123e`.
- PR #30 rechecked: OPEN, DRAFT, UNMERGED; head remains `45859229cfc14a8c3fda7eb609b48e5b7bbac54f`. No main-branch change or merge.

### Workflow result
- Job conclusion: SUCCESS.
- Required steps 1–22: all completed successfully; no skipped steps in this sequence.
- Step 16 — SQLite-backed content, rights, approvals and durable reservation API: SUCCESS.
- The exact checked-out test source `workers/nature-frontiers-publisher/worker-api.test.mjs` contains the regression at lines 412–421:
  - It first persists the Instagram provider checkpoint `container_created` with the container ID.
  - It then expires the rights record and replays the same reservation.
  - Assertion: replay response status is HTTP 409.
  - Assertion: the persisted `provider_phase` remains `container_created`; the blocked resume does not advance or erase the durable checkpoint.
- Step 16 completed successfully in this job. The job log's emitted suite summary is `PASS: authenticated D1 content, rights, exact-hash approval, fail-closed reservation, target identity, idempotency, ambiguous reconciliation and audit persistence`. The test source confirms both exact assertions above; the suite did not emit their individual assertion lines.
- Test execution is isolated SQLite/local test infrastructure. This is not live Meta or remote D1 evidence.

### Gate result and safety
- Expired-rights-after-container-checkpoint regression: PASS on source SHA `45859229cfc14a8c3fda7eb609b48e5b7bbac54f`, exercised by successful step 16 on checkout `d83d6e9c9c6e72024ce72d1251ea7f90715dc469`.
- Rights are revalidated before an idempotent resume; expired rights return 409 while preserving the durable provider checkpoint.
- No live Meta request, publishing, deployment, remote D1/R2 access or mutation occurred.
- Existing safe defaults remain required: `publishingEnabled=false`, `dryRun=true`, `FACEBOOK_PUBLISH_ENABLED=NO`, `emergencyStop=true`, `campaignId=null`, `commercial=false`, `disclosureRequired=false`.

### Gate 2 — next work remains INCOMPLETE
Continue the integrated publisher state audit from the first unverified item. Trace the active Facebook and Instagram executors through shared D1 reservation/progress/reconciliation routes and SQL. Confirm runtime imports/call sites, legacy GitHub JSON state reachability, rights/approval revalidation, exact target/content/hash binding, audit failure behavior, D1 outage behavior, ambiguous provider outcomes and restart recovery. Add only missing regression coverage and the smallest proven safe correction. Do not repeat already-passing workflow steps unless a relevant change invalidates this evidence.



## 2026-11-30 — Gate 2 integrated publisher state audit PASS; transition to Facebook media dispatch

This entry supersedes the preceding Gate 2 "INCOMPLETE; source inspection underway" pointer. Historical entries are retained.

### Gate identity and status

- Gate ID: **2 — integrated durable publisher state audit**.
- Requirement: prove the active Facebook and Instagram publishing call paths use the shared D1 reservation/progress/reconciliation API; verify rights/approval/hash/target binding, idempotency, provider phase checkpoints, audit failure handling, D1 failure behavior, circuit-breaker fail-closed behavior and owner-only ambiguous recovery.
- Status: **PASS — offline implementation and exact-head CI evidence**.
- Repository: `clickerrish-art/nature-frontiers`.
- Branch: `codex/nf-durable-publisher-api`.
- Exact source commit SHA: `22105e708326956ed8b25c76460c6c9c9b3a534b`.
- PR #30: OPEN, DRAFT, UNMERGED; base `codex/instagram-unified-login-setup`.
- PR merge checkout SHA: `3e8c5b752fe8d8adafe1c68a0a2ec2f4e6c5194b`, merging source `22105e708326956ed8b25c76460c6c9c9b3a534b` into base `dec6a1075c01b5b20a87f47cfec130c4a972123e`.
- No main-branch change, merge, rebase, reset, force-push, deployment, remote D1/R2 mutation, Cron activation or live Meta publishing.

### Root causes and corrective commits

1. **Final Instagram publish transition lacked fresh authorization checks.**
   - Root cause: the Worker accepted `container_created → publishing` after checking the expected phase and container lock, but did not revalidate current rights, media provenance, review evidence, exact approval/content hashes, configured account identity or circuit-breaker state immediately before the provider publish call.
   - Correction: commit `46d1759fc5ccefe37fc156daea4fcc1087b94b03` revalidates these records and adds conditional D1 predicates for exact content/approval/evidence/target binding, unexpired rights and closed circuit state. A denied transition returns 409/423 and preserves the existing provider checkpoint.
   - Regression coverage: `worker-api.test.mjs` asserts expired rights return HTTP 409 and preserve `provider_phase=container_created`; open circuit returns HTTP 423 and preserves the checkpoint. `scripts/test-instagram-campaign.mjs` asserts a denied final durable checkpoint prevents the Meta publish method from being called and leaves local state at `container_created`.

2. **A repeated publishing-phase progress request returned idempotent success.**
   - Root cause: a replay for an already-persisted `publishing` phase could receive HTTP 200 even though the prior provider outcome may be uncertain.
   - Correction: commit `29a118f2899de1da8ce674586e2aa1ec16adb9a5` returns HTTP 409 `owner_reconciliation_required` for an already-persisted publishing phase. It does not authorize automatic replay or erase the persisted phase.
   - Regression coverage: `worker-api.test.mjs` asserts the repeated publishing-phase request returns 409, the error is `owner_reconciliation_required`, and the checkpoint remains `publishing`.

3. **A missing D1 circuit-breaker row was treated as closed.**
   - Root cause: nullable lookup logic interpreted a missing `publisher_circuit_breaker` row as `open=false`, allowing reservations to proceed without explicit safety state.
   - Correction: commit `22105e708326956ed8b25c76460c6c9c9b3a534b` adds migration `0008_seed_meta_circuit_breaker_fail_closed.sql`, which inserts an open row only when state is missing and preserves an existing owner-reviewed row. The status endpoint reports missing state as open; reservation and final-publish checks reject missing or open state; the final D1 update requires an explicitly closed row.
   - Regression coverage: `migration-schema.test.mjs` and `worker-api.test.mjs` assert the default seeded state is open; missing state blocks reservation and final publish; open state blocks final publish; publisher open plus owner-confirmed reset restores the offline test fixture; blocked transitions preserve the provider checkpoint. `local-d1.integration.mjs` now validates migration set 8.

### Active adapter and recovery audit

- Facebook's active entry point uses `executeFacebookPublication` and the shared D1 durable publisher API. Its executor blocks idempotent reservation replays, binds exact content/caption/media hashes and Page target, records provider audit events and sends uncertain outcomes to reconciliation. No active GitHub-JSON reservation/attempt fallback was found in the inspected Facebook entry point.
- Instagram's active entry point uses `createDurableInstagramStateStore` and the shared D1 API. The legacy GitHub JSON state-store function remains defined for compatibility/tests but is not imported by the inspected active publishing entry point. The local JSON circuit-breaker file is an additional conservative stop, not a D1 fallback.
- Instagram recovery phase ordering was checked against `instagram-publisher.mjs`: `container_creating` is persisted before the remote container-create mutation; an interrupted `container_creating` attempt is not automatically retried; only a confirmed `container_created` checkpoint resumes by reusing the stored container ID; `publishing` is not automatically replayed and requires owner reconciliation.
- Facebook and Instagram D1 reservation/reconciliation paths fail closed on audit or persistence errors; no GitHub JSON state fallback is used to authorize publication when D1 is unavailable.
- The expired-rights checkpoint replay regression from run `46319599728` remains historical evidence on source `45859229cfc14a8c3fda7eb609b48e5b7bbac54f`; the new final-transition, publishing-replay and circuit-breaker regressions are independently covered on the exact source SHA above.

### Exact-head workflow evidence

All four workflows below are associated with exact source SHA `22105e708326956ed8b25c76460c6c9c9b3a534b`. All PR jobs checked out merge SHA `3e8c5b752fe8d8adafe1c68a0a2ec2f4e6c5194b`.

| Workflow / run | Job | Status | Executed evidence |
|---|---:|---|---|
| Worker validation — run `46409410261` | `worker-and-platform-safety`, job `141816079797` | PASS | Steps 1–22 all SUCCESS; no skipped steps in the required Worker sequence. |
| Meta OAuth scope-isolation — run `46409410656` | `meta-oauth`, job `141816079783` | PASS | Syntax and mocked OAuth/read-only Graph GET scope-isolation tests passed; no live publish request. |
| Offline media handoff — run `46409410382` | `Exact-hash media handoff (offline)`, job `141816078769` | PASS | Step 4 PASS; all four Facebook/Instagram feed/Reel preparation combinations passed with `providerMutation=false`; dispatch route remains 404. |
| Gated publishing — run `46409410649` | `safety-tests`, job `141816080205` | PASS | Steps 1–18 SUCCESS, including mocked platform API, campaign, circuit-breaker, webhook, rights and fail-closed controls. |

Worker job evidence:
- Step 12 — exact-source durable lifecycle against disposable local D1: PASS. The log reports 19 migration hashes, migration failure atomicity/replay, health, concurrency, rollback/recovery, expiry boundaries, restart persistence, full PNG/JPEG/H.264 MP4 decode and four-format adapter preparation. All media cases reported `providerMutation=false`; corrupt media was rejected; missing private media returned 404; mismatched hash returned 409.
- Step 13 — publisher API migration schema and failed-upgrade rollback: PASS, including migration order and atomic rollback.
- Step 14 — publisher API against disposable Wrangler local D1: PASS; migration set 8, local migration ledger, health and required schema verified.
- Step 15 — health, media and signed Meta webhook routes: PASS.
- Step 16 — SQLite-backed content, rights, approvals and durable reservation API: PASS; this includes the new expired-rights, publishing replay, missing/open circuit and owner-reset assertions.
- Step 17 — Meta webhook verifier: PASS.
- Step 18 — Instagram API/campaign gates: PASS; API client 11/11 and campaign/safety 43/43. The new denied-final-checkpoint test confirms no Meta publish call after a rejected D1 checkpoint.
- Step 19 — Instagram media/readiness: PASS; media preflight 5/5 and read-only readiness 5/5. Meta calls were mocked; no publish endpoint called.
- Step 20 — cross-platform prepublish gate: PASS, 12/12.
- Step 21 — fail-closed publishing controls: PASS; emergency stop, feature-branch, account and safety assertions passed.
- Step 22 — credential exposure guard: PASS; log confirms no publisher or Meta credentials exposed to the Worker CI job.
- Failed steps: none in the required Worker sequence.
- Skipped steps: none in the required Worker sequence.

Gated workflow distinctions:
- Facebook offline durable publisher contract: PASS, job `141816231186`, step 4.
- Live Facebook Page adapter: SKIPPED, job `141816231186`, step 5.
- Instagram offline durable publisher contract: PASS, job `141816304697`, step 4.
- Live Instagram publisher: SKIPPED, job `141816304697`, step 5.
- Unified Login SUAT: SKIPPED, job `141816231012`, step 5.
- These live/SUAT skips are not converted to PASS.

### Safety impact and remaining work

- Publishing remains disabled, dry-run remains enabled and emergency stop remains active. The D1 circuit breaker now also starts open when missing and requires an owner-confirmed reset.
- No live Facebook/Instagram publishing request, deployment, remote D1/R2 access or mutation occurred. Provider API tests were mocked; media handoff used disposable local D1 and reported no provider mutation.
- **Gate 2 status: PASS — offline source and exact-head verification only.** This does not establish live Meta behavior or production readiness.
- **Next Gate 3 / Facebook media dispatch: INCOMPLETE.** The active Facebook durable executor currently submits a caption to Page `/feed`; it does not attach the verified image/video. The separate private-R2 media handoff prepares Facebook feed images and Reels but intentionally returns `PREPARED_NOT_DISPATCHED` and its dispatch route returns 404. Implement and test the Facebook media dispatch/read-back/recovery path offline with mocked provider transport; do not send a live Graph API publish request.
- Instagram live container creation/publish/read-back remains NOT TESTED live; offline client/provider contracts are MOCKED.
- Scheduling/orchestration, dashboard/browser end-to-end acceptance, backup/restore and full operational alerting/runbooks remain NOT TESTED or INCOMPLETE.
- Cloudflare staging/production deployment and remote migration application remain BLOCKED by the current no-remote-mutation rule.
- Live Meta Page/Instagram identity, permissions, token health and provider publishing remain NOT TESTED or BLOCKED pending separate owner authorization.
- PR #30 must remain OPEN, DRAFT and UNMERGED. Never modify `main`, rewrite history, deploy or use paid services.

### Next exact action

Proceed to Facebook media preparation and dispatch integration. Trace the existing private-R2 prepared-media contract, exact-hash/rights receipt, Facebook Page image/video/Reel endpoint requirements and the durable publisher audit/reconciliation contract. Implement the smallest offline-only dispatch adapter with an injected/mock provider transport, read-back confirmation, duplicate suppression and ambiguous-outcome owner recovery. Keep every live Facebook API request disabled and skipped. Do not repeat the completed Gate 2 audit or its passing tests unless a relevant source change invalidates their evidence.

