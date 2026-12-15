# Web Shell queued prompt actions

[English](web-shell-queued-prompt-actions.md) | [简体中文](web-shell-queued-prompt-actions.zh-CN.md)

## Layout

Keep Insert (插队), Delete and Edit in the row so each takes one click.
Reduce the space between buttons to give long prompts more room. When the
queue is present, inset the shared frame in `ComposerStatusStack` by 12px
on each side. In `App.module.css`, use 14px text with a 22px line height
and 34px between row centers. Truncate long previews to one line.

## Interaction and verification

Preserve the existing action availability, disabled reasons, attachment
handling, mid-turn delivery and queue order. Check that clicking the pencil
returns only the selected prompt to the focused composer. Verify that the
controls remain reachable at narrow widths and that a goal shown under the
queue shares its frame.
