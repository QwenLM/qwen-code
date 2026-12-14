# Turn outline and execution summary

[English](turn-outline.md) | [简体中文](turn-outline.zh-CN.md)

## Problem and scope

Timeline ticks show one preview at a time. A collapsed turn shows totals but not the actions behind them. Improve both in Web Shell without changing the daemon or fetching tool bodies.

## Design

`DaemonTranscriptViewport` opens `TurnOutline` from the rail or a compact button when the rail does not fit. Show 25 turns per page, newest first, grouped by local date. Use the existing index, provisional labels and ordinal selection. Load missing index metadata only for the open page. Do not infer outcome or time for missing data.

The standard narrow layout places the button in the existing header. Hosts without a header slot keep the separate button. Prompts stay on one line and end with an ellipsis when space runs out. The timestamp stays visible. Desktop rows use 32 px. Touch rows use at least 44 px.

Show only the total on a single page. Use local Today and Yesterday headings and omit the year within the current year. Align ordinal numbers by page. Emphasize only the current prompt so readers can scan the text column.

`MessageList` collects the same calls it already counts. Put the disclosure arrow first. For finished turns with tools, show failures and actions before elapsed time and secondary metrics, instead of repeating the processed label. Keep the status for live turns and turns without tools. Check keyboard focus and single-line desktop height in both themes. Wrap cleanly at semantic item boundaries instead of clipping tail metrics on narrow and heavy turns: below 600 px container width, place status/actions above a dedicated metrics line without trailing dot separators, stack background-round descriptions onto a second full-width line, and keep coarse-pointer toggle rows at least 44 px tall. Omit seconds from finished turn headers lasting an hour or more while keeping live timers and hover tooltips exact. Replace the visible total with categories when results exist. Keep totals available on hover. Exclude cancelled calls from outcomes. Counts describe calls, not unique files or net changes.

In `TrajectoryPanel`, keep `TurnHeaderRow` summaries visible below 480 px using compact localized metrics within the fixed 34 px row height instead of hiding `.turnSummary`, preserving the full summary in `title`.

## Acceptance

Check current turn highlighting, keyboard and touch selection, page changes, retry and session isolation. Verify mixed results, repeated edits, turns without tools, narrow mobile wrapping without horizontal clipping across multi-category turns, hour-scale finished vs live durations, coarse-pointer 44 px row height, and compact narrow trajectory turn summaries. No protocol changes or open questions.
