# Shared Task Display Layer (tasks-core)

[English](shared-task-display-layer.md) | [简体中文](shared-task-display-layer.zh-CN.md)

Status: implemented in this PR (S7 of the Managed/Daemon Web Shell unification).

## Problem statement

The Web Shell shows background tasks and sub-agents through two independent
implementations:

- **Daemon**: `TasksStatusMessage.tsx` (task list, `TaskDetail`,
  `MonitorTaskDetail`, `ShellTaskDetail`) and `SubagentDetail.tsx` (sub-agent
  right-panel detail).
- **Managed**: `ManagedTaskPanel.tsx` (task list, detail, events, artifacts),
  fed by `use-managed-tasks.ts` / `use-managed-task-cancel.ts` over the Java
  managed-agent HTTP protocol.

The status badge, the stop-button operation entry, the status-actions cluster,
and the detail field markup are duplicated across these surfaces. The badge
CSS in `TasksStatusMessage.module.css` (`.monitorStatusTag`) and
`SubagentDetail.module.css` (`.statusTag`) is near-identical, and the stop
button CSS (`.monitorStopButton` / `.stopButton`) is byte-identical. Status
alias handling (`success`/`error`/`canceled`/`in_progress`) and the
terminal/active predicates are re-implemented per surface. A fix to one copy
silently drifts from the others, and the Managed panel shows a flat secondary
badge with no status tone while Daemon shows a toned dot badge.

## Goals

1. One shared, protocol-agnostic presentation layer (`client/tasks-core/`)
   for task **status badges**, **stop operation entries**, **status-actions
   clusters**, and **detail fields**, consumed by both Daemon and Managed
   surfaces.
2. One shared status vocabulary: alias normalization, active and terminal
   predicates.
3. Zero behavior or visual change on the Daemon surfaces (pixel-identical
   CSS values, same labels, same `data-status` values for every canonical
   status the Daemon shell/monitor task protocols emit; `SubagentDetail`
   protocol aliases normalize onto the canonical `data-status` with identical
   rendered tones).
4. Managed status badges and detail fields converge onto the shared
   presentation (tone + dot badge; stacked detail fields).
5. Capability gating preserved: a control renders only when the caller
   supplies the capability and the data; nothing is fabricated.
6. Task kinds are never merged or confused: each protocol keeps its own kind
   taxonomy and labels.

## Scope boundaries (what stays per-side)

- **List containers and interaction models**: Daemon's keyboard-navigable,
  windowed, tree-ordered TUI-style list vs Managed's click-card list with
  cursor pagination. Unifying them would change Daemon behavior.
- **Kind taxonomies and labels**: Daemon `agent`/`shell`/`monitor`/`workflow`
  vs Managed `child_agent`/`workflow`/`background_shell`/`monitor`/
  `automation_run`/`channel_delivery`. The shared layer takes display labels
  from the caller; it never maps one protocol's kinds onto the other's.
- **Cancel semantics**: Daemon `cancelTask`/`controlWorkflowTask` with the
  user-blocking two-step confirm; Managed request → confirm → submit/resume
  gated by `actionCapabilities` and host `canCancel`. The shared stop button
  is only the presentation of the single-press stop entry used by
  `MonitorTaskDetail`, `ShellTaskDetail`, and `SubagentDetail`; Managed keeps
  its own confirm flow.
- **Confirm presentation**: the two confirm UIs (Daemon action-bar hint +
  buttons, Managed inline confirm/keep-running) keep their own markup.
- **Protocol-specific detail content**: Managed events/artifacts, Daemon
  workflow execution graph, shell runtime output, sub-agent transcript.
- **Timing formats**: Managed `toLocaleString`/`notStarted`; Daemon
  `formatClockTime`/`formatRuntime`. The shared field renders caller-formatted
  strings; it does not unify clocks.
- **TUI text status presentation**: `statusClassName`/`statusLabel`/
  `terminalStatusIcon` in `TasksStatusMessage.tsx` serve the keyboard list and
  detail header text, a different visual language from the badge; they stay.

## Proposed changes

