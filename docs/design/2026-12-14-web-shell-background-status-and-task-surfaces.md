# Web Shell Background Status and Task Surface Improvements (Batch 2)

> Language: **English** | [中文](./2026-12-14-web-shell-background-status-and-task-surfaces.zh-CN.md)

## Status

Proposed / Implementing (Batch 2 — frontend-only slice)

## Background and Motivation

Operators routinely run dozens of concurrent Web Shell sessions on both desktop and mobile devices. A common high-load pattern is a session whose main prompt turn finished hours ago (`hasActivePrompt: false`), while one or more long-lived background tasks (for example a `gh-pr-watch` background shell running for 2h41m) keep the session alive (`hasRunningBackgroundTasks: true`, `activeWorkState: "active"`).

Today, four presentation gaps force operators to hover tooltips or jump across panels to determine whether a session is actively replying or merely hosting background work:

1. **Sidebar & session details conflate background residency with main-chat activity**:
   - The sidebar distinguishes "background tasks only" solely via a 6px dot (`sessionBackgroundRunning`) whose text lives in a hover `title` (unreachable on touch devices), and an active prompt dot masks concurrent background tasks.
   - `SessionDetailsTooltip` shows a single relative timestamp without separating "last main chat activity" from "background tasks running", making a session whose conversation ended 2h40m ago easy to misread as recently replying.
2. **`ComposerTaskChips` hides single-task identity, live runtime, and quick stop**:
   - When exactly one task runs, the pill shows only `1 shell` (with raw `command` hidden in `title`, ignoring `description` and exposing boilerplate like `export PATH=...`).
   - There is no live ticking elapsed time on single-task pills, no indication that the main conversation is idle while background work runs, and no inline quick-stop button.
3. **Transcript lacks a direct entry point to `ShellTaskDetail` and exposes CLI TUI boilerplate**:
   - `ToolGroup` supports opening detail panels for subagents (`SubagentDetailsProvider`) and monitors (`MonitorDetailsProvider`), but not background shells.
   - Background shell tool results render raw CLI TUI instructions (`"To inspect: /tasks (text) or the interactive Background tasks dialog (focus the footer Background tasks pill, then Enter...)"`) and do not reflect whether the shell is still running or has already exited.
4. **`SubagentDetail` lacks a top overview metrics bar, `paused` workflow closure, and "locate in chat"**:
   - The `SubagentDetail` header currently renders only the description, status badge, and a stop button.
   - It omits elapsed time, tool call count, token breakdown, nesting level, `[blocking]` indicator, current activity hint, `paused` `resumeBlockedReason` with an Abandon action, and a way to jump back to the originating tool call in the main transcript.

## Goals

- Keep all changes **strictly frontend-only** in `packages/web-shell` (zero backend/daemon/CLI/core/SDK modifications).
- Respect strict file boundaries with parallel frontend slices (no edits to `EnvironmentPanel.tsx`, `useBackgroundTasks.ts`, `TasksStatusMessage.tsx`, `SessionOverviewPanel.tsx`, `SessionPrHeaderStatus.tsx`, `ArtifactPanel.tsx`, `SplitView.tsx`, or `SessionRowMeta.tsx`).
- Keep `App.tsx` net growth `<= 18` lines, `ToolGroup.tsx` net growth `<= 35` lines, and `WebShellSidebar.tsx` net growth `<= 40` lines.
- Keep `packages/web-templates` exported HTML document runtime JS within budget via dedicated `*-messages.ts` + `.transcript-stub.ts` and a lightweight `BackgroundShellCard.transcript-stub.tsx`.
- Support all 5 Web Shell locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) and preserve React 18/19 compatibility, accessibility, and keyboard navigation contracts.

## Non-Goals and Downstream Handoff

