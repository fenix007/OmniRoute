import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-anon-t14e-"));
process.env.DATA_DIR = tmpDir;
process.env.PII_REDACTION_ENABLED = "false";
process.env.PII_RESPONSE_SANITIZATION = "false";
process.env.PII_RESPONSE_SANITIZATION_MODE = "off";
process.env.CREDENTIAL_REDACTION_ENABLED = "false";

const {
  ANON_ENFORCED_GUARDRAIL_POLICY,
  ANON_SSE_LOOKAHEAD_CHARS,
  ANON_SSE_MAX_BUFFER_BYTES,
  GUARDRAIL_FAIL_CLOSED_REDACTED_MARKER,
  STANDARD_GUARDRAIL_POLICY,
  runWithRequestGuardrailPolicy,
} = await import("../../src/lib/guardrails/anonPolicy.ts");
const { createPiiSseTransform } = await import("../../src/lib/streamingPiiTransform.ts");
const { createCredentialSseTransform } = await import(
  "../../src/lib/streamingCredentialTransform.ts"
);
const { assembleStreamingPipeline, isStreamMaskingActive } = await import(
  "../../open-sse/handlers/chatCore/streamingPipeline.ts"
);
const { createStreamController } = await import("../../open-sse/utils/streamHandler.ts");
const { PIIMaskerGuardrail } = await import("../../src/lib/guardrails/piiMasker.ts");
const {
  ANON_PRIVACY_POLICY_MARKER,
  injectAnonPromptPolicy,
} = await import("../../src/lib/guardrails/promptPolicyInjector.ts");
const {
  isValidRU_BIK,
  isValidRU_BankAccount,
  isValidRU_OGRN,
} = await import("../../src/shared/utils/piiPatterns.ts");
const { runWithRequestTokenVault } = await import(
  "../../src/lib/pii/requestTokenVaultScope.ts"
);
const { getActiveRequestTokenVault } = await import("../../src/lib/pii/tokenVault.ts");
const { initialPendingBody, updatePendingScope, finalizePendingScope } = await import(
  "../../src/lib/usage/pendingRequestScope.ts"
);
const {
  trackPendingRequest,
  getCallLogs,
  getCallLogById,
  saveCallLog,
} = await import("../../src/lib/usageDb.ts");
const { getPendingById } = await import("../../src/lib/usage/usageHistory.ts");
const { recordRejectedRequestUsage } = await import(
  "../../src/sse/handlers/rejectedRequestUsage.ts"
);
const { logAdmissionRejection } = await import("../../src/sse/handlers/admissionRejectionLog.ts");
const { resolveCredentialPolicy } = await import(
  "../../src/lib/guardrails/credentialProtectionScope.ts"
);
const { resetDbInstance } = await import("../../src/lib/db/core.ts");

test.after(() => {
  resetDbInstance();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function runThroughTransform(
  transform: TransformStream<Uint8Array, Uint8Array>,
  chunks: Array<string | Uint8Array>
): Promise<string> {
  const encoder = new TextEncoder();
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      }
      controller.close();
    },
  });
  const reader = input.pipeThrough(transform).getReader();
  const decoder = new TextDecoder("utf-8");
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += decoder.decode(value, { stream: true });
  }
  out += decoder.decode();
  return out;
}

function makePassThroughSseResponse(chunks: Array<string | Uint8Array>): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      }
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

async function readStreamToString(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8");
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += decoder.decode(value, { stream: true });
  }
  out += decoder.decode();
  return out;
}

function chatSseChunk(content: string, finishReason: string | null = null): string {
  return `data: ${JSON.stringify({
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: content ? { content } : {}, finish_reason: finishReason }],
  })}\n\n`;
}

// ── 1. PII in first, middle, and last SSE chunk (global flags ALL OFF) ───────

