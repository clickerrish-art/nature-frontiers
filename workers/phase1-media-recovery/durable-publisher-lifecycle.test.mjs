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
