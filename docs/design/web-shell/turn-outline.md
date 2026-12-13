# Turn outline and execution summary

[English](turn-outline.md) | [简体中文](turn-outline.zh-CN.md)

## Problem and scope

Timeline ticks show one preview at a time. A collapsed turn shows totals but not the actions behind them. Improve both in Web Shell without changing the daemon or fetching tool bodies.

## Design

`DaemonTranscriptViewport` opens `TurnOutline` from the rail or a compact button when the rail does not fit. Show 25 turns per page, newest first, grouped by local date. Use the existing index, provisional labels and ordinal selection. Load missing index metadata only for the open page. Do not infer outcome or time for missing data.

The standard narrow layout places the button in the existing header. Hosts without a header slot keep the separate button. Prompts stay on one line and end with an ellipsis when space runs out. The timestamp stays visible. Desktop rows use 32 px. Touch rows use at least 44 px.

Show only the total on a single page. Use local Today and Yesterday headings and omit the year within the current year. Align ordinal numbers by page. Emphasize only the current prompt so readers can scan the text column.

`MessageList` collects the same calls it already counts. Put the disclosure arrow first. For finished turns with tools, show failures and actions before elapsed time and secondary metrics, instead of repeating the processed label. Keep the status for live turns and turns without tools. Check keyboard focus and single-line height in both themes. Truncate the tail first. Replace the visible total with categories when results exist. Keep totals available on hover. Exclude cancelled calls from outcomes. Counts describe calls, not unique files or net changes.

## Acceptance

Check current turn highlighting, keyboard and touch selection, page changes, retry and session isolation. Verify mixed results, repeated edits and turns without tools. No protocol changes or open questions.
