# Web Shell side task history (S11)

[English](web-shell-side-task-history.md) | [简体中文](web-shell-side-task-history.zh-CN.md)

## Problem and scope

The active menu stops at one page. A long list is difficult to scan and its bulk action assumes all rows are visible. Limit this change to the active catalog and list. Keep archive recovery, creation order, shortcuts, notifications and the protocol unchanged.

## Decisions

- In use-active-side-task-catalog.ts request 50-row active pages, one opaque nextCursor at a time, with the same workspace, parent source and active state. A 50-row page keeps the active menu scannable without changing the shared session catalog size. Append by session ID, stop cursor cycles, keep rows on failure and retry the failed page. A fresh first page replaces old pages except optimistic children. Invalidate late requests on scope changes. Interactive loads bypass live-state retry backoff.
- Do not gate archive tab/details cleanup or restore archive-list refresh on whether the current scope accepted a catalog refresh: cleanup runs by archived ID and hooks ignore stale-scope reloads.
- Restoring a side task registers its id as optimistic for its origin scope, inserts its archive row into the active catalog by updatedAt, and refreshes; returning to that scope restores these optimistic rows, while an authoritative page or local archive clears them, so a restored task outside the first active page stays visible.
- In ArtifactPanel.tsx use a menu-local SideTaskHistory component. Combine trimmed case-insensitive title matching with the existing live status kind, disabling the status selector when live status is unavailable. Never infer completion from missing status or archive eligibility. Show matched vs loaded active counts; archives are separate. Reset on parent change or dismissal.
- Keep the original empty-catalog decision outside filtering. Zero matches must still allow loading more, not create a draft. Pass only matching rows to the existing eligibility gate for bulk archive.

## Acceptance and risks

Exercise keyboard typing, navigation, hover focus, IME Escape, dismissal and no matches in Chromium on wide and narrow screens. Check cursor retry, duplicate rows, stale responses, status changes and archive scope in focused tests; existing initial-loading coverage stays in ArtifactPanel.test.tsx. This stack uses #23202 for status. It does not implement S7 (#23203): retain its first-page failure hint and retry alongside this separate continuation retry when integrating. Mutable pages may shift between requests; refresh starts over rather than claiming a complete snapshot. No open protocol questions.
