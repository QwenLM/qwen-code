# Web Shell Chat Tool Noise Modes (`show-all` / `hide-successful` / `hide-all` / `zen`)

> Language: English | [简体中文](2026-12-22-web-shell-chat-noise-modes.zh-CN.md)

## Status

Implemented (2026-12-22)

## Motivation

During long coding sessions—especially on narrow mobile viewports or when reviewing multi-step agent runs—streaming chains of routine successful tool calls (`read_file`, `grep_search`, `edit`, shell checks) and intermediate narration dominate the transcript. Users want a client-local view filter that suppresses routine tool noise while preserving full underlying transcript data and never hiding interactive prompts, errors, or live progress.

## Goals & Non-Goals

### Goals

- Add four client-local chat noise modes persisted in browser `localStorage` without modifying daemon events or stored transcripts:
  - `show-all` (default): exact existing behavior with zero extra scan overhead.
  - `hide-successful`: show tool calls while active/running, hide them automatically once they succeed, and always keep failed/error items visible.
  - `hide-all`: hide all routine tool call groups (running or completed) while keeping a lightweight live processing/thinking indicator when the model is working; approvals, questions, and errors remain visible.
  - `zen`: hide routine tool calls as well as intermediate narration within a turn, keeping each turn's user message and final answer (plus any completed reply immediately preceding a mid-turn user steer); approvals, questions, and errors remain visible.
- Keep compatibility with existing `MessageList` features: `ToolGroup`, desktop turn summaries (`TurnCollapseRow`), `AskUserQuestion`, `ToolApproval`, streaming-tail O(1) fast path, and in-page search / message locate (`scrollToMessage` / `useMessageLocate`).
- Place the control exclusively in **Settings → UI** alongside existing browser-local chat appearance controls—no new persistent buttons or toolbars in the chat header or composer.
- Keep `packages/web-shell` managed-host and transcript bundles free of daemon runtime dependencies and avoid bloating the standalone HTML transcript export.

### Non-Goals

- No backend protocol, daemon storage, or transcript schema changes.
- No screen-reader live announcement or window-title narration changes.

## Mode Semantics & Exemptions

### Mandatory Exemptions (Never Hidden)

Across `hide-successful`, `hide-all`, and `zen`, the following items are always retained:

1. **Pending approvals**: any tool call (including nested `subTools`) matching `pendingApprovalCallId`, plus the inline `<ToolApproval>` tail card.
2. **Questions**: any tool call (including nested `subTools`) matching `isAskUserQuestionToolName(tool.toolName)` or `isCompletedAskUserQuestion(tool)` (both pending `<AskUserQuestion>` and completed `QuestionAnswerMessage`).
3. **Errors & failures**:
   - Any tool call or parallel subagent with `status === 'failed'` (or containing a failed nested `subTools` entry).
   - System error/cancellation rows (`variant === 'error'`, `source === 'turn_error'`, `source === 'prompt_cancelled'`, `insight_error`).
4. **Interactive rich result cards**: any tool call (including nested `subTools`) whose `rawOutput` resolves to an MCP App / Generated UI display (`getMcpAppDisplay`) is kept visible, including Generated UI unavailable fallback summaries.
5. **Temporary locate reveals**: any message, folded thought, or specific `callId` explicitly targeted by `scrollToMessage` (e.g., in-page search hit, trajectory jump, subagent/tool locate) is temporarily revealed for the current session and noise mode, and cleared on session or mode change.

### Fine-Grained Filtering Matrix

