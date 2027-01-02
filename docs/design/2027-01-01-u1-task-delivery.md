# U1: Turn delivery in Managed task details

[English](2027-01-01-u1-task-delivery.md) | [简体中文](2027-01-01-u1-task-delivery.zh-CN.md)

## Scope

A delegation task identifies a turn, but its destination can advance. Only `getWebShellTask` adds optional `deliverySha` (OpenAPI 1.201.0). Lists, public tasks, actions, storage and stacking stay unchanged.

## Evidence and access

After checking parent and target visibility, `ManagedTaskService` requests a completed LOCAL delegation's exact receipt through `SessionQueryStore`. Under session locks, `JdbcLocalDelivery` checks the caller's current OWNER/OPERATOR grant, parent, run, record resource, workspace, target session and turn. Share [A4](2027-01-01-a4-local-delivery.md) verification of the unique operation, terminal epoch/cursor, participants, policy, checkout identity and settled sent record (accepted or consumed), not the latest-turn selector. Only the frozen full 40/64-hex head qualifies. Missing proof or lost access omits the field; never infer it from HEAD, base, output or another turn. Reviewing a receipt does not authorize reuse as a stack base.

## UI and acceptance

`ManagedTaskPanel` shows the turn and full SHA or unknown in delegation detail, beside existing target navigation. P11a grouping and restored selections carry no SHA. Clear stale proof after failed reads, workspace changes or revocation; a successful detail read can supply fresh proof. Live workspace Git views do not identify a historical turn; do not link them as its diff. Check six locales, narrow wrapping, stale/error states and malformed values offline. In `SessionDelegationDispatchTest` check distinct turns after later commits, tool-only runs, list omission and grant downgrade. Parent verification covers Java contracts, H2 and MySQL 8.4.
