# Isolated Phase 1 media recovery runner

This directory is the source-controlled module bundle for the isolated publisher test Worker
`nf-pr15-phase1-publisher-test-20261129`. It is intentionally separate from the Nature Frontiers
staging Worker, production resources, and Meta provider mutation paths.

## Runner changes

- Owner authentication is sent only in the `Authorization: Bearer` header. Query-string credentials are rejected.
- The internal recovery route accepts `POST` only and receives its first explicit 32-hex nonce in `X-NF-Run-Nonce`.
- The runner performs read-only preflight checks for the isolated R2 fixture, media service binding, stream HMAC secret, and owner secret before generating a nonce.
- Media requests use the existing `MEDIA_WORKER` service binding. No public cross-Worker fetch is required.
- Every relevant media Worker response records status, status text, allowlisted response headers, body length, SHA-256, and base64 body bytes. The interrupted response records its status/headers and cancellation outcome.
- The outer recovery response is captured with its HTTP status, headers, and exact body bytes, written under a unique append-only R2 run key, then read back and SHA-256 verified.
- Structured `console.log` / `console.error` events contain run IDs and hashes, never bearer tokens or HMAC signatures.
- The existing owner-only `NF_PUBLISHER_REHEARSAL_OWNER_TOKEN` secret is deliberately reused for this isolated Worker route; no new secret value is committed or exposed.
- The source-controlled publisher entrypoint exports `fetch` only and has no `scheduled()` handler; the media Worker entrypoint likewise exports `fetch` only. Regression tests assert both runtime exports have no `scheduled` property. Recovery can run only through the owner-authenticated `POST /__phase1-test/run` route; the request requires the bearer token in the Authorization header and rejects query parameters.

## Five acceptance assertions

1. Corrupted object is rejected with HTTP 422.
2. Original 24 bytes are restored and match the pinned SHA-256.
3. A fresh signed retrieval returns the exact 24 bytes and expected SHA-256.
4. An interrupted response can be recovered using a fresh nonce.
5. Replaying the interrupted request nonce is rejected with HTTP 409.

The test suite uses an in-memory R2/service-binding simulator and makes no Cloudflare, D1, R2, or Meta API calls. Passing it is source-level evidence only; it does not substitute for a live Worker invocation or live R2 readback.

## Deployment boundary

The isolated Worker must retain its existing R2, service, D1, Media, and secret bindings. Enable Cloudflare Worker Observability logs for the isolated test Worker when uploading the reviewed source bundle. Do not attach a Cron schedule, modify staging/production resources, or enable provider publishing as part of this work.


## Publisher lifecycle integration boundary

The durable publisher lifecycle in `durable-publisher-lifecycle.js` is currently reachable only through the separate `publisher-lifecycle-rehearsal-entry.js` fetch entrypoint. The recovered deployed staging Worker entrypoint at `workers/nature-frontiers-staging-recovered/index.js` does not import this rehearsal entrypoint or the durable lifecycle module. Its `scheduling.js` API creates held slots and offers a dispatch preview; it does not implement a scheduled event handler or dispatch worker.

Do not wire the rehearsal lifecycle into the recovered staging entrypoint as a shortcut. The lifecycle requires migrations 0016–0019, the pinned plan-only rehearsal target, and the newer approval, rights-evidence, job, lease, worker-run and event-history schema. The recovered staging schema snapshot and migration lineage are different and incomplete. Integration remains blocked until a separately reviewed schema/interface reconciliation and zero-cost deployment path exist.

The isolated lifecycle entrypoint has a dedicated offline regression suite covering fetch-only exports, fail-closed health, missing/incorrect owner credentials, rejection of query-string credentials, and disabled planner/maintenance behavior without the exact plan-only gate. These tests do not call Cloudflare, D1, R2 or Meta.

### Durable lifecycle state/schema reconciliation — offline findings

The current lifecycle implementation defines these transitions:

