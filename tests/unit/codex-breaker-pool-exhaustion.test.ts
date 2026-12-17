import test from "node:test";
import assert from "node:assert/strict";
import {
  isLocalPreUpstreamFailure,
  shouldTripProviderBreakerForResult,
  shouldTripProviderBreakerOnAllRateLimited,
} from "../../src/sse/handlers/chatPredicates.ts";
import {
  withAccountOverloadHeader,
  withPoolExhaustedHeader,
} from "../../src/sse/handlers/chatResponseHeaders.ts";
import { executeChatWithBreaker } from "../../src/sse/handlers/chatHelpers.ts";
import {
  isAccountOverloadResult,
  isLocalPoolExhaustedResult,
  isLocalQueueCapacityErrorBody,
  isProviderCircuitOpenResult,
  isTokenLimitBreachErrorBody,
  shouldRecordProviderBreakerFailure,
} from "../../open-sse/services/combo/comboPredicates.ts";
import {
  isCodexAccountOverloadFailure,
  recordCodexOverloadCooldownMs,
  resetCodexConnectionHealth,
} from "../../open-sse/services/codexConnectionHealth.ts";
import { handleComboChat } from "../../open-sse/services/combo.ts";
import {
  buildErrorBody,
  providerCircuitOpenResponse,
  unavailableResponse,
} from "../../open-sse/utils/error.ts";
import {
  getCircuitBreaker,
  resetAllCircuitBreakers,
} from "../../src/shared/utils/circuitBreaker.ts";

const encoder = new TextEncoder();
const noopLog = { info() {}, warn() {}, error() {}, debug() {} };

