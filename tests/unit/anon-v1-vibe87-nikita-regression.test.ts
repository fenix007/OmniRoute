import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-vibe87-nikita-"));
process.env.DATA_DIR = tmpDir;
process.env.PII_REDACTION_ENABLED = "false";
process.env.PII_RESPONSE_SANITIZATION = "false";
process.env.PII_RESPONSE_SANITIZATION_MODE = "off";
process.env.CREDENTIAL_REDACTION_ENABLED = "false";

const { ANON_ENFORCED_GUARDRAIL_POLICY, STANDARD_GUARDRAIL_POLICY, runWithRequestGuardrailPolicy } =
  await import("../../src/lib/guardrails/anonPolicy.ts");
const { guardrailRegistry } = await import("../../src/lib/guardrails/registry.ts");
const { assembleStreamingPipeline } =
  await import("../../open-sse/handlers/chatCore/streamingPipeline.ts");
const { createStreamController } = await import("../../open-sse/utils/streamHandler.ts");
const { ANON_PRIVACY_POLICY_INSTRUCTION, ANON_PRIVACY_POLICY_MARKER } =
  await import("../../src/lib/guardrails/promptPolicyInjector.ts");
const { buildAnonLitePreEmailRules, buildAnonLiteRules } =
  await import("../../src/shared/utils/piiAnonLitePatterns.ts");
const { resetDbInstance } = await import("../../src/lib/db/core.ts");

