# fenix007/OmniRoute — `stable-v3.8.56` Fork

Frozen distribution maintained for `ai-router` production (`ghcr.io/fenix007/omniroute`).
Upstream images (`diegosouzapw/omniroute`, `cheaperinference/omniroute`) must never be deployed directly in production.

## Base Coordinates & Branches

| Ref / Artifact | Exact SHA / Tag | Notes |
| --- | --- | --- |
| **Upstream immutable tag** | `v3.8.56` (`dcb2fac2d1ddf7b9e3258e775c689906ffb22d6e`) | Official release on `cheaper-inference/OmniRoute` |
| **Peeled release commit (`main`)** | `1644dcc888f310047d4938f003ea535579475485` | Canonical fork base for `stable-v3.8.56` |
| **Verified Tree SHA** | `5a7cfcce209b7251d3b0b00baaccb6d1123c638e` | 100% identical to `release/v3.8.56@5872f8b33e16f835b4b333595404c2b383ae46a9` |
| **Archived v3.8.48 fork** | `archive/stable-v3.8.48` (`93423719258daa642ac6d360c7f55ba78562d663`) | Frozen `v3.8.48` + 232 commits |
| **Release tags** | `3.8.56-fork.N` + immutable `sha-<short>@sha256:<digest>` | Never `v*`, so inherited upstream release workflows stay inactive |

## Path-Level Audit: Category A & C Modules Already Absorbed by `v3.8.56` (DROPPED)

The following `archive/stable-v3.8.48` patches were verified path-by-path against `1644dcc888` and are already present natively in upstream `v3.8.56` (no port required):

| Previous Fork Patch / Area | Verified Upstream `v3.8.56` Implementation | Disposition |
| --- | --- | --- |
| SQLite retention `mcp_tool_audit` / `a2a_task_events` (`e1a3a2e0e`, `ai-router2-6a2y`) | `src/lib/db/cleanup.ts:294,352` and `src/lib/compliance/index.ts:726` both use `column: "created_at"` | **DROP (absorbed)** |
| V8 heap retention & `chatBodyAdmission` (`3ccfa0eb7`) | `open-sse/utils/heapPressure.ts`, `open-sse/utils/localPressureResponse.ts`, `src/shared/middleware/withChatAdmission.ts`, `src/app/api/v1/{messages,responses}/route.ts`, `open-sse/services/accountFallback.ts:467-506` (`isContextOverflowText`) | **DROP (absorbed; verify interaction with T1.2 preflight)** |
| Claude deferred MCP tools (`46a1f6577`), PDF document blocks (`440e84566`), empty tool args (`23370346d`), `uniqueItems` strip (`98f34ea03`) | `open-sse/translator/helpers/claudeDeferredTools.ts`, `open-sse/translator/request/openai-responses.ts:91,548` (`input_file`), `open-sse/translator/response/claude-to-openai.ts:238-244`, `open-sse/translator/helpers/schemaValueShapes.ts:34,213` | **DROP (absorbed)** |
| Gemini tool-result ordering & tilde schema stripping (`07f5ef99d`, `5b1cd4c4c`) | `open-sse/translator/request/openai-to-gemini.ts:743-812`, `open-sse/translator/helpers/geminiHelper.ts:721` | **DROP (absorbed; verify developer instructions & digit-leading tool names in T1.3b)** |
| xAI OAuth PKCE & live model discovery (`29259ed2b`, `03e702a6b`) | `src/lib/oauth/providers/xai-oauth.ts`, `XAI_OAUTH_LIVE_MODEL_DISCOVERY` | **DROP (absorbed; verify weekly quota display in T1.3b)** |
| OpenCode Go protocol & official usage API (`67a9c3ea9`, `7f414e5e0`) | `open-sse/executors/opencode.ts`, `open-sse/services/opencodeQuotaFetcher.ts`, `#22460` | **DROP base; verify GPT Responses `temperature` strip in T1.3b** |
| Codex `/v1/responses/compact` (`ai-router2-u7kl`) | `src/app/api/v1/responses/[...path]/route.ts:52` native passthrough | **VERIFY in T1.3a** |
| Already merged Cat D PRs | `#23829`, `#23854` (`#23894`), `#23781`, `#23779`, `#23772` (`#23768`), `#23774`, `#23813`, partial `#23853` (`#23890`) | **DROP (in `v3.8.56`)** |
| Backports from 3.8.49–3.8.50, GPT-6/6.1/6.2/6.3 base catalog, SSE tail/keepalive base, boot cleanup, intermediate identity bumps | Native in `v3.8.56` | **DROP (absorbed)** |

## Retained Fork Patch Set & Task Mapping (`T1.2`–`T1.5`)

