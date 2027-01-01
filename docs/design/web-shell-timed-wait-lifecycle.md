# Full-Lifecycle Timed Wait Presentation in Web Shell

[English](web-shell-timed-wait-lifecycle.md) | [简体中文](web-shell-timed-wait-lifecycle.zh-CN.md)

## Scope and design

Previous timed-wait work (`web-shell-timed-wait.md`, `web-shell-live-wait-reason.md`, and `web-shell-wait-context.md`) only specialized the live collapsed summary in `LiveCommandSummary`. Expanding a timed wait fell back to a generic shell card with an empty output box, default timeout row, and raw `# intentional-sleep:` command comment; completed timed waits reverted to terminal icons, omitted measured wait durations, counted toward `ranCommands` in tool/turn summaries, and failed to match `ShellHistory`'s regex whenever `# intentional-sleep:` comments were present.

This change unifies timed-wait presentation across the full Web Shell lifecycle without protocol or execution changes:

- **Shared strict parser (`toolFormatting.ts`)**: Extract `parseTimedWaitCommand`, `getTimedWait`, `formatTimedWaitDuration`, and `formatTimedWaitElapsed` so `LiveCommandSummary`, `ShellHistory`, `ToolGroup`, `ShellToolOutput`, and sidebar task-activity detection share the exact same single-literal-`sleep` grammar (supporting optional time units, trailing `# ...` comments, and single trailing line terminator while rejecting compound/multiline/oversized/background commands). Parsing is cached per tool `args` object so repeated `MessageList` renders do not re-read raw command arguments. `ShellHistory` now folds real `sleep N # intentional-sleep: ...` waits.
- **Completed collapsed & expanded rows (`ToolGroup.tsx`, `TurnExecution.tsx`)**: Keep the static clock icon for single completed waits, all-wait groups, and wait rows inside expanded groups; prefer `getWaitReason` (sanitized for display) without leaking `# intentional-sleep:` comments; show measured duration when recorded (without altering labels when timestamps are absent); and count timed waits under a dedicated `waited` summary kind instead of `ranCommands`.
- **Lightweight expanded wait card (`ShellToolOutput.tsx`, `ToolChrome.module.css`)**: For clean timed waits (no stdout/stderr, no failure, no notices/errors/signals, and no non-zero live output metrics), render a compact timed-wait header and body — showing wait reason, live elapsed/remaining progress (only when a recorded `startTime` exists in interactive mode), or planned/actual durations when settled, with the raw command tucked into a `<details>` collapsed by default (expanded in HTML document exports). The card header omits the redundant elapsed value because the progress block or planned/actual facts already show it. Omit the empty output box and foreground default-timeout row. Any timed wait that produces output, fails, or times out falls back to the full shell card so diagnostics stay immediately visible.

## Acceptance

- Verify running, completed, cancelled, pending, missing-timestamp, zero vs non-zero live metrics, diagnostic-fallback, and HTML document export states for timed waits in `ShellToolOutput`.
- Verify `ShellHistory` folds repeated `sleep N # intentional-sleep: ...` waits while still rejecting multiline and operator-chained commands.
- Verify `ToolGroup` and `TurnExecution` count timed waits separately from commands, preserve clock iconography, show measured durations when recorded, never treat non-shell tools with sleep-like command arguments as timed waits, and never leak raw `# intentional-sleep:` comments into collapsed headers.
- Verify all six Web Shell locales (`en`, `zh-CN`, `zh-TW`, `ja`, `ru`, `ar`), Web Shell CSS scoping / artifact boundary checks, and the `web-templates` document export runtime budget.
