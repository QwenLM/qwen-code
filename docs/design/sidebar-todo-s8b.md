# S8b: Compact sidebar action rows

[English](sidebar-todo-s8b.md) | [简体中文](sidebar-todo-s8b.zh-CN.md)

## Problem and scope

Three lines (~72 px) repeat a generic manual label for approvals and questions. Change only the filtered action list, not ordinary sessions, catalog freshness, grouping, counts, sorting or navigation.

## Design

In `use-sidebar-action-queue.ts`, retain the distinct manual reasons from matching items after live reconciliation. Keep `manual` for filtering. In `SessionActionQueue.tsx`, reuse `sidebar.waitingForApprovalShort` and `sidebar.userInputNeededShort` in queue order. Keep the generic label for `needsHuman` or missing detail, including mixed cases.

Use two grid columns for title and reasons, with workspace and PRs spanning both below. Limit line lengths visually, not in the accessible name. Let reasons wrap on coarse pointers so touch users can read secondary actions without hovering. Allow growth for larger text and leave the whole row keyboard and touch actionable.

## Acceptance and risks

Check live transitions, fallback, simultaneous reasons, stable order and exact selection in sidebar tests. In Chromium check light/dark desktop rows at 48–52 px, narrow widths and enlarged touch layouts (at least 44 px). Long translations may truncate; verify no overlap and full accessible text. No open questions.
