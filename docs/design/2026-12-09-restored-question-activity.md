# Restored question activity exception

[中文](./2026-12-09-restored-question-activity.zh-CN.md)

## Scope

This addendum qualifies the running-terminal rules, goals, and transition matrix in [Workspace Session Live-state Activity Timestamp](./2026-08-18-workspace-session-live-state-updated-at.md). It concerns the bridge's live `updatedAt`, not transcript mtime or persisted catalog ordering.

## Contract

A prompt that only restores an unanswered question preserves the previous activity watermark on completion, failure, cancellation, or timeout. Preservation means keeping an existing timestamp exactly, or leaving the field absent if no eligible turn has completed.

An explicit user answer or decline that resolves the question restores the ordinary terminal rule. An unrelated permission vote does not. Automatic abandonment caused by disconnect, a delivery error, or a session-agent run ending settles the permission wait but is not a user decline.

The daemon marks those cleanup votes with the internal `abandonedPermission` context. Client request bodies cannot set that context. Authentication, permission policy, vote resolution, terminal publication, and cleanup remain unchanged.

## Verification

Cover load and resume, with and without an existing watermark; ordinary completion, error, cancel, and timeout; automatic abandonment; explicit answer and decline; and unrelated permission resolution. Exercise the dispatcher and connection registry cleanup paths, including remote connections configured to preserve running prompts. A subsequent ordinary user turn must still advance activity.
