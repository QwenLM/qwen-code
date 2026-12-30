# Session status PR freshness and background task visibility

[English](session-status-pr-freshness-and-background-tasks.md) | [简体中文](session-status-pr-freshness-and-background-tasks.zh-CN.md)

## Problem

Three high-impact visibility regressions affect long-running sessions in Web
Shell and the daemon status endpoint:

1. **Stale PR snapshots on `GET /session/:id/status`**: The status route
   hydrates PR bindings from `<sessionId>.pr.json` by calling
   `bridge.seedSessionPrs()`, which is a no-op once the live bridge entry
   already holds any PR binding. When the daemon's periodic or on-demand PR
   refresh commits newer `state`, `activity.observedAt`,
   `commentsObservedAt`, checks, or unresolved review thread counts to disk,
   `/workspaces/:workspace/sessions` reflects the new sidecar while
   `GET /session/:id/status` continues returning the stale in-memory binding
   snapshot (observed drifting by hours).
2. **Cold-start loss of background tasks on large transcripts**:
   `useBackgroundTasks` only starts polling `/session/:id/tasks` when the
   currently loaded transcript messages contain a task tool call
   (`taskActivityKey`) or when an explicit refresh trigger fires. On large
   transcripts whose initial load fetches only the tail window, a running
   background shell, monitor, or subagent whose launch call has scrolled out of
   the tail window leaves `sessionTasks` empty on cold start even though the
   daemon reports `hasRunningBackgroundTasks: true`.
3. **Unreadable and buried tasks in `EnvironmentPanel`**:
   `EnvironmentPanel` labels shell tasks with the raw `command` string, so
   multiple background shells prefixed with `export PATH=...` render
   identically despite carrying a clear `description`. It also renders tasks
   and subagents in registration order without count badges, compact secondary
   metrics, or collapsing completed history, burying a single running task
   beneath completed or failed history.

## Design

### 1. Reconcile PR sidecar snapshots on `GET /session/:id/status`

- Introduce a pure reconciliation helper in
  `packages/acp-bridge/src/session-pr-merge.ts` (`mergeSessionPrsFromSidecar`)
  and expose `reconcileSessionPrs(sessionId, prs)` on `AcpSessionBridge`
  while preserving `seedSessionPrs` for existing callers and pre-mutation
  hydration (sharing the unpersisted-unbind filter).
- Track in-memory per-entry PR write state — an unpersisted-write flag plus
  URL-qualified unbound identities — set when `updateSessionMetadata` mutates
  `entry.prs` before persistence, and cleared when `setSessionPrs` commits the
  persisted list.
- In `hydrateSessionPrsForStatus`, invoke `bridge.reconcileSessionPrs` when
  available (falling back to `seedSessionPrs` for lightweight mocks that only
  implement the legacy hook).
