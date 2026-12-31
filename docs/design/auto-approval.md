# AUTO review snapshots

[English](auto-approval.md) | [简体中文](auto-approval.zh-CN.md)

## Problem and scope

The scheduler and ACP Session independently apply AUTO decisions. Execution status cannot distinguish policy, local guards, classifier escalation or manual fallback. S1 covers direct AUTO policy decisions and AUTO evaluations, not later human answers, health, UI, persistence or aggregate statistics.

## Design

- In core, `autoMode.ts` reports the applied outcome, not a prediction from the classifier. `classifier.ts` brackets the existing fast, thinking and main queries. `sideQuery.ts` and `baseLlmClient.ts` forward resolved model and available response counts before schema validation. No extra requests, retries or permission changes. Never copy input, reasoning, prose or exceptions into snapshots.
- `coreToolScheduler.ts` projects `autoApproval` on outgoing calls without replacing internal objects used for pending identity checks. `tool-call-permission.ts` forwards the same review for replacement input. Each evaluation has a fresh ID; abort or supersession closes live work. Consumers key by session, call and review ID and replace snapshots, never sum repeated frames.
- `acp-tool-batch.ts` deduplicates scheduler snapshots; it and the separate `Session.ts` path skip plan-only TodoWrite and send optional `_meta.autoApproval` on ACP tool updates without changing tool status. A status-less frame carrying only `_meta.autoApproval` (no content/title/kind) is metadata-only: ACP bridges and IDE/TUI adapters skip it, while SDK protocol UI types, normalizer and transcript attach bounded fields to the matching tool block without creating a card or splitting text, holding the snapshot until the block exists. Older peers can omit or ignore them. A fallback is not a denial; approval is not execution success. Missing usage is unknown, not zero.

## Acceptance and follow-up

Verify fast allow, escalation, deadline fallback, partial usage, cancellation, pending rechecks, isolated calls and metadata merging with focused tests and a loopback ACP smoke test. Transport loss can omit intermediate snapshots. Historical backfill and presentation remain out of scope.