### New module `packages/web-shell/client/tasks-core/`

| File                    | Responsibility                                                                                                                                                                                                                                                     |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `task-status.ts`        | `normalizeTaskStatus` (alias map `success→completed`, `error→failed`, `canceled→cancelled`, `in_progress→running`; all other values pass through), `isActiveTaskStatus` (`running`/`pausing`/`paused`), `isTerminalTaskStatus` (`completed`/`failed`/`cancelled`). |
| `TaskStatusBadge.tsx`   | `Badge variant="outline"` + shared badge class + `data-status={normalizeTaskStatus(status)}`; label supplied by the caller.                                                                                                                                        |
| `TaskStopButton.tsx`    | Single-press stop entry; `busy` drives both the disabled state and the `common.loading` label; idle label `tasks.action.stop`; `onClick` supplied by the caller.                                                                                                   |
| `TaskStatusActions.tsx` | Flex cluster wrapper (badge + optional stop button) via `children`.                                                                                                                                                                                                |
| `TaskDetailField.tsx`   | Stacked label/content detail field with `role="group"` / `aria-labelledby` linkage; `machine` sets `dir="ltr"`. Custom rich or toned fields compose the shared CSS classes directly.                                                                               |
| `tasks-core.module.css` | Badge base + dot + tone rules keyed on normalized `data-status`; status-actions cluster; stop button (+hover/disabled); detail field/label/content. Values copied verbatim from the two existing modules.                                                          |
| `boundary.test.ts`      | tasks-core must not import the daemon SDK, daemon directories, or managed/messages/artifacts components.                                                                                                                                                           |

Badge tone rules (normalized `data-status`):

- `running` → `--agent-blue-500` mix (verbatim from both modules).
- `completed` → `--success-bg` / `--success-color` mix.
- `failed`, `cancelled` → `--error-color` mix.
- `paused` → `--warning-color` mix (from `SubagentDetail.module.css`).
- `pending`, `waiting` → muted tone (new; only Managed emits these).
- `degraded` → warning tone; `recovery_blocked` → error tone (new; only
  Managed emits these).

Statuses that no current consumer emits (e.g. `pausing` in a badge) get no
tone rule; the base outline style applies. No speculative rules.

### Consumer changes

- `ManagedTaskPanel.tsx`: list and detail badges → `TaskStatusBadge`; detail
  `<dl>` grid → `TaskDetailField` list (same labels, same conditional
  rendering, same Managed clock formatting); terminal check in `childStatus`
  → `isTerminalTaskStatus`. Cancel flow, pagination, events, artifacts,
  focus management unchanged.
- `use-managed-tasks.ts`: `isManagedTaskTerminal` delegates to
  `isTerminalTaskStatus` (export kept for existing consumers).
- `TasksStatusMessage.tsx`: `isActive` → `isActiveTaskStatus`;
  `MonitorTaskDetail`/`ShellTaskDetail` status cluster → `TaskStatusActions` +
  `TaskStatusBadge` + `TaskStopButton`; `TaskDetail`'s local `DetailField` →
  `TaskDetailField`; custom detail-field divs use the shared CSS classes.
  Local `DetailField` removed. Public exports unchanged.
- `SubagentDetail.tsx`: status cluster → shared components; `isRunning` →
  `normalizeTaskStatus(metrics.status) === 'running'`; `statusLabel` delegates
  alias folding to `normalizeTaskStatus` while keeping its `subagent.*` i18n
  keys.
- CSS: moved rules deleted from `TasksStatusMessage.module.css`
  (`.monitorStatusActions`, `.monitorStatusTag*`, `.monitorStopButton*`,
  `.detailField`, `.detailFieldLabel`, `.detailContent`) and
  `SubagentDetail.module.css` (`.statusActions`, `.statusTag*`,
  `.stopButton*`). Remaining rules untouched.

### data-status normalization

