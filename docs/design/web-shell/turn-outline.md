# Turn outline and execution summary

[English](turn-outline.md) | [简体中文](turn-outline.zh-CN.md)

## Problem and scope

Timeline ticks show one preview at a time. A collapsed turn shows totals but not the actions behind them. Improve both in Web Shell without changing the daemon or fetching tool bodies.

## Design

`DaemonTranscriptViewport` opens `TurnOutline` from the rail or a compact button when the rail does not fit. Show 25 turns per page, newest first, grouped by local date. Use the existing index, provisional labels and ordinal selection. Load missing index metadata only for the open page. Do not infer outcome or time for missing data.

The standard narrow layout places the button in the existing header. Hosts without a header slot keep the separate button. Prompts stay on one line and end with an ellipsis when space runs out. The timestamp stays visible. Desktop rows use 32 px. Touch rows use at least 44 px.

`MessageList` collects the same calls it already counts. Use one line for status, elapsed time, failures, completed actions and secondary metrics, in that order. Truncate the tail first. Replace the visible total with categories when results exist. Keep totals available on hover. Exclude cancelled calls from outcomes. Counts describe calls, not unique files or net changes.

## Acceptance

Check current turn highlighting, keyboard and touch selection, page changes, retry and session isolation. Verify mixed results, repeated edits and turns without tools. No protocol changes or open questions.
