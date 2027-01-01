# Recorded and allocated tool call IDs

[English](replay-call-identity.md) | [简体中文](replay-call-identity.zh-CN.md)

## Problem

A repeated recorded ID `X` can be displayed as `X:2`. Treating a result as a new allocation leaves the original call open. A late measurement can then attach to the wrong turn.

## Decisions

Match pending results and timings by recorded ID, preferring exact tool names (including deferred targets) over built-in aliases. Preserve allocation order for equivalent candidates. Never strip a numeric suffix. Unmatched explicit results retain their record ID in an informational diagnostic. Agent readiness requires a unique pending Agent. Subagent timing cannot claim a main call.

Forward V1 replay snapshots carry optional `ambiguousTimingIds` for closed rewritten calls. Store at most 32 IDs of at most 128 UTF-16 units each; on overflow use `true` instead of growing the cursor. This state only suppresses an unsafe ID on unmatched timing, not the measurement or a pending match. Overflow can therefore leave unrelated late timings unpaired. No arguments or results are saved in this field. Missing state means no known ambiguity. Independent backward pages do not inherit forward state. Allocated IDs remain local to the replay window, not globally stable.

## Scope

The separate ACP child projection in `packages/qwen/src/acp/ext/session-data.ts` assigns transcript-wide IDs. It does not emit the timing or `agent_session_ready` frames handled here. This change does not add those events to that path.

## Acceptance

Replay repeated IDs with and without telemetry. Verify each result closes its own start, ambiguous readiness is omitted, and a late measurement after a rewritten call cannot claim the first call even across a forward cursor. Check legacy cursors, overflow, literal suffixes, and a valid new pending match after overflow. Exercise the packaged HTTP transcript endpoint with isolated synthetic sessions.
