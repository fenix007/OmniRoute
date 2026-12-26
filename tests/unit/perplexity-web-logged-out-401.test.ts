import test from "node:test";
import assert from "node:assert/strict";

const { PerplexityWebExecutor } = await import("../../open-sse/executors/perplexity-web.ts");
const { __setTlsFetchOverrideForTesting } =
  await import("../../open-sse/services/perplexityTlsClient.ts");

function makeSseBody(events: Array<Record<string, unknown>>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const payload =
    events.map((evt) => `event: message\r\ndata: ${JSON.stringify(evt)}\r\n\r\n`).join("") +
    "event: end_of_stream\r\n\r\n";
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(payload));
      controller.close();
    },
  });
}

test.afterEach(() => {
  __setTlsFetchOverrideForTesting(null);
  delete process.env.OMNIROUTE_PPLX_SSE_ENDPOINT;
});

test("session_logged_out upsell returns HTTP 401 before committing SSE in streaming mode", async () => {
  __setTlsFetchOverrideForTesting(async () => ({
    status: 200,
    headers: new Headers({ "Content-Type": "text/event-stream" }),
    text: null,
    body: makeSseBody([
      {
        backend_uuid: "uuid-logged-out-s",
        upsell_information: { name: "logged_out_upsell", upsell_type: "LOGIN" },
      },
    ]),
  }));

  const res = await new PerplexityWebExecutor().execute({
    model: "pplx-sonar",
    body: { messages: [{ role: "user", content: "hi" }], stream: true },
    stream: true,
    credentials: { apiKey: "expired-cookie" },
    signal: AbortSignal.timeout(10_000),
    log: null,
  } as never);

  assert.equal(res.response.status, 401);
  const body = (await res.response.json()) as { error: { code: string; type: string; message: string } };
  assert.equal(body.error.code, "session_logged_out");
  assert.equal(body.error.type, "upstream_error");
  assert.match(body.error.message, /logged out/i);
});

test("fraud_authwall upsell returns HTTP 401 in non-streaming mode", async () => {
  __setTlsFetchOverrideForTesting(async () => ({
    status: 200,
    headers: new Headers({ "Content-Type": "text/event-stream" }),
    text: null,
    body: makeSseBody([
      {
        backend_uuid: "uuid-authwall-ns",
        upsell_information: { name: "fraud_authwall", cta: "LOGIN" },
      },
    ]),
  }));

  const res = await new PerplexityWebExecutor().execute({
    model: "pplx-auto",
    body: { messages: [{ role: "user", content: "hi" }], stream: false },
    stream: false,
    credentials: { apiKey: "expired-cookie" },
    signal: AbortSignal.timeout(10_000),
    log: null,
  } as never);

  assert.equal(res.response.status, 401);
  const body = (await res.response.json()) as { error: { code: string } };
  assert.equal(body.error.code, "session_logged_out");
});

test("quota_exhausted upsell returns HTTP 429 before committing SSE in streaming mode", async () => {
  __setTlsFetchOverrideForTesting(async () => ({
    status: 200,
    headers: new Headers({ "Content-Type": "text/event-stream" }),
    text: null,
    body: makeSseBody([
      {
        error_code: "RATE_LIMIT",
        error_message: "Perplexity quota exhausted",
      },
    ]),
  }));

  const res = await new PerplexityWebExecutor().execute({
    model: "pplx-auto",
    body: { messages: [{ role: "user", content: "hi" }], stream: true },
    stream: true,
    credentials: { apiKey: "cookie" },
    signal: AbortSignal.timeout(10_000),
    log: null,
  } as never);

  assert.equal(res.response.status, 429);
  const body = (await res.response.json()) as { error: { code: string; type: string } };
  assert.equal(body.error.code, "quota_exhausted");
  assert.equal(body.error.type, "quota_exhausted");
});

test("positive streaming and non-streaming answers preserve first chunk after peek", async () => {
  const events = [
    {
      backend_uuid: "uuid-ok-1",
      blocks: [
        {
          intended_usage: "ask_text",
          markdown_block: { chunks: ["Hello from "], progress: "IN_PROGRESS" },
        },
      ],
    },
    {
      backend_uuid: "uuid-ok-1",
      status: "COMPLETED",
      blocks: [
        {
          intended_usage: "ask_text",
          markdown_block: { chunks: ["Hello from ", "Perplexity!"], progress: "DONE" },
        },
      ],
    },
  ];

  // Streaming
  __setTlsFetchOverrideForTesting(async () => ({
    status: 200,
    headers: new Headers({ "Content-Type": "text/event-stream" }),
    text: null,
    body: makeSseBody(events),
  }));
  const streamRes = await new PerplexityWebExecutor().execute({
    model: "pplx-sonar",
    body: { messages: [{ role: "user", content: "hi" }], stream: true },
    stream: true,
    credentials: { apiKey: "good-cookie" },
    signal: AbortSignal.timeout(10_000),
    log: null,
  } as never);
  assert.equal(streamRes.response.status, 200);
  const sseText = await streamRes.response.text();
  assert.match(sseText, /Hello from /);
  assert.match(sseText, /Perplexity!/);
  assert.match(sseText, /data: \[DONE\]/);

  // Non-streaming
  __setTlsFetchOverrideForTesting(async () => ({
    status: 200,
    headers: new Headers({ "Content-Type": "text/event-stream" }),
    text: null,
    body: makeSseBody(events),
  }));
  const nsRes = await new PerplexityWebExecutor().execute({
    model: "pplx-sonar",
    body: { messages: [{ role: "user", content: "hi" }], stream: false },
    stream: false,
    credentials: { apiKey: "good-cookie" },
    signal: AbortSignal.timeout(10_000),
    log: null,
  } as never);
  assert.equal(nsRes.response.status, 200);
  const nsJson = (await nsRes.response.json()) as {
    choices: Array<{ message: { content: string }; finish_reason: string }>;
  };
  assert.equal(nsJson.choices[0].message.content, "Hello from Perplexity!");
  assert.equal(nsJson.choices[0].finish_reason, "stop");
});

test("OMNIROUTE_PPLX_SSE_ENDPOINT overrides target URL when set", async () => {
  let capturedUrl = "";
  process.env.OMNIROUTE_PPLX_SSE_ENDPOINT = "http://127.0.0.1:18999/rest/sse/perplexity_ask";
  __setTlsFetchOverrideForTesting(async (url) => {
    capturedUrl = url;
    return {
      status: 200,
      headers: new Headers({ "Content-Type": "text/event-stream" }),
      text: null,
      body: makeSseBody([
        {
          backend_uuid: "uuid-env",
          status: "COMPLETED",
          blocks: [{ intended_usage: "ask_text", markdown_block: { chunks: ["OK-env"], progress: "DONE" } }],
        },
      ]),
    };
  });

  const res = await new PerplexityWebExecutor().execute({
    model: "pplx-sonar",
    body: { messages: [{ role: "user", content: "hi" }], stream: false },
    stream: false,
    credentials: { apiKey: "good-cookie" },
    signal: AbortSignal.timeout(10_000),
    log: null,
  } as never);

  assert.equal(capturedUrl, "http://127.0.0.1:18999/rest/sse/perplexity_ask");
  assert.equal(res.url, "http://127.0.0.1:18999/rest/sse/perplexity_ask");
  assert.equal(res.response.status, 200);
});
