# Web Shell chat history page size

[English](web-shell-chat-history-page-size.md) | [简体中文](web-shell-chat-history-page-size.zh-CN.md)

## Decision

[#9672](https://github.com/QwenLM/qwen-code/pull/9672) set the initial
target to 200 persisted records. [#20429](https://github.com/QwenLM/qwen-code/pull/20429)
reduced it to 40 to limit decoding and layout work above the viewport.
A page of 40 records can contain only timing and lifecycle events. The
execution timeline needs these events even when the chat shows no text.

Request 100 records by default for the initial replay and each upward page
in the main chat, split panes, session panels and side tasks. The daemon can adjust
page boundaries to keep turns and tool results together, so actual counts may
differ. Larger pages increase the cost of prefetching but can bring the first
visible message into the initial replay. If a page still has no visible rows,
the chat keeps the skeleton visible while it automatically reads older pages.

## Scope and verification

Keep the chat default separate from the 200-record pages used by conversation
search and timeline navigation. Smaller search pages would require more round
trips to scan the same session. Keep explicit `historyPageSize` overrides,
retention limits and the fallback for daemons without pagination. Prefetch
and larger restoration reads follow the default size. A host that specifies
40 now reads 40 records on demand.

This supersedes the initial chat size in the
[Phase 2 navigation design](web-shell/web-shell-global-turn-navigation-phase2.md).
The turn index still requests 200 entries (`WEB_SHELL_TURN_INDEX_PAGE_SIZE`).
Search and timeline transcript reads use `WEB_SHELL_NAVIGATION_PAGE_SIZE`.

The artifact panel can discover an unregistered file reported by a slash
command only after its message enters the live transcript. An older report
may therefore appear on scroll. Prefetching alone does not register it.
Files already registered with the daemon remain available on open.

With a pagination-capable daemon, check that `/load` requests
`historyPageSize: 100` and scrolling up requests `/transcript` with `limit=100`.
Older turns should appear once, in order, without moving the reading position.
Check that a custom page size still applies to both requests.

## Filling a short conversation view

An older page can contain only timing and lifecycle records. These advance
the record boundary without adding a chat row. While the visible list cannot
scroll, use the oldest accepted record ID or the continuation cursor to detect
progress. Reuse prefetched pages and stop when the list overflows, the
boundary repeats, history ends, a read fails, or five automatic reads have
started. The existing one-page prefetch may still be available for manual
scrolling. Views without a boundary keep the virtual size check.

Open a short final prompt preceded by three metadata-only pages. Verify that
earlier messages appear once, in order, without scrolling. The latest prompt
should remain visible. Switching sessions resets the automatic read limit.

## Restoring a saved reading position

When a [recent session](web-shell-session-snapshots.md) opens above the
tail and the saved record is missing, keep the original target of 1,200
records within five additional requests. After a 100-record replay, request
up to 220 records per restoration page. Stop as soon as the record appears.
Normal scrolling still uses 100. Other configured page sizes stay unchanged.
Actual coverage varies with daemon page boundaries and retention limits.

Read the first question in a 120-turn session, switch away and return.
Check that the live list keeps the preview's position. If the record remains
missing after five pages, show live content as before.

## One-page prefetch experiment

Once the chat accepts a 100-record page and advances its cursor, request the
next older page without waiting for the list to render. Keep only the
response promise. Scrolling up can use it while
it is pending or after it resolves. Only the regular page loader renders the
records, checks retention limits and advances the cursor. A completed
prefetch alone must never trigger another request.

Fetch the raw page first. Resolve referenced images through the session SDK
only when consuming that page. An older SDK without this separate step keeps
on-demand paging. Inline images still count toward the page payload. Verify
that a referenced image in the next page is fetched once, only after paging.

Reuse requires the same session owner, history, pagination generation,
boundary and replay mode. Discard speculative failures and partial pages so
a later scroll can retry. Reconnecting the same stream reuses a matching
page. A live retention trim invalidates it without fetching on every trim.
The SDK cannot cancel a request already on the
wire, so switching chats can waste bandwidth. Verify the extra transfer on
visits without scrolling, the delay at the top of the list, and that the
last page stops prefetching. Other page sizes and timeline reads do not use
this speculative cache.

## Reading across page boundaries

Keep the viewport offsets of several visible messages while loading history.
Use the latest reading position if the reader keeps scrolling. A tool group
at the page boundary may merge with earlier calls and change identity. Before
painting the longer list, align a surviving message whose height is unchanged.
Only correct the displacement that remains after browser or virtual list
anchoring. Explicit navigation cancels the pending correction.

When a long prompt leaves the virtual window, remember whether it needed a
collapse control for the lifetime of that message. Start at the collapsed
height on remount and let the resize observer recheck the available space.
This prevents the full and collapsed heights from repeatedly moving the
row in and out of the window.

Scroll rapidly to the top of a conversation with tool calls spanning a page
boundary. Repeat for consecutive pages in both plain and virtual lists.
Check each frame after the scroll stops. The same unchanged messages should
stay within two CSS pixels of their previous positions.
Stop with a long prompt just outside the window. Check that the scrollbar
settles and that widening the view can still remove the collapse control.

## Scrolling down after a timeline jump

The historical view reads 200 records at a time. On downward wheel input,
it can load the next cursor within one viewport of the end, with a minimum
distance of 200 CSS pixels. This lets a split turn finish before the reader
reaches it. The same read-ahead applies to a gap with a saved forward cursor.
Keep the 200-pixel threshold for other gaps, switching ranges and returning to
live messages. Keep the existing five-page and byte limits.

As the window moves, retain the default expansion state and prompt measurement
key for each remaining turn. Explicit toggles still take precedence. Recompute
which edge turns may have incomplete totals. The historical view restores the
source row itself, with browser scroll anchoring disabled. A new scroll gesture
cancels the correction.

When scrolling back to an evicted page, keep any previously visible steps
expanded as their prompt returns. Preserve the visible tool call or an unchanged
neighbour if a tool group changes its key. Keep those rows mounted while the
virtualizer measures them and correct late layout changes before paint.
Paging and continuing into live messages must not flash a search highlight.
Explicit timeline and search jumps retain their location feedback.

When the first page leaves the window, keep its forward cursor in the range
budget. A later reversal can then recover the next records from that cursor
even when the initial timeline target precedes the entire window. If the
reader is still on the oldest of five pages, defer forward read-ahead until
it can release that page.

Jump from the latest turn to the first one. Scroll down across five or more
pages. Check the answer below a long prompt on every frame as the list starts
virtualizing. Verify that eviction neither expands an interior turn nor folds
steps the reader can see. Reverse direction across the evicted page, then
continue to the live messages. Check that the original answer stays visible
within two CSS pixels of its prior position when each page arrives.
