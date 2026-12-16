# Web Shell chat history page size

[English](web-shell-chat-history-page-size.md) | [简体中文](web-shell-chat-history-page-size.zh-CN.md)

## Decision

Since [#9672](https://github.com/QwenLM/qwen-code/pull/9672), Web Shell has
requested 200 persisted records by default when opening a saved session.
Even on a warm switch, the browser can spend time decoding and laying out
messages well above the viewport.

Use a target of 40 records for the initial replay and each upward page in the
main chat, split panes, session panels and side tasks. The daemon can adjust
page boundaries to keep turns and tool results together, so actual counts may
differ. Reading far back can require more requests. An underfilled viewport
can still fetch another page automatically.

## Scope and verification

Keep the chat default separate from the 200-record pages used by conversation
search and timeline navigation. Smaller search pages would require more round
trips to scan the same session. Keep explicit `historyPageSize` overrides,
retention limits and the fallback for daemons without pagination.

This supersedes the initial chat size in the
[Phase 2 navigation design](web-shell/web-shell-global-turn-navigation-phase2.md).
The turn index still requests 200 entries (`WEB_SHELL_TURN_INDEX_PAGE_SIZE`).
Search and timeline transcript reads use `WEB_SHELL_NAVIGATION_PAGE_SIZE`.

The artifact panel can discover an unregistered file reported by a slash
command only after its message enters the live transcript. An older report
may therefore appear on scroll. Prefetching alone does not register it.
Files already registered with the daemon remain available on open.

With a pagination-capable daemon, check that `/load` requests
`historyPageSize: 40` and scrolling up requests `/transcript` with `limit=40`.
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
records within five additional requests. After a 40-record replay, request
up to 232 records per restoration page. Stop as soon as the record appears.
Normal scrolling still uses 40. Other configured page sizes stay unchanged.
Actual coverage varies with daemon page boundaries and retention limits.

Read the first question in a 120-turn session, switch away and return.
Check that the live list keeps the preview's position. If the record remains
missing after five pages, show live content as before.

## One-page prefetch experiment

After the chat commits a 40-record page, request the next older page if one
is available. Keep only the response promise. Scrolling up can use it while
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
last page stops prefetching. Other page sizes and timeline reads are unchanged.
