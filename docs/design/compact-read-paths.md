# Compact file names for completed reads

[English](compact-read-paths.md) | [简体中文](compact-read-paths.zh-CN.md)

## Problem and scope

[Issue #7009](https://github.com/QwenLM/qwen-code/issues/7009) asks which files
a group read. A single read already shows its description. A completed batch
shows only a count, so even two short file names require opening details.

Keep the count visible, as requested in
[#6813](https://github.com/QwenLM/qwen-code/issues/6813). Add names only when
the summary has room on its existing row. This is a terminal display change.
Tool execution, history, full detail and the rules that keep edits, writes
and approvals visible individually stay unchanged.

## Presentation

- When `ui.showToolCallDetails` is false, compact and process summaries show
  counts even for a single read or command. Omit the active path too. A
  cancellation or image may still require its own output, but does not
  reveal other calls. Clicking to expand a group with an edit restores the
  single read path or the multi-read preview. Ctrl+O shows individual calls.
- With details enabled, keep the current path and timer for active groups.
  Add a multi-read preview only once the group is committed and all calls
  have succeeded, including tools shown on their own rows.
- Keep the localized category counts in their current order. Append the read
  paths after a middle dot, using the same separator as the active hint.
  For example, `Read 3 files · src/{a.ts, b.ts, c.ts}` or
  `Read 3 files · a.ts, b.ts, +1 more`.
- Use the displayed descriptions in call order. They already carry the
  workspace-relative or external path and any line or page range. Reuse the
  single-call sanitizer. Never read raw arguments or resolve recorded paths
  against the current directory. If any read lacks a safe label, keep counts.
- Fold only a common directory ending at a slash or backslash. Keep the
  original separators. If only one name fits, show its full label without
  braces. If no complete name and required remainder fit, show counts alone.

## Implementation and constraints

The shared formatter in `packages/cli/src/ui/utils/tool-group-summary.ts`
measures terminal cells, including punctuation and the localized remainder.
The width determines how many whole labels fit. A fixed number of names would
waste space in a wide terminal and overflow a narrow one. Check the full list
even if an earlier partial list with a remainder did not fit.

Ink's `CompactToolGroupDisplay` and OpenTUI's `transcript-view` reserve the
status area. Ink's `ProcessSummary` reserves the disclosure marker, duration
and localized interaction hints. Resizing must recompute the available space.
A caller without a width keeps the original count. Never add a row or hide
other tool categories to make space.

## Verification

Exercise sibling and nested paths, unrelated directories, Windows separators,
line ranges, wide characters, invalid descriptions, and exact width boundaries.
Check that a terminal resize reveals or hides names without losing counts or
the control hint. Compare Ink and OpenTUI, check active and expanded rows, and
verify the underlying history still contains each call exactly once. Reserve
both status cells at the exact fit boundary. With details hidden, check a
single call after a thought and a batch beside a canceled or image result.
Click to expand one or two reads with an edit. With details enabled, check
that waiting, running or canceled siblings suppress the multi-read preview.

## Open questions

None. Changing how individual tools format their paths is outside this scope.
