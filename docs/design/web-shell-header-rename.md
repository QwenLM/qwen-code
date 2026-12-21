# Rename a conversation in the Web Shell header

[English](web-shell-header-rename.md) | [简体中文](web-shell-header-rename.zh-CN.md)

## Problem and scope

The built-in chat header displays a static title. Users can already rename
the conversation elsewhere, for example in the sidebar or with `/rename`.
Let them edit the title where they read it. Keep sidebar, split pane,
managed chat and custom header interactions unchanged.

![Hovering over the static title in 0.28.4](web-shell-header-rename/before-hover.png)

## Design

- In `SessionHeaderTitle.tsx`, show a localized tooltip on hover or keyboard
  focus. One click opens a single-line input with the current title selected.
  Keep edits local so typing does not rerender the conversation.
- Blur saves a trimmed, changed, nonempty name. Enter blurs the input and
  Escape cancels. Leave composition keys to the IME. Use the sidebar's
  256-character limit and keep long titles within the available width.
- In `App.tsx`, key the editor by logical session and enable it only for a
  connected, settled chat with rename enabled. Keep placeholders passive.
  Share the manual rename path with `/rename` so text is always literal,
  standalone sessions use their own route and confirmed names reach the
  catalog. Keep command feedback out of the transcript for header edits.

![Hovering shows the rename hint](web-shell-header-rename/after-hover.png)

![One click selects the current title for editing](web-shell-header-rename/after-clicked.png)

## Acceptance and verification

Check the tooltip, focus, blur and keyboard paths in a browser. Test that
unchanged, blank and cancelled edits send no request. A failed save must
surface an error and leave the saved name intact. Switching chats must
never apply the draft or the response to another session.

## Open questions

None.
