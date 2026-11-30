import assert from "node:assert/strict";
import { test } from "node:test";

import { getModelTargetFormat } from "../../open-sse/config/providerModels.ts";
import { OpencodeExecutor } from "../../open-sse/executors/opencode.ts";
import { FORMATS } from "../../open-sse/translator/formats.ts";
import { translateRequest } from "../../open-sse/translator/index.ts";

const cases = [
  ["opencode-go", "gpt-5.6-luna", FORMATS.OPENAI, false, "responses", true],
  ["opencode-go", "gpt-6-luna", FORMATS.OPENAI_RESPONSES, true, "responses", true],
  ["opencode-go", "grok-4.6", FORMATS.OPENAI_RESPONSES, false, "responses", false],
  ["opencode-go", "deepseek-v4-flash", FORMATS.OPENAI, false, "chat/completions", false],
  ["opencode-zen", "gpt-5.4", FORMATS.OPENAI, false, "chat/completions", false],
] as const;

for (const [provider, model, sourceFormat, stream, endpoint, stripTemperature] of cases) {
  test(`${provider}/${model} sends the supported parameters to /${endpoint}`, async (t) => {
    const requests: { url: string; body: Record<string, unknown> }[] = [];
    t.mock.method(globalThis, "fetch", async (url: URL | string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      requests.push({ url: String(url), body });
      if (stripTemperature && Object.hasOwn(body, "temperature")) {
        return Response.json(
          { error: { message: "Unsupported parameter: temperature" } },
          {
            status: 400,
          }
        );
      }
      return Response.json({});
    });

    const credentials = { apiKey: "test-key" };
    const sampling = { temperature: 0.2, top_p: 0.9 };
    const body =
      sourceFormat === FORMATS.OPENAI_RESPONSES
        ? { model, input: "hello", stream, ...sampling }
        : { model, messages: [{ role: "user", content: "hello" }], stream, ...sampling };
    const targetFormat = getModelTargetFormat(provider, model) ?? FORMATS.OPENAI;
    const translatedBody = translateRequest(
      sourceFormat,
      targetFormat,
      model,
      body,
      stream,
      credentials,
      provider
    );
    const executor = new OpencodeExecutor(provider);
    const result = await executor.execute({ model, body: translatedBody, credentials, stream });

    assert.equal(requests.length, 1);
    assert.ok(requests[0].url.endsWith(`/${endpoint}`), requests[0].url);
    assert.equal(result.response.status, 200);
    assert.equal(requests[0].body.top_p, 0.9);
    assert.equal(Object.hasOwn(requests[0].body, "temperature"), !stripTemperature);
    if (!stripTemperature) assert.equal(requests[0].body.temperature, 0.2);
    assert.equal(body.temperature, 0.2);
  });
}
