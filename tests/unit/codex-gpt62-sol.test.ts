import test from "node:test";
import assert from "node:assert/strict";
import {
  getModelsByProviderId,
  getModelTargetFormat,
} from "../../open-sse/config/providerModels.ts";
import { getUnsupportedParams } from "../../open-sse/config/providerRegistry.ts";
import { getCodexUpstreamModel } from "../../open-sse/config/codexModels.ts";
import { CodexExecutor, buildCodexRoutingHint } from "../../open-sse/executors/codex.ts";
import { DefaultExecutor } from "../../open-sse/executors/default.ts";
import { handleChatCore } from "../../open-sse/handlers/chatCore.ts";
import { getModelInfoCore, parseModel } from "../../open-sse/services/model.ts";
import { openaiToOpenAIResponsesRequest } from "../../open-sse/translator/request/openai-responses/toResponses.ts";
import {
  getDefaultReasoningEffort,
  getReasoningEffortValues,
  getReasoningVariantBaseModelId,
} from "../../src/lib/vscode/reasoningMetadata.ts";
import { getModelSpec } from "../../src/shared/constants/modelSpecs.ts";
import { getPricingForModel } from "../../src/shared/constants/pricing.ts";
import {
  computeCostFromPricing,
  getCodexFastCostMultiplier,
} from "../../src/lib/usage/costCalculator.ts";
import { resolveCodexGlobalFastServiceTier } from "../../src/lib/providers/codexFastTier.ts";

const MODEL = "gpt-6.2-sol";
const EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"];
const IDS = [MODEL, ...EFFORTS.map((effort) => `${MODEL}-${effort}`)];

test.after(async () => {
  const { resetDbInstance } = await import("../../src/lib/db/core.ts");
  resetDbInstance();
});

function transform(model: string, body: Record<string, unknown> = {}, providerSpecificData = {}) {
  return new CodexExecutor().transformRequest(model, { model, input: [], ...body }, true, {
    requestEndpointPath: "/responses",
    providerSpecificData,
  });
}

test("GPT-6.2 Sol exposes the usable Codex context and infers Codex for every effort alias", async () => {
  // The current Codex OAuth catalog reports max_context_window=872000 and
  // supports low/medium/high/xhigh/max/ultra, with low as its default.
  const models = getModelsByProviderId("codex");
  assert.deepEqual(
    models.filter((entry) => entry.id.startsWith(MODEL)).map((entry) => entry.id),
    IDS
  );
  for (const id of IDS) {
    const entry = models.find((candidate) => candidate.id === id);
    assert.equal(entry?.contextLength, 872000);
    assert.equal(entry?.maxInputTokens, 872000);
    assert.equal(entry?.toolCalling, true);
    assert.equal(entry?.supportsVision, true);
    assert.equal(entry?.supportsReasoning, true);
    assert.equal(getModelTargetFormat("cx", id), "openai-responses");
    assert.equal((await getModelInfoCore(id, {})).provider, "codex");
    assert.equal(getCodexUpstreamModel(id), MODEL);
    assert.equal(buildCodexRoutingHint(id, { accessToken: "test-token" }), `model=${MODEL}`);
  }
});

test("GPT-6.2 Sol aliases preserve their selected effort and use the base wire model", () => {
  for (const effort of EFFORTS) {
    const result = transform(`${MODEL}-${effort}`, {
      reasoning: { effort: "medium", summary: "detailed" },
    });
    assert.equal(result.model, MODEL);
    assert.equal(result.reasoning.effort, effort === "ultra" ? "max" : effort);
    assert.equal(result.reasoning.summary, "detailed");
  }
  assert.equal(transform(MODEL, { reasoning: { effort: "max" } }).reasoning.effort, "max");
});

test("GPT-6.2 Sol defaults to low and preserves explicit request and connection preferences", () => {
  assert.equal(transform(MODEL).reasoning.effort, "low");
  assert.equal(transform(MODEL, { reasoning_effort: "high" }).reasoning.effort, "high");
  assert.equal(
    transform(MODEL, {}, { requestDefaults: { reasoningEffort: "xhigh" } }).reasoning.effort,
    "xhigh"
  );
  assert.equal(transform("gpt-6-sol").reasoning.effort, "medium");
});

test("GPT-6.2 Sol translation keeps max effort and function tools on Responses", () => {
  for (const model of [MODEL, `cx/${MODEL}`, `codex/${MODEL}-max`]) {
    const result = openaiToOpenAIResponsesRequest(
      model,
      {
        model,
        messages: [{ role: "user", content: "test" }],
        reasoning_effort: "max",
        tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
      },
      true,
      {}
    );
    assert.equal(result.reasoning.effort, "max");
    assert.equal(result.tools[0].name, "lookup");
  }
});

