# Timed waits in Web Shell

[English](web-shell-timed-wait.md) | [简体中文](web-shell-timed-wait.zh-CN.md)

## Scope and design

The collapsed tool group repeats the literal `sleep` command beside its countdown. Keep the existing strict parser and shared clock in `LiveCommandSummary`. Replace that command with a thin elapsed fraction and leave the original command in the expandable tool details. Use a static clock in `ToolGroup` for wait-only groups; mixed groups still signal activity. The text conveys timing without relying on color. No execution or protocol changes.

## Acceptance

Check desktop and narrow layouts, keyboard expansion and timer cleanup. Missing start times produce no estimate. Zero-duration and overdue waits stop at a full bar without declaring completion. Compound commands keep their normal summary.
