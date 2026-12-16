# Watch and Fix S1: daemon ownership

[English](waf-reliability-s1.md) | [简体中文](waf-reliability-s1.zh-CN.md)

## Problem and scope

A durable current-session Cron rejects children. A PR binding alone expresses neither permission to fix nor the intended recipient. Keep Cron eligibility and Ask/Auto unchanged. S1 owns registration and delivery; start ordering and round leases (S3), reconciliation (S2) and clients (S4) are separate.

## Design

- Persist explicit intent in a separate namespace of `pr-watch-store.ts`, independent of subscription directory switches and observation pruning. Serialize changes by host/repository/number. Pin `workspaceId`, `sessionId`, binding creation time and `watch.task` (generation, not Cron ID). A stopped generation cannot register again.
- `autofix-watch-ownership.ts` checks the active trusted runtime, original ordinary or child session, PR sidecar and local watch. Never infer consent from a sidecar or fall back to a parent, primary or unbound job.
- Reuse PR observation and the central concurrency gate through `pr-watch-deps.ts`. Only the owner may trigger a native tick. Revalidate before admission, fence legacy delivery and persist the signal receipt before sending. A crash between receipt and admission can lose a signal rather than replay it. Do not promise exactly-once execution.

## Interfaces

`POST /sessions/:sessionId/autofix-pr/ownership` is a live-session-owner mutation. Supply `action` (`register` or `disable`), `prUrl`, `task` and explicit `autonomous: true` only for Auto. After a confirmed schedule, call `registerAutofixWatch` directly with the same fields and the resolved registry, runtime and session ID. `disableAutofixWatch` writes a tombstone. `readAutofixWatch` and `listAutofixWatchIntents` are asynchronous; snapshot rows include the PR, the owner under `autofix`, and the last observed state, not proof of a successful repair. A different owner cannot take over. Non-default ports, internal runtimes and SSH are unsupported.

## Acceptance and integration

Exercise ordinary and child sessions with isolated HOME, loopback ports and synthetic PRs. Restart, replay a signal, change owner, revoke trust, stop and unbind. Expect one admission per change, no unauthorized fallback and no extra Cron. The start integration must register the scheduled generation before round one and skip Cron. A disabled refresh timer cannot deliver observations.
