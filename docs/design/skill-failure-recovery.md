# Web Shell Skill failure recovery (S6)

[English](skill-failure-recovery.md) | [简体中文](skill-failure-recovery.zh-CN.md)

## Problem and scope

Skill failures lack a typed cause. A disabled, missing or path-gated skill cannot be distinguished by a failed status or today's catalog. Change only Web Shell cards and main chat wiring, not Core, management, statistics or requests.

## Decisions

- In `ToolGroup` show localized input conflicts and invalid field types or blank values following `validateToolParams`. Missing evidence stays neutral. Never interpret output, titles or success diagnostics. Cancellation wins.
- `DaemonSessionProvider` captures the transcript cursor at `replay_complete` for `App`, resetting it on attachment. Offer actions only for newer top-level calls in the connected writable session. Without identity, in history, offline or in documents, keep text only. Exclude interactive code and translations from HTML.
- Offer the existing Skills panel for discovery or unavailable names. Only an exact, safe session skill can populate an empty composer with `/name ` for editing. Recheck text and attachments synchronously; never reuse arguments or submit.

## Acceptance and risks

Test malformed and private input, misleading output, replay, cancellation and draft protection. Check desktop and touch layouts, zero prompt submissions and the unchanged export budget. Missing cursors intentionally sacrifice actions. No open questions.
