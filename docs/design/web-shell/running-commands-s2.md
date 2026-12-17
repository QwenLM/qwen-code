# Completed Shell history in chat (S2)

[English](running-commands-s2.md) | [简体中文](running-commands-s2.zh-CN.md)

## Problem and scope

A command count hides failures, while opening 30 calls can expose nine sleeps interleaved with checks. Change only the interactive ToolGroup view, not the transcript, active summary, output cards, approval UI or document export.

## Design

Connect a separate ShellHistory projection and CSS module to ToolGroup and localize `runningCommands.history.*` in all five catalogs. Count Shell calls only. For two or more Shell calls, keep the collapsed title on one line and show only a nonzero failure button beside it in muted neutral styling (highlighting to foreground text with an underline only on hover or focus-visible, rather than destructive red). Expand with the existing toggle to see all nonzero counts. A lone Shell call keeps its existing row. Cancellation wins over failure; timeouts, errors, signals and nonzero exits are failures. Require a valid foreground `shell_result` with exit code zero for success. Treat launch receipts and insufficient evidence as unknown. The failure button pauses tail follow, opens the group and reveals the first failing row in place; a reveal request arriving after a folded run is mounted opens that run too.

Collapse adjacent successful waits and a narrow allowlist of repeated read-only probes, including alternating polls. Match complete command arguments, never descriptions. Split on changes in directory, parent, agent or probe, intervening thoughts, other tools and uncertain results. Never combine across groups. Unrecognized syntax stays visible; this is a presentation heuristic, not a security policy. Expand in original order using the existing rows.

## Acceptance and open questions

Verify counts, failure navigation, mixed-group labelling, post-mount reveal into a folded run, reversible ordering and boundaries with component tests and desktop/mobile browser replay. Check the export size gate. No open protocol decisions; historical approvals absent from the projection cannot be inferred.