- `planned -> approved` (owner approval, exact payload hash).
- `approved|retry_wait -> leased` (owner-bound lease, incremented lease generation, paired worker-run creation).
- `leased -> approved` (owner-only release, only before an attempt is active).
- `leased -> attempt_reserved` (attempt row plus worker-run and lease binding; provider mutation flag remains zero).
- `attempt_reserved -> reconciliation_required` (interruption marks the attempt ambiguous and closes the worker run).
- Expired `leased -> approved` (only before an attempt exists).
- Owner-confirmed no-dispatch reconciliation moves an ambiguous/reserved attempt to failed and the job to `retry_wait` or `dead_letter`.
- `planned|approved|retry_wait -> cancelled` (only without an active attempt).

Every state-changing operation uses conditional updates and checks returned-row counts. The event-history endpoint reads `publisher_job_events`; the lifecycle's update helper relies on the database schema's transition-event mechanism to persist sequence, actor, hash and state history.

**Historical note — superseded by the source-recovery work below.** The earlier review correctly identified that the lifecycle DDL and migration sources were missing from the PR inventory at that time. The complete 0001–0019 clean-bootstrap source set has since been recovered byte-for-byte from the separately identified private-repository branch and checked into the isolated test-fixture directory. The four lifecycle migrations 0016–0019 are now included in the disposable local D1 integration harness; their checksums are verified before apply, and the lifecycle is exercised against a fresh local SQLite/D1 emulator.

The recovered migration set is authoritative for that clean-bootstrap source lineage only. It does not establish that staging or production applied those migrations, nor does it establish the exact historical schema of the separately named Job4C rehearsal target. The historical Job4C rehearsal schema/provenance and the deployed publisher v21 source fingerprint remain unresolved. The staging snapshot must not be substituted for either.