| Workstream | Module / Patch | Source (`archive/stable-v3.8.48` or Upstream PR) | Status |
| --- | --- | --- | --- |
| **T1.2** | C1: `GET/HEAD /api/auth/dashboard-access` over `isDashboardSessionAuthenticated` → `204`/`401` | `214e687391` | **Done** (`3bdce28388`) |
| **T1.2** | C3: `GET /api/usage/[connectionId]/codex-reset-credits` shim + `expectedCreditExpiresAt` (`409 credit_changed`) + backoff on `POST /api/usage/codex-reset-credit` | `21c7de476e`, `0105b6f678`, `08f82715e8` | **Done** (`a52f1b824a`, 44/44 tests) |
| **T1.2** | C4: `umask 0027` in `scripts/check-permissions.sh` (right after `set -e`, before `exec "$@"`) | Fork security invariant | **Done** (`3bdce28388`) |
| **T1.2** | Two-stage context-window preflight + advisory context limits (audited against `chatBodyAdmission.ts` & `#20432`) | `fdb94e0d5`, `4194ed923` | **Superseded by `v3.8.56`** (`comboStructure.ts:885`, `estimateFinalInputTokenBreakdownAsync`, `#14931`, `#15289`, `#20432`, `enforceFinalOutputTokenBudget`; verified 67/67 upstream tests) |
| **T1.2** | `OMNIROUTE_MODELS_CATALOG_ALLOWLIST` + `OMNIROUTE_MODELS_CATALOG_DISABLE_AUTO` (prod uses `codex,combo,kiro`) | `f506c144b` | **Done** (`32b53338f0`, 48/48 tests) |
| **T1.2** | Fork build & version infra (`fork-runner-x86v1` Debian Trixie Node 26.15.1 stage in `Dockerfile`, `.github/workflows/fork-image-fenix007.yml`, `forkVersionCheck.ts`, sidebar badge, `FORK.md`) | `deb497e64`..`e8d831fd4` + `T0.6b` x86-64-v1 fix | **Done** (`996ced0570`, 44/44 tests) |
| **T1.3a** | Codex `unauthorized_recovery` refresh contract + SHA-256 dead-token cache + 45s timeout + JWT `exp` fallback + `238_codex_connection_fences.sql` audit (token rotation keeps `owner_epoch`/cache, owner switch wipes cache and rejects stale writes) | `82cd74def` | **Done** (`codex-t13a-hardening.test.ts`, 311/311 tests) |
| **T1.3a** | Codex `quota-deadline` account strategy (actively used in prod `providerStrategies.codex`) + `codexConnectionHealth` (2m→10m→30m overload quarantine, TTFT/slow-start steering) + `codexAttemptLatency` HTTP SSE observer | `d5e638b40`..`60afe7c64` | **Done** (`codex-t13a-hardening.test.ts`) |
| **T1.3a** | `config.retryCodexAccountOnTimeout` + legacy Claude Code `metadata.user_id` (`_session_<uuid>`) across `sessionPromptCacheKey`/`codex/promptCacheKey`/`sessionAffinityPin` (`ai-router2-734i`) + non-locking `/v1/responses/compact` 404 (`ai-router2-u7kl`) | `ed2aa1ddb`, `0a5f7f423`, `1df74370b` | **Done** (`codex-t13a-hardening.test.ts`; quota-poll cooldown preservation & pre-output stream retry already native in `v3.8.56`) |
| **T1.3b** | SaluteSpeech STT (batch + live gRPC + isolated `LIVE_STT_TOKEN_SECRET`) & Inference.sh OmniVoice TTS (prod has `inference-sh: active=1`) | `397aedfa4`, `8c0c32482`, `d4d86b148`, `b48742901` | **Done** (`t13b-providers-and-pins.test.ts`, 298/298 tests) |
| **T1.3b** | Kiro JSON contract (`response_format`, code-fence strip, 429 RPM backoff; schema keywords & long tool docs verified native in `v3.8.56`) | `7a0f711d0`, `3c7b6123d`, `fe26399d1`, `6f81a08cc`, `f19e5cf47`, `08f82715e8` | **Done** (`t13b-providers-and-pins.test.ts`, 298/298 tests) |
| **T1.3b** | Confirmed Cat C provider deltas: Perplexity Web (`pplx-deep-research` 15m budget, `fraud_authwall` / `PPLX_LOGGED_OUT`, quota-aware selection — prod has 5 active), OpenCode Go GPT Responses `temperature` strip, Codex `gpt-5.5` → `gpt-6.1-sol` forward (`bdm-combo`), `callLogEffort` (`ai-router` sync fixture verified), `OMNIROUTE_STREAM_DEFAULT_MODE=json` (`xai-oauth` weekly quota & Antigravity `TOS_VIOLATION_CONTACT_SUPPORT` verified native in `v3.8.56`) | `64045e4c6`..`d56a63bc8`, `ae37b4622`, `d42961c02`, `f9c34026a`, `266c6c0f1`, `529728f85`, `5b83791f9`, `25dd63bda` | **Done** (`t13b-providers-and-pins.test.ts`, 298/298 tests) |
| **T1.3b** | Server-controlled client identity pins: Codex `0.180.0` (`Dockerfile` + `codexClient.ts`), Claude Code `2.1.358`, Kiro IDE `1.7.76` (synced 13 upstream pin tests & translate-path snapshot) | `9342371925` | **Done** (298/298 tests) |
| **T1.3c** | PR `#24068` (fail non-stream call when SSE reports error after text, linked to `ai-router2-432h`) | Upstream PR `#24068` (`48285211d7aa`) | **Ported with tests** (`chatcore-non-streaming-response-parse.test.ts`, 18/18) |
| **T1.3c** | PR `#22853` (keep version-gated Codex models in stored catalog, no `synced_models_at` renewal on cleanup) | Upstream PR `#22853` (`b99b143f210d`) | **Ported with tests** (`codex-version-gated-catalog-retention.test.ts` + `codex-catalog-revalidation-runtime.test.ts`, 14/14) |
| **T1.3c** | PR `#23780` (auto-recover `quota_preflight` cooldowns across all providers + record window name) | Upstream PR `#23780` (`6a8773987f64`) | **Ported with tests** (`quota-preflight-recovery.test.ts`, 17/17) |
| **T1.3c** | PR `#23060` (attribute local combo target timeouts via `X-OmniRoute-Selected-Connection-Id`, isolating stalled connection) | Upstream PR `#23060` (`eca259848577`) | **Ported with tests** (`combo-timeout-lockout.test.ts`, 3/3) |
| **T1.3c** | PR `#24071` (respect `retention.autoCleanupEnabled: false` at startup while retaining row-count limits) | Upstream PR `#24071` (`bb1b87e3b0f4`) | **Ported with tests** (`boot-cleanup-switch.test.ts`, 3/3) |
| **T1.3c** | PR `#24081` (restarted cooldown pass avoids repeating same-URL 429 retries, preserving pass-0 retries & fallbacks) | Upstream PR `#24081` (`727c427ebb6b`) | **Ported with tests** (`chat-restart-pass-no-same-url-retry.test.ts`, 7/7; verified compatible with Codex `T1.3a` SLO) |
| **T1.3c** | PR `#24083` (Claude Pro `context-1m` credit-gate beta) | Upstream PR `#24083` (`b26b5e946261`) | **Skipped with evidence (N/A)** — `T0.6a` prod audit confirmed 0 active Claude Pro OAuth / `context-1m` connections |
| **T1.3c** | PR `#24080` (defer unknown tool name fallback in late SSE fragments) | Upstream PR `#24080` (`5fcbc4961f83`) | **Deferred** to next minor cycle per PRD v9 §4.3 |
| **T0.6b** | Rehome `archive/stable-v3.8.48` legacy migration slots `134_usage_history_session_routing`, `135_xp_audit_log_action_index`, `136_xp_action_counts` in `LEGACY_VERSION_SLOT_MIGRATIONS` so canonical `134`/`135`/`136` + `163_radar_feed_cache_generated_at` apply cleanly | `T0.6b` VPS rehearsal catch | **Done** (`af99bf057b`, `db-v3848-upgrade-rehome.test.ts`, 37/37 + `check-migration-numbering` OK) |
| **T1.4a–e** | Authoritative VIBE-87 `/api/anon/v1/**` security boundary: 8 exact `next.config.mjs` rewrites (no `:path*`), raw wire path guard (`anon-path-guard.mjs`), `api/anon/[...denied]`, `classify.ts`, 9-case parity, local-only `count_tokens`, all-branches `embeddings`, Bifrost `nativeOnly=true` (`#24076`) & hard relay deny (`#24082`) + `/bifrost` guard, guard-exception fail-closed, semantic cache/idempotency/replay OFF, eager cold-start guardrails + 5-channel opt-out lock, bounded SSE (`512c / 256 KiB` + 3 exact protocol terminal error frames), log sink redaction (`call_logs`/`pending`/`rejectedRequestUsage`/`admissionRejectionLog`), static `PromptPolicyInjector`, `#21038` + RU corporate `OGRN`/`BIK`/`bank_account` + `#23569` + `#23850` + irreversible masking (`#22920`) | VIBE-87 / PRD v9 §3 | **Done** (`anon-v1-*.test.ts`, 386/386 guardrail & SSE tests) |
| **T1.5** | Offline CI PR `#24101` (`test:vitest` 61/61 files, 663/663 tests, 0 outbound client version lookups), `typecheck:core` + `check:open-sse-typecheck` + `check:build-typecheck` green, `ai-router2-wvqk` baseline metering parity verified, Contract C4 `OMNIROUTE_GROUP_READABLE_STATE=true` (`0640`/`0750`, world `0` across `server.env`, SQLite+WAL/SHM, `call_logs` caught & fixed by VPS gate), multi-arch `fork-runner-x86v1` image published (`3.8.56-fork.2` + immutable `sha-<commit>@sha256:<digest>`), and VPS `x86-64-v1` container gate (`umask 0027`, `0640 1000:1000`, `0 SIGILL`) | Exit Gate | **Publishing (`3.8.56-fork.2`)** |