- **No changes to `SessionOverviewPanel.tsx`**: Owned exclusively by parallel high-concurrency Slice 1. The shared classifier helper `client/utils/session-background-status.ts` is designed as a pure utility so `SessionOverviewPanel` can adopt the same "main chat idle + background resident" classification and time-basis labels in a follow-up slice without duplicating logic.
- **No changes to `SessionPrHeaderStatus.tsx`**: Owned by parallel PR header slices.
- **No backend protocol changes**: All metadata (`hasActivePrompt`, `hasRunningBackgroundTasks`, `recencyAt`, `lastUserPromptAt`, `DaemonSessionShellTaskStatus`, `DaemonSessionAgentTaskStatus`, `cancelTask`) already exists in the current frontend state and SDK types.

## Detailed Design

### 1. Sidebar and Session Details: Background-Only Readability & Time-Basis Separation

- **New pure helper** `packages/web-shell/client/utils/session-background-status.ts`:
  - `classifySessionBackgroundState(session)` exposes `backgroundOnly`, `concurrentBackground`, and `hasBackgroundTasks`.
  - `getSidebarBackgroundTagVariant(opts)` decides whether to render a non-hover compact dual-channel badge (icon + short text + semantic tint), and `getSidebarBackgroundTagKeys(variant)` maps the variant to its localized short/accessible keys.
  - `resolveLastChatTimestamp(session)` picks `session.lastUserPromptAt ?? session.recencyAt` as the main-conversation time basis without falling back to maintenance timestamps.
- **`WebShellSidebar.tsx` (net `<= 40` lines) & `WebShellSidebar.module.css`**:
  - Preserve existing left status dots (`data-web-shell-session-background-running`, `data-web-shell-session-running`, unread precedence, and CSS hover rules).
  - Add a compact, non-hover dual-channel tag (`data-web-shell-session-background-tag="background-only" | "concurrent"`, `role="img"` with accessible label) rendered next to the title/meta slot; in detailed rows it owns a dedicated trailing grid column so the meta slot stays on row 1 instead of auto-placing into an implicit third row (with action-sheet secondary meta and row dividers spanning `1 / 4`), and it reserves the hover-actions width at rest:
    - For `background-only` rows (main prompt idle, background tasks running): render a compact amber tag with a terminal icon and localized short label (`BG` / `后台`) plus full accessible label (`Main chat idle · Background tasks running`). Visible on mobile/narrow/detailed rows and touch surfaces without requiring hover.
    - For `concurrent-background` rows (active turn + background tasks running): in mobile/detailed views, render a compact secondary `+BG` / `+后台` tag so background work is no longer lost when the left dot shows the active prompt state.
- **`SessionDetailsTooltip.tsx`**:
  - Keep existing status precedence and dot classes intact (`Background tasks running`, `Running · Background tasks running`, `Needs approval · ...`, etc.).
  - When `hasRunningBackgroundTasks` is true, explicitly separate the main-chat time basis from live background status:
    - Display a dedicated `data-web-shell-session-last-chat-time` row when a conversation timestamp is present: prefer the resolved `lastUserPromptAt`/`recencyAt` value and fall back to the caller's `time` only when neither semantic timestamp exists, labeled `Last chat · <time>` (with `Main chat idle` context in `background-only` mode when not waiting for approval/input, never containing capitalized `Running` or `Finished` to avoid confusion and preserve precedence contracts).
    - Keep the background task status row distinct so operators immediately see "last conversation 2h ago" vs "background tasks still running".

### 2. `ComposerTaskChips`: Single-Task Summary, Live Ticker, and Inline Quick Stop

