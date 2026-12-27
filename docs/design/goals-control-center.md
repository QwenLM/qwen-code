# Web Shell Goal controls

[English](goals-control-center.md) | [简体中文](goals-control-center.zh-CN.md)

## Problem

The Goals surface lists live goals in creation order. With several goals across workspaces, blocked or budget-limited work is easy to miss, raw stop reasons do not explain what to do next, and clearing a goal or authorizing another budget window is a single click. The always-expanded session status strip also competes with the conversation.

## Scope

This first batch improves the live Goals UI only:

- **Filtering and grouping:** status groups, per-group counts, search by objective/session, workspace filtering, attention-first default order and budget-usage sorting. In progress includes active goals while Verifying is its activity subset. Filters survive list refreshes and can be reset.
- **Goal cards:** status and activity lead each card, long objectives can be expanded, secondary actions live in a More menu, and blocked or usage-limited goals show a next-step hint.
- **Budget and confirmations:** budget bars warn at 80% and 95% of the allowed window. Clearing a goal and resuming after a token, turn or active-time budget stop require confirmation pinned to the revision shown. Ordinary pause/resume stays direct.
- **Session strip:** the in-session Goal strip is collapsed by default on all screens, expands to show details, and remains keyboard and mobile operable.

Out of scope for this batch: goal detail panels with stage flows, goal creation templates and acceptance criteria, per-goal budget configuration, completed-goal history and result reports, and notifications or task-center linkage.

## Decisions and constraints

- Filtering, sorting and grouping are client-side over the existing goal snapshots; confirming an action reuses the optimistic-concurrency request pinned to the displayed goal ID and revision and never adds a per-card list request.
- Budget usage is shown as resource consumption, not task completion. Authorization confirmation is inferred only from structured budget `limitKind` values, never from stop-reason prose.
- Clearing stops autonomous continuation but keeps the session conversation. A confirmation closes automatically if a refresh shows that the goal was replaced or changed.
- The status strip keeps its primary controls visible while moving edit/clear and detailed accounting behind disclosure. No daemon, protocol or persistence changes are required.

## Acceptance

Verify status counts and attention-first ordering with multiple workspaces; search, workspace filter, sort, Refresh persistence and Reset; expandable long objectives; stop hints; 80%/95% budget presentation; cancel and confirm paths for clear and budget renewal; revision-change invalidation; and keyboard/mobile disclosure with focus restoration. Keep both language versions synchronized.