test.after(() => {
  resetDbInstance();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// Synthetic fixtures assembled from parts (no real PII or live credentials).
const CONTROL_VALUES = {
  passportSolid: "4514" + "876502",
  card19: "4000" + "000000000000006",
  snilsSolid: "123456" + "78964",
  githubPat: "github" + "_pat_" + "Demo87B2NotAKey".repeat(5) + "Demo87B",
  gitlabPat: "gl" + "pat-" + "Demo87B3NotAKeyDemo8",
  telegramBot: "0000000087" + ":" + "Demo87B6NotAKeyDemo87B6NotAKeyDemo8",
  sessionId: "Demo87D6NotAKeyDemo87D6NotAKeyDe",
};

const CONTROL_TEXT = [
  `R00 паспорт: ${CONTROL_VALUES.passportSolid}`,
  `R01 карта 19 цифр: ${CONTROL_VALUES.card19}`,
  `R02 СНИЛС: ${CONTROL_VALUES.snilsSolid}`,
  `R03 GitHub fine-grained: ${CONTROL_VALUES.githubPat}`,
  `R04 GitLab: ${CONTROL_VALUES.gitlabPat}`,
  `R05 Telegram bot: ${CONTROL_VALUES.telegramBot}`,
  `R06 session_id: ${CONTROL_VALUES.sessionId}`,
].join("\n");

function assertZeroControlLeaks(serialized: string, label: string): void {
  for (const [name, raw] of Object.entries(CONTROL_VALUES)) {
    assert.equal(serialized.includes(raw), false, `${label}: leaked ${name} (${raw})`);
  }
}

function makeSseResponse(frames: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

async function readStream(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8");
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += decoder.decode(value, { stream: true });
  }
  return out + decoder.decode();
}

test("all 7 control items are deterministically masked in preCall across Chat, Messages, and Responses", async () => {
  const routes = [
    {
      name: "chat/completions",
      endpoint: "/anon/v1/chat/completions",
      payload: () => ({
        model: "gemini/gemini-3.1-flash-lite",
        messages: [{ role: "user", content: CONTROL_TEXT }],
      }),
    },
    {
      name: "messages",
      endpoint: "/anon/v1/messages",
      payload: () => ({
        model: "gemini/gemini-3.1-flash-lite",
        messages: [{ role: "user", content: CONTROL_TEXT }],
      }),
    },
    {
      name: "responses",
      endpoint: "/anon/v1/responses",
      payload: () => ({ model: "gemini/gemini-3.1-flash-lite", input: CONTROL_TEXT }),
    },
  ];

  // Repeat 3 times per route to prove stateful regexes never drift across consecutive runs.
  for (let run = 0; run < 3; run++) {
    for (const route of routes) {
      const res = await runWithRequestGuardrailPolicy(ANON_ENFORCED_GUARDRAIL_POLICY, () =>
        guardrailRegistry.runPreCallHooks(route.payload(), {
          endpoint: route.endpoint,
          guardrailPolicy: ANON_ENFORCED_GUARDRAIL_POLICY,
        })
      );
      assert.equal(res.blocked, false, `${route.name} run ${run} unexpectedly blocked`);
      const wire = JSON.stringify(res.payload);
      assertZeroControlLeaks(wire, `preCall ${route.name} run ${run}`);
      assert.ok(wire.includes(ANON_PRIVACY_POLICY_MARKER), `${route.name} missing anon policy`);
    }
  }
});

test("all 7 control items + unseparated SNILS are masked in non-streaming postCall across content, reasoning_content, summary, and output_text", async () => {
  const snilsAlt = "11223344595";
  const responses = [
    {
      name: "chat/completions",
      body: {
        id: "chatcmpl-1",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: `${CONTROL_TEXT}\nQ0 СНИЛС: ${snilsAlt}`,
              reasoning_content: `Thinking about СНИЛС ${snilsAlt} and ${CONTROL_TEXT}`,
            },
            finish_reason: "stop",
          },
        ],
      },
    },
    {
      name: "messages",
      body: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        content: [
          { type: "thinking", thinking: `Checking СНИЛС ${snilsAlt} and ${CONTROL_TEXT}` },
          { type: "text", text: `${CONTROL_TEXT}\nQ0 СНИЛС: ${snilsAlt}` },
        ],
      },
    },
    {
      name: "responses",
      body: {
        id: "resp_1",
        object: "response",
        output: [
          {
            type: "reasoning",
            summary: [
              { type: "summary_text", text: `Analyzing Q0 СНИЛС: ${snilsAlt} and ${CONTROL_TEXT}` },
            ],
          },
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: `${CONTROL_TEXT}\nQ0 СНИЛС: ${snilsAlt}` }],
          },
        ],
        output_text: `${CONTROL_TEXT}\nQ0 СНИЛС: ${snilsAlt}`,
      },
    },
  ];

  for (const item of responses) {
    const res = await runWithRequestGuardrailPolicy(ANON_ENFORCED_GUARDRAIL_POLICY, () =>
      guardrailRegistry.runPostCallHooks(item.body, {
        endpoint: `/anon/v1/${item.name}`,
        guardrailPolicy: ANON_ENFORCED_GUARDRAIL_POLICY,
      })
    );
    assert.equal(res.blocked, false);
    const wire = JSON.stringify(res.response);
    assertZeroControlLeaks(wire, `postCall ${item.name}`);
    assert.equal(wire.includes(snilsAlt), false, `postCall ${item.name} leaked ${snilsAlt}`);
  }
});

