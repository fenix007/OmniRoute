import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-t13b-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../src/lib/db/core.ts");
const codexClient = await import("../../src/shared/constants/codexClient.ts");
const claudeClient = await import("../../src/shared/constants/claudeCodeClient.ts");
const kiroIdentity = await import("../../open-sse/shared/kiroIdentity.ts");
const audioRegistry = await import("../../open-sse/config/audioRegistry.ts");
const audioSpeech = await import("../../open-sse/handlers/audioSpeech.ts");
const audioTranscription = await import("../../open-sse/handlers/audioTranscription.ts");
const saluteMod = await import("../../open-sse/handlers/saluteSpeechTranscription.ts");
const liveSttSession = await import("../../src/lib/liveStt/session.ts");
const audioValidators = await import("../../src/lib/providers/validation/audioMiscProviders.ts");
const providerSchemas = await import("../../src/shared/validation/schemas/provider.ts");
const kiroResponseFormat = await import(
  "../../open-sse/translator/request/openai-to-kiro/responseFormat.ts"
);
const kiroTranslator = await import("../../open-sse/translator/request/openai-to-kiro.ts");
const kiroJsonFence = await import("../../open-sse/executors/kiro/jsonFence.ts");
const kiroSanitizer = await import("../../open-sse/utils/kiroSanitizer.ts");
const kiroRpm = await import("../../open-sse/services/kiroRateLimitCooldown.ts");
const pplxProtocol = await import("../../open-sse/executors/perplexity-web/protocol.ts");
const pplxQuotaFetcher = await import("../../open-sse/services/perplexityQuotaFetcher.ts");
const pplxQuotaRouting = await import("../../src/sse/services/perplexityQuotaRouting.ts");
const pplxTls = await import("../../open-sse/services/perplexityTlsClient.ts");
const opencodeExec = await import("../../open-sse/executors/opencode.ts");
const modelService = await import("../../src/sse/services/model.ts");
const aiSdkCompat = await import("../../open-sse/utils/aiSdkCompat.ts");
const accountFallback = await import("../../open-sse/services/accountFallback.ts");
const callLogEffort = await import("../../open-sse/utils/callLogEffort.ts");
const callLogs = await import("../../src/lib/usage/callLogs.ts");

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// ── 1. Server-controlled client identity pins ──

test("T1.3b: client identity pins match Codex 0.180.0, Claude Code 2.1.358, and Kiro IDE 1.7.76", () => {
  assert.equal(codexClient.DEFAULT_CODEX_CLIENT_VERSION, "0.180.0");
  assert.equal(claudeClient.CLAUDE_CODE_CLIENT_VERSION, "2.1.358");
  assert.equal(kiroIdentity.KIRO_IDE_VERSION_PIN, "1.7.76");
  assert.equal(kiroIdentity.getKiroIdeVersion(), "1.7.76");
});

// ── 2. SaluteSpeech STT (batch + isolated live signing secret) & Inference.sh OmniVoice TTS ──

