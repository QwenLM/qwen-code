# Event Inbox: GitHub PR scheduler

[English](inbox-pr-scheduler.md) | [简体中文](inbox-pr-scheduler.zh-CN.md)

## Problem and scope

Normalized events alone cannot prevent duplicate work or stale publication across restarts. Under `packages/serve/src/inbox`, `github-pr-scheduler.ts` owns scheduling and `github-pr-store.ts` owns a private, single-writer ledger. No daemon wiring, GitHub calls, model execution or publication is included.

## Scheduling and authority

- Reserve 1–16 global slots across repositories, including checks and exiting workers. Serialize by normalized repository, PR number and action. Deduplicate deliveries per key and heads within an open period while history is retained.
- If A runs and B then C arrive, only C waits. A keeps its slot without being aborted but immediately loses `isCurrent` and cannot update its session. Publishers must check ownership before publishing.
- Close cancels queued work and signals all active actions immediately. Only an authoritative reopen notification may lift a closed marker, never a merged one. `reopen` does not schedule work or forget deliveries. A fresh push still requires `recheck` to return `current`; errors block dispatch.

## Persistence and recovery

Create directories with `0700` and atomically replace the file via a flushed `0600` temporary file. Store only allowlisted `PrTaskFailure` codes, not exception text. Reject invalid or oversized state and stop on write failure. Limits: 8 MiB, 512 tasks, 1024 close markers and 2048 deliveries; eviction limits deduplication, not the need for authoritative checks.

Recover only the newest eligible task per key. Rotate interrupted task IDs and pass prior sessions only to `recheck`. Cancellation survives restart. Recovery does not guarantee exactly-once external effects.

## Acceptance

From `packages/serve`, run `npm run test -- src/inbox/github-pr-scheduler.test.ts`. With temporary files and controlled workers, verify slot limits, A/B/C ownership, close and reopen checks, restart deduplication, permissions, failure redaction and refusal of corrupt or unwritable state.
