import assert from "node:assert/strict";
import { test } from "node:test";

import {
  hasTypedGoogleRpcTosViolation,
  isForbiddenRetryableWithoutProject,
  parseGoogleDurationMs,
  parseGoogleStructuredRetryDelayMs,
  resolveAntigravityBodyRetryMs,
} from "../../open-sse/services/antigravityRpcErrors.ts";
import {
  classifyProviderError,
  PROVIDER_ERROR_TYPES,
} from "../../open-sse/services/errorClassifier.ts";

const ERROR_INFO_TYPE = "type.googleapis.com/google.rpc.ErrorInfo";
const RETRY_INFO_TYPE = "type.googleapis.com/google.rpc.RetryInfo";

test("typed 403 TOS_VIOLATION envelopes classify as ACCOUNT_DEACTIVATED across all wrapper shapes", () => {
  const envelopes = [
    // Standard error.details envelope without inner code/status
    {
      error: {
        message: "Access denied",
        details: [
          {
            "@type": ERROR_INFO_TYPE,
            reason: "TOS_VIOLATION",
            metadata: { appeal_url: "https://example.test/appeal" },
          },
        ],
      },
    },
    // Wrapped response.error.details envelope
    {
      response: {
        error: {
          details: [{ "@type": ERROR_INFO_TYPE, reason: "TOS_VIOLATION" }],
        },
      },
    },
    // Flat top-level details envelope
    {
      details: [{ "@type": ERROR_INFO_TYPE, reason: "TOS_VIOLATION" }],
    },
  ];

  for (const body of envelopes) {
    assert.equal(hasTypedGoogleRpcTosViolation(403, body), true);
    assert.equal(hasTypedGoogleRpcTosViolation(403, JSON.stringify(body)), true);
    assert.equal(
      classifyProviderError(403, body, "antigravity"),
      PROVIDER_ERROR_TYPES.ACCOUNT_DEACTIVATED
    );
    assert.equal(classifyProviderError(403, body, "agy"), PROVIDER_ERROR_TYPES.ACCOUNT_DEACTIVATED);
  }
});

test("untyped legacy TOS_VIOLATION details and non-403 statuses do not quarantine credentials", () => {
  const untyped = {
    error: {
      code: 403,
      status: "PERMISSION_DENIED",
      message: "Forbidden",
      details: [{ reason: "TOS_VIOLATION" }],
    },
  };
  assert.equal(hasTypedGoogleRpcTosViolation(403, untyped), false);
  assert.equal(
    classifyProviderError(403, untyped, "antigravity"),
    PROVIDER_ERROR_TYPES.PROJECT_ROUTE_ERROR
  );

  const typedNon403 = {
    error: {
      details: [{ "@type": ERROR_INFO_TYPE, reason: "TOS_VIOLATION" }],
    },
  };
  assert.equal(hasTypedGoogleRpcTosViolation(400, typedNon403), false);
  assert.equal(hasTypedGoogleRpcTosViolation(429, typedNon403), false);
  assert.notEqual(
    classifyProviderError(429, typedNon403, "antigravity"),
    PROVIDER_ERROR_TYPES.ACCOUNT_DEACTIVATED
  );
});

test("parseGoogleDurationMs parses Go/Protobuf compound and fractional durations", () => {
  assert.equal(parseGoogleDurationMs("0s"), 0);
  assert.equal(parseGoogleDurationMs("500ms"), 500);
  assert.equal(parseGoogleDurationMs("1.5s"), 1500);
  assert.equal(parseGoogleDurationMs("42s"), 42_000);
  assert.equal(parseGoogleDurationMs("2m30s"), 150_000);
  assert.equal(parseGoogleDurationMs("1h2m3s"), 3_723_000);
  assert.equal(parseGoogleDurationMs(" 10S "), 10_000);
  assert.equal(parseGoogleDurationMs(""), null);
  assert.equal(parseGoogleDurationMs("-5s"), null);
  assert.equal(parseGoogleDurationMs("invalid"), null);
  assert.equal(parseGoogleDurationMs(123), null);
});

test("parseGoogleStructuredRetryDelayMs honors snake_case retry_delay and quota_reset_delay with camelCase precedence", () => {
  // snake_case RetryInfo
  assert.equal(
    parseGoogleStructuredRetryDelayMs({
      error: {
        details: [{ "@type": RETRY_INFO_TYPE, retry_delay: "45s" }],
      },
    }),
    45_000
  );

  // snake_case ErrorInfo metadata.quota_reset_delay wrapped in response.error
  assert.equal(
    parseGoogleStructuredRetryDelayMs({
      response: {
        error: {
          details: [
            {
              "@type": ERROR_INFO_TYPE,
              reason: "RATE_LIMIT_EXCEEDED",
              metadata: { quota_reset_delay: "2m15s" },
            },
          ],
        },
      },
    }),
    135_000
  );

  // camelCase takes precedence over snake_case when valid
  assert.equal(
    parseGoogleStructuredRetryDelayMs({
      error: {
        details: [{ "@type": RETRY_INFO_TYPE, retryDelay: "12s", retry_delay: "90s" }],
      },
    }),
    12_000
  );

  // Falls back to snake_case when camelCase is invalid/empty
  assert.equal(
    parseGoogleStructuredRetryDelayMs({
      error: {
        details: [{ "@type": RETRY_INFO_TYPE, retryDelay: "bad", retry_delay: "18s" }],
      },
    }),
    18_000
  );

  // Picks the maximum delay across multiple structured detail entries
  assert.equal(
    parseGoogleStructuredRetryDelayMs({
      error: {
        details: [
          { "@type": RETRY_INFO_TYPE, retry_delay: "10s" },
          { "@type": ERROR_INFO_TYPE, metadata: { quota_reset_delay: "1m5s" } },
          { "@type": RETRY_INFO_TYPE, retryDelay: "25s" },
        ],
      },
    }),
    65_000
  );
});

