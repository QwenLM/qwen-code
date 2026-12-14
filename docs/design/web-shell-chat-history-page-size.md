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

With a pagination-capable daemon, check that `/load` requests
`historyPageSize: 40` and scrolling up requests `/transcript` with `limit=40`.
Older turns should appear once, in order, without moving the reading position.
Check that a custom page size still applies to both requests.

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
a later scroll can retry. The SDK cannot cancel a request already on the
wire, so switching chats can waste bandwidth. Verify the extra transfer on
visits without scrolling, the delay at the top of the list, and that the
last page stops prefetching. Other page sizes and timeline reads are unchanged.
