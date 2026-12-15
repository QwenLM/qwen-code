# Accurate Web Shell Composer Output Speed & Live Streaming Rate

[English](accurate-composer-output-speed.md) | [简体中文](accurate-composer-output-speed.zh-CN.md)

## Status & Scope

Proposed and implemented. This design fixes five compounding causes of inaccurate speed readings in the Web Shell conversation view:

1. **Composer & Usage Panel headline speed (`tok/s`)**: Scope the headline reading to the **active model's recent main-conversation requests** (last 10 timed main requests), retaining the full-request effective speed definition (`outputTokens / (ttftMs + generationMs)`) from [Output speed over the full request](output-speed-full-request.md), while surfacing the model name, sample count, pure generation-window speed, and whole-session average in tooltips.
2. **Exclude background / non-conversation calls from main-conversation speed**: Exclude subagents and background memory agents (`sample.source !== undefined`) from the headline speed calculation. Keep `generation:*`, manual `compress-*` prompt ids, and automatic/reactive `ChatCompressionService` requests (whose `ApiResponseEvent` is tagged `timing_excluded: true` through an auxiliary timing context) out of conversation speed/TTFT timing in `uiTelemetryService`, without dropping their token counts, request counts, or lifecycle records.
3. **Isolate SDK-internal retry backoff from `ttft_ms`**: Update `LoggingContentGenerator.generateContentStream` so each outbound HTTP attempt before stream open refreshes the dispatch anchor, and wrap SDK-retried LLM HTTP clients (`OpenAI`, `DashScope`, `Anthropic`, and `Qwen subscription`) at their fetch boundary (`OpenAI Responses` already marks dispatch immediately before its single-attempt `fetch`). This supersedes D2 of [TTFT from request dispatch](ttft-from-request-dispatch.md).
4. **Align the Usage & Time panel hero card**: Feed `TokenUsagePanel` through the same `resolvePrimaryOutputSpeed` helper and pass `currentModel` from both Daemon and Managed hosts so opening the panel from `ComposerUsageStats` shows a consistent headline reading, shared formatter, and scoped first-token figure.
5. **Fix `StreamingStatus` live streaming rate (`t/s`)**: Count `thought` blocks alongside `assistant` and `tool` blocks in the token estimate, use CJK-aware token estimation, remove the 50 chars/100 ms (125 t/s) animation catch-up ceiling, and compute the live rate from main-assistant streamed text over active receiving time (aligning numerator and denominator, excluding thought/tool/subagent time, seeding mid-turn mounts from `startedAt`, and caching per-block weights).

## Problem

Sampling 60 recent live sessions (~54,000 requests on daemon `0.30.0`) exposed why the speed shown under the Web Shell composer frequently contradicts user perception:

- **Cross-model lifetime dilution**: `ComposerUsageStats` summed `totalOutputSpeedTokens / totalOutputSpeedDurationMs` across every model ever used in the session. Switching from a 2,400-request slow model to a ~210–300 tok/s fast model left the composer reading pinned around `51 tok/s`.
- **Background & auxiliary contamination**: Background memory extraction/dreaming (`managed-auto-memory-extractor` / `managed-auto-memory-dreamer` on fast side models), subagents, `generation:*` auxiliary calls, and `compress-*` compaction calls were mixed into the same numerator and denominator.
- **SDK retry backoff inflating TTFT permanently**: Because `observeRequestDispatch` latched only the first call, SDK-internal 429/5xx backoff sleeps (observed up to 337 s on a single request) were charged to `ttft_ms` and permanently dragged down the session's time-weighted speed.
- **Zero explanation in the bar tooltip**: Clicking or hovering `XX tok/s` gave no indication that the value included TTFT or covered all historical models.
- **Live `StreamingStatus` `t/s` distortions**: When `ui.showResponseTokensPerSecond` was enabled, `useStreamingLoadingMetrics` ignored `thought` blocks, estimated CJK text at `chars / 4` (3–6x too low), capped catch-up at 50 chars/100 ms (`125 t/s` ceiling), and divided by whole-turn `elapsed` including tool runs.

## Design

### D1 — Active-model recent main-conversation effective speed (`resolvePrimaryOutputSpeed`)

Add `resolvePrimaryOutputSpeed(status, totals, currentModel?)` in `packages/web-shell/client/components/artifacts/tokenUsageTotals.ts` as the single source of truth shared by `ComposerUsageStats` and `TokenUsagePanel`:

