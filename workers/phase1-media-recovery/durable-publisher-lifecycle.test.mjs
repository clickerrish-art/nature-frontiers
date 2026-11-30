import assert from "node:assert/strict";
import test from "node:test";
import {
  canonicalizePublisherValue,
  publisherSha256,
  runDurablePublisherPlanner
} from "./durable-publisher-lifecycle.js";

function rehearsalDatabase() {
  let reads = 0;
  return {
    get reads() { return reads; },
    prepare() {
      return {
        bind() { return this; },
        async first() {
          reads += 1;
          return {
            durable_migrations: 4,
            publishing_enabled: 0,
            dry_run: 1,
            emergency_stop: 1
          };
        },
        async all() {
          reads += 1;
          return { results: [] };
        }
      };
    }
  };
}

test("canonical payload JSON sorts object keys recursively but preserves array order", () => {
  const first = {
    z: 1,
    nested: { y: true, a: "value" },
    list: [{ b: 2, a: 1 }, "tail"]
  };
  const second = {
    list: [{ a: 1, b: 2 }, "tail"],
    nested: { a: "value", y: true },
    z: 1
  };

  const canonical = '{"list":[{"a":1,"b":2},"tail"],"nested":{"a":"value","y":true},"z":1}';
  assert.equal(canonicalizePublisherValue(first), canonical);
  assert.equal(canonicalizePublisherValue(second), canonical);
  assert.notEqual(
    canonicalizePublisherValue({ values: [1, 2] }),
    canonicalizePublisherValue({ values: [2, 1] }),
    "array order is payload-significant"
  );
});

test("canonical payload JSON rejects values that JSON cannot safely represent", () => {
  assert.throws(() => canonicalizePublisherValue({ amount: Number.NaN }), /non-finite number/);
  assert.throws(() => canonicalizePublisherValue({ amount: Number.POSITIVE_INFINITY }), /non-finite number/);
  assert.throws(() => canonicalizePublisherValue({ missing: undefined }), /unsupported value/);
  assert.throws(() => canonicalizePublisherValue(1n), /unsupported value/);
});

test("publisher SHA-256 uses the exact UTF-8 canonical payload bytes", async () => {
  assert.equal(
    await publisherSha256("abc"),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
  );
  const canonical = canonicalizePublisherValue({ b: 2, a: 1 });
  assert.equal(
    await publisherSha256(canonical),
    await publisherSha256(canonicalizePublisherValue({ a: 1, b: 2 }))
  );
});

test("plan-only publisher refuses a D1 binding without the exact rehearsal target", async () => {
  const DB = rehearsalDatabase();
  await assert.rejects(
    runDurablePublisherPlanner({
      NF_DURABLE_PUBLISHER_PLAN_ONLY: "true",
      NF_PUBLISHER_REHEARSAL_TARGET_ID: "unexpected-database-target",
      DB
    }),
    /explicitly enabled plan-only D1 binding/
  );
  assert.equal(DB.reads, 0, "a rejected target must not be queried");
});

test("plan-only publisher accepts only the pinned rehearsal target and never dispatches", async () => {
  const DB = rehearsalDatabase();
  const result = await runDurablePublisherPlanner({
    NF_DURABLE_PUBLISHER_PLAN_ONLY: "true",
    NF_PUBLISHER_REHEARSAL_TARGET_ID: "nf-phase2-publisher-lifecycle-20261129",
    DB
  });
  assert.deepEqual(result, {
    status: "PASS",
    scanned: 0,
    created: 0,
    idempotent: 0,
    blocked: 0,
    providerMutation: false
  });
  assert.equal(DB.reads, 2);
});

import { handleDurablePublisherLifecycle } from "./durable-publisher-lifecycle.js";

const OWNER = "nf-test-owner";
const JOB_ID = "11111111-1111-4111-8111-111111111111";
const ATTEMPT_ID = "22222222-2222-4222-8222-222222222222";
const PAYLOAD_HASH = "a".repeat(64);
const LEASE_TOKEN = "test-lease-token-with-sufficient-entropy";