- **New helper module** `packages/web-shell/client/components/composer/composerTaskHelpers.ts`:
  - `formatShellTaskSummary(command, description)`: prefers trimmed `description` when distinct from raw command; otherwise strips leading blank/comment lines and shell boilerplate (`export ...`, `set -...`, `shopt ...`, `umask ...`, leading `cd ... &&`, leading `KEY=val` assignments) using a quote-, escape-, `${...}`-, and `$(...)`-aware segment scanner (never stripping segments containing unquoted pipes/OR-lists or background `&` while allowing fd redirections like `2>&1`) so commands such as `echo $(date; uptime)`, `echo a\;b`, `export A=${B:-foo;bar} && node watch.mjs`, `cd /tmp || node fallback.mjs; echo done`, and `export PATH=${HOME}/bin:$PATH && node script.js --case sensitive` are preserved cleanly. Unmodeled grouping, command-position control keywords/loops, or backslash line continuations fail closed to the whitespace-collapsed whole command. Bare argument-less `set -` / `shopt +` lines are skipped like other single-segment boilerplate before later command lines, falling back to the original text only when nothing else remains.
  - `getComposerTaskTitle(task)`: resolves human-readable summary across shell, monitor, agent, workflow, sub-session, and remote-run tasks.
  - `canStopComposerTask(task)` & `requiresStopConfirmation(task)`: identifies stoppable tasks (`running` shell/monitor, `running`/`paused` agent, `running`/`pausing`/`paused` workflow) and flags blocking foreground agents/workflows (`(kind === 'agent' || kind === 'workflow') && isBackgrounded === false`).
  - `isBackgroundChipTask(task)`: identifies genuinely backgrounded single-task chips (`shell`, `monitor`, or `isBackgrounded === true` agent/workflow) so their compact `BG` badge stays fixed-width across idle/streaming transitions while shifting to amber highlight when `mainPromptIdle` is true and the task is actively moving (`running`/`pausing`).
  - `formatComposerTaskDuration(task, now)`: computes live elapsed time for running/pausing tasks (`Math.max(runtimeMs ?? 0, now - startTime)`) and fixed duration for paused/settled snapshots.
  - `cancelComposerTask(actions, task, onMutated)`: invokes `actions.cancelTask(task.id, task.kind)`, throws the refusal with its daemon code (`Error.message` + `code`) and refreshes on success or benign `not_running`/`not_found` races; known refusals render the localized stop-failure text while unknown messages pass through after `sanitizeControlChars` escaping.
- **`ComposerTaskChips.tsx` & `ComposerTaskChips.module.css`**:
  - Accept optional `onCancelTask?: (task: ComposerChipTask) => Promise<void> | void` and `mainPromptIdle?: boolean`.
  - Enable `useSharedNow` whenever a single-task chip is running OR an expanded multi-task list has a running task.
  - Single-task chip layout (for non-waiting single tasks): category icon + single-line truncated summary (`overflow: hidden; text-overflow: ellipsis; white-space: nowrap`, full kind + summary exposed via `aria-label` and `title`, with non-duplicating duration/idle context via `aria-describedby` + `sr-only`) + live ticking elapsed time. Background tasks display a compact `BG` tag that shifts to amber highlight with `data-background-idle="true"` when `mainPromptIdle` is true and the task is moving, avoiding horizontal chip jumps when turns start or end, while paused tasks are never announced as running. Single-chip and expanded-row labels, including their `title` and `aria-label` strings, pass through `sanitizeControlChars` so ANSI/CR/bidi controls cannot misrender or spoof the chip.
  - Multi-task chips (`count > 1`) retain compact grouped count labels (`2 shells`, `2 workflows`) and show improved titles, live ticking durations, and inline stop buttons in each row of the expanded popover list.
  - Inline quick-stop button:
    - Rendered as a sibling button beside a single stoppable chip (inside the chip group, avoiding nested `<button>`) and at the trailing edge of each stoppable row in the expanded list.
    - On coarse pointers, chip/row/stop/confirm controls meet the 44px touch floor without negative-margin overlap; confirmation uses an 8px gap.
    - Clicking Stop on a blocking task (`requiresStopConfirmation(task)`) enters a two-step confirmation state (`Confirm stop` + cancel/Escape/outside-click rollback) before invoking `onCancelTask`; arming focuses Cancel, Escape restores the owning stop control, and confirming/in-flight disabling reclaims focus to the owning chip rather than body. Known cancellation refusals surface a localized inline alert (`role="alert"`), benign `not_running`/`not_found` races clear silently and refresh, and the control re-enables.
    - Preserves ArrowLeft/ArrowRight/ArrowUp/ArrowDown/Escape/Enter keyboard navigation and focus restoration; Escape inside an open list closes the list without cancelling a chip-surface confirmation.

