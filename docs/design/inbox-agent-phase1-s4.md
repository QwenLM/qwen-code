# Inbox Agent phase one: session lifecycle (S4)

[English](inbox-agent-phase1-s4.md) | [简体中文](inbox-agent-phase1-s4.zh-CN.md)

## Boundary

[Phase one](inbox-agent-phase1.md) needs a unique development session, not just the session emitting a notification. `serve/inbox/runtime-adapter.ts` supplies runtime evidence to `session-lifecycle.ts`. No routes, executor changes, prompt delivery or daemon startup. A recommendation is not authorization.

## Resolution

Require an allowed, current, trusted public runtime and a matching origin and PR number. Combine active project PR sidecars and live bindings. Reject ambiguous provenance, unknown watches, Watch/Autofix on the PR or target, and unsafe live state. Never substitute primary, review or verification sessions. Only an explicitly targeted active disk session can be resumed; recheck live ownership afterwards. A Case binding takes precedence over creating again. `new_per_case` does not bypass a busy owner.

## Admission and recovery

S6 must hold the shared lock and revalidate approvals, revisions, head, budgets and permissions at admission. S3 must atomically reserve one intent per workspace/Case, including decision and requested UUID, before creation and persist the exact binding afterwards. Only a fresh reservation can create. On uncertainty retain the intent for human reconciliation; never retry spawn. A separate decision is required to dispatch.

`POST /session` handles UUID reservation, thread creation, worktree marker and sidecar. Do not substitute raw bridge spawn. `restoreSessionCore` restores history but does not prove a restricted tool policy. Neither worktree isolation nor HTTP success proves authorization or durable acceptance. Creation and resume require injected restricted operations with durable receipts; none is installed by default. Verify runtime, requested identity and isolation before binding. Archive eligibility requires a durable Agent binding, verified completion, idle session, elapsed delay and no executor undo suppression for any reference. S6 owns actual archive under the Autopilot lock.

## Acceptance

Isolated tests must reject cross-project routing, duplicate or uncertain creation, stale ownership, missing evidence, premature archive and undo bounce. V1 must prove real restricted admission, restart reconciliation and lock sharing before enabling automation.
