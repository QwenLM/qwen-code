# Watch and Fix S3: first round and pending signals

[English](waf-s3-round.md) | [简体中文](waf-s3-round.zh-CN.md)

## Problem and scope

The start receipt covers prompt admission, not registration. Ten seconds of click deduplication cannot fence a three-hour repair. The bundled skill records a generation but creates cron after the repair. Central observation is optional; enabling it is not part of S3.

## Design

- `autofix-pr-session-start.ts` shares `autofix-concurrency-gate.ts` with the central driver via `server.ts`. Reserve synchronously inside archive and runtime guards. Replay an identical live receipt; reject conflicting owners/options or a full/paused gate rather than queue stale user commands. Keep the PR fence until bridge settlement, even after slot expiry. Never interrupt a human turn.
- Key by normalized host/owner/repo#number; owner is workspaceId/sessionId. Read S1's durable owner before synchronous admission. A native generation excludes central and legacy delivery. For non-native watches the optional `registeredOwner(prKey)` gate lookup restricts central delivery to the matching scheduler, owner and generation (`watch.task`, never a cron id). Revalidate before waking and in `pr-watch-deps.ts` after asynchronous prefetch; defer busy sessions. Without S1 use only the existing skill scheduler. No new storage or registration claim. S1 owns persistence and S2 recovery; SDK/UI are separate.
- After confirmation, the bundled skill schedules and checks ownership before first repair, including resume. Preserve Ask/Auto and one-shot rules. A fresh background fix marker already freezes the CLI cursor; compare the first scheduled sample against the prepared head in `snapshot.ts`.
- `autofix-central-driver.ts` leaves changes in existing pending while busy. On the next drain combine outstanding keys against the latest head and acknowledge only that batch after successful turn settlement. `session-prompt-admission.ts` releases failed and cancelled repair receipts for retry. Do not introduce timers or a second dispatcher.

## Validation and limits

Hold a prompt through expiry, repeat starts across routes, fail/cancel it and retry. Inject multiple changes and a newer head; require one follow-up and no replay. Check first probe and skill ordering. No real GitHub operations. Runtime leases do not survive restart; detached fixes rely on the existing attempt marker. S1 integration must supply authoritative ownership and exclude competing scheduler paths.
