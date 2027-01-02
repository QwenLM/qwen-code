# Microcompaction Window Scaling, Locating Placeholders, and Compaction-Reread Thrashing Guard

[English](microcompaction-thrashing-guard.md) | [简体中文](microcompaction-thrashing-guard.zh-CN.md)

## Problem and motivation

In a long production session (`8ce79b0f-c1ad-4a8a-b021-83658514a600`) on a 1M-context model, three coupled behaviors formed a positive-feedback loop:

1. **Fixed 500K-char size threshold regardless of context window.** `DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD` was fixed at `500_000` chars (~125K tokens), clearing oldest tool outputs down to `250_000` chars (`keepRecent = 5`). On a 1M-context model, size-based microcompaction fired at only 20%–28% context utilization (11 times in a single turn, clearing 903 tool results), repeatedly invalidating the provider prompt cache.
2. **Opaque cleared placeholders for `read_file`.** Evicted `read_file` results were replaced with a bare `[Old tool result content cleared]`, while `disarmFileReadCacheAfterEviction` properly disarmed the unchanged-file shortcut. Without any clue about which file or line range had been cleared, the model immediately re-read the same files (669 post-eviction duplicate reads out of 759 `read_file` calls; one file was read 161 times in a single turn).
3. **No soft convergence cue for compaction-driven re-read thrashing.** Existing hard stall detection (`StalledToolGuard`) resets whenever any call in a parallel batch introduces a few new lines or a shifted slice offset, so the read → compact → amnesia → re-read loop ran unchecked.

## Design

### 1. Context-window-scaled default size threshold

Keep `DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD = 500_000` unchanged as the baseline for all models up to `DEFAULT_TOOL_RESULTS_SCALING_BASE_TOKENS = 262_144` (256K tokens). Introduce a pure helper `resolveDefaultToolResultsTotalCharsThreshold(contextWindowTokens?)` in `packages/core/src/config/clearContextDefaults.ts`:

- When `contextWindowTokens` is omitted, non-finite, or `<= 262_144`: returns `500_000` (preserves exact behavior for 128K/200K/256K models and existing tests).
- When `contextWindowTokens > 262_144`: scales linearly as `round(500_000 * contextWindowTokens / 262_144)` and caps at `MAX_DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD = 2_000_000`:
  - 512K (`524_288`) → `1_000_000` chars (~250K tokens vs. ~446K auto-compaction).
  - 1M decimal (`1_000_000`) → `1_907_349` chars (~477K tokens vs. 850K auto-compaction).
  - 1M binary (`1_048_576`) and larger → `2_000_000` chars (~500K tokens vs. 891K+ auto-compaction).

Respect explicit configuration without exception:

- `Config` records whether `params.clearContextOnIdle?.toolResultsTotalCharsThreshold` was explicitly set via `hasExplicitToolResultsTotalCharsThreshold()`, while `getClearContextOnIdle()` retains its existing return shape.
- When the user explicitly configured `toolResultsTotalCharsThreshold` (including `500_000`, custom values, or `-1`) or disabled idle cleanup with `toolResultsThresholdMinutes < 0`, that setting is honored verbatim and never scaled.
- Pre-send microcompaction (`CompactionRereadGuardRegistry.runBeforeSend()`, invoked by `LlmClient`) passes the active model's effective context window via `MicrocompactOptions.contextWindowTokens`, honoring `modelOverride`, positive `contentGeneratorConfig.contextWindowSize`, `tokenLimit()` (after stripping any runtime snapshot prefix), and clamping by `config.autoCompactTokenLimit` when set so microcompaction always stays ahead of full auto-compaction.

### 2. Compact locating placeholders for cleared `read_file` results

When automatic microcompaction (`idle`, `size`, or `force`) clears a `read_file` result (direct or bridged through `tool_call`) and can unambiguously resolve a single `file_path` from the matching `functionCall.id`, replace the bare message with a single-line locating placeholder:

- `[Old tool result content cleared: read_file <basename> (lines X-Y)]` when a line range is recovered from the `Showing lines X-Y of ... total lines.` output header or, as fallback on an unambiguous single call, from `offset`/`limit` (or `pages` for PDFs).
- `[Old tool result content cleared: read_file <basename>]` when no range is present.
- Fall back to the legacy bare `[Old tool result content cleared]` whenever `id` or `file_path` cannot be resolved, when a reused `id` maps to multiple paths (fail closed), or for all non-`read_file` tools.

Backward compatibility and invariants:

