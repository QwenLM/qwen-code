# Web Shell Session Overview group progress and blocker summaries

[English](2026-12-17-session-overview-group-progress.md) | [简体中文](2026-12-17-session-overview-group-progress.zh-CN.md)

Status: implemented on `feat/web-shell-overview-stack` on top of the S2 stack
grouping commit `07a808fcba58`; verified locally with focused model, component,
and i18n tests.

## Problem

Group roots in Session Overview show per-category counts (attention, error,
running, background, PR alerts) but no sense of how far a parent group or stack
has progressed, how much work is queued across its members, or how many
distinct sessions are blocked. With a large group the reader has to add up
several badges and cross-check the members themselves.

## Current state

- `OverviewChildAggregate` carries `total`, `attention`, `error`, `running`,
  `background`, and `prAttention` for parent groups (children only) and stack
  groups (all visible members).
- Every `SessionCard` already keeps `prSummary` (including `merged` and
  `mergeReady`), `hasPrNeedsAction`, `pendingPromptCount`, and session status.
- `OverviewGroupBadges` renders the category counts on desktop and inside the
  mobile progress strip; nothing summarizes merge progress, queued prompts, or
  a deduplicated blocked total.

## Goals

1. Extend `OverviewChildAggregate` with merge progress (`merged`,
   `mergeReady`), queued prompt count (`queued`), and deduplicated blocked
   session count (`blocked`).
2. Render a single positive progress pill on group roots combining
   `merged/total merged` and, when present, `· N ready`.
3. Render a top-line `N blocked` pill when any visible member needs
   intervention, alongside the existing per-category pills.
4. Render `+N queued` when visible members have pending prompts, reusing the
   existing per-card queued wording.
5. Keep parent-group (children-only) and stack-group (all visible members)
   semantics aligned with the existing aggregate scope and support both desktop
   and mobile badges.

## Non-goals

- No upstream-waiting or downstream-impact logic; that remains S4.
- No new per-card status, daemon field, endpoint, or polling.
- No changes to existing attention/error/running/background/PR-alert detail
  pills, filters, counts, or grouping behavior.
- No interactive popover or drill-down from the new summary pills.
- Progress is PR-based, not a claim that a session is "finished" without a PR.

## Proposed changes

- `overview-model.ts`: extend `OverviewChildAggregate` with `queued`, `merged`,
  `mergeReady`, and `blocked`. In `accumulateAggregate()`:
  - add `pendingPromptCount` to `queued`;
  - count `prSummary.kind === 'merged'` in `merged`;
  - count `prSummary.kind === 'mergeReady'` in `mergeReady`;
  - count a card once in `blocked` when it is waiting on user, has a turn
    error, or has `hasPrNeedsAction`.
- `OverviewProgressBadges.tsx`: render the combined progress pill when
  `merged > 0 || mergeReady > 0` with the success tone and merge icon, then the
  blocked pill when `blocked > 0`, and the queued pill when `queued > 0`.
  Desktop pills expose `data-web-shell-overview-child-progress`,
  `-ready`, `-blocked`, and `-queued` hooks; mobile renders the same text in the
  wrapping mobile strip.
- `overview-messages.ts`: add `groupMergedCount`, `groupMergeReadyCount`, and
  `groupBlockedCount` copy in EN, ZH, ZH-TW, RU, and AR; reuse the existing
  `sessionsOverview.progress.queued` key for queued prompts.

## Design decisions

- `merged` uses the existing best open-or-merged PR summary: it counts sessions
  whose bound PRs are merged with no follow-up open PR, so the denominator
  `total` stays the group's visible member count (children for parent groups,
  all visible members for stack groups).
- `mergeReady` counts sessions whose best open PR is ready to merge, separate
  from merged progress; both are shown in one pill to keep row width bounded.
- The progress pill is omitted when both `merged` and `mergeReady` are zero, so
  groups without merge progress do not carry a permanent `0/N merged` badge.
- `blocked` counts unique sessions, not blocker categories. A session that is
  both an error and a PR alert contributes one blocked session while the
  existing detail pills still show each category count.
- `queued` sums `pendingPromptCount`, matching the existing card-level
  `+N queued` label and the underlying "admitted, not yet finished" meaning.
- Existing detail pills stay intact so the new summary adds top-line
  orientation without removing the breakdown.

## Constraints and risks

- Hidden members (filtered out or collapsed) remain excluded from group
  aggregates, as in S2; the group's stack pill still shows full-stack position.
- `mergeReady` inherits the conservative freshness rule of `derivePrAttention`
  (requires a fresh comment observation), so unknown PR state does not read as
  ready.
- `merged` means PR merged pending cleanup, not necessarily an archived session.
- No new network requests, daemon state, or persistence are introduced.

## Validation

- `overview-model.test.ts`: stack aggregate progress/queued/blocked values and
  parent aggregate deduplication when one child is both an error and a PR alert;
  existing parent aggregate equality fixture updated for the new fields.
- `overview-controls-and-filters.test.tsx`: stack group root renders the
  combined `1/3 merged · 1 ready` pill, `1 blocked`, `+2 queued`, and retains
  the PR-alert detail pill; a zh-CN component test covers the localized summary
  text.
- `overview-i18n.test.ts`: key parity and placeholder checks across all five
  locales.
- Focused unit/component tests plus web-shell build, typecheck, and lint on
  changed files.

## Acceptance criteria

- Parent and stack group aggregates include `queued`, `merged`, `mergeReady`,
  and deduplicated `blocked` counts.
- A group with merged or ready PRs shows one progress pill; a group with queued
  prompts shows `+N queued`; a group with blocked sessions shows `N blocked`.
- Existing category detail pills and stack/parent badge behavior remain present.
- All five locales define the new copy, and no new daemon requests are added.

## Follow-ups

- S4: implemented in
  [2026-12-17-session-overview-stack-impact.md](2026-12-17-session-overview-stack-impact.md).
- S5: show stack context and navigation in the right-hand side session pane.
