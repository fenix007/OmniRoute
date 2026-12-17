import test from "node:test";
import assert from "node:assert/strict";
import v8 from "node:v8";
import { createChatPipelineHarness } from "../integration/_chatPipelineHarness.ts";

// Keep chatCore's heap guard out of the way for non-admission tests; admission tests
// inject heap pressure directly via process.memoryUsage or large content-length.
process.env.HEAP_PRESSURE_THRESHOLD_MB = "4096";

const harness = await createChatPipelineHarness("memory-leak-overflow-admission");
harness.BaseExecutor.RETRY_CONFIG.delayMs = 0;
const { getCircuitBreaker } = await import("../../src/shared/utils/circuitBreaker.ts");
const { checkPipelineGates } = await import("../../src/sse/handlers/chatHelpers.ts");
const { createStreamController } = await import("../../open-sse/utils/streamHandler.ts");
const { executeWithUpstreamStartTimeout } =
  await import("../../open-sse/handlers/chatCore/upstreamTimeouts.ts");
const { createPreparedRequestLogger, runWithCapture } =
  await import("../../open-sse/utils/providerRequestLogging.ts");
const { isHttp400ContextOverflow } =
  await import("../../open-sse/utils/contextOverflowPatterns.ts");
const { markAccountUnavailable } = await import("../../src/sse/services/auth.ts");
const { getProviderConnectionById } = await import("../../src/lib/db/providers.ts");
const { withInjectionGuard } = await import("../../src/middleware/promptInjectionGuard.ts");
const { POST: responsesPost } = await import("../../src/app/api/v1/responses/route.ts");
const { POST: messagesPost } = await import("../../src/app/api/v1/messages/route.ts");
const { mergeAbortSignals } = await import("../../open-sse/executors/base.ts");

const HAS_GC = typeof (globalThis as { gc?: () => void }).gc === "function";

test.after(() => harness.cleanup());

// ─── 1. CircuitBreaker module-level callbacks (no per-request closure leak) ──

test("CircuitBreaker keeps stable module-level callbacks across handleChat requests", async () => {
  await harness.resetStorage();
  await harness.seedConnection("openai", { name: "breaker-cb-1" });
  globalThis.fetch = async () => harness.buildOpenAIResponse("ok-1");

  const r1 = await harness.handleChat(
    harness.buildRequest({
      body: { model: "openai/gpt-4.1", stream: false, messages: [{ role: "user", content: "hi" }] },
    })
  );
  assert.equal(r1.status, 200);
  const breaker = getCircuitBreaker("openai");
  const firstOnStateChange = breaker.onStateChange;
  const firstIsFailure = breaker.isFailure;
  assert.equal(typeof firstOnStateChange, "function");
  assert.equal(typeof firstIsFailure, "function");

  const r2 = await harness.handleChat(
    harness.buildRequest({
      body: {
        model: "openai/gpt-4.1",
        stream: false,
        messages: [{ role: "user", content: "second" }],
      },
    })
  );
  assert.equal(r2.status, 200);
  assert.equal(
    breaker.onStateChange,
    firstOnStateChange,
    "onStateChange must be a module-level function, never a per-request closure"
  );
  assert.equal(
    breaker.isFailure,
    firstIsFailure,
    "isFailure must be a module-level function, never a per-request closure"
  );

  // checkPipelineGates (chatHelpers.ts) must also use stable module-level callbacks.
  await checkPipelineGates("openai", "gpt-4.1");
  const helperOnStateChange = breaker.onStateChange;
  const helperIsFailure = breaker.isFailure;
  await checkPipelineGates("openai", "gpt-4.1");
  assert.equal(breaker.onStateChange, helperOnStateChange);
  assert.equal(breaker.isFailure, helperIsFailure);
});

// ─── 2. StreamController cleanup & AbortSignal listener detachment ───────────

test("createStreamController.cleanup detaches abort listeners without triggering disconnect", () => {
  const clientController = new AbortController();
  const upstreamController = new AbortController();
  let disconnected = false;

  const streamController = createStreamController({
    clientAbortSignal: clientController.signal,
    upstreamAbortSignal: upstreamController.signal,
    onDisconnect: () => {
      disconnected = true;
    },
    provider: "codex",
    model: "gpt-6-luna",
  });

  streamController.cleanup();
  clientController.abort("later-client-close");
  upstreamController.abort("later-timeout");

  assert.equal(disconnected, false, "cleanup must detach client abort listener");
  assert.equal(streamController.signal.aborted, false, "cleanup must not abort stream signal");
  assert.equal(streamController.isConnected(), true);
});

