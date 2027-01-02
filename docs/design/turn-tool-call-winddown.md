# Turn Tool-Call Budget Soft Warnings and Graceful Wind-Down

[中文](./turn-tool-call-winddown.zh-CN.md)

- **Status:** Draft
- **Scope:** `packages/core`, `packages/cli`, `packages/serve`

## Problem

When a turn approaches `model.maxToolCallsPerTurn` (default 1,000), the model receives no signal that its remaining tool-call budget is shrinking. In production session `8ce79b0f-c1ad-4a8a-b021-83658514a600`, the model spent 34 minutes investigating and was cut off at the 1,000th tool call with `TURN_TOOL_CALL_CAP` / `loop_detected` right as it started implementing. The interruption had two causes:

1. **No progress awareness:** During calls 800–999 the model had no remaining-budget reminder and kept exploring.
2. **No terminal buffer:** Crossing the cap immediately dropped the tool batch and failed the turn with `-32603` / `loop_detected`, giving the model no chance to summarize the 35 minutes of findings for the user.

## Goals

- Inject one short `<system-reminder>` on tool-result turns after the turn's cumulative tool calls cross soft budget thresholds, on both the Core `LlmClient` path and the ACP/daemon session path.
- Before ending at the cap, attempt one tool-free (`tools: []`, `toolConfig: undefined`) wind-down model request that asks for a concise text handoff summary.
- Keep the wind-down request non-retryable, non-fallback, non-compacting, tool-free, and guarded against tool attempts or empty text; any failure cleanly falls back to the existing Slice 1 `TURN_TOOL_CALL_CAP` / `loop_detected` error contract.
- On wind-down success, present the summary as the turn's final reply, keep the `TURN_TOOL_CALL_CAP` telemetry, and show a visible notice that the turn paused and a new instruction can continue.
- Preserve the Slice 1 contracts (`DEFAULT_CAP`/`EXPLICIT_CAP`, `toolCallSummary`, Web Shell quick recovery, `create_sub_session` reporting).

## Non-Goals

- Automatic retry or blind replay after a cap stop; `loop_detected` stays non-retryable.
- Changing `model.maxToolCallsPerTurn` semantics or exposing it in the settings dialog.
- Extending wind-down to subagents (`agent-core.ts`), Hosted Harness prepared-request recovery, or `packages/qwen` (see **Risk & Scope**).

## Design

### 1. Soft Budget Warnings (85% / 95%)

- `packages/core/src/services/turn-tool-call-cap.ts` adds `getTurnToolCallBudgetThresholds(limit)` using ratios **85%** and **95%** (`Math.floor(limit * ratio)`). Only thresholds with `0 < threshold < limit` are kept and duplicates are collapsed:
  - `limit = 1000` → `[850, 950]`; `limit = 10` → `[8, 9]`.
  - Tiny limits `2..5` yield one threshold (`[1]`..`[4]`); `limit = 1`, `<= 0`, or `Infinity` yields none, so a single call can never emit two warnings.
- `formatTurnToolCallBudgetWarning(used, limit)` renders a short `<system-reminder>` containing `used / limit`, remaining calls, and guidance to converge on the requested deliverable (implement or summarize) instead of further exploratory reads.
- `TurnToolCallBudgetWarnings` tracks delivered thresholds and committed thresholds:
  - Each threshold fires at most once per turn; thresholds crossed in one batch collapse into one reminder for the highest crossed threshold.
  - `TurnToolCallCap` calls `commit` on `Finished` and `rollback` on `Retry`, matching Slice 1's `committed` rollback semantics: a warning delivered for an uncommitted attempt rolls back with that attempt, while warnings for committed calls remain delivered.
  - `TurnToolCallCap.reset()` clears warning state.
- `TurnToolCallCap.takeBudgetWarning()` returns the reminder once per threshold when the turn has not exceeded the cap.
- **Core path:** `LlmClient.sendMessageStream` (`packages/core/src/core/client.ts`) delegates budget-reminder injection to `appendWarning` in the focused sibling module `packages/core/src/core/client-turn-tool-call-winddown.ts`. It calls `takeBudgetWarning()` while assembling a `SendMessageType.ToolResult` request that contains at least one `functionResponse`, and appends the reminder as the last part—after the function responses and existing memory reminder, preserving call/response pairing and prompt-cache prefix stability.
- **ACP path:** normal shared-loop tool-result rounds pass through `LlmClient` and receive the same injection. The ACP restore-question / direct `runToolCalls` path (`packages/cli/src/acp-integration/session/Session.ts`) delegates to `packages/cli/src/acp-integration/session/session-turn-tool-call-winddown.ts`, which tracks `TurnToolCallBudgetWarnings` and the pending reminder in a `WeakMap` keyed by the `DaemonToolLoopState` object; `recordDaemonToolCalls` notes the warning and the restore path inserts the pending reminder after `functionResponses` via `insertAfterFunctionResponses`. A fresh `DaemonToolLoopState` (`createDaemonToolLoopState`, including `resetToolLoopState`) starts with no warning state, matching the reset contract. Shared response-block helpers (`beginChannelDeliveryResponseBlock`, `appendChannelDeliveryResponseText`, `rewindChannelDeliveryResponseBlock`, `commitChannelDeliveryResponseBlock`) also live in that module so Session stays within the production file-size budget.

