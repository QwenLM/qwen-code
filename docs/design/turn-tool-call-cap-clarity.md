# Per-Turn Tool-Call Cap Attribution, Diagnostic Summary, and Web Shell Quick Recovery

[中文](./turn-tool-call-cap-clarity.zh-CN.md)

- **Status:** Draft
- **Scope:** `packages/core`, `packages/sdk-protocol`, `packages/acp-bridge`, `packages/cli`, `packages/serve`, `packages/web-shell`

## Problem

When `model.maxToolCallsPerTurn` is unset, `Config` falls back to `DEFAULT_MAX_TOOL_CALLS_PER_TURN = 1000`, and `model.maxToolCallsPerTurn` is hidden from the settings dialog (`showInDialog: false`). However, `TurnToolCallCap` and the ACP daemon loop guard (`recordDaemonToolCalls`) previously reported `LoopReason.EXPLICIT_CAP` whenever the cap triggered—even when the user had never configured the setting.

In production (observed in session `8ce79b0f-c1ad-4a8a-b021-83658514a600`), this caused four compounding failures:

1. **Misattribution:** CLI and Web Shell told users who never touched `model.maxToolCallsPerTurn` that the turn hit "the limit set by `model.maxToolCallsPerTurn`" and advised raising it in settings—where the option does not appear in the dialog, and raising the limit would be harmful when the model is spinning on redundant reads.
2. **Missing diagnostic signal:** Neither end users nor parent sessions (`create_sub_session`) could distinguish genuine large-task progress from read-only spinning (for example, `read_file` repeated 161 times on one file with 0 writes).
3. **Opaque parent-session reporting:** Sub-session failures surfaced generic text (`sub-session dispatch failed: Tool-call loop protection stopped this turn...`), stripping the actual cap reason and tool distribution from `turn_result` and parent notifications.
4. **No safe recovery shortcut in Web Shell:** `loop_detected` stays non-retryable (`isRetryableTurnErrorKind`), because blindly replaying the original prompt often reproduces the same cap stop, leaving users without a one-click way to pivot to a convergent follow-up or a progress summary.

## Goals

- Accurately distinguish the built-in default safety cap (`default_cap`) from a user-configured `model.maxToolCallsPerTurn` (`explicit_cap`) across Core, ACP `Session`, Hosted Harness, CLI, and Web Shell.
- Collect a lightweight, deterministic one-line diagnostic summary (`toolCallSummary`) for every `turn_tool_call_cap` stop without adding nested protocol structures or leaking file paths to remote telemetry.
- Propagate `loopReason: 'default_cap'` and `toolCallSummary` end-to-end through `LoopStopDetail`, ACP `RequestError.data`, `acp-bridge` `turn_error`, `sdk-protocol` (`DaemonTurnErrorData` / `DaemonLoopStop`), `turn_result`, and `create_sub_session` parent reporting.
- Fix CLI and Web Shell localized copy (all six Web Shell locales) and add two safe composer-fill recovery actions (**Continue implementation** and **Summarize progress**) on interactive Web Shell `turn_tool_call_cap` error cards without bloating the static HTML export bundle.

## Non-Goals

- Budget warnings (for example, an 85% soft warning) or automatic wind-down turns (tracked in a separate follow-up slice).
- Microcompaction, context clearing, or LLM transport changes.
- Making `loop_detected` blindly retryable via `isRetryableTurnErrorKind`.
- Exposing `model.maxToolCallsPerTurn` in the interactive settings dialog.

## Design

### 1. Explicit vs. Default Cap Attribution

- `Config` (`packages/core/src/config/config.ts`) records `maxToolCallsPerTurnExplicit = params.maxToolCallsPerTurn !== undefined && params.maxToolCallsPerTurn !== null` and exposes `isMaxToolCallsPerTurnExplicit(): boolean`.
- `LoopReason` (`packages/core/src/telemetry/types.ts`) adds `DEFAULT_CAP = 'default_cap'`.
- `resolveTurnToolCallCapReason(config, limit)` (`packages/core/src/services/turn-tool-call-cap.ts`) returns `LoopReason.EXPLICIT_CAP` when `config.isMaxToolCallsPerTurnExplicit()` is `true` (falling back to `limit !== DEFAULT_MAX_TOOL_CALLS_PER_TURN` only for partial unit-test mocks that omit the method), and `LoopReason.DEFAULT_CAP` otherwise.
- `TurnToolCallCap` (used by `client.ts`, `agent-core.ts`, and `hosted-turn-tool-call-cap.ts`) and ACP `Session.ts` (`recordDaemonToolCalls`) both use `resolveTurnToolCallCapReason`.