test("enforce_anon SSE redacts PII in first, middle, and last chunks with all global flags OFF", async () => {
  const firstEmail = "first.person@corp.example";
  const midSnils = "112-233-445 95";
  const lastInn = "7707083893";
  const secretKey = "sk-proj-" + "A".repeat(48);

  const chunks = [
    chatSseChunk(`Contact ${firstEmail} regarding`),
    chatSseChunk(` ticket #42. SNILS `),
    chatSseChunk(`${midSnils.slice(0, 7)}`),
    chatSseChunk(`${midSnils.slice(7)} and key ${secretKey.slice(0, 20)}`),
    chatSseChunk(`${secretKey.slice(20)} plus INN ${lastInn}`),
    chatSseChunk("", "stop"),
    "data: [DONE]\n\n",
  ];

  const output = await runWithRequestGuardrailPolicy(ANON_ENFORCED_GUARDRAIL_POLICY, async () => {
    assert.equal(isStreamMaskingActive({ createPiiTransform: undefined }), true);
    const streamController = createStreamController();
    const finalStream = assembleStreamingPipeline({
      providerResponse: makePassThroughSseResponse(chunks),
      transformStream: new TransformStream(),
      streamController,
      createPiiTransform: undefined,
      clientRawRequestHeaders: { "x-omniroute-disabled-guardrails": "pii-masker,credential-masker" },
      clientResponseFormat: "openai",
      echoModel: null,
      responseHeaders: {},
      credentialRedactionEnabled: false,
      credentialDisabledGuardrails: ["credential-masker"],
      piiDisabledGuardrails: ["pii-masker"],
    });
    return readStreamToString(finalStream);
  });

  assert.equal(output.includes(firstEmail), false, "first chunk email leaked");
  assert.equal(output.includes(midSnils), false, "middle chunk SNILS leaked");
  assert.equal(output.includes(lastInn), false, "last chunk INN leaked");
  assert.equal(output.includes(secretKey), false, "split credential leaked");
  assert.equal(output.includes("[EMAIL_REDACTED]"), true);
  assert.equal(output.includes("[RU_SNILS_REDACTED]"), true);
  assert.equal(output.includes("[RU_INN_REDACTED]"), true);
  assert.equal(output.includes("[REDACTED:openai]"), true);
});

// ── 2. Multi-byte UTF-8 split across chunks (Cyrillic + emoji) ───────────────

test("enforce_anon SSE handles multi-byte Cyrillic and emoji UTF-8 split mid-byte across chunks", async () => {
  const encoder = new TextEncoder();
  const payload =
    chatSseChunk("Привет 🔐 Клиент паспорт 45 12 123456 ИНН 500100732259 😀") +
    chatSseChunk("", "stop") +
    "data: [DONE]\n\n";
  const rawBytes = encoder.encode(payload);

  // Split every 3 bytes so multi-byte Cyrillic (2-byte) and emoji (4-byte) sequences break across chunks.
  const sliced: Uint8Array[] = [];
  for (let i = 0; i < rawBytes.length; i += 3) {
    sliced.push(rawBytes.slice(i, i + 3));
  }

  const output = await runThroughTransform(
    createPiiSseTransform({ enforceAnon: true, clientResponseFormat: "openai" }),
    sliced
  );

  assert.equal(output.includes("45 12 123456"), false, "passport leaked across UTF-8 byte split");
  assert.equal(output.includes("500100732259"), false, "INN leaked across UTF-8 byte split");
  assert.equal(output.includes("[RU_PASSPORT_REDACTED]"), true);
  assert.equal(output.includes("[RU_INN_REDACTED]"), true);
  assert.equal(output.includes("Привет 🔐"), true, "Cyrillic and emoji must survive intact");
  assert.equal(output.includes("😀"), true, "trailing emoji must survive intact");
  assert.equal(output.includes("\uFFFD"), false, "no UTF-8 replacement corruption allowed");
});

// ── 3. Credentials ~400 chars and > 512 chars split across tiny SSE chunks ───