test("handleChat detaches all AbortSignal listeners on error retries and non-streaming 200", async () => {
  for (const upstreamStatus of [503, 200]) {
    await harness.resetStorage();
    for (let i = 0; i < 4; i++) {
      await harness.seedConnection("openai", { name: `listener-acc-${upstreamStatus}-${i}` });
    }
    await harness.combosDb.createCombo({
      name: `listener-combo-${upstreamStatus}`,
      strategy: "priority",
      models: ["openai/gpt-4.1"],
      config: { maxRetries: 0, fallbackDelayMs: 0 },
    });

    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      if (upstreamStatus === 200) return harness.buildOpenAIResponse("ok");
      return new Response(JSON.stringify({ error: { message: "temporary overload" } }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      });
    };

    const ac = new AbortController();
    const req = new Request("http://localhost:20128/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: ac.signal,
      body: JSON.stringify({
        model: `listener-combo-${upstreamStatus}`,
        stream: false,
        messages: [{ role: "user", content: "hello" }],
      }),
    });

    let totalAdded = 0;
    let activeListeners = 0;
    const origAdd = req.signal.addEventListener.bind(req.signal);
    const origRemove = req.signal.removeEventListener.bind(req.signal);
    req.signal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => {
      if (args[0] === "abort") {
        totalAdded++;
        activeListeners++;
      }
      return origAdd(...args);
    }) as AbortSignal["addEventListener"];
    req.signal.removeEventListener = ((...args: Parameters<AbortSignal["removeEventListener"]>) => {
      if (args[0] === "abort") activeListeners--;
      return origRemove(...args);
    }) as AbortSignal["removeEventListener"];

    const res = await harness.handleChat(req);
    await res.text();
    assert.ok(
      upstreamStatus === 200 ? fetchCalls === 1 : fetchCalls >= 4,
      `expected upstream calls for status ${upstreamStatus}, got ${fetchCalls}`
    );
    assert.ok(
      totalAdded >= 1,
      `expected abort listeners to be attached on status=${upstreamStatus}`
    );
    assert.equal(
      activeListeners,
      0,
      `expected 0 leaked abort listeners on status=${upstreamStatus}, found ${activeListeners}`
    );
  }
});

test("handleChat streaming 200 retains abort listener during stream and detaches on completion", async () => {
  await harness.resetStorage();
  await harness.seedConnection("openai", { name: "stream-listener-acc" });
  const encoder = new TextEncoder();
  let finishStream!: () => void;
  globalThis.fetch = async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const firstChunk = `data: ${JSON.stringify({
          id: "chatcmpl_stream_1",
          object: "chat.completion.chunk",
          model: "gpt-4.1",
          choices: [
            { index: 0, delta: { role: "assistant", content: "hello" }, finish_reason: null },
          ],
        })}\n\n`;
        controller.enqueue(encoder.encode(firstChunk));
        finishStream = () => {
          const lastChunk = `data: ${JSON.stringify({
            id: "chatcmpl_stream_1",
            object: "chat.completion.chunk",
            model: "gpt-4.1",
            choices: [{ index: 0, delta: { content: " world" }, finish_reason: "stop" }],
          })}\n\ndata: [DONE]\n\n`;
          controller.enqueue(encoder.encode(lastChunk));
          controller.close();
        };
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
  };

  const ac = new AbortController();
  const req = new Request("http://localhost:20128/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: ac.signal,
    body: JSON.stringify({
      model: "openai/gpt-4.1",
      stream: true,
      messages: [{ role: "user", content: "stream me" }],
    }),
  });

  let activeListeners = 0;
  const origAdd = req.signal.addEventListener.bind(req.signal);
  const origRemove = req.signal.removeEventListener.bind(req.signal);
  req.signal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => {
    if (args[0] === "abort") activeListeners++;
    return origAdd(...args);
  }) as AbortSignal["addEventListener"];
  req.signal.removeEventListener = ((...args: Parameters<AbortSignal["removeEventListener"]>) => {
    if (args[0] === "abort") activeListeners--;
    return origRemove(...args);
  }) as AbortSignal["removeEventListener"];

  const res = await harness.handleChat(req);
  assert.equal(res.status, 200);
  assert.ok(activeListeners >= 1, "streaming response must keep disconnect listener while open");
  finishStream();
  await res.text();
  assert.equal(activeListeners, 0, "streaming completion must detach disconnect listener");
});

