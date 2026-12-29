# Channel and session navigation

[English](ws-channel-session.md) | [简体中文](ws-channel-session.zh-CN.md)

## Problem and limits

Cards show activity but cannot open a session. Logs guess the journal workspace for old records. A bound delivery may belong elsewhere. `sourceType: channel` and `sourceId` record a creation label, not the channel workspace or an immutable instance ID. Neither a name nor a session directory proves origin.

## Design

- `ChannelsManagerPage` mounts a `ChannelSessionNavigation` control using the shared 200-event window. Offer the most recent explicitly linked accepted inbound or posted outbound for this name. This is not a complete history. `ChannelEventsPage` uses the same navigation for individual rows, without changing result filters.
- `App` provides scoped navigation to the Hub. Require a session ID, explicit owner and trusted registered ordinary workspaces within the host boundary. Load the explicit workspace context. Keep one in-memory return address: journal workspace and name, keyed by session ID and owner. This describes the clicked association, not authorship.
- Only the matching connected chat offers a return to `ChannelsHubPage` logs, initialized to that exact workspace and name. Hide the return action if the workspace is removed while chatting. If it disappears inside the returned Hub, offer explicit workspace choices; never substitute primary. Clear the channel before querying another workspace. Changing the host client resets both the return address and mounted Hub. A transient disconnect blocks jumps without unmounting the editor. An unchanged poll preserves keyboard focus. No return after reload or direct entry based on metadata alone. No protocol, extra requests, management or pairing changes.

## Acceptance and open questions

Test distinct owners, duplicate names, old or incomplete rows, unavailable workspaces, session switches, and desktop/mobile round trips. Confirm one shared request and normal Hub tabs. Direct historical attribution would require stronger metadata and is out of scope.
