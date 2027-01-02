# Web Shell Sidebar Sub-Session Multi-Status Rollup (S1–S3)

[English](ws-subsession-status-summary.md) | [简体中文](ws-subsession-status-summary.zh-CN.md)

Status: Implemented (S1 + S2 + S3)

## Problem Statement

When a parent session manages dozens of sub-sessions in the Web Shell sidebar
(for example, 62 derived sessions), the parent row currently displays only a
bare count once expanded (or a single highest-priority ratio `count/total` while
collapsed). In desktop compact tree rows (`.compactTreeRow`), the leading gutter
is occupied by the disclosure chevron, so the parent session's own status icon
(`.sessionStatusSlot`) renders inline right next to the bare child count
button. This causes three usability issues:

1. **Ambiguous ownership**: A running parent next to an expanded bare count
   renders as `◌ 62`, which reads as "62 sub-sessions running" when `◌` actually
   belongs to the parent itself.
2. **Lost rollup on expansion**: Expanding a parent reveals only the bounded
   preview (5 children on desktop, 3 on touch) while hiding the rest behind
   `Show N more`, yet `SessionTreeToggleButton` drops its status rollup as soon
   as `tree.expanded` becomes `true`.
3. **Single-status blindness**: `summarizeSessionTreeChildStatus` tracks only
   one highest-priority status and discards counts for concurrent running,
   attention (approval / input), error, continuation, finished-unread, and idle
   children, both in the row control and in the hover details popover.

## Goals

- **S1 — Persistent aggregation & parent/child separation**: Compute full
  mutually exclusive child status counts (`SessionTreeChildStatusCounts`) in a
  single pass, keep the rollup visible on the parent toggle in both collapsed
  and expanded states, and visually separate the parent session's own
  `.sessionStatusSlot` from the child summary pill.
- **S2 — Compact multi-status display with narrow adaptation**: Render non-zero
  operational status segments inline inside `SessionTreeToggleButton`
  (`running`, `attention = approval + input`, `error`, `continuation`, with
  `unread` fallback when no higher-priority active status is present) followed
  by a hairline divider and total count (`◌ 5  ◉ 2  ⚠ 1 │ 62`), hiding zero
  values, preserving single-line row height, and progressively collapsing lower-
  urgency segments on narrow containers.
- **S3 — Hover/sheet/dialog breakdown & accessibility**: Enrich
  `SessionDetailsContent` (surfaced by `SessionDetailsTooltip` on desktop hover,
  `SessionActionSheet` on touch, and the desktop details dialog) with a full
  per-status breakdown of sub-sessions (including `Idle` so idle is never
  conflated with completed success), and expose the full non-idle breakdown in
  the toggle button's `aria-label` and `title`.

## Non-Goals (Follow-Up Slices)

- **S4 (Deferred)**: Click-to-filter individual status segments directly in the
  sidebar.
- **S5 (Deferred)**: Optional micro segmented progress bar.
- No new backend APIs or extra polling; all counts derive strictly from the
  already-loaded `DaemonSessionSummary` tree children and existing unread/
  continuation signals.

## Proposed Design

### 1. Data Model (`sessionTree.ts`, `useSessionTree.ts`, `scheduled-task-session-groups.ts`)

Add a pure counts structure in `sessionTree.ts`:

```ts
export interface SessionTreeChildStatusCounts {
  total: number;
  running: number;
  approval: number;
  input: number;
  continuation: number;
  error: number;
  unread: number;
  idle: number;
}
```

- `summarizeSessionTreeChildStatus(children, isSessionUnread, continuationSessionIds)`
  performs one pass over `children` and returns `{ status, count, counts }`,
  preserving the existing precedence
  (`approval > input > continuation > error > running > unread`) and
  maintaining the invariant
  `running + approval + input + continuation + error + unread + idle === total`.
- `SessionTreeRow` and `SessionTreeRenderOptions` gain
  `childStatusCounts?: SessionTreeChildStatusCounts`.
- `useSessionTree` forwards `row.childStatusCounts` through `renderOptions` and
  accepts optional `continuationSessionIds` in `buildRows`.
