import { createHash } from "node:crypto";
import {
  clearCodexResetCreditFailureBackoff,
  getCodexResetCreditFailureBackoff,
  setCachedCodexResetCredits,
  setCodexResetCreditFailureBackoff,
  type CodexResetCreditList,
} from "./codexResetCreditCache";
export {
  getCachedCodexResetCredits,
  setCachedCodexResetCredits as __setCachedCodexResetCreditsForTests,
  resetCodexResetCreditFailureBackoffs as __resetCodexResetCreditFailureBackoffsForTests,
  type CodexResetCreditList,
} from "./codexResetCreditCache";
import { getProviderConnectionById } from "@/lib/db/providers";
import { resolveProxyForConnection } from "@/lib/db/settings";
import {
  fetchAndPersistProviderLimits,
  refreshAndUpdateCredentials,
} from "@/lib/usage/providerLimits";
import { invalidateCodexQuotaCache } from "@omniroute/open-sse/services/codexQuotaFetcher.ts";
import { throttleQuotaFetch } from "@omniroute/open-sse/services/quotaFetchThrottle.ts";
import { runWithProxyContext } from "@omniroute/open-sse/utils/proxyFetch.ts";
import { parseRetryAfterHeader } from "@omniroute/open-sse/utils/retryAfter.ts";
import { sanitizeErrorMessage } from "@omniroute/open-sse/utils/error.ts";

const CODEX_RESET_CREDIT_CONSUME_URL =
  "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume";
const CODEX_RESET_CREDITS_URL = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
const DEFAULT_RESET_CREDITS_FAILURE_BACKOFF_MS = 5 * 60_000;
const MAX_RESET_CREDITS_FAILURE_BACKOFF_MS = 60 * 60_000;
const MAX_RETRY_AFTER_BACKOFF_MS = 15 * 60_000;

const inFlightListRequests = new Map<string, Promise<CodexResetCreditList>>();
const connectionListGenerations = new Map<string, number>();

class CodexResetCreditUpstreamFetchError extends Error {
  upstreamStatus: number | null;
  tokenFingerprint: string;

  constructor(upstreamStatus: number | null, tokenFingerprint: string) {
    super("Codex reset-credit API request failed.");
    this.name = "CodexResetCreditUpstreamFetchError";
    this.upstreamStatus = upstreamStatus;
    this.tokenFingerprint = tokenFingerprint;
  }
}

function getListGeneration(connectionId: string): number {
  return connectionListGenerations.get(connectionId) ?? 0;
}

function invalidateInFlightListAndBumpGeneration(connectionId: string): void {
  const next = getListGeneration(connectionId) + 1;
  connectionListGenerations.set(connectionId, next);
  inFlightListRequests.delete(connectionId);
}

export function __resetCodexResetCreditListStateForTests(): void {
  inFlightListRequests.clear();
  connectionListGenerations.clear();
}

type JsonRecord = Record<string, unknown>;

type CodexConnectionLike = JsonRecord & {
  id: string;
  provider: string;
  authType?: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: string;
  tokenExpiresAt?: string;
  providerSpecificData?: JsonRecord;
};

export type CodexResetCreditOutcome = "reset" | "alreadyRedeemed";

export interface CodexResetCreditErrorMeta {
  upstreamStatus?: number | null;
  fromBackoff?: boolean;
}

export class CodexResetCreditError extends Error {
  status: number;
  code: string;
  upstreamStatus: number | null;
  fromBackoff: boolean;

  constructor(status: number, code: string, message: string, meta: CodexResetCreditErrorMeta = {}) {
    super(message);
    this.name = "CodexResetCreditError";
    this.status = status;
    this.code = code;
    this.upstreamStatus = meta.upstreamStatus ?? null;
    this.fromBackoff = meta.fromBackoff === true;
  }
}

function resolveFailureBackoffMs(): number {
  const raw = process.env.OMNIROUTE_CODEX_RESET_CREDITS_FAILURE_BACKOFF_MS;
  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_RESET_CREDITS_FAILURE_BACKOFF_MS;
  }
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_RESET_CREDITS_FAILURE_BACKOFF_MS;
  }
  return Math.min(Math.trunc(parsed), MAX_RESET_CREDITS_FAILURE_BACKOFF_MS);
}