| Transcript Item                                                                    | `show-all`        | `hide-successful`                                                                         | `hide-all`                                                                                                                                     | `zen`                                                                                                                                    |
| ---------------------------------------------------------------------------------- | ----------------- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| User message / `user_shell` / `btw` / mid-turn steer (`mid_turn_message_injected`) | Shown             | Shown                                                                                     | Shown                                                                                                                                          | Shown                                                                                                                                    |
| Tool call: pending approval / question / failed                                    | Shown             | Shown                                                                                     | Shown (always visible even if turn is collapsed)                                                                                               | Shown                                                                                                                                    |
| Tool call: running (`pending` / `running` / `in_progress`)                         | Shown             | Shown                                                                                     | Hidden                                                                                                                                         | Hidden                                                                                                                                   |
| Tool call: succeeded (`completed`)                                                 | Shown             | Hidden (exempt MCP App/Generated UI cards stay visible)                                   | Hidden (exempt MCP App/Generated UI cards stay visible)                                                                                        | Hidden (exempt MCP App/Generated UI cards stay visible)                                                                                  |
| `tool_group` / `parallel_agents` with mixed statuses                               | All shown         | Per-tool filter: keep running + exempt                                                    | Per-tool filter: keep exempt only                                                                                                              | Per-tool filter: keep exempt only (strip non-streaming `thoughts`)                                                                       |
| `thinking`                                                                         | Shown             | Shown                                                                                     | Shown                                                                                                                                          | Hidden                                                                                                                                   |
| `plan` / background progress notices                                               | Shown             | Shown                                                                                     | Shown                                                                                                                                          | Hidden (cross-session replies kept)                                                                                                      |
| Intermediate `assistant` narration                                                 | Shown             | Shown                                                                                     | Shown                                                                                                                                          | Hidden                                                                                                                                   |
| Final `assistant` reply (and completed reply before a mid-turn steer)              | Shown             | Shown                                                                                     | Shown                                                                                                                                          | Shown                                                                                                                                    |
| `TurnCollapseRow` (desktop turn summary)                                           | Existing behavior | Kept; `hiddenCount` reflects remaining foldable steps; collapsed exempt failures surfaced | Completed turns keep summary (updated `hiddenCount` + surfaced failures); live turns show lightweight `Processing` indicator without tool list | Completed turns hidden; live turns show lightweight `Processing` indicator only while no final reply or approval/question is visible yet |
| `turn_outputs` (file changes / artifacts / scheduled tasks)                        | Shown             | Shown                                                                                     | Shown                                                                                                                                          | Shown                                                                                                                                    |

In compact mode, thoughts folded into a `tool_group` are preserved in `hide-successful` and `hide-all`: after tools are filtered, each retained thought is re-associated with the next retained tool (or rendered as a standalone thinking row when no tool remains). In `zen`, non-streaming thoughts stay hidden unless explicitly targeted by a locate reveal, which retains the targeted thought inside the group or emits it as a standalone thinking row when no tool remains.

### Mid-Turn Steer Retention in `zen`

In Web Shell, mid-turn user steers arrive as `source === 'mid_turn_message_injected'` messages (normalized as `role: 'system'` and rendered as user bubbles; `role: 'user'` with the same source is also recognized). Within each turn:

- Split the turn body at mid-turn steer boundaries (and cross-session reply boundaries).
- For every segment preceding a steer, retain the last completed (`!isStreaming`), non-empty `assistant` reply (including contiguous segments split only by passive `background_task_completed` markers) so the steer reads in context.
- For the trailing segment:
  - When the turn is **active** (`isLastTurn && isResponding`), retain only non-empty `assistant` rows occurring after the last execution step (`tool_group` / `parallel_agents` / `plan`); once a new tool call follows earlier commentary, that earlier commentary is automatically hidden as intermediate narration.
  - When the turn is **completed**, retain the final answer (trailing non-empty `assistant` after the last execution step, with contiguous completion-split segments; falling back to the last non-empty `assistant` in that segment if a completed turn ended on a tool call).

## Pipeline & Performance Integration

