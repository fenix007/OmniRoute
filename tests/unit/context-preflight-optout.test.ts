import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getEncoding } from "js-tiktoken";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-preflight-optout-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";
process.env.API_KEY_SECRET ||= "preflight-optout-test-secret";

const { resetDbInstance } = await import("../../src/lib/db/core.ts");
const { createCombo } = await import("../../src/lib/db/combos.ts");
const { updateCompressionSettings } = await import("../../src/lib/db/compression.ts");
const { removeModelContextOverride, setModelContextOverride } =
  await import("../../src/lib/db/modelContextOverrides.ts");
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
const { isContextLengthExceededResponse } =
  await import("../../open-sse/services/contextPreflight.ts");
const { isCompressionExplicitlyOptedOut } =
  await import("../../open-sse/services/combo/comboCompressionPreflight.ts");

const originalFetch = globalThis.fetch;
const prevContextLengthOpenAi = process.env.CONTEXT_LENGTH_OPENAI;

test.after(() => {
  globalThis.fetch = originalFetch;
  if (prevContextLengthOpenAi === undefined) delete process.env.CONTEXT_LENGTH_OPENAI;
  else process.env.CONTEXT_LENGTH_OPENAI = prevContextLengthOpenAi;
  resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

const noopLog = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

function makeExactTokenString(tokenCount: number): string {
  // 6 chars per o200k_base token so char/4 estimateTokens exceeds the 70% legacy threshold
  // while exact BPE tokens remain at ~80% of the 2000-token context window.
  const unit = " hello";
  assert.equal(getEncoding("o200k_base").encode(unit, [], []).length, 1);
  return unit.repeat(tokenCount);
}

function makeOpenAiOkResponse(): Response {
  return new Response(
    JSON.stringify({
      id: "chatcmpl_optout_ok",
      object: "chat.completion",
      model: "gpt-4o",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 50, completion_tokens: 2, total_tokens: 52 },
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

test("handleChatCore legacy compressContext honors shared opt-out predicate for header and combo (70-100% unmodified, >100% local 400)", async () => {
  // Align BOTH legacy getTokenLimit (CONTEXT_LENGTH_OPENAI) and preflight override at 2000 tokens
  // so legacy threshold = floor(2000 * 0.7) = 1400 tokens.
  process.env.CONTEXT_LENGTH_OPENAI = "2000";
  setModelContextOverride("openai", "gpt-4o", 2000);
  await updateCompressionSettings({
    enabled: true,
    defaultMode: "off",
    autoTriggerTokens: 0,
    comboOverrides: {},
  });
  await createCombo({
    name: "legacy-opt-out-combo",
    models: ["openai/gpt-4o"],
    strategy: "priority",
    config: { compressionMode: "off" },
  });

  // 1600 BPE tokens (~9600 chars, char/4 estimate=2400 > 1400 legacy threshold, BPE < 2000 window).
  const fittingToolContent = makeExactTokenString(1600);
  // 2600 BPE tokens (~15600 chars): exceeds 2000-token window (130%).
  const oversizedToolContent = makeExactTokenString(2600);

  const makeToolBody = (toolContent: string) => ({
    model: "gpt-4o",
    stream: false,
    messages: [
      { role: "user", content: "inspect the tool payload" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_optout",
            type: "function",
            function: { name: "read_blob", arguments: "{}" },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_optout", content: toolContent },
    ],
  });

  const sentBodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    sentBodies.push(JSON.parse(String(init?.body || "{}")) as Record<string, unknown>);
    return makeOpenAiOkResponse();
  }) as typeof globalThis.fetch;

  try {
    // Sanity check shared predicate directly
    assert.equal(
      isCompressionExplicitlyOptedOut({ requestHeaders: { "X-OmniRoute-Compression": "off" } }),
      true
    );
    assert.equal(
      isCompressionExplicitlyOptedOut({
        combo: { name: "legacy-opt-out-combo", models: [], config: { compressionMode: "off" } },
      }),
      true
    );

    // 1. Control (NO opt-out, 85% of window): legacy compressContext MUST trim the 3400-char tool output
    const controlRes = await handleChatCore({
      body: makeToolBody(fittingToolContent),
      modelInfo: { provider: "openai", model: "gpt-4o" },
      credentials: { apiKey: "sk-test-optout" },
      log: noopLog,
      clientRawRequest: { endpoint: "/v1/chat/completions", headers: {} },
    });
    assert.equal(controlRes.success, true);
    assert.equal(sentBodies.length, 1);
    const controlToolMsg = (
      sentBodies[0].messages as Array<{ role: string; content: string }>
    ).find((m) => m.role === "tool");
    assert.ok(controlToolMsg, "tool message should remain present after trimToolMessages");
    assert.ok(
      controlToolMsg.content.length < fittingToolContent.length,
      "control without opt-out must trigger legacy compressContext at 80% of window"
    );

    // 2. Header opt-out (x-omniroute-compression: off) at 85% of window -> body MUST NOT be modified!
    sentBodies.length = 0;
    const hdrFittingRes = await handleChatCore({
      body: makeToolBody(fittingToolContent),
      modelInfo: { provider: "openai", model: "gpt-4o" },
      credentials: { apiKey: "sk-test-optout" },
      log: noopLog,
      clientRawRequest: {
        endpoint: "/v1/chat/completions",
        headers: { "x-omniroute-compression": "off" },
      },
    });
    assert.equal(hdrFittingRes.success, true);
    assert.equal(sentBodies.length, 1);
    const hdrToolMsg = (sentBodies[0].messages as Array<{ role: string; content: string }>).find(
      (m) => m.role === "tool"
    );
    assert.ok(hdrToolMsg);
    assert.equal(
      hdrToolMsg.content,
      fittingToolContent,
      "header opt-out must keep 80%-window payload completely unmodified"
    );

    // 3. Header opt-out at 130% of window -> NO legacy compression, local 400 before fetch!
    sentBodies.length = 0;
    const hdrOverRes = await handleChatCore({
      body: makeToolBody(oversizedToolContent),
      modelInfo: { provider: "openai", model: "gpt-4o" },
      credentials: { apiKey: "sk-test-optout" },
      log: noopLog,
      clientRawRequest: {
        endpoint: "/v1/chat/completions",
        headers: { "x-omniroute-compression": "off" },
      },
    });
    assert.equal(sentBodies.length, 0, "header opt-out over window must reject before fetch");
    assert.equal(hdrOverRes.status, 400);
    assert.equal(isContextLengthExceededResponse(hdrOverRes.response), true);

    // 4. Combo opt-out (combo.config.compressionMode: "off") at 85% of window -> body MUST NOT be modified!
    sentBodies.length = 0;
    const comboFittingRes = await handleChatCore({
      body: makeToolBody(fittingToolContent),
      modelInfo: { provider: "openai", model: "gpt-4o" },
      credentials: { apiKey: "sk-test-optout" },
      isCombo: true,
      comboName: "legacy-opt-out-combo",
      log: noopLog,
      clientRawRequest: { endpoint: "/v1/chat/completions", headers: {} },
    });
    assert.equal(comboFittingRes.success, true);
    assert.equal(sentBodies.length, 1);
    const comboToolMsg = (sentBodies[0].messages as Array<{ role: string; content: string }>).find(
      (m) => m.role === "tool"
    );
    assert.ok(comboToolMsg);
    assert.equal(
      comboToolMsg.content,
      fittingToolContent,
      "combo opt-out must keep 80%-window payload completely unmodified"
    );

    // 5. Combo opt-out at 130% of window -> NO legacy compression, local 400 before fetch!
    sentBodies.length = 0;
    const comboOverRes = await handleChatCore({
      body: makeToolBody(oversizedToolContent),
      modelInfo: { provider: "openai", model: "gpt-4o" },
      credentials: { apiKey: "sk-test-optout" },
      isCombo: true,
      comboName: "legacy-opt-out-combo",
      log: noopLog,
      clientRawRequest: { endpoint: "/v1/chat/completions", headers: {} },
    });
    assert.equal(sentBodies.length, 0, "combo opt-out over window must reject before fetch");
    assert.equal(comboOverRes.status, 400);
    assert.equal(isContextLengthExceededResponse(comboOverRes.response), true);
  } finally {
    globalThis.fetch = originalFetch;
    removeModelContextOverride("openai", "gpt-4o");
    await updateCompressionSettings({ enabled: false, defaultMode: "off", autoTriggerTokens: 0 });
  }
});