### 3. Transcript Background Shell Card & Direct Entry to `ShellTaskDetail`

- **New context** `packages/web-shell/client/shellDetailsContext.tsx`:
  - Mirrors `monitorDetailsContext.tsx`: exports `ShellDetailsProvider`, `useShellDetails`, `ShellDetailsOpenerProvider`, `useShellDetailsOpener`, and `useShellDetailsValue`.
  - `ShellDetailsContextValue` provides `onOpen({ taskId }) => Promise<boolean>`, `getTask(taskId) => DaemonSessionShellTaskStatus | undefined`, and optional `canOpen?: boolean` (`useShellDetailsValue` sets `canOpen: Boolean(onOpenShell)` so hosts with live task snapshots but no opener omit the action button instead of rendering an always-unavailable button).
  - `useShellDetailsValue` resolves a task from the live snapshot map first, falls back to `sessionActions.getTasks()` if absent, and enforces session-owner guards across session switches.
  - `ShellDetailsOpenerProvider` lets `App.tsx` pass `openShellPanel` down to nested `ChatPane` instances (including inside `SplitView`) without modifying `SplitView.tsx`.
- **New component** `packages/web-shell/client/components/messages/BackgroundShellCard.tsx` (+ `.module.css` + `.transcript-stub.tsx`) and shared parser `backgroundShellMeta.ts`:
  - `parseBackgroundShellMeta(tool)` (in `backgroundShellMeta.ts`, used by the interactive card) uses `backgroundShellTaskId(tool)` to extract `taskId`, `pid` (from the current `Background shell <id> started (pid …).` banner or legacy header metadata), and `outputFile` (legacy `output file:` / `Output snapshot ...:` header, with newline-safe snapshot matching).
  - `filterBackgroundShellOutput(rawOutput, taskId)` (in `BackgroundShellCard.tsx`) classifies trimmed copies with full-line-anchored exact producer CLI guidance/banner patterns (`To inspect: ...` complete producer sentences only, `To check whether this process is still running, ...`, `To stop the now-background process: ...`, complete `Status: running|completed|failed|settled. PID: <digits|(unknown)>.`, bare `Process has already exited` or its complete `task_stop` suffix, bare `Background tasks dialog|pill`, bare `↓ +`) and bare producer banners (`Background shell <id> started (pid …).`, `Promoted to background: <id>`), removes legacy/status-file envelope metadata only when the entire payload is the known envelope (using greedy output-file patterns so long whitespace runs cannot backtrack quadratically), and preserves genuine output's original indentation, blank lines, metadata-like lines (`pid: 4242`, `output file: ...`, `status file: ...`, `Status: 200 OK`), and mid-line CLI-like phrases. Rendered remaining output, summary/title, and output-file metadata pass through `sanitizeControlChars`, escaping ANSI/CR and bidi controls.
  - Interactive mode renders:
    - Live status badge from `useShellDetails()?.getTask(taskId)`:
      - `running`: live status + `useSharedNow` ticking elapsed time;
      - `completed`: completed + `exit <code?>`;
      - `failed`: failed + exit code / error;
      - `cancelled`: stopped;
      - unavailable snapshot: graceful fallback `Background shell · <taskId>` (never falsely implies still running).
    - Structured metadata row (`id`, live `pid` / parsed fallback `pid`, truncated `output file` with full title) and filtered remaining non-boilerplate output only when present.
    - Direct button to open `ShellTaskDetail` via `shellDetails.onOpen({ taskId })`, with in-flight deduplication and graceful fallback notice if unavailable.
  - Compact summary badge (`BackgroundShellSummaryBadge`) is rendered once per background shell tool (inside `SingleToolSummary` when the row header is hidden, otherwise in the row header) and displays live status without nesting interactive buttons.
  - Document export mode compiles out the interactive badge/card branch via `import.meta.env.MODE !== 'transcript'` and renders a lightweight plain-text task-id summary (`Shell · <id>`) from `ShellToolOutput` for background shell tools, with zero interactive dependencies and no CLI boilerplate; `BackgroundShellCard.transcript-stub.tsx` remains the zero-dependency transcript fallback and the document export renderer stays within its byte budget without modifying `packages/web-templates`.
