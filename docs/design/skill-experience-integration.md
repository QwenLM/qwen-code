# Skill activation in conversation history

[English](skill-experience-integration.md) | [简体中文](skill-experience-integration.zh-CN.md)

## Problem and scope

Identical calls can load instructions, reuse context or delegate a command. A slash expansion is a user input, not a tool success. Connect the existing diagnostics and invocation markers without new model turns, permissions, registry lookups or migration.

## Design

- Core scheduler and ACP Session retain successful Skill diagnostics beside the recorded display, never in model parts. The live emitter and transcript replay share the ACP result projection. Restrict kind, source and warning summaries to known values; do not copy arguments, paths, errors or instructions.
- SDK normalization and transcript reduction join the automatic start and result by call ID. A manual expansion updates the existing user input by exact prompt ID via session metadata; historical input already carries that marker. Never match by slash spelling or position.
- Web Shell message adapters, ToolGroup and MessageItem show localized state and known origin. Failure and cancellation win. Missing evidence preserves neutral labels and explicit query detection. Unknown metadata must not become display text. The standalone HTML export keeps its existing labels to avoid shipping interactive translations to every reader.

## Acceptance and risks

Compare live and restored desktop and touch views for manual, query, load, reuse, command, disabled, invalid and missing MCP scenarios. Check model request counts, malformed records and private markers. The main risk is dropped metadata across replay or cached rows. No open product decisions.
