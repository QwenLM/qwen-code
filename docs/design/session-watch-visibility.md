# Session PR watch visibility

[English](session-watch-visibility.md) | [简体中文](session-watch-visibility.zh-CN.md)

## Problem and scope

The sidebar dot conflates retries and human requests; the conversation summary in #19800 lacks watch information. Make the most important watch signal readable without hover. Keep PR navigation, CI, review, and the existing detail action. No polling, daemon, management or timeline changes.

## Decisions

- `autofixPrWatches.ts` reads the shared `watchIndex` once per distinct open PR. Keep its clone winner, pending counts, and idle check presence (`idleCheckedOnce`, ORed across `idle` clones only and cleared on terminal PRs); terminal PRs and ended watches cannot advertise activity. Across PRs prefer human count, retry, overdue, fixing, watching, then pending. This is a session summary, not an ownership claim.
- Only classify a scheduled idle watch with a previous check as overdue. A first check is pending; one-off or incomplete scheduling is not a recurring watch. Hide absent data during initial load. A failed refresh makes the aggregate uncertain for valid open PR URLs, even when cached entries remain.
- `SessionPrBadge` and `SessionPrHeaderStatus` share an icon, short `sessionWatch` text, and an accessible name that includes the visible label (WCAG 2.5.3) while keeping descriptive text for tooltips. Keep the compact attention dot independent. Show the header even with the sidebar open when there is a watch signal.

## Acceptance and limits

Test canonical duplicates, clones, partial failures and terminal suppression. Verify text, counts, clickable details and layout on desktop and narrow touch screens. Freshness follows daemon snapshots, not a browser timer. No open protocol questions.
