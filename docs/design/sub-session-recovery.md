# Recovering a sub-session dispatch

[English](sub-session-recovery.md) | [简体中文](sub-session-recovery.zh-CN.md)

## Decision

A lost reply can look like a failed creation and lead to duplicate work. In `packages/core/src/tools/create-sub-session.ts`, report that the prompt was not sent only before calling the spawner. After that boundary, an exception or cancellation leaves dispatch uncertain, even if the daemon actually refused it. A first-turn timeout ends only the wait.

## Recovery and verification

Check `wait_sub_sessions` with `taskIds` and `timeoutMs: 0` first for a known task. Otherwise inspect `list_sub_sessions` and match the request before reading a task. An absent record does not prove non-dispatch. A follow-up targets a `sessionId`, not a task; sending it adds work. Keep the existing fresh-session task ID fallback only for fresh sessions.

Exercise both sides of cancellation and errors, plus timeouts with and without task IDs in the adjacent tests. Preserve partial output, interrupt flags and successful receipts. No automatic retry, new idempotency protocol or daemon changes.