### 2. Lightweight Diagnostic Summary (`toolCallSummary`)

- `LoopStopDetail` adds an optional flat field: `toolCallSummary?: string`.
- `TurnToolCallStats` (`packages/core/src/services/turn-tool-call-cap.ts`) tracks per-turn counts with negligible overhead:
  - Per-tool invocation counts (top 2 tools sorted by count descending, tie-broken alphabetically).
  - Write tool count (`edit` and `write_file`).
  - Per-path `read_file` counts (read from `file_path`, `absolute_path`, or `path`, capped to 2,048 distinct tracked keys); only the highest repeated path with count `>= 3` is surfaced, formatted with its sanitized basename (no full directory paths).
- Output is a compact, locale-neutral single line, for example:
  `read_file ×759, grep_search ×217, 0 writes, repeated read: autofix-pr.ts ×161`
- `TurnToolCallCap` tracks `committedStats` and `attemptStats` alongside `committed` and `attempt` counts so retries (`LlmEventType.Retry`) discard failed attempt stats without polluting the summary.
- **Privacy boundary:** `toolCallSummary` is NOT sent in remote `LoopDetectedEvent` telemetry/RUM attributes because it may contain a file basename; telemetry continues to send only `loop_reason` (now distinguishing `default_cap` vs. `explicit_cap`), `tool_call_count`, and `tool_call_limit`.

### 3. End-to-End Propagation and Parent-Session Reporting

