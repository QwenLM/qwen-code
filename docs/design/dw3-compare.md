# Dynamic Workflow: compare History runs

[English](dw3-compare.md) | [简体中文](dw3-compare.zh-CN.md)

## Problem and scope

History shows individual runs and can include other chats in the project. Compare two available terminal runs in the current session without opening details or assuming identical scripts. This is read-only: no storage, protocol, editor, template, save or run changes. No cost, quality or hit-rate estimates.

## Design and risks

`WorkflowRunsPage.tsx` mounts `WorkflowRunComparison.tsx` in History only for a matching session snapshot. Require matching `parentSessionId` for restored records; session-local tasks may omit it. Only caller UUIDs ignore case. Hide comparison when no eligible runs remain. Keep only distinct run IDs in the picker and resolve both from the current snapshot. Reset on session change or removal, never pair by position or retain old metrics.

Show status, `runtimeMs`, output `tokensSpent`, dispatched and finished agents (including failures and cache hits), and explicitly failed dispatches and nested calls by label or ID. Recorded failures need not explain the entire run. Never infer failure from cancellation or missing entries. Show unknown for unavailable values; compute B − A only for known numeric pairs, preserving zero. For an interrupted run whose checkpoint recovery synthesized `tokensSpent` as zero and fell back to zero agent counts without a journal, keep the recorded duration but show tokens and zero counts as unknown. Numeric cells carry `dir="ltr"` so signs stay before the digits in RTL layouts.

## Acceptance and validation

Component and page tests cover eligibility, replacement, differences, failures and missing values. Check keyboard access and layout in Chromium on desktop/light and narrow/dark with synthetic snapshots. History details remain accessible and comparison sends no commands.

## Open questions

None. Records outside the snapshot are unavailable by design.
