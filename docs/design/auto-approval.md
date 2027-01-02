# AUTO review snapshots

[English](auto-approval.md) | [简体中文](auto-approval.zh-CN.md)

## Problem and scope

The scheduler and ACP Session independently apply AUTO decisions. Execution status cannot distinguish policy, local guards, classifier escalation or manual fallback. S1 covers direct AUTO policy decisions and AUTO evaluations, not later human answers, health, UI, persistence or aggregate statistics.

## Design

- In core, `autoMode.ts` reports the applied outcome, not a prediction from the classifier. `classifier.ts` brackets the existing fast, thinking and main queries. `sideQuery.ts` and `baseLlmClient.ts` forward resolved model and available response counts before schema validation. Stage labels omit the pinned endpoint and are limited to 256 characters. OpenAI usage preserves explicit zero counts and omits missing fields. No extra requests, retries or permission changes. Never copy input, reasoning, prose or exceptions into snapshots.
- `coreToolScheduler.ts` projects `autoApproval` on outgoing calls without replacing internal objects used for pending identity checks. `tool-call-permission.ts` forwards the same review for replacement input. Each evaluation has a fresh ID; abort or supersession closes live work. Only the current review may apply a pending decision or transition the call after a hook. Direct allows use the call's effective approval mode, including AUTO in Plan. Consumers key by session, call and review ID and replace snapshots, never sum repeated frames.
- `acp-tool-batch.ts` deduplicates scheduler snapshots; it and the separate `Session.ts` path skip plan-only TodoWrite and send optional `_meta.autoApproval` on ACP tool updates without changing tool status. A status-less frame carrying only `_meta.autoApproval` and/or `_meta.toolLifecycle` (no status/content/title/kind/rawInput/rawOutput) is metadata-only: ACP bridges and the VS Code companion skip it; SDK protocol UI types, normalizer and transcript attach bounded fields to the matching tool block without creating a card or splitting text, holding the snapshot until the block exists; the daemon TUI adapter annotates an existing card with the snapshot and never creates one. Both ordinary and metadata-only frames use the same subagent identity rules. Older peers can omit or ignore them. A fallback is not a denial; approval is not execution success. Missing usage is unknown, not zero.

## Risk & Scope

- The `serve` hosted harness calls `classifyAction` without a `review` for tool calls and loop wakeups. These decisions produce no `autoApproval` snapshot, so Web Shell cannot display them and per-session AUTO statistics exclude them.
- The `packages/qwen` ACP child does not yet emit `_meta.autoApproval` snapshots or per-session AUTO statistics. The daemon degrades gracefully because snapshots are optional and it ignores their absence.
- The VS Code companion skips metadata-only `_meta.autoApproval` updates before invoking tool callbacks. Its tool cards do not show AUTO review progress or decisions.
- The total-only placeholder-usage rule treats `totalTokenCount` without `promptTokenCount` as a missing split for resume seed counts (core and hosted) and hosted final token counts; the pre-existing ACP `usage_update` and context-occupancy fallbacks to `totalTokenCount` are unchanged.

## Acceptance and follow-up

Verify fast allow, escalation, deadline fallback, partial usage, cancellation, concurrent pending rechecks in both response orders, colliding subagent call IDs and metadata merging with focused tests and a loopback ACP smoke test. Transport loss can omit intermediate snapshots. Historical backfill and presentation remain out of scope.
