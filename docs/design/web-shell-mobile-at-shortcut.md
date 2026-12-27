# Web Shell mobile @ shortcut

[English](web-shell-mobile-at-shortcut.md) | [简体中文](web-shell-mobile-at-shortcut.zh-CN.md)

## Current behavior

The advanced touch composer has an editing row with cursor keys and a `/`
shortcut. Its text editor needs a shortcut for opening the reference menu.

## Design

Place an `@` button beside `/`. Use the touch editor's existing text insertion
path to insert at the cursor or replace a selection. Open the existing
reference menu above the composer. Use its providers and search for file,
session, and other supported references. On touch, selecting a structured
reference consumes the query and adds the existing composer tag.

Use the compact layout to keep the editing row within the composer on narrow
screens.

## Acceptance criteria

- Tapping `@` inserts it at the cursor or replaces only the selected text,
  then opens the reference menu. If the caret is directly after the active
  `@`, tapping again reuses that trigger and keeps the menu open.
- Picking a file adds its reference, restores editor focus, and keeps the
  surrounding draft text. Dismissing the menu leaves the draft editable.
- All eight editing keys fit on one row at supported widths.