- **`ToolGroup.tsx` (net `<= 35` lines)**, **`ChatPane.tsx`**, **`App.tsx` (net `<= 18` lines)**:
  - `ToolGroup.tsx` integrates `BackgroundShellSummaryBadge` once in `SingleToolSummary` / row header and `BackgroundShellCard` in `ToolLine` for shell calls with a `backgroundShellTaskId`.
  - `ChatPane.tsx` mounts `OptionalShellDetailsProvider` backed by its `sessionTasks` + `actions` + inherited `useShellDetailsOpener()`.
  - `App.tsx` mounts `BackgroundStatusHost` (wrapping `ShellDetailsOpenerProvider` and `SubagentDetailHostProvider`) at the root and `SessionDetailsHost` (wrapping `SessionShellDetailsProvider` and `MonitorDetailsProvider`) around the main chat pane.

### 4. `SubagentDetail` Top Overview Bar, `paused` Closure, and Locate in Chat

- **New component** `packages/web-shell/client/components/artifacts/SubagentOverviewBar.tsx` (+ `.module.css`):
  - Also exports `SubagentDetailHostProvider` and `useSubagentDetailHost()`, allowing `App.tsx` to supply `sessionId`, `agentTasks`, `onLocateToolCall`, and `onCancelAgentTask` to `SubagentDetail` without modifying `ArtifactPanel.tsx`.
  - Renders a compact metrics bar below the header title row containing:
    - Elapsed / total duration (`useSharedNow` while `running`/`pending`, static duration when `paused`/terminal);
    - Tool call count (from `agentTask.stats.toolUses`, `executionSummary.totalToolCalls`, `subTools`, or transcript tool count);
    - Token consumption derived from `executionSummary` (`totalTokens`, or input + output + thought tokens — never adding `cachedTokens`, which is a subset of input), falling back cleanly to total tokens;
    - Nesting level and parent badge (`depth` / `parentName`) and `[blocking]` tag (`role="img"` with accessible label) when `isBackgrounded === false` (from `agentTask` or `rootTool`);
    - Current activity hint when active (`agentTask.recentActivities` latest entry or `getAgentCurrentToolHint(rootTool, t)`, sanitized with `sanitizeControlChars`). Rendered parent names, `resumeBlockedReason`, and abandon error messages also pass through `sanitizeControlChars`.
  - Handles `paused` state closure:
    - Renders a callout showing `agentTask.resumeBlockedReason` (or generic paused guidance when omitted);
    - Provides an **Abandon** button that invokes `hostContext.onCancelAgentTask` via the existing `cancelTask` path (or the fallback `cancelSubagentSession` path), with busy and error feedback, then clears/re-observes the resolution so the paused state closes and external task resumptions are reflected. Benign `not_running`/`not_found` races are suppressed (the resolution/task refresh already runs), known refusals render localized abandon guidance, and unknown error text is sanitized.
  - Provides a **Locate in chat** action button only when the locate callback is available and the host session matches the subagent's parent session, scrolling to and flashing the originating subagent tool call row in the parent conversation transcript.
