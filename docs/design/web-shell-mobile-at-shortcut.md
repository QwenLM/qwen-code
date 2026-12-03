# Web Shell mobile @ shortcut

[English](web-shell-mobile-at-shortcut.md) | [简体中文](web-shell-mobile-at-shortcut.zh-CN.md)

## Current behavior

The advanced touch composer has an editing row with cursor keys and a `/`
shortcut. Users type `@` through the keyboard.

## Design

Place an `@` button beside `/`. Use the touch editor's existing text insertion
path so the button inserts at the cursor, replaces a selection, and focuses the
input. Use the existing compact layout to keep the editing row within the
composer on narrow screens.

## Acceptance criteria

- Tapping `@` starts an empty draft or replaces only the selected text.
- The cursor follows the inserted character and the draft stays unsent.
- All eight editing keys fit on one row at supported widths.
