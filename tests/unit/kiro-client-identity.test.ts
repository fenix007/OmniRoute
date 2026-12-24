import test from "node:test";
import assert from "node:assert/strict";

import {
  KIRO_IDE_VERSION_PIN,
  KIRO_VERSION_GATE_TEXT,
  buildKiroUserAgentHeaders,
  getKiroIdeVersion,
  isNewerKiroVersion,
  kiroUserAgentIdeVersion,
  kiroVersionGateHint,
  resolveKiroUserAgentOverride,
} from "../../open-sse/config/kiroClientIdentity.ts";
import {
  KIRO_AMZ_USER_AGENT,
  KIRO_SDK_USER_AGENT,
  getKiroServiceHeaders,
} from "../../open-sse/config/providerHeaderProfiles.ts";
import { KiroExecutor } from "../../open-sse/executors/kiro.ts";
import {
  clearKiroModelCache,
  fetchKiroAvailableModels,
} from "../../open-sse/services/kiroModels.ts";
import { getKiroUsage } from "../../open-sse/services/usage/kiro.ts";

test("KIRO_IDE_VERSION_PIN is updated to 1.7.76 and shared with providerHeaderProfiles", () => {
  assert.equal(KIRO_IDE_VERSION_PIN, "1.7.76");
  assert.match(KIRO_SDK_USER_AGENT, /api\/codewhispererstreaming#1\.0\.0 m\/E KiroIDE-1\.7\.76$/);
  assert.equal(KIRO_AMZ_USER_AGENT, "aws-sdk-js/1.0.0 KiroIDE-1.7.76");

  const serviceHeaders = getKiroServiceHeaders("application/json");
  assert.equal(serviceHeaders["User-Agent"], KIRO_SDK_USER_AGENT);
  assert.equal(serviceHeaders["X-Amz-User-Agent"], KIRO_AMZ_USER_AGENT);
});

test("isNewerKiroVersion and getKiroIdeVersion accept only strictly newer dotted triples", () => {
  assert.equal(isNewerKiroVersion("1.7.77", "1.7.76"), true);
  assert.equal(isNewerKiroVersion("1.8.0", "1.7.76"), true);
  assert.equal(isNewerKiroVersion("2.0.0", "1.7.76"), true);
  assert.equal(isNewerKiroVersion("1.7.76", "1.7.76"), false);
  assert.equal(isNewerKiroVersion("1.7.2", "1.7.76"), false);
  assert.equal(isNewerKiroVersion("0.10.32", "1.7.76"), false);
  assert.equal(isNewerKiroVersion("not-a-version", "1.7.76"), false);

  assert.equal(getKiroIdeVersion("1.8.0"), "1.8.0");
  assert.equal(getKiroIdeVersion("1.7.76"), KIRO_IDE_VERSION_PIN);
  assert.equal(getKiroIdeVersion("1.7.25"), KIRO_IDE_VERSION_PIN);
  assert.equal(getKiroIdeVersion("1.7.2"), KIRO_IDE_VERSION_PIN);
  assert.equal(getKiroIdeVersion("1.0.0"), KIRO_IDE_VERSION_PIN);
  assert.equal(getKiroIdeVersion("bad"), KIRO_IDE_VERSION_PIN);
});

test("resolveKiroUserAgentOverride rejects legacy and stale UAs, accepts strictly newer KiroIDE UAs", () => {
  assert.equal(resolveKiroUserAgentOverride("AWS-SDK-JS/3.0.0 kiro-ide/1.0.0"), null);
  assert.equal(resolveKiroUserAgentOverride("aws-sdk-js/1.0.0 KiroIDE"), null);
  assert.equal(resolveKiroUserAgentOverride("aws-sdk-js/1.0.0 KiroIDE-1.4.121-abc"), null);
  assert.equal(resolveKiroUserAgentOverride("aws-sdk-js/1.0.0 KiroIDE-1.7.76-abc"), null);
  assert.equal(resolveKiroUserAgentOverride("aws-sdk-js/1.0.0 KiroIDE-1.7.2-abc"), null);
  assert.equal(resolveKiroUserAgentOverride("aws-sdk-js/1.0.0 KiroIDE-1.8.0\r\nInjected: 1"), null);

  const newer =
    "aws-sdk-js/1.0.0 ua/2.1 os/windows#10.0.26200 lang/js md/nodejs#22.21.1 api/codewhispererstreaming#1.0.0 m/E KiroIDE-1.8.0";
  assert.equal(resolveKiroUserAgentOverride(newer), newer);
  assert.equal(kiroUserAgentIdeVersion(newer), "1.8.0");
});

test("buildKiroUserAgentHeaders supports streaming/runtime clients and optional machineId", () => {
  const streaming = buildKiroUserAgentHeaders({ client: "streaming", machineId: "deadbeef" });
  assert.match(
    streaming["User-Agent"],
    /api\/codewhispererstreaming#1\.0\.0 m\/E KiroIDE-1\.7\.76-deadbeef$/
  );
  assert.equal(streaming["X-Amz-User-Agent"], "aws-sdk-js/1.0.0 KiroIDE-1.7.76-deadbeef");

  const runtime = buildKiroUserAgentHeaders({ client: "runtime", machineId: "cafebabe" });
  assert.match(
    runtime["User-Agent"],
    /api\/codewhispererruntime#1\.0\.0 m\/N,E KiroIDE-1\.7\.76-cafebabe$/
  );
  assert.equal(runtime["X-Amz-User-Agent"], "aws-sdk-js/1.0.0 KiroIDE-1.7.76-cafebabe");
});

test("kiroVersionGateHint detects AWS version gate message", () => {
  assert.equal(kiroVersionGateHint("unrelated 400 error"), null);
  const hint = kiroVersionGateHint(`${KIRO_VERSION_GATE_TEXT}. Please update.`);
  assert.ok(hint);
  assert.match(hint, /KIRO_IDE_VERSION/);
});

test("KiroExecutor.buildHeaders emits deterministic per-connection KiroIDE-1.7.76 headers and ignores stale KIRO_USER_AGENT", () => {
  const prevUa = process.env.KIRO_USER_AGENT;
  const prevVer = process.env.KIRO_IDE_VERSION;
  try {
    process.env.KIRO_USER_AGENT = "AWS-SDK-JS/3.0.0 kiro-ide/1.0.0";
    delete process.env.KIRO_IDE_VERSION;

    const executor = new KiroExecutor();
    const h1 = executor.buildHeaders({
      connectionId: "conn-alpha",
      accessToken: "tok-1",
    });
    const h2 = executor.buildHeaders({
      connectionId: "conn-alpha",
      accessToken: "tok-1",
    });
    const h3 = executor.buildHeaders({
      connectionId: "conn-beta",
      accessToken: "tok-2",
    });

    assert.match(h1["User-Agent"], /KiroIDE-1\.7\.76-[a-f0-9]{64}$/);
    assert.match(h1["X-Amz-User-Agent"], /^aws-sdk-js\/1\.0\.0 KiroIDE-1\.7\.76-[a-f0-9]{64}$/);
    assert.equal(h1["User-Agent"], h2["User-Agent"]);
    assert.notEqual(h1["User-Agent"], h3["User-Agent"]);

    process.env.KIRO_IDE_VERSION = "1.8.0";
    const hNewer = executor.buildHeaders({
      connectionId: "conn-alpha",
      accessToken: "tok-1",
    });
    assert.match(hNewer["User-Agent"], /KiroIDE-1\.8\.0-[a-f0-9]{64}$/);
    assert.match(hNewer["X-Amz-User-Agent"], /^aws-sdk-js\/1\.0\.0 KiroIDE-1\.8\.0-[a-f0-9]{64}$/);
  } finally {
    if (prevUa === undefined) delete process.env.KIRO_USER_AGENT;
    else process.env.KIRO_USER_AGENT = prevUa;
    if (prevVer === undefined) delete process.env.KIRO_IDE_VERSION;
    else process.env.KIRO_IDE_VERSION = prevVer;
  }
});

test("kiroModels and usage/kiro send KiroIDE-1.7.76 runtime headers", async () => {
  clearKiroModelCache();
  let capturedModelHeaders: Record<string, string> = {};
  const fakeModelsFetch: typeof fetch = async (_url, init) => {
    capturedModelHeaders = (init?.headers || {}) as Record<string, string>;
    return new Response(JSON.stringify({ models: [{ modelId: "claude-sonnet-4.5" }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  const modelsResult = await fetchKiroAvailableModels({
    accessToken: "tok-kiro-models",
    fetchImpl: fakeModelsFetch,
    providerSpecificData: { clientId: "client-123" },
  });
  assert.equal(modelsResult.source, "api");
  assert.match(
    capturedModelHeaders["User-Agent"],
    /api\/codewhispererruntime#1\.0\.0 m\/N,E KiroIDE-1\.7\.76-[a-f0-9]{64}$/
  );
  assert.match(
    capturedModelHeaders["x-amz-user-agent"],
    /^aws-sdk-js\/1\.0\.0 KiroIDE-1\.7\.76-[a-f0-9]{64}$/
  );

  const originalFetch = globalThis.fetch;
  const capturedUsageHeaders: Array<Record<string, string>> = [];
  globalThis.fetch = (async (_url, init) => {
    capturedUsageHeaders.push((init?.headers || {}) as Record<string, string>);
    if (capturedUsageHeaders.length === 1) {
      return new Response("try next", { status: 404 });
    }
    return new Response(
      JSON.stringify({
        subscriptionInfo: { subscriptionTitle: "Kiro Pro" },
        usageBreakdownList: [
          {
            resourceType: "CREDIT",
            currentUsageWithPrecision: 1,
            usageLimitWithPrecision: 100,
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }) as typeof fetch;

  try {
    const usage = await getKiroUsage("tok-kiro-usage", {
      profileArn: "arn:aws:codewhisperer:us-east-1:123456789012:profile/TEST",
    });
    assert.ok("quotas" in usage);
    assert.equal(capturedUsageHeaders.length, 2);
    for (const hdrs of capturedUsageHeaders) {
      assert.match(
        hdrs["User-Agent"],
        /api\/codewhispererruntime#1\.0\.0 m\/N,E KiroIDE-1\.7\.76$/
      );
      assert.equal(hdrs["X-Amz-User-Agent"], "aws-sdk-js/1.0.0 KiroIDE-1.7.76");
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});
