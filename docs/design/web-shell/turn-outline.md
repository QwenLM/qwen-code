# Turn outline and execution summary

[English](turn-outline.md) | [简体中文](turn-outline.zh-CN.md)

## Problem and scope

Timeline ticks show one preview at a time. A collapsed turn shows totals but not the actions behind them. Improve both in Web Shell without changing the daemon or fetching tool bodies.

## Design

Unify the conversation outline and conversation search into a single `ConversationSearch` entry so the left timeline rail keeps one aligned `20 × 24 px` icon instead of stacking two separate triggers. When turn navigation has at least four indexed turns (`SESSION_TIMELINE_MIN_VISIBLE_ENTRIES`), the trigger is always available regardless of `conversationSearchThreshold` and opens the unified dialog: an empty query displays `TurnOutlineList` directly inside the dialog, typing filters immediately to live and persisted search results, and clearing the query returns to the outline without shifting dialog height. Keep legacy or shorter sessions above `conversationSearchThreshold` working as search-only.

`TurnOutlineList` shows 25 turns per page, newest first, grouped by local date, with keyboard navigation (`ArrowUp`/`ArrowDown`/`Enter`) from the search combobox. Reuse the existing turn index, provisional labels, and ordinal selection through `MessageListHandle` (`getCurrentTurnOrdinal` and `scrollToTurnOrdinal`). Load missing index metadata only for the open outline page, with retry on failure. Do not infer outcome or time for missing data.

When the left rail does not fit, the standard narrow layout portals the unified button (sized `32 × 32 px`) into the existing chat header slot (`TurnOutlineSlot`) without reserving a separate row or duplicating the floating search trigger. Hosts without a header slot render one fallback button at the top-start corner. Prompts stay on one line and end with an ellipsis when space runs out. The timestamp stays visible. Desktop rows use 32 px. Touch rows use at least 44 px.

Show only the total on a single page. Use local Today and Yesterday headings and omit the year within the current year. Align ordinal numbers by page. Emphasize the current prompt with medium weight and a subtle start-edge indicator bar so readers can scan the text column.

`MessageList` collects the same calls it already counts. Put the disclosure arrow first. For finished turns with tools, show settled actions (including failed tool calls folded into their normal action categories, without a separate red failure counter, while keeping the single-file edit basename shortcut gated on all calls succeeding) before elapsed time and secondary metrics, instead of repeating the processed label. Keep the status for live turns and turns without tools. Check keyboard focus and single-line desktop height in both themes. On desktop widths, wrap cleanly at semantic item boundaries instead of clipping tail metrics on ultra-heavy turns. Below 600 px container width (640 px list width), switch the turn header to a compact two-row layout: row 1 pairs monochrome 12 px category icons with tabular counts on the left (carrying full localized labels in `aria-label` and `title`) and right-aligns the elapsed duration; row 2 shows compact token usage (cache hit percentage without duplicating absolute cached counts) and thought count on a single line. Keep full metrics (exact seconds, absolute cached tokens, and total tool count) in the header tooltip, stack background-round descriptions onto a second full-width line, and keep coarse-pointer toggle rows at least 44 px tall. Omit seconds from finished turn headers lasting an hour or more while keeping live timers and hover tooltips exact. Replace the visible total with categories when results exist. Keep totals available on hover. Exclude cancelled calls from outcomes. Counts describe calls, not unique files or net changes.

In `TrajectoryPanel`, keep `TurnHeaderRow` summaries visible below 480 px using compact localized metrics within the fixed 34 px row height instead of hiding `.turnSummary`, preserving the full summary in `title`.

## Acceptance

Check unified search-and-outline entry alignment (one rail icon on desktop, one header slot button on narrow layouts without duplicate search actions), empty-state outline to live-search switching without dialog height shift, current turn highlighting, keyboard (`ArrowUp`/`ArrowDown`/`Enter`) and touch selection, page changes, retry and session isolation. Verify mixed results, repeated edits, turns without tools, compact narrow icon-plus-count two-row layout with right-aligned duration and single-line token/thought metrics without horizontal clipping or orphan lines, hour-scale finished vs live durations, coarse-pointer 44 px row height, and compact narrow trajectory turn summaries. No protocol changes or open questions.
