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
