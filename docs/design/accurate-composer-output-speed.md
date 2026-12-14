# Accurate Web Shell Composer Output Speed & Live Streaming Rate

[English](accurate-composer-output-speed.md) | [简体中文](accurate-composer-output-speed.zh-CN.md)

## Status & Scope

Proposed and implemented. This design fixes five compounding causes of inaccurate speed readings in the Web Shell conversation view:

1. **Composer & Usage Panel headline speed (`tok/s`)**: Scope the headline reading to the **active model's recent main-conversation requests** (last 10 timed main requests), retaining the full-request effective speed definition (`outputTokens / (ttftMs + generationMs)`) from [Output speed over the full request](output-speed-full-request.md), while surfacing the model name, sample count, pure generation-window speed, and whole-session average in tooltips.
2. **Exclude background / non-conversation calls from main-conversation speed**: Exclude subagents and background memory agents (`sample.source !== undefined`) from the headline speed calculation, and exclude `compress-*` and `generation:*` auxiliary prompt IDs from generation timing in `uiTelemetryService` (without dropping their token or request counts).
3. **Isolate SDK-internal retry backoff from `ttft_ms`**: Update `LoggingContentGenerator.generateContentStream` so each outbound HTTP attempt before stream open refreshes the dispatch anchor, and wrap SDK-retried LLM HTTP clients (`OpenAI`, `DashScope`, `Anthropic`) at their fetch boundary (`OpenAI Responses` already marks dispatch immediately before its single-attempt `fetch`). This supersedes D2 of [TTFT from request dispatch](ttft-from-request-dispatch.md).
4. **Align the Usage & Time panel hero card**: Feed `TokenUsagePanel` through the same `resolvePrimaryOutputSpeed` helper and pass `currentModel` from both Daemon and Managed hosts so opening the panel from `ComposerUsageStats` shows a consistent headline reading.
5. **Fix `StreamingStatus` live streaming rate (`t/s`)**: Count `thought` blocks alongside `assistant` and `tool` blocks, use CJK-aware token estimation, remove the 50 chars/100 ms (125 t/s) animation catch-up ceiling, and accumulate only active streaming duration instead of dividing by whole-turn elapsed time (which previously included tool execution and approval waits).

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

