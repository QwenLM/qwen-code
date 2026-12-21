# Live shell rows

[English](running-shell-row.md) | [简体中文](running-shell-row.zh-CN.md)

## Problem and scope

`cd packages/cli && npx vitest run …` consumes two lines but shows only `cd`. Change only the collapsed foreground shell summary in Web Shell. Keep execution, expanded details, literal sleep countdowns and terminal states unchanged.

## Design and acceptance

- `LiveCommandSummary` scans at most 256 prefix characters for simple setup and known wrappers. Only show known tasks after wrappers, never arbitrary arguments or paths. Fall back to the description or `Shell` when setup is ambiguous. Recognize a simple pair of Git actions without claiming to track subprocess progress.
- `ToolGroup` uses the shared spinner instead of the terminal icon and text shimmer for live rows. Keep localized running text for assistive technology and respect reduced motion.
- Use available width to keep description, `vitest run` and tabular elapsed time (`9s`, `1m 23s`) together or move the command below. Check both widths, expansion, secret omission and timer cleanup.
