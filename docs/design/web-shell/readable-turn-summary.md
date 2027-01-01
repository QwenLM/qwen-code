# Readable desktop turn summaries

[English](readable-turn-summary.md) | [简体中文](readable-turn-summary.zh-CN.md)

## Decision

Icons alone make file reads hard to distinguish from edits, while hiding token metrics on wide desktop rows forces unnecessary hovers. Reuse the message list's existing width observer in `MessageList` to pick three tiers: labeled icons with up to three categories at 640 px and above, labeled icons with up to two categories at 480–639 px, and the existing phone layout below 480 px. Touchscreens without hover retain the phone layout below 640 px. Exported static transcripts keep their compact icon rendering. No new settings or per-row measurements.

`TurnExecution` pairs each category's light 12 px icon with a neutral short label (`编辑 4`, `命令 8`, `读取 6` / `4 edits`, `8 commands`, `6 reads`) in edit → command → read priority for both completed and live desktop turns, collapsing extra categories into `+N`. Counts represent calls, not distinct files; neutral nouns avoid success phrasing when any call fails; known single-file edits preserve the filename with ellipsis truncation and expose a native `title` only when the filename actually overflows. Compact token usage (`↑in (pct%) ↓out`) and duration stay right-aligned on the same single line in `TurnCollapseRow.module.css`, so elapsed time does not jump when a turn completes. Because the row already shows readable actions, tokens, and duration inline, desktop turns no longer attach a redundant full-row hover tooltip to the summary or metrics; only the `+N` overflow badge opens a single-line tooltip listing the collapsed categories on hover or keyboard focus, while screen-reader `aria-description` keeps the full summary.

## Acceptance

Resize the list without changing the viewport. Desktop summaries stay on one line with labeled icons on the left and right-aligned compact token usage and duration on the right; wide rows show up to three categories plus `+N`, narrow desktop rows show up to two plus `+N`. Hovering the visible action badges, right-aligned metrics, or turns without `+N` opens no tooltip; hovering `+N` or focusing an overflowing row with the keyboard reveals a single-line tooltip containing only the hidden categories. Single-file edit labels set a native `title` only when truncated. Verify live turns, expand/collapse, long filenames, repeated reads, failures, and phone icons with inline tokens. No change to tool accounting or expanded steps.
