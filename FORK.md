# fenix007/OmniRoute — stable fork

Frozen distribution: upstream `v3.8.48` plus a small owned patch set. Upstream
releases after 3.8.48 are unstable for our deployment (ai-router), so prod runs
this fork instead of `diegosouzapw/omniroute`.

## Branches and tags

- `stable` — the branch prod images are built from: `v3.8.48` + patch set.
- `main` — tracks upstream for PR work; never deployed.
- Release tags: `3.8.48-fork.N` (deliberately **not** `v*`, so inherited
  upstream workflows — docker-publish, electron-release — never fire).

## Patch set on top of v3.8.48

| Commit                                                                   | Upstream PR     | What                                                                                                                                                 |
| ------------------------------------------------------------------------ | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| fix(executors): disable parallel tools for Codex Responses Lite          | #7171 (merged)  | cherry-pick                                                                                                                                          |
| feat(providers): add xAI OAuth PKCE provider                             | #7399 (merged)  | cherry-pick                                                                                                                                          |
| fix(api): enforce image generation API key auth                          | #8306 (merged)  | cherry-pick                                                                                                                                          |
| fix(affinity): evict the sticky session pin on a combo per-model timeout | #10016 (merged) | cherry-pick, adapted (3.8.48 lacks the 3.8.50 dispatch seam context)                                                                                 |
| fix(api): retry Codex image generation by account                        | #8307 (open)    | port of the functional subset; the model-access matcher also unwraps raw JSON error strings (3.8.48 codex handler has no sanitizeImageProviderError) |
| fix(codex): strip sampling params from native Responses passthrough      | #12585 (open)   | adapted: delete `temperature` and `top_p` at the existing 3.8.48 passthrough boundary without importing the newer shared param-rule refactor         |
| fix(chat): reject non-object message entries with HTTP 400               | #12644 (open)   | adapted at the existing 3.8.48 early guard so malformed chat payloads cannot reach translators and surface as HTTP 500                               |
| ci(fork): fork-image-fenix007.yml                                        | —               | fork-only                                                                                                                                            |

Owned OpenCode Go protocol/catalog alignment (fork.16):

| Change                                                              | Upstream issue | What                                                                                                                                                                                                                   |
| ------------------------------------------------------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| fix(opencode): route every live Go model through its documented API | #12196         | fork-only: sync all 34 live model ids; route GPT/Grok/Muse through Responses and MiniMax/Qwen through Messages; keep DeepSeek on Chat; add provider-scoped family fallbacks for models discovered before the next sync |

Production on the pre-fix `sha-35359a0` image returned HTTP 500 for
`gpt-5.6-luna` and rejected `grok-4.6` as unsupported for `oa-compat`. The
executor defaulted every model missing from the static registry to
`/chat/completions`, while the upstream requires `/responses` for both models.
The shared fallback lives in `getModelTargetFormat`, so chatCore translates the
request body to the same format that `OpencodeExecutor` uses to choose the URL.

The `v3.8.50` registry was not copied wholesale: it puts DeepSeek V4 Pro and
Flash on Responses, but the current official OpenCode Go endpoint table assigns
both to Chat Completions. Baseline production tests also reached both through
the Chat endpoint and stopped only at the workspace's explicit China-hosting
opt-in gate.

Sources: `open-sse/config/providers/registry/opencode/go/index.ts`,
`open-sse/config/providerModels.ts`. Tests:
`tests/unit/opencode-go-catalog-alignment.test.ts`,
`tests/unit/opencode-executor.test.ts`, `tests/unit/chatcore-target-format.test.ts`.

OpenCode Go quota API backport (fork.17):

| Change                                              | Upstream PR | What                                                                                                                                                                        |
| --------------------------------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| feat(quota): use the official OpenCode Go usage API | #12124      | adapted: query `/zen/go/v1/usage` with the connection API key, parse rolling/weekly/monthly windows, bind the cache to the key, and remove obsolete Z.AI/dashboard scraping |

The frozen 3.8.48 dispatcher sent OpenCode Go keys to a Z.AI quota endpoint. A valid
chat/models key therefore rendered an `Unknown` quota card asking for a workspace ID
and auth cookie. OpenCode now exposes an API-key-authenticated usage endpoint, so the
provider limits page no longer needs browser credentials. The fetcher remains
fail-open and keeps the existing 60-second successful-response cache.

Sources: `open-sse/services/opencodeQuotaFetcher.ts`,
`open-sse/services/usage.ts`, `open-sse/services/opencodeOllamaUsage.ts`. Tests:
`tests/unit/opencode-quota-fetcher.test.ts`,
`tests/unit/opencode-go-usage.test.ts`, and the provider modal UI suites.

Tier-1 upstream fixes ported from release/v3.8.50 (fork.2):

| Commit                                                                        | Upstream PR | What                                                                                         |
| ----------------------------------------------------------------------------- | ----------- | -------------------------------------------------------------------------------------------- |
| fix(codex): surface capacity errors embedded in 200-OK SSE streams            | #6710       | cherry-pick (trivial conflicts)                                                              |
| fix(codex): non-stream chat 502 "Response body is already used"               | #7526       | cherry-pick clean                                                                            |
| fix(codex): check content-type before touching response.body in peek          | #7570       | cherry-pick clean                                                                            |
| fix(sse): preserve parallel_tool_calls for GPT-5.6 under Codex Responses Lite | #7957       | cherry-pick clean                                                                            |
| fix(sse): bound Codex SSE peek read with per-read timeout                     | #8043       | cherry-pick clean                                                                            |
| fix(images): refresh OAuth and rotate accounts on 401                         | #9231       | adapted: merged with our #8307 port (fallback wrapper first, codex model-access retry after) |
| fix(settings,auth): debugMode false + no rotation on model-unsupported 400    | #10525      | cherry-pick + carried the settings.ts debugMode default flip the squash relied on            |

Tier-2 combo resilience + Tier-3 quota/limiter fixes ported from release/v3.8.50 (fork.3):

| Commit                                                                         | Upstream PR  | What                                                                                                                                                                             |
| ------------------------------------------------------------------------------ | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| fix(combo): recover provider circuit breaker from HALF_OPEN on success         | #9207        | adapted: kept this base's `getProviderConnections` import and file-size baseline                                                                                                 |
| fix(rate-limit): patch Bottleneck doExpire capacity leak                       | #9328        | cherry-pick (baseline only)                                                                                                                                                      |
| fix(combo): network errors must not trip provider circuit breaker              | #9342        | adapted: the breaker guard lives inline in chat.ts here (upstream extracted chatPredicates.ts later)                                                                             |
| fix(rate-limit): separate queue wait from execution timeout                    | #9164        | partial: classifier + combo leg only; the connection-cooldown leg rides on a later 3.8.50 predicate refactor                                                                     |
| fix(combo): clear LKGP pin when its target fails                               | #10034       | adapted: took `clearLKGP` only, plus a matching `invalidateCachedLKGP` in readCache (that helper landed in the #10137 commit)                                                    |
| fix(combo): isolate session stickiness by combo                                | #10137       | adapted: namespaced BOTH call sites (this base still has the main path in combo.ts, not targetResolution.ts)                                                                     |
| fix(combo): make failoverBeforeRetry actually skip the same-model retry        | #10217       | cherry-pick clean                                                                                                                                                                |
| fix(account-fallback): classify 'insufficient credits' as credits-exhausted    | #10116       | cherry-pick clean                                                                                                                                                                |
| fix(sse): clear quota_exhausted cooldown when the real window recovers         | #10534       | cherry-pick clean                                                                                                                                                                |
| fix(resilience): retry Codex pre-output transport failures on the same account | #9708/#10792 | adapted: replaced the 3.8.50 `connectionFilterStatus` map with a transport-cooled id set, dropped the managed-lease call and the lease/occupancy locals this base has no use for |

Owned fixes for upstream error-status masking (fork.4):

A provider failure was reaching clients as HTTP 200 with the error buried in the body,
so every client whose retry logic keys on 429/5xx treated a transient overload as a
terminal success. Two independent layers caused it, and both are fixed here.