test("GPT-6.2 Sol discovery exposes supported efforts without nested variant suffixes", () => {
  const model = { id: `cx/${MODEL}`, owned_by: "codex", capabilities: { reasoning: true } };
  assert.deepEqual(getReasoningEffortValues(model), EFFORTS);
  assert.equal(getDefaultReasoningEffort(model), "low");
  for (const effort of EFFORTS) {
    const id = `cx/${MODEL}-${effort}`;
    assert.equal(getReasoningVariantBaseModelId(id), `cx/${MODEL}`);
    assert.equal(getDefaultReasoningEffort({ ...model, id }), effort);
  }
});

test("GPT-6.2 Sol prices every Codex alias with cached input and enables Fast at 2x", () => {
  for (const id of IDS) {
    const pricing = getPricingForModel("cx", id);
    assert.equal(pricing?.input, 2);
    assert.equal(pricing?.cached, 0.1);
    assert.equal(pricing?.output, 10);
    assert.equal(pricing?.reasoning, 10);
    assert.equal(pricing?.cache_creation, undefined);
    for (const provider of ["cx", "codex"]) {
      assert.equal(getCodexFastCostMultiplier(provider, id, "priority"), 2);
      assert.equal(getCodexFastCostMultiplier(provider, id, "fast"), 2);
      assert.equal(getCodexFastCostMultiplier(provider, id, "default"), 1);
    }
  }
  assert.ok(
    resolveCodexGlobalFastServiceTier({
      codexServiceTier: { enabled: true },
    }).supportedModels.includes(MODEL)
  );
});

test("GPT-6.2 Sol cost counts cached input and reasoning-inclusive output once", () => {
  const tokens = { input: 100000, cacheRead: 50000, output: 2000, reasoning: 1000 };
  const pricing = getPricingForModel("cx", MODEL);
  for (const provider of ["cx", "codex"]) {
    for (const model of IDS) {
      const standard = computeCostFromPricing(pricing, tokens, { provider, model });
      assert.ok(Math.abs(standard - 0.125) < 1e-10, `${provider}/${model}: ${standard}`);
      const fast = computeCostFromPricing(pricing, tokens, {
        provider,
        model,
        serviceTier: "priority",
      });
      assert.ok(Math.abs(fast - 0.25) < 1e-10, `${provider}/${model} Fast: ${fast}`);
    }
  }
  const existing = computeCostFromPricing(pricing, tokens, { provider: "custom", model: MODEL });
  assert.ok(Math.abs(existing - 0.135) < 1e-10);
});

test("GPT-6.2 Sol Ultra retains parallel delegation while Responses Lite limits other efforts", async (t) => {
  const captured: Record<string, unknown>[] = [];
  const sse = [
    'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"fc_sol62","type":"function_call","call_id":"call_sol62","name":"lookup","arguments":"{}"}}\n\n',
    'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_sol62","status":"completed","output":[{"type":"function_call","call_id":"call_sol62","name":"lookup","arguments":"{}"}]}}\n\n',
  ].join("");
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    captured.push(JSON.parse(String(init.body)));
    return new Response(sse, { headers: { "content-type": "text/event-stream" } });
  });
  for (const effort of ["ultra", "high"]) {
    const model = `${MODEL}-${effort}`;
    const result = await new CodexExecutor().execute({
      model,
      stream: true,
      credentials: { accessToken: "test-token" },
      clientHeaders: { "X-OpenAI-Internal-Codex-Responses-Lite": "true" },
      body: {
        _nativeCodexPassthrough: true,
        model,
        input: [{ role: "user", content: "test" }],
        parallel_tool_calls: true,
        tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }],
      },
    });
    assert.equal(result.response.status, 200);
    assert.match(await result.response.text(), /call_sol62/);
    const sent = captured.at(-1)!;
    assert.equal(sent.model, MODEL);
    assert.equal(sent.parallel_tool_calls, effort === "ultra");
    assert.equal((sent.tools as { name: string }[])[0].name, "lookup");
  }
});

test("GPT-6.2 Sol OpenAI API fallback routes through Responses with unsupported sampling params and pricing", async () => {
  const api = getModelsByProviderId("openai").find((entry) => entry.id === MODEL);
  assert.ok(api, "openai catalog must expose gpt-6.2-sol");
  assert.equal(api.contextLength, 1050000);
  assert.equal(api.maxInputTokens, 922000);
  assert.equal(api.maxOutputTokens, 128000);
  assert.equal(api.toolCalling, true);
  assert.equal(api.supportsReasoning, true);
  assert.equal(api.supportsVision, true);
  assert.deepEqual(getUnsupportedParams("openai", MODEL), [
    "temperature",
    "top_p",
    "top_logprobs",
    "logprobs",
  ]);
  assert.equal(getModelSpec(`openai/${MODEL}`)?.contextWindow, 1050000);
  assert.equal(getModelTargetFormat("openai", MODEL), "openai-responses");
  assert.equal(
    new DefaultExecutor("openai").buildUrl(MODEL, false),
    "https://api.openai.com/v1/responses"
  );
  assert.equal(parseModel(`openai/${MODEL}`).provider, "openai");
  assert.equal((await getModelInfoCore(MODEL, { [MODEL]: `openai/${MODEL}` })).provider, "openai");

  const pricing = getPricingForModel("openai", MODEL);
  assert.deepEqual(pricing, {
    input: 2,
    output: 10,
    cached: 0.1,
    reasoning: 10,
    cache_creation: 2.5,
  });
});

