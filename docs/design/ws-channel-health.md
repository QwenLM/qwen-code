# Daemon channel health cards (S1)

[English](ws-channel-health.md) | [简体中文](ws-channel-health.zh-CN.md)

## Problem and scope

Operators must scan every configured card to find failures and open logs to check activity. Startup preferences also take a full row. Only the Daemon settings view changes: no pairing flow, logs page, new session entry point, Managed or protocol changes.

## Design

- Derive state counts from the runtime snapshot for supported instances, not journal events. Show All and a filter for each state present (connected, starting, partial, error, stopped); zero-count states stay hidden to keep the strip compact. A filter clears when the workspace changes or its last matching instance leaves that state.
- A trusted workspace with cards shares one `useChannelEvents` query (limit 200, types inbound/outbound/poll) across all cards. The existing hook pauses while hidden and masks data from other workspaces; the hub unmounts inactive tabs. Each card shows the latest qualifying record per event type: accepted inbound, posted outbound, and any poll attempt (ok or failed). Platform identity stays on the card; outbound timestamps only appear for platforms that emit them. Invalid timestamps are ignored.
- Missing records never mark a channel unhealthy and no rates are calculated. When the bounded journal is truncated, a card with no matching record shows a window-specific hint instead of a flat absence. A failed refresh keeps the last snapshot matching the current workspace query instead of letting another workspace's error hide it.
- Keep Start, Stop and Retry visible. Move "start with serve" into the existing More menu as a checkbox with its description, a revision-checked update, and disabled writes while read-only, busy or loading. All write actions stay disabled without management authority.

## Risks and constraints

The journal holds a bounded recent window, so a busy channel can push a quiet one's records out; activity is observational. The shared journal poll follows the existing 5-second hook cadence while the settings view is visible; card status updates only on load and actions. Hidden tabs and inactive hub tabs do not poll.

## Validation and acceptance

Component tests cover five-state counts and filters, workspace and filter resets, newest qualifying timestamps, invalid, truncated and missing records, read-only menu visibility and disabled writes. Existing hook tests cover visibility pause and workspace masking; a new hook test pins the bounded query parameters. Hub Playwright, desktop and mobile browser checks, and an isolated real-daemon run verify the shared request, menu keyboard path and layout. No open questions.