function resolveUpstreamFailureBackoffMs(response?: Response | null): number {
  const defaultMs = resolveFailureBackoffMs();
  if (defaultMs <= 0) return 0;
  if (response?.status === 429) {
    const retryAfterMs = parseRetryAfterHeader(response.headers?.get("retry-after"));
    if (retryAfterMs !== null && retryAfterMs > 0) {
      const capMs = Math.max(defaultMs, MAX_RETRY_AFTER_BACKOFF_MS);
      return Math.min(Math.max(defaultMs, retryAfterMs), capMs);
    }
  }
  return defaultMs;
}

function fingerprintToken(accessToken: string | undefined): string {
  if (!accessToken) return "";
  return createHash("sha256").update(accessToken).digest("hex").slice(0, 16);
}

function toRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}

function normalizeOutcome(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
  return normalized || null;
}

function extractOutcome(payload: unknown): string | null {
  const direct = normalizeOutcome(payload);
  if (direct) return direct;

  const record = toRecord(payload);
  for (const key of ["code", "outcome", "status", "result", "type"]) {
    const normalized = normalizeOutcome(record[key]);
    if (normalized) return normalized;
  }

  return null;
}

function parseConsumeOutcome(payload: unknown): CodexResetCreditOutcome {
  const outcome = extractOutcome(payload);
  if (outcome === "reset") return "reset";
  if (outcome === "alreadyredeemed") return "alreadyRedeemed";

  if (outcome === "nocredit" || outcome === "nocredits") {
    throw new CodexResetCreditError(409, "no_credit", "No Codex reset credits are available.");
  }

  if (outcome === "nothingtoreset") {
    throw new CodexResetCreditError(
      409,
      "nothing_to_reset",
      "No exhausted Codex usage limit can be reset right now."
    );
  }

  throw new CodexResetCreditError(
    502,
    "unknown_reset_credit_response",
    "Codex returned an unknown reset-credit response."
  );
}

function throwKnownConsumeError(payload: unknown): void {
  const outcome = extractOutcome(payload);

  if (outcome === "nocredit" || outcome === "nocredits") {
    throw new CodexResetCreditError(409, "no_credit", "No Codex reset credits are available.");
  }

  if (outcome === "nothingtoreset") {
    throw new CodexResetCreditError(
      409,
      "nothing_to_reset",
      "No exhausted Codex usage limit can be reset right now."
    );
  }
}

function extractStringField(record: JsonRecord, keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return null;
}

function isUnavailableResetCredit(record: JsonRecord): boolean {
  const status = normalizeOutcome(
    record.status ?? record.state ?? record.outcome ?? record.result ?? record.code
  );
  if (
    status &&
    ["consumed", "redeeming", "redeemed", "used", "expired", "unavailable"].includes(status)
  ) {
    return true;
  }
  return record.consumed === true || record.redeemed === true || record.available === false;
}

