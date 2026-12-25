import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { formatVersionLabel } from "../../src/shared/constants/appConfig.ts";
import {
  FORK_UPDATE_MESSAGE,
  resolveForkVersionInfo,
} from "../../src/lib/system/forkVersionCheck.ts";

test("formatVersionLabel formats upstream and fork versions cleanly", () => {
  assert.equal(formatVersionLabel("3.8.56", undefined), "v3.8.56");
  assert.equal(formatVersionLabel("3.8.56", ""), "v3.8.56");
  assert.equal(formatVersionLabel("3.8.56", "3.8.56-fork.1"), "v3.8.56-fork.1");
  assert.equal(formatVersionLabel("3.8.56", "fork · sha-abcdef1"), "fork · sha-abcdef1");
});

test("resolveForkVersionInfo reports ahead update and blocks auto-update", async () => {
  const headSha = "1234567890abcdef1234567890abcdef12345678";
  const fakeFetch = (async (url: RequestInfo | URL) => {
    const s = String(url);
    if (s.includes("/runs?")) {
      return new Response(
        JSON.stringify({
          workflow_runs: [
            {
              id: 42,
              head_sha: headSha,
              head_branch: "stable",
              status: "completed",
              conclusion: "success",
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (s.includes("/compare/")) {
      return new Response(JSON.stringify({ status: "ahead" }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const info = await resolveForkVersionInfo("3.8.56-fork.1", fakeFetch);
  assert.equal(info.channel, "fork");
  assert.equal(info.autoUpdateSupported, false);
  assert.equal(info.autoUpdateError, FORK_UPDATE_MESSAGE);
  assert.equal(info.updateAvailable, true);
  assert.equal(info.latest, "sha-1234567");
  assert.equal(info.checkStatus, "ok");
});

test("Dockerfile keeps fork-runner-x86v1 on Debian base (Node 26.15.1) with non-root USER node and check-permissions entrypoint", () => {
  const dockerfile = readFileSync(path.resolve(process.cwd(), "Dockerfile"), "utf8");
  const idx = dockerfile.indexOf("FROM base AS fork-runner-x86v1");
  assert.ok(idx > 0, "fork-runner-x86v1 stage must exist");
  const nextStage = dockerfile.indexOf("\nFROM ", idx + 1);
  const block = dockerfile.slice(idx, nextStage === -1 ? undefined : nextStage);

  assert.match(block, /^USER node$/m);
  assert.match(block, /^ENTRYPOINT \["\/app\/check-permissions\.sh"\]$/m);
  assert.match(block, /^CMD \["node", "dev\/run-standalone\.mjs"\]$/m);
  assert.match(block, /OMNIROUTE_FORK_VERSION/);
});
