import assert from "node:assert/strict";
import test from "node:test";
import scheduler, { runScheduledPublisherCycle } from "./publisher-scheduler-plan-only.mjs";

const target = "nf-phase2-publisher-lifecycle-20261129";
function rehearsalDb() {
  let reads = 0, writes = 0;
  return {
    get reads() { return reads; }, get writes() { return writes; },
    prepare() {
      return {
        bind() { return this; },
        async first() { reads += 1; return { durable_migrations: 4, publishing_enabled: 0, dry_run: 1, emergency_stop: 1 }; },
        async all() { reads += 1; return { results: [] }; },
        async run() { writes += 1; throw new Error("plan-only scheduler must not write outside the lifecycle's guarded batches"); }
      };
    },
    async batch() { writes += 1; throw new Error("empty rehearsal schedule must not mutate D1"); }
  };
}

test("isolated scheduler exposes only a scheduled handler", () => {
  assert.equal(typeof scheduler.scheduled, "function");
  assert.equal(scheduler.fetch, undefined);
  assert.equal(scheduler.queue, undefined);
});

test("scheduled cycle is disabled unless the explicit plan-only flag and D1 binding exist", async () => {
  const result = await runScheduledPublisherCycle({ DB: { prepare() { throw new Error("must not read"); } } });
  assert.equal(result.status, "disabled");
  assert.equal(result.providerMutation, false);
  assert.equal(result.dispatchEnabled, false);
  assert.equal(result.planner.created, 0);
});

test("scheduled cycle rejects an invalid timestamp before touching D1", async () => {
  const DB = rehearsalDb();
  await assert.rejects(() => runScheduledPublisherCycle({
    NF_DURABLE_PUBLISHER_PLAN_ONLY: "true", NF_PUBLISHER_REHEARSAL_TARGET_ID: target, DB
  }, Number.NaN), /valid epoch-millisecond timestamp/);
  assert.equal(DB.reads, 0);
});

test("scheduled cycle rejects every target except the pinned disposable rehearsal D1", async () => {
  const DB = rehearsalDb();
  await assert.rejects(() => runScheduledPublisherCycle({
    NF_DURABLE_PUBLISHER_PLAN_ONLY: "true", NF_PUBLISHER_REHEARSAL_TARGET_ID: "staging-or-production", DB
  }, Date.parse("2026-11-29T12:00:00.000Z")), /explicitly enabled plan-only D1 binding/);
  assert.equal(DB.reads, 0);
});

test("scheduled cycle runs planner then lease maintenance with zero provider mutation", async () => {
  const DB = rehearsalDb();
  const result = await runScheduledPublisherCycle({
    NF_DURABLE_PUBLISHER_PLAN_ONLY: "true", NF_PUBLISHER_REHEARSAL_TARGET_ID: target, DB
  }, Date.parse("2026-11-29T12:00:00.000Z"));
  assert.equal(result.status, "PASS");
  assert.equal(result.scheduledAt, "2026-11-29T12:00:00.000Z");
  assert.equal(result.planner.status, "PASS");
  assert.equal(result.maintenance.status, "PASS");
  assert.equal(result.providerMutation, false);
  assert.equal(result.dispatchEnabled, false);
  assert.equal(DB.writes, 0);
  assert.equal(DB.reads, 4);
});

test("Cloudflare scheduled handler registers the plan-only cycle with waitUntil", async () => {
  const DB = rehearsalDb(), pending = [];
  const result = await scheduler.scheduled(
    { scheduledTime: Date.parse("2026-11-29T12:00:00.000Z") },
    { NF_DURABLE_PUBLISHER_PLAN_ONLY: "true", NF_PUBLISHER_REHEARSAL_TARGET_ID: target, DB },
    { waitUntil(promise) { pending.push(promise); } }
  );
  assert.equal(pending.length, 1);
  assert.equal(result.status, "PASS");
  assert.equal((await pending[0]).scheduledAt, "2026-11-29T12:00:00.000Z");
  assert.equal(result.providerMutation, false);
});
