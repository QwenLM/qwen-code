# Web Shell Session Overview stack visibility

[English](2026-12-16-session-overview-stack-visibility.md) | [简体中文](2026-12-16-session-overview-stack-visibility.zh-CN.md)

Status: implemented on `feat/web-shell-overview-stack`, based on
`8c7e1097e5f7`; verified locally with focused model, component, and i18n tests.

## Problem

Session Overview handles parent/child relations through its opt-in
"Group sub-sessions" toggle, but it does not surface Stack relations. A user
triaging dozens of parallel sessions and stacked pull requests cannot see which
overview row belongs to a dependency chain, where it sits in that chain, or
filter the queue down to stacked work.

## Current state

- `deriveSessionStacks()` in
  `packages/web-shell/client/components/sidebar/session-stack.ts` derives
  stacked-session relations from three sources, strongest first: a downstream
  PR whose `baseRefName` matches an upstream PR's `headRefName` in the same
  repository, a worktree or branch whose `baseBranch` matches another session's
  branch in the same workspace, and explicit `dependsOnSessionIds` within the
  same workspace. Only groups with at least two sessions become a stack.
- The sidebar and `SessionStackHeaderEntry` consume that derivation. The
  Session Overview does not.
- `deriveSessionCards()` builds the overview card set from the merged session
  catalog. Workspace, search, model/channel, and status filters run afterwards;
  `buildOverviewDisplayRows()` then applies optional parent grouping, sorting,
  and pagination.

## Goals

1. Show the existing `position/size` stack pill on every Session Overview row
   that belongs to a stack, matching the sidebar marker.
2. Open the stack dependency chain from that pill, ordered bottom to top, with
   each member labeled by its latest non-review PR number or else its session
   name; mark the current member and let the other members open through the
   overview's existing navigation path.
3. Add a "Stack only" triage toggle that keeps only stacked sessions and keeps
   the status filter counts consistent with that subset.
4. Derive stack membership from the full merged session set before overview
   filters run, so hiding sibling members through search, status, or pagination
   never renumbers the remaining members.

## Non-goals

- No new stack grouping mode, stack-wide aggregate, or stack sort order; those
  belong to follow-up slices.
- No new stack derivation algorithm or backend endpoint; reuse
  `deriveSessionStacks()` and the data already published on session summaries.
- No stack integration for the separate Managed fleet section and no stack
  summary added to collapsed parent groups.
- The "Stack only" toggle is not persisted across reloads.

## Proposed changes

- `overview-model.ts`: `SessionCard` gains an optional `stack`
  (`SessionStackInfo`). `deriveSessionCards()` calls `deriveSessionStacks()`
  once on its input session list and attaches the result per card. This happens
  before any overview view filter.
- `overview/OverviewStackBadge.tsx`: renders a compact pill showing
  `position/size` and a Radix Popover containing the dependency chain. Trigger
  clicks and popover clicks stop propagation so they never open the originating
  row. Chain entries use the same latest non-review PR label rule as the
  sidebar; the current member is non-clickable, other loaded members invoke the
  overview `openSession` callback, and missing members stay as read-only labels.
- `SessionOverviewPanel.tsx`: index all cards by session id for chain labels and
  navigation, render the badge in the title cell, and add the `stackOnly` view
  filter between `searchedCards` and `countOverviewFilters`/status filtering.
  Changing it resets pagination, details, and row selection like the other view
  filters. Add the toolbar toggle and treat an empty stack-only result as
  filtered-empty rather than onboarding-empty.
- `SessionOverviewPanel.module.css`: add the pill styling using the existing
  semantic tokens and muted foreground treatment.
- `overview-messages.ts`: add the stack position, member action, current marker,
  and stack-only toggle copy in EN, ZH, ZH-TW, RU, and AR.

## Design decisions

- Stacks are derived inside `deriveSessionCards()` because it still has the raw
  `DaemonSessionSummary[]` carrying `branch` and `dependsOnSessionIds`; the UI
  only needs the resulting optional field on `SessionCard`. Deriving there also
  guarantees numbering is independent of every later view filter.
- "Stack only" is layered after model, workspace, and search filters and before
  status filtering and counts. This keeps every filter chip count equal to what
  the user would see after clicking it within the current stack-only result.
- The toggle is an ephemeral triage control and defaults to off, matching the
  other non-persisted view controls; only the existing parent-grouping
  preference stays persisted.
- The chain order is the existing derivation's bottom-to-top chain, not a
  priority or execution order. A stack may branch, so entries are presented as
  a numbered chain with clickable members rather than as a scheduling queue.
- Member labels prefer the latest non-review PR to match the sidebar; a session
  with only review bindings falls back to its display label.

## Constraints and risks

- Stack detection depends on data the daemon already publishes (`headRefName`,
  `baseRefName`, `worktree.baseBranch`, `branch.baseBranch`, and
  `dependsOnSessionIds`). Older payloads without those fields degrade to no
  stack and never create false edges.
- A member hidden by search, status, or model filtering still appears in the
  popover chain and can be opened because the panel holds the full card set. Its
  pill keeps the full-stack position and size.
- With parent grouping enabled, a collapsed parent row shows its own stack pill
  if the parent is a stack member; hidden stacked children remain reachable from
  the chain popover. Stack-to-parent aggregation is intentionally deferred.
- This is a client-only derivation over the existing catalog: no additional
  network requests, polling, or daemon state are introduced.
- The pill adds one compact inline item to the title row, not a new row or line,
  so mobile row density is preserved. On coarse pointers the pill trigger and
  dependency-chain member buttons expand their hit areas to at least 44px
  without changing the desktop pill or row height.

## Validation

- `overview-model.test.ts`: derives card stacks from a stacked PR chain, from a
  worktree base, and from explicit `dependsOnSessionIds`; leaves solo sessions
  without a stack.
- `overview-controls-and-filters.test.tsx`: asserts pill text/position, stable
  numbering after a status filter hides siblings, stack-only filtering, chain
  popover labels/current marker, and opening an upstream member through the
  existing overview callback.
- `overview-i18n.test.ts`: verifies the new keys exist in all five locale
  catalogs with matching structure and placeholders.
- Focused unit/component tests plus workspace build and typecheck.

## Acceptance criteria

- Every row in a stack of at least two sessions shows the same
  `position/size` value as the sidebar; solo rows are unchanged.
- Status or search filters that hide sibling members do not change the displayed
  stack position or size.
- Clicking the pill opens the full chain without opening the source row;
  clicking another chain member navigates through the existing overview session
  open path; the current member is marked and not clickable.
- Enabling "Stack only" displays only sessions with a derived stack, and status
  filter counts match that subset.
- All five shipped locales define the new copy, and no new daemon requests or
  polling are added.

## Follow-ups

- S2: implemented in
  [2026-12-17-session-overview-stack-grouping.md](2026-12-17-session-overview-stack-grouping.md).
- S3: extend parent and stack aggregates with progress and blocker summaries.
- S4: surface upstream blockers and downstream impact counts for triage.
- S5: show stack context and navigation in the right-hand side session pane.