- **Window size**: `RECENT_SPEED_SAMPLE_COUNT = 10` timed main-conversation requests (`!sample.source && sample.outputTokens > 0`), sorted by `at` before taking the last 10.
- **Model matching**: Normalize `currentModel` with `extractBareModelId` from `client/utils/modelEncoding.ts`, keeping the trimmed original as the first candidate, then match exact `key` / `metrics.label`, bare id against `key`/`metrics.label`, or `key.startsWith(`${base}::`)`.
- **Fallback chain**:
  1. Matched active model(s) with main `timingSamples` -> last 10 main samples sorted by `at` (`isRecent: true`).
  2. Matched active model(s) with `generation` totals but no main `timingSamples` (subagent-only samples, legacy daemon, or minimal test fixtures) -> `outputSpeed(matchedGeneration, matchedLegacy)` (`isRecent: false`).
  3. Any model with main `timingSamples` (when `currentModel` is omitted or has not completed a timed request yet) -> the single model with the most recent main sample `at`, taking its last 10 main samples (`isRecent: true`, carrying that model's `modelLabel`, suppressing the internal `totals` label).
  4. Session-wide aggregate `outputSpeed(totals.generation, totals.legacySpeed)` (`isRecent: false`).
- **Rate formula**: Preserve full-request effective speed `Σ outputTokens / (Σ (ttftMs + generationMs) / 1000)` when `!legacy`, and generation-window speed (`generationMs >= LEGACY_MIN_GENERATION_WINDOW_MS = 100`) when `legacy` (matching `TokenUsageTrend`, which imports the same exported constant). Managed buckets derive the full-request speed when recent samples or paired TTFT/generation sums are available and fall back to the generation window otherwise.
- **Transparent breakdown**: Alongside `speed`, return `generationSpeed` (computed over the same recent window for samples with `generationMs >= 100`), `sessionAverageSpeed` (cumulative session average), `firstTokenMs` (TTFT averaged over the same population/dividing `timedRequests`), `modelLabel`, and `sampleCount`. Model-scoped non-recent readings emit a cumulative-breakdown tooltip too; the `totals` fallback label is suppressed. Both `ComposerUsageStats` and `TokenUsagePanel` expose the breakdown in localized tooltips and accessible names (`aria-label`) and share `formatSpeed` for recent and model-scoped readings (legacy and unscoped cumulative panel readings keep their pinned one-decimal output). `managedDiagnosticStatsToUsageSnapshot` emits per-model buckets with labels and an overflow bucket matching the panel, falling back to the aggregate `totals` bucket when the breakdown is absent.

### D2 — Tag auxiliary timing without changing prompt ids or lifecycle records

- `isAuxiliaryTimingPromptId(promptId)` in `packages/core/src/utils/internalPromptIds.ts` matches `isInternalPromptId(promptId)` plus exported `GENERATION_PROMPT_PREFIX = 'generation:'` and `COMPRESS_PROMPT_PREFIX = 'compress-'`; the CLI producers (`acp-integration/generation.ts` and `ui/commands/compressCommand.ts`) import the same constants.
- Automatic/reactive compaction keeps the conversation turn id as attribution key. `ChatCompressionService.compress` wraps its execution in `withAuxiliaryRequestTiming` (`packages/core/src/utils/auxiliary-request-context.ts`), and `LoggingContentGenerator._logApiResponse` sets the additive optional field `ApiResponseEvent.timing_excluded = true`.
- `uiTelemetry.ts` skips `generation` / `timingSamples` accumulation when `event.timing_excluded === true` or `isAuxiliaryTimingPromptId(event.prompt_id)`, while token counts, request counts, API logs, and compression lifecycle records remain unchanged.
- Subagent and background memory requests retain `sample.source = event.subagent_name` in `timingSamples`, letting `resolvePrimaryOutputSpeed` exclude them from main-conversation speed while per-model cards in `TokenUsagePanel` still report full model totals.

### D3 — Latest outbound HTTP attempt wins before stream open

- In `packages/core/src/core/loggingContentGenerator/request-dispatch.ts`, export `wrapFetchForRequestDispatch(fetchFn)` which invokes `markRequestDispatched()` right before each outbound HTTP attempt.
- Wrap the SDK-retried LLM HTTP client fetch in `OpenAI` (`default.ts`), `DashScope` (`dashscope.ts`), and `Anthropic` (`anthropicContentGenerator.ts`); the `Qwen subscription` provider calls `markRequestDispatched()` inside `send()` immediately before each `baseFetch` attempt (after `getToken()` and after the 401 token refresh), so token acquisition and refresh latency stay out of TTFT; `OpenAI Responses` (`responses-pipeline.ts`) already dispatches single-attempt `fetchFn` immediately after `markRequestDispatched()`. Existing pre-SDK `markRequestDispatched()` calls remain as fallbacks for stubbed-client tests.
- In `LoggingContentGenerator.generateContentStream`, update `dispatchedAt` and `requestIssuedAtMs` on each dispatch callback invocation while `this.wrapped.generateContentStream(...)` is in flight.
- Nested `generateContent` and nested `generateContentStream` / stream iteration continue to clear the observer via `observeRequestDispatch(undefined, ...)` and isolate stream context with `withStreamContext` / `bindAsyncGeneratorToContext`, so nested calls — including nested dispatches arriving after the outer mark — cannot shift the outer clock.
- Because `requestBuildMs = dispatchedAt - startTime`, `sampling_ms` and `RESPONSE_PROCESSING` (`durationMs - requestBuildMs - ttftMs`) and `first_visible_offset_ms` (`firstVisibleAt - startTime`) remain invariant.

### D4 — Usage & Time panel hero alignment

- Pass `currentModel` into `TokenUsagePanel` (through `ArtifactPanel` from `App.tsx`, guarded to tabs whose `sessionId` matches the active session, and through `ManagedRightPanel` / `ManagedUsageTab` from `ManagedSessionsPage.tsx`).
- `TokenUsageBody` resolves its hero speed figure via `resolvePrimaryOutputSpeed(status, totals, currentModel)` and scopes the neighbouring First-token figure to `reading.firstTokenMs` (the same model/recent-window population; Managed per-model buckets use `ttftCount` as their own denominator). Recent and model-scoped readings format with the shared `formatSpeed` so composer and panel print one string; legacy and unscoped cumulative panel readings keep their pinned one-decimal output. Model-scoped non-recent readings also emit the cumulative tooltip, exposed through `aria-label`/`role="group"`/`tabIndex=0` rather than hover-only.
- `managedDiagnosticStatsToUsageSnapshot` projects the same per-model buckets (with labels and overflow) as the panel, so Managed composer readings respond to `currentModel`; when the breakdown is absent it keeps the aggregate `totals` bucket with complete totals.

### D5 — Accurate live `StreamingStatus` rate (`t/s`)

- In `packages/web-shell/client/hooks/useStreamingLoadingMetrics.ts`:
  - Add CJK-aware `estimateStreamingWeightedChars(text)` (`asciiChars * 1 + nonAsciiChars * 6`, divided by 4 = `asciiChars / 4 + nonAsciiChars * 1.5`, matching `packages/core/src/services/tokenEstimation.ts` `estimateContextTextTokens` while keeping pure-ASCII estimates identical to `chars / 4`).
  - Include `block.kind === 'thought'` text and `streaming` state in the displayed token estimate alongside `assistant` and `tool` blocks; cache each block's weighted chars keyed by id/length/updatedAt and weigh appended suffixes incrementally, resetting on turn-anchor change.
  - Scale catch-up animation proportionally when `gap > 200` (`Math.max(50, Math.round(gap * 0.35))`) so fast models never hit a 125 t/s ceiling.
  - Keep the rate numerator and denominator on the same population: `actualOutputTokens` counts unthrottled main-assistant streamed text only (excluding thought, tool-argument JSON and subagent token counts), and `receivingElapsedMs` accrues only while `streamingState === 'responding' && isAssistantStreaming` — pausing during thinking and tool waits, resetting when inactive or on a new user turn, and seeding from `startedAt` when mounting mid-turn with existing assistant text so the rate is a turn average rather than tokens over time-since-mount. Within one active turn, `startedAt` dropping to `undefined` during a silent tool gap and restoring on resume (or a retry swapping the anchor) does not reseed the accumulated receiving clock; only activation, a new turn anchor, or the first defined `startedAt` arriving after activation (for a component mounted during a silent gap) seeds it.
- In `packages/web-shell/client/components/StreamingStatus.tsx`:
  - Pass `isActive` and `startedAt` into `useStreamingLoadingMetrics(isActive, startedAt)` so silent gaps guarded by `hasActivePrompt` do not reset turn totals.
  - Compute live `t/s` as `actualOutputTokens / (receivingElapsedMs / 1000)` when `actualOutputTokens > 0` and `receivingElapsedMs >= 500`.

## Compatibility & Constraints

- Wire protocol changes are additive only: `ApiResponseEvent` gains optional `timing_excluded?: boolean` in persisted `ui_telemetry`; older readers ignore it and older records without it fall back to the prompt-id prefix rules. Existing sessions and older daemons without `timingSamples` or `totalOutputSpeedDurationMs` gracefully fall back to existing cumulative `outputSpeed` behavior.
- Managed mode keeps its full-request effective speed semantics consistent across `ComposerUsageStats`, `TokenUsagePanel`, and `TokenUsageTrend` when recent samples or paired TTFT/generation timing exist, falling back to its generation-window (`legacySpeed: true`) rate when they do not; per-model buckets and an aggregate fallback remain when the breakdown is absent.
- All new user-visible strings are added to every Web Shell locale catalog (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`), including count-aware Russian and Arabic inflection.
- Existing `ComposerUsageStats` and `TokenUsagePanel` fixtures without `timingSamples` continue to render their exact legacy output (one-decimal panel speed).

## Verification Plan

- **Core unit tests**:
  - `request-dispatch.test.ts`, `loggingContentGenerator.test.ts`, `loggingContentGenerator.dispatch-timing.test.ts`, `default.test.ts`, `dashscope.test.ts`, `anthropic-fetch-dispatch.test.ts`, and `subscription-content-generator.test.ts`: verify SDK retry dispatch resets `dispatchedAt` and `requestIssuedAtMs`, excludes backoff from `ttft_ms` and `TTFC`, preserves `sampling_ms` and `first_visible_offset_ms`, wires every provider client fetch boundary (each outbound attempt, including the subscription 401 refresh resend, marks after token acquisition and before the actual fetch), and still isolates nested non-streaming, streaming, and late nested dispatches.
  - `internalPromptIds.test.ts`, `uiTelemetry.test.ts`, and `chatCompressionService.test.ts`: verify `generation:*`/`compress-*` and `timing_excluded` auto-compaction events (using the conversation turn id) still count tokens/requests while staying out of `generation` timing and `timingSamples`, and that compression runs inside the auxiliary timing context.
- **Web Shell unit tests**:
  - `tokenUsageTotals.output-speed.test.ts`: active-model matching (`model(openai)`, `model::variant`), recent-10 windowing and `at` sorting, zero-output and subagent (`source`) exclusion, 100ms pure-generation floor, fallback to matched model cumulative speed and latest active main model, `totals` label suppression, `firstTokenMs`, accessible/5-locale tooltip formats with count-aware ru/ar inflection, and legacy fallback.
  - `ComposerUsageStats.test.tsx`, `TokenUsagePanel.output-speed.test.tsx`, `ArtifactPanel.token-usage-model.test.tsx`, `ManagedRightPanel.usage.test.tsx`, & `managed-usage-stats.test.ts`: composer and hero parity with shared formatter, multi-model + background agent scoping (including subagent-only cumulative disclosure), scoped first-token figure, `ArtifactPanel` session guard, `ManagedUsageTab`/`ManagedRightPanel` model forwarding, and backward compatibility when `timingSamples` are absent.
  - `StreamingStatus.test.tsx` and `StreamingStatus.response-speed.test.tsx`: `thought` block counting, CJK token estimation, >125 t/s unthrottled rate and proportional catch-up, consistent numerator/denominator across thought-then-answer, mid-turn mount turn average, 500ms and zero-token guards, tool-wait exclusion with production `responding` state, silent-gap `startedAt` drop/restore and retry-anchor swaps preserving accumulated receiving time, first-defined `startedAt` seeding after a mount during a silent gap, non-`responding` states not accruing, inactive retry reset, queued turn reset, and incremental block-weight updates.
- **Browser verification & PR evidence**:
  - Run Playwright Chromium E2E against the built Web Shell bundle (`web-shell.composer-usage.spec.ts` and `web-shell.token-usage.spec.ts`), plus before/after visual comparison screenshots covering multi-model recent speed, tooltip, synced right-panel hero, and live streaming rate.
