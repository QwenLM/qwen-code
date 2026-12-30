# Web Shell: collapsed single-tool results (C1)

[English](web-shell-tool-semantic-results.md) | [简体中文](web-shell-tool-semantic-results.zh-CN.md)

## Problem and scope

The single-tool button describes the action even after completion. The detail formatter can return stdout or count nonempty lines. Reusing it would expose output or invent totals. Leave groups, live commands, details, adapters and managed results alone.

## Design

In `toolFormatting.ts`, allow only terminal, non-cancelled evidence. Show a completed read's requested line window (not proof of EOF), moving a matching machine-generated suffix into a non-shrinking range so that only the path shortens at 390 px beside a details action. Preserve prose and keep that existing range compact and unique in the header even on expansion. Reuse the whole-string Grep parser, preserving truncation. Glob provides display prose but no structured total or existing safe parser; omit file totals rather than count paths. Use `diffStat` only without user revisions: model and user counts describe successive patches, not a net diff. Require a validated foreground `shell_result`; never show zero on failure or report cancellation as success.

In `ToolGroup.tsx`, keep the result separate from the machine-isolated description and hide it on expansion. Exclude the result logic from the transcript build. Use existing styles, the Shell exit translation and a localized match count with `…` for truncated output. Missing evidence leaves the original header intact.

## Acceptance

Focused tests cover malformed fields, statuses, privacy and duplicate ranges. Replay isolated desktop and narrow sessions, verify the result survives a long description, disappears on expansion and returns on collapse. No new protocol fields; reliable file totals remain outside C1.