test("enforce_anon SSE redacts ~400-char and >512-char credentials split across chunks with 0 raw bytes leaked", async () => {
  const key400 = "sk-proj-" + "B".repeat(392); // 400 chars total
  assert.equal(key400.length, 400);

  const jwtHeader = "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9";
  const jwtPayload = "eyJzdWIiOiIxMjM0NTY3ODkwIiwiZGF0YSI6\"" + "C".repeat(300);
  const cleanJwtPayload = "eyJzdWIiOiIxMjM0NTY3ODkwIn0" + "C".repeat(320);
  const jwtSig = "D".repeat(260);
  const jwt620 = `${jwtHeader}.${cleanJwtPayload}.${jwtSig}`; // > 512 chars
  assert.ok(jwt620.length > 512, `expected JWT > 512 chars, got ${jwt620.length}`);
  void jwtPayload;

  const pemKey760 =
    "-----BEGIN RSA PRIVATE KEY-----\n" +
    "MIIEowIBAAKCAQEA" +
    "E".repeat(680) +
    "\n-----END RSA PRIVATE KEY-----";
  assert.ok(pemKey760.length > 512);

  const fullText = `Key400: ${key400} | JWT: ${jwt620} | PEM: ${pemKey760} | tail-safe`;
  const chunks: string[] = [];
  for (let i = 0; i < fullText.length; i += 23) {
    chunks.push(chatSseChunk(fullText.slice(i, i + 23)));
  }
  chunks.push(chatSseChunk("", "stop"));
  chunks.push("data: [DONE]\n\n");

  const output = await runThroughTransform(
    createCredentialSseTransform({
      enforceAnon: true,
      windowSize: ANON_SSE_LOOKAHEAD_CHARS,
      maxBufferedBytes: ANON_SSE_MAX_BUFFER_BYTES,
      clientResponseFormat: "openai",
    }),
    chunks
  );

  assert.equal(output.includes("B".repeat(32)), false, "400-char OpenAI key leaked");
  assert.equal(output.includes("C".repeat(32)), false, ">512-char JWT payload leaked");
  assert.equal(output.includes("D".repeat(32)), false, ">512-char JWT signature leaked");
  assert.equal(output.includes("E".repeat(32)), false, ">512-char PEM body leaked");
  assert.equal(output.includes("[REDACTED:openai]"), true);
  assert.equal(output.includes("[REDACTED:jwt]"), true);
  assert.equal(output.includes("[REDACTED:private_key]"), true);
  assert.equal(output.includes("tail-safe"), true);
});

// ── 4. Binary / malformed UTF-8 bytes ────────────────────────────────────────

test("enforce_anon SSE survives binary and malformed UTF-8 sequences without leaking adjacent PII/secrets", async () => {
  const secret = "sk-ant-api03-" + "Z".repeat(48);
  const email = "binary.user@secret.org";
  const prefix = new TextEncoder().encode(
    `data: {"id":"bin-1","choices":[{"index":0,"delta":{"content":"`
  );
  const badUtf8 = new Uint8Array([0xff, 0xfe, 0x80, 0xc3, 0x28]);
  const suffix = new TextEncoder().encode(
    ` ${secret} ${email} "},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n`
  );

  const combined = new Uint8Array(prefix.length + badUtf8.length + suffix.length);
  combined.set(prefix, 0);
  combined.set(badUtf8, prefix.length);
  combined.set(suffix, prefix.length + badUtf8.length);

  const output = await runWithRequestGuardrailPolicy(ANON_ENFORCED_GUARDRAIL_POLICY, async () => {
    const finalStream = assembleStreamingPipeline({
      providerResponse: makePassThroughSseResponse([combined]),
      transformStream: new TransformStream(),
      streamController: createStreamController(),
      createPiiTransform: undefined,
      clientRawRequestHeaders: {},
      clientResponseFormat: "openai",
      echoModel: null,
      responseHeaders: {},
    });
    return readStreamToString(finalStream);
  });

  assert.equal(output.includes(secret), false, "credential leaked next to malformed UTF-8");
  assert.equal(output.includes(email), false, "email leaked next to malformed UTF-8");
  assert.equal(output.includes("[REDACTED:anthropic]"), true);
  assert.equal(output.includes("[EMAIL_REDACTED]"), true);
});

// ── 5. Sanitizer error after N chunks -> exact 3 protocol terminal error frames ──

type SseFailClosedPayload = {
  type?: string;
  response?: { status?: string; error?: { code?: string } };
  error?: { type?: string; code?: string };
};

