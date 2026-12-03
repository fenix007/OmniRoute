import assert from "node:assert/strict";
import { test } from "node:test";

import { normalizeResponsesToolChoice } from "../../open-sse/translator/request/openai-responses/helpers.ts";
import { openaiToOpenAIResponsesRequest } from "../../open-sse/translator/request/openai-responses/toResponses.ts";

const model = "gpt-6.2-sol";

function translateChat(body: Record<string, unknown>) {
  return openaiToOpenAIResponsesRequest(
    model,
    { messages: [{ role: "user", content: "Use the requested tool" }], ...body },
    true,
    {}
  ) as Record<string, unknown>;
}

const allowedTools = {
  type: "allowed_tools",
  mode: "required",
  tools: [{ type: "function", namespace: "workspace", name: "read_file" }],
};

for (const mode of ["auto", "required", "none"]) {
  test(`Chat to Responses preserves ${mode} as a string`, () => {
    assert.equal(translateChat({ tool_choice: mode }).tool_choice, mode);
    assert.equal(translateChat({ tool_choice: { type: mode } }).tool_choice, mode);
  });
}

test("Chat to Responses flattens a named choice and aligns it with its trimmed declaration", () => {
  const result = translateChat({
    tools: [{ type: "function", function: { name: " read_file " } }],
    tool_choice: { type: "function", function: { name: " read_file " } },
  });
  assert.deepEqual(result.tool_choice, { type: "function", name: "read_file" });
  assert.deepEqual(result.tools, [
    {
      type: "function",
      name: "read_file",
      description: "",
      parameters: undefined,
      strict: undefined,
    },
  ]);
});

test("Chat to Responses preserves extra fields when flattening and leaves flat/unknown choices intact", () => {
  const nestedWithNamespace = {
    type: "function",
    namespace: "workspace",
    function: { name: " read_file " },
  };
  assert.deepEqual(translateChat({ tool_choice: nestedWithNamespace }).tool_choice, {
    type: "function",
    namespace: "workspace",
    name: "read_file",
  });

  const flatChoice = { type: "function", namespace: "workspace", name: "read_file" };
  const unknownChoice = { type: "provider_choice", function: { name: "read_file" } };
  for (const choice of [flatChoice, allowedTools, unknownChoice]) {
    assert.deepEqual(translateChat({ tool_choice: choice }).tool_choice, choice);
  }
  assert.equal(Object.hasOwn(translateChat({}), "tool_choice"), false);
});

test("normalizeResponsesToolChoice leaves malformed or empty nested function names unchanged", () => {
  const emptyNested = { type: "function", function: { name: "   " } };
  assert.equal(normalizeResponsesToolChoice(emptyNested), emptyNested);

  const modeWithName = { type: "auto", name: "custom" };
  assert.equal(normalizeResponsesToolChoice(modeWithName), modeWithName);

  const alreadyFlatWithExtraNested = {
    type: "function",
    name: "keep_me",
    function: { name: "ignore_me" },
  };
  assert.equal(
    normalizeResponsesToolChoice(alreadyFlatWithExtraNested),
    alreadyFlatWithExtraNested
  );
});
