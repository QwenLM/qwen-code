# Web Shell ordinary tool timing (A1)

[English](web-shell-tool-timing.md) | [简体中文](web-shell-tool-timing.zh-CN.md)

## Problem and scope

The SDK reducer records client observation and mutation in `createdAt` and `updatedAt`. Reopening a session measures loading instead of execution. An SSE cursor is not proof of live delivery. Limit the fix to ordinary tools in Web Shell replay and message projection. No SDK, protocol, UI layout or A2 changes.

## Decision

On load, navigation and history pages, match the separate `agent_message_chunk._meta.timing` tool frame to an open main-session call in the same replay batch by ID and tool name. Apply it to the terminal update before reduction, without replacing direct duration or using lifecycle phase times. Missing matches stay unknown.

Expose optional terminal `durationMs`: take finite nonnegative server duration (including zero), otherwise subtract ordered server `startedAt` from `completedAt`. Anchor the interval at the start when possible, otherwise work back from completion. Keep unanchored duration without inventing a date. Without a duration keep only known completion: an isolated start would make elapsed formatting count until now. Active calls retain live start fallback and no end.

Merge ordinary terminal timing together by call ID, never pairing a permission placeholder with a server end. Preserve message order and timestamps, agent and background lifecycles, and answer timestamps. Keep each ordinary call's event time before grouping for todo snapshots, Goal logs and stage frames: prefer recorded completion, then server event time, then the block update time. Never turn that fallback into an execution span. Adjacent untimed snapshots at 1000 and 5000 ms must show 4.0s, with API time independently measured at 1.0s. Legacy terminal calls without reliable timing lose the misleading elapsed estimate.

## Acceptance and open questions

Run focused adapter and downstream tests, including SDK reduction at different receive times, invalid and missing fields, zero, cancellation, permission merging and background updates. Reopening must yield the same measured duration without changing status or order. No open questions.
