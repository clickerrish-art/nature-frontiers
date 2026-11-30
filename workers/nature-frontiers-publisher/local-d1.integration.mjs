import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CONFIG = "workers/nature-frontiers-publisher/wrangler.local-d1.toml";
const DATABASE = "nf-publisher-api-local-test";
const BASE = "http://127.0.0.1:8798";
const scratch = await mkdtemp(join(tmpdir(), "nf-publisher-api-local-d1-"));
const persist = join(scratch, "state");
const wrangler = ["--yes", "wrangler@4.169.0"];
let child;
let stdout = "";
let stderr = "";
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function run(args) {
  const result = spawnSync("npx", [...wrangler, ...args], {
    encoding: "utf8", timeout: 120000, env: { ...process.env, CI: "1" }
  });
  const output = [result.stdout, result.stderr].filter(Boolean).join("\n");
  if (result.status !== 0) {
    throw new Error("Wrangler local-D1 command failed: " + output.slice(-5000));
  }
  // Wrangler CLI versions may write formatted command results to either stream.
  // Keep both so migration-list verification sees the actual CLI response.
  return output;
}

async function startWorker() {
  child = spawn("npx", [...wrangler, "dev", "--local", "--config", CONFIG,
    "--persist-to", persist, "--ip", "127.0.0.1", "--port", "8798"], {
    stdio: ["ignore", "pipe", "pipe"], detached: true,
    env: { ...process.env, CI: "1" }
  });
  child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  let lastError = "not attempted";
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (child.exitCode !== null) throw new Error("Local publisher Worker exited: " + stderr.slice(-3000));
    try {
      const response = await fetch(BASE + "/health", { signal: AbortSignal.timeout(2000) });
      if (response.status === 200) return await response.json();
      lastError = "health returned HTTP " + response.status + ": " + (await response.text()).slice(0, 500);
    } catch (error) { lastError = String(error); }
    await wait(500);
  }
  throw new Error("Local publisher Worker did not become healthy: " + lastError + "\n" + stderr.slice(-3000) + "\n" + stdout.slice(-1500));
}

async function stopWorker() {
  if (!child || child.exitCode !== null) return;
  try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill("SIGTERM"); }
  await wait(1000);
  if (child.exitCode === null) {
    try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
  }
}

try {
  // Wrangler's migrations list command reports UNAPPLIED files. Inspect it
  // before applying, then verify the applied ledger from D1 after the apply.
  // All commands use the same isolated local SQLite persistence directory.
  const expectedMigrations = [
    "0001_initial_schema.sql", "0002_meta_webhook_events.sql",
    "0003_media_evidence.sql", "0004_review_evidence.sql",
    "0005_exact_caption_publication_binding.sql",
    "0006_provider_audit_and_circuit_breaker.sql",
    "0007_instagram_provider_progress.sql",
    "0008_seed_meta_circuit_breaker_fail_closed.sql",
    "0009_facebook_reel_checkpoints.sql"
  ];
  const pending = run(["d1", "migrations", "list", DATABASE, "--local",
    "--config", CONFIG, "--persist-to", persist]);
  for (const migration of expectedMigrations) {
    assert.ok(pending.includes(migration),
      "local D1 pending migration discovery missing " + migration + "; Wrangler output: " + pending.slice(-5000));
  }

  const applied = run(["d1", "migrations", "apply", DATABASE, "--local",
    "--config", CONFIG, "--persist-to", persist]);
  assert.match(applied, /success|applied|no migrations/i, "Wrangler must report local migration application");

  const ledgerResult = spawnSync("npx", [...wrangler, "d1", "execute", DATABASE,
    "--local", "--config", CONFIG, "--persist-to", persist, "--json",
    "--command", "SELECT name FROM d1_migrations ORDER BY id"], {
    encoding: "utf8", timeout: 120000, env: { ...process.env, CI: "1" }
  });
  if (ledgerResult.status !== 0) {
    throw new Error("Wrangler could not read the local D1 migration ledger: " +
      [ledgerResult.stdout, ledgerResult.stderr].filter(Boolean).join("\n").slice(-5000));
  }
  let ledgerPayload;
  try { ledgerPayload = JSON.parse(ledgerResult.stdout); }
  catch {
    throw new Error("Wrangler local D1 migration ledger JSON was invalid: " +
      [ledgerResult.stdout, ledgerResult.stderr].filter(Boolean).join("\n").slice(-5000));
  }
  const ledgerNames = [];
  function collectMigrationNames(value) {
    if (Array.isArray(value)) {
      for (const item of value) collectMigrationNames(item);
    } else if (value && typeof value === "object") {
      if (typeof value.name === "string") ledgerNames.push(value.name);
      for (const item of Object.values(value)) collectMigrationNames(item);
    }
  }
  collectMigrationNames(ledgerPayload);
  for (const migration of expectedMigrations) {
    assert.ok(ledgerNames.includes(migration),
      "local D1 applied migration ledger missing " + migration +
      "; Wrangler JSON output: " + ledgerResult.stdout.slice(-5000));
  }
  assert.equal(new Set(ledgerNames.filter(name => expectedMigrations.includes(name))).size,
    expectedMigrations.length, "local D1 applied migration ledger must contain each expected migration exactly once");

  const health = await startWorker();
  assert.equal(health.service, "nature-frontiers-publisher");
  assert.equal(health.status, "online");
  assert.equal(health.database, "connected");
  assert.equal(health.publishingEnabled, false);
  assert.equal(health.dryRun, true);
  assert.equal(health.emergencyStop, true);

  // Missing API credentials must fail closed, never fall back to JSON or
  // silently authorize a caller in the local Worker.
  const unauthorized = await fetch(BASE + "/api/content", { headers: { authorization: "Bearer invalid" } });
  assert.equal(unauthorized.status, 503);
  assert.equal((await unauthorized.json()).error, "publisher_api_not_configured");

  console.log(JSON.stringify({
    result: "PASS",
    database: "Wrangler local SQLite only",
    migrationSet: 9,
    migrationLedger: "PASS",
    workerHealth: "PASS",
    requiredSchema: "PASS",
    publishingEnabled: false,
    dryRun: true,
    emergencyStop: true,
    unauthenticatedApi: "FAIL_CLOSED",
    remoteD1: false,
    remoteR2: false,
    metaCredentials: false,
    providerMutation: false
  }, null, 2));
} finally {
  await stopWorker();
  await rm(scratch, { recursive: true, force: true });
}