- Merge rules per PR identity (`number` + canonical URL):
  - **Activity freshness**: Keep the newer `activity.observedAt`; merge
    `commentsObservedAt`, `latestComment`, `unresolvedReviewThreads`, and
    `unresolvedReviewThreadsTruncated` atomically whenever the other side has a
    strictly newer `commentsObservedAt`.
  - **Monotonic state progression**: `merged` is irreversible. When the sidecar
    advances an open binding to a terminal state (`merged` or `closed`) and
    clears open-era `activity`, adopt the terminal state and drop stale
    open-era `activity`. Conversely, a fresher in-memory `observedAt` or an
    unpersisted live write is never regressed by an older sidecar.
  - **Same-number cross-repository rebind**: When live and sidecar entries
    carry different canonical URLs for the same PR number, keep the live
    binding only when it is an unpersisted write or both sides carry
    `activity.observedAt` and live is strictly newer; an activity-less sidecar
    entry denotes the persisted binding and wins, so a stale live entry cannot
    pin a cross-repository rebind forever.
  - **Provenance, provenance-ranked cap, and persisted role**: Preserve the
    higher provenance authority (`worktree > create > default > review`); a
    defined sidecar source only upgrades a live source when strictly stronger
    (a source-less live binding is never demoted to `review`), and overflow is
    capped by provenance authority (weakest first, then oldest position) so
    unpersisted weak binds cannot evict persisted strong ones. Metadata binds
    stamp `source: 'create'` (or keep a stronger same-PR source such as
    `worktree`) so the live-only entry ranks in this cap exactly as its
    persisted counterpart will. A persisted
    `role` follows the sidecar, so an absent sidecar role clears a stale live
    role unless the write is still unpersisted. Take `issues`, `headRefName`,
    and `baseRefName` from the fresher side (falling back to the other side
    when absent).
  - **Explicit unbind tombstones vs. unpersisted writes**: When the sidecar is
    a valid empty list (`{ "prs": [] }`), clear the live entry only when no
    unpersisted live write is pending. When one is pending, keep live-only
    bindings (including across the bind-before-write window or disk write
    failures) while still merging fresher sidecar snapshots onto matching PRs. An unpersisted metadata unbind (`unbindPr`) records the
    removed PR's URL-qualified identity so stale sidecars read before the
    sidecar write lands cannot resurrect it through status reconciliation or
    `seedSessionPrs` hydration; rebinding the same PR clears its suppression,
    while a same-number PR in another repository is not suppressed. Corrupt or
    unreadable sidecars remain non-destructive and keep `prsUnreadable: true`
    when no live bindings exist.
- Reconciliation on read is silent: it updates the live entry without bumping
  the session catalog version or publishing SSE metadata events.

### 2. Wire `hasRunningBackgroundTasks` into `useBackgroundTasks`

- Extend `useBackgroundTasks` with an optional
  `hasRunningBackgroundTasks = false` parameter.
- Activate polling immediately when
  `connected && sessionId && hasRunningBackgroundTasks` even if
  `taskActivityKey` and `scheduledTaskActivityKey` are empty.
- Re-trigger an immediate fetch on `false -> true` transitions (and a final
  settling fetch on `true -> false` while polling is active), while preserving
  bounded empty-poll termination (`MAX_EMPTY_TASK_POLLS`) and clean
  session-switch / disconnect cancellation via the existing owner guard.
- In `App.tsx`, derive the current session's `hasRunningBackgroundTasks`
  through `useLiveBackgroundTaskFlag`, which reads and subscribes to the
  live-session observation revisions for the active workspace cwd or, in Live
  contexts, every trusted live workspace cwd (matching by `sessionId` so
  multi-workspace Live sessions do not lose the live flag), with fallback to
  `currentSessionSummary?.hasRunningBackgroundTasks`, and pass it into
  `useBackgroundTasks`. Because the sidebar's project-scoped live-state poller
  excludes `kind: 'live'` workspaces, the App-level live-state owner also keeps
  trusted Live connection workspaces covered when the sidebar is enabled, so
  the live observations (including out-of-band background-task starts) still
  reach `useLiveBackgroundTaskFlag`. Both daemon live-state routes accept
  exact trusted internal live-conversation selectors (GET through the existing
  live-compatibility seam; batch through managed-entry lookup with generation
  currency) while still rejecting aliases, untrusted runtimes, and inactive
  generations, so the poller receives `hasRunningBackgroundTasks` end-to-end.

### 3. Shared task display formatting and `EnvironmentPanel` prioritization

- Add `packages/web-shell/client/utils/taskDisplay.ts`:
  - `formatTaskDisplayLabel(task)`: For `shell`, prefer `description.trim()`
    when non-empty and distinct from `command.trim()`; otherwise return the
    first physical command line of the command verbatim (skipping leading blank
    lines and `#` comment lines as a bash/PowerShell-style heuristic;
    comment-only commands fall back to the trimmed command; cmd.exe treats `#`
    as command text, though the full raw command stays in the tooltip).
    No shell lexing, whitespace rewriting, or continuation joining is
    attempted across bash/PowerShell/cmd: spaces, tabs, Unicode whitespace,
    quotes, backslashes, trailing continuation backslashes, `$(...)`
    substitutions, subshells, and `;`/`&&` chains stay verbatim, so a label
    can never expose a rewritten or fragmentary command; the full raw command
    stays in the row tooltip. Preserve existing semantics for `monitor`,
    `workflow`, and `agent`.
  - `partitionAndSortPanelTasks(tasks)`: Sort by priority
    `running/pausing -> failed -> paused -> completed/cancelled` (newest
    `startTime` first within the same priority, stable by input index), split
    `completed`/`cancelled` into `settled`, compute `runningCount` and
    `totalCount`, and collapse `settled` by default when there are active/failed
    items (`primary.length > 0`) or when `settled.length > 3`.
  - `formatTaskSecondaryMeta(task, t)`: Build compact, localized secondary
    metrics — shell runtime + exit code, monitor runtime + event count +
    dropped lines, subagent runtime + latest `recentActivities` entry (or tool
    count), workflow runtime + phase/dispatch progress.