for (const protocolCase of [
  {
    name: "/anon/v1/responses (openai-responses)",
    format: "openai-responses",
    expectEvent: "event: response.failed\n",
    assertPayload: (data: SseFailClosedPayload) => {
      assert.equal(data.type, "response.failed");
      assert.equal(data.response?.status, "failed");
      assert.equal(data.response?.error?.code, "guardrail_fail_closed");
    },
  },
  {
    name: "/anon/v1/messages (claude)",
    format: "claude",
    expectEvent: "event: error\n",
    assertPayload: (data: SseFailClosedPayload) => {
      assert.equal(data.type, "error");
      assert.equal(data.error?.type, "api_error");
      assert.equal(data.error?.code, "guardrail_fail_closed");
    },
  },
  {
    name: "/anon/v1/chat/completions (openai)",
    format: "openai",
    expectEvent: null,
    assertPayload: (data: SseFailClosedPayload) => {
      assert.equal(data.error?.code, "guardrail_fail_closed");
      assert.equal(data.error?.type, "server_error");
    },
  },
]) {
  test(`sanitizer error after N chunks emits exact terminal error frame for ${protocolCase.name} without [DONE] or finish_reason:stop`, async () => {
    let calls = 0;
    let aborted = false;
    const rawSecretInFailingChunk = "leaked.after.fault@private.example";
    const failClosedState = { tripped: false };

    const transform = createPiiSseTransform({
      enforceAnon: true,
      clientResponseFormat: protocolCase.format,
      onFailClosed: () => {
        aborted = true;
      },
      failClosedState,
      sanitizeFn: (text) => {
        calls++;
        if (calls >= 3) {
          throw new Error(`simulated PII engine crash on ${rawSecretInFailingChunk}`);
        }
        return { text, detections: [], redacted: false };
      },
    });

    const output = await runThroughTransform(transform, [
      chatSseChunk("safe chunk 1 "),
      chatSseChunk("safe chunk 2 "),
      chatSseChunk(`FAIL_CHUNK ${rawSecretInFailingChunk}`),
      chatSseChunk("post-fault chunk should never appear"),
      chatSseChunk("", "stop"),
      "data: [DONE]\n\n",
    ]);

    assert.equal(aborted, true, "upstream must be aborted on fail-closed");
    assert.equal(output.includes(rawSecretInFailingChunk), false, "raw buffered PII leaked");
    assert.equal(output.includes("post-fault chunk"), false, "chunks after fault leaked");
    assert.equal(output.includes("data: [DONE]"), false, "must NOT emit data: [DONE]");
    assert.equal(output.includes('"finish_reason":"stop"'), false, "must NOT emit finish_reason:stop");
    if (protocolCase.expectEvent) {
      assert.equal(output.includes(protocolCase.expectEvent), true);
    }
    const dataLines = output
      .split("\n")
      .filter((l) => l.startsWith("data: "))
      .map((l) => l.slice(6));
    assert.ok(dataLines.length >= 1, "expected terminal error data line");
    const lastPayload = JSON.parse(dataLines[dataLines.length - 1]);
    protocolCase.assertPayload(lastPayload);
  });
}

test("upstream credential stage fault aborts pipeline and discards downstream PII tail without duplicate error frame", async () => {
  let credCalls = 0;
  const streamController = new AbortController();
  const leakedRaw = "buffered.pii.tail@hidden.example";
  const failClosedState = { tripped: false };
  const onFailClosed = () => streamController.abort(new Error("guardrail_fail_closed"));

  const credTransform = createCredentialSseTransform({
    enforceAnon: true,
    clientResponseFormat: "openai-responses",
    onFailClosed,
    failClosedState,
    redactFn: (value) => {
      credCalls++;
      if (credCalls >= 1) throw new Error("credential scanner fault");
      return value;
    },
  });
  const piiTransform = createPiiSseTransform({
    enforceAnon: true,
    clientResponseFormat: "openai-responses",
    onFailClosed,
    failClosedState,
  });

  const chunks = [
    chatSseChunk(`Hold ${leakedRaw} ` + "x".repeat(600)),
    chatSseChunk("", "stop"),
    "data: [DONE]\n\n",
  ];
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
  })
    .pipeThrough(credTransform)
    .pipeThrough(piiTransform);

  const output = await readStreamToString(stream);
  assert.equal(streamController.signal.aborted, true);
  assert.equal(output.includes(leakedRaw), false, "buffered PII leaked on credential fault");
  assert.equal(output.includes("data: [DONE]"), false);
  assert.equal(output.includes('"finish_reason":"stop"'), false);
  const matches = output.match(/guardrail_fail_closed/g) || [];
  assert.equal(matches.length, 1, "terminal error frame must be emitted exactly once");
  assert.equal(output.includes("event: response.failed\n"), true);
});