function normalizeExpiry(record: JsonRecord): string | null {
  const value = record.expires_at ?? record.expiresAt;
  if (typeof value !== "string" || !value.trim()) return null;

  const timestamp = Date.parse(value.trim());
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function parseAvailableResetCredits(payload: unknown): Array<{
  id: string;
  expiresAt: string | null;
}> {
  const now = Date.now();

  return getResetCreditCandidates(payload)
    .flatMap((candidate) => {
      const record = toRecord(candidate);
      if (Object.keys(record).length === 0 || isUnavailableResetCredit(record)) return [];

      const id = extractStringField(record, ["credit_id", "creditId", "id"]);
      if (!id) return [];

      const expiresAt = normalizeExpiry(record);
      if (expiresAt && Date.parse(expiresAt) <= now) return [];

      return [{ id, expiresAt }];
    })
    .sort((left, right) => {
      if (left.expiresAt === null) return right.expiresAt === null ? 0 : 1;
      if (right.expiresAt === null) return -1;
      return Date.parse(left.expiresAt) - Date.parse(right.expiresAt);
    });
}

function getResetCreditCandidates(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;

  const record = toRecord(payload);
  for (const key of [
    "credits",
    "reset_credits",
    "resetCredits",
    "rate_limit_reset_credits",
    "rateLimitResetCredits",
    "items",
    "data",
  ]) {
    const value = record[key];
    if (Array.isArray(value)) return value;
  }

  return [];
}

function selectAvailableResetCredit(
  payload: unknown,
  expectedCreditExpiresAt?: string
): { id: string; expiresAt: string | null } {
  const credit = parseAvailableResetCredits(payload)[0];
  if (!credit) {
    throw new CodexResetCreditError(409, "no_credit", "No Codex reset credits are available.");
  }

  if (expectedCreditExpiresAt && credit.expiresAt !== expectedCreditExpiresAt) {
    throw new CodexResetCreditError(
      409,
      "credit_changed",
      "The selected Codex reset credit changed before redemption."
    );
  }

  return credit;
}

async function readResponsePayload(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function getWorkspaceId(connection: CodexConnectionLike): string | null {
  const providerSpecificData = toRecord(connection.providerSpecificData);
  const workspaceId = providerSpecificData.workspaceId;
  return typeof workspaceId === "string" && workspaceId.trim().length > 0
    ? workspaceId.trim()
    : null;
}

function buildCodexResetCreditHeaders(connection: CodexConnectionLike): Record<string, string> {
  if (!connection.accessToken) {
    throw new CodexResetCreditError(
      401,
      "codex_access_token_missing",
      "Codex OAuth access token is missing."
    );
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${connection.accessToken}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };

  const workspaceId = getWorkspaceId(connection);
  if (workspaceId) headers["chatgpt-account-id"] = workspaceId;

  return headers;
}

async function loadCodexConnection(connectionId: string): Promise<CodexConnectionLike> {
  const connection = (await getProviderConnectionById(
    connectionId
  )) as unknown as CodexConnectionLike | null;

  if (!connection) {
    throw new CodexResetCreditError(404, "connection_not_found", "Connection not found.");
  }

  if (connection.provider !== "codex") {
    throw new CodexResetCreditError(
      400,
      "codex_provider_required",
      "Reset credits can only be redeemed for OpenAI Codex accounts."
    );
  }

  if (connection.authType !== "oauth") {
    throw new CodexResetCreditError(
      400,
      "codex_oauth_required",
      "Codex reset credits require an OAuth connection."
    );
  }

  return connection;
}

async function refreshCodexConnectionIfNeeded(
  connection: CodexConnectionLike,
  force = false
): Promise<CodexConnectionLike> {
  const refreshed = await refreshAndUpdateCredentials(connection, {
    allowRotatingRefresh: true,
    force,
  });
  return refreshed.connection as CodexConnectionLike;
}

async function postConsumeResetCredit(
  connection: CodexConnectionLike,
  idempotencyKey: string,
  creditId: string
): Promise<Response> {
  const headers = buildCodexResetCreditHeaders(connection);
  const proxyInfo = await resolveProxyForConnection(connection.id);
  return runWithProxyContext(proxyInfo?.proxy ?? null, () =>
    fetch(CODEX_RESET_CREDIT_CONSUME_URL, {
      method: "POST",
      headers,
      body: JSON.stringify({ redeem_request_id: idempotencyKey, credit_id: creditId }),
      signal: AbortSignal.timeout(15_000),
    })
  );
}

async function fetchResetCreditsAttempt(
  connection: CodexConnectionLike,
  wrapNetworkErrors: boolean
): Promise<Response> {
  const headers = buildCodexResetCreditHeaders(connection);
  const proxyInfo = await resolveProxyForConnection(connection.id);
  await throttleQuotaFetch();
  const tokenFingerprint = fingerprintToken(connection.accessToken);
  try {
    return await runWithProxyContext(proxyInfo?.proxy ?? null, () =>
      fetch(CODEX_RESET_CREDITS_URL, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(15_000),
      })
    );
  } catch (error) {
    if (wrapNetworkErrors && !(error instanceof CodexResetCreditError)) {
      throw new CodexResetCreditUpstreamFetchError(null, tokenFingerprint);
    }
    throw error;
  }
}

async function fetchResetCredits(connection: CodexConnectionLike): Promise<Response> {
  return fetchResetCreditsAttempt(connection, false);
}

async function fetchResetCreditsWithAuthRetry(
  connection: CodexConnectionLike,
  wrapNetworkErrors = false
): Promise<{ connection: CodexConnectionLike; response: Response }> {
  let refreshedConnection = await refreshCodexConnectionIfNeeded(connection);
  let response = await fetchResetCreditsAttempt(refreshedConnection, wrapNetworkErrors);

  if (response.status === 401) {
    refreshedConnection = await refreshCodexConnectionIfNeeded(refreshedConnection, true);
    response = await fetchResetCreditsAttempt(refreshedConnection, wrapNetworkErrors);
  }

  return { connection: refreshedConnection, response };
}

async function consumeWithAuthRetry(
  connection: CodexConnectionLike,
  idempotencyKey: string,
  expectedCreditExpiresAt?: string
): Promise<{ connection: CodexConnectionLike; response: Response }> {
  const fetched = await fetchResetCreditsWithAuthRetry(connection);
  let refreshedConnection = fetched.connection;
  const creditsResponse = fetched.response;

  const creditsPayload = await readResponsePayload(creditsResponse);
  if (!creditsResponse.ok) {
    throwKnownConsumeError(creditsPayload);
    throw new CodexResetCreditError(
      creditsResponse.status,
      "codex_reset_credit_upstream_error",
      `Codex reset-credit API returned HTTP ${creditsResponse.status}.`,
      { upstreamStatus: creditsResponse.status }
    );
  }

  const credit = selectAvailableResetCredit(creditsPayload, expectedCreditExpiresAt);
  let response = await postConsumeResetCredit(refreshedConnection, idempotencyKey, credit.id);

  if (response.status === 401) {
    refreshedConnection = await refreshCodexConnectionIfNeeded(refreshedConnection, true);
    const refreshedCreditsResponse = await fetchResetCredits(refreshedConnection);
    const refreshedCreditsPayload = await readResponsePayload(refreshedCreditsResponse);
    if (!refreshedCreditsResponse.ok) {
      throwKnownConsumeError(refreshedCreditsPayload);
      throw new CodexResetCreditError(
        refreshedCreditsResponse.status,
        "codex_reset_credit_upstream_error",
        `Codex reset-credit API returned HTTP ${refreshedCreditsResponse.status}.`,
        { upstreamStatus: refreshedCreditsResponse.status }
      );
    }
    const refreshedCredit = selectAvailableResetCredit(
      refreshedCreditsPayload,
      expectedCreditExpiresAt
    );
    response = await postConsumeResetCredit(
      refreshedConnection,
      idempotencyKey,
      refreshedCredit.id
    );
  }

  return { connection: refreshedConnection, response };
}

function enforceActiveResetCreditBackoff(
  trimmedId: string,
  initialFingerprint: string,
  backoffMs: number,
  isCurrentGeneration: () => boolean
): void {
  if (backoffMs <= 0) return;
  const activeBackoff = getCodexResetCreditFailureBackoff(trimmedId);
  if (!activeBackoff) return;
  if (activeBackoff.tokenFingerprint === initialFingerprint) {
    throw new CodexResetCreditError(
      502,
      "codex_reset_credit_upstream_error",
      "Codex reset-credit API request failed.",
      { upstreamStatus: activeBackoff.upstreamStatus, fromBackoff: true }
    );
  }
  if (isCurrentGeneration()) {
    clearCodexResetCreditFailureBackoff(trimmedId);
  }
}

function recordAndThrowResetCreditUpstreamError(
  trimmedId: string,
  upstreamStatus: number | null,
  tokenFingerprint: string,
  backoffMs: number,
  isCurrentGeneration: () => boolean
): never {
  if (backoffMs > 0 && isCurrentGeneration()) {
    setCodexResetCreditFailureBackoff(trimmedId, {
      upstreamStatus,
      tokenFingerprint,
      backoffMs,
    });
  }
  throw new CodexResetCreditError(
    502,
    "codex_reset_credit_upstream_error",
    "Codex reset-credit API request failed.",
    { upstreamStatus, fromBackoff: false }
  );
}

async function fetchResetCreditsListPayload(
  trimmedId: string,
  connection: CodexConnectionLike,
  backoffMs: number,
  isCurrentGeneration: () => boolean
): Promise<{ fetchedConnection: CodexConnectionLike; response: Response; payload: unknown }> {
  try {
    const fetched = await fetchResetCreditsWithAuthRetry(connection, true);
    const attemptFingerprint = fingerprintToken(fetched.connection.accessToken);
    try {
      const payload = await readResponsePayload(fetched.response);
      return { fetchedConnection: fetched.connection, response: fetched.response, payload };
    } catch {
      throw new CodexResetCreditUpstreamFetchError(
        fetched.response.ok ? null : fetched.response.status,
        attemptFingerprint
      );
    }
  } catch (upstreamError) {
    if (upstreamError instanceof CodexResetCreditUpstreamFetchError) {
      recordAndThrowResetCreditUpstreamError(
        trimmedId,
        upstreamError.upstreamStatus,
        upstreamError.tokenFingerprint,
        backoffMs,
        isCurrentGeneration
      );
    }
    throw upstreamError;
  }
}

async function executeListCodexResetCredits(
  trimmedId: string,
  isCurrentGeneration: () => boolean
): Promise<CodexResetCreditList> {
  try {
    const connection = await loadCodexConnection(trimmedId);
    const initialFingerprint = fingerprintToken(connection.accessToken);
    const backoffMs = resolveFailureBackoffMs();
    enforceActiveResetCreditBackoff(trimmedId, initialFingerprint, backoffMs, isCurrentGeneration);

    const { fetchedConnection, response, payload } = await fetchResetCreditsListPayload(
      trimmedId,
      connection,
      backoffMs,
      isCurrentGeneration
    );

    if (!response.ok) {
      const failureBackoffMs = resolveUpstreamFailureBackoffMs(response);
      recordAndThrowResetCreditUpstreamError(
        trimmedId,
        response.status,
        fingerprintToken(fetchedConnection.accessToken),
        failureBackoffMs,
        isCurrentGeneration
      );
    }

    const credits = parseAvailableResetCredits(payload);
    const value = {
      availableCount: credits.length,
      credits: credits.map(({ expiresAt }) => ({ expiresAt })),
    };
    if (isCurrentGeneration()) {
      clearCodexResetCreditFailureBackoff(trimmedId);
      setCachedCodexResetCredits(trimmedId, value);
    }
    return value;
  } catch (error) {
    if (error instanceof CodexResetCreditError) throw error;
    throw new CodexResetCreditError(
      500,
      "codex_reset_credit_list_failed",
      "Failed to load Codex reset credits."
    );
  }
}

export function listCodexResetCredits(connectionId: string): Promise<CodexResetCreditList> {
  if (!connectionId || typeof connectionId !== "string" || !connectionId.trim()) {
    return Promise.reject(
      new CodexResetCreditError(400, "connection_id_required", "connectionId is required.")
    );
  }

  const trimmedId = connectionId.trim();
  const existing = inFlightListRequests.get(trimmedId);
  if (existing) return existing;

  const generation = getListGeneration(trimmedId);
  const isCurrentGeneration = () => getListGeneration(trimmedId) === generation;

  const task = executeListCodexResetCredits(trimmedId, isCurrentGeneration).finally(() => {
    if (inFlightListRequests.get(trimmedId) === task) {
      inFlightListRequests.delete(trimmedId);
    }
  });

  inFlightListRequests.set(trimmedId, task);
  return task;
}

export async function consumeCodexResetCredit(
  connectionId: string,
  idempotencyKey: string,
  expectedCreditExpiresAt?: string
): Promise<{
  outcome: CodexResetCreditOutcome;
  usage: JsonRecord;
}> {
  if (!connectionId || typeof connectionId !== "string" || !connectionId.trim()) {
    throw new CodexResetCreditError(400, "connection_id_required", "connectionId is required.");
  }
  if (!idempotencyKey || typeof idempotencyKey !== "string" || !idempotencyKey.trim()) {
    throw new CodexResetCreditError(400, "idempotency_key_required", "idempotencyKey is required.");
  }

  const trimmedId = connectionId.trim();
  try {
    const connection = await loadCodexConnection(trimmedId);
    const { response } = await consumeWithAuthRetry(
      connection,
      idempotencyKey.trim(),
      expectedCreditExpiresAt
    );
    const payload = await readResponsePayload(response);

    if (!response.ok) {
      throwKnownConsumeError(payload);
      throw new CodexResetCreditError(
        response.status,
        "codex_reset_credit_upstream_error",
        `Codex reset-credit API returned HTTP ${response.status}.`,
        { upstreamStatus: response.status }
      );
    }

    const outcome = parseConsumeOutcome(payload);
    invalidateInFlightListAndBumpGeneration(trimmedId);
    setCachedCodexResetCredits(trimmedId, null);
    clearCodexResetCreditFailureBackoff(trimmedId);
    invalidateCodexQuotaCache(trimmedId);

    const refreshed = await fetchAndPersistProviderLimits(trimmedId, "manual", {
      allowRotatingRefresh: true,
    });

    return { outcome, usage: refreshed.usage };
  } catch (error) {
    if (error instanceof CodexResetCreditError) throw error;
    throw new CodexResetCreditError(
      500,
      "codex_reset_credit_failed",
      sanitizeErrorMessage(error) || "Failed to redeem Codex reset credit."
    );
  }
}