- Add an interactive-only message catalog (`environment-task-messages.ts`)
  covering all five shipped locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) and
  folded into the transcript-stubbed `task-observability-messages` catalogs so
  the HTML transcript export bundle carries none of its keys and the
  web-templates bundle budget stays intact.
- Update `EnvironmentPanel.tsx`, `EnvironmentPanel.module.css`, and the
  task-panel-only `EnvironmentPanel.tasks.module.css` for both
  `Background tasks` and `Subagents`: the task rules live in their own CSS
  module because the shared `EnvironmentPanel.module.css` is also imported by
  transcript-reachable source components, so keeping task-only CSS out of it
  avoids leaking into the document export bundle.
  - Display running/total count badges (`running/total` highlighted when
    `running > 0`, otherwise `total`) whose visible count is `aria-hidden`
    while an `sr-only` localized label carries the full accessible text.
  - Use shared display titles (preserving raw command in tooltip when
    shortened) and render compact secondary metrics under each task title.
  - Render a keyboard-accessible disclosure button (`<button type="button">`
    with `aria-expanded`, and `aria-controls` only while the expanded list it
    references is mounted) to expand or collapse `settled` items. Unnamed
    subagents keep their original input-order numbers across sorting/folding.

## Invariants

- `seedSessionPrs` preserves its existing no-op semantics when a live entry
  already holds bindings.
- `GET /session/:id/status` never regresses a newer in-memory PR snapshot or
  clobbers an unpersisted `PATCH /session/:id/metadata` PR write (bind or
  unbind), and never bumps the session catalog version on read.
- `useBackgroundTasks` makes zero requests when disconnected, without a
  `sessionId`, or when all activity signals (`taskActivityKey`,
  `scheduledTaskActivityKey`, `hasRunningBackgroundTasks`, `refreshTrigger`) are
  inactive.
- File size ratchet limits (`session.ts` ≤ +10 lines, `session-control-plane.ts`
  ≤ +15 lines, `App.tsx` ≤ +10 lines) and `packages/web-templates` export bundle
  size gates remain green.

## Acceptance Criteria

1. When `<sid>.pr.json` is refreshed with newer `activity.observedAt`,
   `commentsObservedAt`, checks, unresolved review threads, or terminal state
   (`merged`/`closed`), `GET /session/:id/status` returns the merged fresher
   snapshot instead of the stale in-memory snapshot.
2. When the live bridge holds a newer snapshot or an unpersisted metadata bind
   or unbind, `GET /session/:id/status` preserves it; when the live entry is
   already persisted and the sidecar becomes an explicit `{ "prs": [] }`
   tombstone, `GET /session/:id/status` clears the stale bindings.
3. Opening a session whose tail window contains no task tool calls
   (`taskActivityKey === ''`) but whose `hasRunningBackgroundTasks` is `true`
   immediately polls `/session/:id/tasks` and renders running tasks; transitioning
   `hasRunningBackgroundTasks` from `false` to `true` wakes polling immediately.
4. `EnvironmentPanel` renders clear shell titles (preferring `description`, or
   the first physical command line verbatim otherwise), pins running/failed
   tasks above completed history, shows section count badges and compact
   secondary metrics, and provides accessible collapse/expand controls for
   completed items in all five locales.