function lifecycleDb({ job, attempt = null } = {}) {
  const batches = [];
  const db = {
    batches,
    prepare(sql) {
      let binds = [];
      const statement = {
        sql,
        bind(...values) { binds = values; return statement; },
        async first() {
          if (sql.includes("durable_migrations")) {
            return { durable_migrations: 4, publishing_enabled: 0, dry_run: 1, emergency_stop: 1 };
          }
          if (sql.startsWith("SELECT ar.id FROM approval_receipts")) return { id: job?.approval_receipt_id || "test-approval-receipt" };
          if (sql.startsWith("SELECT id,schedule_slot_id")) return job;
          if (sql.startsWith("SELECT id,state,provider_mutation_started")) return attempt;
          return null;
        },
        async all() { return { results: [] }; }
      };
      return statement;
    },
    async batch(statements) {
      batches.push(statements);
      return statements.map(() => ({ results: [{ id: JOB_ID }] }));
    }
  };
  return db;
}

function lifecycleJob(overrides = {}) {
  return {
    id: JOB_ID,
    schedule_slot_id: "33333333-3333-4333-8333-333333333333",
    content_id: "44444444-4444-4444-8444-444444444444",
    platform: "instagram",
    owner_id: OWNER,
    idempotency_key: "schedule-slot-idempotency",
    payload_json: '{"contentType":"feed_post"}',
    payload_sha256: PAYLOAD_HASH,
    source_payload_sha256: PAYLOAD_HASH,
    approval_receipt_id: "receipt-1",
    rights_evidence_sha256: PAYLOAD_HASH,
    plan_only: 1,
    status: "approved",
    approved_by: OWNER,
    approved_at: "2026-11-29T00:00:00.000Z",
    lease_owner: null,
    lease_worker_id: null,
    lease_token_sha256: null,
    lease_generation: 0,
    lease_expires_at: null,
    active_attempt_id: null,
    attempt_count: 0,
    max_attempts: 3,
    recovery_count: 0,
    next_attempt_at: null,
    created_at: "2026-11-29T00:00:00.000Z",
    updated_at: "2026-11-29T00:00:00.000Z",
    ...overrides
  };
}

