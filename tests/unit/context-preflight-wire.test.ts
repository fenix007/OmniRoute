import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getEncoding } from "js-tiktoken";
import type { CompressionConfig } from "../../open-sse/services/compression/types.ts";
import type { ResolvedComboTarget } from "../../open-sse/services/combo/types.ts";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-preflight-wire-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";
process.env.API_KEY_SECRET ||= "preflight-wire-test-secret";

const { getDbInstance, resetDbInstance } = await import("../../src/lib/db/core.ts");
const { updateCompressionSettings } = await import("../../src/lib/db/compression.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");
const { removeModelContextOverride, setModelContextOverride } =
  await import("../../src/lib/db/modelContextOverrides.ts");
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
const { enforceWirePayloadContextPreflight } =
  await import("../../open-sse/handlers/chatCore/wirePayloadPreflight.ts");
const { prepareUpstreamBody } = await import("../../open-sse/handlers/chatCore/upstreamBody.ts");
const { clearPayloadRulesConfigOverride, setPayloadRulesConfig } =
  await import("../../open-sse/services/payloadRules.ts");
const { CodexExecutor } = await import("../../open-sse/executors/codex.ts");
const { DefaultExecutor } = await import("../../open-sse/executors/default.ts");
const { GlmExecutor } = await import("../../open-sse/executors/glm.ts");
const { GithubExecutor } = await import("../../open-sse/executors/github.ts");
const { OpencodeExecutor } = await import("../../open-sse/executors/opencode.ts");
const { filterComboTargetsByContextPreflight } =
  await import("../../open-sse/services/combo/comboPreflight.ts");
const { isContextLengthExceededResponse, LOCAL_CONTEXT_OVERFLOW_ERROR_CODE, LOCAL_ERROR_HEADER } =
  await import("../../open-sse/services/contextPreflight.ts");
const { resolveLocalComboErrorCode, runSingleModelContextPreflight } =
  await import("../../src/sse/handlers/chatPreflight.ts");

const originalFetch = globalThis.fetch;

