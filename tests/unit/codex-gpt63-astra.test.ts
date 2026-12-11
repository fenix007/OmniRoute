import test from "node:test";
import assert from "node:assert/strict";
import {
  getModelsByProviderId,
  getModelTargetFormat,
} from "../../open-sse/config/providerModels.ts";
import { getCodexUpstreamModel } from "../../open-sse/config/codexModels.ts";
import { CodexExecutor, buildCodexRoutingHint } from "../../open-sse/executors/codex.ts";
import { getModelInfoCore } from "../../open-sse/services/model.ts";
import { openaiToOpenAIResponsesRequest } from "../../open-sse/translator/request/openai-responses/toResponses.ts";
import {
  getDefaultReasoningEffort,
  getReasoningEffortValues,
  getReasoningVariantBaseModelId,
} from "../../src/lib/vscode/reasoningMetadata.ts";
import { getModelSpec } from "../../src/shared/constants/modelSpecs.ts";
import { getPricingForModel } from "../../src/shared/constants/pricing.ts";
import { getCodexFastCostMultiplier } from "../../src/lib/usage/costCalculator.ts";
import { resolveCodexGlobalFastServiceTier } from "../../src/lib/providers/codexFastTier.ts";
import {
  getCodexClientVersion,
  getCodexDefaultHeaders,
} from "../../open-sse/config/codexClient.ts";

const MODEL = "gpt-6.3-astra";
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

test("GPT-6.3 Astra exposes the usable Codex context and infers Codex for every effort alias", async () => {
  const models = getModelsByProviderId("codex");
  assert.deepEqual(
    models.filter((entry) => entry.id.startsWith(MODEL)).map((entry) => entry.id),
    IDS
  );
  for (const id of IDS) {
    const entry = models.find((candidate) => candidate.id === id);
    assert.equal(entry?.contextLength, 872000);
    assert.equal(entry?.maxInputTokens, 872000);
    assert.equal(entry?.maxOutputTokens, 128000);
    assert.equal(entry?.toolCalling, true);
    assert.equal(entry?.supportsVision, true);
    assert.equal(entry?.supportsReasoning, true);
    assert.equal(getModelTargetFormat("cx", id), "openai-responses");
    assert.equal((await getModelInfoCore(id, {})).provider, "codex");
    assert.equal(getCodexUpstreamModel(id), MODEL);
    assert.equal(buildCodexRoutingHint(id, { accessToken: "test-token" }), `model=${MODEL}`);
  }
});

test("OpenAI API catalog exposes GPT-6.3 Astra at the public 1.05M window", () => {
  const model = getModelsByProviderId("openai").find((entry) => entry.id === MODEL);
  assert.ok(model, "openai must expose gpt-6.3-astra");
  assert.ok(model.unsupportedParams?.includes("temperature"));
  assert.equal(model.contextLength, 1050000);
  assert.equal(model.maxInputTokens, 922000);
  assert.equal(model.maxOutputTokens, 128000);
  assert.equal(model.supportsVision, true);

  const spec = getModelSpec(MODEL);
  assert.equal(spec?.contextWindow, 1050000);
  assert.equal(spec?.maxOutputTokens, 128000);
});

test("GPT-6.3 Astra aliases preserve effort, default to low, and pass through persistent", () => {
  for (const effort of EFFORTS) {
    const result = transform(`${MODEL}-${effort}`, {
      reasoning: { effort: "medium", summary: "detailed" },
    });
    assert.equal(result.model, MODEL);
    assert.equal(result.reasoning.effort, effort === "ultra" ? "max" : effort);
    assert.equal(result.reasoning.summary, "detailed");
  }
  assert.equal(transform(MODEL).reasoning.effort, "low");
  assert.equal(transform(MODEL, { reasoning: { effort: "max" } }).reasoning.effort, "max");
  assert.equal(
    transform(MODEL, { reasoning: { effort: "persistent" } }).reasoning.effort,
    "persistent"
  );
  assert.equal(
    transform(MODEL, {}, { requestDefaults: { reasoningEffort: "xhigh" } }).reasoning.effort,
    "xhigh"
  );
});

test("GPT-6.3 Astra translation keeps max effort and function tools on Responses", () => {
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

test("GPT-6.3 Astra discovery exposes supported efforts without nested variant suffixes", () => {
  const model = { id: `cx/${MODEL}`, owned_by: "codex", capabilities: { reasoning: true } };
  assert.deepEqual(getReasoningEffortValues(model), EFFORTS);
  assert.equal(getDefaultReasoningEffort(model), "low");
  for (const effort of EFFORTS) {
    const id = `cx/${MODEL}-${effort}`;
    assert.equal(getReasoningVariantBaseModelId(id), `cx/${MODEL}`);
    assert.equal(getDefaultReasoningEffort({ ...model, id }), effort);
  }
});

test("GPT-6.3 Astra pricing, Fast tier, and Codex 0.177.1 identity are wired", () => {
  assert.equal(getCodexClientVersion(), "0.177.1");
  assert.equal(getCodexDefaultHeaders().Version, "0.177.1");

  for (const id of IDS) {
    const pricing = getPricingForModel("cx", id);
    assert.equal(pricing?.input, 8);
    assert.equal(pricing?.cached, 0.4);
    assert.equal(pricing?.output, 40);
    assert.equal(pricing?.reasoning, 40);
    assert.equal(pricing?.cache_creation, 10);
    for (const provider of ["cx", "codex"]) {
      assert.equal(getCodexFastCostMultiplier(provider, id, "priority"), 2.5);
      assert.equal(getCodexFastCostMultiplier(provider, id, "fast"), 2.5);
      assert.equal(getCodexFastCostMultiplier(provider, id, "default"), 1);
    }
  }

  const apiPricing = getPricingForModel("openai", MODEL);
  assert.equal(apiPricing?.input, 8);
  assert.equal(apiPricing?.cached, 0.4);
  assert.equal(apiPricing?.output, 40);

  assert.ok(
    resolveCodexGlobalFastServiceTier({
      codexServiceTier: { enabled: true },
    }).supportedModels.includes(MODEL)
  );
});

test("GPT-6.3 Astra Ultra retains parallel delegation while Responses Lite limits other efforts", async (t) => {
  const captured: Record<string, unknown>[] = [];
  const sse = [
    'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"fc_astra63","type":"function_call","call_id":"call_astra63","name":"lookup","arguments":"{}"}}\n\n',
    'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_astra63","status":"completed","output":[{"type":"function_call","call_id":"call_astra63","name":"lookup","arguments":"{}"}]}}\n\n',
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
    assert.match(await result.response.text(), /call_astra63/);
    const sent = captured.at(-1)!;
    assert.equal(sent.model, MODEL);
    assert.equal(sent.parallel_tool_calls, effort === "ultra");
    assert.equal((sent.tools as { name: string }[])[0].name, "lookup");
  }
});
