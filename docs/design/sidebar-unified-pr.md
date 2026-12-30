# One PR preview per sidebar row

[English](sidebar-unified-pr.md) | [简体中文](sidebar-unified-pr.zh-CN.md)

## Problem and scope

Moving from a session title to its PR badge replaces actionable details with a different summary. Keep the row as the single hover owner. Preserve standalone badges, touch sheets, click destinations and backend contracts.

## Design and acceptance

- `SessionDetailsTooltip` owns its anchor's preview, including nested `SessionPrBadge` triggers. Crossing the row must preserve the same dialog node, scroll and expansion. Escape dismisses it; clicks still navigate.
- Reuse the existing PR groups, Watch status and actions. Show active PRs before workspace metadata. Fold history behind a count, keeping the newest visible when all are terminal. Keep technical identifiers at the bottom.
- Check direct badge entry, keyboard focus, cross-row dismissal, refresh, read-only controls and mobile activation in Vitest and Playwright. No open questions.
