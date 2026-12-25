import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-c4-group-perms-"));
process.env.DATA_DIR = TEST_DATA_DIR;
const originalUmask = process.umask(0o027);
const prevGroupFlag = process.env.OMNIROUTE_GROUP_READABLE_STATE;

const core = await import("../../src/lib/db/core.ts");
const { hardenDbFilePermissions, POSIX_FILE_MODES_SUPPORTED } = await import(
  "../../src/lib/db/filePermissions.ts"
);
const { writeCallArtifact } = await import("../../src/lib/usage/callLogArtifacts.ts");
const { bootstrapEnv } = await import("../../scripts/build/bootstrap-env.mjs");

const posixOnly = {
  skip: POSIX_FILE_MODES_SUPPORTED ? false : "POSIX mode bits only",
};
const modeOf = (target: string) => fs.statSync(target).mode & 0o777;

test.after(() => {
  core.resetDbInstance();
  if (prevGroupFlag === undefined) delete process.env.OMNIROUTE_GROUP_READABLE_STATE;
  else process.env.OMNIROUTE_GROUP_READABLE_STATE = prevGroupFlag;
  process.umask(originalUmask);
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test(
  "Contract C4: OMNIROUTE_GROUP_READABLE_STATE=true preserves 0640/0750 (0 world bits) across server.env, SQLite+WAL/SHM, and call_logs",
  posixOnly,
  () => {
    process.env.OMNIROUTE_GROUP_READABLE_STATE = "true";
    fs.chmodSync(TEST_DATA_DIR, 0o750);

    // 1. bootstrapEnv writes/tightens server.env to 0640 (never 0600, never world-readable)
    const serverEnvPath = path.join(TEST_DATA_DIR, "server.env");
    fs.writeFileSync(serverEnvPath, "JWT_SECRET=test-c4-secret\n", { mode: 0o644 });
    bootstrapEnv({ dataDirOverride: TEST_DATA_DIR, quiet: true });
    assert.equal(modeOf(TEST_DATA_DIR), 0o750, "DATA_DIR must stay 0750");
    assert.equal(modeOf(serverEnvPath), 0o640, "server.env must be 0640 (group-readable, world 0)");

    // 2. SQLite + WAL + SHM hardened to 0640 (strips world bits from 0644 -> 0640)
    core.resetDbInstance();
    core.getDbInstance();
    const sqliteFile = path.join(TEST_DATA_DIR, "storage.sqlite");
    fs.chmodSync(sqliteFile, 0o644);
    hardenDbFilePermissions(sqliteFile);
    assert.equal(modeOf(sqliteFile), 0o640, "storage.sqlite must be 0640");
    for (const suffix of ["-wal", "-shm"]) {
      const sidecar = `${sqliteFile}${suffix}`;
      if (fs.existsSync(sidecar)) {
        assert.equal(modeOf(sidecar), 0o640, `${suffix} sidecar must be 0640`);
      }
    }

    // 3. call_logs dir & written artifacts are 0750 / 0640 (world 0)
    const written = writeCallArtifact({
      schemaVersion: 5,
      summary: {
        id: "c4-perm-test-1",
        timestamp: new Date().toISOString(),
        method: "POST",
        path: "/v1/responses",
        status: 200,
        model: "gpt-5",
        requestedModel: "gpt-5",
        provider: "codex",
        account: "acc-1",
        connectionId: "conn-1",
        duration: 10,
        tokens: { in: 1, out: 1, cacheRead: null, cacheWrite: null, reasoning: null, compressed: null },
        requestType: null,
        sourceFormat: "openai-responses",
        targetFormat: "openai-responses",
        apiKeyId: null,
        apiKeyName: null,
        comboName: null,
        comboStepId: null,
        comboExecutionKey: null,
      },
      requestBody: null,
      responseBody: null,
      error: null,
    });
    assert.ok(written, "writeCallArtifact must succeed");
    const callLogsDir = path.join(TEST_DATA_DIR, "call_logs");
    const artifactAbs = path.join(callLogsDir, written.relPath);
    assert.equal(modeOf(callLogsDir), 0o750, "call_logs dir must be 0750");
    assert.equal(modeOf(path.dirname(artifactAbs)), 0o750, "call_logs subdir must be 0750");
    assert.equal(modeOf(artifactAbs), 0o640, "call_logs artifact file must be 0640");
  }
);