test("executeWithUpstreamStartTimeout detaches all abort listeners on normal resolution", async () => {
  const ac = new AbortController();
  let activeListeners = 0;
  const origAdd = ac.signal.addEventListener.bind(ac.signal);
  const origRemove = ac.signal.removeEventListener.bind(ac.signal);
  ac.signal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => {
    if (args[0] === "abort") activeListeners++;
    return origAdd(...args);
  }) as AbortSignal["addEventListener"];
  ac.signal.removeEventListener = ((...args: Parameters<AbortSignal["removeEventListener"]>) => {
    if (args[0] === "abort") activeListeners--;
    return origRemove(...args);
  }) as AbortSignal["removeEventListener"];

  const result = await executeWithUpstreamStartTimeout({
    executor: { getTimeoutMs: () => 5000 },
    provider: "openai",
    model: "gpt-4.1",
    signal: ac.signal,
    execute: async () => "ok",
  });

  assert.equal(result, "ok");
  assert.equal(
    activeListeners,
    0,
    "executeWithUpstreamStartTimeout must detach all abort listeners"
  );
});

test("mergeAbortSignals does not attach permanent listeners to long-lived parent signal", () => {
  const parent = new AbortController();
  let listenerDelta = 0;
  const origAdd = parent.signal.addEventListener.bind(parent.signal);
  parent.signal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => {
    listenerDelta++;
    return origAdd(...args);
  }) as AbortSignal["addEventListener"];

  const child = new AbortController();
  const merged = mergeAbortSignals(parent.signal, child.signal);
  assert.equal(merged.aborted, false);
  child.abort("timeout");
  assert.equal(merged.aborted, true);
  assert.equal(
    listenerDelta,
    0,
    "AbortSignal.any should combine signals without attaching JS listeners to parent"
  );
});

// ─── 3. Prepared request logger hash dedup & release ─────────────────────────

