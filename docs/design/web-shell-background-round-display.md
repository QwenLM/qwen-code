# Web Shell Background Wakeup Round Folding & Shell Task Identity

Languages: **English** | [中文](./web-shell-background-round-display.zh-CN.md)

## Motivation

Long-running monitoring workflows (such as waiting for CI or automated PR reviews across 20+ consecutive `sleep` + status check rounds) repeatedly wake a session via background shell completion notifications inside a single user turn. Previously, Web Shell had two usability bottlenecks in this workflow:

1. **Unfolded repetition inside active/expanded turns**: `applyTurnCollapse` only collapses whole user turns, and keeps the active turn fully open while a trailing background shell is running. Twenty consecutive monitoring rounds therefore expanded ~100 stacked rows in the transcript, burying substantive earlier work.
2. **Missing shell task identity and evicted detail failures**:
   - `BackgroundShellRegistry` discarded `run_shell_command`'s human-readable `description` and did not store `toolUseId`.
   - `Session` did not populate `BackgroundNotificationTurn.label` or `toolUseId` for shell notifications (nor `label` for monitor notifications), and `truncateNotificationLabel` dropped newlines without inserting spaces, fusing multiline commands.
   - `SystemMessage` fell back to bare `"shell"`, hid the "Source" locate button, and omitted timing cues; `shellTaskPanelTitle` derived every tab title from the first executable (`"sleep"`).
   - Once more than `MAX_RETAINED_TERMINAL_SHELLS` (32) terminal shells completed, clicking "View details" on earlier rounds failed because `/session/:id/tasks` evicted them even though their on-disk `.status` and `.output` sidecars remained intact.

## Design

### 1. Consecutive Background Wakeup Round Folding (Web Shell `MessageList`)

Add a pure post-pass `applyBackgroundRoundCollapse` after `applyTurnCollapse` (and `pinActiveParallelAgentsToTurnEnd`) that operates only on currently visible items inside expanded turns:

- **Segment boundary**: Each top-level `system` message with `source === 'background_notification_turn_started'` (excluding `kind === 'peer'` and cross-session `fromSession` relays) starts a background wakeup segment that extends until the next wakeup marker, `turn_outputs`, `turn_collapse`, or turn boundary.
- **Foldability guard**: A segment is foldable only if:
  - Its notification status is not `'failed'`.
  - All contained items are plain messages of role `thinking | assistant | tool_group | system` (with system restricted to `background_notification_turn_started | background_task_completed | hook_statistics` and `variant !== 'error'`).
  - No assistant/thinking item is currently streaming.
  - No tool call is pending approval, active/running, failed, or file-mutating (`kind` in `edit | delete | move`, or edit/write tool names), and total tool calls in the segment do not exceed 12.
  - Substantive rounds (e.g. code edits, failures, large multi-tool turns, parallel agents) break the run and stay visible.
- **Run folding policy** (threshold `MIN_FOLDED_BACKGROUND_ROUNDS = 3`):
  - **Trailing run** at the end of a turn: when length `>= 3`, fold the preceding `N - 1` completed rounds into a single `background_round_collapse` summary row and keep the **latest 1 round** expanded.
  - **Earlier run** followed by visible non-foldable work (e.g. a substantive code-fix round): when length `>= 3`, fold all `N` rounds into one `background_round_collapse` summary row right above that visible work.
- **Stable toggle identity & locate support**:
  - `groupId` is keyed as `${turnId}:${firstMarkerId}` so expanding a run stays open even as new trailing rounds arrive.
  - `scrollToMessage` and its deferred flush effect expand both the enclosing turn and any collapsed `background_round_collapse` containing the target `messageId` or `callId`.

### 2. Shell Task Identity & Historical Transcript Correlation

- **Core**:
  - `truncateNotificationLabel` converts `[\r\n]+` to `' '` before stripping control characters.
  - `ShellTask` / `ShellTaskRegistration` / `ShellNotificationMeta` preserve optional `description` (falling back to `command` when blank) and `toolUseId`.
  - Both direct `is_background: true` and foreground-promoted background shells in `ShellTool` pass `this.params.description` and `this.callId`.
  - `writeStatusFile` persists `description` (when distinct from `command`) and `toolUseId` in the 0o600 status sidecar.
- **CLI & Bridge/SDK**:
  - `Session` populates `label` on monitor/shell notifications, populates `toolUseId` on shell notifications, and resolves `BackgroundNotificationTurn.label` with fallback to `structured.description ?? structured.commandLabel`.
  - `serializeShellTask` uses `entry.description || entry.command` for `label` and includes optional `toolUseId`.
- **Web Shell (including historical sessions)**:
  - `transcriptToMessages` indexes background shell tool calls by `backgroundShellTaskId` (handling both single-line `returnDisplay` and multiline `Background shell started.\nid: bg_...` output) so historical sessions recorded before the backend update also recover `label`, `toolUseId`, and elapsed `durationMs`.
  - `SystemMessage` resolves label as `turn.label ?? backgroundTask.description ?? backgroundTask.commandLabel ?? turn.kind ?? content` and renders compact inline timing metadata (duration and/or wall-clock `HH:MM` for real epoch timestamps).
  - `shellTaskPanelTitle(command, description?)`, `TasksStatusMessage.rowLabel`, and `ShellTaskDetail` prefer readable `description` over raw `command`.

### 3. Evicted Shell Detail Fallback (> 32 Terminal Shells)

- **Core**: Export `readEvictedShellTaskFromDisk(outputDir, shellId)` in `backgroundShellRegistry.ts`. It validates `shellId` (`/^[A-Za-z0-9_-]+$/`), verifies directory containment, opens via `openSyncNoFollow` with a 64 KiB cap, and accepts only terminal sidecars (`completed | failed | cancelled`) so dead/orphaned `running` files never expose live controls or stale PIDs.
- **CLI / Bridge / SDK**:
  - Add optional `task?: ServeSessionShellTaskStatus` to `ServeSessionTaskRuntimeStatus` (and `DaemonSessionTaskRuntimeStatus`).
  - `AcpAgent.buildSessionTaskRuntimeStatus` (`GET /session/:id/tasks/:taskId/runtime`, live-session-owner scoped) falls back to `readEvictedShellTaskFromDisk` inside `config.storage.getProjectTempDir()/background-shells/<sessionId>` when `shellRegistry.get(taskId)` misses, returning both the reconstructed `task` and the output tail `runtime` (without PID RSS probing).
- **Web Shell**: When `hydratePendingArtifactPanelTab` cannot find a `shell` task in `sessionTasks()`, it queries `sessionTaskRuntime(sessionId, taskId)` and hydrates the right-panel `ShellTaskDetail` tab from `runtimeStatus.task` if present.

## Acceptance Criteria

1. A turn with 3+ consecutive routine background wakeup rounds collapses prior completed rounds into a single toggleable summary row while keeping the latest trailing round and any substantive/failed rounds visible.
2. Expanding a folded background round group stays expanded when subsequent rounds arrive, and clicking "Source" auto-expands a collapsed group if needed.
3. New and historical shell completion banners show readable descriptions, inline timing cues, and working "Source" links; right-panel shell tabs prefer readable descriptions over `"sleep"`.
4. Clicking "View details" on a completed shell task evicted past the 32-entry in-memory cap still loads its metadata and captured output tail from the session's disk sidecars without adding any new route or widening `/tasks`.