### 2. Graceful Wind-Down Turn

#### Trigger and eligibility

- The cap stop is recorded in `LlmClient` when `TurnToolCallCap.check(event)` trips on a `ToolCallRequest` (or an existing `LoopDetected` event arrives). The client closes the current response stream before starting a new request so the chat send lock is released.
- Wind-down is attempted only when:
  - the cap trip came from a `ToolCallRequest` with `loopType === TURN_TOOL_CALL_CAP`;
  - the signal is present and not aborted;
  - the request is not retry/goal/side-query restricted (`SendMessageType.Retry`, `SendMessageType.Goal`, `goalPermit`, `isConcurrentSideQuery` are excluded);
  - the request has context-window budget (checked inside `LlmChat`: not in the hard context tier and a finite positive context window);
  - this is not already a wind-down request (the wind-down request itself carries no tools and sets `turnToolCallWindDown`).
- The skipped batch still never executes: pending calls are dropped, the caller's call arrays are cleared for the wind-down round, and preparation/skipped tool UI is emitted as in Slice 1.

#### Tool-free request and constraints

- `LlmClient.runTurnToolCallCapWindDown(promptId, stop, signal, modelOverride)` is a reusable wrapper used by both the Core cap branch and ACP `Session`'s restore path; its implementation lives in `packages/core/src/core/client-turn-tool-call-winddown.ts`. It builds a user instruction from `formatTurnToolCallCapWindDownRequest(stop)` asking only for a concise text handoff summary (completed changes/verification, confirmed findings, remaining work/blockers/next steps) and forbidding tools.
- It issues one `Turn.run` with `turnToolCallWindDown: true`, `throwErrors: true`, `requestConfig: { tools: [], toolConfig: undefined }`.
- `LlmChat.sendMessageStream` (`packages/core/src/core/llm-chat.ts`) handles `turnToolCallWindDown` through the state/guard helpers in `packages/core/src/core/llm-chat-turn-tool-call-winddown.ts`:
  - Skips stalled-tool observation and compaction, forces compression `NOOP`, and rejects requests without context-window budget before pushing history.
  - Reuses `withoutTools()` (`tools: []`, `toolConfig: undefined`), passes `singleAttempt` (no stream-establishment retries), and rethrows the first error (no retry/model fallback/reactive compression).
  - Rejects tool attempts via `attemptsTool()`/XML tool-call guards, rejects empty visible text (including thoughts-only responses), suppresses partial streamed chunks, and emits one validated answer chunk plus a deferred finish chunk with usage metadata.
  - Rolls back the synthetic wind-down user turn (and any partial model entry) in `finally` if the request does not commit; `LlmClient` also restores the history length as a guard for non-`LlmChat` chats.
- The wind-down validator in `client-turn-tool-call-winddown.ts` (`run`) accepts only `Content`, `Thought`, `Citation`, and `Finished` events; requires non-whitespace `Content`; and treats tool requests, errors, cancellation, retry, fallback, or empty text as failure.

#### Success and fallback semantics