- **`SubagentDetail.tsx` & `SubagentDetail.module.css`**:
  - Thin integration: resolves the host `agentTask` via `findAgentTaskForSubagent(host.agentTasks, rootToolCallId, resolution.taskId)` only when the host session matches this detail's parent session (matching `toolUseId`, direct `task.id`, or the server-returned `taskId`), resolves effective status including `paused`, re-observes resolution when the host task id/status changes, and renders `<SubagentOverviewBar />` in the header. `onCancelAgentTask` refreshes on benign `not_running`/`not_found` races and propagates a daemon refusal reason so the paused callout can surface it. Resolution metrics reuse the overview bar's `readExecutionSummary`/`readPositiveNumber` precedence helpers.

## i18n and Export Bundle Budget Strategy

- All new interactive strings live in `packages/web-shell/client/components/background-status-messages.ts` covering `en`, `zh-CN`, `zh-TW`, `ru`, and `ar`, wired into `i18n.tsx`, `i18n-zh-cn.ts`, `i18n-zh-tw.ts`, `i18n-ru.ts`, and `i18n-ar.ts`.
- `packages/web-shell/client/components/background-status-messages.transcript-stub.ts` exports empty objects for `--mode transcript` and is registered in `packages/web-shell/vite.lib.config.ts` alongside `BackgroundShellCard.transcript-stub.tsx`.
- Document export mode reuses the existing transcript-safe `tasks.kind.shell` key and `backgroundShellTaskId` helper in `ShellToolOutput` (with the interactive `ToolGroup` badge/card branch compiled out for `--mode transcript`) so `@qwen-code/web-templates` document export JS stays below the hard ceiling without modifying `packages/web-templates`.

## Verification Plan and Acceptance Criteria

1. **Build & static checks**: `npm run build`, `npm run typecheck`, `npx eslint <changed files>`, `scripts/tests/ts-file-size-ratchet.test.js`, `.github/scripts/check-test-file-size.mjs`, and `packages/web-templates` build + `scripts/tests/document-export-budget.test.ts`.
2. **Unit & component tests**:
   - `session-background-status.test.ts`, `SessionDetailsTooltip.background-status.test.tsx`, `SessionDetailsTooltip.test.tsx`, `WebShellSidebar.background-status.test.tsx`, `WebShellSidebar.mobile-readability.test.tsx`;
   - `composerTaskHelpers.test.ts`, `ComposerTaskChips.test.tsx`, `ComposerTaskChips.upgrade.test.tsx`, `AppBackgroundStatusWiring.test.tsx` (single-task summary, boilerplate stripping, live ticking via fake timers, `mainPromptIdle` wiring, inline stop, blocking two-step confirmation on chip and row surfaces, focus management, confirmation retirement, cancel error surfacing and alert clearing, keyboard navigation);
   - `shellDetailsContext.test.tsx`, `BackgroundShellCard.test.tsx`, `ToolGroup.test.tsx` (live status states, unavailable fallback, CLI guidance/banner stripping with genuine output preserved, live pid/output-file override, single badge rendering with thoughts and document mode, `ShellTaskDetail` click-through, `openShellDetailsOnce` dedupe, transcript stub degradation);
   - `SubagentOverviewBar.test.tsx`, `SubagentDetail.integration.test.tsx`, `SubagentDetail.overview.test.tsx` (metrics bar, live timer, `executionSummary` token total without cached double count, nesting & `[blocking]`, paused override, paused `resumeBlockedReason` + Abandon re-observation, locate hidden when host session differs);
   - `i18n.test.ts`, `i18n.stack.test.ts` and `background-status-messages.test.ts` verifying all 5 locales and empty transcript stubs.
3. **Mutation verification**: At least one round of targeted guard mutations verifying assertions kill regressions (not vacuous passes).
4. **Real browser visual verification**: Mount real components in headless Chromium via Playwright on an isolated Vite server (with before/after screenshots covering desktop & mobile single background shell chip + quick stop, transcript background shell live card, `SubagentDetail` overview bar, and sidebar background-only tag + details card) and attach evidence to the PR description.
