# Web Shell Session Overview stack upstream blockers and downstream impact

[English](2026-12-17-session-overview-stack-impact.md) | [简体中文](2026-12-17-session-overview-stack-impact.zh-CN.md)

Status: implemented on `feat/web-shell-overview-stack` on top of the S3 group
progress commit `1eb261e0ed51`; verified locally with focused model, component,
and i18n tests.

## Problem

Session Overview shows stack positions and group-level blocker counts, but it
does not connect an upstream blocker to the downstream sessions that wait on it.
A failing lower stack member and three downstream sessions waiting on it look
like four independent problems in the flat queue, so the user cannot tell which
row is the source to fix first or how far its blast radius reaches.

## Current state

- `SessionCard.stack` carries `upstreamSessionIds`, `downstreamSessionIds`,
  `stackPosition`, `stackSize`, and the bottom-to-top `stackChain`.
- S3 added `blocked` (unique sessions waiting on user, with a turn error, or
  with a PR needing action), `queued`, `merged`, and `mergeReady` to
  `OverviewChildAggregate`.
- No card-level field tells a downstream member that an upstream member is
  blocked, and no row or group badge reports how many downstream members a
  blocked member affects.

## Goals

1. Derive per-card `stackImpact` (`blockedUpstreamCount`, `downstreamCount`)
   from the full pre-filter card set by walking `upstreamSessionIds` /
   `downstreamSessionIds` transitively.
2. Mark stacked rows with `Waiting upstream` when any upstream stack member has
   an active blocker, and mark blocking rows with `N downstream` when they have
   non-merged downstream members.
3. Add `downstreamAffected` to `OverviewChildAggregate` (visible included
   members with a blocked upstream) and show it as a group badge.
4. Treat merged stack members as neither waiting nor blocking sources, and
   exclude merged downstream members from `downstreamCount`.
5. Keep the existing stack pill, dependency-chain popover, grouping modes, and
   blocker detail badges unchanged.

## Non-goals

- No automatic reordering, priority scoring, auto-unblocking, or cross-stack
  dependency analysis.
- No new daemon field, endpoint, or polling; all counts derive from loaded
  session cards and existing stack metadata.
- No interactive drill-down from the new badges.
- Group aggregates still count only visible included members; hidden members
  are reflected only in the pre-filter per-card `stackImpact` counts.
- No change to the S3 `blocked` count definition.

## Proposed changes

- `overview-model.ts`:
  - Export `SessionStackImpact` and attach optional `stackImpact` to
    `SessionCard` inside `deriveSessionCards()` after cards are built and before
    sorting.
  - Extract `hasBlockingCondition()` and export `isStackBlockingCard()`: a card
    is a blocking stack source when it has `needsApproval`, `askUserQuestion`,
    `error`, or `hasPrNeedsAction`, and its `prSummary.kind` is not `merged`.
  - Walk each card's direct `upstreamSessionIds` and `downstreamSessionIds`
    transitively (`collectStackRelatives`): `blockedUpstreamCount` counts
    blocking upstream ancestors (zero when the card itself is merged);
    `downstreamCount` counts non-merged downstream descendants.
  - Add `downstreamAffected` to `OverviewChildAggregate`, incremented for each
    included member whose `stackImpact.blockedUpstreamCount > 0`.
- `OverviewProgressBadges.tsx`: render a group `N downstream` warning pill when
  `downstreamAffected > 0`, with desktop
  `data-web-shell-overview-child-downstream` hook; mobile reuses the wrapping
  strip.
- `SessionOverviewPanel.tsx`: render a `Waiting upstream` outline badge
  (`data-web-shell-overview-waiting-upstream`) when
  `blockedUpstreamCount > 0`; render an `N downstream` outline badge
  (`data-web-shell-overview-downstream-impact`) on blocking cards with
  `downstreamCount > 0`, except on a stack group root row where the group badge
  already carries the aggregate.
- `overview-messages.ts`: add `waitingUpstream` and `downstreamImpactCount` in
  EN, ZH, ZH-TW, RU, and AR.

## Design decisions

- Upstream blocking means an active blocker, not merely an unmerged open PR;
  otherwise every in-progress stack would mark all downstream members as
  waiting. A downstream member shows `Waiting upstream` only when an ancestor
  has an active blocker.
- `stackImpact` is computed from the full card set before overview filters so
  hiding an upstream member through search/status does not hide the fact that a
  visible downstream member is waiting. Group aggregates continue to count only
  visible included members, matching S2/S3.
- Both `Waiting upstream` and `N downstream` walk the stack's direct
  `upstreamSessionIds` / `downstreamSessionIds` edges transitively instead of
  using linear `stackChain` positions, so parallel siblings based on the same
  base are not treated as each other's upstream or downstream.
- A merged card is excluded as a blocking source and does not itself wait
  upstream; merged downstream members are excluded from `downstreamCount` so
  blast radius counts only work that can still be affected.
- The stack group root suppresses its per-row downstream badge because the
  group-level `N downstream` pill counts the affected visible members; flat
  rows and expanded stack children keep the row badge.
- Badges are read-only `Badge` outlines; no new click behavior or popover is
  added in this slice.

## Constraints and risks

- `stackImpact` depends on the `upstreamSessionIds` / `downstreamSessionIds`
  edges from `deriveSessionStacks()`; an edge pointing at a session missing
  from the loaded card set is skipped when counting.
- Merged detection uses the existing best-PR summary, so a merged PR with a
  follow-up open PR is not treated as merged progress.
- A blocked member with downstream members already merged correctly shows fewer
  affected downstream sessions.
- No new network requests, daemon state, or persistence are introduced.

## Validation

- `overview-model.test.ts`: four-member chain asserts transitive
  `blockedUpstreamCount`/`downstreamCount`, aggregate `downstreamAffected`,
  merged member exclusion as blocker/waiting source, and merged downstream
  exclusion from downstream count; branching stacks (parallel PR siblings with
  the same base in either page order, and explicit `dependsOnSessionIds`
  siblings) assert siblings are not counted as each other's upstream or
  downstream; existing aggregate equality fixtures updated.
- `overview-controls-and-filters.test.tsx`: flat rows show `2 downstream` on the
  blocking row and `Waiting upstream` on the two downstream rows; stack grouping
  shows the group `2 downstream` badge while suppressing the root's per-row
  badge; a zh-CN component test covers `影响 N 下游` and `等待上游`.
- `overview-i18n.test.ts`: key parity and placeholder checks across all five
  locales.
- Focused unit/component tests plus web-shell build, typecheck, and lint on
  changed files.

## Acceptance criteria

- A stacked card with an active blocker upstream shows `Waiting upstream`; a
  blocking card with non-merged downstream members shows `N downstream`.
- A stack group with visible members waiting on an upstream blocker shows the
  group `N downstream` badge.
- Merged members are neither waiting nor blocking sources and are excluded from
  downstream impact counts.
- Existing stack pills, chain popover, grouping modes, and S3 progress/blocker
  summaries remain intact with no new daemon requests.

## Follow-ups

- S5: implemented in
  [2026-12-17-session-overview-side-stack-navigation.md](2026-12-17-session-overview-side-stack-navigation.md).
