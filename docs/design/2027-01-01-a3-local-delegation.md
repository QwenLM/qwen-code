# A3: Continue and wait for LOCAL delegations

[English](2027-01-01-a3-local-delegation.md) | [简体中文](2027-01-01-a3-local-delegation.zh-CN.md)

## Scope and contract

[A2](2027-01-01-a2-local-delegation.md) creates isolated Sessions but rejects follow-ups. Under its default-off switch, Hosted `create_sub_session` accepts the current `workspace`, an attached `sessionId`, `prompt` and optional `completion` (`first-turn` by default or `sent`). No name, isolation or fallback. Reuse the closed `followUp` envelope, Turn receipt and durable successful `sent` notification. No new ACP surface, cross-Workspace behavior or HEAD evidence (A4).

## Admission and observation

Hosted checks its own journal. `SessionDelegationService` checks the original creation ledger before target policy lookup. `JdbcSessionDelegationStore` repeats ownership, LOCAL project, READY checkout binding and A1 policy checks under lock before admitting a Turn and recording its receipt. Ordinary submission verifies checkout identity. Reject self, nesting, private and missing targets.

`wait_sub_sessions` takes one opaque `taskId` and optional `timeoutMs` (0–60000, default 30000). Recheck Hosted permissions and the current parent's local journal on each poll. Unknown and forbidden tasks look alike. Return recorded status only; timeout adds `timedOut: true`. Never dispatch, cancel or consume a notification. Changes to server grants require a Hosted policy refresh for journal reads.

Approval previews show the task ID and supplied timeout. A parent yields its Harness turn slot when polling starts so a child can run even with a single slot. Every exit restores the slot accounting. Snapshots and immediate answers keep the slot.

## Acceptance

Test reload, timeout, settlement, refusal, replay and one checkout across Turns. Real Hosted recovery and MySQL 8.4 transaction tests remain integration gates.
