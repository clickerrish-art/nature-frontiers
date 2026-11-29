# Durable publisher lifecycle — schema reconciliation and D1 test gate

**Status: BLOCKED — authoritative lifecycle DDL is not present in the reviewed PR source.**  
**Scope:** offline source reconciliation and a proposed disposable-local-D1 test design only. This document supplies no executable migration SQL and authorizes no Cloudflare account, staging, production, D1, R2, Worker, or Meta operation.

## 1. Immutable source reviewed

Repository: `clickerrish-art/nature-frontiers`  
Branch: `codex/nf-durable-publisher-api`  
PR: [#30](https://github.com/clickerrish-art/nature-frontiers/pull/30) — keep open, draft, and unmerged.  
Reviewed head: `8d1af19ae4e5b6aafa100894833e0621c00c2128`.

Primary lifecycle implementation:
- `workers/phase1-media-recovery/durable-publisher-lifecycle.js`
- Git blob: `a6b9461a5a551aed3fa8dc756b131a50c9d9b632`

Lifecycle route tests:
- `workers/phase1-media-recovery/durable-publisher-lifecycle.test.mjs`
- Git blob: `5bb81ca344208394c74256fba52f294e59e39319`

Rehearsal Worker entrypoint:
- `workers/phase1-media-recovery/publisher-lifecycle-rehearsal-entry.js`
- Its health route additionally expects 19 migration-ledger rows and zero foreign-key violations.

The current PR's publisher migration directory contains:
- `0001_initial_schema.sql` (blob `04ce4ae1e906dca50d797f5802b7917218a39d51`)
- `0003_media_evidence.sql` (blob `3b80b233eab16311933fa773c2cbc6170f654b57`)
- `0004_review_evidence.sql` (blob `5393b44273a582d2f670d64e142e7b937a419c0d`)

Those files do **not** define the durable lifecycle schema. In particular, 0001 creates only the original, short-form `publication_attempts` table; 0003/0004 belong to the media/review-evidence schema generation. They are not evidence for the lifecycle's newer approval-receipt, rights-evidence, job, event, lease, and worker-run model.

## 2. Required objects inferred from actual SQL call sites

The following is a **source-derived dependency inventory**, not a proposed DDL. Every name below is used by the lifecycle implementation or its rehearsal health check. Exact types, defaults, checks, foreign keys, indexes, uniqueness, triggers, and migration ownership remain UNKNOWN until the authoritative migration sources are recovered.

| Object | Source-required fields / use |
|---|---|
| `d1_migrations` | `name`; lifecycle safety gate requires all four exact names `0016_durable_publisher_lifecycle.sql`, `0017_publisher_event_sequence_fix.sql`, `0018_publisher_worker_run_integrity.sql`, `0019_publisher_system_actor_audit.sql`. Rehearsal health separately requires 19 total ledger rows. |
| `system_controls` | `key`, `enabled`; keys `publishing_enabled`, `dry_run`, `emergency_stop`; required values 0, 1, 1 respectively. |
| `schedule_slots` | `id`, `content_id`, `platform`, `scheduled_at`, `timezone`, `idempotency_key`, `max_attempts`, `state`, `next_attempt_at`. |
| `content_items` | `id`, `caption`, `content_type`, `media_url`, `media_sha256`. |
| `content_revisions` | `content_id`, `revision`, `payload_sha256`; latest revision is selected. |
| `approval_receipts` | `id`, `content_id`, `platform`, `decision`, `payload_sha256`, `reviewer_id`, `rights_evidence_sha256`, `revoked_at`, `expires_at`. |
| `media_assets` | `media_sha256`, `validation_status`. |
| `media_rights_evidence` | `media_sha256`, `evidence_sha256`, `rights_status`, `revoked_at`, `expires_at`, `permitted_platforms_json`, `permitted_uses_json`. |
| `content_targets` | `content_id`, `platform`, `status`. |
| `publisher_jobs` | `id`, `schedule_slot_id`, `content_id`, `platform`, `owner_id`, `idempotency_key`, `payload_json`, `payload_sha256`, `source_payload_sha256`, `approval_receipt_id`, `rights_evidence_sha256`, `plan_only`, `status`, `approved_by`, `approved_at`, `lease_owner`, `lease_worker_id`, `lease_token_sha256`, `lease_generation`, `lease_expires_at`, `active_attempt_id`, `attempt_count`, `max_attempts`, `recovery_count`, `next_attempt_at`, `transition_seq`, `transition_type`, `transition_actor`, `transition_actor_role`, `transition_details_json`, `created_at`, `updated_at`. |
| `publisher_job_events` | `job_id`, `sequence_no`, `event_type`, `from_state`, `to_state`, `actor`, `actor_role`, `payload_sha256`, `lease_generation`, `details_json`, `created_at`; read ordered by `job_id, sequence_no`. The lifecycle comments and README rely on a database-side event-generation mechanism for job transitions; its actual trigger definition is not checked in. |
| `worker_runs` | Existing fields used by the source: `id`, `schedule_slot_id`, `worker_id`, `state`, `started_at`, `heartbeat_at`, `finished_at`, `error_code`; lifecycle extensions used in predicates/inserts: `publisher_job_id`, `lease_owner`, `lease_generation`. |
| `publication_attempts` | Existing fields: `id`, `content_id`, `platform`, `idempotency_key`, `state`, `started_at`, `finished_at`, `error_code`; lifecycle extensions: `publisher_job_id`, `attempt_number`, `payload_sha256`, `lease_generation`, `worker_run_id`, `request_fingerprint`, `provider_mutation_started`, `retry_allowed`, `reconciled_at`, `reconciled_by`, `transition_actor`, `transition_actor_role`. |

The source also assumes conditional updates return rows, multi-statement `D1Database.batch()` behavior, and that the job transition/event mechanism preserves a contiguous sequence with actor and hash evidence. Those are behavioral/schema requirements to test, not proof that the current database schema provides them.

## 3. Migration-lineage reconciliation result

**NOT RECOVERED / BLOCKED.**

1. The source explicitly gates on four migration names 0016–0019. Their SQL files are absent from the PR #30 tree.
2. The PR's three checked-in publisher migrations (0001, 0003, 0004) do not define `publisher_jobs`, `publisher_job_events`, the lifecycle extensions to `worker_runs` and `publication_attempts`, or the required event-generation mechanism.
3. The rehearsal health route expects 19 total `d1_migrations` rows, while the lifecycle safety helper checks for four named rows. The complete 19-migration sequence and exact ledger contract have not been supplied by this PR.
4. The staging snapshot is a different schema generation and is expressly not a migration source. It must not be copied, relabelled, or treated as the missing lifecycle DDL.
5. The 0001–0004 publisher migration files are not to be concatenated with staging snapshot DDL to fabricate a rehearsal schema.

No table definition, index, trigger, constraint, foreign key, migration body, checksum, or applied timestamp has been invented in this reconciliation.

## 4. Disposable D1-backed test design — ready only after source recovery

Use a **local, disposable Cloudflare D1 database emulator** in CI (Wrangler's local D1/SQLite-backed runtime, pinned to a reviewed version). Do not bind any remote database, account ID, API token, R2 bucket, Meta credential, or deployed Worker. Do not use `--remote`. The test fixture must be created solely from the recovered, authoritative migration chain and its exact checksums.

### Setup preconditions

1. Recover and pin the full migration sources needed by the lifecycle, including all dependencies before 0016 and the exact 0016–0019 files. Record immutable Git blob/commit SHAs and provenance for each.
2. Verify the migration runner's ordering, ledger table, checksum behavior, idempotency, transaction boundaries, lock behavior, and retry semantics from its implementation.
3. Create a new local D1 database for each test run; assert it is empty before migration.
4. Apply the exact migration files using the same migration mechanism intended for the isolated rehearsal. Assert the ledger contains the exact expected names and count (including the health route's expected total of 19) and run `PRAGMA foreign_key_check`.
5. Seed synthetic-only fixtures: one owner, content item/revision, held schedule slot, approved exact-hash receipt, validated media row, rights evidence, approved target, and fail-closed system controls. Do not copy staging or production rows.
6. Invoke the actual lifecycle Worker handler with a real D1 binding from the local emulator. Replace only non-D1 external dependencies with explicit fail-closed test doubles; no provider adapter may dispatch.

### Required integration cases

- **Schema contract:** execute every planner, list/history, create, approve, claim, release, reserve, interrupt, recover, cancel, and maintenance SQL path against the local D1 schema. Fail on any missing column, trigger, constraint, or index.
- **Exact-hash and eligibility:** reject mismatched payload/rights hashes, revoked/expired approvals, invalid media, missing rights, wrong target, and non-held slots without writes.
- **Atomic claim:** run two concurrent owner claims for one job. Exactly one may own the lease; exactly one matching worker-run must exist; the job generation and lease token hash must agree.
- **Batch rollback:** construct a controlled test where a later statement in a multi-statement batch violates a real constraint. Verify earlier statements in that same batch are rolled back and no partial job/attempt/worker-run state remains.
- **Attempt reservation:** verify job, attempt, and worker-run linkage, immutable payload hash, generation, and no-provider-mutation flags; test each conditional-update conflict independently.
- **Release and interruption:** reject wrong owner/token/expired lease; verify valid release and interruption update the job, attempt, worker-run, and event history consistently.
- **Recovery:** require explicit owner no-dispatch confirmation; test stale/missing worker-run, wrong generation, mismatched hash, ambiguous provider state, maximum attempts, and concurrent recovery.
- **Event integrity:** assert every transition produces exactly one correctly sequenced event with expected actor/role, from/to state, payload hash and lease generation; reject duplicate or missing sequence numbers.
- **Persistence:** close/recreate the Worker runtime against the same local D1 and verify job, attempt, worker-run and event history survive.
- **Integrity:** run foreign-key checks and targeted uniqueness/consistency queries after each scenario.
- **Negative boundary:** assert no `scheduled()` handler, no outbound provider calls, no R2 calls, no live bindings, and no mutation of any remote resource.

### CI output contract

Report separate results for:
- migration replay and ledger verification;
- actual D1 schema/constraint compatibility;
- transactional batch rollback;
- concurrent compare-and-swap;
- lifecycle state-machine cases;
- persistence/restart;
- foreign-key and integrity checks.

A passing local D1 test is evidence for the tested local D1 emulator and exact migration set only. It does not prove parity with any deployed D1 database. Real isolated remote-D1 verification, if ever justified, is a separate cost/authorization gate and is not part of this task.

## 5. Current gate decision

| Gate | Status |
|---|---|
| Lifecycle SQL call-site inventory | PARTIAL — source-derived above |
| Authoritative 0016–0019 DDL and checksums | **BLOCKED / NOT RECOVERED** |
| Complete 19-migration dependency chain | **BLOCKED / NOT RECOVERED** |
| Verified migration-runner contract for this lifecycle schema | NOT ESTABLISHED |
| Local disposable D1 test harness | DESIGN SPECIFIED; NOT IMPLEMENTED |
| Actual D1-backed lifecycle execution | NOT TESTED |
| Staging/production changes | NOT AUTHORIZED; NONE PERFORMED |

**Next action:** recover the exact migration sources and their provenance from an authoritative repository ref, deployment artifact, or operator-held source archive. Until then, do not write speculative migrations or claim D1 compatibility. The D1 harness can be implemented against the recovered schema without involving the user's Windows PC or touching staging/production.