- **Window size**: `RECENT_SPEED_SAMPLE_COUNT = 10` timed main-conversation requests (`!sample.source && sample.outputTokens > 0`).
- **Model matching**: Normalize `currentModel` by checking exact `key` / `metrics.label`, then stripping a trailing provider qualifier such as `model(openai)` -> `model` to match `key`, `metrics.label`, or `key.startsWith(`${base}::`)`.
- **Fallback chain**:
  1. Matched active model(s) with main `timingSamples` -> last 10 main samples sorted by `at` (`isRecent: true`).
  2. Matched active model(s) with `generation` totals but no `timingSamples` (legacy daemon or minimal test fixtures) -> `outputSpeed(matchedGeneration, matchedLegacy)` (`isRecent: false`).
  3. Any model with main `timingSamples` (when `currentModel` is omitted or has not completed a timed request yet) -> the single model with the most recent main sample `at`, taking its last 10 main samples (`isRecent: true`, carrying that model's `modelLabel`).
  4. Session-wide aggregate `outputSpeed(totals.generation, totals.legacySpeed)` (`isRecent: false`).
- **Rate formula**: Preserve full-request effective speed `Σ outputTokens / (Σ (ttftMs + generationMs) / 1000)` when `!legacy`, and generation-window speed (`generationMs >= 100`) when `legacy` (matching `TokenUsageTrend` and Managed backends).
- **Transparent breakdown**: Alongside `speed`, return `generationSpeed` (computed over the same recent window for samples with `generationMs >= 100`), `sessionAverageSpeed` (cumulative session average), `modelLabel`, and `sampleCount`. Both `ComposerUsageStats` and `TokenUsagePanel` render this breakdown in their localized tooltips.

### D2 — Filter auxiliary prompt IDs from timing metrics

Add `isAuxiliaryTimingPromptId(promptId)` in `packages/core/src/utils/internalPromptIds.ts`:

- Matches `isInternalPromptId(promptId)` plus `generation:` and `compress-` prefixes.
- Used only in `uiTelemetry.ts` where `generation` / `timingSamples` are accumulated, so token counts, request counts, API logs, and compression lifecycle records are completely unchanged.
- Subagent and background memory requests retain `sample.source = event.subagent_name` in `timingSamples`, letting `resolvePrimaryOutputSpeed` exclude them from main-conversation speed while per-model cards in `TokenUsagePanel` still report full model totals.

### D3 — Latest outbound HTTP attempt wins before stream open

- In `packages/core/src/core/loggingContentGenerator/request-dispatch.ts`, export `wrapFetchForRequestDispatch(fetchFn)` which invokes `markRequestDispatched()` right before each outbound HTTP attempt.
- Wrap the SDK-retried LLM HTTP client fetch in `OpenAI` (`default.ts`), `DashScope` (`dashscope.ts`), and `Anthropic` (`anthropicContentGenerator.ts`); `OpenAI Responses` (`responses-pipeline.ts`) already dispatches single-attempt `fetchFn` immediately after `markRequestDispatched()`. Existing pre-SDK `markRequestDispatched()` calls remain as fallbacks for stubbed-client tests.
- In `LoggingContentGenerator.generateContentStream`, update `dispatchedAt` and `requestIssuedAtMs` on each dispatch callback invocation while `this.wrapped.generateContentStream(...)` is in flight.
- Nested `generateContent` and nested `generateContentStream` / stream iteration continue to clear the observer via `observeRequestDispatch(undefined, ...)` and `runWithDetachedStreamContext`, so nested calls cannot shift the outer clock.
- Because `requestBuildMs = dispatchedAt - startTime`, `sampling_ms` and `RESPONSE_PROCESSING` (`durationMs - requestBuildMs - ttftMs`) and `first_visible_offset_ms` (`firstVisibleAt - startTime`) remain invariant.

### D4 — Usage & Time panel hero alignment

- Pass `currentModel` into `TokenUsagePanel` (through `ArtifactPanel` from `App.tsx`, and through `ManagedRightPanel` / `ManagedUsageTab` from `ManagedSessionsPage.tsx`).
- `TokenUsageBody` resolves its hero speed figure via `resolvePrimaryOutputSpeed(status, totals, currentModel)` so clicking `XX tok/s` under the composer opens a panel whose hero reading matches the composer bar. When `reading.isRecent` is true, the hero figure carries the same localized tooltip breakdown (model, recent count, pure generation speed, and session average).

### D5 — Accurate live `StreamingStatus` rate (`t/s`)

- In `packages/web-shell/client/hooks/useStreamingLoadingMetrics.ts`:
  - Add CJK-aware `estimateStreamingWeightedChars(text)` (`asciiChars * 1 + nonAsciiChars * 6`, divided by 4 = `asciiChars / 4 + nonAsciiChars * 1.5`, matching `packages/core/src/services/tokenEstimation.ts` `estimateContextTextTokens` while keeping pure-ASCII estimates identical to `chars / 4`).
  - Include `block.kind === 'thought'` text and `streaming` state alongside `assistant` and `tool` blocks.
  - Scale catch-up animation proportionally when `gap > 200` (`Math.max(50, Math.round(gap * 0.35))`) so fast models never hit a 125 t/s ceiling, and expose unthrottled `actualOutputTokens` for rate calculation.
  - Track `receivingElapsedMs` strictly while `streamingState === 'responding' && isReceivingContent` (pausing during tool execution / approval waits and resetting when the turn becomes inactive or a new user turn begins).
- In `packages/web-shell/client/components/StreamingStatus.tsx`:
  - Pass `isActive` into `useStreamingLoadingMetrics(isActive)` so silent gaps guarded by `hasActivePrompt` do not reset turn totals.
  - Compute live `t/s` as `actualOutputTokens / (receivingElapsedMs / 1000)` when `receivingElapsedMs >= 500`.

## Compatibility & Constraints

- No wire protocol or persisted JSONL schema changes. Existing sessions and older daemons without `timingSamples` or `totalOutputSpeedDurationMs` gracefully fall back to existing cumulative `outputSpeed` behavior.
- Managed mode keeps its generation-window (`legacySpeed: true`) semantics consistent across `ComposerUsageStats`, `TokenUsagePanel`, and `TokenUsageTrend`.
- All new user-visible strings are added to every Web Shell locale catalog (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`).
- Existing `ComposerUsageStats` and `TokenUsagePanel` fixtures without `timingSamples` continue to render their exact legacy output.

## Verification Plan

- **Core unit tests**:
  - `request-dispatch.test.ts`, `loggingContentGenerator.test.ts`, `default.test.ts`, `dashscope.test.ts`, and `anthropic-fetch-dispatch.test.ts`: verify SDK retry dispatch resets `dispatchedAt` and `requestIssuedAtMs`, excludes backoff from `ttft_ms` and `TTFC`, preserves `sampling_ms` and `first_visible_offset_ms`, wires every provider client fetch boundary, and still isolates nested non-streaming and streaming calls.
  - `internalPromptIds.test.ts` & `uiTelemetry.test.ts`: verify `generation:*` and `compress-*` still count tokens/requests while staying out of `generation` timing and `timingSamples`.
- **Web Shell unit tests**:
  - `tokenUsageTotals.output-speed.test.ts`: active-model matching (`model(openai)`, `model::variant`), recent-10 windowing, subagent (`source`) exclusion, fallback to latest active main model, pure generation speed & session average breakdown, legacy fallback, and all 5 locale tooltip formats.
  - `ComposerUsageStats.test.tsx`, `TokenUsagePanel.output-speed.test.tsx`, & `managed-usage-stats.test.ts`: composer and hero parity on multi-model sessions with background agents, tooltip localization, `ManagedUsageTab` model forwarding, and backward compatibility when `timingSamples` are absent.
  - `StreamingStatus.test.tsx`: `thought` block counting, CJK token estimation, >125 t/s unthrottled rate, tool-wait exclusion from denominator, and back-to-back queued turn reset.
- **Browser verification & PR evidence**:
  - Run Playwright Chromium E2E against the built Web Shell bundle (`web-shell.composer-usage.spec.ts` plus before/after visual comparison screenshots covering multi-model recent speed + tooltip + synced right-panel hero + live streaming rate).
