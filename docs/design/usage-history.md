# Usage history for live sessions

[English](usage-history.md) | [简体中文](usage-history.zh-CN.md)

## Problem and scope

The last 200 timings and 50 failures per model cannot explain earlier changes. Keep those samples. Add a live, session-wide view after Tokens in Web Shell. Do not persist history, reconstruct past sessions, or implement the execution timeline here.

## Design

Core telemetry isolates each Config and session, pinning derived subagent views to the history active at derivation so subagent spans and tools stay attributed without leaking across `/clear`. Keep 120 occupied UTC minutes, 50 user turns and 200 completed spans. Report eviction. Bucket by completion time. Show request duration, errors, cached/input totals for reported pairs and the last reported prompt size. Omit gaps. Mark observed retries, compression and committed model changes, not inferred transitions. Localize history UI strings through the shared Web Shell i18n catalog.

ACP registers fresh user prompts. Group their requests by exact ID and link the longest to a loaded user block by daemon prompt ID. Never infer a turn from order. Attribute queued permission waits to the caller's active subagent context or explicit workflow `subagentId`. The bridge and SDK add optional `usageHistory`, `executionSpans` and `executionSpansTruncated` to session stats. Use Unix milliseconds. Model calls, scheduled tools (including approval), headless agents and permission waits can overlap. Do not sum them as elapsed time. Exclude arguments, text and errors.

## Acceptance and open questions

Test eviction, missing data, isolation, overlap and navigation. Check a real daemon in a browser. Old servers show the existing panel. Cross-restart retention is deferred.
