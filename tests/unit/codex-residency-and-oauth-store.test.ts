import test from "node:test";
import assert from "node:assert/strict";

import { CodexExecutor } from "../../open-sse/executors/codex.ts";
import {
  applyCodexResidencyHeader,
  canUseCodexStoreOptIn,
  codexResidencyFromToken,
} from "../../open-sse/utils/codexAccount.ts";

const RESIDENCY_HEADER = "x-openai-internal-codex-residency";

function makeJwt(authClaims: Record<string, unknown>): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return [
    encode({ alg: "RS256", typ: "JWT" }),
    encode({ sub: "user-1", "https://api.openai.com/auth": authClaims }),
    "signature",
  ].join(".");
}

function getHeaderCaseInsensitive(
  headers: Record<string, string>,
  target: string
): string | undefined {
  const lower = target.toLowerCase();
  const key = Object.keys(headers).find((name) => name.toLowerCase() === lower);
  return key ? headers[key] : undefined;
}

test("CodexExecutor.buildHeaders declares chatgpt_data_residency from the OAuth access token", () => {
  const executor = new CodexExecutor();
  const headers = executor.buildHeaders(
    {
      accessToken: makeJwt({
        chatgpt_account_id: "acct_eu_1",
        chatgpt_data_residency: "eu",
      }),
    },
    true
  );

  assert.equal(headers["chatgpt-account-id"], "acct_eu_1");
  assert.equal(headers[RESIDENCY_HEADER], "eu");
});

test("CodexExecutor.buildHeaders prefers chatgpt_data_residency over chatgpt_compute_residency", () => {
  const executor = new CodexExecutor();
  const headers = executor.buildHeaders(
    {
      accessToken: makeJwt({
        chatgpt_data_residency: "eu",
        chatgpt_compute_residency: "us",
      }),
    },
    true
  );

  assert.equal(headers[RESIDENCY_HEADER], "eu");
});

test("CodexExecutor.buildHeaders falls back to chatgpt_compute_residency when data residency is absent", () => {
  const executor = new CodexExecutor();
  const headers = executor.buildHeaders(
    {
      accessToken: makeJwt({
        chatgpt_compute_residency: "us_east-1",
      }),
    },
    true
  );

  assert.equal(headers[RESIDENCY_HEADER], "us_east-1");
});

test("CodexExecutor.buildHeaders omits residency for no_constraint, unsafe values, or malformed tokens", () => {
  const executor = new CodexExecutor();

  const cases = [
    makeJwt({ chatgpt_data_residency: "no_constraint", chatgpt_compute_residency: "eu" }),
    makeJwt({ chatgpt_data_residency: "NO_CONSTRAINT" }),
    makeJwt({ chatgpt_data_residency: "eu\r\nX-Injected: 1" }),
    makeJwt({ chatgpt_data_residency: "a".repeat(33) }),
    makeJwt({}),
    "not-a-jwt-token",
    "a.!!!not-json!!!.c",
  ];

  for (const accessToken of cases) {
    const headers = executor.buildHeaders({ accessToken }, true);
    assert.equal(getHeaderCaseInsensitive(headers, RESIDENCY_HEADER), undefined);
  }
});

test("CodexExecutor.buildHeaders tracks residency changes after OAuth token refresh", () => {
  const executor = new CodexExecutor();

  const first = executor.buildHeaders(
    { accessToken: makeJwt({ chatgpt_data_residency: "us" }) },
    true
  );
  const refreshed = executor.buildHeaders(
    { accessToken: makeJwt({ chatgpt_data_residency: "eu" }) },
    true
  );

  assert.equal(first[RESIDENCY_HEADER], "us");
  assert.equal(refreshed[RESIDENCY_HEADER], "eu");
});

test("CodexExecutor.transformRequest forces store=false for native OAuth credentials even with openaiStoreEnabled", () => {
  const executor = new CodexExecutor();
  const result = executor.transformRequest(
    "gpt-6.3-astra",
    {
      _nativeCodexPassthrough: true,
      instructions: "keep this",
      store: true,
      stream: false,
    },
    false,
    {
      requestEndpointPath: "/responses",
      accessToken: makeJwt({ chatgpt_account_id: "acct_1" }),
      providerSpecificData: { openaiStoreEnabled: true },
    }
  );

  assert.equal(result.store, false);
});

