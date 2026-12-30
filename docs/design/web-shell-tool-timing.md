# Web Shell ordinary tool timing (A1)

[English](web-shell-tool-timing.md) | [简体中文](web-shell-tool-timing.zh-CN.md)

## Problem and scope

The SDK reducer records client observation and mutation in `createdAt` and `updatedAt`. Reopening a session measures loading instead of execution. An SSE cursor is not proof of live delivery. Fix ordinary tools in `packages/web-shell/client/adapters/{transcriptToMessages,messageTypes}.ts` only. No SDK, UI or A2 changes.

## Decision

Expose optional terminal `durationMs`: take finite nonnegative server duration (including zero), otherwise subtract ordered server `startedAt` from `completedAt`. Anchor the interval at the start when possible, otherwise work back from completion. Keep unanchored duration without inventing a date. Without a duration keep only known completion: an isolated start would make elapsed formatting count until now. Active calls retain live start fallback and no end.

Merge ordinary terminal timing together by call ID, never pairing a permission placeholder with a server end. Preserve message order and timestamps, agent and background lifecycles, and answer timestamps. Todo and workflow consumers can use server endpoints or fall back to message time. Legacy terminal calls without reliable timing lose the misleading elapsed estimate.

## Acceptance and open questions

Run focused adapter and downstream tests, including SDK reduction at different receive times, invalid and missing fields, zero, cancellation, permission merging and background updates. Reopening must yield the same measured duration without changing status or order. No open questions.
