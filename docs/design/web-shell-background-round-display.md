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

- **Segment boundary**: Each top-level `system` message with `source === 'background_notification_turn_started'` ends any preceding segment (so `kind === 'peer'` and cross-session `fromSession` relays are never absorbed into an earlier segment); only non-peer, non-`fromSession` markers start a foldable segment that extends until the next `background_notification_turn_started` marker, `recap` row, `turn_outputs`, `turn_collapse`, or turn boundary.
- **Foldability guard**: A segment is foldable only if:
  - Its notification status is not `'failed'` or `'cancelled'`.
  - All contained items are plain messages of role `thinking | assistant | tool_group | system` (with system restricted to `background_notification_turn_started | background_task_completed | hook_statistics`, `variant !== 'error'`, neither failed/cancelled nor `peer`/`fromSession` in either nested `data.backgroundTask` or flat `data` payloads).
  - No assistant/thinking item is currently streaming, and no assistant item is a workspace agent reply (`isAgentReply`).
  - No tool call is pending approval, active/running, failed, interactive (`isCompletedAskUserQuestion` or `getMcpAppDisplay`), named as an edit/write tool, or of a mutating kind (`edit | delete | move | switch_mode`). Only purely read-only kinds (`read | search | fetch`) are trusted unconditionally by kind; `execute`, `think`, `'other'` (including MCP tools and all replayed tools from `transcript-replay`), and absent kinds fall through to a strict built-in read/polling/shell name allowlist so mutating `execute`/`think` tools (such as `image_gen` or `autofix_pr`), MCP write tools, and unknown tools fail closed; total tool calls in the segment do not exceed 12.
  - Substantive rounds (e.g. code edits, MCP writes, failures, interactive cards, agent replies, large multi-tool turns, parallel agents) break the run and stay visible.
- **Run folding policy** (threshold `MIN_FOLDED_BACKGROUND_ROUNDS = 3`):
  - **Trailing run** at the end of a turn (followed only by optional `turn_outputs` and/or `recap` rows): when length `>= 3`, fold the preceding `N - 1` completed rounds into a single `background_round_collapse` summary row and keep the **latest 1 round** expanded.
  - **Earlier run** followed by visible non-foldable work (e.g. a substantive code-fix round): when length `>= 3`, fold all `N` rounds into one `background_round_collapse` summary row right above that visible work.
- **Stable toggle identity & locate support**:
  - `groupId` is keyed on the run's first marker id (`firstMarkerId`), and override lookup also consults every member marker id in the folded span (`markerIds`) so expanding a run stays open when new trailing rounds append, when the user prompt prepends above a preamble, or when older history prepends earlier rounds of the same run; the virtual older-history anchor skips non-`msg:` rows to match the non-virtual path, and the anchor vanish recovery re-expands any newly-folded background-round group that hides the captured `msg:` anchor unless the user explicitly collapsed it.
  - `scrollToMessage` and its deferred flush effect expand both the enclosing turn and any collapsed `background_round_collapse` containing the target `messageId` or `callId`.

### 2. Shell Task Identity & Historical Transcript Correlation

- **Core**:
  - `truncateNotificationLabel` converts `[\r\n]+` to `' '` before stripping control characters.
  - `ShellTask` and `ShellTaskRegistration` preserve optional `description` (falling back to `command` when blank) and `toolUseId`; `ShellNotificationMeta` carries `toolUseId`, while the notification label is derived in `emitNotification` via `truncateNotificationLabel(entry.description || entry.command)`.
  - Both direct `is_background: true` and foreground-promoted background shells in `ShellTool` pass `this.params.description` and `this.callId`.
  - `writeStatusFile` persists `command` (capped at 32 KiB), `description` (when distinct from `command`, capped at 4 KiB), and `toolUseId` in the 0o600 status sidecar so legitimate large commands always remain within the 64 KiB reader bound.
- **CLI & Bridge/SDK**:
  - `Session` populates `label` on monitor/shell notifications, populates `toolUseId` on shell notifications, and derives the sanitized label for both `BackgroundNotificationTurn` and `background_notification_response` through one shared helper.
  - `serializeShellTask` uses `entry.description || entry.command` for `label` and includes optional `toolUseId`.
- **Web Shell (including historical sessions)**:
  - `transcriptToMessages` indexes background shell tool calls by `backgroundShellTaskId` (handling both single-line `returnDisplay` and multiline `Background shell started.\nid: bg_...` output, and unwrapping bridged `tool_call` envelopes via `getToolArgs`) so historical sessions recorded before the backend update also recover `label`, `toolUseId`, and elapsed `durationMs`.
  - `SystemMessage` resolves label as `turn.label ?? backgroundTask.description ?? backgroundTask.commandLabel ?? turn.kind ?? content` and renders compact inline timing metadata (duration and/or locale-aware clock time, including date for non-today timestamps).
  - `shellTaskPanelTitle(command, description?)` (truncating by Unicode code points to avoid lone surrogates), `TasksStatusMessage.rowLabel`, `TasksStatusMessage.detailTitle`, and `ShellTaskDetail` prefer readable `description` over raw `command`; `taskExplainFacts` deduplicates shell `Label` against `Description` and `Command`.

### 3. Evicted Shell Detail Fallback (> 32 Terminal Shells)

- **Core**: Export `readEvictedShellTaskFromDisk(outputDir, shellId)` in `backgroundShellRegistry.ts`. It validates `shellId` (`/^[A-Za-z0-9_-]+$/`), verifies directory containment, pre-checks `lstatSync(statusPath).isFile()` before opening via `openSyncNoFollow(statusPath, { nonBlocking: true })` (`O_NONBLOCK | O_NOFOLLOW`) plus post-open `fstatSync(fd).isFile()` with a 64 KiB cap (preventing both symlink escapes and planted-FIFO daemon hangs), and accepts only terminal sidecars (`completed | failed | cancelled`) so dead/orphaned `running` files never expose live controls or stale PIDs. `readBackgroundShellOutputTail` likewise opens with `{ nonBlocking: true }`.
- **CLI / Bridge / SDK**:
  - Add optional `task?: ServeSessionShellTaskStatus` to `ServeSessionTaskRuntimeStatus` (and `DaemonSessionTaskRuntimeStatus`).
  - `AcpAgent.buildSessionTaskRuntimeStatus` (`GET /session/:id/tasks/:taskId/runtime`, live-session-owner scoped) falls back to `readEvictedShellTaskFromDisk` inside `config.storage.getProjectTempDir()/background-shells/<sessionId>` when `shellRegistry.get(taskId)` misses, returning both the reconstructed `task` and the output tail `runtime` (without PID RSS probing).
- **Web Shell**: Both current-session and cross-session persisted-tab restoration route missing shell tabs into `hydratePendingArtifactPanelTab`, which queries `sessionTaskRuntime(sessionId, taskId)` and hydrates the right-panel `ShellTaskDetail` tab when `runtimeStatus.task?.kind === 'shell'` matches `tab.taskId`.

## Acceptance Criteria

1. A turn with 3+ consecutive routine background wakeup rounds collapses prior completed rounds into a single toggleable summary row while keeping the latest trailing round and any substantive/failed rounds visible.
2. Expanding a folded background round group stays expanded when subsequent rounds arrive, and clicking "Source" auto-expands a collapsed group if needed.
3. New and historical shell completion banners show readable descriptions, inline timing cues, and working "Source" links; right-panel shell tabs prefer readable descriptions over `"sleep"`.
4. Clicking "View details" on a completed shell task evicted past the 32-entry in-memory cap still loads its metadata and captured output tail from the session's disk sidecars without adding any new route or widening `/tasks`.
