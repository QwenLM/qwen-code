# Inbox knowledge preview in the TypeScript SDK

[English](inbox-knowledge-client.md) | [简体中文](inbox-knowledge-client.zh-CN.md)

## Motivation and scope

The existing manager can consult a model or propose changes. Neither is a safe substitute for a read-only preview. Add `inboxLearning.previewInboxKnowledge(request, signal?)` alongside the management methods. Leave learning, scheduling, persistence, serve and UI unchanged.

## Contract

Validate the closed request before sending one REST `POST /daemon/inbox/agent/manage/knowledge/preview`. Require a workspace, event, explicit user source and 1–4096 characters of nonblank text; allow a PR signal only for `pr_attention`. Keep text in the body only, without logging or saving it. The daemon remains responsible for authorization.

Match every draft against the submitted workspace, event, signal and source. Require review-only, zero-evidence results with no authority. Reject unexpected fields rather than forwarding raw content or new permissions. This intentionally requires a client update for contract extensions. Forward cancellation and surface unsupported routes without retrying through management.

## Acceptance

Use an injected fetch in SDK tests. Confirm valid and empty previews, no request for invalid input, rejection of mismatched or privileged drafts, cancellation and a single request on 404. No live daemon or model is needed.
