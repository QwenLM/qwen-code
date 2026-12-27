# Daemon channel health cards (S1)

[English](ws-channel-health.md) | [简体中文](ws-channel-health.zh-CN.md)

## Problem and scope

Operators must scan every configured card to find failures and open logs to check activity. Startup preferences also take a full row. Only the Daemon settings view changes: no pairing flow, logs page, new session entry point, Managed or protocol changes.

## Design

- Derive state counts from the runtime snapshot for supported instances, not journal events. Show All and a filter for each state present (connected, starting, partial, error, stopped); zero-count states stay hidden to keep the strip compact. A filter clears when the workspace changes or its last matching instance leaves that state.
- A trusted workspace with cards shares one `useChannelEvents` query (limit 200, types inbound/outbound/poll) across all cards. The existing hook pauses while hidden and masks data from other workspaces; the hub unmounts inactive tabs. Each card shows the latest qualifying record per event type: accepted inbound, posted outbound, and any poll attempt (ok or failed). Platform identity stays on the card; outbound timestamps only appear for platforms that emit them. Invalid timestamps are ignored.
- Missing records never mark a channel unhealthy and no rates are calculated. A card with no qualifying record says no matching send/receive or poll records exist (scoped to the recent log window when the bounded journal is truncated) instead of claiming no recent activity at all. A failed refresh keeps the last snapshot matching the current workspace query instead of letting another workspace's error hide it.
- Keep Start, Stop and Retry visible. Move "start with serve" into the existing More menu as a checkbox with its description and a revision-checked update. The More trigger stays focusable while its workspace has a write in flight so keyboard focus returns after the menu closes, while menu items and other writes remain disabled for that workspace during busy, loading or read-only states. If an in-card action removes the focused card while a status filter is active, or drops the last match and clears the filter, focus moves to the active filter button instead of falling to the document body; updates that leave the focused card visible do not move focus. Platform, method and editor save entries share the per-workspace busy guard, and other workspaces remain operable. All write actions stay disabled without management authority.

## Risks and constraints

The journal holds a bounded recent window, so a busy channel can push a quiet one's records out; activity is observational. The shared journal poll follows the existing 5-second hook cadence while the settings view is visible; card status updates only on load and actions. Hidden tabs and inactive hub tabs do not poll.

## Validation and acceptance

Component tests cover five-state counts and filters, workspace and filter resets, filter focus fallback after a focused card is removed, newest qualifying timestamps, invalid, truncated and missing records, read-only menu visibility and disabled writes, per-workspace busy guards for platform/method/editor entries, and accessible descriptions. Existing hook tests cover visibility pause and workspace masking; a new hook test pins the bounded query parameters. Hub Playwright verifies the shared request and keyboard focus returning to More after a delayed startup toggle; desktop and mobile browser checks plus an isolated real-daemon run verify layout, real state transitions and workspace isolation. No open questions.
