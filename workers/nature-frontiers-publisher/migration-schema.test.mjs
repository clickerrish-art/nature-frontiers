import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const migrationDir = new URL("./migrations/", import.meta.url);
const migrationFiles = [
  "0001_initial_schema.sql",
  "0002_meta_webhook_events.sql",
  "0003_media_evidence.sql",
  "0004_review_evidence.sql",
  "0005_exact_caption_publication_binding.sql",
  "0006_provider_audit_and_circuit_breaker.sql",
  "0007_instagram_provider_progress.sql",
  "0008_seed_meta_circuit_breaker_fail_closed.sql",
  "0009_facebook_reel_checkpoints.sql"
];
const readMigration = (name) => readFileSync(new URL(name, migrationDir), "utf8");
const db = new DatabaseSync(":memory:");
db.exec("PRAGMA foreign_keys = ON");

function columns(table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
}
function indexes(table) {
  return db.prepare(`PRAGMA index_list(${table})`).all().map((row) => row.name);
}
function rejectsSql(sql, params = []) {
  assert.throws(() => db.prepare(sql).run(...params));
}

// Upgrade an existing legacy database through the exact ordered production
// migration files. Seed rows before migration 0005 to prove additive upgrade
// preserves historical content while leaving new exact-hash bindings NULL.
for (const name of migrationFiles.slice(0, 4)) db.exec(readMigration(name));
db.prepare(`INSERT INTO content_items
  (id, content_type, caption, media_url, media_sha256, status)
  VALUES (?, ?, ?, ?, ?, ?)`).run(
    "legacy-content-001", "feed_post", "Legacy caption",
    "https://cdn.example.org/legacy.jpg", "a".repeat(64), "draft"
  );
db.prepare(`INSERT INTO approvals
  (id, content_id, reviewer, decision, content_sha256)
  VALUES (?, ?, ?, ?, ?)`).run(
    "legacy-approval-001", "legacy-content-001", "legacy-reviewer", "approved", "a".repeat(64)
  );
db.exec(readMigration(migrationFiles[4]));
db.exec(readMigration(migrationFiles[5]));
db.prepare(`INSERT INTO publication_attempts (id,content_id,platform,idempotency_key,state,caption_sha256,media_sha256,account_id)
  VALUES (?,?,?,?,?,?,?,?)`).run("legacy-attempt-001","legacy-content-001","instagram","legacy-attempt-key","reserved","b".repeat(64),"a".repeat(64),"17841413164146618");
db.exec(readMigration(migrationFiles[6]));
db.exec(readMigration(migrationFiles[7]));
// Apply the Facebook Reels checkpoint migration in the same ordered upgrade
// fixture used to assert the complete publisher API schema.
db.exec(readMigration(migrationFiles[8]));
assert.equal(db.prepare("SELECT is_open FROM publisher_circuit_breaker WHERE id = 1").get().is_open, 1,
  "the Meta circuit breaker must be seeded open on new and missing-state databases");

const requiredTables = [
  "content_items", "approvals", "audit_events", "content_targets",
  "media_rights", "publication_attempts", "meta_webhook_events", "publisher_provider_audit", "publisher_circuit_breaker",
  "media_evidence", "review_evidence", "facebook_reel_progress"
];
const actualTables = db.prepare(
  "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
).all().map((row) => row.name).sort();
assert.deepEqual(actualTables, [...requiredTables].sort(), "all publisher API tables must exist after ordered migration");

const expectedColumns = {
  content_items: ["caption_sha256"],
  approvals: ["caption_sha256"],
  review_evidence: ["caption_sha256"],
  publication_attempts: ["caption_sha256", "media_sha256", "account_id", "provider_phase", "provider_container_id"]
};
for (const [table, expected] of Object.entries(expectedColumns)) {
  const actual = columns(table);
  for (const name of expected) assert.ok(actual.includes(name), `${table}.${name} must exist`);
}
assert.equal(db.prepare("SELECT caption_sha256 FROM content_items WHERE id=?").get("legacy-content-001").caption_sha256, null,
  "legacy content remains present but unbound and therefore cannot be treated as newly reviewed");
assert.equal(db.prepare("SELECT caption_sha256 FROM approvals WHERE id=?").get("legacy-approval-001").caption_sha256, null,
  "legacy approvals remain present but cannot satisfy exact-caption approval");
assert.equal(db.prepare("SELECT provider_phase FROM publication_attempts WHERE id=?").get("legacy-attempt-001").provider_phase, "legacy_unknown",
  "legacy attempts must not be resumed without trustworthy provider progress");
assert.equal(db.prepare("SELECT provider_container_id FROM publication_attempts WHERE id=?").get("legacy-attempt-001").provider_container_id, null);

const expectedIndexes = {
  content_items: ["idx_content_schedule"],
  publication_attempts: ["idx_attempt_content", "idx_attempt_exact_payload"],
  publisher_provider_audit: ["idx_publisher_provider_audit_reservation"],
  facebook_reel_progress: ["idx_facebook_reel_progress_content"],
  meta_webhook_events: ["idx_meta_webhook_events_received_at"]
};
for (const [table, expected] of Object.entries(expectedIndexes)) {
  const actual = indexes(table);
  for (const name of expected) assert.ok(actual.includes(name), `missing index ${name} on ${table}`);
}

