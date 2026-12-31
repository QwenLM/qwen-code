# Web Shell Session Overview stack grouping

[English](2026-12-17-session-overview-stack-grouping.md) | [简体中文](2026-12-17-session-overview-stack-grouping.zh-CN.md)

Status: implemented on `feat/web-shell-overview-stack` on top of the S1 stack
visibility commit `32c068ed45e8`; verified locally with focused model, component,
and i18n tests.

## Problem

Session Overview can regroup rows by parent/child relation and can filter to
stacked sessions, but a stack still renders as a flat list of independent rows.
When several stacks are in flight, the queue makes the user reconstruct each
dependency chain by reading `1/4`, `2/4`, `3/4` pills, and it gives no
stack-level view of how many sessions a stack contains or how much attention
the whole stack needs.

## Current state

- S1 attaches `SessionStackInfo` to every `SessionCard` in
  `deriveSessionCards()` before view filters run, renders a `position/size`
  pill with a dependency-chain popover, and adds the temporary "Stack only"
  filter.
- `buildOverviewDisplayRows()` supports only flat rows and parent/child
  grouping. Parent grouping aggregates children's attention, error, running,
  background, and PR-alert counts under the parent row.
- The existing grouping preference key
  `qwen-web-shell-session-overview-group-by-parent` stores `'1'` for parent
  grouping and `'0'` otherwise.

## Goals

1. Replace the two-state parent-group toggle with three mutually exclusive
   overview modes: flat, parent grouping, and stack grouping.
2. In stack grouping, fold each stack's visible members under its bottom visible
   member, keep expanded members in stack-chain order, and expose expand/collapse
   controls with stack-specific labels.
3. Show a stack-group count badge and stack-wide status aggregates (attention,
   error, running, background, PR alerts) on the stack root row, including both
   the root and its visible members.
4. Preserve existing parent-grouping behavior and saved preferences while
   persisting the new stack mode.

## Non-goals

- No synthetic group header row, stack-level selection reordering, or new table
  column. The bottom member is the group's root row.
- No cross-workspace stack grouping change and no server/daemon work; grouping
  uses the derived stacks already present on visible cards.
- Stack grouping does not change the S1 `stackOnly` filter semantics or
  dependency-chain popover.
- No blocker/impact scoring, priority queue, or side-pane stack navigation;
  those remain later slices.

## Proposed changes

- `overview-model.ts`:
  - Extend `OverviewDisplayRow` with `groupKind?: 'parent' | 'stack'`.
  - Add `groupByStack?: boolean` to `buildOverviewDisplayRows()`. Flat rows are
    returned only when both flags are off; stack grouping builds rows from
    visible cards with `stack` and `stackSize >= 2`.
  - Stack members are grouped by `stackChain`; the first visible chain member
    becomes the root, and remaining members appear as depth-1 rows in chain
    order when expanded. A stack with only one visible member stays ungrouped.
  - The stack aggregate counts all visible members (including the root). Group
    placement uses the minimum status priority across members, then latest
    update time, then root session id; time sorting uses the group's latest time
    for descending order and earliest time for ascending order.
  - Add `OverviewGrouping = 'flat' | 'parent' | 'stack'` preference helpers.
    The legacy key now stores `'1'` (parent), `'stack'`, or `'0'` (flat), so a
    previously saved parent preference remains valid.
- `OverviewProgressBadges.tsx`: `OverviewGroupBadges` and
  `OverviewMobileProgressStrip` accept `groupKind`. Stack groups use a stack
  icon and the new stacked-session count label while keeping the existing
  anomaly pills; parent groups are unchanged.
- `SessionOverviewPanel.tsx`: hold the three-way grouping state, add the
  toolbar "Group by stack" toggle with mutual exclusion against parent grouping,
  pass `groupByStack` to row building and `manualSorting`, use stack-specific
  expand/collapse labels, and pass `groupKind` to desktop and mobile badges.
- `overview-messages.ts`: add stack-group toggle, expand/collapse, group count,
  and hint copy in EN, ZH, ZH-TW, RU, and AR.

## Design decisions

- Reuse the real bottom member as the group root instead of introducing a
  synthetic header row. This preserves row identity, selection, actions, model
  switching, side-pane navigation, and table sorting semantics with a small,
  localized change.
- Group only visible members, so the "Stack only" and status/search filters
  remain truthful. The S1 pill still shows full-stack position and size, and the
  chain popover still lists hidden members.
- Aggregate all visible members for a stack group, unlike parent grouping,
  whose badges summarize children only. The root row's own status stays visible
  while the stack badge answers "what does this whole stack need?".
- Keep expanded stack children in chain order regardless of status/time sorting;
  the chain is a dependency order, not a priority order. Explicit time sorting
  only affects placement of groups and ungrouped rows.
- Share the existing preference key by encoding stack mode as `'stack'` rather
  than adding a second key that could drift out of sync with the old one.

## Constraints and risks

- If filtering hides the original bottom member, the next visible chain member
  becomes the root and the group count reflects visible members; the position
  pill continues to show the full-stack `position/size`.
- Parent and stack modes are mutually exclusive in the panel; if a model caller
  passes both flags, stack grouping takes precedence.
- Stack grouping ignores `parentSessionId`; switching back to parent grouping
  restores the existing parent tree with no data mutation.
- No additional network requests or polling are introduced.

## Validation

- `overview-model.test.ts`: stack aggregation, chain-order expansion, hidden
  bottom re-rooting, single-visible-member fallback, and preference round-trip
  across flat/parent/stack modes.
- `overview-controls-and-filters.test.tsx`: mutual exclusion between parent and
  stack toggles, stack root aggregate badges and aria labels, expanded chain
  order, stack-only intersection, and stack-mode persistence across remounts;
  the zh-CN component test covers the new labels.
- `overview-i18n.test.ts`: key parity and placeholder checks across all five
  locales.
- Focused unit/component tests plus web-shell build, typecheck, and lint on
  changed files.

## Acceptance criteria

- The toolbar offers flat (neither toggle active), parent grouping, and stack
  grouping, with at most one grouping toggle active at a time.
- Stack grouping collapses each stack with at least two visible members under
  its bottom visible member; expanding shows remaining members in chain order.
- The stack root row displays a stacked-session count badge and stack-wide
  attention/error/running/background/PR-alert pills; stack expand/collapse
  accessible names use stack wording.
- Stack mode persists across reloads, and a saved parent preference still opens
  in parent mode.
- Existing parent grouping, S1 stack pill/chain popover, and stack-only filter
  behavior remain intact with no new daemon requests.

## Follow-ups

- S3: implemented in
  [2026-12-17-session-overview-group-progress.md](2026-12-17-session-overview-group-progress.md).
- S4: surface upstream blockers and downstream impact counts for triage.
- S5: show stack context and navigation in the right-hand side session pane.