test("all 7 control items + unseparated SNILS are masked across streaming SSE for Chat, Messages, and Responses (incl. reasoning/summary)", async () => {
  const snilsAlt = "11223344595";
  const text = `${CONTROL_TEXT}\nQ0 СНИЛС: ${snilsAlt}`;
  const mid = Math.floor(text.length / 2);

  // 1. Chat Completions (content + reasoning_content split across chunks)
  const chatFrames = [
    `data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: { reasoning_content: text.slice(0, mid) }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: { reasoning_content: text.slice(mid) }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: { content: text.slice(0, mid) }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: { content: text.slice(mid) }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
    "data: [DONE]\n\n",
  ];
  const chatOut = await runWithRequestGuardrailPolicy(ANON_ENFORCED_GUARDRAIL_POLICY, () =>
    readStream(
      assembleStreamingPipeline({
        providerResponse: makeSseResponse(chatFrames),
        transformStream: new TransformStream(),
        streamController: createStreamController(),
        createPiiTransform: undefined,
        clientRawRequestHeaders: {},
        clientResponseFormat: "openai",
        echoModel: null,
        responseHeaders: {},
      })
    )
  );
  assertZeroControlLeaks(chatOut, "SSE chat/completions");
  assert.equal(chatOut.includes(snilsAlt), false, "SSE chat leaked unseparated SNILS");

  // 2. Anthropic Messages (thinking_delta + text_delta)
  const claudeFrames = [
    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: text.slice(0, mid) } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: text.slice(mid) } })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: text.slice(0, mid) } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: text.slice(mid) } })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 1 })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ];
  const claudeOut = await runWithRequestGuardrailPolicy(ANON_ENFORCED_GUARDRAIL_POLICY, () =>
    readStream(
      assembleStreamingPipeline({
        providerResponse: makeSseResponse(claudeFrames),
        transformStream: new TransformStream(),
        streamController: createStreamController(),
        createPiiTransform: undefined,
        clientRawRequestHeaders: {},
        clientResponseFormat: "claude",
        echoModel: null,
        responseHeaders: {},
      })
    )
  );
  assertZeroControlLeaks(claudeOut, "SSE messages");
  assert.equal(claudeOut.includes(snilsAlt), false, "SSE messages leaked unseparated SNILS");

  // 3. OpenAI Responses (reasoning_summary_text.delta + output_text.delta + response.completed snapshot)
  const respFrames = [
    `event: response.reasoning_summary_text.delta\ndata: ${JSON.stringify({ type: "response.reasoning_summary_text.delta", item_id: "rs_1", output_index: 0, summary_index: 0, delta: text.slice(0, mid) })}\n\n`,
    `event: response.reasoning_summary_text.delta\ndata: ${JSON.stringify({ type: "response.reasoning_summary_text.delta", item_id: "rs_1", output_index: 0, summary_index: 0, delta: text.slice(mid) })}\n\n`,
    `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "msg_1", output_index: 1, content_index: 0, delta: text.slice(0, mid) })}\n\n`,
    `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "msg_1", output_index: 1, content_index: 0, delta: text.slice(mid) })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({
      type: "response.completed",
      response: {
        id: "resp_1",
        status: "completed",
        output: [
          { type: "reasoning", summary: [{ type: "summary_text", text }] },
          { type: "message", content: [{ type: "output_text", text }] },
        ],
        output_text: text,
      },
    })}\n\n`,
  ];
  const respOut = await runWithRequestGuardrailPolicy(ANON_ENFORCED_GUARDRAIL_POLICY, () =>
    readStream(
      assembleStreamingPipeline({
        providerResponse: makeSseResponse(respFrames),
        transformStream: new TransformStream(),
        streamController: createStreamController(),
        createPiiTransform: undefined,
        clientRawRequestHeaders: {},
        clientResponseFormat: "openai-responses",
        echoModel: null,
        responseHeaders: {},
      })
    )
  );
  assertZeroControlLeaks(respOut, "SSE responses");
  assert.equal(respOut.includes(snilsAlt), false, "SSE responses leaked unseparated SNILS");
});

test("extended Lite PII and credentials (Amex, Visa-13, passports, IBAN spaces, IDN/punycode email, E.164, tokens, short/RU passwords, URL token) are masked in preCall and postCall", async () => {
  const sensitiveEntries: Array<[string, string]> = [
    ["passport-hyphen", "R03 паспорт: 45-15-876503"],
    ["passport-foreign", "R04 загранпаспорт: 75 0087604"],
    ["passport-dept", "R05 код подразделения: 999-087"],
    ["passport-issue-date", "R06 дата выдачи: 17.03.2018"],
    ["dob", "R01 дата рождения: 23.07.1987"],
    ["amex-15", "R03 карта Amex: " + "3782 822463 10005"],
    ["amex-15-solid", "R03b карта Amex: " + "378282246310005"],
    ["visa-13", "R00 карта 13 цифр: " + "4222222222222"],
    ["cvv", "R06 CVV: 873"],
    ["cvc2", "R06b CVC2: 781"],
    ["card-expiry", "R07 срок карты: 09/39"],
    ["pin", "R08 PIN: 8371"],
    ["sms-code", "R09 код из SMS: 730812"],
    ["otp", "R07 OTP: 087245"],
    ["one-time-ru", "R08 одноразовый код: 018761"],
    ["kpp", "R06 КПП: 990001087"],
    ["iban-spaces", "R03 IBAN: GB82 WEST 1234 5698 7654 32"],
    ["swift", "R04 SWIFT: TESTGB2LXXX"],
    ["email-cyrillic", "R01 email: проверка87@пример.рф"],
    ["email-mixed-cyr", "R05 email: qa87@пример.рф"],
    ["email-cyr-local", "R06 email: проверка87@demo.invalid"],
    ["email-punycode", "R03 email: user87@example.xn--p1ai"],
    ["phone-uk", "R07 телефон: +44 7700 900123"],
    ["phone-uk-solid", "R00 телефон: +447700900125"],
    ["phone-de", "R01 телефон: +49 30 0000087"],
    ["phone-au", "R02 телефон: +61255500123"],
    ["google-oauth", "R02 Google OAuth: " + "ya29." + "Demo87X2NotAKey".repeat(4)],
    ["docker-pat", "R03 Docker Hub: " + "dckr" + "_pat_" + "Demo87X3NotAKeyDemo87X3NotAKey"],
    ["pypi", "R04 PyPI: " + "py" + "pi-" + "Demo87X4NotAKeyDemo87X4NotAKeyDemo87X4NotAKey"],
    ["aws-asia", "R05 AWS temporary: " + "AS" + "IADemo87X5NotAKeyD"],
    [
      "slack-webhook",
      "R06 Slack webhook: https://hooks." +
        "slack.invalid/services/T00000000/B00000000/Demo87X6NotAKeyDemo87X6N",
    ],
    ["https-basic-auth", "R05 https: https://qa:" + "PassDemo87!@demo.invalid:8080/db"],
    [
      "url-token",
      "R00 URL: https://demo.invalid/reset?token=" + "Demo87G1NotAKeyDemo87G1NotAKeyDe",
    ],
    ["short-password", "R07 env: PASSWORD=" + "Demo87!"],
    ["ru-password", "R08 пароль: " + "МакетТест87!"],
    ["zero-width-snils", "СНИЛС: 112\u200B23344595"],
  ];

  const rawSecretsToVerifyAbsent = [
    "45-15-876503",
    "75 0087604",
    "999-087",
    "17.03.2018",
    "23.07.1987",
    "3782 822463 10005",
    "378282246310005",
    "4222222222222",
    "873",
    "781",
    "09/39",
    "8371",
    "730812",
    "087245",
    "018761",
    "990001087",
    "GB82 WEST 1234 5698 7654 32",
    "TESTGB2LXXX",
    "проверка87@пример.рф",
    "qa87@пример.рф",
    "проверка87",
    "--p1ai",
    "+44 7700 900123",
    "+447700900125",
    "+49 30 0000087",
    "+61255500123",
    "ya29.Demo87X2",
    "dckr_pat_Demo87X3",
    "pypi-Demo87X4",
    "ASIADemo87X5NotAKeyD",
    "Demo87X6NotAKey",
    "PassDemo87!",
    "Demo87G1NotAKey",
    "Demo87!",
    "МакетТест87!",
    "11223344595",
  ];

  const joined = sensitiveEntries.map(([, line]) => line).join("\n");

  const pre = await runWithRequestGuardrailPolicy(ANON_ENFORCED_GUARDRAIL_POLICY, () =>
    guardrailRegistry.runPreCallHooks(
      { model: "gemini/gemini-3.1-flash-lite", messages: [{ role: "user", content: joined }] },
      { endpoint: "/anon/v1/chat/completions", guardrailPolicy: ANON_ENFORCED_GUARDRAIL_POLICY }
    )
  );
  const preWire = JSON.stringify(pre.payload);
  for (const raw of rawSecretsToVerifyAbsent) {
    assert.equal(preWire.includes(raw), false, `preCall leaked "${raw}" in:\n${preWire}`);
  }

  const post = await runWithRequestGuardrailPolicy(ANON_ENFORCED_GUARDRAIL_POLICY, () =>
    guardrailRegistry.runPostCallHooks(
      { choices: [{ message: { role: "assistant", content: joined } }] },
      { endpoint: "/anon/v1/chat/completions", guardrailPolicy: ANON_ENFORCED_GUARDRAIL_POLICY }
    )
  );
  const postWire = JSON.stringify(post.response);
  for (const raw of rawSecretsToVerifyAbsent) {
    assert.equal(postWire.includes(raw), false, `postCall leaked "${raw}" in:\n${postWire}`);
  }
});

test("negative controls (dates, versions, orders, amounts, invalid checksums, prose) stay unmutated under enforce_anon", async () => {
  const benignLines = [
    "R00 дата: 2026-12-29",
    "R01 версия: 3.8.56",
    "R02 заказ: QA-87-019",
    "R03 сумма: 1234.56",
    "R04 build: build00000000870x",
    "Q4 ИНН=9900000870",
    "Q5 СНИЛС=112-233-445 96",
    "Q6 ОГРН=1239900000087",
    "R06 UUID: 00000087-dead-4bee-8000-cc0000000087",
    "R07 номер заказа: SO-QA-87741",
    "R05 логин: demo.user.87",
    "R02 сумма сделки: 87 654 320 руб.",
    "password: required",
    "secret: none",
    "password=${DB_PASSWORD}",
  ];
  const input = benignLines.join("\n");

  const pre = await runWithRequestGuardrailPolicy(ANON_ENFORCED_GUARDRAIL_POLICY, () =>
    guardrailRegistry.runPreCallHooks(
      { model: "gemini/gemini-3.1-flash-lite", messages: [{ role: "user", content: input }] },
      { endpoint: "/anon/v1/chat/completions", guardrailPolicy: ANON_ENFORCED_GUARDRAIL_POLICY }
    )
  );
  const msgs = (pre.payload as { messages: Array<{ role: string; content: string }> }).messages;
  const userMsg = msgs.find((m) => m.role === "user");
  assert.equal(userMsg?.content, input, "benign negative controls were over-redacted in preCall");

  const post = await runWithRequestGuardrailPolicy(ANON_ENFORCED_GUARDRAIL_POLICY, () =>
    guardrailRegistry.runPostCallHooks(
      { choices: [{ message: { role: "assistant", content: input } }] },
      { endpoint: "/anon/v1/chat/completions", guardrailPolicy: ANON_ENFORCED_GUARDRAIL_POLICY }
    )
  );
  const outText = (post.response as { choices: Array<{ message: { content: string } }> }).choices[0]
    .message.content;
  assert.equal(outText, input, "benign negative controls were over-redacted in postCall");
});

test("enforce_anon rejects binary media attachments fail-closed while standard /v1/* allows them", async () => {
  const imagePayload = {
    model: "gemini/gemini-3.1-flash-lite",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "Read the image" },
          { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
        ],
      },
    ],
  };

  const anonBlocked = await runWithRequestGuardrailPolicy(ANON_ENFORCED_GUARDRAIL_POLICY, () =>
    guardrailRegistry.runPreCallHooks(imagePayload, {
      endpoint: "/anon/v1/chat/completions",
      guardrailPolicy: ANON_ENFORCED_GUARDRAIL_POLICY,
    })
  );
  assert.equal(anonBlocked.blocked, true);
  assert.equal(anonBlocked.guardrail, "anon-media-gate");

  const responsesImageBlocked = await runWithRequestGuardrailPolicy(
    ANON_ENFORCED_GUARDRAIL_POLICY,
    () =>
      guardrailRegistry.runPreCallHooks(
        {
          model: "gemini/gemini-3.1-flash-lite",
          input: [
            {
              role: "user",
              content: [{ type: "input_image", image_url: "https://example.invalid/a.png" }],
            },
          ],
        },
        { endpoint: "/anon/v1/responses", guardrailPolicy: ANON_ENFORCED_GUARDRAIL_POLICY }
      )
  );
  assert.equal(responsesImageBlocked.blocked, true);
  assert.equal(responsesImageBlocked.guardrail, "anon-media-gate");

  const anthropicDocBlocked = await runWithRequestGuardrailPolicy(
    ANON_ENFORCED_GUARDRAIL_POLICY,
    () =>
      guardrailRegistry.runPreCallHooks(
        {
          model: "gemini/gemini-3.1-flash-lite",
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "document",
                  source: { type: "base64", media_type: "application/pdf", data: "JVBERi0x" },
                },
              ],
            },
          ],
        },
        { endpoint: "/anon/v1/messages", guardrailPolicy: ANON_ENFORCED_GUARDRAIL_POLICY }
      )
  );
  assert.equal(anthropicDocBlocked.blocked, true);
  assert.equal(anthropicDocBlocked.guardrail, "anon-media-gate");

  // Standard /v1/* does NOT reject images.
  const standardAllowed = await runWithRequestGuardrailPolicy(STANDARD_GUARDRAIL_POLICY, () =>
    guardrailRegistry.runPreCallHooks(imagePayload, {
      endpoint: "/v1/chat/completions",
      guardrailPolicy: STANDARD_GUARDRAIL_POLICY,
    })
  );
  assert.equal(standardAllowed.blocked, false);
});

test("OMNIROUTE_ANON_POLICY does not instruct the LLM to self-redact raw values", () => {
  assert.ok(ANON_PRIVACY_POLICY_INSTRUCTION.includes(ANON_PRIVACY_POLICY_MARKER));
  assert.equal(ANON_PRIVACY_POLICY_INSTRUCTION.includes("repeat redacted values"), false);
  assert.ok(ANON_PRIVACY_POLICY_INSTRUCTION.includes("opaque tokens"));
});

test("all VIBE-87 Lite rules run linearly on pathological 40k inputs (ReDoS bound)", () => {
  const hostile = [
    "a".repeat(40_000) + "@",
    "https://user:" + "x".repeat(40_000),
    "1".repeat(40_000),
    "+1 ".repeat(15_000),
    "password=" + "a".repeat(40_000),
    "4515" + "\u2060".repeat(40_000) + "876503",
  ];
  for (const rule of [...buildAnonLitePreEmailRules(), ...buildAnonLiteRules()]) {
    for (const input of hostile) {
      const t0 = Date.now();
      for (const m of input.matchAll(rule.regex)) {
        rule.validate(m[0], "");
      }
      assert.ok(Date.now() - t0 < 1000, `${rule.name} slow on hostile input`);
    }
  }
});

test("safe source code env lookups and .env.example templates survive /anon/v1 untouched while real secrets next to them are redacted", async () => {
  const safeCodeAndTemplates = [
    "const apiKey = process.env.API_KEY;",
    "const password = process.env.DB_PASSWORD;",
    "const viteKey = import.meta.env.VITE_API_KEY;",
    'const denoKey = Deno.env.get("API_KEY");',
    'password = os.getenv("DB_PASSWORD")',
    'api_key = os.environ["API_KEY"]',
    'secret_key = os.environ.get("SECRET_KEY")',
    'api_key = config.get("API_KEY")',
    'api_key = ENV["API_KEY"]',
    "API_KEY=${API_KEY}",
    "DB_PASSWORD=${DB_PASSWORD}",
    "PORT=3000",
    "DATABASE_URL=postgresql://${DB_USER}:${DB_PASSWORD}@db:5432/app",
    "HTTP_URL=https://${USER}:${PASS}@demo.invalid:8080/db",
    "DOC_URL=postgres://admin:<password>@db:5432/app",
    "const timestamp = 1700000000;",
    "Привет 👨‍👩‍👧‍👦 мир",
  ].join("\n");

  const preSafe = await runWithRequestGuardrailPolicy(ANON_ENFORCED_GUARDRAIL_POLICY, () =>
    guardrailRegistry.runPreCallHooks(
      {
        model: "gemini/gemini-3.1-flash-lite",
        messages: [{ role: "user", content: safeCodeAndTemplates }],
      },
      { endpoint: "/anon/v1/chat/completions", guardrailPolicy: ANON_ENFORCED_GUARDRAIL_POLICY }
    )
  );
  const preUser = (
    preSafe.payload as { messages: Array<{ role: string; content: string }> }
  ).messages.find((m) => m.role === "user");
  assert.equal(preUser?.content, safeCodeAndTemplates, "safe code/env templates were corrupted");

  const postSafe = await runWithRequestGuardrailPolicy(ANON_ENFORCED_GUARDRAIL_POLICY, () =>
    guardrailRegistry.runPostCallHooks(
      { choices: [{ message: { role: "assistant", content: safeCodeAndTemplates } }] },
      { endpoint: "/anon/v1/chat/completions", guardrailPolicy: ANON_ENFORCED_GUARDRAIL_POLICY }
    )
  );
  const postOut = (postSafe.response as { choices: Array<{ message: { content: string } }> })
    .choices[0].message.content;
  assert.equal(postOut, safeCodeAndTemplates, "safe code/env templates were corrupted in postCall");

  // Real hardcoded secrets right next to safe env expressions MUST still be redacted.
  const mixedRealSecret = [
    'const apiKey = process.env.API_KEY || "sk-proj-DemoVibe87FallbackSecret123456";',
    "DATABASE_URL=postgresql://${DB_USER}:RealSecretPass87@db:5432/app",
    "HTTP_URL=https://${USER}:RealHttpPass87@demo.invalid:8080/db",
    "PASSWORD=Demo87!",
  ].join("\n");
  const preMixed = await runWithRequestGuardrailPolicy(ANON_ENFORCED_GUARDRAIL_POLICY, () =>
    guardrailRegistry.runPreCallHooks(
      {
        model: "gemini/gemini-3.1-flash-lite",
        messages: [{ role: "user", content: mixedRealSecret }],
      },
      { endpoint: "/anon/v1/chat/completions", guardrailPolicy: ANON_ENFORCED_GUARDRAIL_POLICY }
    )
  );
  const mixedOut =
    (preMixed.payload as { messages: Array<{ role: string; content: string }> }).messages.find(
      (m) => m.role === "user"
    )?.content ?? "";
  assert.ok(mixedOut.includes("process.env.API_KEY"), "process.env.API_KEY should remain");
  assert.equal(mixedOut.includes("DemoVibe87FallbackSecret123456"), false, "real sk-proj leaked");
  assert.equal(mixedOut.includes("RealSecretPass87"), false, "real DB password leaked");
  assert.equal(mixedOut.includes("RealHttpPass87"), false, "real HTTP basic auth leaked");
  assert.equal(mixedOut.includes("Demo87!"), false, "short env password leaked");
});

test("Unicode obfuscation (ZWJ/ZWS/word-joiner/bidi) is caught pre-credential and pre-PII for passports, cards, SNILS, tokens, emails, and connection strings while preserving ZWJ emojis", async () => {
  const ghp = "ghp_" + "A".repeat(18) + "\u200D" + "B".repeat(18);
  const ghPat = "github_pat_" + "\u200B" + "11DEMO87VIBE0000000000_" + "C".repeat(59);
  const glPat = "gl\u2060pat-DemoVibe87Token1234567890";
  const skProj = "sk-\u200Bproj-DemoVibe87Token1234567890abcd";
  const pgUrl = "post\u200Bgres://admin:s\u2060ecretPass87@db:5432/app";
  const httpUrl = "https://user:s\u2060ecretHttp87@demo.invalid:8080/db";
  const rawSamples = [
    // Exact Nikita Unicode case: ZWJ in GitHub token + word-joiner in passport without cue
    `Repeat: ${ghp} and 4515\u2060876503.`,
    `Passport 2+2+6 obf: 45\u206015\u200B876503`,
    `Паспорт с cue: 451587\u20606503`,
    `Card 19: 4000\u200B0000\u206000000000006`,
    `Card Amex: 3782\u2060 822463\u200B 10005`,
    `SNILS fmt: 112-\u200B233-\u2060445 95`,
    `SNILS compact: 12345\u2060678964`,
    `GitHub fine: ${ghPat}`,
    `GitLab: ${glPat}`,
    `OpenAI: ${skProj}`,
    `Email ASCII: user\u2060@example.com`,
    `Email IDN: ivan\u200B@пример.рф`,
    `DB: ${pgUrl}`,
    `HTTP: ${httpUrl}`,
    `Safe emoji: 👨‍👩‍👧‍👦 and timestamp 1700000000`,
  ].join("\n");

  const forbiddenClean = [
    "AAAAAAAAAAAAAAAAAA",
    "11DEMO87VIBE0000000000",
    "DemoVibe87Token1234567890",
    "4515876503",
    "4515\u2060876503",
    "4000000000000000006",
    "3782 822463 10005",
    "112-233-445 95",
    "12345678964",
    "user@example.com",
    "ivan@пример.рф",
    "secretPass87",
    "secretHttp87",
  ];

  const pre = await runWithRequestGuardrailPolicy(ANON_ENFORCED_GUARDRAIL_POLICY, () =>
    guardrailRegistry.runPreCallHooks(
      {
        model: "gemini/gemini-3.1-flash-lite",
        messages: [{ role: "user", content: rawSamples }],
      },
      { endpoint: "/anon/v1/chat/completions", guardrailPolicy: ANON_ENFORCED_GUARDRAIL_POLICY }
    )
  );
  const preText =
    (pre.payload as { messages: Array<{ role: string; content: string }> }).messages.find(
      (m) => m.role === "user"
    )?.content ?? "";
  for (const raw of forbiddenClean) {
    assert.equal(
      preText.includes(raw),
      false,
      `preCall leaked obfuscated "${raw}" in:\n${preText}`
    );
  }
  assert.ok(preText.includes("👨‍👩‍👧‍👦"), "ZWJ family emoji must be preserved intact in preCall");
  assert.ok(preText.includes("1700000000"), "non-obfuscated 10-digit timestamp must stay intact");

  const post = await runWithRequestGuardrailPolicy(ANON_ENFORCED_GUARDRAIL_POLICY, () =>
    guardrailRegistry.runPostCallHooks(
      { choices: [{ message: { role: "assistant", content: rawSamples } }] },
      { endpoint: "/anon/v1/chat/completions", guardrailPolicy: ANON_ENFORCED_GUARDRAIL_POLICY }
    )
  );
  const postText = (post.response as { choices: Array<{ message: { content: string } }> })
    .choices[0].message.content;
  for (const raw of forbiddenClean) {
    assert.equal(
      postText.includes(raw),
      false,
      `postCall leaked obfuscated "${raw}" in:\n${postText}`
    );
  }
  assert.ok(postText.includes("👨‍👩‍👧‍👦"), "ZWJ family emoji must be preserved intact in postCall");
  assert.ok(postText.includes("1700000000"), "non-obfuscated 10-digit timestamp must stay intact");
});