// ── 6. 256 KiB buffer overflow fail-closed ───────────────────────────────────

test("256 KiB SSE line buffer overflow discards raw bytes, aborts upstream, and emits exact terminal frame", async () => {
  let aborted = false;
  const rawMarker = "SUPER_SECRET_OVERFLOW_PAYLOAD_999";
  // Single unterminated line exceeding 256 KiB (262144 bytes)
  const hugeLine = "data: " + rawMarker + "A".repeat(ANON_SSE_MAX_BUFFER_BYTES + 1024);

  const output = await runThroughTransform(
    createPiiSseTransform({
      enforceAnon: true,
      maxBufferedBytes: ANON_SSE_MAX_BUFFER_BYTES,
      clientResponseFormat: "claude",
      onFailClosed: () => {
        aborted = true;
      },
    }),
    [hugeLine, "\n\ndata: [DONE]\n\n"]
  );

  assert.equal(aborted, true, "upstream must be aborted on 256 KiB overflow");
  assert.equal(output.includes(rawMarker), false, "overflowing raw bytes must be discarded");
  assert.equal(output.includes("data: [DONE]"), false);
  assert.equal(output.includes('"finish_reason":"stop"'), false);
  assert.equal(output.includes("event: error\n"), true);
  assert.equal(output.includes('"code":"guardrail_fail_closed"'), true);
});

test("256 KiB held-text buffer overflow in credential transform fails closed with exact terminal frame", async () => {
  let aborted = false;
  const rawPrivateMarker = "PRIVATE_KEY_BODY_SHOULD_NOT_ESCAPE";
  // An unclosed JWT (> 256 KiB) cannot be emitted safely and exceeds the 256 KiB cap.
  const hugeIncompleteJwt =
    "eyJhbGciOiJSUzI1NiJ9." + rawPrivateMarker + "Q".repeat(ANON_SSE_MAX_BUFFER_BYTES + 2048);

  const output = await runThroughTransform(
    createCredentialSseTransform({
      enforceAnon: true,
      maxBufferedBytes: ANON_SSE_MAX_BUFFER_BYTES,
      clientResponseFormat: "openai-responses",
      onFailClosed: () => {
        aborted = true;
      },
    }),
    [chatSseChunk(hugeIncompleteJwt), chatSseChunk("", "stop"), "data: [DONE]\n\n"]
  );

  assert.equal(aborted, true);
  assert.equal(output.includes(rawPrivateMarker), false);
  assert.equal(output.includes("data: [DONE]"), false);
  assert.equal(output.includes("event: response.failed\n"), true);
  assert.equal(output.includes('"code":"guardrail_fail_closed"'), true);
});

// ── 7. Russian PII (#21038) + Corporate OGRN/BIK/Account + Irreversible #22920 ──

test("RU corporate validators (OGRN/OGRNIP, BIK, bank accounts) validate checksums and context", () => {
  // Valid OGRN (Sberbank 1027700132195: 102770013219 % 11 = 5) & OGRNIP (304500116000157: 30450011600015 % 13 = 7)
  assert.equal(isValidRU_OGRN("1027700132195"), true);
  assert.equal(isValidRU_OGRN("304500116000157"), true);
  assert.equal(isValidRU_OGRN("1027700132196"), false, "bad OGRN check digit");
  assert.equal(isValidRU_OGRN("304500116000158"), false, "bad OGRNIP check digit");
  assert.equal(isValidRU_OGRN("2027700132195"), false, "invalid OGRN leading digit");

  // BIK (9 digits starting with 04 + bank context)
  assert.equal(isValidRU_BIK("044525225", "БИК: "), true);
  assert.equal(isValidRU_BIK("044525225", "bank BIK "), true);
  assert.equal(isValidRU_BIK("044525225", "order number "), false, "BIK without context");
  assert.equal(isValidRU_BIK("144525225", "БИК: "), false, "BIK not starting with 04");

  // Settlement / correspondent accounts (20 digits + prefix + bank context)
  assert.equal(isValidRU_BankAccount("40702810938000012345", "р/с "), true);
  assert.equal(isValidRU_BankAccount("30101810400000000225", "к/с "), true);
  assert.equal(isValidRU_BankAccount("40702810938000012345", "transaction id "), false, "no bank cue");
  assert.equal(isValidRU_BankAccount("99902810938000012345", "р/с "), false, "invalid prefix");
});

