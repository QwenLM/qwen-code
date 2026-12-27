# Web Shell Cross-Parent SubSessions Overview

[English](web-shell-sub-sessions-overview.md) | [简体中文](web-shell-sub-sessions-overview.zh-CN.md)

Status: Implemented locally and validated (not pushed, no PR yet)
Date: 2026-12-15

## Problem Statement

The daemon SubSession workstream (S7 in the 2026-12-15 review) needs a view in
the existing Web Shell Session Overview that shows sub-sessions across **all**
parent sessions and workspaces, not only the currently open parent's
`EnvironmentPanel` sub-session section. Operators running a high-concurrency
daemon need one queue to triage running, waiting-for-input, errored, and PR
related sub-sessions, open a sub-session beside the queue to handle it, and send
follow-ups or stop sub-sessions in batches with explicit confirmations and
per-item outcomes.

The view must not treat session activity as task success, must say "unknown"
when task delivery data is unavailable (for example on older daemons or after a
restart), and must not poll every child session or read every child transcript.

## Current State and Constraints

- `SessionOverviewPanel` already owns the cross-workspace session catalog
  (`useScopedSessions` + `useOtherWorkspaceSessions`), search, workspace
  filtering, status triage filters, batch control execution
  (`executeSessionControlBatch`), and right-panel session opening
  (`openSessionPanel` / `openRemoteSession`).
- The mainline sub-session task interface is
  `GET /session/:id/tasks?includeSubSessions=true&includeRemoteSubSessions=true`
  through `DaemonClient.sessionTasks` (conditional GET, ETag-aware). There is no
  daemon endpoint that lists outgoing sub-session tasks across all parents.
- Catalog summaries carry `parentSessionId` and sub-session `sourceType`
  (`sub_session`, `workspace_send`). Task records live only in daemon memory
  (S2 persistence is out of scope), and settled status cannot be inferred from
  session activity.
- Existing batch stop is session cancel via `POST /session/:id/cancel`; there
  is no task-level cancel endpoint and no cancel path for linked-daemon rows.
- The S1–S4 backend slices are being developed in parallel and must not be
  modified here. S6 (batch API / worktree baseline) and S8 (resource panel /
  dual-status observability) were not selected and must not be depended on.

## Goals

- Add a `SubSessions` view switch inside the existing Session Overview,
  reusing the catalog, shared search/workspace toolbar, triage filter style,
  Fleet task classification model, PR quick-signal badge, batch control
  executor, and right-panel session tabs.
- Group rows by workspace and by parent session, including parents across
  different workspaces and remote linked-daemon rows, while keeping workspace
  and parent identity isolated.
- Filter by execution (`running`), waiting for input (`waiting`), error
  (`error`), and PR attention/merged states (`prAttention`, `prMerged`), plus
  the shared search and workspace filter.
- Open a row in the side panel without leaving the overview; keep the view
  touch-usable on mobile.
- Batch follow-up and stop using existing capabilities, permission checks,
  confirmation dialogs, per-item result lists, and selection pruning.
- Keep session activity and task delivery as two separate badges; render task
  delivery as explicit unknown with a reason when data is absent.
- Query only bounded parent task lists, never per-child polling or child
  transcripts while the view is open.

## Non-Goals and Scope Boundaries

- No backend, daemon route, SDK, or S1–S4 backend changes; frontend-only under
  `packages/web-shell/client`.
- No dependency on S6 batch APIs or S8 resource/delivery-summary APIs.
- No new global sub-session task endpoint; parent task reads stay per parent
  and bounded.
- No task-level stop; stop still means cancelling active turns on local child
  sessions that existing permission rules mark cancellable.
- No changes to the existing `Sessions` view behavior, Managed fleet behavior,
  or the shared daemon at port 4170. No push, PR, or shared daemon restart.

## Proposed Solution

### Entry point and reuse

`SessionOverviewPanel` renders a two-tab view switch (`Sessions` /
`SubSessions`) when the Managed provider filter is not active. Switching to
`SubSessions` keeps the existing toolbar (search, workspace popover, refresh)
and renders `SubSessionsOverview` in place of the status-filter row and
session table. Manual Refresh also bumps a refresh version so parent task
snapshots refetch. Selection resets when search, workspace exclusions, or the
sub-session filter change.

The view reuses:

- catalog cards derived by `SessionOverviewPanel` (no new session list calls);
- existing workspace labels and excluded-workspace semantics;
- `classifySubSessionBucket` from the sub-session Fleet model for task bucket
  classification;
- `PrQuickSignalBadge` / `derivePrQuickSignal` for PR context;
- `executeSessionControlBatch` for batch stop permissions and refresh routing;
- `openSessionPanel` / `openRemoteSession` for right-panel opening.

### Data source and request discipline

