# Event Inbox model guidance

[English](inbox-model-guidance.md) | [简体中文](inbox-model-guidance.zh-CN.md)

## Problem and scope

The picker conflates empty and filtered lists. Pool order and maintenance routing are implicit. Failed saves suggest refreshing a draft, and cases hide recorded routing. This proposal changes Web Shell only, not scheduling, permissions, storage or API contracts.

## Decisions

- S1: `InboxSchedulerSettings` should guide users to model setup and preserve leave confirmation. Only apply the destination workspace after the user confirms leaving. `InboxModelPicker` should distinguish an empty catalog from a missed search and keep stale selections recognizable.
- S2–S3: `InboxModelPools` should explain matching confirmed preferences, the default Flash tier and no automatic escalation. Mark the first enabled candidate in draft order, not a guaranteed winner. Runtime health can change.
- S4: `InboxScheduler` should distinguish invalid input, temporary unavailability and uncertain save outcomes. A lost response can follow a successful write. Keep the warning and label the last confirmed mode through edits and discard until a fresh read or confirmed write replaces the snapshot. Preserve the draft and existing 409 checks. Never retry automatically or expose raw errors.
- S6: Show optional case `modelRouting` data including fallback or pause reasons. Selection precedes admission, so never claim usage. Omit absent records.

## Acceptance and limits

Verify empty/search states, guarded navigation, reordering and disabling, 400/403/503/network/409 recovery and selected/paused/legacy cases. Check keyboard access and wrapping at 390 and 1360 px in dark and light themes. Conflict merging, predictive previews and per-attempt history are separate work. No open API decisions.
