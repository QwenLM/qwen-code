# Live Shell summaries in Web Shell

[English](running-commands-s1.md) | [简体中文](running-commands-s1.zh-CN.md)

## Problem and scope

A description hides the command in a collapsed ToolGroup. Parallel calls compete for one clipped line. Show each active foreground Shell separately, keep that summary visible while the group is expanded, and tighten the expanded Shell card only while it waits for output. Results, approvals, background tasks, transport and stored transcripts are unchanged, and completed cards keep their existing spacing.

## Design

ToolGroup delegates interactive Shell work to LiveCommandSummary and its CSS module, both collapsed and expanded, so the countdown and per-command rows survive expansion. Keep existing paths for thinking, mixed active tools, pending calls, host overrides and replay-only views. Use the semantic description and a conservative command prefix, never arbitrary argument tails, environment values or comments. Isolate machine text. Use `runningCommands.live.*` in all five languages, excluding interactive additions from document builds.

The collapsed row is fail-closed about command output: it renders only derived facts (state, description, whitelisted command core, countdown or elapsed clock) and never renders `rawOutput` text or a line-count metric. Terminal output is untrusted text whose credential shapes cannot be enumerated, and the transport's `totalLines` counts serialized viewport rows (bounded by `terminalHeight`, default 24) rather than cumulative output, so a line count would be misleading for long commands. Output remains available in the expanded card.

Each row is one flex line while it fits. State, separators and clocks keep their intrinsic width; the description and the command core shrink and clip with an ellipsis, and the description shrinks far harder so the command core stays readable first. The label carries a zero flex basis with an em floor: when a large font scale on a narrow viewport would let the non-shrinking state and clock consume the whole row, the clock (with its separator) wraps onto a second line instead of squeezing both text cells to zero width. More than three parallel commands fold behind a `+N more` label.

Use `useSharedNow` and each recorded start, not mount time. Missing timestamps cannot support a countdown. Only a single literal numeric `sleep` (optionally with a time unit and trailing shell comment such as `# intentional-sleep`) qualifies for Waiting. Reject multiline input, operators and expansions. Remaining time is an estimate: clamp at zero and keep waiting for a status event. Never infer success from time or connection loss. No new polling.

## Acceptance and open questions

Verify single and simultaneous commands, narrow screens, elapsed time, zero crossing, unsafe arguments, compound commands, approval, terminal state and replay fallback in component tests and desktop/mobile browser scenarios. Pin that no output text, tail element or line count reaches the collapsed row even when `rawOutput` carries them, that the command core clips instead of overlapping the clock, and that the tighter expanded spacing applies only to the waiting state. Measure the rendered bundle at the largest font scale on a 390px viewport in a non-Latin locale: the command core must keep a readable width rather than collapsing to zero, and the default scale must still render a single line. Declaration-level CSS assertions cannot catch a zero computed width. Check the document size gate. No open protocol questions; tool start may include scheduling overhead.
