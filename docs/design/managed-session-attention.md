# Managed session attention (D0)

[English](managed-session-attention.md) | [简体中文](managed-session-attention.zh-CN.md)

## Scope

Running turns and Action capabilities do not identify outstanding requests. Only Web Shell `sessions/query` adds optional `pendingApproval` and `pendingQuestion` to `WebShellSession` (OpenAPI 1.171.0 and generated types). Missing means unknown, not false. This snapshot grants no response rights. No UI, Legacy, schema migration, new route or runtime interaction.

## Design

After ordinary visibility checks and pagination, `ManagedActionService` enriches the page with one JDBC batch. Limit disclosure to the authenticated recorded owner of public root sessions; even a shared reader or another operator gets no flags. Match tenant, session and workspace, never roll children up. Read only requested Actions without an admitted decision for that revision, before expiry at one clock sample. Fold validated options versions 3 and 4 independently; no Action data leaves persistence. Refresh the list to observe changes.

## Acceptance

Verify omission, isolation, simultaneous kinds, duplicate requests, terminal states, decision lag and deadline equality on isolated fixtures. Preserve ordering and cursors; check the generated contract. Reconcile the minor version if another contract lands first.
