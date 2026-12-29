# Read-only workspace session context, artifacts, goal, and attachments

[English](workspace-session-read-only.md) | [简体中文](workspace-session-read-only.zh-CN.md)

## Problem and scope

The legacy session context, artifacts, goal, and attachments routes assume a live session. A client should not have to restore a historical session to display its last recorded model, approval mode, saved artifacts, goal state, or persisted attachments. This design changes no existing legacy session route or storage format.

## API and ownership

- `GET /workspaces/:workspace/session/:id/context` returns `v: 1` and `source: 'live'` with the existing live context when the selected workspace owns a live session. Otherwise it returns `source: 'persisted'`, `sessionId`, `workspaceCwd`, and a `persisted` object containing only recorded `modelId` and `approvalMode`, when available. The persisted variant has no live `state` and cannot grant execution permissions.
- `GET /workspaces/:workspace/session/:id/artifact-library` remains the single-session artifacts API for both live and persisted sessions.
- `GET /workspaces/:workspace/session/:id/goal` returns `source: 'live'` with the live `GoalSnapshotV2` when the selected workspace owns a live session. Otherwise it returns `source: 'persisted'` with the canonical `GoalSnapshotV2` (with `activity: 'idle'`) from the logical transcript's latest valid `goal_state` record, or an empty snapshot (`goal: null`) when no goal was recorded.
- `GET /workspaces/:workspace/session/:id/attachments` returns `source: 'live' | 'persisted'` and the session's `attachments` metadata array (empty when no attachments are stored). `GET /workspaces/:workspace/session/:id/attachments/:attachmentId` returns the attachment bytes with `Content-Type`, `Content-Length`, `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, and `Cache-Control: no-store`, or `404` when the attachment is absent or invalid.
- The TypeScript SDK exposes these reads on `DaemonClient.workspaceById(...)` and `DaemonClient.workspaceByCwd(...)` as `sessionContext(id)`, `sessionArtifactLibrary(id)`, `sessionGoal(id)`, `listSessionAttachments(id)`, and `readSessionAttachment(id, attachmentId)`.
- All requests use the selected trusted workspace's runtime and storage, reject conflicting live owners, and use the existing shared archive lock and runtime-generation checks. Successful responses use `Cache-Control: no-store`. None of these routes starts ACP or loads a session.

## Storage and validation

Read the most recent valid explicit model, approval mode, and `goal_state` records on the logical transcript, including archived sessions. Neither the current defaults nor other configuration values are a fallback for missing records. Verify the transcript's workspace ownership and snapshot before reading persisted metadata or attachments; do not compact or rewrite the transcript or create attachment directories on read. Returning empty metadata or an empty goal/attachment state is a valid result for an older session.

Verify all reads over HTTP and the SDK with ACP stopped, already initialized but with the target unrestored, and with a failed initialize attempt. Check for zero read-triggered startup or restore work, live precedence, workspace isolation, and omission of missing legacy metadata. The legacy direct routes remain unchanged.
