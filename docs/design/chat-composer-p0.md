# Reading mode for the chat composer

[English](chat-composer-p0.md) | [简体中文](chat-composer-p0.zh-CN.md)

## Problem and scope

The touch editor shows cursor and insertion keys while the user reads. Hiding the entire row would also hide the only button that collapses the composer. Reading mode targets existing conversations. The default editor shares its Send and label styles with the [welcome composer](web-shell-welcome-b.md). Simple mode stays unchanged.

## Design

Use `ChatEditor.module.css` to share the empty input line with history, collapse and expand. Reserve space for those buttons. Restore the editing row on focus. Keep drafts, suggestions and inline workspace controls unobstructed. Use a round Send button and emphasize mode and model labels without overriding warning colors. Preserve Stop and cancellation behavior.

## Acceptance

In WebKit, compare idle and focused heights on phone and tablet. Check that the textarea and Send stay anchored, touch Send remains at least 44×44 CSS pixels, and all eight keys fit while editing. Test collapse, history, expansion, draft recovery and desktop sending. No open decisions.