function makeHealthySse(text = "ok-fallback"): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`)
        );
        controller.close();
      },
    }),
    { headers: { "Content-Type": "text/event-stream" } }
  );
}

test.beforeEach(() => {
  resetAllCircuitBreakers();
  resetCodexConnectionHealth();
});

test("shouldTripProviderBreakerOnAllRateLimited never trips on zero-attempt pool exhaustion, combo calls, or local rejections", () => {
  assert.equal(
    shouldTripProviderBreakerOnAllRateLimited({
      forceLiveComboTest: false,
      isCombo: false,
      allRateLimited: true,
      upstreamAttempted: false,
      lastStatus: 502,
      lastError: "historical 502 from cooled account",
      provider: "codex",
    }),
    false,
    "zero-attempt pool exhaustion must never trip provider breaker"
  );

  assert.equal(
    shouldTripProviderBreakerOnAllRateLimited({
      forceLiveComboTest: false,
      isCombo: true,
      allRateLimited: true,
      upstreamAttempted: true,
      lastStatus: 502,
      lastError: "Bad gateway",
      provider: "codex",
    }),
    false,
    "combo calls must delegate breaker recording to combo.ts (no double-counting)"
  );

  assert.equal(
    shouldTripProviderBreakerOnAllRateLimited({
      forceLiveComboTest: false,
      isCombo: false,
      allRateLimited: true,
      upstreamAttempted: true,
      lastStatus: 503,
      lastError: "Semaphore timeout",
      lastErrorType: "account_semaphore_capacity",
      provider: "codex",
    }),
    false,
    "local account_semaphore_capacity must never trip provider breaker"
  );

  assert.equal(
    shouldTripProviderBreakerOnAllRateLimited({
      forceLiveComboTest: false,
      isCombo: false,
      allRateLimited: true,
      upstreamAttempted: true,
      lastStatus: 502,
      lastError: "Bad gateway",
      provider: "codex",
    }),
    true,
    "genuine non-overload 502 after real upstream attempt still trips single-model breaker"
  );
});

test("local pre-upstream failure predicates stay in parity with comboPredicates error-body checks", () => {
  const localCases = [
    {
      status: 429,
      errorCode: "TOKEN_LIMIT_EXCEEDED",
      body: { error: { code: "TOKEN_LIMIT_EXCEEDED" } },
      kind: "token",
    },
    {
      status: 503,
      errorCode: "RATE_LIMIT_QUEUE_TIMEOUT",
      body: { error: { code: "RATE_LIMIT_QUEUE_TIMEOUT" } },
      kind: "queue",
    },
    {
      status: 503,
      errorCode: "RATE_LIMIT_QUEUE_FULL",
      body: { error: { code: "RATE_LIMIT_QUEUE_FULL" } },
      kind: "queue",
    },
    {
      status: 503,
      errorCode: "RATE_LIMIT_QUEUE_WEDGED",
      body: { error: { code: "RATE_LIMIT_QUEUE_WEDGED" } },
      kind: "queue",
    },
    {
      status: 503,
      errorType: "local_queue_capacity",
      body: { error: { type: "local_queue_capacity" } },
      kind: "queue",
    },
    {
      status: 429,
      errorType: "account_semaphore_capacity",
      body: { error: { type: "account_semaphore_capacity" } },
      kind: "queue",
    },
  ] as const;

  for (const item of localCases) {
    assert.equal(
      isLocalPreUpstreamFailure({
        status: item.status,
        errorCode: "errorCode" in item ? item.errorCode : null,
        errorType: "errorType" in item ? item.errorType : null,
      }),
      true
    );
    assert.equal(
      shouldTripProviderBreakerForResult(
        {
          status: 503,
          errorCode: "errorCode" in item ? item.errorCode : null,
          errorType: "errorType" in item ? item.errorType : null,
        },
        false,
        false,
        "codex"
      ),
      false
    );
    if (item.kind === "token") {
      assert.equal(isTokenLimitBreachErrorBody(item.body), true);
    } else {
      assert.equal(isLocalQueueCapacityErrorBody(item.body), true);
    }
  }
});

test("codex and cx overload failures use per-account quarantine (2m -> 10m -> 30m) and stay out of provider breaker", () => {
  for (const alias of ["codex", "cx"]) {
    assert.equal(
      isCodexAccountOverloadFailure(alias, 502, "Our servers are currently overloaded."),
      true
    );
    assert.equal(
      isCodexAccountOverloadFailure(alias, 503, "", "server_is_overloaded", null),
      true,
      "overload errorCode with empty message must still be recognized"
    );
    assert.equal(
      isCodexAccountOverloadFailure(alias, 503, "", null, "overloaded_error"),
      true,
      "overload errorType with empty message must still be recognized"
    );
    assert.equal(
      isCodexAccountOverloadFailure(
        alias,
        503,
        "Gateway reset",
        "service_unavailable",
        "server_error"
      ),
      false,
      "synthesized HTTP-503 default code service_unavailable must NOT be mistaken for account overload"
    );
    assert.equal(
      isCodexAccountOverloadFailure(alias, 502, "Bad gateway HTML from edge proxy"),
      false,
      "non-overload 502 must remain eligible for provider breaker"
    );
    assert.equal(
      shouldTripProviderBreakerForResult(
        {
          status: 503,
          errorCode: "service_unavailable",
          errorType: "server_error",
          error: "Gateway reset",
        },
        false,
        false,
        alias
      ),
      true,
      "ordinary 503 gateway failure with synthesized service_unavailable must trip provider breaker"
    );
    assert.equal(
      shouldTripProviderBreakerForResult(
        { status: 502, errorCode: "server_is_overloaded", error: "Busy, try again" },
        false,
        false,
        alias
      ),
      false
    );
    assert.equal(
      shouldTripProviderBreakerForResult(
        { status: 502, errorCode: "bad_gateway", error: "Upstream reset connection" },
        false,
        false,
        alias
      ),
      true
    );
  }

  // Verify cx alias gets the same 2m -> 10m -> 30m per-account escalation.
  const t0 = 1_700_000_000_000;
  assert.equal(
    recordCodexOverloadCooldownMs(
      "cx",
      "conn-cx-1",
      502,
      "Busy, try again",
      t0,
      "server_is_overloaded"
    ),
    2 * 60_000
  );
  assert.equal(
    recordCodexOverloadCooldownMs(
      "cx",
      "conn-cx-1",
      502,
      "Our servers are currently overloaded.",
      t0 + 10_000
    ),
    10 * 60_000
  );
  assert.equal(
    recordCodexOverloadCooldownMs(
      "cx",
      "conn-cx-1",
      503,
      "",
      t0 + 20_000,
      null,
      "overloaded_error"
    ),
    30 * 60_000
  );
  assert.equal(
    recordCodexOverloadCooldownMs(
      "cx",
      "conn-cx-2",
      503,
      "Gateway reset",
      t0,
      "service_unavailable",
      "server_error"
    ),
    0,
    "synthesized service_unavailable on ordinary 503 must not trigger Codex overload quarantine"
  );
});

test("shouldRecordProviderBreakerFailure blocks local pool exhaustion, open breaker responses, and account overload", () => {
  const poolExhausted = withPoolExhaustedHeader(
    unavailableResponse(502, "[codex/m] unavailable", 60)
  );
  assert.equal(isLocalPoolExhaustedResult(poolExhausted), true);
  assert.equal(isProviderCircuitOpenResult(poolExhausted, "unavailable"), false);

  const breakerOpen = providerCircuitOpenResponse("codex", 60);
  assert.equal(isProviderCircuitOpenResult(breakerOpen, "provider_circuit_open"), true);
  assert.equal(isLocalPoolExhaustedResult(breakerOpen), false);

  assert.equal(
    shouldRecordProviderBreakerFailure({
      isStreamReadinessFailure: false,
      status: 502,
      sameProviderNext: false,
      isLocalPoolExhausted: true,
    }),
    false
  );
  assert.equal(
    shouldRecordProviderBreakerFailure({
      isStreamReadinessFailure: false,
      status: 503,
      sameProviderNext: false,
      isProviderCircuitOpen: true,
    }),
    false
  );
  assert.equal(
    shouldRecordProviderBreakerFailure({
      isStreamReadinessFailure: false,
      status: 502,
      sameProviderNext: false,
      isAccountOverloadOnly: true,
    }),
    false
  );
});

for (const strategy of ["priority", "round-robin"] as const) {
  test(`handleComboChat (${strategy}): 10 consecutive pool-exhausted codex responses with neutral text never open codex breaker`, async () => {
    resetAllCircuitBreakers();
    let codexCalls = 0;
    let fallbackCalls = 0;

    for (let i = 0; i < 10; i++) {
      const result = await handleComboChat({
        body: { stream: true, messages: [{ role: "user", content: `req-${i}` }] },
        combo: {
          name: `codex-pool-exhausted-${strategy}`,
          strategy,
          models: ["codex/gpt-6.3-astra", "backup-provider/gpt-6.3-astra"],
          config: { maxRetries: 0, retryDelayMs: 0 },
        },
        handleSingleModel: async (_body: unknown, model: string) => {
          if (model.startsWith("codex/")) {
            codexCalls += 1;
            return withPoolExhaustedHeader(
              unavailableResponse(502, "[codex/gpt-6.3-astra] Bad gateway", 30)
            );
          }
          fallbackCalls += 1;
          return makeHealthySse(`fallback-${i}`);
        },
        isModelAvailable: async () => true,
        log: noopLog,
        settings: null,
        allCombos: null,
        relayOptions: null as never,
      });

      assert.equal(result.ok, true);
      assert.match(await result.text(), new RegExp(`fallback-${i}`));
    }

    assert.equal(codexCalls, 10);
    assert.equal(fallbackCalls, 10);
    const breaker = getCircuitBreaker("codex");
    assert.equal(
      breaker.failureCount,
      0,
      `expected codex breaker failureCount=0 after 10 pool-exhausted calls (${strategy}), got ${breaker.failureCount}`
    );
    assert.equal(breaker.canExecute(), true);
  });
}

test("ordinary Codex/cx 503 with synthesized service_unavailable trips breaker, while server_is_overloaded with neutral message preserved via header does not", async () => {
  for (const alias of ["codex", "cx"]) {
    resetAllCircuitBreakers();
    const synth503Body = buildErrorBody(503, "Gateway reset");
    assert.equal(synth503Body.error.code, "service_unavailable");

    const res503 = await handleComboChat({
      body: { stream: true, messages: [{ role: "user", content: "hi" }] },
      combo: {
        name: `synth-503-${alias}`,
        strategy: "priority",
        models: [`${alias}/gpt-6.3-astra`, "backup-provider/gpt-6.3-astra"],
        config: { maxRetries: 0, retryDelayMs: 0 },
      },
      handleSingleModel: async (_body: unknown, model: string) =>
        model.startsWith(`${alias}/`)
          ? new Response(JSON.stringify(synth503Body), {
              status: 503,
              headers: { "Content-Type": "application/json" },
            })
          : makeHealthySse("ok-503"),
      isModelAvailable: async () => true,
      log: noopLog,
      settings: null,
      allCombos: null,
      relayOptions: null as never,
    });
    assert.equal(res503.ok, true);
    assert.equal(
      getCircuitBreaker(alias).failureCount,
      1,
      `ordinary 503 with synthesized service_unavailable must trip ${alias} breaker`
    );

    // Exhausted pool where last failure was structured server_is_overloaded with neutral text:
    // unavailableResponse loses JSON code, so X-OmniRoute-Account-Overload preserves classification.
    resetAllCircuitBreakers();
    const overloadedUnavailable = withAccountOverloadHeader(
      unavailableResponse(502, `[${alias}/gpt-6.3-astra] Busy, try again`, 120)
    );
    assert.equal(isAccountOverloadResult(overloadedUnavailable), true);

    const resOverload = await handleComboChat({
      body: { stream: true, messages: [{ role: "user", content: "hi" }] },
      combo: {
        name: `neutral-overload-${alias}`,
        strategy: "priority",
        models: [`${alias}/gpt-6.3-astra`, "backup-provider/gpt-6.3-astra"],
        config: { maxRetries: 0, retryDelayMs: 0 },
      },
      handleSingleModel: async (_body: unknown, model: string) =>
        model.startsWith(`${alias}/`)
          ? overloadedUnavailable.clone()
          : makeHealthySse("ok-neutral-overload"),
      isModelAvailable: async () => true,
      log: noopLog,
      settings: null,
      allCombos: null,
      relayOptions: null as never,
    });
    assert.equal(resOverload.ok, true);
    assert.equal(
      getCircuitBreaker(alias).failureCount,
      0,
      `preserved overload header must keep ${alias} provider breaker at 0 even with neutral message`
    );
  }
});

test("executeChatWithBreaker classifies CircuitBreakerOpenError during dispatch as local pre-upstream rejection without extra failure", async () => {
  resetAllCircuitBreakers();
  const breaker = getCircuitBreaker("codex", { failureThreshold: 1, resetTimeout: 60_000 });
  breaker._onFailure();
  assert.equal(breaker.canExecute(), false);
  const failuresBefore = breaker.failureCount;

  const { result } = await executeChatWithBreaker({
    bypassCircuitBreaker: false,
    breaker,
    body: { messages: [{ role: "user", content: "hi" }] },
    provider: "codex",
    model: "gpt-6.3-astra",
    refreshedCredentials: { accessToken: "tok" },
    proxyInfo: null,
    appliedProxySink: { proxy: null },
    log: noopLog,
    clientRawRequest: null,
    credentials: { connectionId: "conn-1" },
    apiKeyInfo: null,
    userAgent: "",
    comboName: null,
    comboStrategy: null,
    isCombo: false,
    comboStepId: null,
    comboExecutionKey: null,
    extendedContext: false,
    modelApiFormat: undefined,
    providerProfile: null,
    cachedSettings: null,
  });

  assert.equal(result.success, false);
  assert.equal(result.status, 503);
  assert.equal(result.errorCode, "provider_circuit_open");
  assert.equal(isProviderCircuitOpenResult(result.response, String(result.error || "")), true);
  assert.equal(isLocalPreUpstreamFailure(result), true);
  assert.equal(
    breaker.failureCount,
    failuresBefore,
    "CircuitBreakerOpenError during dispatch must not record another _onFailure()"
  );
});

test("handleComboChat does not trip codex/cx breaker on streaming overload but still trips on genuine non-overload 502", async () => {
  for (const alias of ["codex", "cx"]) {
    resetAllCircuitBreakers();
    const overloadSse = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `event: response.failed\ndata: ${JSON.stringify({
                  type: "response.failed",
                  response: {
                    status: "failed",
                    error: {
                      code: "server_is_overloaded",
                      message: "Our servers are currently overloaded.",
                    },
                  },
                })}\n\n`
              )
            );
            controller.close();
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } }
      );

    const res = await handleComboChat({
      body: { stream: true, messages: [{ role: "user", content: "hi" }] },
      combo: {
        name: `overload-${alias}`,
        strategy: "priority",
        models: [`${alias}/gpt-6.3-astra`, "backup-provider/gpt-6.3-astra"],
        config: { maxRetries: 0, retryDelayMs: 0 },
      },
      handleSingleModel: async (_body: unknown, model: string) =>
        model.startsWith(`${alias}/`) ? overloadSse() : makeHealthySse("ok-overload-fallback"),
      isModelAvailable: async () => true,
      log: noopLog,
      settings: null,
      allCombos: null,
      relayOptions: null as never,
    });
    assert.equal(res.ok, true);
    assert.equal(getCircuitBreaker(alias).failureCount, 0);
  }

  // Genuine non-overload 502 on codex still records a breaker failure.
  resetAllCircuitBreakers();
  const res = await handleComboChat({
    body: { stream: true, messages: [{ role: "user", content: "hi" }] },
    combo: {
      name: "genuine-502-codex",
      strategy: "priority",
      models: ["codex/gpt-6.3-astra", "backup-provider/gpt-6.3-astra"],
      config: { maxRetries: 0, retryDelayMs: 0 },
    },
    handleSingleModel: async (_body: unknown, model: string) =>
      model.startsWith("codex/")
        ? new Response(
            JSON.stringify({ error: { code: "bad_gateway", message: "Upstream gateway reset" } }),
            {
              status: 502,
              headers: { "Content-Type": "application/json" },
            }
          )
        : makeHealthySse("ok-502-fallback"),
    isModelAvailable: async () => true,
    log: noopLog,
    settings: null,
    allCombos: null,
    relayOptions: null as never,
  });
  assert.equal(res.ok, true);
  assert.equal(getCircuitBreaker("codex").failureCount, 1);
});