1. **Placement**: Filtering runs at the end of `MessageList`'s `visibleItems` projection (after `applyTurnCollapse`, `applyBackgroundRoundCollapse`, and `watchFixUi.apply`, before `hideFirstUserMessage`), receiving both the collapsed `items` and the uncollapsed `sourceItems` (`displayItems`).
2. **Zero overhead in default mode**: `applyChatNoiseMode` returns `items` directly in O(1) when `mode === 'show-all'`.
3. **Streaming-tail fast path compatibility**:
   - In `show-all`, `hide-successful`, `hide-all`, and `zen` (when streaming the final reply), the streaming tail item is already present in `cached.value`, so `MessageList`'s existing O(1) streaming-tail update patches it in place without re-running collapse or noise filtering.
   - In `zen` mode, streaming updates to a hidden `thinking` tail reuse `cached.value` directly in O(1) without recomputing `visibleItems`.
   - In filtered modes, a streaming `tool_group` tail (compact mode folds streaming thoughts into it) is never patched with the raw unfiltered message; it re-runs the noise filter so hidden tools cannot reappear during thought deltas.
4. **Search & locate (`scrollToMessage` / `useMessageLocate`)**:
   - Before treating a hit as already visible, `MessageList` verifies the target against the current visible projection and source items: exact message/folded-thought IDs outrank shared-record matches, and a targeted `callId` inside a partially filtered `tool_group` / `parallel_agents` must still be present.
   - Nested sub-agent call targets match `sourceRecordIds` on the owning sub-tool node rather than the parent agent node.
   - If the target is hidden by the active noise mode (and exists in `displayItems`), `revealTarget` records it in the transient per-session reveal set and expands any collapsed turn/background-round container so the deferred scroll effect centers and flashes the row without crashing. Missing targets still return `false`. Reveals clear immediately when the session or mode changes.
   - Locating a folded thought explicitly retains that thought (reattached to a retained tool, or as a standalone thinking row when no tool remains).
5. **Read-only exports & subagent inspector**:
   - `documentMode` (`WebShellTranscript` / HTML export) disables noise filtering so exported transcripts stay complete; transcript builds substitute `.transcript-stub.ts` files for zero bundle growth.
   - `SubagentDetail` passes `disableChatNoiseFilter` so opening a subagent drawer always shows its detailed tool execution.

## Client Persistence & Settings Entry

- Module directory: `packages/web-shell/client/chat-noise-mode/` (zero daemon runtime dependencies).
- Storage key: `qwen-code-web-shell-chat-noise-mode` in `window.localStorage` (default `'show-all'`; invalid values or unavailable storage fall back safely to `'show-all'` with in-memory fallback when storage throws). When `setItem` fails while reads still succeed, same-page readers use the in-memory override until persistence succeeds or a valid cross-tab `storage` update arrives.
- Synchronization: same-tab updates propagate immediately via listeners + `CustomEvent`; cross-tab updates sync via the `storage` event.
- Settings UI: registered as browser-local setting `builtin:chat-noise-mode` under **Settings → UI** right after `Chat width`, rendered via `ChatNoiseModeSettingsRow` (`React.forwardRef`, shared `SettingsRow` + `Badge` + `Select` primitive with `useWebShellPortalRoot()`), searchable in `settings-search.ts`, and localized across all 6 Web Shell languages (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`, `ja`) via `chat-noise-mode-messages.ts` (+ `.transcript-stub.ts`).

## Verification Criteria

- Unit tests cover:
  - Pure filter logic across all 4 modes, partial tool-group/parallel-agent filtering, running/failed/approval/question/error exemptions (including nested `subTools`, collapsed turns, and MCP App/Generated UI cards), compact folded-thought re-association and standalone thinking rows, `zen` intermediate narration hiding, mid-turn steer reply retention, lightweight live processing indicator in `hide-all` and `zen`, compact streaming thought filtering, nested parallel sub-agent locate, shared-record narration locate, folded-thought locate, and temporary locate reveals.
  - Persistence read/write, invalid value fallback, storage exception fallback (including stale-read override after failed `setItem`), and cross-tab sync.
  - `ChatNoiseModeSettingsRow` rendering, `forwardRef`, switching persistence, Settings UI integration & search discoverability, and 6-language i18n parity + transcript stub checks.
  - `MessageList` DOM integration tests for mode switching, live indicator, and `scrollToMessage` temporarily revealing hidden tool calls and intermediate messages.
- `packages/web-shell` builds (standard, managed-host, transcript), typecheck, lint/format, `ts-file-size-ratchet`, and all related unit tests pass.
