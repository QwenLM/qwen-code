# Web Shell: model choices and file edits

[English](web-shell-task-clarity.md) | [简体中文](web-shell-task-clarity.zh-CN.md)

## Problem

New users encounter specialized model options alongside the main selection. File approvals can repeat a long path, while the collapsed execution row can show just a count.

## Design

Keep model management separate from auxiliary selectors and advanced controls. Group visible rows only after host and scope filtering. Keep search results flat. Do not change settings storage or add another mode.

For file approvals, emphasize the target without hiding full paths, warnings or the diff. Do not infer a new file from the tool name or change authorization. For a successful unambiguous single-file edit, show the filename in the existing execution row. Preserve the original summary for mixed, ambiguous or failed operations. Do not equate call counts with file counts.

## Acceptance

Verify model selection, filtering and access to advanced controls. Check the pending approval before any write, explicitly approve once, and verify the file and collapsed result. Check desktop, tablet and phone layouts for clipping and extra lines. Verify fallback cases in unit tests. No protocol changes.
