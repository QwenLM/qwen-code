# Live Shell summaries in Web Shell

[English](running-commands-s1.md) | [简体中文](running-commands-s1.zh-CN.md)

## Problem and scope

A description hides the command in a collapsed ToolGroup. Parallel calls compete for one clipped line. Show each active foreground Shell separately without changing expanded rows, results, approvals, background tasks, transport or stored transcripts.

## Design

ToolGroup delegates collapsed interactive Shell work to LiveCommandSummary and its CSS module. Keep existing paths for thinking, mixed active tools, pending calls, host overrides and replay-only views. Use the semantic description and a conservative command prefix, never arbitrary argument tails, environment values or comments. Isolate machine text. Use `runningCommands.live.*` in all five languages, excluding interactive additions from document builds.

Use `useSharedNow` and each recorded start, not mount time. Missing timestamps cannot support a countdown. Only a single literal numeric `sleep` (optionally with a time unit and trailing shell comment such as `# intentional-sleep`) qualifies for Waiting. Reject multiline input, operators and expansions. Remaining time is an estimate: clamp at zero and keep waiting for a status event. Never infer success from time or connection loss. No new polling.

## Acceptance and open questions

Verify single and simultaneous commands, narrow screens, elapsed time, zero crossing, unsafe arguments, compound commands, approval, terminal state and replay fallback in component tests and desktop/mobile browser scenarios. Check the document size gate. No open protocol questions; tool start may include scheduling overhead.