| Layer                                                                          | Change                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/sdk-protocol`                                                        | Add `toolCallSummary?: string` to `DaemonTurnErrorData` and `DaemonLoopStop`; parse it in `parseDaemonLoopStop`.                                                                                                                                                                                                                            |
| `packages/acp-bridge`                                                          | Extract `toolCallSummary` from JSON-RPC error `data` and publish it on `turn_error` events.                                                                                                                                                                                                                                                 |
| `packages/cli` (`Session.ts`)                                                  | Track `TurnToolCallStats` on `DaemonToolLoopState`, emit `DEFAULT_CAP`/`EXPLICIT_CAP` + `toolCallSummary` in `RequestError.data`, and format `TURN_TOOL_CALL_CAP` error messages via `formatLoopDetectedMessage` so persisted `turn_result` and bridge turn status retain full context.                                                     |
| `packages/serve` (`hosted-turn-tool-call-cap.ts`, `observation-routes.ts`)     | Format `default_cap` vs. `explicit_cap` + `toolCallSummary` in `hostedLoopStopMessage`, and propagate `toolCallSummary` in Hosted Harness `turn_error` event envelopes.                                                                                                                                                                     |
| `packages/serve` (`create-sub-session.ts`, `create-sub-session-turn-error.ts`) | Format structured `turn_tool_call_cap` stops from both `turn_error` events and rejected `sendPrompt` promises (`turnOutcome` / `turnError`) into a concise, actionable message naming the stop reason, `toolCallSummary`, and that the sub-session remains open for follow-up—without wrapping cap stops as `sub-session dispatch failed:`. |

### 4. CLI Copy, Web Shell Localization, and Quick Recovery Actions

- **CLI (`packages/cli/src/utils/loop-detected-message.ts`):**
  - `default_cap`: reports the default per-turn safety limit (`N tool calls`), shows `Tool calls: <summary>.` when present, and suggests continuing with a follow-up instruction or setting `model.maxToolCallsPerTurn` in `settings.json` (0 disables it).
  - `explicit_cap`: reports `model.maxToolCallsPerTurn` (`N`), shows `Tool calls: <summary>.` when present, and points explicitly to `settings.json`.
- **Web Shell (`localizedMessages.ts`, `transcriptToMessages.ts`, `managed-session-messages.ts`, all 6 locales `en` / `zh-CN` / `zh-TW` / `ja` / `ru` / `ar`):**
  - `default_cap` renders `error.loopDetected.defaultCap` (explaining the default safety limit and suggesting a follow-up or summary, without misleadingly sending users to the settings dialog).
  - `explicit_cap` renders `error.loopDetected.explicitCap` (explicitly naming `settings.json` for `model.maxToolCallsPerTurn`).
  - When `toolCallSummary` is present, appends a localized summary line (`error.loopDetected.toolCallSummary`) on a new line inside the error message so both visual rendering and the existing Copy button include it.
  - Preserves `loop` metadata in `DaemonSystemMessage.data` (both daemon transcript and Managed transcript adapters) while keeping `isRetryableTurnErrorKind('loop_detected') === false`.
- **Quick Recovery Actions (`SystemMessage.tsx`, `MessageItem.tsx`, `MessageList.tsx`, `DaemonTranscriptViewport.tsx`, `ChatSurface.tsx`, `App.tsx`):**
  - On interactive `turn_tool_call_cap` error cards (when `onInsertPrompt` is available and not in read-only, historical, write-blocked, or HTML export views), render two compact shared `<Button>` controls:
    1. **Continue implementation** (`variant="outline"`): inserts a convergent continuation prompt into the composer and focuses it.
    2. **Summarize progress** (`variant="ghost"`): inserts a read-free progress-summary prompt into the composer and focuses it.
  - **HTML export budget protection:** Interactive button JSX is gated inline behind `typeof __QWEN_HTML_EXPORT__ === 'undefined' && import.meta.env.MODE !== 'transcript'`, and the four interactive button/prompt i18n keys are gated behind `import.meta.env.MODE === 'transcript'` across EN/ZH-CN/ZH-TW/JA/RU (and placed in `ar-interactive.ts` for Arabic) so they add zero bytes to the static document export bundle. Only the transcript-visible `defaultCap` / `toolCallSummary` / `explicitCap` copy enters the exported renderer, tracked in `packages/web-templates/src/export-html/build.mjs`.

## Decisions & Trade-offs

- **Insert-and-focus instead of auto-send for quick recovery buttons:** Inserting the recovery prompt into the composer and focusing it matches Web Shell's established safe pattern (`LocalFilesPanel`, `FollowupSuggestions`, `WelcomeSuggestions`, `DataResultCard`) and lets users inspect, refine, or switch models before submitting.
- **Basename-only summary, excluded from remote telemetry:** Including only the file basename gives users and parent sessions immediate visibility into read-spinning while avoiding full-path disclosure and keeping remote RUM telemetry free of workspace filenames.
- **Keep `loop_detected` non-retryable:** Replaying the identical original prompt after hitting 1,000 tool calls typically repeats the same runaway behavior; targeted follow-up prompts are strictly safer.

## Risk & Scope

- **`packages/qwen` parity:** `packages/qwen` (the new ACP child) does not yet implement `maxToolCallsPerTurn` or `turn_tool_call_cap`. Because `loopReason: 'default_cap'` and `toolCallSummary` are optional additive fields, the daemon, `acp-bridge`, and Web Shell degrade cleanly when a child omits them. Any future `turn_tool_call_cap` implementation in `packages/qwen` should adopt the same `default_cap` / `explicit_cap` and `toolCallSummary` contract.
- **Backwards compatibility:** Older daemons or journal entries without `loopReason` or `toolCallSummary` continue to work via existing fallback paths.

## Acceptance Criteria

1. Unset `model.maxToolCallsPerTurn` yields `isMaxToolCallsPerTurnExplicit() === false` and emits `LoopReason.DEFAULT_CAP` with `toolCallSummary` in Core `TurnToolCallCap`, ACP `Session.ts`, and Hosted Harness.
2. Explicit `model.maxToolCallsPerTurn` (including explicitly setting `1000`) yields `isMaxToolCallsPerTurnExplicit() === true` and emits `LoopReason.EXPLICIT_CAP` with `toolCallSummary`.
3. `toolCallSummary` formats top-2 tools, write count (`edit`/`write_file`), and highest repeated `read_file` basename (only when `>= 3`), and excludes discarded retry attempts.
4. `acp-bridge` and `sdk-protocol` propagate `loopReason` and `toolCallSummary` without dropping fields; `create_sub_session` surfaces actionable cap reason + summary to the parent session.
5. CLI and all 6 Web Shell locales render accurate `default_cap` / `explicit_cap` copy plus `toolCallSummary`; Web Shell renders the two composer-fill recovery buttons only on interactive writable `turn_tool_call_cap` error cards while keeping `loop_detected` non-retryable.
6. `npm run build`, `npm run typecheck`, targeted vitest suites across all affected packages, Web Shell i18n/export guards, and lint checks pass.