- **Success:** the summary events are replayed to the normal event stream (content is displayed/recorded; `Finished` sets finish reason/usage). `LlmClient` emits `LoopDetected` with all Slice 1 `LoopStopDetail` fields plus `turnToolCallCapWindDown: true`, keeps the `TURN_TOOL_CALL_CAP` telemetry logged when the cap tripped, ends the interaction as `ok`, and returns the turn normally. `LoopStopDetail.turnToolCallCapWindDown` is live-event-only and never persisted as a turn error.
- **Fallback:** if the wind-down is unavailable, throws, attempts tools, or produces no text, no summary events are emitted and `LlmClient` emits the original `LoopDetected` value unchanged, preserving the Slice 1 `loopReason`, `toolCallCount`, `toolCallLimit`, `toolCallSummary`, error code `loop_detected`, and `turn_result` error semantics.
- The graceful marker reuses the existing stop event so all consumers already stop before executing yielded tool calls, then treat the stop as a completed pause:
  - **ACP `Session`:** `#runSharedRound` treats a graceful `loop_detected` as a normal round result through `finishGracefulSharedRound` in `session-turn-tool-call-winddown.ts`: it clears `functionCalls`/`toolRequests` so the skipped batch never runs, emits a visible notice via `emitNotice` (`formatTurnToolCallCapWindDownNotice`), returns usage/response block with `stoppedOnItsOwn: false`, and lets the prompt finish with `stopReason: 'end_turn'`; `turn_result` is recorded as `completed` with the summary as `resultText` (never a `loop_detected` error, so Web Shell quick-recovery error cards and `isRetryableTurnErrorKind` are unaffected). The ACP restore path runs `runRestoreTurnToolCallCapWindDown` (same `LlmClient.runTurnToolCallCapWindDown` request) after `#preserveStoppedToolRun`, so skipped call/response pairs remain intact in history.
  - **TUI (Ink/OpenTUI):** the formatter renders the notice instead of the loop error; `mod-session` does not mark the mod turn failed; TUI skips mod error ending on graceful stops; tool scheduling stays halted by the existing `loopDetectedRef` gate.
  - **Headless CLI:** a graceful stop does not set the loop error state; it prints/writes the notice (TEXT stderr, JSON/STREAM_JSON system message `turn_tool_call_cap_winddown`), rewrites the round stop reason to `completed`, skips tool execution, and exits successfully with `is_error: false`, `terminal_reason: 'completed'`.
  - **Hosted Harness (normal local-client path):** a graceful stop is not converted to `HostedLoopDetectedError`; the summary text/parts become the turn output and skipped calls are not executed.

## Decisions & Trade-offs

- **85% / 95% thresholds with floor + dedupe:** mirrors the production example (`850 / 1000`, 150 remaining), gives two chances to converge, and keeps tiny caps (`1..5`) from firing two warnings at once.
- **Reuse the existing `LoopDetected` stop event with a live-only marker:** every surface already halts on it before running tool calls; a marker lets surfaces distinguish a successful paused summary from an error without adding parallel protocol variants.
- **Reuse the stalled-tool `StalledToolError` sentinel inside `LlmChat`:** it already provides single-attempt, no-fallback, no-compaction, chunk-suppression, tool-attempt, and empty-text guards; wind-down adds only a mode flag, history rollback, and finish-reason deferral.
- **Keep fallback byte-identical to Slice 1:** failures emit the exact same `LoopDetected` value and error payload, so existing recovery cards, telemetry, and tests stay valid.

## Risk & Scope

- **Subagent `agent-core.ts`:** subagents use `TurnToolCallCap` directly over their own `Turn` loop and still stop with `loop_detected` on cap; budget warnings and wind-down are not enabled there in this slice.
- **Hosted Harness prepared-request recovery:** the normal local-client path handles graceful stops, but the prepared-request recovery counter (`countPreparedHostedToolCall`) still reports error-only cap stops and does not issue a wind-down request.
- **`packages/qwen` parity:** `packages/qwen` does not yet implement `maxToolCallsPerTurn`; optional `turnToolCallCapWindDown` and soft-warning fields degrade cleanly for children that omit them.
- **Consecutive user turns:** after a cap-dropped model response, the wind-down instruction may follow the previous user/tool-result message directly; existing provider converters merge/handle consecutive user messages, and failed wind-downs roll the instruction back.

## Acceptance Criteria

1. With a finite positive cap, tool-result turns receive at most one `<system-reminder>` per crossed 85% / 95% threshold containing `used / limit` and remaining count, appended after `functionResponse` parts on both Core and ACP paths; thresholds dedupe on tiny caps (`1..5`) and never fire for `0`/`Infinity`; `TurnToolCallCap.reset()` and fresh `DaemonToolLoopState` clear warning state; provider retry rollback restores uncommitted warning state.
2. When a tool batch crosses the cap, the over-cap batch is skipped, one tool-free (`tools: []`, `toolConfig: undefined`) wind-down request is attempted only on eligible, non-aborted, non-retry/goal/side-query, context-budgeted requests, and it cannot retry, switch models, or compact.
3. Wind-down success displays/records the summary, emits `TURN_TOOL_CALL_CAP` telemetry plus `turnToolCallCapWindDown: true` on the stop event, shows the paused-with-summary notice, and ends as `end_turn` / `completed` across Core, ACP/Web Shell bridge, TUI, and headless paths; no skipped tool call executes.
4. Wind-down empty text, tool attempt (structured or XML), error, or missing context budget rolls back history and falls back to the exact Slice 1 `TURN_TOOL_CALL_CAP` / `loop_detected` error payload and `turn_result` error contract.
5. Slice 1 contracts (`DEFAULT_CAP`/`EXPLICIT_CAP`, `toolCallSummary`, Web Shell quick recovery buttons, `create_sub_session`) remain green; `npm run build`, `npm run typecheck`, targeted vitest suites, oxlint, eslint, and prettier checks pass.
