# Web Shell Session Overview side pane stack context and navigation

[English](2026-12-17-session-overview-side-stack-navigation.md) | [简体中文](2026-12-17-session-overview-side-stack-navigation.zh-CN.md)

Status: implemented on `feat/web-shell-overview-stack` on top of the S4 stack
impact commit `76bc1c2f7850`; verified locally with focused model, component,
and side-session tests.

## Problem

The right-hand Session Overview side pane can open a session beside the queue,
but it carries no Stack context: the pane header shows only the title, PR
badge, workspace/branch, and queue position. In narrow overlay mode the
overview list is hidden behind the pane, so the reader cannot see where the
active session sits in its stack, which upstream or downstream members it
depends on, or how to jump to another member without closing the pane and
finding it in the list.

## Current state

- `OverviewSideSessionPane` renders a header with title, PR badge, workspace,
  branch, queue position/previous/next, full-screen, new-tab, and close
  actions, followed by the chat body.
- `OverviewWithSideSession` resolves queue navigation from `displayRows` and
  passes `onNavigate` (`useOverviewSideSession.navigateToCard`) into the pane.
- Overview rows already render `OverviewStackBadge` (position pill + chain
  popover) and S4 impact badges (`Waiting upstream`, `N downstream`), but the
  side pane does not consume `SessionCard.stack` or `stackImpact`.
- `SessionOverviewPanel` already keeps `cardsById` (the full pre-filter card
  map) for the overview's own chain popover.

## Goals

1. Show a slim Stack context bar directly below the side pane header when the
   active card belongs to a stack, with the existing `Stack 2/3` position label
   and the full chain ordered bottom to top.
2. Highlight the active member as `(current)` and render the other stack
   members as one-click navigation targets that switch the side pane in place
   through the existing `onNavigate` path.
3. Surface the active card's existing S4 impact context (`Waiting upstream`,
   `N downstream`) in the same bar so it remains visible when the overview list
   is hidden.
4. Reuse existing stack/impact copy keys and session-card data; no new daemon
   requests, endpoints, or polling.

## Non-goals

- Keep the existing navigation actions in the overview, sidebar and chat header.
- No reordering of the queue navigation or new keyboard shortcut; the bar does
  not replace previous/next queue controls.
- No new interactive popover in the side pane; the full chain is rendered
  inline and scrolls horizontally when long.
- No change to `canOpenCardInSidePane` eligibility or untrusted-workspace
  navigation rules.

## Proposed changes

- `overview-model.ts`: share `getStackMemberLabel` across the overview popover
  and side bar. Keep the latest snapshot per PR number and canonical URL
  before ranking deliveries. Prefer the latest active delivery PR, then the latest terminal
  delivery, display label and short id. Derive the number and status from the
  same binding so a merged PR cannot hide an active blocker.
- A single blocked upstream replaces the header's layers icon with a warning
  that stays visible on narrow screens. A tap still opens the upstream directly.
  Put the summary in the button's accessible name only. Where hover text is
  useful, attach it to the visible label hidden from assistive technology.
- Check that the header menu uses the same priority, that refreshing a PR
  updates its details and stack entry together, and that acknowledging a
  comment clears its signal without reopening the view. Read-only chips
  include the summary for screen readers; buttons announce it only once.
- `OverviewStackBadge.tsx`: drop its local label helper in favor of the shared
  `getStackMemberLabel`.
- `OverviewSideStackBar.tsx`: new slim bar rendered only when `card.stack`
  exists. Shows `Stack 2/3` with a tree icon, the chain members separated by
  chevrons, and S4 impact pills at the trailing edge. Current members render as
  a highlighted read-only span; navigable members render as buttons calling
  `onNavigate(member)`; non-openable or missing members stay read-only labels.
- `OverviewSideSessionPane.tsx`: accept `cardsById` and render
  `OverviewSideStackBar` between the archived banner and the chat body.
- `OverviewSplitShell.tsx` / `SessionOverviewPanel.tsx`: thread the existing
  `cardsById` map into `OverviewWithSideSession` and then the side pane.
- `OverviewSideSessionPane.module.css`: add the bar layout, horizontally
  scrollable chain, member/current styles, impact pill styling, and coarse
  pointer minimum heights for member buttons.
- Reuse existing overview message keys: `stackPosition`, `stackCurrent`,
  `stackMember`, `waitingUpstream`, and `downstreamImpactCount`.

## Design decisions

- Use a dedicated slim bar below the header rather than inserting a button into
  the crowded title/meta rows or actions cluster. The bar adds one compact row
  only for stacked sessions and leaves the title truncation, queue counter, and
  touch-target sizing of existing header controls unchanged.
- Render the chain inline instead of reusing the overview popover trigger so
  upstream/downstream members are visible and one click away; member labels
  match the overview popover via the shared `getStackMemberLabel`.
- Keep the current member non-interactive and marked with `(current)`; members
  that lack a loaded card or fail `canOpenCardInSidePane` render as read-only
  labels, while valid members delegate to `navigateToCard` so pane lifecycle,
  provider mounting, and queue counter updates stay on the existing path.
- Pass the full pre-filter `cardsById` map rather than only visible rows, so a
  filtered-out stack member can still be opened from the bar without changing
  the overview filter state.
- Impact badges mirror S4 exactly (`blockedUpstreamCount > 0` for waiting
  upstream; `downstreamCount > 0 && isStackBlockingCard(card)` for downstream
  impact) so the bar and overview rows never disagree.

## Constraints and risks

- The bar is hidden entirely for sessions without a stack, so non-stacked
  sessions keep the existing header/body layout.
- Long chains scroll horizontally inside the chain container instead of
  widening the pane or wrapping into multiple lines on desktop.
- On coarse pointers, member buttons get the same 44px minimum target height as
  other pane controls; the bar becomes correspondingly taller only in stacked
  sessions.
- Missing members fall back to a short id read-only label; navigation never
  closes or reorders the overview list.

## Validation

- `overview-side-session.test.tsx`: a three-member stack opened at the middle
  member renders `2/3`, marks `#702 (current)`, and shows `Waiting upstream`;
  clicking the upstream member switches the pane to the base member, updates the
  bar to `1/3` with `2 downstream`; clicking the top member switches the pane
  again.
- Existing overview model, controls, and i18n suites cover the shared
  `getStackMemberLabel`, stack impact fields, and reused copy across all five
  locales.
- Focused unit/component tests plus web-shell build, typecheck, and lint on
  changed files.

## Acceptance criteria

- A stacked session opened in the side pane shows a Stack bar with position,
  full chain, and current-member highlight; a non-stacked session shows no bar.
- Clicking a navigable stack member in the bar switches the side pane to that
  member and updates the current highlight and impact pills without closing the
  pane.
- S4 impact context matches the overview row for the same active card.
- Existing pane header controls, queue navigation, and focus/Escape behavior
  remain intact, with no new daemon requests.

## Follow-ups

No further planned slices in this Session Overview stack series. Optional
future work: side-pane stack popover parity, queue priority reordering, and
per-member artifact/PR quick links.
