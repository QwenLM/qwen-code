# Automatic Compaction on Provider Repetitive Tool-Call Rejections

[English](2026-12-15-repetitive-tool-calls-auto-compaction.md) | [简体中文](2026-12-15-repetitive-tool-calls-auto-compaction.zh-CN.md)

- **Status**: Implemented
- **Date**: 2026-12-15
- **Issue**: [#20673](https://github.com/QwenLM/qwen-code/issues/20673)
- **Related**: [#5019](https://github.com/QwenLM/qwen-code/issues/5019), [#18317](https://github.com/QwenLM/qwen-code/pull/18317), [#21214](https://github.com/QwenLM/qwen-code/issues/21214)

## Problem statement

Some model providers (such as DashScope) enforce a server-side guard that rejects requests with `Repetitive tool calls detected in the conversation history` when the conversation repeats the same tool call across rounds, even when total tokens are far below the auto-compaction threshold.

After a polling loop finishes (for example checking job status as `queued` -> `running` -> `done`), the rejected tool-call sequence stays in session history. Subsequent user prompts fail even without issuing any new tool calls. While #18317 added an actionable hint recommending `/compress`, the compaction side-query (`ChatCompressionService.compress`) re-posts the same history and can itself be rejected by the same server-side guard.

## Goals

- Automatically attempt one reactive session compaction when a provider rejects a model request with a repetitive-tool-calls error, even below the normal token threshold.
- Trigger strictly on provider errors matched by `isRepetitiveToolCallsError` (never on quoted text in prompts/responses, repeated successful tool calls, or unrelated API errors).
- Locally fold completed tool call/result pairs in a working copy before summarization so the compaction request does not re-trigger the same provider guard while preserving state changes, errors, the latest result, and the pending user request, leaving the original transcript intact.
- Apply a valid summary atomically and retry only the pending model request at most once when safe, respecting cancellation and existing approvals without replaying completed tool calls.
- Prevent recursive recovery from summary failures, subsequent retries, or background notifications against the same unrecovered history; stop with actionable guidance while preserving the session for manual recovery.
- Surface the recovery status in CLI (interactive Ink, OpenTUI, and headless) and daemon/ACP clients.

## Scope boundaries

- **In scope**:
  - Provider error detection reusing `isRepetitiveToolCallsError` in `packages/core/src/utils/errorParsing.ts`.
  - Pure working-copy folding of completed tool call/result pairs in `packages/core/src/services/compactionInputSlimming.ts`.
  - Compaction service support (`repetitiveToolCalls` option, skipping cache-sharing and retained tail, allowing valid summaries on short histories, and one-shot folded retry on manual/proactive cold-compression rejections) in `packages/core/src/services/chatCompressionService.ts`.
  - One-shot reactive compaction and anti-recursion latch in `packages/core/src/core/llm-chat.ts`.
  - `CompactionTriggerReason` extension (`'repetitive_tool_calls'`) in `packages/core/src/core/turn.ts` and recovery status display across CLI and ACP/daemon clients.
- **Out of scope**:
  - Removing or changing client-side loop detection policies.
  - Modifying provider-side thresholds or rewriting stored session history without summarization.
  - Automatic multi-attempt compaction loops or re-executing completed tools.

## Proposed solution

### 1. Provider-error classification

Add `getRepetitiveToolCallsErrorInfo(error)` in `packages/core/src/utils/errorParsing.ts` backed by the existing `isRepetitiveToolCallsError(message)` matcher. It walks the `.cause` chain (bounded to 5 hops) and, at each level, tests every message field an error can carry — `message`, `error.message`, `response.data`, and `response.data.error.message` — instead of stopping at the first non-empty one, so a generic top-level message such as `Request failed with status code 400` cannot hide the rejection in a nested provider payload. It also extracts any HTTP status along the chain. In `LlmChat.sendMessageStream`, the reactive path consults this helper only on provider errors (excluding aborts, `LlmRequestPreparationError`, `InvalidStreamError`, and local tool-argument stalls).

### 2. Working-copy folding before summarization

Add `foldCompletedToolCallsForCompaction(history)` in `packages/core/src/services/compactionInputSlimming.ts`, invoked via `SlimOptions.foldCompletedToolCalls`:

- Operates strictly on a working copy; never mutates `LlmChat.history` or the JSONL transcript.
- Pairs completed `functionCall` parts in `model` entries with their matching `functionResponse` parts in subsequent `user` entries (matching by `id` when present, or FIFO by `name` for id-less calls). Unpaired calls/responses are left untouched.
- Replaces completed call/result pairs in the working copy with plain-text summaries so no repeated `functionCall` turns remain in the summarization request.
- Within each contiguous tool-execution segment, emits calls and model narration in execution order and collapses only adjacent calls sharing the same canonical `(name, stableArgs)` signature:
  - Collapses consecutive identical non-error outputs into indexed ranges (for example `#1-#2: queued`).
  - Preserves every state transition (for example `queued` -> `running` -> `done`), every error result, and explicitly labels the latest result of a signature (`(latest)`).
  - Keeps two segments that end on different results distinguishable: writes of `A -> B -> A` never fold into the same text as `A -> A -> B`.
  - Preserves any non-tool text and leaves pending user requests untouched.
- Merges adjacent same-role entries in the working copy so role alternation stays valid for every provider.

### 3. Compaction service behavior

Extend `CompressOptions` (`chatCompressionService.ts`) and `TryCompressOptions` (`llm-chat.ts`) with `repetitiveToolCalls?: boolean` (and `sourceHistory?: Content[]` for excluding an already-pushed pending plain user turn before summarization without mutating `this.history`):

- Sets `triggerReason = 'repetitive_tool_calls'`.
- Skips prompt-cache sharing (`canShareCache = false`) because the warmed prefix contains the exact rejected tool-call sequence.
- Skips `findRetainedCompactionTail` so no raw repeated tool call survives in post-compact history, and strips any trailing orphan `functionCall` from `historyForCompose`.
- Enables `foldCompletedToolCalls: true` on the cold input and `reduceColdInput`, and marks `coldInputReduced = true` when calls were folded so token accounting uses the visible-history delta.
- Allows a valid summary even when `newTokenCount > originalHistoryTokenCount` on short polling histories, as long as `newTokenCount < budgetWindow`.
- In `runColdCompression`'s catch block, if a non-reactive compaction (such as manual `/compress`) is itself rejected with a provider repetitive-tool-calls error before folding has run, folds completed tool calls once and retries the cold side-query once.

### 4. Atomic application, safe one-shot retry, and anti-recursion latch

Size the complete retry history, including the preserved user turn and recovery reminder, before publishing the prepared summary, invoking `PostCompact` or invalidating a pending memory extraction. Add the portion of the provider's prompt count outside the original visible history (such as system instructions and tool definitions) to the complete retry history estimate. Reject a retry that leaves no output space. When sizing the output, keep the larger of the final history estimate and the first prompt adjusted by the compaction delta. A lower provider count for the previous request cannot reduce this floor. Account for any restored startup context before clamping the output once.

In `LlmChat.sendMessageStream` (`packages/core/src/core/llm-chat.ts`):

- When a provider repetitive-tool-calls error is caught:
  - Guard conditions: `!exactRoute`, `!reactiveCompressionAttempted`, `!self.repetitiveToolCallsRecoveryBlocked`, `!params.config?.abortSignal?.aborted`, and no output/tool calls already delivered on this attempt (`!streamYieldedContentChunk && !streamYieldedFunctionCall && transportContinuationText.trim().length === 0`).
  - Pass targeted `customInstructions` (`REPETITIVE_TOOL_CALLS_SUMMARY_INSTRUCTIONS`) to the summarization side-query so the summary explicitly records the original user goal, latest completed tool results, and the repeated tool-call pattern or remaining blocker.
  - If `currentUserContent` is a plain user request (no `functionResponse` parts) at the tail of `self.history`, pass `sourceHistory` excluding it so the prior history is summarized while a shallow copy of `currentUserContent` (preserving prompt metadata) is kept after `[summary, ack]` with an independent `<system-reminder>` (`REPETITIVE_TOOL_CALLS_RECOVERY_REMINDER`) explaining the provider rejection and instructing the model not to repeat the stalled pattern.
  - If `currentUserContent` carries a `functionResponse`, summarize the full history including that completed tool result; after atomic commit, preserve any non-tool parts from `currentUserContent` and append the same `<system-reminder>` to the trailing user message (or append a continuation turn plus the reminder when the compacted history ends with `role: 'model'`) so every provider receives a valid user-ending retry request with explicit recovery guidance and without replaying completed tools.
  - Emit `StreamEventType.COMPRESSED` (bridged to `LlmEventType.ChatCompressed`) and `StreamEventType.RETRY`, then retry only the pending model request once.
- Mid-stream narration skip and deferred one-shot pre-send compaction (`pendingRepetitiveToolCallsCompaction` on `LlmChat`, #23738):
  - When a provider rejects mid-stream after narration text has already streamed (`!safeRepetitiveRetry`) with no delivered tool calls (`!streamYieldedFunctionCall`), keep the in-place retry gate strict so visible narration is not duplicated, and arm `pendingRepetitiveToolCallsCompaction = true` when `!exactRoute`, `!self.repetitiveToolCallsRecoveryBlocked`, `!reactiveCompressionAttempted`, and the send did not already compact for `stalled_tool_calls` or `repetitive_tool_calls`.
  - On the next non-`exactRoute` send (before `userContent` is pushed and before any output streams), consume the flag and force one pre-send compaction with `stalledTools: true` (so the working copy folds completed tool calls without appending a duplicate synthetic continuation turn) and `REPETITIVE_TOOL_CALLS_SUMMARY_INSTRUCTIONS`, setting `compressionInfo.triggerReason = 'repetitive_tool_calls'`.
  - Append `REPETITIVE_TOOL_CALLS_RECOVERY_REMINDER` (deduplicated) onto `userContent`; when `userContent` carries `functionResponse` parts, drop those folded tool responses and keep any non-tool parts (or `REPETITIVE_TOOL_CALLS_CONTINUATION_PROMPT`) alongside the reminder so no orphaned tool responses or consecutive `user` turns are produced. Validate the compressed prompt against the main model window before committing/recording, without counting failures against `hardRescueFailureCount`.
  - Cleared on any committed `COMPRESSED` result (including manual `/compress`), on `clearHistory()`, or on a successful model turn; preserved across `exactRoute` sends and plain `setHistory(...)` calls. If deferred compaction fails, NOOPs, is blocked by `PreCompact`, or inflates past the window, or if the post-compaction send is rejected again for repetitive tool calls, latch `repetitiveToolCallsRecoveryBlocked = true` without re-arming the pending flag.
- Anti-recursion latch (`repetitiveToolCallsRecoveryBlocked` on `LlmChat`):
  - Set to `true` whenever reactive repetitive-tool-calls compaction fails/NOOPs/throws OR when the single post-compaction retry is rejected again with a repetitive-tool-calls error.
  - Prevents retries or subsequent background notifications against the same unrecovered history from triggering repeated compaction loops.
  - Cleared when a model turn completes successfully, when `clearHistory()` runs, or when history is explicitly replaced by a non-reactive compaction or `setHistory(...)`.
- On failure or repeated rejection:
  - Preserve `self.history` intact (when compaction failed) and wrap the error with actionable recovery context while keeping the `Repetitive tool calls detected in the conversation history` phrase and HTTP status intact so `parseAndFormatApiError` and ACP `repetitive_tool_calls` error classification append `REPETITIVE_TOOL_CALLS_HINT` once without double-wrapping.

### 5. Recovery status in CLI and daemon clients

Add `'repetitive_tool_calls'` to `CompactionTriggerReason` (`packages/core/src/core/turn.ts`) and surface a clear recovery notice across:

- Interactive Ink CLI: `packages/cli/src/ui/hooks/use-llm-stream.ts` (`handleChatCompressionEvent`).
- Interactive OpenTUI CLI: `packages/cli/src/ui/opentui/event-adapter.ts` (`chat_compressed`).
- ACP / daemon clients: `packages/cli/src/acp-integration/session/session-display-formatting.ts` (`formatCompressionDiagnostic`, emitted by `Session.ts` on `LlmEventType.ChatCompressed`).
- Headless CLI: `packages/cli/src/nonInteractiveCli.ts` (stderr notice in text mode) and `packages/cli/src/nonInteractive/io/BaseJsonOutputAdapter.ts` (`chat_compressed` system message for `repetitive_tool_calls`).

## Design decisions and rationale

- **Reuse the reactive compaction pipeline in `LlmChat` + `ChatCompressionService`** rather than adding a parallel recovery loop: keeps locking, cancellation, PreCompact/PostCompact hooks, JSONL recording, token-count provenance, and event bridging consistent with context-overflow and HTTP 413 recovery.
- **Fold all completed call/result pairs in the working copy, in execution order, collapsing only adjacent duplicates** rather than grouping a whole segment by signature: handles both consecutive polling loops (`get_status` x N) and interleaved loops (`get_status` + `sleep` x N), guarantees zero `functionCall` turns remain in the summarization request, and keeps the ordering that decides a segment's final state.
- **Relax the token-inflation guard only on `repetitiveToolCalls` (still bounded by the summarization window and by the main model's own window)**: short polling histories can legitimately be smaller in raw tokens than a structured `<state_snapshot>`; rejecting them would defeat recovery below the token threshold. A distinct compaction model can have a much larger window than the main model, so the main window bounds the committed summary too.
- **Per-chat latch cleared on model success, a committed compaction, or explicit history reset**: prevents background notifications or retries that append another user turn onto the same unrecovered history from looping endlessly. A plain `setHistory` replacement does not clear it, because microcompaction and hosted turn hydration take that path without removing the rejected call sequence.

## Constraints and risks

- **Provider wording dependency**: Detection still relies on `isRepetitiveToolCallsError`, which matches DashScope's wording. If a provider changes wording, recovery does not trigger and the raw error surfaces unchanged.
- **Short-history summary quality**: Because the folded working copy replaces raw tool calls with text, the summary model must follow the `<state_snapshot>` format accurately; existing empty-summary and truncation guards prevent invalid summaries from replacing history.
- **Trade-off on folding granularity**: Folding all completed tool calls in the working copy removes structured tool-call framing from the summarizer input only (never from the live transcript), which buys immunity against both adjacent and interleaved provider repetition guards. Collapsing only adjacent runs costs more summarizer input on interleaved loops than segment-wide signature grouping, but segment-wide grouping made two histories with different final results fold into identical text, so execution order wins.

## Validation plan and acceptance criteria

1. **Folding unit tests** (`compactionInputSlimming.test.ts`):
   - Repeated completed calls with changing outputs (`queued`, `running`, `done`), errors, and latest result fold cleanly with zero remaining `functionCall`/`functionResponse` parts while preserving changes, errors, latest result, and pending user request and leaving the input array unmutated.
2. **Compaction service tests** (`chatCompressionService.test.ts`):
   - `repetitiveToolCalls: true` skips cache-sharing, skips retained tail, folds completed calls before sending the summary request, succeeds even below token threshold / on short histories where summary tokens exceed raw polling tokens, and manual `/compress` recovers via one folded retry when the summarizer itself is rejected with `Repetitive tool calls detected`.
3. **Reactive recovery & synthetic regression test** (`llm-chat.test.ts`):
   - Mock provider requests `get_status({"job":"demo"})` repeatedly with `queued`, `running`, and `done`; rejects requests containing the repeated sequence including unfolded summarization requests; follow-up asking for the latest status recovers, reports `done`, and never replays a completed tool call.
   - Quoting the error message in a prompt, repeating successful tool calls, or unrelated 400/500 errors do not trigger compaction.
   - Cancellation during compaction aborts cleanly without mutating history.
   - Failure, PreCompact hook block, or repeated provider rejection after compaction stops with actionable guidance, preserves the session, and blocks recursive recovery on follow-up retries or background notifications until a successful turn or manual `/compress` / `/clear`.
4. **CLI and daemon status tests**:
   - Verify recovery notice formatting in `session-display-formatting.test.ts`, `use-llm-stream` / `event-adapter` tests, and `BaseJsonOutputAdapter` / `nonInteractiveCli` tests.
5. **Build and typecheck**:
   - `npm run build && npm run typecheck` and targeted vitest suites in `packages/core` and `packages/cli`.
