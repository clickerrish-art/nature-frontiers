# Isolated Phase 1 media Worker — recovered source

This directory restores the exact module source currently deployed to the isolated Worker
`nf-pr15-phase1-media-worker-20261129`.

## Provenance

- Cloudflare deployed version: `6`
- Version ID: `1b47fa6e-d127-45e3-a8d2-20f2a76d20b3`
- Recovery source: Cloudflare Workers Script Content API, read-only export of the deployed multipart module bundle
- `private-media-stream.js` SHA-256: `b7711dbd7b91ea3c11e8bed81cb79580b5aa504817a6eb05ff151e995856e2f1`
- `worker.js` SHA-256: `91cf5e8938e9c1eda216343f619d3f298526c5bbed2422769ab5a9fde72a749d`

The two files were recovered byte-for-byte from the deployed module bundle. No credentials or secret values are included. The SHA-256 values above refer to the module source bytes, not a ZIP or multipart envelope.

## Existing isolated bindings observed

- `DB`: D1 database `nf-pr15-phase1-isolated-20261129`
- `MEDIA_BUCKET`: R2 bucket `nf-pr15-phase1-media-isolated-20261129`
- `MEDIA_STREAM_HMAC_SECRET`: secret binding present; value intentionally not read
- No Cron schedule was configured for this Worker at recovery time.

## Safety boundary

This is source recovery only. It does not deploy, invoke, mutate D1/R2, enable publishing, or prove that the D1 schema matches the SQL statements in the module. The recovered source is not a substitute for a schema/rights review or a live authenticated acceptance test. The media Worker remains an isolated internal retrieval service; publishing remains disabled.
