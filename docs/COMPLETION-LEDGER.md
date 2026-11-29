# Nature Frontiers completion ledger

Reviewed source HEAD: `6a9b0eb92cc2ca6294f102082f214707c6cb12c0`
Branch: `codex/nf-durable-publisher-api`
PR: [#30](https://github.com/clickerrish-art/nature-frontiers/pull/30) — keep open, draft and unmerged.
Scope: Nature Frontiers Facebook + Instagram durable publisher only.

## Current exact-head evidence

- Publisher Worker validation run `46298801148` failed at `worker-api.test.mjs:203` with `review_caption_hash_mismatch` (HTTP 400 instead of 200).
- Disposable local D1 lifecycle and health/media/webhook tests passed before the API test failed.
- This cycle adds safe booleans to distinguish stored-caption-hash mismatch from supplied-caption-hash mismatch, plus a direct assertion that draft creation persisted the exact caption hash. This is diagnostic instrumentation, not yet a fix.
- Facebook still uses GitHub Contents API campaign state; Instagram still uses the GitHub-backed Instagram state store. Both D1 integrations remain incomplete.
- Publisher migration/schema parity, full integrated 25-case matrix, Cloudflare runtime binding verification and actual Meta permission verification remain incomplete or not tested.
- Publishing remains disabled, dry-run enabled, emergency stop active. No deployment, remote D1/R2 mutation or live Meta publication performed.
- PR #30 remains open, draft and unmerged. No SonicVhibez changes.

## Next exact action

Use exact-head CI to determine whether the mismatch is in persisted `content_items.caption_sha256` or request `body.caption_sha256`. Correct that source, rerun the full publisher API suite, then integrate both platform adapters with D1 reservations.