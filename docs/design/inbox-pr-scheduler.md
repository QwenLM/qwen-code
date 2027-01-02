# Event Inbox: GitHub PR scheduler

[English](inbox-pr-scheduler.md) | [简体中文](inbox-pr-scheduler.zh-CN.md)

## Problem and scope

Normalized events alone cannot prevent duplicate work or stale publication across restarts. Under `packages/serve/src/inbox`, `github-pr-scheduler.ts` owns scheduling and `github-pr-store.ts` owns a private, single-writer ledger. No daemon wiring, GitHub calls, model execution or publication is included.

## Scheduling and authority

- Reserve 1–16 global slots across repositories, including checks and exiting workers. Serialize by normalized repository, PR number and action. Deduplicate deliveries per key. Within an open period, a fresh delivery may retry a `blocked` or `failed` head. Retained records otherwise suppress duplicates except for the confirmed return to an unstarted head described below.
- If A runs and B then C arrive, only C waits. A keeps its slot without being aborted but immediately loses `isCurrent` and cannot update its session. Publishers must check ownership before publishing.
- Close cancels queued work, signals all live workers for the PR's action keys immediately even if their ledger row was already superseded, and keeps a slot occupied until the check exits. Closing marks matching task history as belonging to the prior open period, so reopening or marker eviction cannot let canceled records suppress the same head; delivery IDs remain for replay protection. While retained, only an authoritative reopen notification or a push explicitly confirmed open may lift a `closed` marker, never a `merged` one. `reopen` does not schedule work or forget deliveries. A fresh push still requires `recheck` to return `current`; errors block dispatch.
- `confirmedOpen` is reserved for a caller that has just observed the PR open: after delivery replay is rejected, it clears a `closed` marker and queues the head in one serialized write, but never clears `merged`. A fresh authoritative delivery also immediately revokes queued or running work for a different head before historical deduplication; a head whose earlier attempt was superseded or guard-rejected before `run` actually started is queued for a fresh check. `isClosed` reports only `closed` markers for reconciliation. Upgrading a marker to `merged` moves it to the newest position, and capacity eviction drops a `closed` marker before any `merged` marker.

## Persistence and recovery

- Create directories with `0700`. Read the ledger only from an owned regular file that is not multiply linked, opened without following symlinks; reject symlinks, FIFOs and other non-regular files, loose permissions and files over 8 MiB on the opened handle. Atomically replace the file via a flushed `0600` temporary file; recovery best-effort sweeps matching orphaned temporary files older than one minute.
- Store only allowlisted `PrTaskFailure` codes, not exception text. Reject invalid state and stop on write failure. Limits: 8 MiB, 512 tasks, 1024 close markers and 2048 deliveries; eviction limits deduplication, not the need for authoritative checks.

Record dispatch when `run` starts, even before a session is registered. Recover only the newest eligible task per key. Rotate interrupted task IDs, retain the dispatch flag and pass prior sessions only to `recheck`. Cancellation and revocation by a newer head survive restart, even when the replacement head already succeeded and needs no queued task. Recovery does not guarantee exactly-once external effects.

## Acceptance

From `packages/serve`, run `npm run test -- src/inbox/github-pr-scheduler.test.ts`. With temporary files and controlled workers, verify slot limits, A/B/C ownership, close and reopen checks, confirmed-open replay ordering, retryability, close-marker eviction, restart deduplication, permissions, temporary-file cleanup, failure redaction and refusal of corrupt, symlinked or unwritable state.
