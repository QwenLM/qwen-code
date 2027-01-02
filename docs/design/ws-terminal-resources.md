# Web Shell terminal resources

[English](ws-terminal-resources.md) | [简体中文](ws-terminal-resources.zh-CN.md)

## Problem and boundary

The daemon exposes no live terminal inventory. Saved tabs can outlive processes. Registry saturation and concurrent creation both close with 1013; only an explicit capacity error proves a limit. Do not change protocols, managed mode, retry policy or reclaim terminals.

## Decisions

- Reserve definitive capacity guidance for explicit errors. After a socket opens but before any frame, a creation-related 1013 or WebKit’s ambiguous 1006 offers management and lists possible causes, including disconnection. Exclude known backpressure and established streams. Label partial, truncated or degraded session pages. Clear source tab references on session change and update recency only for an accepted jump.
- Open TerminalResources from ArtifactPanel’s plus menu, the empty-panel action, or the notice. Count saved tabs, never processes. Include the current panel and intersect saved panels with a fresh active session page qualified by the same trusted workspace. Omit unknown owners and mismatched directories; never scan other workspaces. A partial page or failed lookup is not a complete inventory; show the empty-list message only for a complete empty result.
- App supplies the existing session loader and panel state. Navigate to the owner and select the exact restored tab, never create a replacement on a miss. Selection may reconnect or start a shell. Only current tabs use the existing confirmed close path.
- Keep the right-panel loading state until saved tabs can be restored. Remember an empty panel that the user opened. Closing the last terminal from the manager keeps its panel available for the current visit and saves it as closed. Keep keyboard focus in the panel when it moves between the dock and drawer.

## Verification and open question

Check scope, stale navigation, close cancellation, error distinctions and narrow layouts in focused tests and isolated Chromium. A full count and definitive registry limit notice require an authorized inventory and distinct server signal.
