import assert from "node:assert/strict";
import { test } from "node:test";

import { CodexExecutor, normalizeCodexTools } from "../../open-sse/executors/codex.ts";

test.after(async () => {
  const { resetDbInstance } = await import("../../src/lib/db/core.ts");
  resetDbInstance();
});

const stringArray = { type: "array", items: { type: "string" } };
const literalValues = {
  type: "object",
  const: { uniqueItems: true },
  default: { uniqueItems: true },
  enum: [{ uniqueItems: false }],
  examples: [{ uniqueItems: "uniqueItems" }],
};

const sourceParameters = {
  type: "object",
  required: ["uniqueItems"],
  properties: {
    uniqueItems: literalValues,
    nested: {
      type: "array",
      uniqueItems: true,
      items: { anyOf: [{ ...stringArray, uniqueItems: true }, { $ref: "#/$defs/uniqueItems" }] },
    },
    contained: { type: "array", contains: { ...stringArray, uniqueItems: true } },
    extra: {
      type: "object",
      additionalProperties: { ...stringArray, uniqueItems: true },
      patternProperties: { "^x-": { ...stringArray, uniqueItems: false } },
      dependentSchemas: { a: { ...stringArray, uniqueItems: true } },
    },
    conditional: {
      if: { ...stringArray, uniqueItems: true },
      then: { not: { ...stringArray, uniqueItems: true } },
      else: {
        oneOf: [{ ...stringArray, uniqueItems: true }],
        allOf: [{ ...stringArray, uniqueItems: false }],
      },
    },
    tuple: {
      type: "array",
      prefixItems: [{ ...stringArray, uniqueItems: true }],
    },
  },
  $defs: { uniqueItems: { ...stringArray, uniqueItems: false } },
  definitions: { uniqueItems: { ...stringArray, uniqueItems: true } },
};

const expectedParameters = {
  ...sourceParameters,
  properties: {
    uniqueItems: literalValues,
    nested: {
      type: "array",
      items: { anyOf: [stringArray, { $ref: "#/$defs/uniqueItems" }] },
    },
    contained: { type: "array", contains: stringArray },
    extra: {
      type: "object",
      additionalProperties: stringArray,
      patternProperties: { "^x-": stringArray },
      dependentSchemas: { a: stringArray },
    },
    conditional: {
      if: stringArray,
      then: { not: stringArray },
      else: { oneOf: [stringArray], allOf: [stringArray] },
    },
    tuple: {
      type: "array",
      prefixItems: [stringArray],
    },
  },
  $defs: { uniqueItems: stringArray },
  definitions: { uniqueItems: stringArray },
};

const nativeTool = {
  type: "function",
  name: "inspect",
  strict: false,
  parameters: sourceParameters,
};

const namespaceTool = {
  type: "namespace",
  name: "mcp",
  tools: [{ ...nativeTool, name: "check" }],
};

for (const [model, placement] of [
  ["gpt-6.2-sol", "tools"],
  ["gpt-6.2-sol", "additional_tools"],
] as const) {
  test(`Codex removes uniqueItems from ${placement} on the wire for ${model}`, async (t) => {
    const snapshot = structuredClone(sourceParameters);
    const userMessage = { type: "message", role: "user", content: "Inspect the payload." };
    const tools = [{ ...nativeTool }, { ...namespaceTool, tools: [{ ...namespaceTool.tools[0] }] }];
    const outboundTool = { ...nativeTool, parameters: expectedParameters };
    const outboundNamespace = {
      ...namespaceTool,
      tools: [{ ...outboundTool, name: "check" }],
    };
    const body =
      placement === "tools"
        ? {
            model,
            input: [userMessage],
            tools: [{ type: "function", function: tools[0] }, tools[1]],
          }
        : {
            model,
            _nativeCodexPassthrough: true,
            input: [{ type: "additional_tools", tools }, userMessage],
          };

    let serialized: string | undefined;
    t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
      assert.equal(typeof init?.body, "string");
      serialized = init?.body as string;
      return new Response(null, { status: 200 });
    });

    const result = await new CodexExecutor().execute({
      model,
      body,
      credentials: { accessToken: "codex-token" },
      stream: true,
    });

    assert.ok("response" in result);
    assert.equal(result.response.status, 200);
    assert.ok(serialized);
    const outgoing = JSON.parse(serialized);
    const outgoingTools =
      placement === "tools"
        ? outgoing.tools
        : outgoing.input.find((item: { type: string }) => item.type === "additional_tools")?.tools;
    assert.deepEqual(outgoingTools, [outboundTool, outboundNamespace]);
    assert.deepEqual(sourceParameters, snapshot);
  });
}

test("normalizeCodexTools strips uniqueItems without mutating shared caller schemas", () => {
  const sharedParams = structuredClone(sourceParameters);
  const snapshot = structuredClone(sourceParameters);
  const body: Record<string, unknown> = {
    tools: [
      { type: "function", name: "direct", parameters: sharedParams },
      {
        type: "namespace",
        name: "ns",
        tools: [{ type: "function", name: "nested", parameters: sharedParams }],
      },
    ],
    input: [
      {
        type: "additional_tools",
        tools: [{ type: "function", name: "extra", parameters: sharedParams }],
      },
    ],
  };

  normalizeCodexTools(body);

  const tools = body.tools as Array<Record<string, unknown>>;
  assert.deepEqual(tools[0].parameters, expectedParameters);
  assert.deepEqual(
    (tools[1].tools as Array<Record<string, unknown>>)[0].parameters,
    expectedParameters
  );
  const additional = (body.input as Array<Record<string, unknown>>)[0].tools as Array<
    Record<string, unknown>
  >;
  assert.deepEqual(additional[0].parameters, expectedParameters);
  assert.deepEqual(sharedParams, snapshot);
});

test("normalizeCodexTools preserves schema reference when uniqueItems is absent", () => {
  const cleanSchema = {
    type: "object",
    properties: {
      uniqueItems: { type: "boolean", default: true },
      tags: { type: "array", items: { type: "string" } },
    },
  };
  const body: Record<string, unknown> = {
    tools: [{ type: "function", name: "clean", parameters: cleanSchema }],
  };

  normalizeCodexTools(body);

  assert.equal((body.tools as Array<Record<string, unknown>>)[0].parameters, cleanSchema);
});