const foreignKeys = (table) => db.prepare(`PRAGMA foreign_key_list(${table})`).all();
assert.ok(foreignKeys("approvals").some((fk) => fk.table === "content_items" && fk.from === "content_id"));
assert.ok(foreignKeys("content_targets").some((fk) => fk.table === "content_items" && fk.from === "content_id"));
assert.ok(foreignKeys("publication_attempts").some((fk) => fk.table === "content_items" && fk.from === "content_id"));
assert.ok(foreignKeys("publisher_provider_audit").some((fk) => fk.table === "publication_attempts" && fk.from === "reservation_id"));
assert.ok(foreignKeys("publisher_provider_audit").some((fk) => fk.table === "content_items" && fk.from === "content_id"));
assert.ok(foreignKeys("facebook_reel_progress").some((fk) => fk.table === "publication_attempts" && fk.from === "reservation_id"));
assert.ok(foreignKeys("facebook_reel_progress").some((fk) => fk.table === "content_items" && fk.from === "content_id"));
rejectsSql(`INSERT INTO facebook_reel_progress (reservation_id,content_id,page_id,video_id,media_sha256,phase,created_at,updated_at) VALUES ('bad-reel-phase','legacy-content-001','page','video','${"a".repeat(64)}','finished','2026-01-01','2026-01-01')`);
assert.ok(columns("publisher_circuit_breaker").includes("is_open"));
assert.ok(foreignKeys("media_evidence").some((fk) => fk.table === "media_rights" && fk.from === "media_sha256"));
assert.ok(foreignKeys("review_evidence").some((fk) => fk.table === "content_items" && fk.from === "content_id"));

rejectsSql("INSERT INTO content_items (id,content_type,caption,media_url,media_sha256) VALUES ('bad-type','story','x','https://cdn.example.org/x','" + "b".repeat(64) + "')");
rejectsSql("INSERT INTO approvals (id,content_id,reviewer,decision,content_sha256) VALUES ('bad-decision','legacy-content-001','r','maybe','" + "a".repeat(64) + "')");
rejectsSql("INSERT INTO content_targets (content_id,platform,account_id) VALUES ('legacy-content-001','threads','account')");
rejectsSql("INSERT INTO media_rights (media_sha256,rights_status) VALUES ('" + "c".repeat(64) + "','unknown')");
rejectsSql("INSERT INTO publication_attempts (id,content_id,platform,idempotency_key,state) VALUES ('bad-attempt','legacy-content-001','facebook','bad-attempt-key','queued')");
rejectsSql("INSERT INTO publication_attempts (id,content_id,platform,idempotency_key,state,provider_phase) VALUES ('bad-phase','legacy-content-001','instagram','bad-phase-key','reserved','provider_called')");
db.prepare("INSERT INTO publication_attempts (id,content_id,platform,idempotency_key,state,provider_phase) VALUES (?,?,?,?,?,?)")
  .run("new-attempt-001","legacy-content-001","instagram","new-attempt-key","reserved","reserved");
db.prepare("INSERT INTO media_rights (media_sha256,rights_status) VALUES (?, ?)").run("d".repeat(64), "licensed");
rejectsSql("INSERT INTO media_evidence (media_sha256,media_origin,stock_footage_used,synthetic_visuals,ai_generated_video,provenance_review_passed,provenance_reviewer,provenance_reviewed_at) VALUES ('" + "d".repeat(64) + "','unknown',0,0,0,1,'r','2026-01-01')");
rejectsSql("INSERT INTO review_evidence (content_id,content_sha256,human_review_confirmed,content_accuracy_confirmed,wildlife_welfare_confirmed,non_graphic_review_passed,media_integrity_review_passed,media_technical_review_passed,watermark_scan_passed,media_accessibility_confirmed,script_originality_confirmed,voiceover_originality_confirmed,reviewer,reviewed_at) VALUES ('legacy-content-001','" + "a".repeat(64) + "',2,1,1,1,1,1,1,1,1,1,'r','2026-01-01')");

// A failed upgrade must be atomic: force migration 0005 to fail after its
// first ALTER, then prove SQLite rolls that earlier ALTER back as well.
const failed = new DatabaseSync(":memory:");
failed.exec("PRAGMA foreign_keys = ON");
for (const name of migrationFiles.slice(0, 4)) failed.exec(readMigration(name));
failed.exec("ALTER TABLE approvals ADD COLUMN caption_sha256 TEXT");
failed.exec("BEGIN IMMEDIATE");
assert.throws(() => failed.exec(readMigration(migrationFiles[4])));
failed.exec("ROLLBACK");
assert.ok(!failed.prepare("PRAGMA table_info(content_items)").all().some((row) => row.name === "caption_sha256"),
  "failed migration must not leave a partially upgraded content_items table");
assert.ok(failed.prepare("PRAGMA table_info(approvals)").all().some((row) => row.name === "caption_sha256"),
  "pre-existing schema state must remain intact after failed upgrade");
failed.close();

db.close();
console.log("PASS: publisher API migration order, legacy-row preservation, exact-hash upgrade boundary, tables, columns, indexes, foreign keys, CHECK constraints, Facebook Reel durable checkpoint schema and atomic failed-upgrade rollback");