test("enforce_anon automatically redacts RU PII + OGRN/BIK/accounts irreversibly (#22920) while /v1/* stays untouched", async () => {
  const guard = new PIIMaskerGuardrail();
  const rawPrompt =
    "Клиент: тел +7 999 123-45-67, паспорт 45 12 123456, СНИЛС 112-233-445 95, " +
    "ИНН 7707083893, ОГРН 1027700132195, ОГРНИП 304500116000157, " +
    "БИК 044525225, р/с 40702810938000012345, к/с 30101810400000000225";

  // Standard /v1/* with global flags OFF: zero mutation.
  const stdRes = await guard.preCall(
    { messages: [{ role: "user", content: rawPrompt }] },
    { guardrailPolicy: STANDARD_GUARDRAIL_POLICY, endpoint: "/api/v1/chat/completions" }
  );
  assert.equal(stdRes.modifiedPayload, undefined);

  // enforce_anon: all RU + corporate identifiers irreversibly redacted (even if a vault exists!).
  await runWithRequestTokenVault(
    async () => {
      const anonRes = await guard.preCall(
        { messages: [{ role: "user", content: rawPrompt }] },
        {
          guardrailPolicy: ANON_ENFORCED_GUARDRAIL_POLICY,
          endpoint: "/api/anon/v1/chat/completions",
          tokenVault: getActiveRequestTokenVault() ?? null,
        }
      );
      const msgs = (anonRes.modifiedPayload as { messages: Array<{ role: string; content: string }> })
        .messages;
      // Static PromptPolicyInjector prepended system prompt!
      assert.equal(msgs[0].role, "system");
      assert.equal(msgs[0].content.includes(ANON_PRIVACY_POLICY_MARKER), true);

      const userContent = msgs[1].content;
      for (const raw of [
        "+7 999 123-45-67",
        "45 12 123456",
        "112-233-445 95",
        "7707083893",
        "1027700132195",
        "304500116000157",
        "044525225",
        "40702810938000012345",
        "30101810400000000225",
      ]) {
        assert.equal(userContent.includes(raw), false, `raw RU identifier leaked: ${raw}`);
      }
      assert.equal(userContent.includes("<<PII_"), false, "reversible vault token minted under #22920!");
      assert.equal(userContent.includes("[RU_PHONE_REDACTED]"), true);
      assert.equal(userContent.includes("[RU_PASSPORT_REDACTED]"), true);
      assert.equal(userContent.includes("[RU_SNILS_REDACTED]"), true);
      assert.equal(userContent.includes("[RU_INN_REDACTED]"), true);
      assert.equal(userContent.includes("[RU_OGRN_REDACTED]"), true);
      assert.equal(userContent.includes("[RU_BIK_REDACTED]"), true);
      assert.equal(userContent.includes("[RU_BANK_ACCOUNT_REDACTED]"), true);

      // Post-call response sanitization also redacts RU + corporate identifiers with flags OFF!
      const postRes = await guard.postCall(
        {
          choices: [
            {
              message: {
                role: "assistant",
                content: "ОГРН 1027700132195 БИК 044525225 р/с 40702810938000012345 ИНН 7707083893",
              },
            },
          ],
        },
        { guardrailPolicy: ANON_ENFORCED_GUARDRAIL_POLICY }
      );
      const reply = (
        postRes.modifiedResponse as { choices: Array<{ message: { content: string } }> }
      ).choices[0].message.content;
      assert.equal(reply.includes("1027700132195"), false);
      assert.equal(reply.includes("044525225"), false);
      assert.equal(reply.includes("40702810938000012345"), false);
      assert.equal(reply.includes("7707083893"), false);
      assert.equal(reply.includes("[RU_OGRN_REDACTED]"), true);
      assert.equal(reply.includes("[RU_BIK_REDACTED]"), true);
      assert.equal(reply.includes("[RU_BANK_ACCOUNT_REDACTED]"), true);
      assert.equal(reply.includes("[RU_INN_REDACTED]"), true);
    },
    { log: { warn() {} } }
  );
});

