# Web Shell: reveal tool issues (B2)

[English](web-shell-tool-outcome-reveal.md) | [简体中文](web-shell-tool-outcome-reveal.zh-CN.md)

## Problem and scope

B1 counts failed and cancelled attempts in completed groups but single and live summaries can hide them. Add navigation in interactive Daemon `ToolGroup.tsx` only. Leave file aggregation, active summaries, approvals, agent drawers, managed detail loaders and exports unchanged.

## Design and constraints

- Inspect top-level calls in order. Cancellation overrides timeout and failure. Use structured `outcome: timed_out` evidence, never arguments, duration or prose. A later success does not erase an attempt. Reuse `ShellHistory.tsx` classification and leave its failed command link and single MCP summaries in charge where present. Keep B1 counts; identify timeouts as a subset of failures.
- Add a localized sibling button with its own CSS module, not an interactive child of the summary. On activation only, pause follow, use `revealTool` to expand the group and row, then scroll and focus within this group. Use the summary for a single hidden row header. No automatic navigation on updates.

## Acceptance and validation

Component tests and isolated Chromium at desktop and narrow widths in light and dark: check cancellation precedence, explicit timeout, retry, mixed/live groups, no duplicate Shell/MCP alerts, click and keyboard navigation to the first issue, no focus theft or clipping. No open questions.