- `groupedScheduledTaskWaiting` returns per-run child session ID sets and
  `withScheduledTaskRoots` passes them directly into `buildRows` so each child
  is classified once without double-counting across buckets (scalar maps remain
  supported via an idempotent `mergeContinuationChildStatusCounts` fallback).
- `completedChildGoals` stays collapsed-only (all children idle and carrying
  goals), matching existing goal-progress behavior.

### 2. Compact Multi-Status Toggle (`SessionTreeControls.tsx`, `WebShellSidebar.module.css`)

Update `SessionTreeToggleButton` so it always reflects `tree.childStatus` and
`tree.childStatusCounts` regardless of `tree.expanded`:

- **Backward compatibility**: If a caller supplies `childStatus` without
  `childStatusCounts`, synthesize minimal display state without fabricating a
  misleading count.
- **Single child (`childCount === 1`)**: Render `[indicator] 1` (or
  `Continue 1` for continuation) without a redundant `│ 1` divider.
- **All children idle**: Render only `{childCount}` with no `data-child-status`.
  When a compact parent row has its own non-empty `.sessionStatusSlot`, apply a
  subtle neutral pill border/background and extra leading separation so
  `◌  [ 62 ]` cannot be misread as "62 running".
- **Multi-child with non-idle status (`childCount > 1`)**:
  - Primary segments rendered left-to-right when non-zero:
    1. `running`: `<RunningRingIcon />` + count (`--session-running-color`)
    2. `attention` (`approval + input`): haloed dot + count
       (`--session-approval-color` if `approval > 0`, else
       `--session-question-color`)
    3. `error`: `<TriangleAlertIcon />` + count (`--session-error-color`)
    4. `continuation`: `t('sidebar.continuationNeededShort')` + count
       (`--session-continuation-color`)
  - Fallback segment: if all four primary counts are zero and `unread > 0`,
    render the `unread` dot + count (`--session-running-color`).
  - Divider + total: `<span className={styles.sessionTreeStatusDivider} />`
    followed by muted `{childCount}`.
  - Each segment carries `data-child-status-segment` for independent semantic
    coloring and `data-child-status-rank` (`1` = highest urgency by
    `attention > continuation > error > running > unread`).
  - Multi-segment pills set `data-child-status-multi="true"` and use the theme
    card/popover surface (`var(--card)` / `var(--popover)`) so blue,
    orange/amber, red, and muted total text all stay >= 4.5:1 (WCAG 2.1 AA) in
    both light and dark themes across resting, selected, and hover states.
- **Narrow responsiveness**:
  - Parent rows (`[data-has-tree-toggle='true']`) across primary, secondary,
    selection, and fanout lists declare
    `container-type: inline-size; container-name: session-row;` (combining
    `compact-pr-row session-row` when `.compactPrMarkers` is present).
  - Under `@container session-row (max-width: 255px)` or
    `.sidebar.mobileOpen[data-narrow]`, hide segments with
    `data-child-status-rank` >= `3` (keep top-2 highest-urgency segments +
    total).
  - Under `@container session-row (max-width: 215px)` or
    `.sidebar[data-ultra-narrow]`, hide segments with
    `data-child-status-rank` >= `2` (keep the #1 highest-urgency segment +
    total).
- **Accessible description**:
  - `aria-label` and `title` list the total followed by every non-zero non-idle
    status (`running`, `approval`, `input`, `continuation`, `error`, `unread`),
    keeping the existing concise single-child phrasing when `childCount === 1`.

### 3. Hover / Sheet / Dialog Breakdown (`SessionDetailsChildStatusBreakdown.tsx`, `SessionDetailsTooltip.tsx`, `SessionActionSheet.tsx`, `WebShellSidebar.tsx`)

- Add a focused sibling component `SessionDetailsChildStatusBreakdown.tsx` to
  keep `SessionDetailsTooltip.tsx` under the 2,000-line soft limit and
  `WebShellSidebar.tsx` within the +30 net line hard guard.
