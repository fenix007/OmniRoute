/**
 * tests/unit/claude-codex-identity-version-sync.test.ts
 *
 * Guards the pinned CLI identity versions against drift. The Claude Code version
 * lives in FOUR places (claudeIdentity, anthropicHeaders, claudeCodeCompatible,
 * ccBridgeTransforms) and MUST stay in lockstep — a partial bump produces an
 * inconsistent wire fingerprint. The Codex client version lives in codexClient.
 *
 * When you capture a newer claude-cli / codex release, bump ALL constants and
 * update the pinned values below in the same change.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { getClientIdentityProfileHeaders } from "../../src/shared/constants/clientIdentityProfiles.ts";

const id = await import("../../open-sse/executors/claudeIdentity.ts");
const hdr = await import("../../open-sse/config/anthropicHeaders.ts");
const compat = await import("../../open-sse/services/claudeCodeCompatible.ts");
const bridge = await import("../../open-sse/services/ccBridgeTransforms.ts");
const codexCfg = await import("../../open-sse/config/codexClient.ts");

test("Claude CLI version constants are in lockstep across all 4 sources", () => {
  const V = id.CLAUDE_CODE_VERSION;
  assert.equal(hdr.CLAUDE_CLI_VERSION, V, "anthropicHeaders.CLAUDE_CLI_VERSION drift");
  assert.equal(compat.CLAUDE_CODE_COMPATIBLE_VERSION, V, "claudeCodeCompatible version drift");
  assert.equal(bridge.DEFAULT_CLAUDE_CODE_VERSION, V, "ccBridgeTransforms version drift");
  assert.equal(
    hdr.CLAUDE_CLI_USER_AGENT,
    `claude-cli/${V} (external, cli)`,
    "CLAUDE_CLI_USER_AGENT drift"
  );
  assert.equal(
    compat.CLAUDE_CODE_COMPATIBLE_USER_AGENT,
    `claude-cli/${V} (external, sdk-cli)`,
    "CLAUDE_CODE_COMPATIBLE_USER_AGENT drift"
  );
});

test("Claude CLI pin clears Anthropic's Fable 5.2 / Opus 5.5 model gate (>= 2.1.290)", () => {
  const [major, minor, patch] = id.CLAUDE_CODE_VERSION.split(".").map(Number);
  const meetsGate = major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 290)));
  assert.ok(
    meetsGate,
    `claude-cli pin ${id.CLAUDE_CODE_VERSION} < 2.1.290 — Anthropic rejects newer models with HTTP 400`
  );
});

test("Claude CLI is pinned to the captured 2.1.351 release and stainless SDK in lockstep", () => {
  assert.equal(id.CLAUDE_CODE_VERSION, "2.1.351");
  assert.equal(id.CLAUDE_CODE_STAINLESS_VERSION, "0.128.0");
  assert.equal(hdr.CLAUDE_CLI_STAINLESS_RUNTIME_VERSION, "v26.12.1");
  assert.equal(
    compat.CLAUDE_CODE_COMPATIBLE_STAINLESS_RUNTIME_VERSION,
    hdr.CLAUDE_CLI_STAINLESS_RUNTIME_VERSION
  );
  assert.equal(hdr.CLAUDE_CLI_STAINLESS_PACKAGE_VERSION, id.CLAUDE_CODE_STAINLESS_VERSION);
  assert.equal(
    compat.CLAUDE_CODE_COMPATIBLE_STAINLESS_PACKAGE_VERSION,
    id.CLAUDE_CODE_STAINLESS_VERSION
  );
});

test("Codex client is pinned to the captured 0.178.0 release", () => {
  assert.equal(codexCfg.getCodexClientVersion(), "0.178.0");
  assert.equal(codexCfg.getCodexUserAgent(), "codex-cli/0.178.0 (Windows 10.0.26200; x64)");
  assert.equal(codexCfg.getCodexDefaultHeaders().Version, "0.178.0");
});

test("Codex CLI preset and optional Docker CLI stay aligned with the wire version", () => {
  const version = codexCfg.getCodexClientVersion();
  assert.equal(
    getClientIdentityProfileHeaders("codex-cli")["User-Agent"],
    `codex_cli_rs/${version}`
  );
  const dockerfile = readFileSync(new URL("../../Dockerfile", import.meta.url), "utf8");
  const cliStage = dockerfile.split("FROM runner-base AS runner-cli")[1];
  assert.ok(cliStage, "optional runner-cli stage must exist");
  assert.equal(cliStage.match(/@openai\/codex(?:@([^\s]+))?/)?.[1], version);
});
