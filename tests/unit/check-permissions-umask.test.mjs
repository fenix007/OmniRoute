import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

const SCRIPT = path.resolve(process.cwd(), "scripts/check-permissions.sh");

test("check-permissions.sh enforces umask 0027 immediately after set -e and before exec", () => {
  const source = readFileSync(SCRIPT, "utf8");
  const lines = source.split(/\r?\n/);
  const setEIndex = lines.findIndex((line) => line.trim() === "set -e");
  const umaskIndex = lines.findIndex((line) => line.trim() === "umask 0027");
  const execIndex = lines.findIndex((line) => line.trim() === 'exec "$@"');

  assert.ok(setEIndex >= 0, "expected set -e");
  assert.equal(umaskIndex, setEIndex + 1, "umask 0027 must immediately follow set -e");
  assert.ok(execIndex > umaskIndex, "exec must follow umask 0027");
});

test("check-permissions.sh propagates umask 0027 to spawned node runtime", () => {
  const out = execFileSync(
    "/bin/sh",
    [SCRIPT, process.execPath, "-e", "process.stdout.write(process.umask().toString(8))"],
    {
      cwd: process.cwd(),
      env: { ...process.env, DATA_DIR: "/tmp" },
      encoding: "utf8",
    }
  );
  assert.equal(out.trim(), "27");
});
