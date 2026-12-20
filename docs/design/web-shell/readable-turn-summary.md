# Readable desktop turn summaries

[English](readable-turn-summary.md) | [简体中文](readable-turn-summary.zh-CN.md)

## Decision

Icons alone make file reads hard to distinguish from edits. Use the message list's existing width observer in `MessageList` to choose prose at 640 px and above, short labels at 480–639 px and the existing phone layout below 480 px. Touchscreens without hover retain the phone layout below 640 px. Preserve live and exported summaries. No new settings or per-row measurements.

`TurnExecution` reuses translated action phrases and the existing edit → command → read priority. Counts represent calls, not distinct files. Use neutral labels for failed categories. Show two categories and the remaining category count. Preserve a known single filename. Keep the duration outside the ellipsized text in `TurnCollapseRow.module.css`.

## Acceptance

Resize the list without changing the viewport. Desktop summaries stay on one line with a visible duration; hover and keyboard focus reveal all categories and metrics. Verify expand/collapse, long names, repeated reads, failures and phone icons with inline tokens. No change to tool accounting or expanded steps.