test("DefaultExecutor strips parallel_tool_calls on openai when tools are absent or empty without mutating input", () => {
  const executor = new DefaultExecutor("openai");

  const emptyToolsBody = {
    model: MODEL,
    input: [{ role: "user", content: "hi" }],
    tools: [] as unknown[],
    parallel_tool_calls: true,
    stream: true,
  };
  const transformedEmpty = executor.transformRequest(
    MODEL,
    emptyToolsBody,
    true,
    null,
    "openai-responses",
    "openai-responses"
  ) as Record<string, unknown>;
  assert.equal("parallel_tool_calls" in transformedEmpty, false);
  assert.equal(emptyToolsBody.parallel_tool_calls, true, "caller body must not be mutated");

  const missingToolsBody = {
    model: MODEL,
    messages: [{ role: "user", content: "hi" }],
    parallel_tool_calls: false,
    stream: false,
  };
  const transformedMissing = executor.transformRequest(
    MODEL,
    missingToolsBody,
    false,
    null,
    "openai",
    "openai"
  ) as Record<string, unknown>;
  assert.equal("parallel_tool_calls" in transformedMissing, false);
  assert.equal(missingToolsBody.parallel_tool_calls, false, "caller body must not be mutated");

  const withToolsBody = {
    model: MODEL,
    input: [{ role: "user", content: "hi" }],
    tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }],
    parallel_tool_calls: false,
    stream: true,
  };
  const transformedWithTools = executor.transformRequest(
    MODEL,
    withToolsBody,
    true,
    null,
    "openai-responses",
    "openai-responses"
  ) as Record<string, unknown>;
  assert.equal(transformedWithTools.parallel_tool_calls, false);
});

test("handleChatCore routes openai/gpt-6.2-sol Chat Completions and Responses cleanly without temperature or empty-tools parallel_tool_calls", async (t) => {
  const captured: Array<{ url: string; body: Record<string, unknown> }> = [];
  t.mock.method(globalThis, "fetch", async (url: unknown, init: RequestInit) => {
    captured.push({ url: String(url), body: JSON.parse(String(init.body)) });
    return new Response(
      JSON.stringify({
        id: "resp_openai_62",
        object: "response",
        status: "completed",
        model: MODEL,
        output: [
          {
            type: "message",
            id: "msg_openai_62",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "ok" }],
          },
        ],
        usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  });

  // 1) Chat Completions with temperature: 0.5, reasoning_effort: high, tools, stream: false
  const chatResult = await handleChatCore({
    body: {
      model: MODEL,
      messages: [{ role: "user", content: "ping" }],
      temperature: 0.5,
      top_p: 0.9,
      reasoning_effort: "high",
      tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
      stream: false,
    },
    modelInfo: { provider: "openai", model: MODEL },
    credentials: { apiKey: "sk-test" },
    log: { debug() {}, info() {}, warn() {}, error() {} },
  });
  assert.equal(chatResult.success, true);
  assert.equal(captured[0].url, "https://api.openai.com/v1/responses");
  assert.equal("temperature" in captured[0].body, false);
  assert.equal("top_p" in captured[0].body, false);
  assert.equal((captured[0].body.reasoning as { effort?: string })?.effort, "high");
  assert.equal((captured[0].body.tools as Array<{ name?: string }>)[0]?.name, "lookup");

  // 2) Responses API with temperature: 0, tools: [], parallel_tool_calls: true
  const responsesResult = await handleChatCore({
    body: {
      model: MODEL,
      input: [{ role: "user", content: "ping" }],
      temperature: 0,
      tools: [],
      parallel_tool_calls: true,
      stream: false,
    },
    modelInfo: { provider: "openai", model: MODEL },
    credentials: { apiKey: "sk-test" },
    log: { debug() {}, info() {}, warn() {}, error() {} },
  });
  assert.equal(responsesResult.success, true);
  assert.equal(captured[1].url, "https://api.openai.com/v1/responses");
  assert.equal("temperature" in captured[1].body, false);
  assert.equal("parallel_tool_calls" in captured[1].body, false);
});