test("T1.3b: SaluteSpeech batch gRPC transcription and live STT secret isolation work", async () => {
  assert.equal(audioRegistry.getTranscriptionProvider("salutespeech")?.format, "salutespeech-grpc");
  assert.equal(audioRegistry.getSpeechProvider("inference-sh")?.format, "inference-sh-omnivoice");

  // Schema requires clientId for salutespeech
  const invalid = providerSchemas.validateProviderApiKeySchema.safeParse({
    provider: "salutespeech",
    apiKey: "secret",
  });
  assert.equal(invalid.success, false);

  // Live STT signing secret must NOT fall back to JWT_SECRET
  const prevJwt = process.env.JWT_SECRET;
  const prevLive = process.env.LIVE_STT_TOKEN_SECRET;
  try {
    process.env.JWT_SECRET = "should-not-be-used-for-live-stt";
    delete process.env.LIVE_STT_TOKEN_SECRET;
    await assert.rejects(
      () =>
        liveSttSession.createLiveSttSession({
          apiKeyId: "k1",
          connectionId: "c1",
          origin: "https://example.com",
          language: "ru-RU",
          model: "general",
        }),
      /Live STT session signing secret is not configured/
    );

    process.env.LIVE_STT_TOKEN_SECRET = "isolated-live-stt-secret-32-chars-minimum";
    const created = await liveSttSession.createLiveSttSession({
      apiKeyId: "k1",
      connectionId: "c1",
      origin: "https://example.com",
      language: "ru-RU",
      model: "general",
    });
    const verified = await liveSttSession.consumeLiveSttSession(
      created.token,
      "https://example.com"
    );
    assert.equal(verified.connectionId, "c1");
    // Single-use JTI prevents replay
    await assert.rejects(
      () => liveSttSession.consumeLiveSttSession(created.token, "https://example.com"),
      /unavailable/
    );
  } finally {
    if (prevJwt === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevJwt;
    if (prevLive === undefined) delete process.env.LIVE_STT_TOKEN_SECRET;
    else process.env.LIVE_STT_TOKEN_SECRET = prevLive;
  }

  // Batch gRPC transcription via mocked fetch + gRPC client
  let receivedOptions: unknown = null;
  saluteMod.setSaluteSpeechTranscriptionDependenciesForTests({
    fetch: (async () =>
      new Response(JSON.stringify({ access_token: "salute-tok-1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch,
    createClient: () => ({
      Recognize: () => {
        const listeners: Record<string, Array<(...args: unknown[]) => void>> = {};
        const call = {
          write: (msg: { options?: unknown }) => {
            if (msg.options) receivedOptions = msg.options;
            return true;
          },
          end: () => {
            for (const fn of listeners.data ?? []) {
              fn({ transcription: { eou: true, results: [{ normalized_text: "Привет мир" }] } });
            }
            for (const fn of listeners.end ?? []) fn();
          },
          cancel: () => {},
          on: (ev: string, fn: (...args: unknown[]) => void) => {
            (listeners[ev] ||= []).push(fn);
            return call;
          },
        };
        return call as never;
      },
      close: () => {},
    }),
  });
  try {
    const formData = new FormData();
    formData.set("model", "salutespeech/general");
    formData.set("language", "ru-RU");
    const file = new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/mpeg" });
    formData.set("file", file, "test.mp3");
    const resp = await audioTranscription.handleAudioTranscription({
      formData,
      credentials: { apiKey: "client-sec", providerSpecificData: { clientId: "client-id" } },
    });
    assert.equal(resp.status, 200);
    const json = await resp.json();
    assert.equal(json.text, "Привет мир");
    assert.ok(receivedOptions);
  } finally {
    saluteMod.setSaluteSpeechTranscriptionDependenciesForTests(null);
  }
});

test("T1.3b: Inference.sh OmniVoice validator and registry entry are active", async () => {
  assert.equal(typeof audioValidators.validateInferenceShProvider, "function");
  assert.equal(typeof audioValidators.validateSaluteSpeechProvider, "function");
  assert.equal(typeof audioSpeech.handleAudioSpeech, "function");
  const entry = audioRegistry.getSpeechProvider("inference-sh");
  assert.equal(entry?.models[0]?.id, "omnivoice@0yb22kbj");
});

// ── 3. Kiro JSON contract + code-fence stripping + schema keywords + 429 RPM backoff ──

test("T1.3b: Kiro response_format contract, SSE JSON fence stripper, schema keyword preservation, and 429 RPM backoff", async () => {
  const payload = kiroTranslator.buildKiroPayload(
    "claude-sonnet-4.5",
    {
      messages: [{ role: "user", content: "Return result" }],
      response_format: {
        type: "json_schema",
        json_schema: {
          schema: { type: "object", properties: { score: { type: "number" } }, required: ["score"] },
        },
      },
    },
    true,
    {}
  );
  assert.equal(kiroJsonFence.kiroPayloadWantsJsonOnly(payload), true);
  assert.ok(
    payload.conversationState.currentMessage.userInputMessage.content.includes(
      kiroResponseFormat.KIRO_JSON_CONTRACT_MARKER
    )
  );

  // Strip ```json ... ``` fence from SSE deltas
  const enc = new TextEncoder();
  const sseIn = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(
        enc.encode(
          'data: {"id":"1","model":"kr","choices":[{"index":0,"delta":{"content":"```json\\n{\\"score\\":"},"finish_reason":null}]}\n\n'
        )
      );
      ctrl.enqueue(
        enc.encode(
          'data: {"id":"1","model":"kr","choices":[{"index":0,"delta":{"content":"42}\\n```"},"finish_reason":null}]}\n\n'
        )
      );
      ctrl.enqueue(
        enc.encode(
          'data: {"id":"1","model":"kr","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'
        )
      );
      ctrl.enqueue(enc.encode("data: [DONE]\n\n"));
      ctrl.close();
    },
  });
  const strippedText = await new Response(kiroJsonFence.stripJsonFenceFromSse(sseIn)).text();
  const contentParts = strippedText
    .split("\n")
    .filter((l) => l.startsWith("data: {"))
    .map((l) => JSON.parse(l.slice(6)).choices?.[0]?.delta?.content ?? "")
    .join("");
  assert.deepEqual(JSON.parse(contentParts), { score: 42 });

  // Schema property names matching JSON-Schema keywords survive kiroSanitizer
  const sanitized = kiroSanitizer.sanitizeKiroTools([
    {
      function: {
        name: "my_tool",
        parameters: {
          type: "object",
          additionalProperties: false,
          properties: {
            if: { type: "string" },
            $ref: { type: "string" },
          },
          required: ["if"],
        },
      },
    },
  ]);
  const props = (
    sanitized.tools[0] as { function: { parameters: { properties: Record<string, unknown> } } }
  ).function.parameters.properties;
  assert.ok("if" in props && "$ref" in props);

  // Kiro 429 RPM sliding-window escalation: 15s -> 30s -> 60s -> 120s with 2s burst dedup
  kiroRpm.resetKiroRateLimitCooldowns();
  const t0 = 1_000_000;
  assert.equal(kiroRpm.recordKiroRateLimitCooldownMs("kiro", "k1", 429, "ThrottlingException", { nowMs: t0 }), 15_000);
  // Burst within 2s stays at 15s
  assert.equal(kiroRpm.recordKiroRateLimitCooldownMs("kr", "k1", 429, "ThrottlingException", { nowMs: t0 + 500 }), 15_000);
  // Later repeat 429s advance 30s -> 60s -> 120s
  assert.equal(kiroRpm.recordKiroRateLimitCooldownMs("kiro", "k1", 429, "ThrottlingException", { nowMs: t0 + 5_000 }), 30_000);
  assert.equal(kiroRpm.recordKiroRateLimitCooldownMs("kiro", "k1", 429, "ThrottlingException", { nowMs: t0 + 10_000 }), 60_000);
  assert.equal(kiroRpm.recordKiroRateLimitCooldownMs("kiro", "k1", 429, "ThrottlingException", { nowMs: t0 + 15_000 }), 120_000);
  // Quota exhaustion excluded
  assert.equal(kiroRpm.recordKiroRateLimitCooldownMs("kiro", "k2", 429, "monthly usage limit reached", { nowMs: t0 }), 0);
});

// ── 4. Confirmed Cat C deltas (Perplexity, OpenCode Go, Codex gpt-5.5, stream default, Antigravity TOS) ──

test("T1.3b: Perplexity Deep Research, fraud_authwall detection, and quota-aware routing work", async () => {
  assert.deepEqual(pplxProtocol.MODEL_MAP["pplx-deep-research"], [
    pplxProtocol.RESEARCH_MODE,
    "pplx_alpha",
  ]);
  assert.equal(pplxProtocol.isSignInUpsell({ name: "fraud_authwall_upsell" }), true);
  assert.equal(pplxProtocol.isSignInUpsell({ upsell_type: "LOGIN" }), true);
  assert.equal(pplxProtocol.isSignInUpsell({ name: "advanced_models_quota_low" }), false);

  assert.equal(pplxQuotaRouting.getPerplexityQuotaCounter("perplexity-web/pplx-deep-research"), "research");
  assert.equal(pplxQuotaRouting.getPerplexityQuotaCounter("pplx-web/pplx-sonnet"), "pro");

  pplxQuotaFetcher.__resetPerplexityRateLimitCacheForTesting();
  pplxTls.__setTlsFetchOverrideForTesting(async (_url, opts) => {
    const cookie = String((opts?.headers as Record<string, string>)?.Cookie ?? "");
    const research = cookie.includes("tok-rich") ? 5 : 0;
    return {
      status: 200,
      headers: new Headers(),
      text: JSON.stringify({ remaining_pro: 100, remaining_research: research }),
      body: null,
    };
  });
  try {
    const filtered = await pplxQuotaRouting.filterPerplexityConnectionsByQuota(
      [
        { id: "pplx-empty", apiKey: "tok-empty" },
        { id: "pplx-rich", apiKey: "tok-rich" },
      ],
      "pplx-deep-research"
    );
    assert.deepEqual(
      filtered?.eligible.map((c) => c.id),
      ["pplx-rich"]
    );
    assert.deepEqual(
      filtered?.exhausted.map((c) => c.id),
      ["pplx-empty"]
    );
  } finally {
    pplxTls.__setTlsFetchOverrideForTesting(null);
    pplxQuotaFetcher.__resetPerplexityRateLimitCacheForTesting();
  }
});

test("T1.3b: OpenCode Go GPT temperature strip, Codex gpt-5.5 forward, OMNIROUTE_STREAM_DEFAULT_MODE, and Antigravity TOS_VIOLATION_CONTACT_SUPPORT", async () => {
  // OpenCode Go GPT Responses temperature strip
  const opencode = new opencodeExec.OpencodeExecutor("opencode-go");
  opencode._requestFormat = "openai-responses";
  const transformed = opencode.transformRequest(
    "gpt-5.4",
    { model: "gpt-5.4", temperature: 0.7, top_p: 0.9, input: "hi" },
    true,
    {}
  ) as Record<string, unknown>;
  assert.equal("temperature" in transformed, false);
  assert.equal(transformed.top_p, 0.9);

  // Codex legacy gpt-5.5 forward (used by prod bdm-combo)
  const resolved55 = await modelService.getModelInfo("codex/gpt-5.5-high");
  assert.equal(resolved55.provider, "codex");
  assert.equal(resolved55.model, "gpt-6.1-sol-high");

  // OMNIROUTE_STREAM_DEFAULT_MODE=json
  const prevStreamMode = process.env.OMNIROUTE_STREAM_DEFAULT_MODE;
  try {
    process.env.OMNIROUTE_STREAM_DEFAULT_MODE = "json";
    assert.equal(aiSdkCompat.normalizeStreamDefaultMode("legacy"), "json");
    assert.equal(aiSdkCompat.resolveStreamFlag(undefined, "*/*", "openai", { streamDefaultMode: "legacy" }), false);
    assert.equal(aiSdkCompat.resolveStreamFlag(true, "*/*", "openai", { streamDefaultMode: "legacy" }), true);
    assert.equal(aiSdkCompat.resolveStreamFlag(undefined, "text/event-stream", "openai", { streamDefaultMode: "legacy" }), true);
  } finally {
    if (prevStreamMode === undefined) delete process.env.OMNIROUTE_STREAM_DEFAULT_MODE;
    else process.env.OMNIROUTE_STREAM_DEFAULT_MODE = prevStreamMode;
  }

  // Antigravity TOS_VIOLATION_CONTACT_SUPPORT classified as account deactivated
  assert.equal(
    accountFallback.isAccountDeactivated(
      JSON.stringify({
        error: {
          code: 403,
          details: [
            {
              "@type": "type.googleapis.com/google.rpc.ErrorInfo",
              reason: "TOS_VIOLATION_CONTACT_SUPPORT",
              domain: "cloudcode-pa.googleapis.com",
            },
          ],
        },
      })
    ),
    true
  );
});

// ── 5. callLogEffort + ai-router lib/omniroute-call-log-sync.ts schema compatibility fixture ──

test("T1.3b: callLogEffort persists safe effort summaries and call-log rows match ai-router sync contract", async () => {
  assert.equal(callLogEffort.bodyEffort({ reasoning: { effort: "xhigh" } }), "xhigh");
  assert.equal(callLogEffort.bodyEffort({ reasoning_effort: "invalid_secret" }), undefined);

  await callLogs.saveCallLog({
    id: "log-t13b-compat-1",
    method: "POST",
    path: "/v1/responses",
    status: 200,
    model: "gpt-5.4",
    requestedModel: "codex/gpt-5.4",
    provider: "codex",
    connectionId: "conn-t13b-1",
    duration: 420,
    tokens: { input: 100, output: 50, cacheRead: 20 },
    requestedEffort: "high",
    sentEffort: "high",
    apiKeyId: "key-1",
    apiKeyName: "prod-key",
    requestBody: { model: "gpt-5.4", input: "hello" },
    responseBody: { id: "resp_1", status: "completed" },
  });

  const rows = await callLogs.getCallLogs({ limit: 10 });
  const row = rows.find((r: Record<string, unknown>) => r.id === "log-t13b-compat-1") as
    | Record<string, unknown>
    | undefined;
  assert.ok(row, "persisted call log must be readable by summary query");
  // Fields required by ai-router/lib/omniroute-call-log-sync.ts
  assert.equal(typeof row.id, "string");
  assert.equal(typeof row.timestamp, "string");
  assert.equal(row.status, 200);
  assert.equal(row.provider, "codex");
  assert.equal(row.model, "gpt-5.4");
  assert.equal(row.connectionId, "conn-t13b-1");
  assert.equal(row.apiKeyId, "key-1");
  assert.equal(row.requestedEffort, "high");
  assert.equal(row.sentEffort, "high");
  assert.equal(row.reasoningEffort, "high");
  assert.equal((row.tokens as Record<string, unknown>).in, 100);
  assert.equal((row.tokens as Record<string, unknown>).out, 50);
});