// ── 8. Static PromptPolicyInjector shapes & idempotency ──────────────────────

test("PromptPolicyInjector injects idempotently across Responses, Messages, and Chat without touching embeddings", () => {
  // Responses API
  const r1 = injectAnonPromptPolicy({ model: "gpt-5", input: "hi" }, "/api/anon/v1/responses");
  assert.equal(r1.modified, true);
  assert.equal(String((r1.payload as { instructions: string }).instructions).includes(ANON_PRIVACY_POLICY_MARKER), true);
  const r2 = injectAnonPromptPolicy(r1.payload, "/api/anon/v1/responses");
  assert.equal(r2.modified, false, "Responses injection must be idempotent");

  // Anthropic Messages API (array system)
  const m1 = injectAnonPromptPolicy(
    { model: "claude-sonnet-4-6", system: [{ type: "text", text: "Be concise" }], messages: [] },
    "/api/anon/v1/messages"
  );
  assert.equal(m1.modified, true);
  assert.equal((m1.payload as { system: unknown[] }).system.length, 2);
  const m2 = injectAnonPromptPolicy(m1.payload, "/api/anon/v1/messages");
  assert.equal(m2.modified, false, "Messages injection must be idempotent");

  // Embeddings untouched
  const e1 = injectAnonPromptPolicy({ model: "text-embedding-3-small", input: "hello" }, "/api/anon/v1/embeddings");
  assert.equal(e1.modified, false);
});

// ── 9. Log sink redaction: call_logs, pending, rejectedRequestUsage, admissionRejection ──

test("enforce_anon credential protection scope forces enabled even with global flags OFF", async () => {
  const stdPolicy = await resolveCredentialPolicy();
  assert.equal(stdPolicy.enabled, false);
  const anonPolicy = await runWithRequestGuardrailPolicy(ANON_ENFORCED_GUARDRAIL_POLICY, () =>
    resolveCredentialPolicy()
  );
  assert.equal(anonPolicy.enabled, true);
});

