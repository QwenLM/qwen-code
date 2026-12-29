# Inbox Agent phase one: incremental runner (S2)

[English](inbox-agent-phase1-s2.md) | [简体中文](inbox-agent-phase1-s2.zh-CN.md)

## Gap and scope

[Phase one](inbox-agent-phase1.md) needs background scheduling without turning the lossy collector snapshot into a queue. `collector.ts` notifies on revision or trust changes. `agent-runner.ts` is a single writer per daemon. No server wiring, routes, policy, Case store, session actions or Autopilot changes here.

## Admission and recovery

On first enable, persist visible baseline references only. Journal later deltas before synchronous, idempotent S3 `accept`; remove them only after durable return. On startup and `refresh` reconcile the snapshot and S3 `work()` projection. S3 owns correlation and durable version deduplication, including terminal cases. Missing evidence is not success. Report a full snapshot or lost coverage. Only authorized workspaces enter scheduling; daemon issues remain manual.

S3 projects one row per open Case: `key`, `workspaceId`, `revision`, `phase`, `attempts`, `requiredRefs` (current evidence only, missing versions block work), `changedAt` (last evidence time). A failed hook is reported, not automatically replayed; S3 must persist the failure and advance the revision for an explicit retry. Wait 5 seconds from the latest evidence before deciding. Serialize by key; a newer revision invalidates pending work. S5 and S6 must persist transitions before returning and honor cancellation through admission. Recovered `running` rows occupy slots until reconciled by S6, never replayed by S2. V1 calls `refresh` on settings, trust and external Case transitions. Off or revocation aborts outstanding requests, not admitted turns.

## Limits and risks

Persist hourly model and daily creation reservations before invoking a hook (one call or creation per invocation). Count uncertain attempts conservatively, including crashes. Private temporary file plus atomic rename; corrupt state blocks scheduling. S3/S6 enforce attempts and revision checks at the action boundary. No multi-process sharing. A collector gap before observation cannot be reconstructed.

## Acceptance

Use isolated fixtures and controlled time: baseline and idle cost zero; 1000 repeats cost one decision; merge related changes, retain a new revision during work, retry failed admission, restart with queued, running and budget-limited work, revoke or pause mid-flight. V1 must verify real adapters and downstream admission receipts before enabling actions.
