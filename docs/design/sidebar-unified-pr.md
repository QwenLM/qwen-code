# One PR preview per sidebar row

[English](sidebar-unified-pr.md) | [简体中文](sidebar-unified-pr.zh-CN.md)

## Problem and scope

Moving from a session title to its PR badge replaces actionable details with a different summary. Keep the row as the single hover owner. Preserve standalone badges, touch sheets, click destinations and backend contracts.

## Design and acceptance

- `SessionDetailsTooltip` owns its anchor's preview, including nested `SessionPrBadge` triggers. Crossing the row must preserve the same dialog node, scroll and expansion. Hovering another sidebar row must not cover a preview holding keyboard focus. Escape dismisses it and returns focus to the badge; clicks still navigate.
- Reuse the existing PR groups, Watch status and actions. Show active PRs before workspace metadata. Fold history behind a count, keeping the newest visible when all are terminal, and keep an initially visible PR mounted across catalog refreshes. Managed previews stay read-only and use external PR links. Keep technical identifiers at the bottom.
- Check direct badge entry, keyboard focus, cross-row hover, refresh, read-only controls and mobile activation in Vitest and Playwright. No open questions.