The shared badge writes the normalized status into `data-status`. Every
status the Daemon shell/monitor protocols emit (`running`, `completed`,
`failed`, `cancelled`) is already normalized, so existing assertions
(`ShellTaskDetail.test.tsx`, `ArtifactPanel.test.tsx`) keep their values.
`SubagentDetail` alias statuses (`success`, `in_progress`, `error`,
`canceled`) normalize to the canonical values; no test or CSS outside the
moved rules reads the raw alias attributes.

## Design decisions and rationale

1. **Presentation-only shared layer.** Data hooks, protocols, permissions,
   and cancel semantics stay with each side, mirroring the `chat-core` /
   `sidebar-core` pattern. This keeps the managed-host zero-daemon boundary
   intact: `tasks-core` imports only React, UI primitives, and i18n.
2. **Caller-supplied labels.** i18n keys differ per surface
   (`tasks.*`, `subagent.*`, `managed.tasks.*`); the shared components never
   own label text except the stop button's two universal keys.
3. **Verbatim CSS migration.** Daemon pixel-identity is achieved by copying
   the exact CSS values into the shared module, not by re-deriving them.
4. **Managed converges, Daemon does not move.** The Managed badge gains the
   dot + tone semantics and the detail fields gain the stacked layout; this
   is the intended visible unification. Daemon surfaces render identically.
5. **No kind unification.** Merging kind taxonomies would confuse task types
   across protocols; labels stay caller-owned.

## Constraints

- `managed-host.tsx` transitive zero-daemon-import boundary
  (`chat-core/boundary.test.ts`) must stay green.
- No new i18n keys; no protocol or API changes; no Daemon API regression.
- S1 owns `App.tsx` / `ArtifactPanel.tsx` / `ManagedSessionsPage.tsx`; this
  slice does not edit them. Public component APIs are unchanged so S1's
  wiring is unaffected.
- Tenant isolation: Managed task reads stay session-scoped
  (`use-managed-tasks` identity checks untouched).

## Risks

- **CSS drift during migration**: mitigated by verbatim copies and the
  existing suites (`TasksStatusMessage.test.tsx`, `ShellTaskDetail.test.tsx`,
  `SubagentDetail*.test.tsx`, `ArtifactPanel.test.tsx`,
  `ManagedTaskPanel.test.tsx`) plus real-browser screenshots.
- **Managed visual change**: intended; covered by before/after screenshots.
- **Alias normalization changing `data-status`**: only affects SubagentDetail
  alias statuses, which no test or remaining CSS reads.

## Validation plan

1. Unit: new `tasks-core` tests (normalization, predicates, badge
   `data-status`/tone, stop button busy/disabled, detail field `dir`,
   boundary) plus all existing suites listed above.
2. `npm run build && npm run typecheck && npm run bundle`.
3. Real-browser (Chromium) desktop 1280px and mobile 390px screenshots:
   Daemon shell/monitor detail (badge + stop button) and Managed task panel
   (list + detail), before/after on the same fixtures.
4. Browser E2E spec: `packages/web-shell/client/e2e/tasks-display-layer.spec.ts`
   (intentionally omits `@smoke` so the time-bounded PR smoke shards are not
   lengthened; runs in local verification and browser regression).

## Acceptance criteria

- Both Daemon and Managed surfaces render status badges and detail fields
  from `tasks-core`; stop entries and status-action clusters are consumed by
  the Daemon surfaces only (Managed keeps its own request → confirm → resume
  cancel flow — see scope boundaries).
- Daemon screenshots are pixel-identical before/after; Managed badges show
  the shared tone + dot and detail fields the shared stacked layout.
- Tone-composed Daemon detail labels (resume-blocked / error / stopped-because)
  keep the foreground label colour with only the value toned, matching base;
  the label carries the shared class alone so the outcome never depends on
  cross-module CSS import order.
- All existing and new unit tests pass; build/typecheck/bundle pass.
- `tasks-core` boundary test and `chat-core/boundary.test.ts` pass.
- No control appears without its capability; no task kind is relabeled
  across protocols.

## Open questions

- Whether the Daemon keyboard list and Managed card list should later share
  a row primitive is deferred to the S1 container integration; this slice
  deliberately leaves the interaction models per-side.
