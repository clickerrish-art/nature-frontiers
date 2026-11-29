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

### Distinct deployed Worker identities

Do not conflate the isolated publisher test Worker with the recovered Nature Frontiers staging Worker. The isolated test deployment was reported as version 21 and its bundle was previously observed to contain a `scheduled()` handler. The separate `nature-frontiers-staging` deployment was recovered as version 25; its captured resource metadata lists only the `fetch` event handler, and its source snapshot has a different seven-module entrypoint bundle. The version-25 finding does not clear the version-21 mismatch.

The proposed isolated source entrypoints reviewed here are `publisher-media-rehearsal-entry.js` and `phase1-media-worker/worker.js`; both expose fetch-only handlers. Regression coverage now asserts the absence of both `scheduled` and `queue` handlers on these entrypoints, as well as on the separate durable lifecycle rehearsal entrypoint. This is source-level evidence only and is not a byte-for-byte deployed v21 comparison.

## Deployed-version reconciliation status

A previous read-only inspection of the isolated publisher deployment (version 21) found that its deployed bundle still contained a `scheduled()` handler, even though no Cron trigger was attached at that time. The source-controlled entrypoint in this directory does not contain that handler. **This source/deployment mismatch is not resolved in the live Worker**: no deployment or live invocation was performed because the zero-cost impact of Cloudflare operations has not been established. Treat the deployed version as NOT_RECONCILED until a separately authorized, cost-verified deployment can replace it. Do not attach a Cron trigger. The source-level regression test prevents the unsafe handler from being reintroduced into this branch.