test("createPreparedRequestLogger deduplicates by hash without retaining raw bodyString and releases body", async () => {
  const origFetch = globalThis.fetch;
  const loggedBodies: unknown[] = [];
  const capture = createPreparedRequestLogger(
    {
      logTargetRequest: (_url, _headers, body) => {
        loggedBodies.push(body);
      },
    },
    { id: null, model: "gpt-6-luna", provider: "codex", connectionId: null }
  );

  const url = "https://provider.example/v1/responses";
  const bodyA = { model: "gpt-6-luna", input: "AAAA" };
  const bodyB = { model: "gpt-6-luna", input: "BBBB" }; // same length, different hash
  const strA = JSON.stringify(bodyA);
  const strB = JSON.stringify(bodyB);

  globalThis.fetch = async () =>
    new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

  try {
    await runWithCapture(capture, async () => {
      await capture.capture({ url, headers: {}, body: bodyA, bodyString: strA });
      // Identical fetch is deduplicated via hash
      await fetch(url, { method: "POST", body: strA });
      assert.equal(loggedBodies.length, 1);

      // Same-length different body is NOT deduplicated
      await fetch(url, { method: "POST", body: strB });
      assert.equal(loggedBodies.length, 2);
    });

    capture.attemptLatency?.({
      connectionId: "c1",
      transport: "http",
      model: "gpt-6-luna",
      startedAt: 100,
      firstUsefulMs: 25,
      outcome: "completed",
    } as Parameters<NonNullable<typeof capture.attemptLatency>>[0]);

    assert.deepEqual(capture.body({ fallback: true }), bodyB);
    capture.release?.();
    assert.deepEqual(
      capture.body({ fallback: true }),
      { fallback: true },
      "release() must drop retained latest body reference"
    );
    assert.equal(
      capture.latestAttemptLatency?.()?.firstUsefulMs,
      25,
      "release() must preserve attempt latency telemetry"
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ─── 4. HTTP 400 context-window overflow skips account rotation ──────────────

test("isHttp400ContextOverflow matches overflow 400s and excludes non-400, rate-limit, auth, and generic 400", () => {
  assert.equal(
    isHttp400ContextOverflow(
      400,
      "Your input exceeds the context window of this model. Please adjust your input and try again."
    ),
    true
  );
  assert.equal(isHttp400ContextOverflow(400, "", "context_length_exceeded"), true);
  assert.equal(isHttp400ContextOverflow(400, "prompt is too long: 350000 tokens"), true);

  // Non-400 must not match
  assert.equal(isHttp400ContextOverflow(429, "Your input exceeds the context window"), false);
  assert.equal(isHttp400ContextOverflow(500, "Your input exceeds the context window"), false);

  // Rate-limit / quota / auth precedence
  assert.equal(
    isHttp400ContextOverflow(400, "Rate limit exceeded: token limit reached per minute"),
    false
  );
  assert.equal(isHttp400ContextOverflow(400, "Insufficient quota for this token limit"), false);
  assert.equal(
    isHttp400ContextOverflow(400, "Invalid API key provided for context window request"),
    false
  );

  // Generic malformed 400 must not match
  assert.equal(
    isHttp400ContextOverflow(400, "Invalid message format: the request body is malformed"),
    false
  );
  assert.equal(isHttp400ContextOverflow(400, ""), false);
});

test("markAccountUnavailable skips cooldown and account rotation on HTTP 400 context overflow", async () => {
  await harness.resetStorage();
  const conn = await harness.seedConnection("codex", {
    name: "codex-overflow-1",
    authType: "oauth",
    accessToken: "tok-1",
  });

  const decision = await markAccountUnavailable(
    conn.id,
    400,
    "Your input exceeds the context window of this model. Please adjust your input and try again.",
    "codex",
    "gpt-6-luna"
  );

  assert.equal(decision.shouldFallback, false);
  assert.equal(decision.cooldownMs, 0);
  assert.equal(decision.reason, "context_overflow");

  const after = await getProviderConnectionById(conn.id);
  assert.ok(!after.rateLimitedUntil, "overflow 400 must not cool down the connection");
  assert.notEqual(after.testStatus, "unavailable");
});

test("combo advances to next model after 1 account on HTTP 400 context overflow instead of looping all accounts", async () => {
  await harness.resetStorage();
  const codexIds: string[] = [];
  for (let i = 0; i < 5; i++) {
    const conn = await harness.seedConnection("codex", {
      name: `codex-pool-${i}`,
      authType: "oauth",
      accessToken: `tok-${i}`,
    });
    codexIds.push(conn.id);
  }
  await harness.seedConnection("openai", { name: "openai-fallback" });

  await harness.combosDb.createCombo({
    name: "overflow-advance-combo",
    strategy: "priority",
    models: ["codex/gpt-6-luna", "openai/gpt-4.1"],
    config: { maxRetries: 1, fallbackDelayMs: 0 },
  });

  let codexCalls = 0;
  let openaiCalls = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("chatgpt.com") || u.includes("codex")) {
      codexCalls++;
      return new Response(
        JSON.stringify({
          detail:
            "Your input exceeds the context window of this model. Please adjust your input and try again.",
        }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      );
    }
    openaiCalls++;
    return harness.buildOpenAIResponse("fallback-ok");
  };

  const res = await harness.handleChat(
    harness.buildRequest({
      body: {
        model: "overflow-advance-combo",
        stream: false,
        messages: [{ role: "user", content: "very long prompt" }],
      },
    })
  );

  assert.equal(res.status, 200);
  assert.equal(codexCalls, 1, "must try only 1 Codex account before advancing combo target");
  assert.equal(openaiCalls, 1, "combo must advance to fallback model with larger context");

  for (const id of codexIds) {
    const conn = await getProviderConnectionById(id);
    assert.ok(!conn.rateLimitedUntil, `codex account ${id} must remain uncooled`);
  }
});

// ─── 5. Admission guard on /v1/responses and /v1/messages ────────────────────

test("withInjectionGuard({ admissionGuard: true }) sheds large bodies BEFORE request.clone()/json()", async () => {
  let handlerCalls = 0;
  const wrapped = withInjectionGuard(
    async () => {
      handlerCalls++;
      return new Response("ok");
    },
    { admissionGuard: true }
  );

  const heapLimit = v8.getHeapStatistics().heap_size_limit;
  const origMemoryUsage = process.memoryUsage;
  process.memoryUsage = Object.assign(
    () => ({ ...origMemoryUsage(), heapUsed: Math.ceil(heapLimit * 0.85) }),
    origMemoryUsage
  );

  try {
    let cloneCalls = 0;
    let jsonCalls = 0;
    const req = new Request("http://localhost:20128/v1/responses", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": String(6 * 1024 * 1024),
      },
      body: "{}",
    });
    const origClone = req.clone.bind(req);
    const origJson = req.json.bind(req);
    req.clone = () => {
      cloneCalls++;
      return origClone();
    };
    req.json = () => {
      jsonCalls++;
      return origJson();
    };

    const res = await wrapped(req, {});
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("Retry-After"), "2");
    assert.equal(res.headers.get("X-OmniRoute-Local-Error"), "heap_pressure");
    const json = await res.json();
    assert.equal(json.error.code, "heap_pressure");
    assert.equal(cloneCalls, 0, "must shed BEFORE request.clone()");
    assert.equal(jsonCalls, 0, "must shed BEFORE request.json()");
    assert.equal(handlerCalls, 0, "must not invoke route handler");
  } finally {
    process.memoryUsage = origMemoryUsage;
  }
});

