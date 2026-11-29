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
- No scheduled handler or Cron trigger is present. Recovery can run only through the owner-authenticated `POST /__phase1-test/run` route; the request requires the bearer token in the Authorization header and rejects query parameters.

## Five acceptance assertions

1. Corrupted object is rejected with HTTP 422.
2. Original 24 bytes are restored and match the pinned SHA-256.
3. A fresh signed retrieval returns the exact 24 bytes and expected SHA-256.
4. An interrupted response can be recovered using a fresh nonce.
5. Replaying the interrupted request nonce is rejected with HTTP 409.

The test suite uses an in-memory R2/service-binding simulator and makes no Cloudflare, D1, R2, or Meta API calls. Passing it is source-level evidence only; it does not substitute for a live Worker invocation or live R2 readback.

## Deployment boundary

The isolated Worker must retain its existing R2, service, D1, Media, and secret bindings. Enable Cloudflare Worker Observability logs for the isolated test Worker when uploading the reviewed source bundle. Do not attach a Cron schedule, modify staging/production resources, or enable provider publishing as part of this work.