- Child rows come from catalog cards whose `parentSessionId` is set or whose
  `sourceType` is `sub_session` / `workspace_send`.
- Parent task snapshots call `client.sessionTasks(parent.sessionId, undefined,
{ includeSubSessions: true, includeRemoteSubSessions: true })` once per
  eligible parent, never with a child session id.
- Parent candidates prioritize parents referenced by visible catalog children,
  then live top-level parents for discovery. The check budget is 24 parents,
  concurrency 4; parents outside the budget are reported as unknown with a
  budget notice, and skipped discovery parents get a separate notice.
- Refresh triggers are: initial view mount and parent-set changes, daemon
  `session.sub_session_task.changed` workspace event versions (for matching
  parent session ids), manual Refresh, visibility regain, and a 10-second
  fallback poll limited to parents that have an active/waiting/error card child
  or a snapshot task still running. No child transcript or child session
  endpoint is read while the view is open.
- Task state mapping: running task with `waitingForInput` becomes waiting;
  `lostContact` settles to unknown (`contact-lost`), not failed; `interrupted`
  (a persisted launch interrupted by a daemon restart) maps to the failed
  bucket; otherwise Fleet bucket classification maps
  running/completed/failed/cancelled. A running task with degraded
  `trackingStatus` (`no-progress` or `lost-contact`) stays running/waiting and
  shows the degraded tracking note in its task badge.
- Result and delivery-summary fields (`result`, `resultTruncated`,
  `resultUnavailable`, `unavailableReason`, `delivery`) belong only to the
  wait path (daemon wait snapshots and the core wait tool), not to the Web
  `/tasks` list response; this view never fabricates or renders them.
- Missing task data yields explicit unknown with one of: `unsupported` (daemon
  response omitted `subSessions`), `loading`, `budget`, `unavailable` (task
  lookup error), `not-recorded` (loaded parent snapshot has no record for this
  child), `ambiguous-parent`, or `contact-lost`. An unsupported daemon stops
  further parent task requests in that view session.
- Session status and task status stay separate: an active child card with no
  task record renders `Session: Running` and `Task: Unknown (no task record)`;
  a completed task with an idle card renders both separately; a task-only or
  remote row has `Session: Unknown` and its task badge from the record.

### Grouping and multi-workspace isolation

- Rows group first by workspace: local groups use `local:<workspaceCwd>`;
  remote linked-daemon groups use `remote:<daemonLink>:<workspaceCwd>` and show
  the daemon link badge. Local groups sort before remote groups.
- Inside a workspace group, rows group by parent identity. A known parent key
  includes the parent's workspace and session id (`known:<parentWorkspace>\0<id>`),
  so equal session ids in different workspaces never merge. Unknown, missing,
  and ambiguous parent groups preserve the parent id and show an explicit
  reason badge.
- Task records match catalog cards by child identity `(workspaceCwd, sessionId)`;
  remote records key on daemon link + workspace + session id. A task record
  from a different workspace never attaches to a same-id card in another
  workspace.
- A parent id that resolves uniquely across catalog cards, even across
  workspaces, links the child and shows the parent workspace note when it
  differs from the child workspace. Duplicate parent ids across workspaces are
  marked ambiguous rather than guessed.
- Task records win parent attribution for task-only rows; catalog
  `parentSessionId` is the fallback for child cards without a task record.
  Discovery skips session ids duplicated across workspaces because the global
  `sessionTasks` route resolves by session id.

### Triage filters and search

Sub-session filters are `all`, `running`, `waiting`, `error`, `prAttention`,
`prMerged` with counts computed after the shared search filter:

- `running`: session status running or task running;
- `waiting`: session needs approval/asks a question or task waiting for input;
- `error`: session error, task failed, or lost-contact task;
- `prAttention` / `prMerged`: card PR summary flags.

Rows sort by waiting, error, running, unknown, completed, cancelled; activity
time then label break ties. PRs render through `PrQuickSignalBadge`.

### Side-panel open and mobile

Row title and the panel icon call `onOpenSessionInPanel` passed from `App`
(`openSubSessionInPanel`), which calls existing `openSessionPanel` for local
rows and `openRemoteSession` for linked-daemon rows with the record's daemon
link, workspace id, and generation. The overview panel stays mounted behind the
right panel; on mobile this uses the existing right-panel overlay. The mobile
layout switches rows to a two-column stack, removes horizontal overflow, and on
coarse pointers gives filter, batch, result, row-action, select-all, and title
controls at least 44px height (44x44 for icon actions).

### Batch follow-up

- Eligibility: capability `session_sub_session_send` and a connected caller
  session with workspace; local cross-workspace rows are allowed unless a
  locked workspace blocks them; linked rows also require
  `session_sub_session_send_daemon` and `client.supportsLinkedSubSessionSend`;
  self-target, standalone, and unreachable rows are blocked. Disabled buttons
  carry the blocked reason title/aria-label and show a visible blocked note
  when selected rows have no eligible target.
