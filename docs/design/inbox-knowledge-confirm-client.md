# Explicit Inbox knowledge confirmation in the TypeScript SDK

[English](inbox-knowledge-confirm-client.md) | [简体中文](inbox-knowledge-confirm-client.zh-CN.md)

## Contract and boundaries

The preview-only validator rejects the new `token`. Extend `DaemonClient.inboxLearning` and `createInboxLearningClient` without changing serve or applying policy. Each call makes one POST under `/daemon/inbox/agent/manage/knowledge/`, with optional cancellation. No retries or management fallback.

- `previewInboxKnowledge`: preserve draft and scope checks. Only a nonempty, entirely explicit set can carry a 64-character lowercase hex token. Missing tokens allow preview only, including on older servers.
- `saveInboxKnowledge`: after user review, pass the original `preview`, `token` and `confirmed: true` for `{ saved: true }`. The server checks freshness; never infer consent or refresh automatically.
- `listInboxKnowledge`: require `workspaceId`. Return `revision` and at most 1000 matching preferences, unique by event, optional PR signal and routine. Only an empty list may use `empty` instead of a UUID.
- `revokeInboxKnowledge`: require the exact `item`, UUID `revision` and `confirmed: true` for `{ revoked: true }`.

## Acceptance

Use synthetic SDK tests to verify exact paths and bodies, both preview versions, rejection before sending invalid confirmations, and rejection of unexpected fields, duplicate or foreign rows and malformed acknowledgments. Retain HTTP status and cancellation semantics without exposing text, tokens or raw errors, including on 409. No live user data.
