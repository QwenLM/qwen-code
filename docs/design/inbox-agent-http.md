# Inbox Agent HTTP integration

[English](inbox-agent-http.md) | [简体中文](inbox-agent-http.zh-CN.md)

## Problem and scope

The Web Shell inbox requires manual triage. Phase one adds explicit, read-only analysis and follow-ups, not polling, dispatch, approval or changes to workspace sessions.

## Design

Mount `/daemon/inbox/agent` in the normal daemon on the primary listener behind the runtime credential gate. The route is process-global: a single workspace credential must not grant access to the combined ledger. GET lists models and valid in-memory dialogue without inference. POST accepts only a configured model service ID and an optional question, never client events or history. Use the server ledger, triage validator and isolated tool-free conversation. Return groups with the exact event snapshot used for analysis.

Use S2's model discovery and tool-free transport, not its file-backed transcript: only validated answers and user questions enter the six-pair, 30-minute memory window. S1's redacted event ledger persists separately. Use daemon-level settings without workspace overrides. Chunk model candidates into bounded batches of at most 24 events (up to 10 batches / 240 candidates, executing up to 3 isolated model calls concurrently); keep overflow above 240 and PRs without current evidence for manual review. Allow one HTTP analysis request at a time, cap input and share a 60-second request deadline (aborting all in-flight batches on timeout or disconnect). Invalidate history when its authorized evidence or model changes. A failed or timed-out follow-up keeps the last validated dialogue intact; each success reports `reset` when the server starts a fresh context so clients replace rather than append their local turns. Recheck before delivery and fail closed on stale evidence; the client can still use the manual inbox. Do not echo provider errors or cache responses.

## Acceptance and open questions

Exercise authentication, malformed and overlapping requests, cancellation, scope and model changes, and timeouts preserving prior context in route tests. In an isolated packaged daemon verify desktop and narrow Web Shell requests reach a local model stub only on demand, follow-ups work and unavailable analysis leaves manual operation intact. No automatic actions or persistent dialogue in this phase. No open protocol decisions.
