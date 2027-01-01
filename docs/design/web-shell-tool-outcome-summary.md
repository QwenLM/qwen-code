# Web Shell: completed tool group outcomes (B1)

[English](web-shell-tool-outcome-summary.md) | [简体中文](web-shell-tool-outcome-summary.zh-CN.md)

## Problem and scope

`ToolGroup.tsx` counts operations, not distinct files. Repeated calls and unsuccessful attempts look alike when collapsed. Change only interactive Daemon completed multi-tool headers, excluding managed detail loaders and document exports. Keep single calls, running states, turn counters, adapters, `toolFormatting` and navigation unchanged.

## Design and constraints

- A separate `tool-outcome-summary.ts` aggregates top-level calls. Count attempts even on failure. For built-in reads and edits/writes separately, count distinct nonblank `args.file_path` or `args.path` strings only for `completed` calls without `wasCancelled`. Compare exact paths; aliases may remain distinct. Never infer identity from basenames, titles, output or MCP. Use `≥` for a lower bound when some successful calls lack paths; omit the file count when none are known.
- Cancellation takes precedence over failure. Use existing ShellHistory counts when available and omit only outcomes already shown there. Count MCP outcomes once at group level. Preserve other actions in mixed groups. Localize the summary and allow wrapping rather than clipping counts.

## Acceptance and validation

Component tests and isolated desktop and narrow Chromium replay: two reads of one path show two calls and one successful file; failed and cancelled calls remain visible but add no files. Check missing paths, mixed groups, shell history, MCP, keyboard expansion and unchanged single/live behavior. No open questions.
