# Channel and session navigation

[English](ws-channel-session.md) | [简体中文](ws-channel-session.zh-CN.md)

## Problem and limits

Cards show activity but cannot open a session. Logs guess the journal workspace for old records. A bound delivery may belong elsewhere. `sourceType: channel` and `sourceId` record a creation label, not the channel workspace or an immutable instance ID. Neither a name nor a session directory proves origin. If a sanitized label does not match the journal file identity, the reader keeps the row but withholds its optional routing workspace, even after deletion. Cached rows in the same query remain actionable during refresh; explicit workspace selections must still be trusted and available on both tabs.

## Design

- `ChannelsManagerPage` reads one shared window of up to 500 events (the daemon cap), including tasks. A common delivery produces three rows. A busy channel can still displace an older link; when truncated, the cards warn that earlier events are omitted. Use the channel's Logs action for a separate filtered window of 200 rows. Cards use the same timestamp validation for activity and session links. For each channel, choose the latest explicitly linked `inbound/accepted`, `outbound/posted` or `task/delivered` event. Bound deliveries can complete without a public reply. Earlier task stages and retired tasks do not establish delivery. Only inbound, outbound and poll events contribute to the activity times.
- `ChannelEventsPage` keeps individual row links independent of the card's success criteria and preserves result filters. The picker encodes channel names separately from the all-channels option so a literal `__all__` returns to its own journal.
- `App` provides scoped navigation to the Hub. Require a session ID, explicit owner and trusted registered ordinary workspaces within the host boundary. Load the explicit workspace context. Keep one in-memory return address: journal workspace and name, keyed by session ID and owner. This describes the clicked association, not authorship.
- Only the matching connected chat offers a return to `ChannelsHubPage` logs, initialized to that exact workspace and name. Hide the return action if the workspace is removed while chatting. If it disappears inside the returned Hub, offer explicit workspace choices; never substitute primary. Clear the channel before querying another workspace. Changing the host client resets both the return address and mounted Hub. A transient disconnect blocks jumps without unmounting the editor. An unchanged poll preserves keyboard focus. No return after reload or direct entry based on metadata alone. When tasks leave fewer than 200 non-task rows in a truncated card window, one extra workspace-wide read restores the original activity timestamps only. It cannot prove the latest session, so it never supplies links. Normal polls still use one request. No protocol, per-card requests, management or pairing changes.

## Acceptance and open questions

Check that a delivered task opens the other workspace's session both alone and after an older local post. Verify the return filter for `__all__` and ignore invalid dates when choosing the most recent session. Test duplicate names, old or incomplete rows, unavailable workspaces, session switches, and desktop/mobile round trips. Confirm one shared request and normal Hub tabs. Direct historical attribution would require stronger metadata and is out of scope.
