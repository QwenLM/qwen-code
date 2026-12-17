# Inbox Agent S3: read-only triage

[English](inbox-agent-triage.md) | [简体中文](inbox-agent-triage.zh-CN.md)

## Gap and scope

The Web Shell inbox exposes individual events but cannot explain related work. `packages/cli/src/serve/inbox/triage.ts` provides a standalone per-request analysis function, not collection, transport, model infrastructure, UI, or execution. It never reads chats or changes state.

## Contract and decisions

- Call `triageInbox` with authorized events, an optional question, a tool-free `run` and an abort signal. IDs must be globally stable across versions. Keep the newest occurrence per ID, prioritize approvals and questions, and send at most 24 events in one call. Overflow remains visible for human review.
- Only membership in the caller-verified `trustedWorkspaceIds` set enables `inspect` for that exact workspace and session. Reuse one snapshot per workspace/session pair within the request. Check returned identities and project only `state` (`busy`, `waiting`, `human`, `idle`) and optional linked PR status. Accept only a unique `prs` entry matching both `eventId` and `version` with `status` of `pending`, `human` or `clear`. The adapter must check ownership, trust and freshness, and never fall back to another runtime.
- Encode the question separately from untrusted event data. Bound text and output; accept only strict JSON with unique references to the batch. Missing evidence, missing PR evidence for PR events, unknown kinds and human blockers require review. Busy and waiting sessions require at least monitoring. Local decisions override contrary prose; model text is advisory, never authority or an action.

## Risks and verification

Free text cannot be fact-checked by schema. Callers must render it as untrusted text and bind cancellation to the underlying model. With `triage.test.ts`, verify deduplication, isolation, status floors, invalid and partial replies, overflow, injection and cancellation. Every unique ID must appear exactly once unless aborted. The HTTP adapter supplies authorized session state and the model runner. Without a version-matched PR snapshot, PR events remain manual.