test.after(() => {
  globalThis.fetch = originalFetch;
  resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

const noopLog = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

function makeExactTokenString(
  encodingName: "o200k_base" | "cl100k_base",
  tokenCount: number
): string {
  const unit = " a";
  assert.equal(getEncoding(encodingName).encode(unit, [], []).length, 1);
  return unit.repeat(tokenCount);
}

function makeTarget(modelStr: string, provider: string, stepId: string): ResolvedComboTarget {
  return {
    kind: "model",
    stepId,
    executionKey: `${stepId}:${modelStr}`,
    modelStr,
    provider,
    providerId: null,
    connectionId: null,
    weight: 1,
    label: null,
  };
}

function makeCodexSseOk(text: string): Response {
  return new Response(
    [
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}`,
      "",
      `data: ${JSON.stringify({
        type: "response.completed",
        response: {
          id: "resp_wire_ok",
          object: "response",
          model: "gpt-6-luna",
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text }],
            },
          ],
          usage: { input_tokens: 10, output_tokens: 2 },
        },
      })}`,
      "",
      "data: [DONE]",
      "",
    ].join("\n"),
    { status: 200, headers: { "content-type": "text/event-stream" } }
  );
}

test("two-stage tool handling (129th truncated tool vs retained tool), CodexExecutor dropped vs retained tool, and custom executor Option 3 fallback", async () => {
  setModelContextOverride("codex", "gpt-6-luna", 5000);
  setModelContextOverride("openai", "gpt-4o", 2000);

  try {
    const hugeToolDesc = makeExactTokenString("o200k_base", 2500);
    const hugeCodexToolDesc = makeExactTokenString("o200k_base", 5500);
    const smallTools = Array.from({ length: 128 }, (_, i) => ({
      type: "function",
      function: {
        name: `t_${i}`,
        description: "ok",
        parameters: { type: "object", properties: {} },
      },
    }));

    // 1. Short prompt + 128 small tools + HUGE 129th tool:
    //    pre_dispatch admits (tools excluded pre-truncation); prepareUpstreamBody truncates to 128;
    //    enforceWirePayloadContextPreflight ADMITS!
    const body129 = {
      model: "gpt-4o",
      messages: [{ role: "user", content: "hi" }],
      tools: [
        ...smallTools,
        {
          type: "function",
          function: {
            name: "huge_129th",
            description: hugeToolDesc,
            parameters: { type: "object", properties: {} },
          },
        },
      ],
    };
    const defaultExec = new DefaultExecutor("openai");
    const pre129 = await filterComboTargetsByContextPreflight({
      targets: [makeTarget("openai/gpt-4o", "openai", "s1")],
      body: body129,
    });
    assert.equal(pre129.kind, "ok");

    const prepared129 = await prepareUpstreamBody({
      translatedBody: body129,
      modelToCall: "gpt-4o",
      provider: "openai",
      targetFormat: "openai",
      credentials: {},
    });
    assert.equal((prepared129.tools as unknown[]).length, 128);
    const wire129 = await enforceWirePayloadContextPreflight({
      executor: defaultExec,
      bodyToSend: prepared129,
      provider: "openai",
      modelToCall: "gpt-4o",
      stream: false,
      sourceFormat: "openai",
    });
    assert.equal(wire129.status, "admit");

    // 2. Control: SAME huge tool inside allowed limit (position #1) -> REJECTED at final_payload!
    const bodyHugeFirst = {
      model: "gpt-4o",
      messages: [{ role: "user", content: "hi" }],
      tools: [
        {
          type: "function",
          function: {
            name: "huge_first",
            description: hugeToolDesc,
            parameters: { type: "object", properties: {} },
          },
        },
      ],
    };
    const preparedFirst = await prepareUpstreamBody({
      translatedBody: bodyHugeFirst,
      modelToCall: "gpt-4o",
      provider: "openai",
      targetFormat: "openai",
      credentials: {},
    });
    const wireFirst = await enforceWirePayloadContextPreflight({
      executor: defaultExec,
      bodyToSend: preparedFirst,
      provider: "openai",
      modelToCall: "gpt-4o",
      stream: false,
      sourceFormat: "openai",
    });
    assert.equal(wireFirst.status, "rejected");

    // 3. CodexExecutor drops unsupported non-function tool in transformRequest() -> ADMITTED!
    //    (override 5000 accommodates real ~2600-token CODEX_DEFAULT_INSTRUCTIONS injected on wire)
    const codexExec = new CodexExecutor();
    assert.equal(codexExec.supportsWireBodyPreflight, true);
    const codexUnsupportedToolBody = {
      model: "gpt-6-luna",
      messages: [{ role: "user", content: "short prompt" }],
      tools: [
        {
          type: "custom_unsupported_tool",
          description: hugeCodexToolDesc,
        },
      ],
    };
    const codexDroppedWire = await enforceWirePayloadContextPreflight({
      executor: codexExec,
      bodyToSend: codexUnsupportedToolBody,
      provider: "codex",
      modelToCall: "gpt-6-luna",
      stream: true,
      credentials: {},
      sourceFormat: "openai",
    });
    assert.equal(codexDroppedWire.status, "admit");

    // 4. CodexExecutor retains valid huge function tool -> REJECTED locally before semaphore/network!
    const codexRetainedToolBody = {
      model: "gpt-6-luna",
      messages: [{ role: "user", content: "short prompt" }],
      tools: [
        {
          type: "function",
          name: "valid_huge_fn",
          description: hugeCodexToolDesc,
          parameters: { type: "object", properties: {} },
        },
      ],
    };
    const codexRetainedWire = await enforceWirePayloadContextPreflight({
      executor: codexExec,
      bodyToSend: codexRetainedToolBody,
      provider: "codex",
      modelToCall: "gpt-6-luna",
      stream: true,
      credentials: {},
      sourceFormat: "openai",
    });
    assert.equal(codexRetainedWire.status, "rejected");

    // 5. Custom executor WITHOUT supportsWireBodyPreflight + GlmExecutor (overrides execute() with transformForTransport)
    //    both apply Option 3 fallback (exclude tools -> ADMIT, never calling prepareWireBodyForPreflight!)
    const customWebExecutor = { supportsWireBodyPreflight: false };
    const customWire = await enforceWirePayloadContextPreflight({
      executor: customWebExecutor,
      bodyToSend: bodyHugeFirst,
      provider: "openai",
      modelToCall: "gpt-4o",
      stream: false,
      sourceFormat: "openai",
    });
    assert.equal(customWire.status, "admit");

    const glmExec = new GlmExecutor("glm");
    assert.equal(glmExec.supportsWireBodyPreflight, false);
    assert.equal(defaultExec.supportsWireBodyPreflight, true);
    assert.equal(new GithubExecutor().supportsWireBodyPreflight, true);
    assert.equal(new OpencodeExecutor("opencode-go").supportsWireBodyPreflight, true);
    let glmPrepareCalled = 0;
    glmExec.prepareWireBodyForPreflight = async () => {
      glmPrepareCalled += 1;
      return bodyHugeFirst;
    };
    setModelContextOverride("glm", "gpt-4o", 2000);
    try {
      const glmWire = await enforceWirePayloadContextPreflight({
        executor: glmExec,
        bodyToSend: bodyHugeFirst,
        provider: "glm",
        modelToCall: "gpt-4o",
        stream: false,
        sourceFormat: "openai",
      });
      assert.equal(glmWire.status, "admit", "glm/gpt-4o must fail-open on tools via Option 3");
      assert.equal(
        glmPrepareCalled,
        0,
        "GlmExecutor must not invoke base prepareWireBodyForPreflight"
      );
    } finally {
      removeModelContextOverride("glm", "gpt-4o");
    }

    // 6. Post-compression insufficient shrinkage -> rejected at final_payload; sufficient -> admitted!
    const insufficientCompressed = {
      model: "gpt-4o",
      messages: [{ role: "user", content: makeExactTokenString("o200k_base", 2300) }],
    };
    const wireInsuff = await enforceWirePayloadContextPreflight({
      executor: defaultExec,
      bodyToSend: insufficientCompressed,
      provider: "openai",
      modelToCall: "gpt-4o",
      stream: false,
      sourceFormat: "openai",
    });
    assert.equal(wireInsuff.status, "rejected");

    const sufficientCompressed = {
      model: "gpt-4o",
      messages: [{ role: "user", content: makeExactTokenString("o200k_base", 800) }],
    };
    const wireSuff = await enforceWirePayloadContextPreflight({
      executor: defaultExec,
      bodyToSend: sufficientCompressed,
      provider: "openai",
      modelToCall: "gpt-4o",
      stream: false,
      sourceFormat: "openai",
    });
    assert.equal(wireSuff.status, "admit");

    // 7. Wire preflight abort returns status="aborted" with 499 (never 400!)
    const ac = new AbortController();
    ac.abort();
    const wireAborted = await enforceWirePayloadContextPreflight({
      executor: defaultExec,
      bodyToSend: insufficientCompressed,
      provider: "openai",
      modelToCall: "gpt-4o",
      stream: false,
      sourceFormat: "openai",
      signal: ac.signal,
    });
    assert.equal(wireAborted.status, "aborted");
    if (wireAborted.status === "aborted") {
      assert.equal(wireAborted.result.status, 499);
    }
  } finally {
    removeModelContextOverride("codex", "gpt-6-luna");
    removeModelContextOverride("openai", "gpt-4o");
  }
});

test("handleChatCore enforces wire-body preflight before network (Codex retained vs dropped tool & 401 refresh retry)", async () => {
  setModelContextOverride("codex", "gpt-6-luna", 5000);
  const hugeCodexToolDesc = makeExactTokenString("o200k_base", 5500);
  const baseCreds = {
    connectionId: "wire-test-conn-1",
    accessToken: "fake-access-token",
    refreshToken: "fake-refresh-token",
    providerSpecificData: { workspaceId: "ws-wire-test" },
  };

  try {
    // 1. Retained huge valid function tool -> local 400 BEFORE any upstream fetch!
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return makeCodexSseOk("should-not-happen");
    }) as typeof globalThis.fetch;

    const retainedRes = await handleChatCore({
      body: {
        model: "gpt-6-luna",
        stream: true,
        instructions: "Be concise.",
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
        tools: [
          {
            type: "function",
            name: "valid_huge_fn",
            description: hugeCodexToolDesc,
            parameters: { type: "object", properties: {} },
          },
        ],
      },
      modelInfo: { provider: "codex", model: "gpt-6-luna" },
      credentials: baseCreds,
      log: noopLog,
      clientRawRequest: { endpoint: "/v1/responses", headers: {} },
    });
    assert.equal(fetchCalls, 0, "wire preflight must reject before fetch()");
    assert.equal(retainedRes.status, 400);
    assert.equal(
      retainedRes.response.headers.get(LOCAL_ERROR_HEADER),
      LOCAL_CONTEXT_OVERFLOW_ERROR_CODE
    );
    assert.equal(isContextLengthExceededResponse(retainedRes.response), true);

    // 2. Unsupported huge non-function tool dropped in CodexExecutor.transformRequest() -> ADMITTED and reaches fetch!
    fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return makeCodexSseOk("ok");
    }) as typeof globalThis.fetch;

    const droppedRes = await handleChatCore({
      body: {
        model: "gpt-6-luna",
        stream: true,
        messages: [{ role: "user", content: "short prompt" }],
        tools: [{ type: "custom_unsupported_tool", description: hugeCodexToolDesc }],
      },
      modelInfo: { provider: "codex", model: "gpt-6-luna" },
      credentials: baseCreds,
      log: noopLog,
      clientRawRequest: { endpoint: "/v1/chat/completions", headers: {} },
    });
    assert.equal(fetchCalls, 1, "dropped unsupported tool must not trigger false 400");
    assert.equal(droppedRes.success, true);
    if (droppedRes.response?.body) {
      await droppedRes.response.text();
    }

    // 3. 401 refresh retry path (GitHubExecutor) runs enforceWirePayloadContextPreflight before second completion fetch!
    setModelContextOverride("github", "gpt-4o", 2000);
    let completionFetchCalls = 0;
    let tokenRefreshCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/copilot_internal/v2/token")) {
        tokenRefreshCalls += 1;
        // Tighten override before the 401 retry leg so retry wire preflight trips cleanly.
        setModelContextOverride("github", "gpt-4o", 200);
        return new Response(
          JSON.stringify({
            token: "fresh-copilot-token",
            expires_at: Math.floor(Date.now() / 1000) + 3600,
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      completionFetchCalls += 1;
      return new Response(JSON.stringify({ error: { message: "unauthorized" } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    }) as typeof globalThis.fetch;

    const retryRes = await handleChatCore({
      body: {
        model: "gpt-4o",
        stream: false,
        messages: [{ role: "user", content: makeExactTokenString("o200k_base", 600) }],
      },
      modelInfo: { provider: "github", model: "gpt-4o" },
      credentials: {
        connectionId: "wire-test-gh-1",
        accessToken: "fake-gh-access-token",
        providerSpecificData: { copilotToken: "stale-copilot-token" },
      },
      log: noopLog,
      clientRawRequest: { endpoint: "/v1/chat/completions", headers: {} },
    });
    assert.equal(tokenRefreshCalls, 1, "401 should trigger GitHub Copilot token refresh");
    assert.equal(
      completionFetchCalls,
      1,
      "401 retry wire preflight must block second upstream fetch"
    );
    assert.equal(retryRes.status, 400);
    assert.equal(isContextLengthExceededResponse(retryRes.response), true);
  } finally {
    globalThis.fetch = originalFetch;
    removeModelContextOverride("codex", "gpt-6-luna");
    removeModelContextOverride("github", "gpt-4o");
  }
});

test("runSingleModelContextPreflight honors combo.config.compressionMode, enforces single-owner usage logging, and resolveLocalComboErrorCode", async () => {
  setModelContextOverride("codex", "gpt-6-luna", 1000);
  const directKeyId = `preflight-direct-${Date.now()}`;
  const comboKeyId = `preflight-combo-${Date.now()}`;
  const bigBody = {
    messages: [{ role: "user", content: makeExactTokenString("o200k_base", 1500) }],
  };
  const enabledOffDefault: CompressionConfig = {
    enabled: true,
    defaultMode: "off",
    autoTriggerTokens: 0,
    cacheMinutes: 5,
    preserveSystemPrompt: true,
    comboOverrides: {},
  };

  try {
    // 1. Combo with combo.config.compressionMode="aggressive" admits 150%-of-window in handleSingleModelChat
    //    so chatCore.ts gets to run compression instead of being prematurely rejected.
    const comboAggressiveAdmit = await runSingleModelContextPreflight({
      body: bigBody,
      modelStr: "codex/gpt-6-luna",
      provider: "codex",
      model: "gpt-6-luna",
      sourceFormat: "openai",
      endpointPath: "/v1/chat/completions",
      isCombo: true,
      comboName: "compress-combo",
      combo: {
        id: "cmp-id-1",
        name: "compress-combo",
        models: ["codex/gpt-6-luna"],
        config: { compressionMode: "aggressive" },
      },
      compressionDeps: { getCompressionSettings: () => enabledOffDefault },
    });
    assert.equal(comboAggressiveAdmit, null);

    // 2. Combo with combo.config.compressionMode="off" rejects 150%-of-window cleanly.
    const comboOffReject = await runSingleModelContextPreflight({
      body: bigBody,
      modelStr: "codex/gpt-6-luna",
      provider: "codex",
      model: "gpt-6-luna",
      sourceFormat: "openai",
      endpointPath: "/v1/chat/completions",
      isCombo: true,
      comboName: "no-compress-combo",
      combo: {
        id: "cmp-id-2",
        name: "no-compress-combo",
        models: ["codex/gpt-6-luna"],
        config: { compressionMode: "off" },
      },
      compressionDeps: {
        getCompressionSettings: () => ({ ...enabledOffDefault, defaultMode: "aggressive" }),
      },
    });
    assert.ok(comboOffReject);
    assert.equal(comboOffReject.status, 400);

    // 3. Direct single-model (isCombo: false) -> rejects 400 and records EXACTLY 1 usage_history row
    const directResp = await runSingleModelContextPreflight({
      body: bigBody,
      modelStr: "codex/gpt-6-luna",
      provider: "codex",
      model: "gpt-6-luna",
      sourceFormat: "openai",
      endpointPath: "/v1/chat/completions",
      isCombo: false,
      apiKeyId: directKeyId,
      apiKeyName: "direct-key",
    });
    assert.ok(directResp);
    assert.equal(directResp.status, 400);
    assert.equal(resolveLocalComboErrorCode(directResp), "context_length_exceeded");

    // 4. Global fallback / combo target (isCombo: true) -> rejects 400, writes 0 inner usage rows
    const fallbackResp = await runSingleModelContextPreflight({
      body: bigBody,
      modelStr: "codex/gpt-6-luna",
      provider: "codex",
      model: "gpt-6-luna",
      sourceFormat: "openai",
      endpointPath: "/v1/chat/completions",
      isCombo: true,
      comboName: "chat-combo",
      apiKeyId: comboKeyId,
      apiKeyName: "combo-key",
    });
    assert.ok(fallbackResp);
    assert.equal(fallbackResp.status, 400);

    const db = getDbInstance();
    const directCount = (
      db
        .prepare("SELECT COUNT(*) as cnt FROM usage_history WHERE api_key_id = ?")
        .get(directKeyId) as { cnt: number }
    ).cnt;
    const comboInnerCount = (
      db
        .prepare("SELECT COUNT(*) as cnt FROM usage_history WHERE api_key_id = ?")
        .get(comboKeyId) as { cnt: number }
    ).cnt;
    assert.equal(directCount, 1, "direct preflight must write exactly 1 usage_history row");
    assert.equal(
      comboInnerCount,
      0,
      "combo/globalFallback preflight must not duplicate usage rows"
    );
  } finally {
    removeModelContextOverride("codex", "gpt-6-luna");
    try {
      const db = getDbInstance();
      db.prepare("DELETE FROM usage_history WHERE api_key_id IN (?, ?)").run(
        directKeyId,
        comboKeyId
      );
      db.prepare("DELETE FROM call_logs WHERE api_key_id IN (?, ?)").run(directKeyId, comboKeyId);
    } catch {
      // ignore cleanup if table absent
    }
  }
});

test("legacy compressContext (enabled=true + defaultMode=off) post-compression E2E and single-application prepareUpstreamBody on stream recovery", async () => {
  setModelContextOverride("openai", "gpt-4o", 2000);
  await updateCompressionSettings({
    enabled: true,
    defaultMode: "off",
    autoTriggerTokens: 0,
    comboOverrides: {},
  });
  await updateSettings({
    resilienceSettings: { streamRecovery: { enabled: true, continueMidStream: true } },
  });
  setPayloadRulesConfig({
    default: [{ models: [{ name: "gpt-4o", protocol: "openai" }], params: { seed: 42 } }],
    override: [{ models: [{ name: "gpt-4o", protocol: "openai" }], params: { user: "rule-once" } }],
  });

  try {
    // 1. enabled=true + defaultMode=off: 150%-of-window messages[] with compressible tool output ->
    //    Stage 1 admits, legacy compressContext trims tool output below 2000, Stage 2 admits & reaches fetch!
    const compressibleBody = {
      model: "gpt-4o",
      stream: false,
      messages: [
        { role: "user", content: "summarize the tool output" },
        { role: "tool", tool_call_id: "call_1", content: makeExactTokenString("o200k_base", 2900) },
      ],
    };
    const stage1Admit = await runSingleModelContextPreflight({
      body: compressibleBody,
      modelStr: "openai/gpt-4o",
      provider: "openai",
      model: "gpt-4o",
      sourceFormat: "openai",
      endpointPath: "/v1/chat/completions",
      isCombo: false,
    });
    assert.equal(
      stage1Admit,
      null,
      "Stage 1 must admit 150% messages[] when legacy compression is active"
    );

    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({
          id: "chatcmpl_legacy_ok",
          object: "chat.completion",
          model: "gpt-4o",
          choices: [
            { index: 0, message: { role: "assistant", content: "done" }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as typeof globalThis.fetch;

    const legacyOk = await handleChatCore({
      body: compressibleBody,
      modelInfo: { provider: "openai", model: "gpt-4o" },
      credentials: { apiKey: "sk-test-legacy" },
      log: noopLog,
      clientRawRequest: { endpoint: "/v1/chat/completions", headers: {} },
    });
    assert.equal(fetchCalls, 1, "compressed payload must pass Stage 2 and reach upstream");
    assert.equal(legacyOk.success, true);

    // 2. enabled=true + defaultMode=off: incompressible single massive user message ->
    //    Stage 1 admits, legacy compressContext keeps last user message > 2000, Stage 2 rejects BEFORE fetch!
    fetchCalls = 0;
    const incompressibleBody = {
      model: "gpt-4o",
      stream: false,
      messages: [{ role: "user", content: makeExactTokenString("o200k_base", 2900) }],
    };
    const legacyReject = await handleChatCore({
      body: incompressibleBody,
      modelInfo: { provider: "openai", model: "gpt-4o" },
      credentials: { apiKey: "sk-test-legacy" },
      log: noopLog,
      clientRawRequest: { endpoint: "/v1/chat/completions", headers: {} },
    });
    assert.equal(
      fetchCalls,
      0,
      "insufficiently compressed payload must be rejected at Stage 2 before fetch"
    );
    assert.equal(legacyReject.status, 400);
    assert.equal(isContextLengthExceededResponse(legacyReject.response), true);

    // 3. Stream early-retry (runUpstreamStream) does NOT re-run prepareUpstreamBody on already-prepared bodyToSend:
    //    129 tools truncated once to 128, payload rules applied once, and identical across retry!
    setModelContextOverride("openai", "gpt-4o", 5000);
    const sentPayloads: Array<Record<string, unknown>> = [];
    const encoder = new TextEncoder();
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      sentPayloads.push(parsed);
      if (sentPayloads.length === 1) {
        // Early-truncated stream (emits one partial chunk then closes without [DONE] -> triggers transparent early-retry)
        const broken = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ id: "c0", object: "chat.completion.chunk", model: "gpt-4o", choices: [{ index: 0, delta: { content: "partial" } }] })}\n\n`
              )
            );
            controller.close();
          },
        });
        return new Response(broken, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      const okStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: "gpt-4o", choices: [{ index: 0, delta: { content: "recovered" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`
            )
          );
          controller.close();
        },
      });
      return new Response(okStream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof globalThis.fetch;

    const smallTools129 = Array.from({ length: 129 }, (_, i) => ({
      type: "function",
      function: {
        name: `fn_${i}`,
        description: "ok",
        parameters: { type: "object", properties: {} },
      },
    }));
    const recoveryRes = await handleChatCore({
      body: {
        model: "gpt-4o",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
        tools: smallTools129,
      },
      modelInfo: { provider: "openai", model: "gpt-4o" },
      credentials: { apiKey: "sk-test-recovery" },
      log: noopLog,
      clientRawRequest: { endpoint: "/v1/chat/completions", headers: {} },
    });
    assert.equal(recoveryRes.success, true);
    const recoveredText = await recoveryRes.response.text();
    assert.match(recoveredText, /recovered/);
    assert.equal(sentPayloads.length, 2, "early-retry should perform exactly 1 retry");
    assert.equal((sentPayloads[0].tools as unknown[]).length, 128);
    assert.equal((sentPayloads[1].tools as unknown[]).length, 128);
    assert.equal(sentPayloads[0].seed, 42);
    assert.equal(sentPayloads[1].seed, 42);
    assert.equal(sentPayloads[0].user, "rule-once");
    assert.equal(sentPayloads[1].user, "rule-once");
    assert.equal(sentPayloads[0].prompt_cache_key, sentPayloads[1].prompt_cache_key);
    assert.deepEqual(
      sentPayloads[1],
      sentPayloads[0],
      "retry payload must match single-prepared bodyToSend"
    );
  } finally {
    globalThis.fetch = originalFetch;
    clearPayloadRulesConfigOverride();
    removeModelContextOverride("openai", "gpt-4o");
    await updateCompressionSettings({ enabled: false, defaultMode: "off", autoTriggerTokens: 0 });
    await updateSettings({
      resilienceSettings: { streamRecovery: { enabled: false, continueMidStream: false } },
    });
  }
});
