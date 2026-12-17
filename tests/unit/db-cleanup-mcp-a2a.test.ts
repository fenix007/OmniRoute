import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-mcp-a2a-cleanup-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";

const core = await import("../../src/lib/db/core.ts");
const databaseSettings = await import("../../src/lib/db/databaseSettings.ts");
const cleanup = await import("../../src/lib/db/cleanup.ts");

type CountRow = { count: number };

function resetStorage() {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
}

test.beforeEach(() => {
  resetStorage();
});

test.after(() => {
  resetStorage();
});

test("cleanupMcpAudit deletes expired SQLite datetime() rows without SQLITE_ERROR and preserves recent rows", async () => {
  const db = core.getDbInstance();
  const current = databaseSettings.getUserDatabaseSettings();
  const retentionDays = current.retention.mcpAudit;

  db.prepare(
    `INSERT INTO mcp_tool_audit (tool_name, success, created_at)
     VALUES ('old-tool', 1, datetime('now', ?)),
            ('recent-tool', 1, datetime('now', '-1 day'))`
  ).run(`-${retentionDays + 5} days`);

  const result = await cleanup.cleanupMcpAudit();
  assert.equal(result.errors, 0);
  assert.equal(result.deleted, 1);

  const remaining = db.prepare("SELECT tool_name FROM mcp_tool_audit").all() as Array<{
    tool_name: string;
  }>;
  assert.deepEqual(remaining, [{ tool_name: "recent-tool" }]);
});

test("cleanupA2aEvents deletes expired SQLite datetime() rows without SQLITE_ERROR and preserves recent rows", async () => {
  const db = core.getDbInstance();
  const current = databaseSettings.getUserDatabaseSettings();
  const retentionDays = current.retention.a2aEvents;

  db.prepare("INSERT INTO a2a_tasks (id, state) VALUES ('task-cleanup-1', 'completed')").run();
  db.prepare(
    `INSERT INTO a2a_task_events (task_id, event_type, created_at)
     VALUES ('task-cleanup-1', 'old-event', datetime('now', ?)),
            ('task-cleanup-1', 'recent-event', datetime('now', '-1 day'))`
  ).run(`-${retentionDays + 5} days`);

  const result = await cleanup.cleanupA2aEvents();
  assert.equal(result.errors, 0);
  assert.equal(result.deleted, 1);

  const remaining = db.prepare("SELECT event_type FROM a2a_task_events").all() as Array<{
    event_type: string;
  }>;
  assert.deepEqual(remaining, [{ event_type: "recent-event" }]);
});

test("runAutoCleanup completes with zero errors across all retention tables including mcp_tool_audit and a2a_task_events", async () => {
  const db = core.getDbInstance();
  const current = databaseSettings.getUserDatabaseSettings();

  db.prepare("INSERT INTO a2a_tasks (id, state) VALUES ('task-cleanup-2', 'completed')").run();
  db.prepare(
    `INSERT INTO mcp_tool_audit (tool_name, success, created_at)
     VALUES ('expired-mcp', 1, datetime('now', ?))`
  ).run(`-${current.retention.mcpAudit + 10} days`);
  db.prepare(
    `INSERT INTO a2a_task_events (task_id, event_type, created_at)
     VALUES ('task-cleanup-2', 'expired-a2a', datetime('now', ?))`
  ).run(`-${current.retention.a2aEvents + 10} days`);

  const summary = await cleanup.runAutoCleanup();
  assert.equal(summary.totalErrors, 0);
  assert.equal(summary.results.mcpAudit.errors, 0);
  assert.equal(summary.results.mcpAudit.deleted, 1);
  assert.equal(summary.results.a2aEvents.errors, 0);
  assert.equal(summary.results.a2aEvents.deleted, 1);

  const mcpCount = (db.prepare("SELECT COUNT(*) AS count FROM mcp_tool_audit").get() as CountRow)
    .count;
  const a2aCount = (db.prepare("SELECT COUNT(*) AS count FROM a2a_task_events").get() as CountRow)
    .count;
  assert.equal(mcpCount, 0);
  assert.equal(a2aCount, 0);
});