test("0 raw PII/secret bytes persisted in call_logs, pending view, rejectedRequestUsage, and admissionRejectionLog under enforce_anon", async () => {
  const rawSecret = "sk-proj-" + "S".repeat(48);
  const rawEmail = "sink.victim@corp.example";
  const rawInn = "7707083893";
  const rawOgrn = "1027700132195";

  await runWithRequestGuardrailPolicy(ANON_ENFORCED_GUARDRAIL_POLICY, async () => {
    // A. Pending view (initialPendingBody + updatePendingScope + finalizePendingScope)
    const initBody = initialPendingBody(
      { messages: [{ role: "user", content: `${rawSecret} ${rawEmail} ИНН ${rawInn}` }] },
      "gpt-5",
      false
    );
    assert.equal(JSON.stringify(initBody).includes(rawSecret), false);
    assert.equal(JSON.stringify(initBody).includes(rawEmail), false);
    assert.equal(JSON.stringify(initBody).includes(GUARDRAIL_FAIL_CLOSED_REDACTED_MARKER), true);

    const pendingId = trackPendingRequest("gpt-5", "openai", "conn-1", true, {
      clientRequest: initBody,
    });
    assert.ok(pendingId, "trackPendingRequest must return a pending request ID");
    updatePendingScope(
      { id: pendingId, model: "gpt-5", provider: "openai", connectionId: "conn-1" },
      {
        clientRequest: { body: `${rawSecret} ${rawEmail}` },
        providerRequest: { body: `${rawSecret} ${rawInn}` },
        providerResponse: { body: `${rawSecret} ${rawOgrn}` },
        clientResponse: { body: `${rawEmail}` },
        error: `raw error containing ${rawSecret} and ${rawEmail}`,
      }
    );
    const pendingSnapshot = JSON.stringify(Array.from(getPendingById().values()));
    assert.equal(pendingSnapshot.includes(rawSecret), false, "secret leaked in pending view");
    assert.equal(pendingSnapshot.includes(rawEmail), false, "email leaked in pending view");
    assert.equal(pendingSnapshot.includes(rawInn), false, "INN leaked in pending view");
    assert.equal(pendingSnapshot.includes(rawOgrn), false, "OGRN leaked in pending view");
    assert.equal(pendingSnapshot.includes(GUARDRAIL_FAIL_CLOSED_REDACTED_MARKER), true);
    finalizePendingScope(
      { id: pendingId, model: "gpt-5", provider: "openai", connectionId: "conn-1" },
      { error: `final error ${rawSecret}` }
    );

    // B. call_logs — 200 OK scrubbed + 503 fail-closed replaced with [REDACTED: guardrail_fail_closed]
    await saveCallLog({
      id: "anon-call-200",
      method: "POST",
      path: "/api/anon/v1/chat/completions",
      status: 200,
      model: "gpt-5",
      provider: "openai",
      requestBody: { messages: [{ role: "user", content: `${rawSecret} ${rawEmail} ИНН ${rawInn} ОГРН ${rawOgrn}` }] },
      responseBody: { choices: [{ message: { content: `Echo ${rawSecret} ${rawEmail} ОГРН ${rawOgrn}` } }] },
    });
    await saveCallLog({
      id: "anon-call-503",
      method: "POST",
      path: "/api/anon/v1/responses",
      status: 503,
      model: "gpt-5",
      provider: "openai",
      error: `guardrail_fail_closed: leak ${rawSecret} ${rawEmail}`,
      requestBody: { input: `${rawSecret} ${rawEmail}` },
      responseBody: { error: `raw ${rawSecret}` },
    });

    // C. rejectedRequestUsage
    await recordRejectedRequestUsage({
      status: 503,
      model: "gpt-5",
      provider: "openai",
      endpoint: "/api/anon/v1/chat/completions",
      error: `rejected with ${rawSecret} and ${rawEmail}`,
      requestBody: { messages: [{ role: "user", content: `${rawSecret} ${rawInn}` }] },
    });

    // D. admissionRejectionLog
    await logAdmissionRejection(
      new Response(
        JSON.stringify({ error: { code: "guardrail_fail_closed", message: `bad ${rawSecret}` } }),
        { status: 503, headers: { "Content-Type": "application/json" } }
      ),
      {
        path: "/api/anon/v1/messages",
        model: "claude-sonnet-4-6",
        requestBody: { messages: [{ role: "user", content: `${rawSecret} ${rawEmail}` }] },
        apiKeyId: null,
        apiKeyName: null,
        correlationId: "corr-anon-t14e",
      }
    );
  });

  // Inspect ALL persisted call_logs rows AND their detail artifacts!
  const allRows = await getCallLogs({ limit: 50 });
  assert.ok(allRows.length >= 4, `expected at least 4 call_logs rows, got ${allRows.length}`);

  for (const row of allRows) {
    const detail = await getCallLogById(row.id);
    const serialized = JSON.stringify({ row, detail });
    assert.equal(serialized.includes(rawSecret), false, `secret leaked in call_log ${row.id}`);
    assert.equal(serialized.includes(rawEmail), false, `email leaked in call_log ${row.id}`);
    assert.equal(serialized.includes(rawInn), false, `INN leaked in call_log ${row.id}`);
    assert.equal(serialized.includes(rawOgrn), false, `OGRN leaked in call_log ${row.id}`);
  }

  const row503 = await getCallLogById("anon-call-503");
  assert.ok(row503, "503 call_log row must exist");
  assert.equal(
    JSON.stringify(row503).includes(GUARDRAIL_FAIL_CLOSED_REDACTED_MARKER),
    true,
    "503 fail-closed log must carry [REDACTED: guardrail_fail_closed]"
  );
});