- Export `MICROCOMPACT_CLEARED_PREFIX` and `isClearedToolResultPlaceholder(text)`, accepting both the bare constant and strictly validated single-line, length-bounded locating placeholders (no `\r`/`\n`/`\t`, no embedded `]`, non-empty detail).
- `isAlreadyCleared(part)` recognizes `isClearedToolResultPlaceholder(output)` so locating placeholders count as `0` chars on subsequent passes and are never re-cleared.
- `collectMicrocompactionEdits` already persists non-default `replacementText`, and `replayMicrocompactionEdits` now accepts `isClearedToolResultPlaceholder(edit.replacementText)` alongside `isPrunedToolResultPlaceholder`, preserving locating placeholders across session resume and restart recovery while still rejecting tampered multiline payloads.
- Automatic clearing keeps existing `tokensSaved` accounting (`beforeTokens`) rather than subtracting placeholder length, preventing negative or zero-short-circuit anomalies on tiny outputs.

### 3. Turn-scoped compaction-reread thrashing soft reminder

Add `CompactionRereadGuard` and `CompactionRereadGuardRegistry` (`packages/core/src/core/compaction-reread-guard.ts`), owned per `prompt_id` by `LlmClient` (bounded FIFO map of 32 entries, matching the lifecycle of `toolCallCaps`):

- Records each size-based microcompaction (`triggerReason === 'size' && toolsCleared > 0`) and its `evictedReadPaths` within the current turn.
- On each `SendMessageType.ToolResult` send (via `runToolResultCheckpoint()` right after size-based microcompaction), inspects successful `functionResponse` parts against committed `model` `functionCall` history (O(1) early exit when no paths have been evicted yet):
  - Successful `edit` or `write_file` on a tracked path resets thrash tracking for that path so post-edit verification reads are not flagged.
  - Successful `read_file` (direct or bridged) on a path previously evicted in the same turn increments its post-eviction re-read counter.
  - Reused call IDs pointing to different paths fail closed and are ignored.
- Trigger policy:
  - Requires `sizeMicrocompactionCount >= 2` and a path touched in the current batch reaching `>= 4` post-eviction re-reads.
  - Enforces a cooldown of `4` additional re-reads per path and a hard cap of `2` reminders per turn, merging multiple thrashing paths from one batch into a single reminder.
- Delivery and lifecycle:
  - Appended after `functionResponse` parts as `{ text: wrapSystemReminder(body) }` (matching `autoMemoryRecallPart`, preserving `functionCall`/`functionResponse` pairing for Gemini, OpenAI, and Anthropic transports).
  - Pure soft guidance: never aborts the turn and does not alter `StalledToolGuard` or `TurnToolCallCap`.
  - Reset on every interaction start (`UserQuery`, `Retry`, `Cron`, `Notification`, `Teammate`, `Goal`), cleaned up when the turn finishes without pending tool calls or aborts, and cleared on `ChatCompressed` (`COMPRESSED`), `tryCompressChat`, `tryCompressChatFast`, `resetChat`, and session switch in `initialize`.

## Scope and parity

- **Shared runtime coverage:** Both interactive/headless CLI and ACP (`packages/cli/src/acp-integration/session/Session.ts` via `runModelRound` → `LlmClient.sendMessageStream`) share `LlmClient`, so all three improvements take effect across CLI, TUI, headless, and `qwen serve` daemon sessions without modifying `Session.ts`.
- **New `packages/qwen` child:** Uses the upstream synced Harness runtime and does not implement 0.x `LlmClient` / `clearContextOnIdle` microcompaction; no counterpart changes apply.
- **Explicit non-goals:** No new user settings schema entries, no changes to telemetry schemas, `TurnToolCallCap`, `StalledToolGuard`, or provider HTTP adapters.

## Verification

- Unit tests for threshold scaling, explicit override preservation, locating placeholder formatting/sanitization/idempotency, and transcript edit collect/replay round-trips (`microcompact.window-placeholder.test.ts`).
- Unit tests for `CompactionRereadGuard` trigger thresholds, bridged calls, batch merging, cooldown/cap, edit-progress reset, error/ambiguous-id handling (`compaction-reread-guard.test.ts`).
- Integration unit tests on `LlmClient.sendMessageStream` covering 1M scaling, explicit thresholds, `autoCompactTokenLimit` clamping, `modelOverride` window selection, trailing `<system-reminder>` placement after `functionResponse`, and cross-turn reset (`client.microcompaction-thrashing.test.ts`).
- Full workspace build, typecheck, lint, and affected test suites in `packages/core`.