| Change                                                                    | Upstream PR | What                                                                                                                                                                                                             |
| ------------------------------------------------------------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| fix(sse): widen the keepalive commit window so failures keep their status | —           | fork-only: `resolveKeepaliveThreshold` default 2000 → 4000 ms (`OMNIROUTE_KEEPALIVE_THRESHOLD_MS`, capped at 4500 to stay under reqwest's ~5s idle read). Handler failures inside the window keep a real status. |
| fix(sse): carry the upstream status in the in-band error frame            | —           | fork-only: `annotateErrorFrameStatus` adds `error.status` when the stream already committed to 200 — the only signal a client has left to tell a retryable 5xx/429 from a terminal 4xx.                          |
| fix(sse): emit Anthropic-shaped error frames on /v1/messages              | —           | fork-only: `buildErrorFrameData` + `errorFrameFormat: "anthropic"`. Claude clients branch on `error.type` and ignore an OpenAI-shaped frame, so a failure previously read as a stream that simply ended.         |
| feat(compat): global stream default for machine clients                   | —           | fork-only: `OMNIROUTE_STREAM_DEFAULT_MODE=json` applies the existing per-key `streamDefaultMode` fallback deployment-wide, so wildcard-Accept clients that omit `stream` take the status-preserving JSON path.   |

Sources: `open-sse/utils/keepaliveThreshold.ts`, `open-sse/utils/earlyStreamKeepalive.ts`,
`open-sse/utils/aiSdkCompat.ts`, `src/app/api/v1/messages/route.ts`. Tests:
`tests/unit/keepalive-threshold.test.ts`, `tests/unit/earlyStreamKeepalive.test.ts`,
`tests/unit/resolve-stream-flag.test.ts`.

Gaps in that patch set, found while verifying fork.5 on production (fork.6):

| Change                                                              | Upstream PR | What                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| fix(sse): emit Responses-shaped error frames on /v1/responses       | —           | fork-only: `errorFrameFormat: "responses"` + `errorFrameEventName`. fork.4 fixed the payload shape but not the event name, and Responses API clients (Codex CLI) terminate a stream on `response.failed` and ignore `event: error` whatever it carries — the fork.4 frame was inert. |
| fix(compat): let the deployment-wide stream default reach real keys | —           | fork-only: `normalizeStreamDefaultMode` no longer treats a stored `legacy` as an explicit opt-out. Every key row is created with `stream_default_mode = "legacy"`, so `OMNIROUTE_STREAM_DEFAULT_MODE=json` was dead code on any real database — verified inert on production.        |

The stream-default change is a deliberate semantics trade: with the env var set, a key
cannot pin itself back to SSE through its stored mode. Per-request opt-in (`stream: true`
or `Accept: text/event-stream`) still outranks the deployment default, which is how a
caller that needs SSE asks for it.

Sources: `open-sse/utils/earlyStreamKeepalive.ts`, `open-sse/utils/aiSdkCompat.ts`,
`src/app/api/v1/responses/route.ts`. Tests: `tests/unit/earlyStreamKeepalive.test.ts`,
`tests/unit/resolve-stream-flag.test.ts`.

Owned fix for false client-disconnect accounting (fork.7):

| Change                                                          | Upstream PR | What                                                                                                                                                                                                                                                                           |
| --------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| fix(sse): detect the terminal marker in oversized client chunks | —           | fork-only: `noteClientChunk` matched against a 4096-char trailing window, so any terminal SSE event whose own payload exceeded it lost the marker. `clientTerminalSeen` stayed false and a fully delivered stream was finalized as 499 `request_signal_aborted` with 0 tokens. |

Production evidence (24h to 2026-08-21T13:49Z): 171 of 176 non-2xx call-logs were 499.
Matching call-logs 1:1 against nginx over a 2h window on `/v1/responses` (211 vs 212
entries), 68 of 72 of those 499s have exactly one same-path nginx line within ±1s and it
is HTTP 200 with a full body; nginx saw a single genuine client abort. Reproduced twice
on prod (combo and direct model, 44–51 chunks, 360–418 KB, read through
`response.completed`, then hard close → logged 499 / 38.9s / 0 tokens); small
single-chunk streams logged 200. The window threshold is exact: a completed-event
payload of 4000 B was detected, 4100 B was not.

Beyond the misreported success rate, the same defect zeroed `tokens.in`/`tokens.out` on
the largest ~5% of requests, which is what ai-router's `lib/omniroute-call-log-sync.ts`
aggregates into quota and `/limits`.

Sources: `open-sse/utils/streamHandler.ts`. Tests: `tests/unit/stream-handler.test.ts`,
`tests/unit/stream-handler-terminal-marker.test.ts`.

Owned fix for `response_format` dropped on the Kiro route (fork.8):

| Change                                                | Upstream PR | What                                                                                                                                                                                                                                             |
| ----------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| fix(kiro): carry response_format into the Kiro prompt | —           | fork-only: `buildKiroPayload` never read `body.response_format`. Kiro has no Structured Output parameter, so the field was dropped with no trace and the model answered with invented property names — every strict-schema caller failed closed. |

`openai-to-claude.ts` and `DefaultExecutor.applyJsonSchemaFallback()` already
describe the schema in the prompt when the upstream cannot enforce it. Kiro had
neither: `KiroExecutor extends BaseExecutor`, not `DefaultExecutor`, so the
fallback was unreachable, and `register(FORMATS.OPENAI, FORMATS.KIRO, …)` is the
single request path into the provider. The contract is now appended to the final
user message as a `<system-reminder>` (Kiro has no `system` role) — at the tail,
where output-format instructions hold best.

Measured on `kr/claude-haiku-4.5` and `kr/claude-sonnet-4.5` against a 19-field
strict schema before the fix: both answered with their own field names
(`match_score`, `concerns`, `interview_topics`), while a 2-field schema passed
only because those two names appeared verbatim in the prompt.

This is best-effort JSON, not constrained decoding, and it cannot become one on
this route: Kiro's only schema-carrying channel is a tool schema, and
`kiroSanitizer` must strip `additionalProperties`, `$ref`/`$defs` and `anyOf`
(Kiro 400s `Improperly formed request` otherwise) — exactly the keywords a
strict schema is built from. `tool_choice` is not forwarded either, so a tool
call cannot be forced. Callers that need enforcement must route to a provider
with native Structured Output.

Sources: `open-sse/translator/request/openai-to-kiro/responseFormat.ts`,
`open-sse/translator/request/openai-to-kiro.ts`,
`open-sse/translator/request/openai-to-kiro/messageHelpers.ts` (gained
`wrapSystemReminder`, moved out of the frozen translator file).
Tests: `tests/unit/kiro-response-format.test.ts`.

Gap in that fix, found verifying fork.8 on production (fork.9):

| Change                                                                   | Upstream PR | What                                                                                                                                                                             |
| ------------------------------------------------------------------------ | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| fix(kiro): strip the JSON code fence when response_format asked for JSON | —           | fork-only: Claude on Kiro honours the prompt-level schema but wraps the object in a ```json fence anyway, so `JSON.parse(message.content)` still failed for a conforming client. |

fork.8 was probed live against a strict schema whose property names never appear
in the prompt. Both `kr/claude-haiku-4.5` and `kr/claude-sonnet-4.5` returned
exactly `residual_gap_score` / `evidence_kind` / `rationale` — the contract
works — and both fenced the object, on every attempt, despite the instruction
forbidding it. Kiro has no `response_format` to enforce, so the fence is
unwrappable only on our side.

`KiroExecutor.execute` now pipes its SSE through `stripJsonFenceFromSse` when the
request carries `response_format: json_schema | json_object`. The stripper
rewrites `delta.content` only — tool-call and reasoning deltas pass through — and
holds back a trailing run of whitespace/backticks so a closing fence can be told
from real content, releasing it as its own chunk just before the finishing chunk.
A normal chat answer keeps its code blocks: without a JSON `response_format` the
wrapper is never installed.

Sources: `open-sse/executors/kiro/jsonFence.ts`, `open-sse/executors/kiro.ts`.
Tests: `tests/unit/kiro-json-fence.test.ts`.

Gap in that fix, found verifying fork.9 on production (fork.10):

| Change                                                        | Upstream PR | What                                                                                                                                                                                                          |
| ------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| fix(kiro): detect the JSON contract on the translated payload | —           | fork-only: fork.9 asked `body.response_format`, but chatCore hands the executor the already-built Kiro payload — the condition was never true and the stripper never installed. Verified inert on production. |

`KiroExecutor.execute` receives `body` **after** the registry translated it
through `buildKiroPayload`, which is why the executor already reads its
`thinkingExpected` hint out of `transformedBody.conversationState`. fork.9's
`wantsJsonOnlyContent(body)` looked for `response_format` on that payload, found
nothing, and left every response fenced — the live probe on fork.9 returned the
same fenced JSON as fork.8.

The translator now leaves `KIRO_JSON_CONTRACT_MARKER`
(`<response_format>json</response_format>`) at the head of the contract it
appends, and `kiroPayloadWantsJsonOnly` looks for it in the built prompt — the
same channel `<thinking_mode>enabled</thinking_mode>` already travels on. The
tests now drive that decision with real `buildKiroPayload` output instead of a
synthetic OpenAI body, which is the gap that let fork.9 ship green.

Sources: `open-sse/executors/kiro/jsonFence.ts`, `open-sse/executors/kiro.ts`,
`open-sse/translator/request/openai-to-kiro/responseFormat.ts`.
Tests: `tests/unit/kiro-json-fence.test.ts`.

Selected release/v3.8.50 and open-PR fixes adapted for our traffic (fork.11):

| Change                                                              | Upstream PR | What                                                                                                                                                                                                               |
| ------------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| fix(combo): derive Responses stickiness from `input`                | #7277       | adapted in both standard and round-robin dispatch while retaining the fork.3 `combo.name` namespace                                                                                                                |
| fix(resilience): treat client aborts as local lifecycle failures    | #7908/#8011 | adapted across raw-string/DOM abort status mapping, connection cooldown and provider breakers; fork.3 network/queue exclusions and HALF_OPEN recovery remain intact                                                |
| fix(oauth): keep same-email Codex accounts distinct                 | #7825       | shared matcher across every OAuth completion path; workspace identity wins, otherwise a non-empty `chatgptUserId` must match, while an explicit `connectionId` remains authoritative                               |
| fix(codex): use the catalog's real maximum context window           | #11179      | prefer `max_context_window` and advertise GPT-5.6 Codex as 872K input/context plus 128K output                                                                                                                     |
| fix(sse): fail completed streams that emitted no model content      | #8732       | safety adaptation: a bounded frame gate suppresses the successful terminal and emits the protocol-native error first for OpenAI, Responses and Claude; split and 512-KiB completed events preserve fork.7 behavior |
| fix(sse): do not fabricate plaintext for encrypted reasoning        | #8807       | removes placeholder summary mutation while preserving `encrypted_content` in output-item and completed snapshots                                                                                                   |
| fix(kiro): preserve prose interleaved through parallel tool results | #8931       | defers assistant prose until the result batch is complete, without changing the fork.8–10 JSON contract/marker path                                                                                                |

Sources: `open-sse/services/combo/sessionStickiness.ts`,
`src/shared/utils/circuitBreaker.ts`, `src/lib/oauth/connectionPersistence.ts`,
`src/app/api/providers/[id]/models/discovery/codex.ts`,
`open-sse/utils/streamTerminalGuard.ts`, `open-sse/utils/stream.ts`, and
`open-sse/translator/request/openai-to-kiro/toolResultGrouping.ts`.

The #8732 upstream implementation was not copied literally: it appended an error
after `finish_reason: stop`, `[DONE]`, `response.completed`, or `message_stop`.
Clients are allowed to stop at those markers, so fork.11 withholds only the
terminal frame and guarantees that an empty stream's error is the first terminal
event. Complete keepalives and lifecycle frames continue streaming immediately;
the unfinished-frame buffer is capped at 1 MiB and fails open above the cap.

Quality gates (fork.11): new Kiro and SSE logic was extracted into leaf modules,
so the frozen translator and the 800-line production-file cap remain green without
changing the file-size baseline. The nightly mutation test list also records six
fork tests that had drifted out of `stryker.conf.json`, plus the new abort suite.

Quality gates (fork.8): `check:file-size` froze `openai-to-kiro.ts` at 912 lines,
so the helper lives in a sibling module (`openai-to-kiro/responseFormat.ts`,
alongside `messageHelpers.ts` / `adaptiveThinking.ts`) and the translator ends at
907 — no baseline was touched. Extracting it also dropped `complexity` to 2059
against a 2060 baseline. `check:test-file-size` was red from fork.7
(`stream-handler.test.ts` at 873 > cap 800); its six terminal-marker tests moved
to `stream-handler-terminal-marker.test.ts`, leaving 665 + 237 with the same 27
tests passing.

Quality gates (fork.5):

`check:complexity-ratchets` was red on `stable` from fork.3 onward. Measured per tag:
the cyclomatic baseline (2056) was already 2 behind on pristine `v3.8.48`, and the
ported patches added +1 in fork.2 and +1 in fork.3; the cognitive baseline (890) matched
the base and grew +3 / +2 across the same two tags. fork.3 rebaselined `check:file-size`
for these ports but not the two complexity ratchets, so both were rebaselined to the
measured 2060 / 895 with the per-tag evidence recorded in
`config/quality/complexity-baseline.json` and `config/quality/quality-baseline.json`.
The fork.4 patch set itself added zero violations.

Evaluated and deliberately NOT ported:

| Upstream PR                                                              | Why not                                                                                                                                                            |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| #10744 (fail over streaming responses terminated with empty completions) | needs the `openAi` SSE-lifecycle tracker from the #7285 rework; validateQuality.ts has diverged by ~357/73 lines, so porting it would drag a large slice of 3.8.50 |

## Upstream review — 2026-09-08

Reviewed against `origin/stable` at `214e687391ce6b3ebb105f93f0027b2f790e9612`.
Queried all 694 upstream PRs updated since 2026-09-01 and all 278 open PRs with
`gh`; shortlisted production-scope changes for diff, test, discussion and exact
head review. These counts describe discovery, not 694 full code reviews.

Adapted [#12863](https://github.com/diegosouzapw/OmniRoute/pull/12863)
(OPEN at the reviewed upstream head):
subtract cached prompt tokens from Gemini-to-Claude `input_tokens`, clamped to
zero. Gemini's `promptTokenCount` includes the cached prefix; Anthropic's
`input_tokens` excludes `cache_read_input_tokens`. Previously a 100-token prompt
with 90 cached tokens was reported as 100 + 90 and counted as 190 by
`getLoggedInputTokens`. The translated usage now reports 10 + 90 = 100.

- Reviewed PR head: `5002c412819bb439ba08df2ed84717459e1c852d`.
- Functional upstream commit: `d59b0d8dbb543d5bd65c3e8402107d36b92369b2`.
- Adaptation after Claude Code CLI / Opus 5 review: keep cache-inclusive
  `prompt_tokens` and `completion_tokens` in the translator's internal state;
  subtract cache only when building the outgoing Anthropic `message_delta`.
  A literal one-line port made full-cache/zero-output usage fall back to an
  estimate and made stream metadata and response-body totals omit cached input.
  Keeping normalized internal usage also preserves the full input for pricing.
  Reject non-finite, negative and nonnumeric cache counters. No shared stream,
  pricing or metadata implementation changes are required.
- Risk: limited to Gemini-to-Anthropic usage accounting. OpenAI prompt totals,
  output/thinking tokens, terminal events and wrapped stream handling retain
  their existing contracts. No equivalent correction existed at the reviewed
  stable head.
- Sources: `open-sse/translator/response/gemini-to-claude.ts` and
  `src/lib/usage/tokenAccounting.ts`.
- Regression coverage: cached/uncached/full-cache prompts, invalid cache counters,
  cache counts above prompt counts and retained usage across wrapped chunks.
  Seven new `createSSEStream` tests exercise fragmented Gemini/Antigravity input,
  emitted Anthropic usage, single terminal events, completion callback totals,
  SSE metadata and pricing, including full-cache prompts with zero or missing
  output counts. Five of these tests failed against the literal one-line port
  and pass with this adaptation. All 83 tests across seven related suites pass.
  `npm run typecheck:core`, scoped ESLint with the existing suppressions,
  Prettier and `git diff --check` pass.

The initial port was held because `check:file-size` found three production and
six test violations already present at the reviewed stable head. The user then
authorized resolving this debt. The size baseline and limits are unchanged:

- Extract response-header helpers from `chatHelpers.ts`, WebSocket header filtering
  from `codex.ts`, and error-status mappings from `streamHandler.ts` into leaf
  modules. Existing exports and all six moved function bodies are preserved.
- Extract response/capability/log fixtures from the chat-pipeline, chatcore
  translation, combo-routing and translator-helper test suites.
- Split translator replay and pure WebDAV scenarios into separately discovered
  unit suites. All 290 original test cases remain. Their bodies are unchanged
  except for the pre-existing combo fallback fixture failure described below.
- The old combo fallback test returned a Claude response to the second OpenAI
  request and expected only two HTTP calls. Update its mock to fail OpenAI by URL
  and assert the current bounded same-account retry from #9708: two OpenAI calls
  with the same credential, followed by Claude. Production retry policy is unchanged.
- Replace eleven moved explicit `any` annotations with typed/unknown fixture
  fields and reduce the corresponding ESLint suppression count from 261 to 250.

The size gate now passes. The combined final run passes all 477 tests across
21 related files. Scoped ESLint, core typecheck, formatting, the explicit-any
budget, docs-sync and tracked-artifact checks pass. The circular-dependency scan
remains advisory; the extracted production modules have no imports and add no cycles.

Other reviewed candidates (statuses and heads as observed on 2026-09-08):

| PR                                                             | Status / head         | Decision for v3.8.48                                                                                                                                                                                                            |
| -------------------------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [#12585](https://github.com/diegosouzapw/OmniRoute/pull/12585) | OPEN `3df5ac987679`   | Already adapted: Codex passthrough deletes both sampling parameters before returning. Do not import the later shared-rule refactor.                                                                                             |
| [#12644](https://github.com/diegosouzapw/OmniRoute/pull/12644) | OPEN `faa87c818e23`   | Already adapted: malformed message entries are rejected before dispatch; recorded above.                                                                                                                                        |
| [#12827](https://github.com/diegosouzapw/OmniRoute/pull/12827) | OPEN `cc46f41ecf5c`   | Equivalent client version 0.153.4 already present in `open-sse/config/codexClient.ts` and identity tests through `290a8e722`.                                                                                                   |
| [#12899](https://github.com/diegosouzapw/OmniRoute/pull/12899) | MERGED `cb924f14838b` | Rejected as written: the combo-name allowlist returns true before checking `disableNonPublicModels`. The new tests do not combine those settings; do not weaken key policy.                                                     |
| [#12935](https://github.com/diegosouzapw/OmniRoute/pull/12935) | OPEN `bb3d539829b2`   | Not ported: accepts an empty sentinel with nonstandard Claude `stop_reason: length` for an Ollama/Qwen probe outside production scope; preserve empty-output failure handling.                                                  |
| [#12997](https://github.com/diegosouzapw/OmniRoute/pull/12997) | OPEN `1bfbf8636364`   | Not applicable literally: the affected `imageCombo.ts` success-unwrapping path is absent on this base. Do not introduce later image-combo infrastructure.                                                                       |
| [#12982](https://github.com/diegosouzapw/OmniRoute/pull/12982) | OPEN `a747a81555b4`   | Deferred: depends on the later image-combo path in its tests, which also assert the bare-array response rejected by #12997. Needs direct-handler/Codex-path tests on this base before an independent empty-payload adaptation.  |
| [#12785](https://github.com/diegosouzapw/OmniRoute/pull/12785) | OPEN `af7f3351362b`   | Deferred: missing stop-sequence forwarding is relevant, but the literal nullish fallback can emit `[undefined]` for `stop_sequences: null`. Its three input cases do not establish null/empty/precedence behavior on this base. |
| [#11809](https://github.com/diegosouzapw/OmniRoute/pull/11809) | MERGED `cc4e038bc7e3` | Deferred: changes Kiro account-state policy for a missing-profile 403; upstream classifier tests alone do not verify old-base profile discovery, cooldown and account recovery together.                                        |
| [#12391](https://github.com/diegosouzapw/OmniRoute/pull/12391) | OPEN `895b007c809d`   | Deferred: cleanup runs only on abort; successful attempts that clear their timeout still leave listeners. The test aborts every attempt and does not cover that remaining lifecycle case.                                       |
| [#12737](https://github.com/diegosouzapw/OmniRoute/pull/12737) | OPEN `8dade0d1c7c7`   | Deferred: useful premature-WebSocket-close failure, but it relies on the newer Codex public-error allowlist. Adapt and test the old error boundary before porting; do not copy the file-size rebaseline.                        |
| [#12818](https://github.com/diegosouzapw/OmniRoute/pull/12818) | OPEN `911a18c05afa`   | Deferred: `dispatchPrelude.ts` is absent; old inline pinned dispatch has a different fallback set including 524. Needs old-path credential and pin-cleanup regression coverage.                                                 |
| [#12964](https://github.com/diegosouzapw/OmniRoute/pull/12964) | OPEN `0b7be09f44fe`   | Deferred: `credentialPatterns.ts` is absent; changing a regex in the newer sanitizer does not port its security boundary to this base. A separate old-boundary redaction adaptation is required.                                |

Publication policy for this maintenance: `fork-image-fenix007.yml` publishes on
pushes to `stable`, while the inherited CI/quality workflows target other branches
or manual dispatch. Maintenance commits use `[skip ci]` to suppress push-triggered
image publication after local validation, as documented by
[GitHub Actions](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/skip-workflow-runs).
No workflow configuration, release tag or deployment is part of this change.

## Upstream review — 2026-09-09

Reviewed from current `origin/stable` at
`e5ed4b10b4f7f88a8dfa8f71650a4ecbee8732e9` after fetching origin and upstream.
`gh` discovery returned 632 PRs updated since 2026-09-02 and 302 open PRs.
These are discovery counts, not full code-review counts. Production candidates
were compared with the previous review, exact PR heads, diffs, available tests,
bodies and discussion/review records. No discussion or submitted review existed
on #13059 at inspection time; its checks did not establish full upstream CI success.

Adapted [#13059](https://github.com/diegosouzapw/OmniRoute/pull/13059)
(OPEN; reviewed head and functional commit
`a596e5543b5ee43bbe49544d0cc7d0466ecf1e0b`): preserve user-defined property names
when traversing Gemini tool and response schemas.

- Applicability: this base lacks the newer `injectObjectType` / `ensureArrayItems`
  phases implicated by the upstream reproduction. However, its existing
  `convertConstToEnum` and `normalizeAdditionalProperties` visitors already treat
  property maps as schema nodes. A required argument named `const` becomes an
  invalid `enum` / `type` entry in the property map; an argument named
  `additionalProperties` disappears, potentially replaced with a required
  placeholder `reason`. No equivalent fix existed in the reviewed stable code.
- Minimal adaptation: apply the PR's schema-map-aware traversal to the existing
  sanitizer phases only. Keep their constraint transformations, numeric enum
  handling, required-field cleanup, local references and empty-object placeholders.
  Do not introduce newer sanitizer phases or change the unsupported-keyword set.
- Risk is confined to request schema normalization shared by Gemini and the
  existing Cloud Code path, including OpenAI JSON response schemas. Authentication,
  account rotation, quota policy and stream/error handling are unchanged.
- New regression suite: `tests/unit/gemini-schema-keyword-properties.test.ts`.
  Twelve tests cover keyword arguments, nested objects/arrays, actual constraints,
  composition/reference expansion, placeholders, input immutability,
  `buildGeminiTools`, and OpenAI/Anthropic request translation with both stream flags.
  The original code reproduced argument corruption before the fix; upstream's
  type-injection tests alone would not reproduce this older-base defect.
- Validation: 115/115 tests across ten relevant schema/helper/request-translator
  suites; scoped ESLint with existing suppressions, `npm run typecheck:core`,
  production/test file-size gates, Prettier and `git diff --check` pass.
  No live provider call or full application build is claimed.

Other candidate decisions (heads/statuses observed during this run):

| PR                                                             | Status / head         | Decision for v3.8.48                                                                                                                                                                                                                                                     |
| -------------------------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [#12931](https://github.com/diegosouzapw/OmniRoute/pull/12931) | OPEN `c0b5f751c56c`   | Its `injectObjectType` phase is absent. The broader existing-phase collision is addressed through #13059 above.                                                                                                                                                          |
| [#12872](https://github.com/diegosouzapw/OmniRoute/pull/12872) | OPEN `27aef816af5d`   | Defer: stripping tuple keywords relies on `ensureArrayItems`, absent here; copying only the two keys can still emit invalid bare arrays.                                                                                                                                 |
| [#13073](https://github.com/diegosouzapw/OmniRoute/pull/13073) | OPEN `02c30a85e906`   | Defer: changes concurrent Codex cooldown persistence and requires later `providers/codexAccountState.ts`, absent here. The draft itself identifies pending concurrency/current-release review.                                                                           |
| [#13069](https://github.com/diegosouzapw/OmniRoute/pull/13069) | OPEN `05cc73e3978e`   | Not applicable literally: repairs the later `runNonStreamingProviderLeg` split, which this fork does not contain. Do not import that pipeline refactor.                                                                                                                  |
| [#13072](https://github.com/diegosouzapw/OmniRoute/pull/13072) | OPEN `dc3e47702d7d`   | The old semantic passthrough already calls `extractSystemRoleMessages`; the newer mid-conversation/directive-only path is absent. No matching regression on this base.                                                                                                   |
| [#13050](https://github.com/diegosouzapw/OmniRoute/pull/13050) | OPEN `6cac8d211036`   | Its web-search branch forces `stream:false`; this base's fallback preparation does not contain that forced-non-streaming branch. Do not import the newer pipeline or file-size rebaseline.                                                                               |
| [#13052](https://github.com/diegosouzapw/OmniRoute/pull/13052) | OPEN `2a3771cb52a7`   | Defer: security-sensitive combo/alias authority redesign also carries #12899 semantics previously rejected here. Requires independent old-base policy/cache integration coverage.                                                                                        |
| [#13047](https://github.com/diegosouzapw/OmniRoute/pull/13047) | OPEN `39bce7bb099c`   | Defer: changes the meaning of configured `minContentLength` for tool-only responses; helper tests do not verify interaction with this fork's empty-output/fallback guards.                                                                                               |
| [#13038](https://github.com/diegosouzapw/OmniRoute/pull/13038) | OPEN `d1e5c39e5aca`   | Defer: diagnostics span later dispatch gates/runtime units and response-header seams. A separate adaptation must establish attempt-count semantics on the old combo loop.                                                                                                |
| [#13008](https://github.com/diegosouzapw/OmniRoute/pull/13008) | OPEN `c5bb91c4b07f`   | Defer: missing quota error-text forwarding exists, but this changes account-wide quota poisoning for API-key providers. Verify the old dispatch/cache recovery path before a separate port; the upstream call-site test inspects source rather than exercising dispatch. |
| [#13083](https://github.com/diegosouzapw/OmniRoute/pull/13083) | OPEN `28488e54e20d`   | Not applicable: the affected custom-node `dailyQuotaResetTimezone` schema is absent on this base.                                                                                                                                                                        |
| [#12964](https://github.com/diegosouzapw/OmniRoute/pull/12964) | MERGED `0b7be09f44fe` | Status advanced to merged; functional head unchanged. The previous old-sanitizer-boundary deferral still applies (`credentialPatterns.ts` absent).                                                                                                                       |
| [#12863](https://github.com/diegosouzapw/OmniRoute/pull/12863) | OPEN `5002c412819b`   | Already adapted by `e5ed4b10b`; no new functional head.                                                                                                                                                                                                                  |

The open heads for #12585, #12644, #12827, #12785, #12737, #12818,
#12391, #12982, #12997 and #12935 still match the previous review, so its
ported/equivalent/deferred decisions stand. Unrelated UI, Electron, i18n, A2A,
MCP and out-of-scope provider work was excluded from the port.

This maintenance uses the `[skip ci]` publication policy documented above.
No tag, publish dispatch or deployment is part of this change.

## Releasing an image

```bash
git switch stable
# ...commit the change...
git tag -a 3.8.48-fork.N -m "..." && git push origin stable 3.8.48-fork.N
```

CI (`.github/workflows/fork-image-fenix007.yml`) builds `runner-base` for
linux/amd64 + linux/arm64 (separate jobs — the Dockerfile's shared apt cache
mounts deadlock in a single multi-platform build) and publishes
`ghcr.io/fenix007/omniroute:3.8.48-fork.N` (+ `stable`, `sha-*`).

ai-router side: set `OMNIROUTE_IMAGE=ghcr.io/fenix007/omniroute` and
`OMNIROUTE_VERSION=3.8.48-fork.N` in `.env`, then `make omniroute-update`.

Each release pulls another ~1.8 GB image and the VPS keeps every one of them.
Pulling fork.8 filled `/` to 100% on 217.65.79.232, and OmniRoute crash-looped on
`Unable to inspect existing database at /app/data/storage.sqlite: disk I/O error`
until the old images were removed. Check `df -h /` before updating and drop the
tags older than the current one plus its rollback:

```bash
docker rmi ghcr.io/fenix007/omniroute:3.8.48-fork.<old>
```

## Taking a newer upstream release later

```bash
git fetch upstream --tags
git switch -c stable-vX.Y.Z vX.Y.Z
git cherry-pick <patch commits from stable that upstream still lacks>
# run: npx tsc -p tsconfig.typecheck-core.json + the patch-set tests
# then point `stable` at the result and tag X.Y.Z-fork.1
```

Keep patches atomic and keep sending them upstream as PRs — every merged PR
shrinks the set to carry.

## Upstream review — 2026-09-11

Reviewed against `origin/stable` at `a39b546fa0f88e4ee6eac4fe918ac24b8fcdabaa` after
fetching both remotes. Discovery queried 591 upstream PRs updated from
2026-09-04 through 2026-09-11 and 394 open PRs; production-scope candidates
were inspected with their exact head, diff, discussion, tests and checks.

Adapted [#13110](https://github.com/diegosouzapw/OmniRoute/pull/13110)
(MERGED; reviewed head `3bc27642825e8477d6db32db0dbc41abb0f30167`, functional
commit `ef69a48c3d372ca3b166ff67e41f8fa5c1e9c184`): add `contentSchema` and
`unevaluatedItems` to the existing Claude JSON-schema sanitizer's schema-valued
slots. On this base a depth-truncation marker in either slot reached Anthropic as
a string and caused a native Messages schema HTTP 400. The minimal two-key
adaptation recursively replaces only recognized placeholders with `{}`; valid
boolean schemas, `required`, `additionalProperties`, descriptions and caller
input retain their values.

Adapted [#13274](https://github.com/diegosouzapw/OmniRoute/pull/13274)
(OPEN; reviewed head `ad7d4bf9e804e9163daf85315390716f26243b54`, functional
commit `e0ba8167994807e7d4aee7767b5faf583a488ffe`): redact every normalized
`*api-key` header spelling in both request-pipeline capture and persisted log
payloads. Gemini's `x-goog-api-key`, Azure's `api-key`, and ElevenLabs'
`xi-api-key` were otherwise retained in logs. Rate-limit headers remain readable.

[#13304](https://github.com/diegosouzapw/OmniRoute/pull/13304) (OPEN
`2b3e63a470d0bc35f608819f9b4480c9fc7b587f`) was reviewed for Responses-to-Chat
web-search replay. This frozen base already silently ignores the metadata item
and preserves the paired `function_call_output`; a regression test records that
equivalent behavior, so no production patch is needed.

Other production-scope candidates were not ported:

| PR                                                             | Status / head       | Decision for v3.8.48                                                                                                                                    |
| -------------------------------------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [#13285](https://github.com/diegosouzapw/OmniRoute/pull/13285) | OPEN `5eede28fa29d` | Defer: the existing stream terminal guard changes empty-stream ordering; the later Claude lifecycle integration must be adapted and tested as one unit. |
| [#13278](https://github.com/diegosouzapw/OmniRoute/pull/13278) | OPEN `1430ded91039` | Not applicable: the later native Responses passthrough/context-handoff seam is absent.                                                                  |
| [#13193](https://github.com/diegosouzapw/OmniRoute/pull/13193) | OPEN `36a2c23e4758` | Defer: Kiro host fallback must be validated against this fork's Builder-ID auth and response-format adaptations.                                        |
| [#13174](https://github.com/diegosouzapw/OmniRoute/pull/13174) | OPEN `475b75faa373` | Defer: changes Kiro historic tool-call semantics; preserve current parallel-tool grouping until old-base transcript coverage exists.                    |
| [#13171](https://github.com/diegosouzapw/OmniRoute/pull/13171) | OPEN `994a0258a9a2` | Not applicable: this base lacks the later JSON-to-SSE timeout wrapper seam.                                                                             |
| [#13141](https://github.com/diegosouzapw/OmniRoute/pull/13141) | OPEN `993203c9d49d` | Already equivalent: current `cooldownUntilMs` normalizes numeric epochs before combo eligibility.                                                       |
| [#13128](https://github.com/diegosouzapw/OmniRoute/pull/13128) | OPEN `3b5729a2e813` | Defer: custom-tool choice depends on later Responses tool pipeline behavior.                                                                            |
| [#13059](https://github.com/diegosouzapw/OmniRoute/pull/13059) | OPEN `8e98197411d6` | Already adapted by `fc71f2da9`; no new functional head.                                                                                                 |
| [#13221](https://github.com/diegosouzapw/OmniRoute/pull/13221) | OPEN `f6569f387481` | Defer: quota-aware candidate expansion is a later routing architecture.                                                                                 |
| [#13217](https://github.com/diegosouzapw/OmniRoute/pull/13217) | OPEN `462732bfab99` | Defer: alters combo key persistence and live-key filtering together.                                                                                    |
| [#13224](https://github.com/diegosouzapw/OmniRoute/pull/13224) | OPEN `65c05ca1cb79` | Already equivalent to the current Codex catalog/plan-tier refresh patch.                                                                                |
| [#13069](https://github.com/diegosouzapw/OmniRoute/pull/13069) | OPEN `84649e928895` | Not applicable: `runNonStreamingProviderLeg` is absent.                                                                                                 |
| [#13050](https://github.com/diegosouzapw/OmniRoute/pull/13050) | OPEN `5f2f2fab076b` | Still not applicable: no forced-non-streaming web-search branch exists here.                                                                            |
| [#12818](https://github.com/diegosouzapw/OmniRoute/pull/12818) | OPEN `5bc9f2cb71c7` | Existing deferral stands: 401 pin fallthrough needs old combo pin/failure coverage.                                                                     |

All unrelated UI, Electron, i18n, A2A, MCP and out-of-scope provider PRs were
excluded. No tag, publish dispatch or deployment is part of this maintenance.

## 2026-09-18 — Local quality-gate repair (pending publication)

Source: the owned stable patch set at
[`34f4d1ea5dd8b35ef5ebe1cb8eb66ef44980af52`](https://github.com/fenix007/OmniRoute/commit/34f4d1ea5dd8b35ef5ebe1cb8eb66ef44980af52).
This is local maintenance requested after the upstream review was blocked; it is
not an upstream port and does not update the frozen v3.8.48 base.

- Extract existing auth, token-health, Codex, speech, image-alias, chat and modal
  helpers, and split existing tests. File-size baselines and caps are unchanged.
- Move the fork-version route suite into the existing Vitest UI collector. Its
  authentication and disabled-updater checks now run through the normal script.
- Separate the shared Codex reset-credit cache from the HTTP/refresh service.
  Routing reads the same singleton, with the same 15-minute TTL; legacy exports
  remain compatible. This removes the routing-to-provider-mutation import cycle
  that pulled every executor into core auth typechecking.
- Correct nullable date-helper input types and remove obsolete ESLint
  suppressions; no typecheck configuration, test expectations, auth policy or
  production dependency is weakened.

Validation: file-size, test-discovery, core typecheck, lint, DB rules and error
helper gates pass. Focused auth/refresh, Codex, audio, image, provider validation,
chat/cache and reset-credit tests pass. The complete native unit run reports
23,239 passing, 51 failing and 14 skipped tests: 48 failures reproduce on clean
stable, and the remaining three models.dev network timeouts pass on retry (22/22
in that suite). The production build passes with worktree-local dependencies.
Full evidence is recorded in repository-local automation memory. Publication remains
blocked while mandatory checks are red. No release, image or deployment is part
of this maintenance; any eventual maintenance push must use the existing
`[skip ci]` policy.

Opus 5 review follow-up: import the extracted `ImageModelAliasEntry` type explicitly
and close the image test's SQLite connection before removing its owned temporary
DATA_DIR. The cleanup probe leaves a directory before the fix and none afterward;
image tests pass 44/44. Expanded typechecking of all changed production entrypoints
now has no new diagnostics against the base (1,129 baseline, 1,128 current); the
remaining diagnostics are pre-existing. Core typecheck, focused ESLint, size and
discovery gates pass. The existing full-unit failures still block publication.

Baseline test repair follow-up: normalize shell checkout policy with `.gitattributes`
and make text-based fixtures tolerate CRLF without rewriting golden content. Isolate
DNS tests behind an injected privileged-operation seam, reset semantic/provider
cooldown state in the shared chat harness, and replace the live models.dev unit probe
with deterministic HTTP-contract coverage. Combo routing preserves model-lockout enforcement while skipping lower-level
same-account retries when the combo requests failover first, propagating aborts during
fallback delay, and avoiding a second emergency fallback attempt. The account-only `quota-deadline` strategy is no longer exposed as
a combo strategy. Dependency and environment contracts now document the existing gRPC
and live-STT implementation. The complete unit suite passes, including dashboard and
serial collectors; core typecheck, lint, file-size, discovery and production build
remain green. This remains local fork maintenance, not an upstream port.

## Upstream review — 2026-09-21

Adapted [diegosouzapw/OmniRoute #13738](https://github.com/diegosouzapw/OmniRoute/pull/13738)
from reviewed head `e28e26ee460b776cec07b6787402b73897698e94`, merged upstream
on 2026-09-18 as `39cf76c11dd6ee56ca212335dcde3542375f3a0d`.
Decision: **adapt**. The v3.8.48 helper still forwarded digit-leading Gemini
function names, causing the provider to reject the entire tool catalog.

- Preserve the upstream `t` prefix in `normalizeGeminiToolName`, before the
  existing length cap and collision hashing. Keep reverse-name restoration,
  schema cleaning and all provider/account policies intact; no new dependency.
- The production helper matches the upstream preimage. Only the explanatory
  comment is shortened. Extend the regression coverage instead of importing
  later translator changes.
- Reuse and extend the previously held #13752 regression scenarios in this
  isolated worktree; the original dirty checkout is untouched. #13752 was closed
  unmerged as a duplicate on 2026-09-19. This adaptation follows the merged #13738
  prefix, rather than the duplicate's underscore prefix.
- Tests cover short/all-digit names, existing valid names, character replacement,
  namespace stripping, 63/64/65/128-character boundaries, repeated mappings,
  collisions with both `_1tool` and `t1tool` in opposite insertion orders,
  declarations/calls/results, and original-name restoration in OpenAI Chat,
  Responses and Anthropic event shapes. OpenAI/Claude request translators are
  exercised with both stream flags, with input immutability assertions.
- On clean `origin/stable` at `28231896d4595904748a04a02ba4d32a36bfcb78`,
  14 of the 15 regression tests fail. After the adaptation all 15 pass;
  the combined seven-suite helper/translator run passes 46/46.

Upstream has no submitted review on #13738; available checks show a successful
security scan and neutral merge checks. The maintainer reports merge-train tests,
but this is not a claim that all upstream CI passed. Local gate results and
source-discovery evidence are retained in repository-local automation memory.
This maintenance uses the existing `[skip ci]` policy; no release, image publish,
workflow dispatch or deployment is part of this change.

The initial full-unit failures are resolved by a separate local test-maintenance
change, with production memory/UI behavior unchanged:

- Replace the fixed 10ms extraction sleep with a bounded wait for the existing
  queue's `active` and `queued` counters to reach zero. All original persisted
  content, count and ownership assertions remain. A controlled 25ms-per-job probe
  on clean stable reproduces two failures with the old wait (13/15) and passes
  15/15 with the repaired wait. Keep the helper outside the frozen-size test file.
- Normalize CRLF at the UI test's source read; the committed modal blob already
  uses LF. This removes a checkout-dependent source assertion without changing
  the production component or increasing any quality baseline.
- Remove a nested `c8` invocation from `test:coverage:runner`. It cleared the
  outer collector's V8 files before dashboard tests, excluding native results
  and preventing the serial stage when the dashboard-only threshold failed.
  The outer collector and all four 60% thresholds are unchanged. A behavioral
  fixture runs the real three stage wrappers with small test processes: the
  original script loses native coverage; the corrected script retains all three.
- Independent consultation used Claude Code CLI `claude-opus-5`, with tools
  disabled. Its collision concern led to additional assertions that all three
  declarations survive and the executor's second sanitization preserves them.
  Request translators use per-request maps; original-name restoration remains
  covered. Broader native-catalog and forced-tool support is not introduced.

A further local production fix was required by the coverage run: the cooldown
retry timer woke at `13:42:19.134Z` while the account deadline was
`13:42:19.135Z`, consumed the only retry and returned 429. The wait helper now
rechecks its deadline after wakeup and reschedules only the remaining interval.
No retry budget, rate limit or account policy changes. Two deterministic tests
fail against the original helper; all four pass after repair, covering early/late
wakeups, abort during the rescheduled wait, stale callbacks, concurrent waits and
listener/timer cleanup. The existing real-429 recovery test is unchanged.
This is a fork-local correction, not an upstream port.

Final focused validation passes 46/46 Gemini/helper tests and 20/20 repaired-gate
tests. The full `npm run test:unit` passes: 23,304 native tests, 102 dashboard tests
and 20 serial tests, with 14 native skips and no failures. Full lint, core
typecheck, file-size, discovery, formatting of changed code/tests/changelog,
docs-sync, explicit-any budget and tracked-artifact checks pass.
The final `npm run test:coverage` reruns all three collectors on the complete
patch set: 23,309 native, 102 dashboard and 20 serial tests pass (14 native skips).
Coverage is 80.97% lines/statements, 78.37% branches and 86.58%
functions; all unchanged 60% gates pass. Focused cooldown/account tests pass
21/21, with another 5/5 neighboring combo tests. Changed-file typechecking also
passes. Production builds and live-provider validation were not run for this
bounded change.

Discovery covers paginated PR lists from both sources since 2026-09-11, their
main/release/dev commits, releases and discussion lists. Technical review remains
partial; deferred candidates and previous source boundaries are retained in the
existing automation memory. The unchanged original checkout and prior worktrees
are preserved. Source-review boundaries are not advanced by this continuation.

## Codex client maintenance — 2026-09-21

Adapted [diegosouzapw/OmniRoute #14052](https://github.com/diegosouzapw/OmniRoute/pull/14052)
from exact head `0f2882eceeb8a92cf3108efbdad13423e8524a89` (OPEN,
updated 2026-09-19; no merge commit). Decision: **adapt**. The fork advertised
Codex 0.153.4 while this change tracks the released 0.155.0 client. OpenAI's
version-gated catalog and Responses endpoint share the existing version helper.
The official release and npm package for 0.155.0 were verified on 2026-09-21.
This is a client compatibility update, not a claim that 0.153.4 is currently
rejected by the live provider.

- Update the existing `open-sse/config/codexClient.ts` constant and compatible
  client identity preset together. The newer upstream shared constants module
  and incoming-client version forwarding from #13708 are not dependencies and
  are not imported into the frozen base.
- Pin only the already-installed Codex package in the optional `runner-cli`
  Docker stage; the production `runner-base` target does not install that CLI.
  Update environment examples, documented defaults and Codex golden headers.
  No new production dependency, account migration or runtime is introduced.
- Keep validated environment overrides, persisted account/custom headers,
  credential precedence and existing HTTP/WebSocket behavior intact. Existing
  deployment environment pins are not rewritten by this source update.
- Upstream has no submitted reviews. Several upstream CI jobs are red, including
  native unit shards, fast gates and API route typechecking. Author comments
  report a successful live smoke; that is not local live-provider validation.
  The adaptation is checked independently on the fork.
- Updated expectations fail 7/67 on the original production code; the extended
  identity/HTTP/WebSocket checks fail 5/42 before the version change. Regression
  checks cover HTTP and native WebSocket headers, compact responses, safe and
  invalid environment overrides, catalog discovery/fallback, profile credential
  protection, CLI/version alignment and provider golden snapshots.
- Expanded validation found an existing integration test expecting a same-account
  retry despite the default `failoverBeforeRetry: true`. The failure reproduces
  on clean `6d21ae02533f8fd0a40ad7182608f68a294c4ef5`. The test now checks both
  default immediate fallback and explicit `false` with the original same-account
  retry assertions. Production routing and retry budgets are unchanged.

This targeted continuation does not repeat the two-source discovery scan or
advance source-review boundaries. Publication follows the existing `[skip ci]`
policy; no image, release, workflow dispatch or deployment is included.

The first coverage run exposed an unrelated network-dependent DeepInfra catalog
test: it sent its dummy key to the real service, and a 10-second timeout produced
504 instead of the expected local-catalog 200. A controlled aborting fetch on
clean stable reproduces that failure. The test now supplies a deterministic 401
response and verifies the discovery URL/call count plus all original catalog
assertions. The complete provider-model route suite passes 59/59. Production
network errors, timeout handling and fallback policy are unchanged.

Final validation: the focused protocol/integration/golden run passes 123/123;
provider-model route tests pass 59/59. `npm run test:unit` passes all three
collectors. After the test-only network repair, the complete
`npm run test:coverage` passes 23,310 native, 102 dashboard and 20 serial tests
(14 native skips), with 80.98% lines/statements, 78.36% branches and 86.59%
functions. All four unchanged 60% gates pass. Full lint, changed-test lint,
core typecheck, size/discovery, code/test/snapshot formatting, docs/env sync,
fabricated-doc checks, any-budget, changelog and tracked-artifact gates pass.
No live-provider validation or production/Docker build was run for this bounded
version update. The source PR head and `origin/stable` were rechecked unchanged
before publication.

### Retry another Codex account after a combo deadline

A combo may opt in with `config.retryCodexAccountOnTimeout: true` (default: false).
After its Codex target hits the local `targetTimeoutMs` deadline, the router makes
one additional dispatch on another eligible Codex connection before returning to
the combo's provider fallback. Every account selected by the timed-out dispatch
is excluded; API-key connection restrictions and normal quota checks still apply.
Explicitly pinned connections, client cancellation, and already-returned streams
do not rotate. The additional dispatch gets a fresh target deadline, so a 120s
target can now spend up to 240s on Codex before provider fallback.

Implementation: `open-sse/services/combo/targetTimeoutRunner.ts` and
`src/sse/handlers/chat.ts`. Regression coverage:
`tests/integration/combo-codex-account-timeout.test.ts` and
`tests/unit/combo-target-timeout-runner.test.ts`.

## Upstream review — 2026-09-23

Adapted [diegosouzapw/OmniRoute #14279](https://github.com/diegosouzapw/OmniRoute/pull/14279)
from exact head `9976113505f6f1a5e1bb0b0b866aec77787fa643`, merged upstream
on 2026-09-22 as `b9d4ea77b28e995e3acfad6193d731750bc3afad`.
Decision: **adapt**. Tilde-prefixed schema metadata such as `~optional` still
survives the frozen sanitizer and reaches Gemini as an unsupported field,
which can reject the entire tool catalog with HTTP 400.

- Apply only the additional `key.startsWith("~")` condition to the existing
  schema cleaner. Retain the fork's schema-map-aware traversal from #13059;
  real property names beginning with `~` and their `required` entries survive.
  No later schema phases, dependencies or provider policies are imported.
- Replace the upstream two-case suite with nine regression scenarios for this
  base: metadata versus argument names, nested objects/arrays, composition,
  escaped local references, descriptions/enum values/patterns, placeholders,
  idempotence, input immutability, emitted declarations and OpenAI/Claude
  request translation with both stream flags. OpenAI response schemas are
  checked alongside tool schemas.
- All nine new tests fail on clean production code at
  `0a5f7f4232e8a91ae174617aae19ada5e24cac56`; all nine pass after the change.
  Together with keyword-property and digit-leading tool-name regressions,
  the focused run passes 36/36. Live-provider behavior was not exercised.
- Upstream has no submitted review and its PR checks include failures. The
  maintainer reports passing merge-train checks with two inherited Vitest
  timeouts. Neither merged status nor that report substitutes for local gates.

Local validation passes: full unit and coverage collectors, full lint, core
typecheck, file-size, test-discovery, docs-sync, explicit-any budget,
tracked-artifact and changelog gates. The coverage run passes 23,351 native,
102 dashboard and 20 serial tests, with 14 native skips; coverage is 81%
lines/statements, 78.42% branches and 86.58% functions. Production builds and
live-provider checks were not run for this one-line sanitizer change.

The source head was checked before and after diff collection. Paginated
discovery covered both configured sources from 2026-09-11; technical review
remains bounded, with deferred candidates retained in repository-local memory.
Full validation and publication results are recorded there. Any maintenance
push uses the existing `[skip ci]` policy; no image, release or deployment is
part of this change.

## Codex reasoning compatibility — 2026-09-23

Adapted [diegosouzapw/OmniRoute #14065](https://github.com/diegosouzapw/OmniRoute/pull/14065)
at exact head `a932b873f4cfffc2931e145d7f93dbb3f2c37b39`, merged on
2026-09-18 as `de428cef867eceb207475db1c0bc96fb37f08ff4`.
Decision: **adapt**. The frozen executor spreads arbitrary client `reasoning`
fields into the Codex request. OpenRouter-style `enabled`, `max_tokens` and
`exclude` therefore reach a backend that rejects them as unknown parameters.

- Keep only `effort` and `summary` before automatic summary injection. Remove
  an empty object even when no effort is resolved. Interpret `enabled: false`
  as `none` only after model suffix, nested effort and flat effort selection;
  it wins over the account default, not over explicit per-request effort.
- Preserve this fork's existing clamp, ultra-to-max mapping, native passthrough,
  compact endpoint, summary/include behavior and caller-input immutability.
  The newer upstream force-rule selector is absent here and is not introduced.
  Do not import the upstream file-size rebaseline or unrelated executor changes.
- The source restores an earlier fix lost in upstream's #13717 squash; the
  maintainer flags a possible later reintroduction through #13224. The inspected
  head contains the whitelist. Upstream unit/quality checks include failures;
  merged status and maintainer test reports are not local validation evidence.
- New independently authored tests fail 15/16 on clean production code at
  `5b1cd4c4cb06c1b4186c0e1c2a9dac431e1f1f8f`; all 16 pass after adaptation.
  The combined nine-suite Codex run passes 90/90, including captured HTTP
  requests with both client stream intents, WebSocket `response.create` and
  normal socket closure, compact/native paths, effort precedence, clamping,
  unknown-only objects, explicit includes and unchanged malformed-value behavior.

Full gate results and two-source review coverage are recorded in the existing
repository-local maintenance memory. Live-provider validation is not claimed.
Publication uses the existing `[skip ci]` policy; no release, image publication,
workflow dispatch or deployment is part of this maintenance.

Final validation: full unit passes 23,369 native, 102 dashboard and 20 serial
tests (14 native skips). Coverage passes 23,356 native, 102 dashboard and 20
serial tests (14 native skips): 80.99% lines/statements, 78.41% branches and
86.59% functions, above all unchanged 60% gates. Full lint, core typecheck,
file-size, discovery, docs-sync, any-budget, tracked-artifact, changelog,
changed-code/test formatting and diff checks pass. Production build exits zero
with 87 bundler warnings; its existing configuration skips full type validation,
so it is not a substitute for the separately passed core typecheck. Build-time
SQLite is in-memory; no live-provider or deployed-runtime smoke was performed.
Independent read-only review found no blocking issue.

## Kiro tool documentation — 2026-09-23

Adapted [diegosouzapw/OmniRoute #13808](https://github.com/diegosouzapw/OmniRoute/pull/13808)
at exact head `425740d5d4fc04292d8498d289f53379808a946e`, merged on
2026-09-16 as `3fd2440f8aded01b07d8407cea056b68004e78b1`.
Decision: **adapt**. On this frozen base, a tool description longer than
10,000 characters is replaced by a pointer, but its full text remains in a
private `_toolDocs` history field on multi-turn requests, outside prompt content.
The no-user fallback also bypasses description relocation entirely.

- Retain the documentation and its original user-turn carrier in conversion-local
  variables. Keep exactly one documentation block in prompt content: the original
  turn when it enters history, or the current turn for single-user/no-user inputs.
  Do not assume server-side transcript retention or omit docs on later requests.
- Extract the existing schema/description conversion into the small
  `openai-to-kiro/toolDocumentation.ts` helper and use it for both attachment paths.
  The fallback now shares the existing blank-description normalization as well as
  the size limit. Short nonblank descriptions and schema sanitization are unchanged.
- Unlike upstream, embed history and newly relocated fallback documentation only
  after conversation-ID derivation. Preserve the frozen history/pre-compression
  seeds, including empty image/tool-result turns and synthetic-user exclusions.
  The existing single-user long-documentation seed is unchanged; this patch does
  not redesign session identity. Preserve JSON-contract tail markers, thinking,
  profile ARN, images, tool-result grouping and assistant prose.
- Do not import the newer translator or its other helpers, add dependencies,
  alter quotas/auth/streaming, or raise file-size baselines. Source review found
  no submitted review or PR discussion; upstream native tests pass but quality
  and merge-integrity checks fail. Local validation is independent of that CI.
- The initial 15-case suite fails 14 cases on `b933187a52d9b4de450a0bc47982ad8ade0fa28e`
  and passes after adaptation. The expanded 20-case suite covers both stream
  intents, growing histories, assistant-first/only/ending and empty conversations,
  mixed tools and length boundaries, immutable inputs, preserved IDs, JSON/images,
  interleaved parallel results, and actual executor HTTP payloads/error status.
  Together with ten neighboring suites, the focused run passes 116/116.

Full validation results and source-review coverage are retained in the existing
repository-local maintenance memory. Tests use isolated data directories; no
default local database inspection, live-provider call or deployment is included.
Publication follows the existing `[skip ci]` policy without changing workflows.

The full unit run exposed an existing wall-clock-sensitive session-pool test:
its 50-60ms cooldown elapsed before an assertion after a 107ms scheduling delay.
The same assertion fails on unchanged `b933187` with a controlled 120ms delay.
Freeze only this test's clock and jitter, keep its original assertions and add
exact remaining-time and recovery-boundary assertions. Production cooldowns,
timers and routing are unchanged; no timeout or test assertion is weakened.

Final validation: full unit passes 23,347 native, 102 dashboard and 20 serial
tests (14 native skips). The successful coverage retry passes 23,352 native,
102 dashboard and 20 serial tests (14 native skips): 81% lines/statements,
78.43% branches and 86.58% functions, above all unchanged 60% gates. The initial
coverage attempt ran out of disk space and is not counted as a passing run.
Full lint, core typecheck, file-size, discovery, docs-sync, any-budget,
tracked-artifact, changelog, changed-code/test formatting and diff checks pass.
Production build exits zero with 87 bundler warnings; its existing configuration
skips full type validation, so core typecheck was run separately. Build-time
SQLite is in-memory; no live-provider or deployed-runtime smoke was performed.
Independent read-only review found no blocking issue.

## Expired OAuth connection recovery (2026-09-28)

On 2026-09-25 22:38-22:50 UTC the Codex upstream answered every Plus account with
`401 Incorrect API key provided` while refreshes failed, so nine accounts were
marked `expired`. Their access tokens stayed valid, but they never returned to
routing: the health check logged `Retrying expired … (attempt 1/3)` every minute
and then returned, because Codex refresh is expiry-driven only. The retry state
(`expiredRetryCount`/`expiredRetryAt`) was also never persisted: `provider_connections`
has no such columns, so every sweep saw attempt 1. On 2026-09-28 the remaining
pool was exhausted and the `coding` combo returned `503 all targets exhausted`.

- `src/lib/tokenHealthCheckExpired.ts` stores retry state in
  `providerSpecificData.expiredRetry` with a 5-minute exponential backoff capped at
  4 hours, and probes an expired connection whose access token has not lapsed.
- The probe (`probeOAuthAccessToken`, `src/lib/providers/oauthTestConfig.ts`) sends the
  connection-test request through the connection proxy and never refreshes, so a
  rotating refresh token is not consumed. Accepted: status `active`, errors and retry
  state cleared. Rejected: stays `expired` and backs off. Probe-capable providers keep
  probing; refresh-based retries still stop after three attempts.
- `OAUTH_TEST_CONFIG` moved unchanged from the connection-test route into that module so
  the health check does not import the route graph.

Tests: `tests/unit/token-health-check.test.ts`, `tests/unit/token-health-check-circuit-breaker.test.ts`.

## Perplexity Web sources, Deep Research and threads (2026-09-29)

The frozen 3.8.48 `perplexity-web` executor sent `mode:"search"` for every model (the
backend now answers it as `CONCISE`/`FAILED`), did not parse the workflow API answer
format, dropped `web_results`, and capped every stream at the TLS client's 30 s
default. A live capture on 2026-09-29 also showed the production cookie had expired:
Perplexity served it as an anonymous visitor (HTTP 200, `logged_out_thread_sign_in`
upsell, "sign up and retry" answer) while the connection still showed as active.

- Protocol layer ported from upstream `release/v3.8.51` (#10259 workflow_block,
  #13968/#14121 citation cleanup, quota upsell, `event: end_of_stream` EOF, `copilot`
  catalog). Legacy ids `pplx-gpt` / `pplx-gpt-5.4` still resolve.
- Sources: `web_result_block` (fallbacks: Sources tab, workflow step sources) are
  returned as top-level `citations` + `search_results` (Perplexity API shape) and
  `message.annotations` / `delta.annotations` url_citation entries. The response
  sanitizers now pass these fields through. Streaming sends them on the chunk before
  the stop chunk.
- `perplexity` request extension: `citation_mode` (`clean` default, `numbered`,
  `markdown`), `language` (BCP-47), `coordinates` `{latitude, longitude}` (local
  search), `research_interaction` (`auto` default, `manual`). Invalid values → 400.
- `pplx-deep-research` (`mode:"research"`, `pplx_alpha`) with a 15-minute TLS timeout
  (`OMNIROUTE_PPLX_RESEARCH_TIMEOUT_MS`). Clarifying questions are answered in the same
  thread automatically; `manual` returns them as the answer. Workflow search queries and
  sources stream as `reasoning_content`, which keeps research streams ready/alive.
- Threads: a follow-up whose echoed transcript matches a previous answer is sent with
  `last_backend_uuid` + `read_write_token` (6 h, 500 entries, scoped per credential;
  citation formatting and whitespace are normalized before matching).
- A logged-out session returns 401 `session_logged_out` instead of the canned answer.
  Detected by the `logged_out_thread_sign_in` / `fraud_authwall_upsell` (LOGIN) upsell.
- `perplexityTlsClient` fix (fork.22): when the first streamed byte arrives after the
  5 s window, the binding has already written the whole SSE body to the stream file
  and resolves with an empty `body`. The buffered branch returned that empty body, so
  every late-flushing answer (all anonymous answers, ~7 s) reached chatCore as an empty
  200 and was retried three times as `empty_response_retry_exhausted`. The branch now
  returns the file contents.
- Answers get a 5-minute TLS budget (`OMNIROUTE_PPLX_TLS_TIMEOUT_MS`) instead of the
  client's 30 s default, which bounds the whole stream: live Pro follow-ups took 42 s.
  Mid-stream transport failures return 502 `PPLX_STREAM_ERROR` instead of rejecting.
- Live check 2026-09-29 (Pro account, local): pplx-auto 12 s / 15 sources; same-thread
  follow-up 42 s / 72 sources; Deep Research 141 s / 118 sources, 86 reasoning chunks,
  and its same-thread follow-up 137 s kept the first answer's context.

Tests: `tests/unit/perplexity-web-sources-research.test.ts` (fixture
`tests/fixtures/perplexity-web-live-2026-09-29.json`), `tests/unit/perplexity-web.test.ts`.

### Perplexity Web limits card (fork.24)

- `open-sse/services/perplexityQuotaFetcher.ts` reads `GET /rest/rate-limit/all`
  (Firefox TLS + same-origin browser headers; plain requests get a Cloudflare page),
  cached 60 s per connection, fail-open. Only remaining counts exist (no totals or
  reset times; Pro Deep Research is ~20/month since Feb 2026).
- Usage/limits: `perplexity-web` joins `USAGE_FETCHER_PROVIDERS`,
  `USAGE_SUPPORTED_PROVIDERS` and the API-key limits set. The card shows Deep Research,
  Pro Search, Labs and Agentic Research as whole-number counts (`countUnit`). Windows
  carry `fractionReported: false`, so the generic preflight never parks the whole
  account because one mode is exhausted.
- `pplx-deep-research` on an account with `remaining_research = 0` returns 429
  `quota_exhausted` without an upstream call; `hasPerModelQuota("perplexity-web")`
  makes that a model-only lockout, so Pro search keeps routing to the account.

Tests: `tests/unit/perplexity-web-quota.test.ts`.

### Perplexity Deep Research request budget

`perplexity-web/pplx-deep-research` has a fixed 15-minute local request budget.
The policy feeds both Bottleneck scheduling/execution expiration and chatCore's
upstream-start timeout; other Perplexity models and providers retain the configured
global defaults. The Perplexity TLS executor already applies the same 15-minute
default to the native request through `OMNIROUTE_PPLX_RESEARCH_TIMEOUT_MS`. Automatic
clarification turns share one execution deadline with a one-second margin, so a late
continuation cannot start another full 15-minute native call after the outer timeout.

Bottleneck expiration errors now describe a local scheduling/execution budget rather
than claiming the whole interval was queue wait. Quotas, concurrency and authentication
are unchanged.

Sources: `open-sse/config/modelRequestBudgets.ts`,
`open-sse/services/rateLimitManager.ts`,
`open-sse/handlers/chatCore/upstreamTimeouts.ts`,
`open-sse/executors/perplexity-web.ts`. Tests:
`tests/unit/perplexity-deep-research-timeout-policy.test.ts`,
`tests/unit/rate-limit-queue-timeout-message-4165.test.ts`,
`tests/unit/perplexity-web-sources-research.test.ts`.

## Queued request context isolation (2026-09-30)

Source: [diegosouzapw/OmniRoute PR #14621](https://github.com/diegosouzapw/OmniRoute/pull/14621),
head `fe1b37ea24e3adaac150b74812c59f72d9a19b77`, merged as
`854fd33e93003915debf85dc3c5d2b2c3fd57fac`. Status checked 2026-09-30:
**merged**, with the same reviewed head. Thanks @maxmad64bis.

Decision: **adapt**. A queued request on the frozen limiter can inherit the async
context of the request releasing the slot. This also lets queued proxy diagnostics
write into another request's capture sink. The regression suite reproduces nine
failures on unchanged `7255a1707591b720665a729289399bfc148ecaf6`.

The adaptation binds the caller's callback with Node's existing `AsyncResource.bind`
at the frozen `withRateLimit` boundary, using it in both scheduling paths (with and
without an abort signal). Upstream binds its newer `wrappedFn`; that wrapper and
its unrelated architecture are not imported. No production dependency is added.
The disabled limiter path, concurrency limits, timeout classification and abort
listener cleanup retain their existing contracts. Cancelled jobs can still reach
the old queue callback, where the executor checks the request signal before IO.

`tests/unit/rate-limit-queue-context.test.ts` covers Codex, Kiro and Gemini with
and without signals, callers without a context, context after an await, rejection,
queued disconnect, pre-aborted requests, the disabled path and real proxy capture
sinks without network access. All eleven cases pass after the adaptation.

The accompanying maintenance tests correct two stale assertions against existing
stable behavior: Codex uses the token-granted personal workspace rather than an
organization membership, and OpenAI's catalog places GPT-6 Sol/Luna ahead of the
GPT-5.6 family. The promptless image-route test mocks DNS for its already mocked
HTTP input, while retaining public-address validation and checking the uploaded
image bytes. Production OAuth, model catalogs and image handling are unchanged.

Publication uses the existing `[skip ci]` policy; no workflow changes, release,
image publication or deployment are included.

### Gate repairs

A full unit run exposed a separate preservation defect in the frozen compression
code: all-decimal sentinel entropy let the `const_case` matcher extract an internal
marker a second time, so restoration could leave that marker in place of protected
text. Two deterministic regression cases fail on the unchanged implementation and
pass with a lowercase prefix on the random seed, including the non-crypto fallback.
The random byte count and public compression API are unchanged. This is a local
repair, not an upstream port; the baseline implementation is
[`preservation.ts` at 7255a170](https://github.com/fenix007/OmniRoute/blob/7255a1707591b720665a729289399bfc148ecaf6/open-sse/services/compression/preservation.ts).

The environment documentation also now includes the already implemented
`OMNIROUTE_PPLX_RESEARCH_TIMEOUT_MS` and `OMNIROUTE_PPLX_SEARCH_HINT`; their absence
caused the existing environment-contract test to fail.

The existing file-size violations were repaired without changing thresholds:
Perplexity wire helpers now live in `open-sse/executors/perplexity-web/wire.ts`,
re-exported through the existing protocol entry point; registry tests live in
`tests/unit/perplexity-web-registry.test.ts`. Existing request-snapshot, midnight
quota-reset and quota-cache helpers moved verbatim into `chatRequestUtils.ts`,
`quotaResetParsing.ts` and `providerLimits/quotaNormalize.ts`. Public exports are
preserved and the protocol modules do not introduce an import cycle. No provider
behavior was added as part of this structural gate repair.

The Codex timeout integration fixture preloads the existing compression modules
before starting its 1500 ms account budget. This prevents cold TypeScript module
initialization from consuming the budget before the first mocked upstream call;
the timeout, failover and account-allowlist assertions are unchanged.

Validation on the final implementation: `npm run test:unit` passed 23,519 tests
with 14 skips; the five relevant integration suites passed all 29 cases.
`npm run test:coverage` passed the unchanged 60% thresholds: statements/lines
81.04%, branches 78.46%, functions 86.64%. Full lint, core typecheck, production
build, file-size, test discovery, environment/docs synchronization, fabricated-doc,
T11 any-budget and tracked-artifact gates passed. Build emitted filesystem-tracing
warnings in unchanged modules. All runtime checks used isolated data directories.
The hook checks were also run directly, with `lint-staged --no-stash` to respect
the maintenance policy against automatic stashing. No gate or threshold was weakened.

## OAuth reauthentication lifetime reset (2026-09-30)

Source: [diegosouzapw/OmniRoute #15135](https://github.com/diegosouzapw/OmniRoute/pull/15135),
reviewed head `f9b915e4e0b5da7476398cac70eabd61b706eaf1`, **OPEN** on
2026-09-30 (no merge commit). Decision: **adapt**. The exact head, discussion,
reviews and CI were checked; upstream native unit/docs/quality checks are red,
so validation is performed independently on this fork. Thanks @JxnLexn.

Reauthentication replaced `expiresAt` but left the old `tokenExpiresAt` and
OAuth error fields. The health scheduler prefers the stale clock and could
immediately attempt an unnecessary refresh. Twelve regression scenarios fail
on unchanged `d2137618859e3204811391356b0023f4ebeef2a8`.

Adapt the shared `buildOAuthTokenUpdate` payload to the frozen persistence helper
and four existing route updates (exchange, poll, poll-callback, import-token).
Both expiry fields are replaced, including clearing unknown expiry, and obsolete
error fields are cleared. Existing account matching, email requirements, public
ticket `allowImplicitMatch: false`, active-state policy and creation behavior stay
unchanged. The later upstream degraded-project handling is not imported.

The new real-SQLite regression suite covers Codex/Kiro/Gemini known and unknown
expiry, the next health check, four HTTP completion paths, concurrent separate
accounts, bound versus unbound public-ticket persistence and a terminal result
from an old health refresh after a new sign-in. Provider transport is mocked;
no live account credentials are used. Existing auth, deduplication, refresh and
compare-and-swap suites provide adjacent coverage.

Validation on base `d213761885`: 23,568 unit tests passed with 14 skips;
24 focused and 57 adjacent OAuth/refresh tests passed. Coverage passed with
81.10% statements/lines, 78.43% branches and 86.68% functions. Full lint, core
typecheck, build and static gates passed. Runtime checks used isolated data
directories. Remote stable advanced during validation; the final integration
checks are recorded separately below before publication. Publication uses the existing
`[skip ci]` policy without workflow changes, image publication, release or deployment.

### Integration with concurrent stable update

During validation, stable advanced to
[`7e20ea6273505fa5f674f531b4fbb08d562b7236`](https://github.com/fenix007/OmniRoute/commit/7e20ea6273505fa5f674f531b4fbb08d562b7236)
with the account/model-access changes from fork PR #2. The OAuth commit rebased
without conflicts. The new base introduced two size-gate failures:
`accountFallback.ts` had 2,035 lines against 1,953, and its test had 2,111 against
1,982. Extract the unchanged model-error classifiers into `accountModelErrors.ts`
and move the existing model-error tests into `account-fallback-model-errors.test.ts`.
Existing public exports, classifier expressions, lock state and all assertions are
preserved; TypeScript AST comparison confirms 100 declarations and 93 test bodies
are identical across the split. The size thresholds remain unchanged. Remove the one obsolete ESLint `any`
suppression for the account-fallback fixture that the incoming PR had typed;
no suppression is added or expanded.

On base `7e20ea6273`, all 150 focused OAuth, Codex, account-fallback and model-access
tests passed, followed by 23,577 unit tests (14 skips) and 29 integration cases.
Full lint, core typecheck, static gates and production build passed. Coverage passed
with 81.11% statements/lines, 78.44% branches and 86.68% functions. Runtime checks
used isolated data directories; build retained warnings in unchanged modules.

Stable then advanced to
[`bb71342bcdeaf057370610d39301a082a82e6d11`](https://github.com/fenix007/OmniRoute/commit/bb71342bcdeaf057370610d39301a082a82e6d11)
with fork PR #3 (GPT-6.1 Sol and Codex client identity). Both commits rebased
without conflicts; all seven authored runtime/test file hashes stayed identical.
After reviewing the incoming diff, rerun 125 affected unit files (1,069 tests)
and five routing/contract integration files (34 tests): all passed. Full lint,
core typecheck, static gates and production build also passed on this final base.
The full unit and coverage results above belong to base `7e20ea6273`; the second
rebase was validated with the affected suites rather than repeating those full runs.
No workflow, coverage threshold, runtime dependency or deployment was changed.

### Маршрутизация Perplexity по доступной квоте модели

Перед выбором аккаунта `src/sse/services/perplexityQuotaRouting.ts` проверяет
оставшееся число запросов для запрошенной модели: Deep Research использует
`remaining_research`, модели каталога с режимом `copilot` — `remaining_pro`.
Аккаунты с нулём исключаются только для этой модели. При наличии подтверждённой
квоты аккаунты с неизвестным остатком не выбираются; если подтверждённо доступных
нет, неизвестный остаток допускается как резерв при сбое получения квот.

Счётчики используют общий с исполнителем кеш на 60 секунд, который сбрасывается
после запроса модели. Когда у всех разрешённых аккаунтов ноль, маршрутизатор
возвращает 429 с областью модели и предложением повторить проверку через минуту;
аккаунты не выключаются, время месячного сброса не выдумывается. Явные ограничения
API-ключа, принудительный аккаунт и существующие ограничения доступности сохраняются.
Поведение проверено `tests/unit/perplexity-quota-routing.test.ts` на пяти аккаунтах,
при обновлении квоты, неизвестном остатке и устаревшей общей отметке исчерпания.

## Codex deferred tools for `tool_search` (2026-10-01)

Fork-only fix. Codex CLI 0.159.x sends the `tool_search` hosted tool together with
MCP/dynamic function tools marked `defer_loading: true`. `normalizeCodexTools`
rebuilt flat function tools from a whitelist (`type`, `name`, `description`,
`parameters`, `strict`) and dropped `defer_loading`. The Codex backend then
rejected every such turn with `400 Invalid Value: 'tools.tool_search'.
tools.tool_search requires at least one deferred tool`.

Production symptom (airouter, 2026-10-01): Codex CLI 0.159.3 against same-named
combos `gpt-6-astra` / `gpt-6.1-sol` failed on the codex target, and the combo
fell through to `openai/*`, whose chat downgrade surfaced unrelated terminal
errors (`tool_choice is only allowed when tools are specified`, `'messages' moved
to 'input'`, `max_tokens is not supported`). Reproduced live: `codex/gpt-6-astra`
with `[function, tool_search, function{defer_loading:true}]` → 400, while the same
flag inside a `namespace` or on a `custom` tool passed.

Change: `open-sse/executors/codex/tools.ts` keeps a boolean `defer_loading` from
the flat tool or the nested chat-shaped `function` object when flattening.
Non-deferred tools stay unmarked. Test: `tests/unit/codex-tool-search-deferred.test.ts`
(red on unchanged `d56a63b`, green with the fix for the leaf normalizer; the
`transformRequest` cases cover native and translated passthrough).

Follow-up: Codex normalization and OpenAI-format cleanup now remove optional
`tool_choice: "auto"` / `"none"` when tools are absent or become empty. OpenAI
cleanup checks after tool normalization, including hosted-only Responses-to-Chat
requests and empty Gemini declarations. Mixed hosted/function requests keep the
surviving function and its choice; forced choices remain subject to existing
validation. Regression coverage: `tests/unit/tool-choice-without-tools.test.ts`
(red before the fix, green afterward; native and translated Codex paths covered).

## Production maintenance — 2026-10-07 (Responses EOF, retry hints, context relay)

Based on `origin/stable` `7f6b411be0e74c876f134f22d1e1de2b19d4f906`.
This is a targeted continuation of the partial September 11–October 7 source review;
it does not advance either source's completed-review boundary.

- **Adapt:** [diegosouzapw/OmniRoute #15310](https://github.com/diegosouzapw/OmniRoute/pull/15310),
  head `e803669fc6b1eb576367e8ad060d011274013856`, merged as
  `841d1809dfc6e04f30b789c1c98e85f6efa7186b` (merged status checked October 7),
  thanks @fidelix. Chat-to-Responses EOF without a finish signal previously
  fabricated success. Emit a sanitized `response.failed` with partial output and
  failed completion accounting; preserve queued deltas for slow readers. Unlike
  upstream's newer terminal/boundary architecture, this adaptation uses the old
  translator and stream callbacks. It accepts OpenAI `[DONE]` and explicit finish
  reasons, uses a Responses-specific terminal flag, and preserves the frozen
  `length`/`content_filter` success contract. Claude's existing `message_delta`
  stop-reason contract is preserved. No Chat/Claude terminal redesign is included.
  The small terminal builder extraction keeps the frozen file-size ceiling intact.
- **Adapt behavior only:** [router-for-me/CLIProxyAPI #6383](https://github.com/router-for-me/CLIProxyAPI/pull/6383),
  head `376b4780b3e671b5ee8f9dd908cb49123a830c1f` (open, unmerged on October 7),
  thanks @jroth1111. OmniRoute already preserved upstream error headers, but its
  `parseInt` accepted malformed Retry-After prefixes. Accept nonnegative integer
  seconds and HTTP dates, reject malformed/overflow values, and interpret all three
  HTTP-date forms in GMT. Retain the 24-hour cap, provider-specific Antigravity
  override, and existing downstream default cooldown for zero/elapsed hints. No Go
  code, new dependency, runtime, scheduler or error-interface migration is copied.
- **Local repairs found by the full gates:** the original stable reproduces a
  Responses-native Codex context-relay failure: the internal Chat summary inherited
  the outer `/responses` endpoint. Give only the internal handoff request its own
  Chat endpoint/body metadata for both context and universal handoffs; preserve the
  user request, authentication and account selection. The guard requires Chat
  messages with no Responses input, so a client-supplied marker cannot reclassify
  a Responses-shaped request. Correct fixtures to exclude quota probes and to expect the optional
  tool-choice removal already introduced by fork commit `5bdb7520b6`.
  Remove stale comments from `localDb.ts` to restore its frozen size ceiling;
  parsed code/export equivalence was checked and no ceiling was raised. Repair two
  pre-existing non-bullet changelog fragments. The documentation checker now
  recognizes the fork-mandated ai-router Mattermost webhook as an external-tool
  environment variable, alongside its existing explicit external-variable list.

Regression coverage exercises partial text/reasoning/tool EOF, explicit finishes,
trailing usage, `[DONE]` with/without newline, shared hub-state isolation, Gemini and
Antigravity stop/error/usage-only endings, Claude finish/EOF, slow-reader failure
terminals emitted before or during flush, known-error flush exceptions, pending
cleanup with an unrelated concurrent request, and cancellation/abort propagation.
Retry tests cover invalid numbers, overflow, all HTTP-date forms under a non-UTC
host timezone, body fallback, zero, cap and concurrent isolation. Context-relay
pipeline tests verify summary generation, unchanged Responses input/instructions,
real account failover and one-shot handoff consumption. All runtime tests use an
isolated data directory, without live provider credentials.

Independent consultation used Claude Opus 5.5 through the local advisor workflow.
Its confirmed EOF terminal/queue and asctime timezone findings are covered above;
shared-state, cooldown and completion-consumer concerns were checked against this
frozen implementation. Partial failure usage is passed to existing failure logging;
this change does not add success billing or token estimation for failed streams.
Publication follows the existing `[skip ci]` policy without workflow edits, release,
image publication or deployment.

Validation: the full unit run passes 23,734 tests (14 skipped); the coverage run
passes its 60% gates with 81.15% lines/statements, 78.52% branches and 86.68%
functions. Full lint, core typecheck, production Turbopack build, file-size,
test-discovery, any-budget, docs-sync, fabricated-docs, tracked-artifact,
changelog-integrity and build-scope checks pass. The build used an isolated copy
of installed dependencies with its inherited cyclic nested dependency link removed;
the original checkout's dependencies were not modified.

Before publication, `origin/stable` advanced by two disjoint Codex reset-credit
routing commits to `ca373532b0aabd4b4951ea25dfcbaaca9b6c50b6`. All four maintenance
commits were rebased without conflicts. The 132 affected routing, quota, handoff,
streaming and retry tests, full lint, core typecheck and static gates pass again
on that base; the earlier full-suite/coverage/build results are recorded separately
in the local maintenance ledger. Neither source patch changed at final head-SHA
revalidation.

## Production maintenance — 2026-10-14 (Kiro schema names)

Based on `origin/stable` `8e870e3c14f307805b242588ef64649f9797deb5`.
The September 11–October 14 paginated source discovery remains a partial technical
review; neither source's completed-review boundary is advanced.

Source: [diegosouzapw/OmniRoute #16469](https://github.com/diegosouzapw/OmniRoute/pull/16469),
head `990fccf3aa3254f69eb7db8e6e79c75afa9f5fd4`, merged as
`a49ef06f416ed48502bbaaeb4ab3c7d8b839d30d` (merged status checked October 14).
Decision: **adapt**. Thanks @ryanngit. The pinned diff, implementation, tests,
discussion, reviews and CI were inspected. Upstream unit/build/quality checks
include failures; merged status is not used as proof of safety.

The frozen Kiro sanitizer deleted tool parameters called `if`, `not`, `$ref`,
`additionalProperties` and other schema keywords before dispatch. Preserve names
inside `properties` and `patternProperties`, recursively sanitizing each schema
value. No equivalent fix exists at the reviewed stable head.

Only this independent part of #16469 is adapted. Root union flattening, forced
object types and filtering/deduplicating `required` remain outside this change.
Use `Object.fromEntries` instead of the source's indexed property-map assignments,
so `__proto__` remains an own data property. Existing unsupported-keyword removal,
required handling, tool-name hashing/reverse maps and prompt-based JSON response
contracts are preserved. No dependency or runtime is added; MIT attribution is
retained here and in the changelog fragment.

Nine of ten independent regression cases fail on unchanged stable; all ten pass
with the adaptation. They cover keyword names, nested arrays/maps, actual schema
constraints, patterns, special names, booleans/malformed maps, immutable inputs,
and OpenAI- and Claude-shaped tools through `buildKiroPayload` with both stream
flags. A separate isolated real-chatCore probe captures preserved keyword arguments
at mocked Kiro HTTP dispatch. Post-sanitizer executor serialization retains an own
`__proto__` parameter without modifying `Object.prototype`; no live provider is used.

### Gate repair and independent review

The original stable fails the frozen test-size gate: the image handler suite has
2,085 lines against its 2,019 ceiling. Move its complete Codex subsection into
`tests/unit/image-generation-codex-handler.test.ts`. TypeScript AST comparison
confirms all 45 original test statements, bodies and assertions remain identical:
35 stay in the original file and ten move. Both files pass their unchanged size
limits and generic discovery. No Stryker/TIA entry named the original suite.
Remove one obsolete explicit-any suppression for the unchanged
`codex-session-affinity-reset-aware-5903.test.ts`; no suppression is added or raised.

Independent consultation used the advisor workflow with verified model
`claude-opus-5-5`, tools and session persistence disabled. No confirmed blocker was
found. Its isolation concern led to an unconditional temporary DATA_DIR for the
new Codex suite, SQLite close before cleanup, and an offline run with DNS APIs
throwing and a pre-exported shared-path sentinel. All ten tests pass without
accessing that sentinel; fan-out also passes in isolation. Conditional-schema/data
traversal limitations remain separate from this bounded backport.

Validation: full unit passes 23,728 tests with 14 skips; coverage passes all
unchanged 60% gates (81.23% statements/lines, 78.57% branches, 86.80% functions).
After the final test-only isolation hardening, all 342 affected Kiro/image tests
pass. Full lint, core typecheck, production build, file-size, discovery, any-budget,
docs-sync, tracked-artifact, changelog, formatting and diff checks pass. The build
uses an owned copy of installed dependencies with only its inherited cyclic nested
link removed; the original installation and unrelated checkouts are preserved.
Runtime checks use isolated data directories. Live-provider checks are not claimed.

Publication follows the existing `[skip ci]` policy without workflow changes,
image publication, release, workflow dispatch or deployment. The gate repair and
sanitizer backport are separate atomic commits. Exact validation and publication
results, review disposition and preserved source candidates are recorded in the
existing local maintenance ledger.

## Production maintenance — 2026-10-14 (cancelled queue work and Chat tool IDs)

Based on `origin/stable` `64972cb3075637c90a7061bd2aea873dab80d6a5`.
This targeted follow-up does not advance the partial upstream-review boundaries.

- **Adapt:** [diegosouzapw/OmniRoute #16566](https://github.com/diegosouzapw/OmniRoute/pull/16566),
  head `e6198bb483dc1d8218caa8aae98b04b1c16e1dd6`, open and unmerged on October 14,
  thanks @shipsfromrio. The frozen scheduler dispatches cancelled callbacks after
  its provider-default await or when an occupied slot becomes free. Its abort
  listener also mutates caller-owned errors: default DOMException throws an
  uncaught TypeError and can leave the caller waiting until callback success.
  Preserve Error/DOMException identity, create AbortError with cause for primitive
  reasons, recheck after the provider-slot await and guard the callback inside
  its existing AsyncResource binding. The provider-default sleep uses the same
  immutable error helper. No modern scheduler, queue-removal or budget migration
  is copied. Disabled connections retain direct-call behavior. Running callbacks
  still cancel cooperatively; cancelled jobs already queued are retained until
  dispatch and can consume admission capacity. Update the old queued-abort
  characterization to assert no callback start while retaining ALS checks for
  subsequent callers. The pinned upstream CI has failures; independent tests
  establish the adapted behavior instead of relying on PR status.
- **Adapt behavior:** [router-for-me/CLIProxyAPI #4953](https://github.com/router-for-me/CLIProxyAPI/pull/4953),
  head `cceb5bd873e1dd3135c55529ad69de0544677948`, closed without merge on October 14,
  and [Chat-only replacement commit](https://github.com/router-for-me/CLIProxyAPI/commit/b0debb353796015982f4f84f790c13073bf4c958),
  thanks @michaelort33. The replacement closes issue #6501; the PR closure itself
  supplies no rationale. In this fork Chat already truncates long IDs, but two
  original IDs sharing the first 64 UTF-16 units collapse and lose result
  correlation. Map the complete generated Chat input before truncation can lose
  originals: reserve all existing valid IDs, assign one deterministic value per
  original string, and reuse it for outputs in full-history Chat requests. Hash UTF-16LE to distinguish lone
  surrogates, append a SHA-256 suffix and retry occupied candidates. Shortened
  prefixes follow code-point boundaries within a UTF-8 byte budget; generated
  values fit 64 bytes, UTF-16 units and code points. Existing IDs with UTF-16
  length at most 64 remain unchanged, including existing Unicode IDs. Preserve
  trim asymmetry, legacy function naming and input immutability. This uses Node's
  existing crypto and copies no Go code. Native Responses/WS and Claude replay
  inference remain deferred pending their separate stateful correlation contract.

Regression evidence includes three failing immediate-abort cases and four failing
Chat-ID cases on unchanged stable. Tests cover queued frozen errors/primitives,
default and timeout DOMExceptions, cooperative running abort, provider-window
cancellation, slot/listener cleanup, subsequent caller context, both output orders,
valid-ID reservation, deterministic mapping, shared prefixes, Unicode/lone
surrogates, immutable Chat input and actual mocked Codex HTTP serialization.
No live provider credentials or network calls are used by these scenarios.
Native Responses unchanged behavior is explicitly checked.

Independent implementation review used the advisor skill with exact model
`claude-opus-5-5`, tools and persistence disabled. No direct blocker was found.
Its conditional abort-classification finding was confirmed: recognize the exact
aborted signal reason as local cancellation in chatCore's shared predicate and
check the model-test controller state, without renaming caller errors. Tests cover
Error and DOMException reasons. The translator audit confirms clampCallId only
sliced strings; all call-bearing items are newly built and filtered by reference.
Original IDs now also prevent false orphan matches caused by prefix collisions.
The executing hook updates only the queue-watchdog dispatch timestamp.

Shortening is deterministic for a complete Chat history. An artificial collision
with a valid ID can change the selected hash attempt as history changes; this is
not a persistent mapping for incremental server-side histories. Both Codex and other Responses providers can retain previous_response_id.
Chat requests carrying that field retain the legacy clamp, so this bounded repair
only changes full-history Chat requests. Stateful Chat, native Responses and WS
adaptation remain deferred until a persistent correlation contract is verified.

Validation: full unit run passes 23,840 tests with 14 skips; coverage passes the
unchanged 60% gates at 81.24% statements/lines, 78.61% branches and 86.80%
functions. All 69 final affected tests pass; the cancellation regression file also
passes three sequential runs without force-exit. Full lint, core typecheck,
production build, frozen file-size, discovery, changelog, docs-sync, any-budget,
tracked-artifact, format and diff gates pass. The build retains dynamic tracing
warnings in unchanged modules. Full unit preceded the final stateful-Chat guard;
coverage and the final affected suites exercise that guard. The production build
was rerun after the final runtime changes. Runtime data is isolated.

A first unit attempt overlapped dependency-directory materialization and failed
module resolution; it is not a source failure. The subsequent full run uses a
complete owned dependency copy and passes. No original installation is modified.
Publication uses the existing `[skip ci]` policy in separate cancellation and
Chat-ID commits, without workflow changes, image publication, release or deployment.

## fix(openai): send max_completion_tokens for gpt-5.6 and gpt-6 models

OpenAI answers HTTP 400 `Unsupported parameter: 'max_tokens'` for gpt-5.6 and
the gpt-6 family, so every `openai/gpt-6-*` request failed and combos fell
through to the next target after a retry delay. `MAX_TOKENS_UNSUPPORTED_PATTERNS`
now includes `gpt-5.6` and `gpt-6`, and the default executor maps defaults for
`gpt-6` too. Regression guard: `tests/unit/openai-gpt6-max-completion-tokens.test.ts`.

## Event-loop stalls and retention backports — 2026-10-19

Production CPU profiles showed 0.6-3.9s event-loop stalls: a per-request
`COUNT(*)` over `xp_audit_log` (517k rows) for badge checks, and call-log
rotation stat-ing every artifact twice a minute (`6e98108`).

Backports on top of that fix:

| Upstream PR                | What                                                           | Adaptation                                                                                          |
| -------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| #7260                      | `cleanupXpAuditLog`, `retention.xpAuditLog` (30 days)          | compares with `datetime(?)` because rows store SQLite datetime text; no settings UI field           |
| #6988                      | `cleanupDomainCostHistory` (30 days)                           | millisecond cutoff from current upstream; compression tables skipped (absent or empty in the fork)  |
| #12651                     | durable `xp_action_counts` counters for action-count badges    | migration 136; events.ts still skips badges already earned                                          |
| (upstream instrumentation) | start `startCleanupScheduler()` from `instrumentation-node.ts` | it was only called from the unused `server-init.ts`, so no retention cleanup ever ran in production |

The scheduler no longer runs a full `VACUUM` after each cleanup (upstream
#12821 removed it too): it blocks the event loop for the whole file rewrite.
The configured vacuum scheduler (#4437) still compacts. First production run
deletes ~197k `xp_audit_log` and ~170k `domain_cost_history` rows; other
tables follow the operator retention already stored in `databaseSettings`.

## Production maintenance — 2026-11-05 (Responses developer instructions)

Base: `origin/stable` `8e971d24f212a4b95f73e27536f6c23a726ac2e6`.
Source: [diegosouzapw/OmniRoute #18704](https://github.com/diegosouzapw/OmniRoute/pull/18704),
reviewed head `69de44be99635144086c07e5b68964ad313bd059`, merged as
`0dae5bd4cf1d20506b29d3ee505e5b850966bd1e`; merged status and unchanged head
rechecked November 5 before publication. GitHub redirects the upstream name to
`cheaper-inference/OmniRoute` with the same repository ID `1157102282`.
Remote URLs are unchanged. Thanks @AiCaptain357.

Decision: **adapt**. The Responses-to-OpenAI pivot creates messages after the first
role-normalization pass. Gemini consumes that pivot before the final pass, silently
dropping developer instructions. Normalize roles at the existing pivot only for
Gemini and Antigravity targets, reusing the frozen normalizer. No newer translator
architecture or dependency is imported. Source CI includes cancelled/skipped jobs;
merged status is not used as evidence of local correctness.

The independently authored regression suite follows this base's instruction
carrier: Gemini systemInstruction and Antigravity's existing systemInstruction
with its default prefix. It does not import upstream's newer instruction relocation
or database-backed thought-signature fixtures. Eighteen tests cover instruction
order and single occurrence, string input, interleaved history, tools and tool
results, immutable input, both stream intents, Chat controls, native Responses and
the frozen OpenAI role cleanup. Four regression cases fail on unchanged production
code; all eighteen pass after adaptation, with 120/120 adjacent tests passing.

### Inherited gate repairs

The user authorized resolving the publication blockers separately. Move the
usage-history metadata/detail type aliases to `usageHistory/types.ts` and the two
pure Codex endpoint helpers to `codex/endpoints.ts`, preserving the existing public
exports. Remove a redundant chat-handler section comment and restore the opening
bullet in the existing overload-recovery changelog fragment. TypeScript AST
comparison, normalized for checkout line endings, confirms all 38 usage-history,
52 Codex and nine chat-handler declarations are preserved across the split.
Frozen file-size caps, gate scripts and dependency files are unchanged.

Full lint identified five obsolete explicit-any suppressions for the already typed
`auth-clear-account-error.test.ts`; remove only those, without adding exceptions.
The first full native test run exposed four stale GPT-5.5 routing assertions.
The test and its model-resolution implementations match the original base: the
owned successor rewrite already maps bare GPT-5.5 to Codex GPT-6.1 Sol before
account selection. Update those expectations and retain explicit OpenAI controls
through both Chat and Responses endpoints. Production routing is unchanged.

Final validation: all three full coverage collectors pass — 23,856 native tests
with 14 skips, 102 dashboard tests and 20 serial tests. Coverage passes all unchanged
60% gates: 81.32% statements/lines, 78.70% branches and 86.89% functions. All 78
focused gate-repair/translator tests pass. Full lint, core typecheck, size,
discovery, changelog, docs-sync, any-budget, tracked-artifact and build-scope checks
pass. Production build exits zero with 165 Turbopack warnings at unchanged source
locations; it skips full type validation, so core typecheck was run separately.
The build uses an owned copy of dependencies with its inherited nested self-link
removed. Tests and build use isolated data directories; the original dependency
installation and default database are preserved. No live-provider check is claimed.

Publication follows the existing `[skip ci]` policy without workflow edits, release,
image publication, workflow dispatch or deployment. Evidence and push confirmation
are retained in the existing repository-local maintenance ledger. The two-source
September 11–November 5 technical review remains partial; this continuation does not
repeat discovery or advance either completed-review boundary.

## Production maintenance — 2026-11-16 (buffered IDs and EOF usage)

Base: `origin/stable` `89888b824cffd74ec9fce97d14950820f1dfa4c9`.
This continuation fits the previously deferred candidates against the frozen fork;
it does not advance the incomplete two-source historical-review boundaries.

- **Adapt behavior:** [CLIProxyAPI #4623](https://github.com/router-for-me/CLIProxyAPI/pull/4623),
  exact head `84f1193d12218c532ddb8daf3a9e47ca8535efd8`, closed without merge
  on November 14 (status checked November 16), thanks @cls3389. When a final
  Responses snapshot contains a function call with a missing ID, recover that ID
  from its authoritative indexed `response.output_item.done` item in the existing
  buffered SSE-to-JSON parser. Keep populated final IDs, arguments, ordering,
  usage and status. Require matching type, call ID and name; do not infer IDs from
  synthetic deltas or unindexed fallback items. The source review identified
  duplicate-ID reuse in its unindexed fallback; that algorithm is not imported.
  No Go code, second runtime, dependency or live-provider call is introduced.
- **Adapt bounded subset:** [OmniRoute #20279](https://github.com/diegosouzapw/OmniRoute/pull/20279),
  reviewed patch-series head `d3132e501a1ed3e240cd5450fbf7240d1689a587`, open on
  November 16, thanks @KiaroSama. A final complete Chat usage receipt without
  the blank-line separator was forwarded but ignored by accounting, which used
  estimates instead. Read its usage in both existing EOF paths, preserving the
  normal complete-frame behavior. The broader receipt-provenance, migrations,
  partial-counter merging and terminal-timing changes remain deferred. The live discussion describes newer follow-up work; the downloaded five-commit
  patch series remained byte-identical at recheck. Only this independently
  reproduced contract is adapted. Full upstream CI is not claimed.
- **Already equivalent:** [OmniRoute #20230](https://github.com/diegosouzapw/OmniRoute/pull/20230),
  head `6b57a6930759c0858eae08b7d98ce5024f0874cc`, functional commit
  `698c42ceb0c392a17672e2744f3b9d4983850f25`, open on November 16. Our existing
  `stripStoredItemReferences` drops reasoning items on every Codex dispatch,
  including native passthrough, before either account receives the wire payload.
  Tests verify both account identities, preserved tools and immutable caller input.
- **Defer:** [OmniRoute #20331](https://github.com/diegosouzapw/OmniRoute/pull/20331),
  head `56892c1d6da09c04de7d164c866d2aecfaa923c3`, open. This fork does not have
  the explicit native-level forwarding helper changed by that patch; importing
  native-level policy is a separate feature, not a validation-only backport.
- **Defer:** [OmniRoute tool-name commit](https://github.com/diegosouzapw/OmniRoute/commit/9e66706dd3fba756d755708c86867a4ddd145741).
  The shared alias/restoration infrastructure is absent, and its source patch
  explicitly excludes Responses bodies used by our OpenCode Go GPT/Grok routes.
  A correct round-trip naming adaptation needs separate request/history/response tests.
- **Defer:** [CLIProxyAPI Gemini cooldown commit](https://github.com/router-for-me/CLIProxyAPI/commit/7e82d0d1ca75f0f9954366bff16b0c4928828b8b)
  and [xAI terminal-error commit](https://github.com/router-for-me/CLIProxyAPI/commit/949b43b330f919fddeeb45e27b90cc9413736ef7).
  The former changes Go Conductor request-scoped cooldown policy; the latter
  includes a distinct non-stream executor and apply-patch repair layer. Their
  failure scenarios remain useful, but account cooldown/rotation and status mapping
  need independent old-pipeline tests before a behavioral change here.

### Inherited gate repairs

Unchanged stable reproduces five full-suite failures. Add the existing Grok CLI
version variable to its environment reference; seed a persisted Cursor connection
in the quota-refresh control and assert HTTP 401; point two Kiro source assertions
at the extracted internal implementation containing both AWS error branches.
Read policy-table names with a Bash 3-compatible array loop so the existing
SQLite snapshot/restore contract passes on macOS. No live database is touched.

The unchanged size gate also rejects providerLimits.ts, tokenRefresh.ts and the
provider-model route suite. Extract the pure quota recovery policy/types and
refresh-lead policy, preserving public re-exports. Move the complete xAI catalog
case to a separate collected suite. TypeScript AST comparison confirms all 51
quota and 69 refresh declarations and all 60 route tests are preserved. No size
ceiling, suppression budget, workflow or dependency manifest is relaxed. Register
18 previously missing covering suites in the existing mutation collector; no
mutation target or threshold changes.

Regression checks cover missing/null/blank/populated IDs, numeric IDs, mismatched
calls/types/names/indexes, multiple calls, unindexed duplicate-ID negative control,
terminal failure/incomplete status, immutable input and actual Codex HTTP-to-JSON
serialization. EOF receipts cover no newline, one/two newlines, CRLF and one-byte
fragmentation. Runtime data is isolated; local validation and publication results
are recorded in the repository-local maintenance ledger.

Validation: the final full unit run passes all three collectors (23,908 native
passes with 14 skips, 102 dashboard and 20 serial passes). Full coverage reruns
all three with no failures (23,924 native passes with 14 skips, 102 dashboard
and 20 serial); unchanged 60% gates pass at 81.26% lines/statements, 78.75%
branches and 86.74% functions. Native counts vary with existing generated tests.
The final production build succeeds with inherited tracing warnings. Its first
attempt compiled but failed while copying an actively regenerated coverage temp
file; the successful sequential build runs after the completed coverage directory
is moved outside the worktree. No source/build configuration is changed for this.
Full lint, core typecheck, frozen size, discovery, mutation registration,
any-budget, docs/env sync, fabricated-docs, tracked-artifact, changelog, build-scope,
error-helper and public-credential checks pass.

### Complexity gate continuation

The inherited blocker was repaired without changing gate scripts, thresholds,
suppressions, dependencies or workflows. Split the existing buffered SSE event
handlers, Codex tool/reasoning normalization, Codex image parsing, Responses
translation and provider-limit refresh/recovery into smaller functions. Public
exports, event order, terminal snapshot selection, tool correlation, refresh
serialization and proxy fail-closed behavior are preserved. Chat buffering and
Codex image helpers move into separate internal modules within the frozen size caps.

The complete complexity scan now passes: 2,060 cyclomatic/size violations against
2,060 and 892 cognitive violations against 895. Independent read-only review found
no actionable issue in the buffered parser/tail extraction or indexed-ID repair.
Deterministic comparisons cover 16,000 buffered SSE cases, 9,052 Codex normalization
cases, 602 translator chunk/state comparisons and 5,000 image event sequences.
Focused tests cover the original adaptations and proxy retry/error identity.
Initial extraction errors were caught by tests and corrected before final checks.
The extracted Codex image fetch-error branch now uses the existing sanitizer;
a regression checks that source paths and stack lines do not reach its returned error.

Final validation and exact publication status are recorded in the existing local
maintenance ledger. Publication uses the existing `[skip ci]` policy after checking
all workflow triggers. No image publication, release, workflow dispatch or
deployment is authorized by this maintenance. The historical source review remains
partial, and the unauthenticated GitHub API still returns rate-limit errors.

Final continuation validation: coverage passes 23,923 native tests (14 skips),
102 dashboard tests and 20 serial tests, with 81.25% lines/statements, 78.79%
branches and 86.71% functions. This full run preceded the final Codex image
fetch-error sanitizer and its regression; the final 116-test affected run passes
with that change. Core typecheck, lint and all previously listed local gates pass;
complexity is 2,060/892 with unchanged limits. Both source patch downloads remain
byte-identical to their reviewed copies at the final pre-publication check.

On November 17 the user requested tightening the cognitive ratchet to the measured 892. The combined scan confirms 2,060 cyclomatic/size and 892 cognitive violations;
only the cognitive baseline decreases from 895 to 892. The preceding validation
remains applicable because this follow-up changes only the baseline and this note.

### GPT-6.2 Sol on Codex OAuth

The Codex catalog includes `gpt-6.2-sol` and its Low, Medium, High, xHigh, Max,
and Ultra aliases. They use the existing 872K Codex context budget and default
to Low, matching the current official Codex model catalog. The aliases resolve
to the base wire model for account eligibility and routing hints. Max survives
Chat Completions translation; Ultra retains parallel tool delegation. VS Code
discovery exposes the same efforts without generating nested aliases.

Sources: `open-sse/config/providers/registry/codex/index.ts`,
`open-sse/config/codexModels.ts`, `open-sse/executors/codex.ts`, and
`src/lib/vscode/reasoningMetadata.ts`. Regression coverage:
`tests/unit/codex-gpt62-sol.test.ts`. Public API limits are not inferred from
the OAuth catalog. Codex pricing follows the official
[ChatGPT pricing table](https://learn.chatgpt.com/docs/pricing): 50 / 2.5 / 250
credits per million input / cached input / output tokens, matching GPT-6.1 Sol.
Fast is eligible by default and uses the documented 2x multiplier; output
pricing counts reasoning-inclusive output once.

Codex upstream identity, discovery requests, the compatible-provider CLI preset,
and the optional Docker CLI are pinned to the official `0.169.0` release.
Existing identity regression tests check the updated Version and User-Agent
headers, including WebSocket and compact requests.

## Codex HTTP SSE overload fallback — 2026-11-19

**Adapt** [OmniRoute #19487](https://github.com/cheaper-inference/OmniRoute/pull/19487)
by @rafacpti23, reviewed head `ae47a8978f28527dc6b22a36bd61b09aaa2e323a`,
merged as `c77f9061c61f22278756acf9f19e753a70a15002` on November 12.
On frozen stable, an HTTP 200 carrying a Codex `response.failed` frame with
“currently overloaded” did not reach account fallback as a 503.

Inspect complete SSE frames within the existing peek budget and classify only
structured failures before output. The parser accepts fragmented and headerless
SSE, preserves non-SSE JSON and passthrough bytes, and keeps the existing
timeout, observability callback and account policy. Do not import upstream's
optional headerless event filtering or change WebSocket handling.

Regression coverage in `tests/unit/codex-sse-capacity-fallback.test.ts` and
`tests/integration/combo-codex-account-timeout.test.ts` covers fragmented
overload, upstream cancellation, quoted error text, the byte budget, preserved
JSON, and retry on a second mock Codex account before provider fallback.

## Claude SSE tool arguments — 2026-11-23

**Adapt** [OmniRoute #20167](https://github.com/cheaper-inference/OmniRoute/pull/20167)
from diegosouzapw/OmniRoute (now cheaper-inference/OmniRoute), thanks @costajohnt.
Reviewed head `34f90c8a62b805c383bc7edc49911dfde14a4805`, merged November 21
as `2e48cdb256a415afc6e607e94450aef459f018bf` (confirmed November 23).
The Claude-to-Chat translator emits `{}` at tool block completion when no
arguments arrived. The frozen-base adaptation checks the empty buffer explicitly
and uses the existing Chat chunk builder. The regression drives the SSE transform
through mixed tools, split arguments, an empty delta and a duplicate block stop,
and verifies argument bytes, call IDs and the terminal Chat frame.

The translator's event handlers and usage normalization are split into private
helpers to remove its existing function-size and cyclomatic-complexity violations
without raising the quality baseline. Regression coverage also preserves previous
input/cache counters across output-only usage updates and prevents duplicate
terminal frames.

## Vertex Gemini mixed tool results — 2026-11-26

**Adapt** [OmniRoute #21246](https://github.com/cheaper-inference/OmniRoute/pull/21246)
by @wjuniorw, open on November 26 (reconfirmed November 27) at head
`2b20b3a8dc0b17753439d7934c98cace11ed3a8b`.

With only some thought signatures in cache, the frozen translator appends
historical tool-result text after native function responses. Vertex Gemini can
reject a result turn in that order with HTTP 400. Put the text first and keep
native function responses in their original relative order. Apply the change
only to generated tool-result batches for Vertex Gemini, before same-role
merging. The upstream patch also reorders other user turns and Gemini-compatible
routes. The frozen adaptation preserves those paths, including direct Gemini
and Claude routes.

An offline regression reproduces the part order on stable and checks mixed,
all-signed and all-unsigned batches, tool-result payloads and input immutability.
The direct Gemini and Claude control cases keep their existing part order.
Also registered the existing `tests/unit/codex-model-unsupported-not-429.test.ts`
(covering `src/sse/services/auth.ts`) in `stryker.conf.json` so
`check:mutation-test-coverage` passes without altering mutation targets or thresholds.

## OpenCode Go GPT sampling parameters — 2026-11-30

**Adapt** [OmniRoute #21589](https://github.com/cheaper-inference/OmniRoute/pull/21589),
thanks @cristianob. Reviewed head `71315f74fd16b3994f0ca2277808ab8603410982`,
merged as `e4621c5327dc52acb28de47438f48245947f6319` on November 30.

OpenCode Go GPT models reject `temperature` on `/responses` and accept
`top_p`. On frozen stable, OpenCode's executor extends `BaseExecutor` and
never runs the shared parameter filter. Remove `temperature` from the cloned
outbound body at the existing executor boundary for OpenCode Go GPT Responses
requests. This keeps the existing format resolver and preserves `top_p`.

An offline HTTP mock reproduces the rejection for translated Chat Completions
and native Responses payloads. Controls cover Grok on Responses, DeepSeek on
Chat Completions, OpenCode Zen and caller input immutability.

### Dependency audit repair — 2026-11-30

Resolved the blocking `npm run audit:deps` critical advisories (present on
unchanged `07f5ef99d` and candidate) with minimal version bumps and no new
dependencies, allowlist changes, or audit threshold relaxations:

- `next`: `~16.3.4` → `~16.4.6` (`package.json`, `package-lock.json`) — resolves
  three critical Next.js RCE advisories (`next/og`, SVG Image Optimization,
  `use cache` typed arrays) plus remaining 16.3.x–16.4.4 advisories.
- `proxy-addr`: `2.0.7` → `2.0.8` (`package-lock.json`, within `express`'s
  `^2.0.7` range) — resolves critical IPv4-mapped IPv6 trust-subnet spoofing
  (GHSA-jqcg-44mw-7w3h).
- `concurrently`: `10.0.3` → `10.0.7` (`package-lock.json`, devDependency
  `^10.0.3`), updating `shell-quote` `1.8.4` → `1.12.0` — resolves critical
  `quote()` command injection (GHSA-pqg4-j6r4-53mv) and high `parse()` DoS
  (GHSA-395f-4hp3-45gv).
- `tar`: `7.5.16` → `7.5.24` (`electron/package-lock.json`, within
  `app-builder-lib`/`node-gyp` `^7.5.x` ranges) — resolves critical
  decompression/parse DoS (GHSA-23hp-3jrh-7fpw) for `audit:electron`.

## Codex `uniqueItems` and Chat-to-Responses `tool_choice` — 2026-12-03

- **Adapt** [OmniRoute #21597](https://github.com/cheaper-inference/OmniRoute/pull/21597),
  thanks @mrnim94. Reviewed head `673ad4500a02aa3998f6da7bd36e121e81a34788`,
  merged as `2ee452357859a0323a9d3139083ce88a801a99e1` on December 3.
  OpenAI Codex Responses rejects tool parameter schemas containing `uniqueItems`.
  Frozen `v3.8.48` lacks upstream's newer `schemaValueShapes.ts` helper, so
  `open-sse/executors/codex/schemaSanitizer.ts` implements a copy-on-write
  `stripUniqueItemsFromSchema` wired into `normalizeCodexTools` for top-level
  `tools` (flat, nested Chat-wrapped, and `namespace` groups) and
  `input[].additional_tools`. User property names (`properties.uniqueItems`,
  `$defs.uniqueItems`, `definitions.uniqueItems`, `required`) and literal values
  (`const`, `default`, `enum`, `examples`) are preserved without mutating caller
  inputs. Regression coverage: `tests/unit/codex-tools-unique-items.test.ts`
  (reproduced red on `ae37b4622`, green after adaptation).
- **Adapt** [OmniRoute #21591](https://github.com/cheaper-inference/OmniRoute/pull/21591),
  thanks @youssefvdel. Reviewed head `8e1e82d10a037d7637940c80fe4724bb32ac0d22`,
  merged as `3d4564a49322334132a435ee63479aab3ba00ec1` on December 3.
  In `open-sse/translator/request/openai-responses/helpers.ts` and
  `toResponses.ts`, `normalizeResponsesToolChoice` unwraps `{ type: "auto" | "required" | "none" }`
  to string modes, trims declared function names and flattened `tool_choice.function.name`,
  and preserves extra fields such as `namespace`, `allowed_tools`, and already-flat
  or unknown choice shapes. Upstream's newer `opencodeResponsesFields.ts` tool-rewriting
  layer is absent on `v3.8.48` and was not imported. Regression coverage:
  `tests/unit/responses-tool-choice.test.ts` (reproduced red on `ae37b4622`, green
  after adaptation).

### Dependency audit repair — 2026-12-03

Resolved the blocking `npm run audit:deps` critical advisory (reproduced on
unchanged `ae37b4622` and candidate) with a minimal transitive lockfile bump
and no new dependencies, allowlist edits, or threshold relaxations:

- `cross-spawn`: `7.0.6` → `7.1.2` (`package-lock.json` and
  `electron/package-lock.json`, within all existing `^7.0.x` ranges) — resolves
  critical Windows batch command injection (GHSA-ghv9-86vm-4v8m) for both root
  and `audit:electron`.

## Claude Code CLI version alignment — 2026-12-03

- **Adapt** [OmniRoute #22001](https://github.com/cheaper-inference/OmniRoute/pull/22001)
  (OPEN on December 3 at head `6881107c52e14898d08136c1b1f1bac1bd042496`),
  thanks @adevwithpurpose. Anthropic rejects older `claude-cli` versions on newer
  Claude models with HTTP 400 (`version 2.1.290 or newer is required`). Frozen
  `v3.8.48` uses static lockstep constants rather than upstream's newer
  `claudeCodeClient.ts` npm-registry cache; bump the pinned Claude Code CLI
  version (`2.1.207` → `2.1.335`, verified live against `@anthropic-ai/claude-code`
  on npm) and bundled `@anthropic-ai/sdk` stainless package header (`0.94.0` →
  `0.112.1`) in lockstep across `open-sse/executors/claudeIdentity.ts`,
  `open-sse/config/anthropicHeaders.ts`, `open-sse/services/claudeCodeCompatible.ts`,
  `open-sse/services/ccBridgeTransforms.ts`, `open-sse/config/glmProvider.ts`,
  and `src/shared/constants/clientIdentityProfiles.ts`, plus the lockstep tests
  and `tests/snapshots/provider/translate-path.json`.

## Antigravity hardening — 2026-12-03

- **Adapt** [OmniRoute #19877](https://github.com/cheaper-inference/OmniRoute/pull/19877)
  (MERGED December 3 as `f3f1d667a3322d90c24b3478eb4d1da12a469189`, head
  `46614c11b2a9dbc81f38e3fff614ed87d88a1e16`), thanks @adevwithpurpose.
  `open-sse/services/antigravityVersion.ts` previously cached only successful
  lookups, so a refused release-feed / GitHub anonymous rate-limit response
  re-triggered both network probes on every Antigravity request. Added a
  15-minute failure backoff (`ANTIGRAVITY_VERSION_FAILURE_BACKOFF_MS`) cleared on
  recovery, seed, or cache reset. Regression coverage:
  `tests/unit/antigravity-version.test.ts`.
- **Adapt behavior** from [CLIProxyAPI `5cbb1255c5`](https://github.com/router-for-me/CLIProxyAPI/commit/5cbb1255c50c4cca61ecc0d37bc9a2f41585451e)
  and [CLIProxyAPI `251c401d95`](https://github.com/router-for-me/CLIProxyAPI/commit/251c401d951a18cd7d91f216ca08301cacb63126)
  into a pure TypeScript module `open-sse/services/antigravityRpcErrors.ts`
  wired into `open-sse/services/errorClassifier.ts` and
  `open-sse/executors/antigravity.ts`:
  - Typed HTTP 403 `google.rpc.ErrorInfo` `TOS_VIOLATION` envelopes (in
    `error.details`, `response.error.details`, or top-level `details`) now
    classify as `ACCOUNT_DEACTIVATED` for both `antigravity` and `agy` and skip
    the `x-goog-user-project` retry; untyped legacy details and non-403
    responses preserve recoverable behavior.
  - Structured 429/503 retry delays (`RetryInfo.retryDelay`/`retry_delay` and
    `ErrorInfo.metadata.quotaResetDelay`/`quota_reset_delay`, with camelCase
    precedence and multi-entry max selection) are now honored before falling
    back to English prose parsing.
  - Regression coverage: `tests/unit/antigravity-rpc-errors.test.ts`.

## Codex CLI client version alignment — 2026-12-03

- **Fork alignment:** bumped pinned Codex CLI identity version (`0.169.0` →
  `0.173.0`, verified live against `@openai/codex` `latest` on npm) in lockstep
  across `open-sse/config/codexClient.ts`,
  `src/shared/constants/clientIdentityProfiles.ts`, and `Dockerfile`
  (`runner-cli` stage), plus all Codex identity, discovery, WebSocket, and
  `tests/snapshots/provider/translate-path.json` snapshot tests.

## Kiro IDE client identity alignment — 2026-12-03

- **Adapt** [OmniRoute #19626](https://github.com/cheaper-inference/OmniRoute/pull/19626)
  (reviewed head `b010ff8099dc7e111c6b54f963a62a02aea4a332`) with live Kiro IDE
  version `1.6.32` (verified against `https://kiro.dev/changelog/ide/`).
  AWS CodeWhisperer began rejecting Kiro requests carrying legacy `kiro-ide/1.0.0`,
  `KiroIDE-0.10.32`, or unversioned `KiroIDE` headers with HTTP 400
  (`This version of Kiro is no longer supported. Please update to the latest version of Kiro to continue.`).
  Unified Kiro IDE identity in pure module `open-sse/config/kiroClientIdentity.ts`
  (`KIRO_IDE_VERSION_PIN = "1.6.32"`, newer-only `KIRO_IDE_VERSION` and
  `KIRO_USER_AGENT` override guards) and wired it into
  `open-sse/config/providerHeaderProfiles.ts`, `open-sse/executors/kiro.ts`
  (with deterministic per-connection SHA-256 `machineId`),
  `open-sse/services/kiroModels.ts`, and `open-sse/services/usage/kiro.ts`,
  plus `.env.example`, `docs/reference/ENVIRONMENT.md`,
  `tests/snapshots/provider/translate-path.json`, and
  `tests/unit/kiro-client-identity.test.ts`.

## CLI and IDE identity alignment — 2026-12-07

- **Codex CLI** `0.173.0` → `0.174.0`, verified against npm `latest` and the
  [official release](https://github.com/openai/codex/releases/tag/rust-v0.174.0).
  Align the HTTP and WebSocket identity, model discovery, the compatible-provider
  preset, and the optional Docker CLI stage.
- **Claude Code** `2.1.335` → `2.1.337`, verified against
  [npm](https://www.npmjs.com/package/@anthropic-ai/claude-code/v/2.1.337),
  with bundled Stainless SDK `0.112.1` → `0.128.0` (verified in
  [OmniRoute #22256](https://github.com/cheaper-inference/OmniRoute/pull/22256)
  at head `9ace62539e5a2fbd86f57c2ab0c90682208c195e` and CLIProxyAPI
  `internal/runtime/executor/helps/claude_device_profile.go` at `b2e9927fc1`).
  Keep the frozen static identity for Claude CLI and compatible routes in sync.
  The version-cache change in
  [OmniRoute #22001](https://github.com/cheaper-inference/OmniRoute/pull/22001)
  (open at `6881107c52e14898d08136c1b1f1bac1bd042496` on December 7) targets
  a newer upstream module.
- **Kiro IDE** `1.6.32` → `1.6.42` from the
  [official IDE changelog](https://kiro.dev/changelog/ide/). Keep the shared
  CodeWhisperer stream, model discovery, and usage headers current for the
  AWS version gate. [OmniRoute #19626](https://github.com/cheaper-inference/OmniRoute/pull/19626)
  (open at `716472d57f0af8891bb3113688e8f87eb591c2cf` on December 7) also changes
  account profile handling and model discovery. This update uses the fork's
  existing identity helper and requires no account-state changes.

Offline regression coverage checks the pinned values, Codex HTTP/WebSocket and
discovery headers, Claude lockstep and preset headers, Kiro streaming/model/usage
headers and overrides, and the provider translation snapshots.

## Executor 429 retry body cleanup — 2026-12-07

- **Adapt** [OmniRoute #22200](https://github.com/cheaper-inference/OmniRoute/pull/22200)
  (MERGED December 6 as `3e252de21a19dbcbee2eed4ea84a1d145a3857a9`, head
  `daeba012d5f1471ab4e908c6f54737bd0cb3bba0`).
  In `open-sse/executors/base.ts`, cancel the discarded HTTP 429 `response.body`
  (`void response.body?.cancel().catch(() => undefined)`) before sleeping for
  an intra-URL retry so unconsumed streams do not hold sockets open until GC.
  Adapted onto frozen `v3.8.48`'s fixed-delay retry loop without importing
  upstream's newer `waitForRetry` / `Retry-After` loop changes.
  Regression coverage: `tests/unit/base-executor-429-retry-releases-body.test.ts`
  (reproduced red before the fix, green after; also verifies `skipUpstreamRetry`
  preserves the returned 429 body and cancel rejections are swallowed cleanly).

## Antigravity contact-support TOS_VIOLATION detection — 2026-12-07

- **Adapt behavior** from [CLIProxyAPI `720de54a1f`](https://github.com/router-for-me/CLIProxyAPI/commit/720de54a1f26acd9dc50b08ae7132ba5ba2fbc80)
  (MERGED on `main` December 4): extend `hasTypedGoogleRpcTosViolation` in
  `open-sse/services/antigravityRpcErrors.ts` to recognize
  `TOS_VIOLATION_CONTACT_SUPPORT` and `WORKSPACE_TOS_VIOLATION_CONTACT_SUPPORT`
  (case-insensitive, trimmed) alongside `TOS_VIOLATION` on typed HTTP 403
  `google.rpc.ErrorInfo` envelopes. Both `antigravity` and `agy` now classify
  contact-support TOS bans as `ACCOUNT_DEACTIVATED` and skip `x-goog-user-project`
  retries while keeping untyped legacy details and non-403 statuses non-quarantining.
  Regression coverage: `tests/unit/antigravity-rpc-errors.test.ts` (reproduced
  red before the fix, green after).

## Codex OAuth refresh recovery and probe alignment — 2026-12-08

- Align `refreshCodexToken` (`open-sse/services/tokenRefresh.ts`) with the Codex AuthAPI / `bb-plugin-airouter-pool` contract: `application/json` body with `refresh_reason` (`proactive_expiry` | `unauthorized_recovery`), 45s timeout, JWT `exp` decoding for `expiresAt`, preservation of prior `refresh_token`, and a SHA-256 fingerprint cache for Auth0-rejected refresh tokens (`invalid_grant`, `refresh_token_invalidated`, `refresh_token_reused`, `refresh_token_expired`, `token_expired`, `invalid_token`, `revoked`, or HTTP 401) so dead tokens are never replayed.
- Make `serializeRefresh` (`open-sse/services/refreshSerializer.ts`) reentrant via `AsyncLocalStorage` so nested callers (`providerLimits.ts` → `executor.refreshCredentials` → `getAccessToken`) cannot deadlock the rotation-group lane.
- On Codex `401` invalidated-token responses (`open-sse/handlers/chatCore.ts`, `open-sse/handlers/chatCore/codexAuthFailure.ts`), fail over the live request immediately and run one deduplicated background `unauthorized_recovery` refresh, persisting the exact Auth0 `errorCode` (`refresh_token_invalidated`, `invalid_grant`, etc.) only on confirmed unrecoverable rejection.
- Allow reactive `unauthorized_recovery` refresh on Codex `/wham/usage` `401` during scheduled/bulk quota sync (`src/lib/usage/providerLimits.ts`, `src/lib/usage/providerLimits/refreshState.ts`, `src/lib/db/providers.ts`) while keeping proactive refresh disabled for rotating providers.
- Allow `tokenHealthCheck` (`src/lib/tokenHealthCheck.ts`, `src/lib/tokenHealthCheckExpired.ts`) to probe inactive system-expired connections that are not confirmed dead (`lastErrorType !== "unrecoverable_refresh_error"`) and restore `isActive: true` when the probe succeeds; align `oauthTestConfig.ts` Codex probe headers with `codex_cli_rs/0.174.0` and `chatgpt-account-id`.
- Regression coverage: `tests/unit/codex-oauth-refresh-recovery.test.ts` and updated `tests/unit/codex-oauth-refresh-persist-6352.test.ts`.

## `/v1/models` and `/api/provider-metrics` CPU stall fixes + catalog allowlist — 2026-12-09

- Eliminate N+1 SQLite `getModelIsHidden()` loops in `src/app/api/v1/models/catalog.ts` by loading hidden models once per build via `getHiddenModelsByProvider()` (preserving explicit `customModels.isHidden = false` precedence in `src/lib/db/models.ts`).
- Share the `/v1/models` response cache across all unrestricted API keys (`buildCatalogKeyScope` in `src/app/api/v1/models/catalogAllowlist.ts`) and skip the per-model `isModelAllowedForKey()` loop when a key has no model/quota ACL.
- Prevent transient runtime connection updates (cooldowns in `src/lib/db/providers/rateLimit.ts`, backoff/error/healthcheck/token-refresh fields in `src/lib/db/providers.ts` via `NON_CATALOG_CONNECTION_FIELDS` in `src/lib/db/readCache.ts`) from busting `modelCatalogCacheVersion`.
- Add `OMNIROUTE_MODELS_CATALOG_ALLOWLIST` and `OMNIROUTE_MODELS_CATALOG_DISABLE_AUTO` (`src/app/api/v1/models/catalogAllowlist.ts`) so deployments can restrict `/v1/models` discovery (e.g. `codex,combo,kiro` without the 36 built-in `auto/*` virtual combos) without affecting combo fallback routing or direct model calls.
- Add covering SQLite index `idx_cl_provider_metrics` on `call_logs(provider, timestamp DESC, id DESC, status, duration, error_summary)` (`src/lib/db/schemaColumns.ts`) plus a db-scoped short TTL cache (`OMNIROUTE_PROVIDER_METRICS_CACHE_TTL_MS`, default 3s in production) in `src/lib/db/callLogStats.ts` so frequent `/api/provider-metrics` monitoring polls use covering index seeks and avoid repeated full-table scans.
- Regression coverage: `tests/unit/perf-models-provider-metrics.test.ts`.

## Combo streaming upstream error attribution, breaker/cooldown & OpenAI Responses fallback sanitization — 2026-12-10

- Stop logging internal combo quality-validation cancellations (`open-sse/services/combo/validateQuality.ts`, `open-sse/utils/streamHandler.ts`) as false `499 Client disconnected: ,`: tag internal quality-rejection cancels with `createQualityRejectionCancelReason` (carrying the extracted upstream status 502/429/400 and error message) and route them through `streamController.handleError` + `abort` instead of `handleDisconnect`, so `call_logs` records the true upstream failure and `onStreamFailure` applies account cooldown (`markAccountUnavailable`). Also normalize `ReadableStream.tee()` array cancel reasons (`[undefined, undefined]`) in `formatStreamCancelReason` so genuine disconnects never log `Client disconnected: ,`.
- Record provider circuit-breaker failures (`recordProviderFailure` guarded by `shouldRecordProviderBreakerFailure`) in `open-sse/services/combo.ts` (both priority and round-robin loops) when a target fails quality validation with `streaming upstream error` and the next target is on a different provider, preventing repeated traffic from hammering an overloaded provider without breaker engagement.
- Sanitize stored item references (`sanitizeStatelessResponsesStoredItemRefs` in `open-sse/executors/codex/storedItemReferences.ts`, wired into `open-sse/executors/default.ts`) for OpenAI / OpenAI-compatible / Azure / OCI Responses API requests: strip `rs_*`/`fc_*`/`resp_*`/`msg_*` IDs and drop `reasoning`/`item_reference` items when `store === false`, and strip OmniRoute-synthesized cross-provider `^(rs|fc|msg)_resp_` IDs even when `store` is omitted/true so Codex → OpenAI Responses fallbacks no longer fail with HTTP 404 (`Items are not persisted when store is set to false`) and cool down the OpenAI connection.
- Regression coverage: `tests/unit/combo-streaming-error-fallback-resilience.test.ts`.

## Codex CLI and Kiro IDE identity alignment — 2026-12-10

- **Codex CLI** `0.174.0` → `0.175.0`, verified against npm `latest` and the
  [stable Codex release](https://github.com/openai/codex/releases/tag/rust-v0.175.0).
  Align HTTP, WebSocket, discovery and OAuth probe identity, the compatible-provider
  preset, and the optional Docker CLI stage.
- **Kiro IDE** `1.6.42` → `1.7.2`, verified against the
  [official IDE changelog](https://kiro.dev/changelog/ide/). The existing shared
  identity helper supplies the new headers for streaming, model discovery and
  usage queries. Keep the existing override and version-gate handling.
  [OmniRoute #19626](https://github.com/cheaper-inference/OmniRoute/pull/19626)
  was open at `716472d57f0af8891bb3113688e8f87eb591c2cf` on December 10.
  Its account-profile and discovery changes are outside this version update.

The identity tests and provider translation golden cover the wire headers and
newer-only Kiro overrides. Claude Code remains aligned with npm `latest` at
`2.1.337`.

### Local quality-gate repairs

The preceding stable head, `82ec552b6170f1a096ab7d6395355cc663d92a47`, exceeds
the frozen file-size and complexity limits. Extract existing helpers for Codex
refresh, compatible headers, catalog caching, token health, and stream cleanup.
Keep refresh outcomes, cooldowns, header validation, and stream termination
behavior. Split the two existing no-auth catalog cases into their own suite and
register the existing combo streaming suite in the mutation test collector.
Document the provider metrics cache TTL in the environment contract.

Update the Codex refresh and Kiro quota fixtures to exercise the existing JSON
refresh and proactive-versus-reactive paths. The MCP dry-run packaging test
inspects the file manifest without running the hook installation lifecycle.
Tighten the coverage floors in `config/quality/quality-baseline.json` via
`npm run quality:ratchet -- --update` (12 coverage metrics raised to measured
values; `--require-tighten` passes). The file-size and complexity thresholds
and license policy are unchanged.

## Codex pre-output streaming error affinity eviction and alternate-account retry — 2026-12-10

- Evict `session_account_affinity` on upstream streaming failures (`evictSessionAffinityOnStreamFailure` in `src/sse/services/sessionAffinityPin.ts`, invoked synchronously before `markAccountUnavailable` inside `handleBreakerStreamFailure` in `src/sse/handlers/chatStreamFailure.ts`, with `sessionAffinityKey` forwarded through `src/sse/handlers/chatDispatch.ts` and `src/sse/handlers/chatHelpers.ts`). Client disconnects (`499` / `client_disconnected`), caller-side `4xx` errors (other than `401`/`403`/`429`), and pins pointing at different healthy connections are preserved.
- Retry up to two alternate eligible Codex accounts before falling back to the next combo provider when a streaming Codex target fails pre-output quality validation with `streaming upstream error` (`dispatchTargetWithQuality` in `open-sse/services/combo/codexStreamErrorRetry.ts`, wired across `handleComboChat`, `pinnedModel`, and `handleRoundRobinCombo` in `open-sse/services/combo.ts`). Previously failed connection IDs are excluded via `excludeConnectionIds`, rejected streams are cancelled before retry so affinity eviction and cooldown run first, and pinned `connectionId` steps, client aborts, terminal `400` stream errors, and API-key allowlists are respected.
- Regression coverage: `tests/unit/codex-stream-error-account-retry.test.ts` and `tests/integration/combo-codex-stream-error-retry.test.ts`.

## Codex overload quarantine, longer health memory, and stream billing 429 classification — 2026-12-10

- Escalate Codex `502`/`503`/`529` overload cooldowns (`2m -> 10m -> 30m` within a 90-minute rolling window) via `recordCodexOverloadCooldownMs` in `open-sse/services/codexConnectionHealth.ts`, wired into `markAccountUnavailable` (`src/sse/services/auth.ts`) after the anti-thundering-herd guard so throttled accounts are quarantined instead of returning to `quota-deadline` every 3–4 minutes while concurrent bursts still count once.
- Extend `codexConnectionHealth.ts` overload memory (`90m` window, `15m` half-life, `MIN_FACTOR = 0.02`) and penalize repeated excess `slowStarts` (`>= 3` above peer baseline in a 15-minute latency window) without penalizing single slow starts or global backend slowdowns.
- Classify streaming billing/no-credits payloads (`no credits remaining`, `out of credits`, `insufficient credits`, `credit balance is too low`, `billing_hard_limit_reached`, `insufficient balance`) as HTTP `429` instead of `502` in `open-sse/utils/stream.ts` (`looksLikeStreamRateLimit`).
- Regression coverage: `tests/unit/codex-connection-health.test.ts` and `tests/unit/codex-overload-quarantine.test.ts`.

## GPT-6.3 Astra and Codex 0.177.1 client identity — 2026-12-11

- Added `gpt-6.3-astra` and its Codex OAuth effort aliases (`low`, `medium`, `high`, `xhigh`, `max`, `ultra`) to the Codex catalog (`872K` usable context window, default `low`, `max` preserved on Chat-to-Responses translation, `ultra` preserving parallel tool delegation on Responses Lite, and `persistent` passed through unchanged when supplied by Codex CLI) plus the OpenAI API catalog (`1.05M` window, reasoning-unsupported sampling params filtered), `modelSpecs`, Fast-tier eligibility (`2.5x` Astra Fast multiplier), and standard pricing (`$8 / $0.40 cached / $40` per MTok).
- Bumped pinned Codex CLI identity and optional Docker CLI installation from `0.175.0` to `0.177.1` across `open-sse/config/codexClient.ts`, `src/shared/constants/clientIdentityProfiles.ts`, `src/lib/providers/oauthTestConfig.ts`, and `Dockerfile` so live Codex model discovery and Responses requests accept `gpt-6.3-astra` (which requires `>= 0.177.0` in the official Codex catalog).
- Regression coverage: `tests/unit/codex-gpt63-astra.test.ts` and refreshed Codex identity tests/snapshots.

## Preserve active non-quota cooldowns on quota polls and widen Codex stream retries — 2026-12-15

- Keep active non-quota cooldowns (such as Codex `502`/`503`/`529` `server_error` overload quarantines) locked inside `quotaRecoveryStillBlocked` (`src/lib/usage/providerLimits/recoveryPolicy.ts`) until `rateLimitedUntil` elapses. Previously, periodic `/api/usage/{id}` polls saw 97–100% remaining quota and called `clearRecoveredProviderState`, erasing 2m/10m/30m overload quarantines within seconds while preserving `quota_exhausted` real-window recovery and 429 `rate_limited` clears.
- Raised `DEFAULT_CODEX_STREAM_ACCOUNT_RETRIES` in `open-sse/services/combo/codexStreamErrorRetry.ts` from `2` to `4` (up to 5 distinct Codex accounts per request before falling back to the next combo provider).
- Regression coverage: `tests/unit/provider-limits-recovery.test.ts` and `tests/unit/codex-stream-error-account-retry.test.ts`.

## Codex 0.177.4, Claude Code 2.1.347, and Kiro IDE 1.7.25 client identity alignment — 2026-12-15

- **Scope & upstream status (2026-12-14/15):** Planned client identity pin alignment against live upstream releases on frozen base `v3.8.48` (rebased onto `de55a10ff`). Verified upstream heads: `cheaper-inference/OmniRoute` `release/v3.8.56` (`e78369b51c62d2012dd5c6fdb946ad1da474b9c4`, repo ID `1157102282`) and `router-for-me/CLIProxyAPI` `main` (`466d4c96b57575601b078317a09e5ee12a142f54`).
- **Codex CLI (`0.177.1` -> `0.177.4`, adapt):** Aligned `open-sse/config/codexClient.ts`, `src/shared/constants/clientIdentityProfiles.ts`, `src/lib/providers/oauthTestConfig.ts`, and `Dockerfile` (`runner-cli`) with npm `@openai/codex` `latest` (`https://github.com/openai/codex/releases/tag/rust-v0.177.4`, published `2026-12-12T21:59:07Z`).
- **Claude Code (`2.1.337` -> `2.1.347`, adapt):** Aligned lockstep constants in `open-sse/executors/claudeIdentity.ts`, `open-sse/config/anthropicHeaders.ts`, `open-sse/services/claudeCodeCompatible.ts`, `open-sse/services/ccBridgeTransforms.ts`, `open-sse/config/glmProvider.ts`, and `src/shared/constants/clientIdentityProfiles.ts` with npm `@anthropic-ai/claude-code` `latest` (`https://www.npmjs.com/package/@anthropic-ai/claude-code/v/2.1.347`). Kept `X-Stainless-Package-Version` at wire-verified `0.128.0` (matches `CLIProxyAPI` `internal/runtime/executor/helps/claude_device_profile.go` at `466d4c96` and `OmniRoute` `#22256`; no live wire capture indicates a newer bundled SDK version in Claude Code).
- **Kiro IDE (`1.7.2` -> `1.7.25`, adapt):** Updated `KIRO_IDE_VERSION_PIN` in `open-sse/config/kiroClientIdentity.ts` along with `.env.example` and `docs/reference/ENVIRONMENT.md` from `https://kiro.dev/changelog/ide/` so AWS CodeWhisperer requests stay above the minimum Kiro IDE version gate (`HTTP 400 "This version of Kiro is no longer supported"`).
- **Quality gate repair (operator-authorized):** Registered `tests/unit/codex-stream-error-account-retry.test.ts` (added in `724f88d22` for `open-sse/services/combo/validateQuality.ts`) in `stryker.conf.json` `tap.testFiles` so `check:mutation-test-coverage --strict` passes without weakening any thresholds.
- **Verified scenarios:** Refreshed unit assertions and `tests/snapshots/provider/translate-path.json` via `UPDATE_GOLDEN=1`, verified targeted/broad identity, executor, and `provider-limits-recovery` suites, `check:mutation-test-coverage --strict`, `lint`, `typecheck:core`, `check:docs-all`, `quality:gate` + `--require-tighten`, `test:vitest`, and `npm run build`.

## Production log hardening: reset-credits backoff, Codex breaker decoupling, SSE context-overflow 400, and Kiro 429 RPM backoff — 2026-12-16

- **Codex reset-credits storm protection (`src/lib/usage/codexResetCredits.ts`, `src/lib/usage/codexResetCreditCache.ts`, `src/app/api/usage/[connectionId]/codex-reset-credits/route.ts`):**
  - Stopped forced rotating OAuth token refreshes on HTTP `403` in `fetchResetCreditsWithAuthRetry` and `consumeWithAuthRetry` (only `401` triggers one forced refresh + retry).
  - Added `throttleQuotaFetch()` pacing on real upstream GETs, normalized-ID in-flight deduplication registered before the first `await` with generation-based invalidation on successful `consumeCodexResetCredit` (so late in-flight lists cannot pollute fresh caches/backoff), and bounded negative backoff (default 5m, configurable via `OMNIROUTE_CODEX_RESET_CREDITS_FAILURE_BACKOFF_MS`, clamped `Retry-After` on `429` via `parseRetryAfterHeader`, keyed by rotated `accessToken` fingerprint, narrowed strictly to upstream fetch/body errors so local DB errors remain `500` without backoff).
  - Kept the `ai-router`-compatible `502 codex_reset_credit_upstream_error` `{ code, error }` response contract (including network failures), logged numeric `upstreamStatus` once via `console.warn` without leaking raw upstream payloads, and suppressed repeated log spam on backoff hits.
- **Codex circuit-breaker and local pool-exhaustion decoupling (`src/sse/handlers/chatPredicates.ts`, `src/sse/handlers/chatResponseHeaders.ts`, `src/sse/handlers/chatHelpers.ts`, `src/sse/handlers/chat.ts`, `open-sse/services/combo/comboPredicates.ts`, `open-sse/services/combo.ts`, `open-sse/services/codexConnectionHealth.ts`):**
  - Eliminated zero-attempt `allRateLimited` breaker trips, combo double-counting, and `CircuitBreakerOpenError`-during-dispatch misattribution in `chat.ts` / `chatHelpers.ts` via `shouldTripProviderBreakerOnAllRateLimited` and `isLocalPreUpstreamFailure` (sharing local capacity/token-limit constants with `comboPredicates.ts`, including `account_semaphore_capacity`).
  - Tagged zero-attempt pool-exhaustion responses with `X-OmniRoute-Pool-Exhausted: 1` (never attaching stale input `excludeConnectionIds` as `X-OmniRoute-Selected-Connection-Id`) and propagated per-account Codex overload via `X-OmniRoute-Account-Overload: 1` across `handleNoCredentials`.
  - Excluded local pool exhaustion, open-breaker responses (`isProviderCircuitOpenResult`), and explicit `codex`/`cx` per-account overload (`isCodexAccountOverloadFailure`, distinguishing explicit overload codes from generic synthesized HTTP-503 `service_unavailable`) from whole-provider circuit-breaker recording while preserving `2m -> 10m -> 30m` per-account quarantine for both `codex` and `cx` and keeping genuine non-overload 5xx breaker protection intact.
- **Context-window overflow `502` -> `400 context_length_exceeded` (`open-sse/utils/contextOverflowPatterns.ts`, `open-sse/translator/response/openai-responses/pureHelpers.ts`, `open-sse/translator/response/openai-responses/terminal.ts`, `open-sse/utils/streamErrorStatus.ts`, `open-sse/utils/streamHandler.ts`, `open-sse/utils/stream.ts`, `open-sse/utils/earlyStreamKeepalive.ts`, `open-sse/services/combo/validateQuality.ts`, `open-sse/services/combo/codexStreamErrorRetry.ts`, `src/sse/handlers/chatStreamFailure.ts`):**
  - Extracted `CONTEXT_OVERFLOW_PATTERNS`, `extractStructuredHttpStatus`, and unified stream rate-limit / context-overflow matchers into zero-dependency `open-sse/utils/contextOverflowPatterns.ts` (explicit `429`/rate-limit codes/types/text and explicit `401`/`403` always take precedence over overflow heuristics; `string_above_max_length` requires a context/input/token message marker).
  - Normalized message-only context-window overflow SSE/Responses errors to `400 invalid_request_error / context_length_exceeded` end-to-end across `pureHelpers.ts`, `terminal.ts`, `streamErrorStatus.ts`, `streamHandler.ts`, `stream.ts`, `earlyStreamKeepalive.ts`, and `validateQuality.ts`, propagated normalized `{ statusCode, code, type }` through both passthrough and translate error paths with a single normalized passthrough failure terminal and numeric `status_code` on emitted SSE error frames (preserving `429`/`401`/`403` and structured overload/rate-limit codes across downstream quality checks), excluded `400` from `isRetryableCodexStreamQuality`, and skipped `markAccountUnavailable()` in `handleBreakerStreamFailure()` for context-overflow `400`.
- **Kiro `429` RPM escalating backoff and local token-limit isolation (`open-sse/services/kiroRateLimitCooldown.ts`, `src/sse/services/auth.ts`, `src/sse/handlers/chat.ts`, `open-sse/services/combo/comboPredicates.ts`, `open-sse/services/combo/targetExhaustion.ts`, `src/lib/usage/providerLimits/recoveryPolicy.ts`):**
  - Short-circuited local per-API-key `TOKEN_LIMIT_EXCEEDED` in `chat.ts` (and `shouldSkipConnDisable`) before account cooldown/rotation so one rate-limited API key cannot cool down a shared Kiro account for other keys.
  - Added bounded 10-minute sliding-window escalation (`15s -> 30s -> 60s -> 120s`, 2s burst dedup, canonicalized for `kiro` and `kr`, excluding `quota_exhausted`), surviving intervening `clearAccountError()` calls, extending active cooldowns on post-burst repeat 429s, and honoring longer upstream `retryAfterMs`.
  - Persisted connection-wide `rateLimitedUntil` on Kiro 429 in combos, excluded `kiro`/`kr` from `transientRateLimitedProviders` (preventing `allowRateLimitedConnection` bypass in both priority and round-robin combos), and prevented positive monthly credit polls from clearing active Kiro 429 RPM cooldowns in `quotaRecoveryStillBlocked`.
- **Regression coverage:** `tests/unit/codex-reset-credits-hardening.test.ts`, `tests/unit/codex-breaker-pool-exhaustion.test.ts`, `tests/unit/context-overflow-stream-400.test.ts`, `tests/unit/sse-error-semantics-preservation.test.ts`, and `tests/unit/kiro-429-rpm-backoff.test.ts` (mutated-module suites registered in `stryker.conf.json`).

## V8 heap retention leak fixes, HTTP 400 context-overflow loop short-circuit, and `/v1/responses` + `/v1/messages` admission guard — 2026-12-17

- **Eliminate permanent V8 heap retention across failed combo retries (`src/sse/handlers/chat.ts`, `src/sse/handlers/chatHelpers.ts`, `open-sse/utils/streamHandler.ts`, `open-sse/handlers/chatCore.ts`, `open-sse/handlers/chatCore/upstreamTimeouts.ts`, `open-sse/executors/base/abortSignals.ts`, `open-sse/executors/base.ts`, `open-sse/utils/providerRequestLogging.ts`):**
  - Hoisted `isNonLocalStreamLifecycleError` and `logCircuitStateChange` to module scope in `src/sse/handlers/chat.ts` and `src/sse/handlers/chatHelpers.ts` so `getCircuitBreaker()` no longer overwrites global `CircuitBreaker` singleton callbacks with per-request closures that pinned `handleSingleModelChat` frames (including `clientRawRequest` / `request.signal` and `modelAbortSignal`) in V8 heap.
  - Exposed `cleanup()` on `createStreamController` (`open-sse/utils/streamHandler.ts`) and wrapped `handleChatCore` (`open-sse/handlers/chatCore.ts` -> `handleChatCoreImpl`) in a `finally` block that detaches `AbortSignal` listeners whenever the stream controller is not transferred to a streaming `Response` (covering all non-OK 4xx/5xx retries, non-streaming 200s, and early returns) and calls `activeRequestCapture.release()`.
  - Detached the `abortPromise` listener in `executeWithUpstreamStartTimeout` (`open-sse/handlers/chatCore/upstreamTimeouts.ts`) inside `finally`, and extracted `mergeAbortSignals` to `open-sse/executors/base/abortSignals.ts` (re-exported from `open-sse/executors/base.ts`) using native `AbortSignal.any` when available so parent signals accumulate zero JS listeners.
  - Replaced raw multi-megabyte `bodyString` retention in `createPreparedRequestLogger` (`open-sse/utils/providerRequestLogging.ts`) with SHA-256 hash + length deduplication and added `release()` (dropping the retained `latestBody` reference while preserving `latestAttemptLatency`).
- **Stop HTTP 400 context-window overflow account-rotation storms (`open-sse/utils/contextOverflowPatterns.ts`, `src/sse/services/auth.ts`):**
  - Added `isHttp400ContextOverflow()` in `open-sse/utils/contextOverflowPatterns.ts` (strictly `status === 400`, excluding rate-limit/quota and auth-credential 400s) and short-circuited `markAccountUnavailable()` in `src/sse/services/auth.ts` with `{ shouldFallback: false, cooldownMs: 0, reason: "context_overflow" }` so account loops stop retrying all remaining accounts of the same model while combos still advance to the next target model.
- **Pre-parse admission guard on `/v1/responses` and `/v1/messages` (`src/shared/middleware/chatBodyAdmission.ts`, `src/middleware/promptInjectionGuard.ts`, `src/app/api/v1/responses/route.ts`, `src/app/api/v1/messages/route.ts`):**
  - Added opt-in `{ admissionGuard: true }` to `withInjectionGuard()` so `checkChatAdmission()` runs before `request.clone()` / `cloned.json()`, enabled it on `POST /v1/responses` and `POST /v1/messages`, and tagged heap-pressure 503 responses with `X-OmniRoute-Local-Error: heap_pressure` while preserving the existing JSON error envelope.
- **Regression coverage:** `tests/unit/memory-leak-overflow-admission.test.ts` (registered in `stryker.conf.json`).

## Fix SQLite auto-cleanup column names for `mcp_tool_audit` and `a2a_task_events` — 2026-12-17

- Fixed `cleanupMcpAudit()` and `cleanupA2aEvents()` in `src/lib/db/cleanup.ts` to filter on `created_at < datetime(?)` instead of the non-existent `timestamp` column (which logged `SqliteError: no such column: timestamp` on every startup and 6h cleanup tick), and aligned `src/lib/compliance/index.ts` `mcp_tool_audit` retention cleanup with `datetime(?)` to match `DEFAULT (datetime('now'))`.
- Regression coverage: `tests/unit/cleanup-column-fix.test.mjs` and `tests/unit/db-cleanup-mcp-a2a.test.ts`.

## Codex 0.178.0, Claude Code 2.1.351, and Kiro IDE 1.7.43 client identity alignment — 2026-12-17

- **Codex CLI (adapt).** Aligned the request headers, client preset, OAuth probe, and optional Docker CLI with the [stable Codex release](https://github.com/openai/codex/releases/tag/rust-v0.178.0) published on December 15.
- **Claude Code (adapt).** Aligned the OAuth and Claude Code-compatible identities, bridge, GLM user agent, and client preset with the [2.1.351 npm release](https://www.npmjs.com/package/@anthropic-ai/claude-code/v/2.1.351). The released CLI sent `X-Stainless-Package-Version: 0.128.0` and `X-Stainless-Runtime-Version: v26.12.1` to a loopback test endpoint. Updated the two static runtime fingerprints to match. The maintenance run checked the version refresh against the merged [OmniRoute PR](https://github.com/cheaper-inference/OmniRoute/pull/22256) at `609e39ebe192335f0b7339f79b7882b4dcbb61b3` and the [CLIProxyAPI Claude profile](https://github.com/router-for-me/CLIProxyAPI/blob/b2b8f863e3a867de90e219f162b455b4d41f7bae/internal/runtime/executor/helps/claude_device_profile.go) for context.
- **Kiro IDE (adapt).** Updated the shared IDE pin and configuration examples from the [December 15 IDE changelog](https://kiro.dev/changelog/ide/). The pin feeds the headers for streaming, model discovery, and usage. Kept the fork's shared header builder. The [upstream identity PR](https://github.com/cheaper-inference/OmniRoute/pull/19626), merged at `8276c86b58b5eeed7915895ebca50d3be540f9f8`, also changes profile and region handling, so this adaptation uses only the official IDE version.
- **Quality gate repair (operator-authorized, fork-only).** Documented `OMNIROUTE_CODEX_RESET_CREDITS_FAILURE_BACKOFF_MS` (introduced by `08f82715e` in `src/lib/usage/codexResetCredits.ts`) in `.env.example` and `docs/reference/ENVIRONMENT.md` so `check:docs-all` / `check:env-doc-sync` passes, and extracted pure helper functions in `open-sse/translator/response/openai-responses/pureHelpers.ts`, `open-sse/translator/response/openai-responses/terminal.ts`, `open-sse/utils/streamErrorStatus.ts`, and `src/lib/usage/codexResetCredits.ts` so `check:complexity-ratchets` passes within existing baselines (`complexity <= 2060`, `cognitiveComplexity <= 892`) without weakening any thresholds.
- **Verified scenarios.** CLI version and header consistency, Kiro streaming and runtime headers, rejection of stale overrides, Codex OAuth probe and executor headers, provider translation golden snapshots, env/doc contract sync, context-overflow / SSE error semantics / Codex reset-credits hardening regressions, and full quality/build gates. Publication uses the existing `[skip ci]` policy without workflow edits, image publication, release, or deployment.

## Fix OpenAI `gpt-6.2-sol` fallback catalog, Responses routing, sampling strip, and empty-tools `parallel_tool_calls` — 2026-12-17

- Added `gpt-6.2-sol` to the direct `openai` provider catalog (`open-sse/config/providers/registry/openai/index.ts`) with `GPT_5_6_API_CAPABILITIES`, `targetFormat: "openai-responses"`, and `unsupportedParams: ["temperature", "top_p", "top_logprobs", "logprobs"]`, plus matching `modelSpecs` (`src/shared/constants/modelSpecs.ts`) and pricing (`src/shared/constants/pricing/frontier-labs.ts`) entries mirroring `gpt-6.1-sol`. Previously, combo fallbacks onto `openai/gpt-6.2-sol` hit `/v1/chat/completions` without stripping sampling parameters, causing HTTP 400 errors on non-default `temperature` and on function `tools` + `reasoning_effort`.
- Guarded `DefaultExecutor.transformRequest()` (`open-sse/executors/default.ts`) for the `openai` provider to drop `parallel_tool_calls` whenever `tools` is absent or empty (`tools: []`), preventing HTTP 400 (`'parallel_tool_calls' is only allowed when 'tools' are specified`) on Codex-to-OpenAI fallbacks without mutating the caller body.
- Regression coverage: `tests/unit/codex-gpt62-sol.test.ts`, `tests/unit/openai-gpt56-catalog.test.ts`, and `tests/unit/openai-gpt6-max-completion-tokens.test.ts`.

## Two-stage pre-flight context-window validation — 2026-12-17

- **Lower-bound text extraction and bounded BPE measurement (`open-sse/services/contextPreflightWalker.ts`, `open-sse/services/contextPreflightPolicy.ts`, `open-sse/services/contextPreflight.ts`):**
  - Added bounded-allocation segment extraction (`extractPromptSegments`, `MAX_WALK_DEPTH = 64`, `MAX_WALK_NODES = 100_000`, `MAX_COALESCED_SEGMENT_CHARS = 16_000_000`) with exact `utf8ByteLength`, strict binary base64 media exclusion (`isStrictBinaryBase64DataUri`, keeping ordinary `data:` prose and text `file` fields), single non-overlapping primary message source selection (`input` / `messages` / `request.contents` / `contents` / `prompt`), consecutive text-block coalescing, and fail-open recovery on cycles, `BigInt`, throwing getters, or throwing `toJSON()`.
  - Added non-blocking exact streaming BPE (`measureLowerBoundTokens`) for both `o200k_base` and `cl100k_base` with proven UTF-8 fast-pass admission (`utf8Bytes <= maxAllowed`), explicit fail-open when `patStr` is absent or invalid (`tokenizer_streaming_unsupported`) or when `encode()` throws (`tokenizer_unavailable`), per-pretoken byte cap (`MAX_PRETOKEN_UTF8_BYTES = 256`), `setImmediate` event-loop yields (`YIELD_SLICE_MS = 10`, `YIELD_PRETOKEN_INTERVAL = 2048`), configurable time budget (`OMNIROUTE_CONTEXT_PREFLIGHT_BUDGET_MS`, default `500`), `AbortSignal` -> HTTP `499`, and request-scoped segment-equality caching (`createContextPreflightCache`).
  - **Tokenizer calibration policy (`CALIBRATION_VERSION = "2026-12-17-v1"`, `resolveTokenizerPolicy`):** exact `native_bpe` hard reject applies only to `o200k_base` and `cl100k_base` families; calibrated best-effort families (`minimax = 0.55`, `deepseek = 0.65`, `qwen = 0.74`, `glm = 0.75`, `llama = 0.85`, `mistral = 0.90`, benchmarked across 7 domains in `BENCHMARK_DOMAINS`) are deprioritized to the tail of combos as fallback and never trigger a local hard `400`; `claude-*`, `gemini-*`, and unknown families fail open.
  - **Operator warning on `OMNIROUTE_CONTEXT_PREFLIGHT_SAFETY_FACTOR` (`resolveSafetyFactor`):** default is `1.0` (strictly protective `floor(effectiveLimit / safetyFactor)`). Setting values `> 1.0` (clamped to `MAX_SAFETY_FACTOR = 1.5`) intentionally tightens the allowed prompt threshold and trades conservatism for earlier local rejections on near-boundary prompts.
  - **Limit resolution (`resolveEffectiveContextLimit`):** resolves aliases, `providerId` overrides, persisted `model_context_overrides`, and Claude 1M beta via the single source of truth (`modelSupportsContext1mBeta`, `isClaudeCodeCompatibleProvider`, `getClaudeCodeCompatibleRequestDefaults`, `selectBetaFlags`). Format-aware `400 context_length_exceeded` responses (`buildContextLengthExceededResponse`) emit OpenAI Chat, OpenAI Responses, or Anthropic JSON tagged with `X-OmniRoute-Local-Error: context_length_exceeded`.
- **Two-stage integration across combos, direct chat, and wire execution (`open-sse/services/combo/comboCompressionPreflight.ts`, `open-sse/services/combo/comboPreflight.ts`, `open-sse/services/combo.ts`, `open-sse/services/combo/runtimeUnits.ts`, `open-sse/services/combo/types.ts`, `open-sse/handlers/chatCore/wirePayloadPreflight.ts`, `open-sse/handlers/chatCore.ts`, `open-sse/executors/base.ts`, `open-sse/executors/codex.ts`, `open-sse/executors/default.ts`, `open-sse/executors/github.ts`, `open-sse/executors/opencode.ts`, `src/sse/handlers/chatPreflight.ts`, `src/sse/handlers/chat.ts`, `src/sse/handlers/chatHelpers.ts`, `src/sse/handlers/chatRuntimeOptions.ts`, `src/sse/handlers/rejectedRequestUsage.ts`):**
  - **Stage 1 (`pre_dispatch`, pre-clone):** `prepareComboTargetsForRequest` and `runSingleModelContextPreflight` filter undersized targets before `structuredClone`, semaphore acquisition, circuit breaker, and upstream HTTP across priority/weighted/etc., `handleRoundRobinCombo`, `executeRuntimeUnitCombo`, pinned context-cache models (`isPinnedModelContextCompatible`), direct single-model, `globalFallbackModel`, and post-handoff/defaultModel mutations. Tools are excluded at `pre_dispatch` so truncated or executor-dropped tools never cause a false early `400`. Guaranteed compression (`resolveGuaranteedCompressionForTarget`, covering both modular `selectCompressionPlan` and legacy proactive `compressContext` on `messages[]` when `enabled === true` with `defaultMode === "off"`, sharing `isCompressionExplicitlyOptedOut` with `chatCore.ts` for `x-omniroute-compression: off`, `combo.config.compressionMode: "off"`, and `comboOverrides`, while deliberately excluding index-dependent `fallbackCompressionMode`) admits up to `PRE_COMPRESSION_HARD_CAP_MULTIPLIER = 2.0` until Stage 2 verifies post-compression size.
  - **Stage 2 (`final_payload`, wire-aware):** `enforceWirePayloadContextPreflight` runs at all three `executor.execute()` sites in `handleChatCore` (primary dispatch before semaphore/rate-limit, `runUpstreamStream` early-retry/continuation without re-running `prepareUpstreamBody`, and 401 refresh retry). On executors opting into `supportsWireBodyPreflight` via prototype-identity `execute` checks (`BaseExecutor`, `DefaultExecutor`, `CodexExecutor`, `GithubExecutor`, `OpencodeExecutor`, automatically excluding subclasses that override `execute()` such as `GlmExecutor`), `prepareWireBodyForPreflight()` runs the exact non-mutating executor transform (including `CodexExecutor`'s `prepareCodexInputBody` + `normalizeCodexTools`) so retained tools are enforced and dropped tools are admitted. On custom executors (`supportsWireBodyPreflight !== true`, including `GlmExecutor`), Option 3 fallback excludes `OPTION3_DROPPABLE_TOOL_FIELDS` (`tools`, `functions`, `tool_choice`, `function_call`, `toolConfig`) from `final_payload` hard reject to prevent false local `400`s.
  - **Isolation and single-owner usage logging:** Local `context_length_exceeded` responses never trigger `recordProviderCooldown`, circuit breakers (`executeChatWithBreaker`), or account lockout, preserve pure format-aware `400` when every surviving combo target fails with context overflow without masking mixed `503` or skipped siblings (`ComboContextRejectionTracker`), and write `usage_history` once (`recordDirectContextRejectionUsageIfNeeded` for direct requests; outer `handleChat` via `resolveLocalComboErrorCode` for combos and `globalFallbackModel`).
- **Regression coverage:** `tests/unit/context-preflight-validation.test.ts`, `tests/unit/context-preflight-integration.test.ts` (registered in `stryker.conf.json`), `tests/unit/context-preflight-wire.test.ts`, and `tests/unit/context-preflight-optout.test.ts`.

## Codex 0.179.0, Claude Code 2.1.353, and Kiro IDE 1.7.54 client identity alignment — 2026-12-21

- **Codex CLI (adapt).** Align the request headers, OAuth probe, client preset, and optional Docker CLI with [Codex 0.179.0](https://github.com/openai/codex/releases/tag/rust-v0.179.0), published December 17 (release commit `def35dcf1e9d26e96d542cbe87d9db15d088cb6b`). This keeps the frozen fork's advertised client version synchronized with the npm stable release.
- **Claude Code (adapt).** Align the Claude OAuth and compatible identities, bridge, GLM user agent, and client preset with [Claude Code 2.1.353](https://www.npmjs.com/package/@anthropic-ai/claude-code/v/2.1.353). The integrity-verified native release package contains the existing Stainless SDK `0.128.0` and runtime `v26.12.1` strings; retain both header constants.
- **Kiro IDE (adapt).** Update the shared IDE pin and configuration examples based on the [December 17 release](https://kiro.dev/changelog/ide/). Streaming, model discovery, and usage share the existing header builder. Preserve the strictly-newer override policy to avoid stale identities and AWS client-version gate failures. The related upstream [PR #19626](https://github.com/cheaper-inference/OmniRoute/pull/19626) was merged (head `e3a0343b2176baf183cc84bb120a8f27d077b027`, merge `8276c86b58b5eeed7915895ebca50d3be540f9f8`) as observed on December 21.
- **Regression coverage.** Update the existing identity, executor, OAuth probe, Kiro version comparison, provider model discovery, and translation golden snapshot assertions for the new pins.

## Codex 0.180.0, Claude Code 2.1.358, and Kiro IDE 1.7.76 client identity alignment — 2026-12-24

- **Codex CLI (adapt).** Align the request headers, OAuth probe, client preset, and optional Docker CLI with [Codex 0.180.0](https://github.com/openai/codex/releases/tag/rust-v0.180.0), published December 23 (release commit `cc8ab2ea5654c15673ca3095fee461c88429a0c3`). Keeps the frozen fork's advertised Codex client version synchronized with npm `@openai/codex@latest`.
- **Claude Code (adapt).** Align the Claude OAuth and compatible identities, bridge, GLM user agent, and client preset with [Claude Code 2.1.358](https://www.npmjs.com/package/@anthropic-ai/claude-code/v/2.1.358). Static inspection of the integrity-verified native `@anthropic-ai/claude-code-darwin-arm64@2.1.358` binary confirms `claude-cli/2.1.358`, Stainless SDK `0.128.0`, and runtime `v26.12.1`; retain both Stainless header constants.
- **Kiro IDE (adapt).** Update the shared IDE pin and configuration examples to `1.7.76` based on the [December 22 release](https://kiro.dev/changelog/ide/) ("Fewer Approve for Me Prompts and a Compaction Threshold"). Streaming, model discovery, and usage continue sharing the existing header builder and strictly-newer override policy to stay above the AWS CodeWhisperer version gate.
- **Regression coverage.** Update the existing identity, executor, OAuth probe, Kiro version comparison, provider model discovery, and translation golden snapshot assertions for the new pins.

## Codex workspace residency header and native OAuth `store=false` enforcement — 2026-12-28

- **Codex workspace residency header (adapt from [PR #23066](https://github.com/cheaper-inference/OmniRoute/pull/23066), merged `81315bca4f`, head `0f14f2f5d6`, verified 2026-12-28).** Added `codexResidencyFromToken` and `applyCodexResidencyHeader` in `open-sse/utils/codexAccount.ts` (reusing its bounded 16 KB JWT `https://api.openai.com/auth` decoder) and invoked `applyCodexResidencyHeader(headers, credentials?.accessToken)` in `CodexExecutor.buildHeaders()` (`open-sse/executors/codex.ts`, covering both HTTP and WebSocket transports). Region-pinned ChatGPT workspaces declare `chatgpt_data_residency` (or `chatgpt_compute_residency`) in the OAuth JWT and otherwise fail with `401 Workspace is not authorized in this region`; `no_constraint`, unsafe header values, and non-JWT tokens send nothing, and any existing `x-openai-internal-codex-residency` header is preserved case-insensitively. Adapted onto `open-sse/utils/codexAccount.ts` because frozen `v3.8.48` has no `open-sse/services/codexAccountHeaders.ts`.
- **Codex native OAuth `store=false` enforcement (adapt from [PR #23355](https://github.com/cheaper-inference/OmniRoute/pull/23355), merged `33862d112c`, head `bcff8cf80b`, verified 2026-12-28).** Added `canUseCodexStoreOptIn` in `open-sse/utils/codexAccount.ts` and wired it into `CodexExecutor.transformRequest()` (`open-sse/executors/codex.ts`) so `providerSpecificData.openaiStoreEnabled === true` only emits `store: true` for API-key Codex credentials without `accessToken`. Native Codex OAuth connections always send `store: false` (preventing `400 Store must be set to false` when an imported or edited connection carries a persisted opt-in), while `/responses/compact` continues stripping `store`. Adapted strictly to the executor request path because frozen `v3.8.48` has no `src/lib/api/modelHealthClassification.ts` or `CodexFingerprintFields.tsx`.
- **Verified scenarios.** Added `tests/unit/codex-residency-and-oauth-store.test.ts` (verified red on base `9342371925`, green after adaptation) covering data/compute residency precedence, `no_constraint`/injection/oversized/malformed JWT handling, token refresh tracking, case-insensitive header preservation, native OAuth vs API-key `store` policy, and `/responses/compact` omission; aligned `tests/unit/executor-codex.test.ts` and `tests/unit/responses-handler.test.ts` expectations for OAuth vs API-key credentials. Publication uses the existing `[skip ci]` policy without workflow edits, image publication, release, or deployment.
