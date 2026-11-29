import assert from "node:assert/strict";
import test from "node:test";
import { runDurablePublisherPlanner } from "./durable-publisher-lifecycle.js";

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