function lifecycleRequest(action, body = {}) {
  return new Request(`https://publisher.test/api/publisher/jobs/${JOB_ID}/${action}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ expectedHash: PAYLOAD_HASH, ...body })
  });
}

const ownerSession = { user: { id: OWNER, role: "owner" } };
const planOnlyEnv = { NF_DURABLE_PUBLISHER_PLAN_ONLY: "true", NF_PUBLISHER_REHEARSAL_TARGET_ID: "nf-phase2-publisher-lifecycle-20261129" };

test("lease claim requires the owning principal and atomically requests a worker-run record", async () => {
  const db = lifecycleDb({ job: lifecycleJob() });
  const response = await handleDurablePublisherLifecycle(
    lifecycleRequest("claim", { workerId: "worker-offline-test", leaseSeconds: 60 }),
    { ...planOnlyEnv, DB: db },
    ownerSession
  );

  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.planOnly, true);
  assert.equal(result.providerMutation, false);
  assert.equal(typeof result.leaseToken, "string");
  assert.equal(result.leaseToken.length, 64);
  assert.equal(db.batches.length, 1);
  assert.match(db.batches[0][0].sql, /lease\.acquired/);
  assert.match(db.batches[0][1].sql, /INSERT INTO worker_runs/);
});

test("lease release rejects a non-owner before any batch mutation", async () => {
  const db = lifecycleDb({ job: lifecycleJob({
    status: "leased",
    lease_owner: OWNER,
    lease_worker_id: "worker-offline-test",
    lease_token_sha256: await publisherSha256(LEASE_TOKEN),
    lease_generation: 1,
    lease_expires_at: "2999-01-01T00:00:00.000Z"
  }) });
  const response = await handleDurablePublisherLifecycle(
    lifecycleRequest("release", { leaseToken: LEASE_TOKEN }),
    { ...planOnlyEnv, DB: db },
    { user: { id: "different-owner", role: "owner" } }
  );
  assert.equal(response.status, 403);
  assert.equal(db.batches.length, 0);
});

test("owner can release a valid unreserved lease and close its worker run", async () => {
  const db = lifecycleDb({ job: lifecycleJob({
    status: "leased",
    lease_owner: OWNER,
    lease_worker_id: "worker-offline-test",
    lease_token_sha256: await publisherSha256(LEASE_TOKEN),
    lease_generation: 1,
    lease_expires_at: "2999-01-01T00:00:00.000Z"
  }) });
  const response = await handleDurablePublisherLifecycle(
    lifecycleRequest("release", { leaseToken: LEASE_TOKEN }),
    { ...planOnlyEnv, DB: db },
    ownerSession
  );
  assert.equal(response.status, 200);
  assert.equal((await response.json()).providerMutation, false);
  assert.equal(db.batches.length, 1);
  assert.match(db.batches[0][0].sql, /lease\.released/);
  assert.match(db.batches[0][1].sql, /UPDATE worker_runs SET state='abandoned'/);
});

test("interruption marks the reserved attempt ambiguous, clears the lease and abandons its worker run", async () => {
  const db = lifecycleDb({ job: lifecycleJob({
    status: "attempt_reserved",
    active_attempt_id: ATTEMPT_ID,
    lease_owner: OWNER,
    lease_worker_id: "worker-offline-test",
    lease_token_sha256: await publisherSha256(LEASE_TOKEN),
    lease_generation: 2,
    lease_expires_at: "2999-01-01T00:00:00.000Z",
    attempt_count: 1
  }) });
  const response = await handleDurablePublisherLifecycle(
    lifecycleRequest("interrupt", { leaseToken: LEASE_TOKEN }),
    { ...planOnlyEnv, DB: db },
    ownerSession
  );
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.reconciliationRequired, true);
  assert.equal(result.providerMutation, false);
  assert.equal(db.batches.length, 1);
  assert.match(db.batches[0][0].sql, /state='ambiguous'/);
  assert.match(db.batches[0][1].sql, /status='reconciliation_required'/);
  assert.match(db.batches[0][2].sql, /state='abandoned'/);
});

test("recovery requires explicit owner confirmation and records a no-dispatch reconciliation", async () => {
  const db = lifecycleDb({
    job: lifecycleJob({
      status: "reconciliation_required",
      active_attempt_id: ATTEMPT_ID,
      attempt_count: 1,
      recovery_count: 0,
      lease_generation: 2
    }),
    attempt: { id: ATTEMPT_ID, state: "ambiguous", provider_mutation_started: 0 }
  });
  const denied = await handleDurablePublisherLifecycle(
    lifecycleRequest("recover"),
    { ...planOnlyEnv, DB: db },
    ownerSession
  );
  assert.equal(denied.status, 409);
  assert.equal(db.batches.length, 0);

  const accepted = await handleDurablePublisherLifecycle(
    lifecycleRequest("recover", { confirmNoProviderDispatch: true }),
    { ...planOnlyEnv, DB: db },
    ownerSession
  );
  assert.equal(accepted.status, 200);
  const result = await accepted.json();
  assert.equal(result.recovered, true);
  assert.equal(result.retryAllowed, true);
  assert.equal(result.providerMutation, false);
  assert.equal(db.batches.length, 1);
  assert.match(db.batches[0][0].sql, /OWNER_CONFIRMED_NO_PROVIDER_DISPATCH/);
  assert.match(db.batches[0][1].sql, /attempt\.reconciled\.not_dispatched/);
});
