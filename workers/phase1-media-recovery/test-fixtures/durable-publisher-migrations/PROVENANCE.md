# Recovered durable publisher migration provenance

## Source of record

- Source repository: `clickerrish-art/nature-frontiers-private` (private).
- Source branch: `codex/nf-licensed-stock-media-pipeline`.
- Source PR: [#15](https://github.com/clickerrish-art/nature-frontiers-private/pull/15), OPEN / DRAFT / UNMERGED.
- Reviewed branch head: `50518c6dd7b6c7db8024463a4a488a0b6e28b3bf`.
- PR base: `codex/job-4c-plan-only-reconstruction` at `a36f32e86c1868f79dd57547d4619cc6e82a6d00`.
- Source migration manifest: `migrations/manifest.json`, Git blob `6643026dde9168cefca2e289099f1a94b13506d6`.
- The 19 SQL files in this directory were retrieved from that branch and copied without SQL edits. Their original Git blob SHAs are recorded in the recovery commit log and their SHA-256 byte digests are pinned in `fixture-manifest.json`; `source-manifest.json` preserves the source manifest verbatim.

## Lifecycle migration introduction history

| Migration | Source Git blob SHA | Provenance |
|---|---|---|
| `0016_durable_publisher_lifecycle.sql` | `0839c9752d3c52ec41fe961c518ce852353219cb` | Added with durable publisher lifecycle schema work in commit `4275d7fe3e34daa4d76739958bf7232401a46cb9`; migration registration commit `8100cad90fea5b8ed220cddf5d8299c3e9e1c840`. |
| `0017_publisher_event_sequence_fix.sql` | `3f0b2b73b3801214ac0abbc9a73f12a53eee6557` | Forward-only correction after the first disposable-D1 attempt-reservation test exposed a collision between job and attempt event sequence numbers. |
| `0018_publisher_worker_run_integrity.sql` | `5e113b368c55e623c82dee8ec95aa33a3972588d` | Introduced by `44c3dbfed2d21a17b13db9943686fe7bc2ee5f77`; registered in the manifest by `1a736a6f3ebb2034310493c281687ac0e6998566`. |
| `0019_publisher_system_actor_audit.sql` | `82f8177e4f84399247a90fefb76f293155becc41` | Actor-role implementation commit `de5e867689975835acf02343ee39cea844c0b248`; registration commit `15856fe965db78e1891917073b088dc0c20c756f`; final checksum repair commit `0141050dea90274431921bfe8b543f6f6c9d6e56`. |

The source branch's forward migration manifest orders all 19 files from 0001 through 0019. It is explicitly scoped to a clean disposable-D1 bootstrap, not a reconstruction of historical staging or production application.

## Manifest source-head discrepancy

The verbatim source manifest's `sourceHeadAtReview` field is `c776713b61ffbce729cb27f658cbccd7344ecb49`. A direct Git tree inspection of that commit shows migrations 0001–0017 only; migrations 0018 and 0019 are absent at that point. The later commits above add 0018 and 0019 and update the manifest's file list/checksums, but the source-head field was not advanced. Therefore:

- Do not treat `sourceHeadAtReview` as the final commit containing all 19 files.
- Use the source branch head `50518c6dd7b6c7db8024463a4a488a0b6e28b3bf` as the recovered 19-file source snapshot.
- Verify all 19 file bytes against the manifest SHA-256 values in CI before any local migration apply.
- If any digest differs, fail closed; do not repair the file or digest by assumption.

## Migration-number normalization

The PR #15 source branch contains a forward-only clean-bootstrap numbering choice:

1. `0010_job4c_plan_lifecycle.sql` is inherited from PR #15's base branch.
2. `0011_meta_instagram_unified_login.sql` is the byte-identical Unified Login migration from PR #14's original `0010_meta_instagram_unified_login.sql` (source blob `f6fedad12cf7deaf5274763a89be489c694d02ac`).
3. Licensed-stock and private-media migrations follow as 0012–0015.
4. Durable publisher lifecycle migrations follow as 0016–0019.

Other refs contain distinct files also numbered 0010. The PR #15 branch's 19-file order is a clean-bootstrap manifest, not permission to merge divergent PRs or to rewrite any existing database ledger. Preserve original source refs and keep PR #14 / PR #15 unchanged.

## Historical database boundary

The source acceptance record `docs/acceptance/phase2-authoritative-migration-history-readonly-2026-11-29.md` reports that staging's custom `nf_schema_migrations` ledger contained only `0009_meta_token_encryption.sql`; production had neither `nf_schema_migrations` nor `d1_migrations`. The staging schema had objects beyond that one ledger entry, so its historical application sequence cannot be reconstructed from the ledger. This 19-file manifest must not be used to backfill or claim staging/production history.

The source PR's normal `wrangler.toml` binds the staging D1 UUID `89be73af-ebaf-4c19-b75a-9871adb8ba3c` and a private R2 bucket. Its phase-2 rehearsal configs use a remote disposable D1 UUID and R2 binding. **None of those configs or the source smoke script's `--remote` commands may be used by the local harness.** The local test config created in this PR uses only a synthetic D1 ID, has no R2 binding, no cron, no account ID, and invokes Wrangler with `--local` only.

## Recovery result

- Exact source files 0001–0019: recovered into this test-fixture directory.
- Source manifest: preserved byte-for-byte as `source-manifest.json`.
- Local fixture manifest: `fixture-manifest.json`, with the final source branch head and the 19 source SHA-256 entries.
- Historical staging/production applied-migration provenance: NOT RECOVERABLE from the available ledger evidence; remains BLOCKED and out of scope.
- Applying these fixtures to any remote D1: NOT AUTHORIZED.