test("resolveAntigravityBodyRetryMs prefers structured delays, bounds 0s burst, and falls back to prose", () => {
  const fallback = (msg: string) => (msg.includes("after 30s") ? 30_000 : null);

  assert.equal(
    resolveAntigravityBodyRetryMs(
      { error: { details: [{ "@type": RETRY_INFO_TYPE, retry_delay: "15s" }] } },
      "Rate limited",
      fallback
    ),
    15_000
  );

  // 0s structured delay maps to 2s burst minimum backoff (consistent with prose "after 0s")
  assert.equal(
    resolveAntigravityBodyRetryMs(
      { error: { details: [{ "@type": RETRY_INFO_TYPE, retry_delay: "0s" }] } },
      "Rate limited",
      fallback
    ),
    2_000
  );

  // Falls back to prose parser when no structured delay is present
  assert.equal(
    resolveAntigravityBodyRetryMs(
      { error: { message: "Quota resets after 30s" } },
      "Quota resets after 30s",
      fallback
    ),
    30_000
  );
});

test("isForbiddenRetryableWithoutProject skips retry on typed 403 TOS_VIOLATION and retries recoverable 403", async () => {
  const withProject = { "x-goog-user-project": "proj-123" };
  const tosResponse = new Response(
    JSON.stringify({
      error: {
        details: [{ "@type": ERROR_INFO_TYPE, reason: "TOS_VIOLATION" }],
      },
    }),
    { status: 403 }
  );
  assert.equal(await isForbiddenRetryableWithoutProject(tosResponse, withProject), false);

  const recoverableResponse = new Response(
    JSON.stringify({
      error: { status: "PERMISSION_DENIED", details: [{ reason: "SERVICE_DISABLED" }] },
    }),
    { status: 403 }
  );
  assert.equal(await isForbiddenRetryableWithoutProject(recoverableResponse, withProject), true);
  assert.equal(await isForbiddenRetryableWithoutProject(recoverableResponse, {}), false);
  assert.equal(
    await isForbiddenRetryableWithoutProject(new Response("ok", { status: 200 }), withProject),
    false
  );
});

test("typed 403 contact-support TOS violation reasons classify as ACCOUNT_DEACTIVATED and block project retry", async () => {
  const withProject = { "x-goog-user-project": "proj-123" };
  const contactSupportReasons = [
    "TOS_VIOLATION_CONTACT_SUPPORT",
    "WORKSPACE_TOS_VIOLATION_CONTACT_SUPPORT",
    " tos_violation_contact_support ",
    " workspace_tos_violation_contact_support ",
  ];

  for (const reason of contactSupportReasons) {
    const body = {
      error: {
        code: 403,
        status: "PERMISSION_DENIED",
        message: "Access denied",
        details: [
          {
            "@type": ERROR_INFO_TYPE,
            reason,
            domain: "cloudcode-pa.googleapis.com",
            metadata: { appeal_url: "https://example.test/support-appeal" },
          },
        ],
      },
    };

    assert.equal(hasTypedGoogleRpcTosViolation(403, body), true, reason);
    assert.equal(
      classifyProviderError(403, body, "antigravity"),
      PROVIDER_ERROR_TYPES.ACCOUNT_DEACTIVATED,
      `antigravity: ${reason}`
    );
    assert.equal(
      classifyProviderError(403, body, "agy"),
      PROVIDER_ERROR_TYPES.ACCOUNT_DEACTIVATED,
      `agy: ${reason}`
    );
    assert.equal(
      await isForbiddenRetryableWithoutProject(
        new Response(JSON.stringify(body), { status: 403 }),
        withProject
      ),
      false,
      `no project retry: ${reason}`
    );
    assert.equal(hasTypedGoogleRpcTosViolation(429, body), false, `non-403: ${reason}`);
  }

  // Untyped legacy contact-support reason must not trigger quarantine
  const untyped = {
    error: {
      code: 403,
      details: [{ reason: "TOS_VIOLATION_CONTACT_SUPPORT" }],
    },
  };
  assert.equal(hasTypedGoogleRpcTosViolation(403, untyped), false);
});