for (const [name, postRoute] of [
  ["/v1/responses", responsesPost],
  ["/v1/messages", messagesPost],
] as const) {
  test(`POST ${name} sheds large body under heap pressure and rejects >50MB with 413 before parsing`, async () => {
    const heapLimit = v8.getHeapStatistics().heap_size_limit;
    const origMemoryUsage = process.memoryUsage;
    process.memoryUsage = Object.assign(
      () => ({ ...origMemoryUsage(), heapUsed: Math.ceil(heapLimit * 0.85) }),
      origMemoryUsage
    );

    try {
      let cloneCalls = 0;
      const pressureReq = new Request(`http://localhost:20128${name}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(6_665_570),
        },
        body: "{}",
      });
      const origClone = pressureReq.clone.bind(pressureReq);
      pressureReq.clone = () => {
        cloneCalls++;
        return origClone();
      };

      const res503 = await postRoute(pressureReq, {});
      assert.equal(res503.status, 503);
      assert.equal(res503.headers.get("X-OmniRoute-Local-Error"), "heap_pressure");
      assert.equal((await res503.json()).error.code, "heap_pressure");
      assert.equal(cloneCalls, 0, `${name} must shed before cloning body`);
    } finally {
      process.memoryUsage = origMemoryUsage;
    }

    const hugeReq = new Request(`http://localhost:20128${name}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": String(100 * 1024 * 1024),
      },
      body: "{}",
    });
    const res413 = await postRoute(hugeReq, {});
    assert.equal(res413.status, 413);
    assert.equal((await res413.json()).error.code, "PAYLOAD_TOO_LARGE");
  });
}

// ─── 6. Heap-growth regression under repeated large failed retries ───────────

test(
  "repeated large failed retries across multiple accounts do not retain V8 heap after GC",
  { skip: !HAS_GC },
  async () => {
    const gc = (globalThis as { gc?: () => void }).gc!;
    const settle = async () => {
      gc();
      await new Promise((r) => setTimeout(r, 50));
      gc();
      return process.memoryUsage().heapUsed;
    };

    const runLarge429 = async (round: number) => {
      await harness.resetStorage();
      for (let i = 0; i < 6; i++) {
        await harness.seedConnection("openai", { name: `heap-acc-${round}-${i}` });
      }
      await harness.combosDb.createCombo({
        name: `heap-combo-${round}`,
        strategy: "priority",
        models: ["openai/gpt-4.1"],
        config: { maxRetries: 0, fallbackDelayMs: 0 },
      });
      globalThis.fetch = async () =>
        new Response(JSON.stringify({ error: { message: "rate limit exceeded" } }), {
          status: 429,
          headers: { "Content-Type": "application/json" },
        });
      const payload = JSON.stringify({
        model: `heap-combo-${round}`,
        stream: false,
        messages: [{ role: "user", content: "A".repeat(1024 * 1024) }],
      });
      const req = new Request("http://localhost:20128/v1/chat/completions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(payload.length),
        },
        body: payload,
      });
      const res = await harness.handleChat(req);
      await res.text();
    };

    await runLarge429(0); // warmup
    const baseline = await settle();
    for (let r = 1; r <= 4; r++) {
      await runLarge429(r);
    }
    const after = await settle();
    const growthMB = (after - baseline) / (1024 * 1024);
    assert.ok(
      growthMB < 20,
      `expected < 20MB heap growth across 24x 1MB failed retries, got ${growthMB.toFixed(1)}MB`
    );
  }
);
