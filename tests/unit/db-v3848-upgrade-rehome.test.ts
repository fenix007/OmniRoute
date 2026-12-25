import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-v3848-upgrade-"));
const SEED_MIGRATIONS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-v3848-seed-mig-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";

// Copy migrations 001..122 into a temporary directory to simulate a v3.8.48 DB baseline
const realMigrationsDir = path.resolve("src/lib/db/migrations");
for (const filename of fs.readdirSync(realMigrationsDir)) {
  const match = filename.match(/^(\d+)_(.+)\.sql$/);
  if (!match) continue;
  if (match[1].length === 3 && Number(match[1]) <= 122) {
    fs.copyFileSync(
      path.join(realMigrationsDir, filename),
      path.join(SEED_MIGRATIONS_DIR, filename)
    );
  }
}

process.env.OMNIROUTE_MIGRATIONS_DIR = SEED_MIGRATIONS_DIR;
const core = await import("../../src/lib/db/core.ts");

// Load a second instance of migrationRunner pointing at the full v3.8.56 migrations dir
delete process.env.OMNIROUTE_MIGRATIONS_DIR;
const { runMigrations: runCurrentMigrations } = await import(
  `../../src/lib/db/migrationRunner.ts?full=${Date.now()}`
);

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  fs.rmSync(SEED_MIGRATIONS_DIR, { recursive: true, force: true });
});

test("rehomes v3.8.48 legacy slots 134/135/136 and completes full upgrade through 163/176/238/281", () => {
  // 1. Initialize baseline DB with core.ts tables + migrations 001..122
  const seeded = core.getDbInstance();
  const dbPath = path.join(TEST_DATA_DIR, "storage.sqlite");

  // 2. Apply the three v3.8.48 legacy migrations at slots 134, 135, 136 exactly as prod has them
  seeded.exec(`
    ALTER TABLE usage_history ADD COLUMN session_hash TEXT;
    ALTER TABLE usage_history ADD COLUMN session_source TEXT;
    ALTER TABLE usage_history ADD COLUMN routing_reason TEXT;
    ALTER TABLE usage_history ADD COLUMN previous_connection_id TEXT;
    CREATE INDEX IF NOT EXISTS idx_uh_session_hash ON usage_history(session_hash);
    CREATE INDEX IF NOT EXISTS idx_uh_routing_reason ON usage_history(routing_reason);
    CREATE INDEX IF NOT EXISTS idx_xp_audit_log_api_key_action ON xp_audit_log (api_key_id, action);
    CREATE TABLE IF NOT EXISTS xp_action_counts (
      api_key_id TEXT NOT NULL,
      action TEXT NOT NULL,
      count INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (api_key_id, action)
    ) WITHOUT ROWID;
  `);
  const ins = seeded.prepare("INSERT INTO _omniroute_migrations (version, name) VALUES (?, ?)");
  ins.run("134", "usage_history_session_routing");
  ins.run("135", "xp_audit_log_action_index");
  ins.run("136", "xp_action_counts");
  core.resetDbInstance();

  // 3. Open the DB and run the full v3.8.56 migration runner
  const db = new Database(dbPath);
  try {
    runCurrentMigrations(db as never, dbPath);

    // 4. Verify legacy rows were rehomed and canonical 134/135/136 + 163 + 176 + 238 all applied
    const ledger = new Map(
      (
        db.prepare("SELECT version, name FROM _omniroute_migrations").all() as Array<{
          version: string;
          name: string;
        }>
      ).map((row) => [row.version, row.name])
    );

    assert.equal(ledger.get("legacy-134-usage_history_session_routing"), "usage_history_session_routing");
    assert.equal(ledger.get("legacy-135-xp_audit_log_action_index"), "xp_audit_log_action_index");
    assert.equal(ledger.get("legacy-136-xp_action_counts"), "xp_action_counts");
    assert.equal(ledger.get("134"), "proxy_logs_egress_ip");
    assert.equal(ledger.get("135"), "migrate_model_capability_max_token");
    assert.equal(ledger.get("136"), "radar_cache_settings");
    assert.equal(ledger.get("163"), "radar_feed_cache_generated_at");
    assert.equal(ledger.get("176"), "xp_action_counts");
    assert.equal(ledger.get("238"), "codex_connection_fences");

    // 5. Physical schema verification
    const radarCols = (
      db.prepare("PRAGMA table_info(radar_feed_cache)").all() as Array<{ name: string }>
    ).map((col) => col.name);
    assert.ok(radarCols.includes("generated_at"), "radar_feed_cache must have generated_at from 163");

    const proxyCols = (
      db.prepare("PRAGMA table_info(proxy_logs)").all() as Array<{ name: string }>
    ).map((col) => col.name);
    assert.ok(proxyCols.includes("egress_ip"), "proxy_logs must have egress_ip from 134");

    const triggers = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'codex_connection%'")
        .all() as Array<{ name: string }>
    ).map((row) => row.name);
    assert.equal(triggers.length, 4, `expected 4 codex fence triggers, got ${triggers.join(", ")}`);

    const integrity = (db.prepare("PRAGMA integrity_check").get() as { integrity_check: string })
      .integrity_check;
    assert.equal(integrity, "ok");

    // 6. Re-running migrations after upgrade must be a clean idempotent no-op
    runCurrentMigrations(db as never, dbPath);
  } finally {
    db.close();
  }
});