- Inside `[data-web-shell-session-details-children]`, keep the existing
  `ListTreeIcon` + `sidebar.subSessions` header row. When `childStatusCounts`
  with `total > 0` is provided, render an indented semantic `<ul>`
  (`[data-web-shell-session-details-child-statuses]`) listing every non-zero
  bucket in operational order:
  1. `running` (`sidebar.running`) — `<RunningRingIcon />`
  2. `approval` (`sidebar.waitingForApproval`) — `<ShieldAlertIcon />`
  3. `input` (`sidebar.userInputNeeded`) — `<CircleHelpIcon />`
  4. `continuation` (`sidebar.continuationNeeded`) — status dot
  5. `error` (`sidebar.subSessionStatusError`) — `<TriangleAlertIcon />`
  6. `unread` (`sidebar.completedUnread`) — status dot
  7. `idle` (`sessionsOverview.status.idle`) — hollow muted circle
- All labels reuse existing i18n keys already present across all six locales
  (`en`, `zh-CN`, `zh-TW`, `ja`, `ru`, `ar`).
- Thread `childStatusCounts` through `SessionDetailsTooltip`,
  `SessionActionSheet`, and `detailsDialogModel` in `WebShellSidebar.tsx`.

## Design Decisions & Rationale

- **Reuse `SessionDetailsTooltip` instead of adding a nested tooltip on the
  toggle button**: The parent row is already wrapped in
  `SessionDetailsTooltip`, which opens on desktop hover (including hovering the
  toggle pill) and shares `SessionDetailsContent` with touch `SessionActionSheet`
  and the desktop details dialog. Avoiding a second nested popover eliminates
  competing hover targets and automatically delivers parity across desktop,
  touch, and dialog surfaces.
- **Aggregate `approval + input` in the compact pill, split them in S3 details**:
  In a narrow sidebar row, both represent "human action required"; combining
  them keeps the pill compact while S3 hover details and `aria-label` preserve
  exact counts for `Waiting for approval` and `User input needed`.
- **Keep `.compactTreeRow .sessionStatusSlot` static**: Existing CSS contract
  tests pin the 30px title alignment axis and static status slot in compact tree
  rows. Separating parent status from child rollup via pill framing and spacing
  preserves every layout contract while eliminating `◌ 62` ambiguity.

## Constraints & Risks

- **Oversized file guards**: `WebShellSidebar.tsx` (>5,000 lines, max +30 net)
  and `SessionDetailsTooltip.tsx` (~2,140 lines, >2,000 soft ratchet). Mitigated
  by extracting `SessionDetailsChildStatusBreakdown.tsx` and limiting
  `WebShellSidebar.tsx` to minimal prop plumbing and a shared live helper.
- **Existing CSS & unit test contracts**: `WebShellSidebar.css.test.ts` and
  `WebShellSidebar.mobile-tree.css.test.ts` pin `.sessionTreeToggle` sizing,
  reduced-motion spin stop, and status tint fills. Keep base selectors intact
  and add new assertions in dedicated topic tests.
- **RTL & reduced motion**: All spacing uses CSS logical properties; running
  ring animation honors `prefers-reduced-motion: reduce` on both
  `[data-child-status='running']` and `[data-child-status-segment='running']`
  as well as inside `SessionDetailsChildStatusBreakdown`.

## Validation Plan & Acceptance Criteria

1. Unit tests verify:
   - `summarizeSessionTreeChildStatus` and `buildSessionTree` produce exact
     mutually exclusive `childStatusCounts` summing to `total`, including
     scheduled-task `continuation` merging.
   - `SessionTreeToggleButton` retains multi-status rollup in both collapsed and
     expanded states, hides zero counts, renders distinct DOM indicators for
     running/attention/error/unread/continuation, emits `data-child-status-rank`,
     keeps single-child and all-idle formatting clean, and outputs complete
     accessible descriptions.
   - `SessionDetailsTooltip`, `SessionActionSheet`, and `SessionDetailsContent`
     render the non-zero per-status breakdown (including `Idle`) when
     `childStatusCounts` is provided, and remain backward-compatible when only
     `childSessionCount` is passed.
   - CSS contract tests pin parent/child visual separation, multi-status segment
     colors, narrow/ultra-narrow container rules, and `prefers-reduced-motion`.
2. Real browser verification in Chromium (both light and dark themes, desktop
   normal width, narrow width, and hover details) confirms no clipping, no row
   height growth, clear parent/child status separation, and readable contrast.
3. Build, typecheck, lint, format, and `ts-file-size-ratchet.mjs` /
   `check-test-file-size.mjs` pass cleanly.
