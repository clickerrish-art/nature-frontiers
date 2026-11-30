import { runDurablePublisherMaintenance, runDurablePublisherPlanner } from "./durable-publisher-lifecycle.js";

const disabled = () => ({
  status: "disabled", scheduledAt: null,
  planner: { status: "disabled", scanned: 0, created: 0, idempotent: 0, blocked: 0, providerMutation: false },
  maintenance: { status: "disabled", scanned: 0, recovered: 0, reconciliationRequired: 0, blocked: 0, providerMutation: false },
  providerMutation: false, dispatchEnabled: false
});

/** Pinned plan-only scheduler. No Cron trigger or deployment is configured here. */
export async function runScheduledPublisherCycle(env, scheduledTime = Date.now()) {
  if (env?.NF_DURABLE_PUBLISHER_PLAN_ONLY !== "true" || !env.DB) return disabled();
  const timestamp = Number(scheduledTime);
  if (!Number.isFinite(timestamp) || timestamp <= 0) throw new Error("Scheduled publisher time must be a valid epoch-millisecond timestamp.");
  const scheduledAt = new Date(timestamp).toISOString();
  const planner = await runDurablePublisherPlanner(env, scheduledAt);
  const maintenance = await runDurablePublisherMaintenance(env, scheduledAt);
  return {
    status: planner.status === "PASS" && maintenance.status === "PASS" ? "PASS" : "PARTIAL",
    scheduledAt, planner, maintenance, providerMutation: false, dispatchEnabled: false
  };
}

export default {
  async scheduled(controller, env, context) {
    const cycle = runScheduledPublisherCycle(env, controller?.scheduledTime ?? Date.now());
    if (context?.waitUntil) context.waitUntil(cycle);
    return cycle;
  }
};