Current evidence: local D1 lifecycle and migration tests PASS in workflow [46288354513](https://github.com/clickerrish-art/nature-frontiers/actions/runs/46288354513). No remote D1 query or mutation, deployment, or provider request was performed. Keep historical staging/production migration history and Job4C rehearsal schema parity BLOCKED / NOT_TESTED until their exact authoritative records are recovered.

### Exact-head CI evidence (2026-11-29)

Commit `e2c5913d7c98615fb5cedcabd497d432d6623d9c` was the exact PR head when these checks completed:

- Durable publisher Worker validation: run `46279140861`, conclusion `success`; its isolated recovery test step reported 24 tests, 24 passed, 0 failed, including the new lifecycle-entrypoint and fetch-only assertions.
- Migration planner and D1 adapter contracts: 70 tests, 70 passed, 0 failed.
- Publishing safety workflow: run `46279140824`, conclusion `success`.
- Staging Meta OAuth validation: run `46279140832`, conclusion `success`.

These are GitHub Actions results for that exact source commit. They establish offline CI only; they do not establish deployed v21 equivalence, live D1 schema parity, Cloudflare runtime behavior, or deployment readiness. The CI results above apply only to `e2c5913d7c98615fb5cedcabd497d432d6623d9c`. The follow-up documentation commit `e2f3396d47cae9cccf68fefe3c911bf9242f2b32` is the current PR head and has its own GitHub Actions runs in progress; do not attribute the earlier passing results to that newer commit.

### Recovery-source search result and rehearsal schema evidence — 2026-11-29

**Actual isolated publisher v21 source: NOT RECOVERED.** The recorded deployed bundle SHA-256 remains `4c305337c6c4982fd6269df33dde56738a440bbc325325fe5258ba6e0873f1ee`. A recursive tree inspection of this branch (160 entries) found no v21 source archive, bundle, or matching module source. Searches of the repository's indexed code for the exact SHA, v21 publisher source, and source-bundle terms returned no result. The checked workflow runs inspected for this PR are validation runs; the latest validation run has no artifacts. The recovered staging v25 source and the source-controlled Phase 1 entrypoints are not substitutes for the v21 bundle. The available repository evidence does not expose the historical deployed module bytes, so the v21 module-by-module comparison cannot be completed from the connected GitHub source currently available.

**Rehearsal schema: NOT RECOVERED; staging snapshot is explicitly not the rehearsal schema.** The only checked-in full schema snapshot reviewed is `workers/nature-frontiers-staging-recovered/schema.snapshot.sql`, a read-only snapshot of the separate staging generation. Its `worker_runs` table is keyed to `schedule_slot_id` and contains `worker_id`, `state`, `started_at`, `heartbeat_at`, `finished_at` and `error_code`; it has no `publisher_job_id`, `lease_owner` or `lease_generation`. Its `publication_attempts` table has no lifecycle job/attempt/hash/lease/worker-run extension columns. The snapshot contains neither `publisher_jobs` nor `publisher_job_events`. The staging `schedule_slots` model is not a substitute for the lifecycle rehearsal's publisher-job model.

The staging migration reconciliation report documents the separate 25-table / 19-index / 31-trigger staging schema and incomplete historical migration lineage. It explicitly warns that the snapshot is not an executable migration. Do not point the lifecycle rehearsal at staging, infer missing rehearsal DDL from the staging snapshot, or apply staging DDL as a rehearsal shortcut.

Recovery inputs required to close these two gaps are:
1. An authorized export of the exact isolated publisher v21 deployed bundle/module source, including module names and dependency graph, with its SHA-256 verified against the recorded bundle fingerprint.
2. The exact disposable lifecycle rehearsal D1 schema and migration files/ledger, including trigger/index/foreign-key definitions and the exact migration checksums used by the rehearsal target.

Until those artifacts are obtained, keep both items BLOCKED / NOT_TESTED. No Cloudflare historical-version source retrieval, deployment, live Worker invocation, D1 query, or D1/R2 mutation was performed in this pass.

### Latest exact-head CI — 2026-11-29

Current PR head at verification: `e77162612088435ae628390034fad9f7ab753e1f`.

- Durable publisher Worker validation: run `46279405450`, `success`.
- Publishing safety: run `46279405456`, `success`; Instagram preflight and both publisher jobs were skipped by the safety gates.
- Staging Meta OAuth validation: run `46279405478`, `success`.

The durable publisher validation job completed successfully, including the expanded Phase 1 recovery tests. These are offline CI results only; they do not recover v21 source or establish rehearsal schema parity.

### Distinct deployed Worker identities

Do not conflate the isolated publisher test Worker with the recovered Nature Frontiers staging Worker. The isolated test deployment was reported as version 21 and its bundle was previously observed to contain a `scheduled()` handler. The separate `nature-frontiers-staging` deployment was recovered as version 25; its captured resource metadata lists only the `fetch` event handler, and its source snapshot has a different seven-module entrypoint bundle. The version-25 finding does not clear the version-21 mismatch.

The proposed isolated source entrypoints reviewed here are `publisher-media-rehearsal-entry.js` and `phase1-media-worker/worker.js`; both expose fetch-only handlers. Regression coverage now asserts the absence of both `scheduled` and `queue` handlers on these entrypoints, as well as on the separate durable lifecycle rehearsal entrypoint. This is source-level evidence only and is not a byte-for-byte deployed v21 comparison.

## Deployed-version reconciliation status

A previous read-only inspection of the isolated publisher deployment (version 21) found that its deployed bundle still contained a `scheduled()` handler, even though no Cron trigger was attached at that time. The source-controlled entrypoint in this directory does not contain that handler. **This source/deployment mismatch is not resolved in the live Worker**: no deployment or live invocation was performed because the zero-cost impact of Cloudflare operations has not been established. Treat the deployed version as NOT_RECONCILED until a separately authorized, cost-verified deployment can replace it. Do not attach a Cron trigger. The source-level regression test prevents the unsafe handler from being reintroduced into this branch.


## Plan-only scheduled orchestration harness

The separate source module publisher-scheduler-plan-only.mjs provides a Cloudflare scheduled-event wrapper for the existing D1 planner and lease-maintenance functions. It is deliberately not wired into the publisher fetch entrypoint, no Cron trigger is configured, and no Worker deployment is performed. It requires NF_DURABLE_PUBLISHER_PLAN_ONLY=true, the exact nf-phase2-publisher-lifecycle-20261129 rehearsal target and the disposable D1 binding. Each cycle runs planner then lease maintenance, returns dispatchEnabled=false and providerMutation=false, and never claims or dispatches a provider job. The local-D1-only /__local_test/scheduler-cycle route invokes this scheduled handler in the ephemeral integration harness; it is absent from the rehearsal and production entrypoints. CI verifies missing flags, invalid timestamps and non-rehearsal targets fail closed.
