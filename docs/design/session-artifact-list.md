# Session artifact list (A1 + A2)

[English](session-artifact-list.md) | [简体中文](session-artifact-list.zh-CN.md)

## Problem and scope

The session right panel shows names in provider order. Finding a recent file or distinguishing a reference requires opening rows. Session-list changes are limited to `ArtifactsListPanel`, its wiring, styles, translations and tests; this branch also carries the stacked workspace artifact library filters, icon coverage and copy from #23157. Leave `TurnOutputs` and transports unchanged.

## Design

- Sort a copy by descending `updatedAt`, keeping ties stable and invalid dates last. Show localized time, known size and exceptional file or content status without hover. Never infer the current turn from recency. Split this turn from earlier only with trustworthy session-local turn IDs; otherwise keep a flat list.
- Combine trimmed case-insensitive title, display name and path search with All, Deliverables (including legacy unmarked outputs) or References. Derive rows from live props, preserve active controls across preview round-trips in the same session, and reset them on session change. Keep loading, empty and no-match states distinct.
- Preserve host metadata, disabled rows, click interception and fallback. Use named keyboard controls (Escape clears a non-empty query before dismissing a floating panel) and wrapping metadata so narrow screens retain decision cues.

## Acceptance and open questions

Verify stable order, uncertain attribution, combined filters, refresh, session switches and host overrides in component tests. Check desktop and mobile browser layouts, keyboard and touch in light and dark themes. No open protocol questions: missing data stays unknown.