test("CodexExecutor.transformRequest forces store=false when both accessToken and apiKey are set", () => {
  const executor = new CodexExecutor();
  const result = executor.transformRequest(
    "gpt-6.3-astra",
    {
      _nativeCodexPassthrough: true,
      instructions: "keep this",
      stream: false,
    },
    false,
    {
      requestEndpointPath: "/responses",
      accessToken: "oauth-token",
      apiKey: "sk-codex-test",
      providerSpecificData: { openaiStoreEnabled: true },
    }
  );

  assert.equal(result.store, false);
});

test("CodexExecutor.transformRequest forces store=false when no credential class can opt in", () => {
  const executor = new CodexExecutor();
  const result = executor.transformRequest(
    "gpt-6.3-astra",
    {
      _nativeCodexPassthrough: true,
      instructions: "keep this",
      stream: false,
    },
    false,
    {
      requestEndpointPath: "/responses",
      providerSpecificData: { openaiStoreEnabled: true },
    }
  );

  assert.equal(result.store, false);
});

test("CodexExecutor.transformRequest keeps store=true for API-key credentials with openaiStoreEnabled", () => {
  const executor = new CodexExecutor();
  const result = executor.transformRequest(
    "gpt-6.3-astra",
    {
      _nativeCodexPassthrough: true,
      instructions: "keep this",
      stream: false,
    },
    false,
    {
      requestEndpointPath: "/responses",
      apiKey: "sk-codex-test",
      providerSpecificData: { openaiStoreEnabled: true },
    }
  );

  assert.equal(result.store, true);
});

test("CodexExecutor.transformRequest omits store on /responses/compact even for API-key store opt-in", () => {
  const executor = new CodexExecutor();
  const result = executor.transformRequest(
    "gpt-6.3-astra",
    {
      _nativeCodexPassthrough: true,
      instructions: "keep this",
      store: true,
      stream: false,
    },
    false,
    {
      requestEndpointPath: "/responses/compact",
      apiKey: "sk-codex-test",
      providerSpecificData: { openaiStoreEnabled: true },
    }
  );

  assert.equal(result.store, undefined);
});

test("applyCodexResidencyHeader preserves an existing residency header case-insensitively", () => {
  const headers: Record<string, string> = {
    "X-OpenAI-Internal-Codex-Residency": "us",
  };
  applyCodexResidencyHeader(headers, makeJwt({ chatgpt_data_residency: "eu" }));

  assert.equal(headers["X-OpenAI-Internal-Codex-Residency"], "us");
  assert.equal(headers[RESIDENCY_HEADER], undefined);
});

test("codexResidencyFromToken trims valid values and rejects oversized JWT payloads", () => {
  assert.equal(codexResidencyFromToken(makeJwt({ chatgpt_data_residency: "  eu  " })), "eu");
  assert.equal(codexResidencyFromToken(null), null);

  const oversizedPayload = Buffer.from(
    JSON.stringify({
      padding: "x".repeat(17000),
      "https://api.openai.com/auth": { chatgpt_data_residency: "eu" },
    })
  ).toString("base64url");
  assert.equal(codexResidencyFromToken(`hdr.${oversizedPayload}.sig`), null);
});

test("canUseCodexStoreOptIn only enables store for API-key Codex credentials", () => {
  assert.equal(canUseCodexStoreOptIn(null), false);
  assert.equal(
    canUseCodexStoreOptIn({
      apiKey: "sk-test",
      providerSpecificData: { openaiStoreEnabled: false },
    }),
    false
  );
  assert.equal(
    canUseCodexStoreOptIn({
      apiKey: "sk-test",
      providerSpecificData: { openaiStoreEnabled: true },
    }),
    true
  );
  assert.equal(
    canUseCodexStoreOptIn({
      apiKey: "sk-test",
      accessToken: "oauth-token",
      providerSpecificData: { openaiStoreEnabled: true },
    }),
    false
  );
});
