# Managed first-turn draft on workspace changes

[English](managed-first-turn-draft.md) | [简体中文](managed-first-turn-draft.zh-CN.md)

## Problem and scope

`WorkspaceBindingCreator` queries `{agentId, workspaceId}` but reuses approval by agent, can silently omit Plan, and disables attachments while loading, clearing files. Keep the existing negotiation and server policy. Do not change directory confirmation, Worktree restoration or frozen retries.

## Decision and acceptance

Separate explicit approval and Plan choices from returned defaults. Scope choices to the provider, client, agent and workspace. If the effective mode changes, require a new choice or a return to the original target. Keep attachments removable on text-only targets and block submission rather than trimming input. Reject stale callbacks and recheck after asynchronous preparation. Refresh options on `workspace_unavailable` without automatic resubmission.

Test delayed replies, failure and retry, shared Full Access availability and a round trip with Plan and a file. Verify the exact create payload and zero calls while blocked. This protects mounted drafts, not persistence across reloads.