- Confirmation: a dialog with the target count, an ineligible-selected skip
  count, and a required follow-up message; the Send button stays disabled until
  the message is non-empty. Confirm calls `client.sendToSubSession` per target
  with the existing request shape (`targetSessionId`, optional `workspace` for
  cross-workspace local targets, `daemon` + `workspace` for linked targets) and
  runs targets via `Promise.allSettled`.
- Results: a batch result panel lists every target with Sent or the per-item
  failure message; successful targets are deselected; catalog and parent task
  snapshots refresh. Server refusals (for example worktree destination
  follow-up refusal) remain per-item failures because S4 is out of scope.

### Batch stop

- Eligibility uses the overview's existing `canCancelCard`/`isCurrentCard`
  rules; remote and task-only rows are not stoppable.
- A confirmation dialog lists the eligible count; confirm executes
  `executeSessionControlBatch(targets, 'cancel', deps)` with the existing
  cancel-current/cancel-session wiring and workspace/standalone refresh hooks.
- Per-item results show Stopped or the failure message; successful rows are
  deselected and the parents' task snapshots refresh.

### Host compatibility and missing capability reporting

- If `sessionTasks` is missing or a response lacks `subSessions`, the view
  shows the unsupported notice, marks task outcomes unknown, and stops further
  parent task requests for the mounted view. Manual Refresh does not retry.
- Task lookup errors show an unavailable notice with the failed parent count
  and per-row unknown reason; no failure is disguised as success or failure.
- The view does not claim capabilities the mainline lacks: there is no global
  sub-session list endpoint, no task-level stop, no remote cancel, no persisted
  task results across restart, no batch API, and no worktree follow-up fix.

## Risks and Limitations

- Parent task reads are one request per checked parent (conditional GET); the
  first refresh of many parents still costs bounded requests. Parents beyond
  the 24-parent budget and non-live top-level discovery parents are not
  checked, shown explicitly as budget/skipped notices.
- Cross-workspace duplicate parent session ids are treated as ambiguous and
  their child task status remains unknown rather than risking attribution.
- Follow-up refusal on worktree destination sessions is surfaced per item until
  S4 lands; restart-lost task records remain unknown until S2 persists them.
- Mobile validation ran on Chromium Pixel 7 emulation; WebKit mobile was not
  run locally.

## Validation Plan

- Unit tests for `sub-sessions-overview-model`: lookup plan priority/budget,
  multi-parent/multi-workspace grouping and identity isolation, cross-workspace
  parent resolution and ambiguity, task/session separation, unknown reasons,
  filters/PR counts/search/ordering, follow-up policy and request building.
- Component tests for `SubSessionsOverview`: grouping, dual status/unknown,
  filters/search/PR badge, side-panel targets, old-daemon/error unsupported
  paths, batch follow-up/stop confirmation and per-item results, capability and
  locked-workspace blocking, Chinese copy, parent-only polling and event
  refresh.
- Integration test through `SessionOverviewPanel`: view switch, shared search,
  multi-workspace groups, parent-only task calls, side-panel callback without
  navigating, returning to the Sessions table.
- i18n parity test across all five overview catalogs plus non-English component
  copy test.
- Playwright E2E on the production preview bundle: desktop multi-workspace
  grouping/filter/search/right-panel/batch follow-up per-item results, older
  daemon without `subSessions`, and mobile Chromium touch target/overflow/right
  panel flows; screenshots saved under `.qwen/e2e-tests/ss-s7-f224f4-subsessions/`.
- Web-shell TypeScript check (`tsc -p tsconfig.json --noEmit` and e2e tsconfig)
  and formatting.

## Acceptance Criteria

- SubSessions view is reachable inside Session Overview and shows sub-sessions
  from multiple parents and workspaces grouped by workspace then parent.
- Running/waiting/error/PR filters and shared search/workspace filter work, and
  active sessions without task records are explicitly unknown.
- Opening a row keeps the overview visible and opens the session in the right
  panel for local and linked rows supported by existing openers.
- Batch follow-up and stop require confirmation, respect existing capability
  and permission checks, and report each target's result separately.
- The view issues parent-only task requests, does not read child transcripts,
  and handles older daemons/errors with explicit unknown notices.
- Desktop and mobile Chromium E2E pass on the production bundle with sanitized
  before/after screenshots.

## Open Questions

- Whether a future daemon-wide sub-session task listing endpoint (or persisted
  S2 registry) should replace bounded per-parent conditional reads.
- Whether S8 should expose an explicit resource/delivery panel inside these
  rows, and whether S4 should offer an in-place recovery action for refused
  worktree follow-ups.
