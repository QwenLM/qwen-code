# Read-only workspace session context and artifacts

[English](workspace-session-read-only.md) | [简体中文](workspace-session-read-only.zh-CN.md)

## Problem and scope

The legacy session context and artifacts routes assume a live session. A client should not have to restore a historical session to display its last recorded model, approval mode, or saved artifacts. This design adds no attachment or goal API and changes no existing session route or storage format.

## API and ownership

- `GET /workspaces/:workspace/session/:id/context` returns `v: 1` and `source: 'live'` with the existing live context when the selected workspace owns a live session. Otherwise it returns `source: 'persisted'`, `sessionId`, `workspaceCwd`, and a `persisted` object containing only recorded `modelId` and `approvalMode`, when available. The persisted variant has no live `state` and cannot grant execution permissions.
- `GET /workspaces/:workspace/session/:id/artifact-library` remains the single-session artifacts API for both live and persisted sessions. The TypeScript SDK exposes these reads as `sessionContext(id)` and `sessionArtifactLibrary(id)` on `DaemonClient.workspaceById(...)` and `DaemonClient.workspaceByCwd(...)`.
- The requests use the selected trusted workspace's runtime and storage, reject conflicting live owners, and use the existing shared archive lock and runtime-generation checks. Successful responses use `Cache-Control: no-store`. Neither route starts ACP or loads a session.

## Storage and validation

Read the most recent valid explicit model and mode records on the logical transcript, including archived sessions. Neither the current defaults nor other configuration values are a fallback for missing records. Verify the transcript's workspace ownership and snapshot; do not compact or rewrite it. Returning no recorded fields is a valid result for an older session.

Verify both reads over HTTP and the SDK with ACP stopped, already initialized but with the target unrestored, and with a failed initialize attempt. Check for zero read-triggered startup or restore work, live precedence, workspace isolation, and omission of missing legacy metadata. The legacy direct routes remain unchanged.
