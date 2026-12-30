# Skill version recovery

[English](skill-version-recovery.md) | [简体中文](skill-version-recovery.zh-CN.md)

## Problem and scope

Discovery refresh compares rendered bodies, but execution checks names alone. Resume accepts arbitrary paragraphs after a body. Compression drops even retained bodies. Fix Core only; keep diagnostics, UI, statistics and session permission policy unchanged.

## Design

- `tools/skill.ts`: compare the resolved base directory and rendered instructions at invocation. Use `skill` with `reload: true` to refresh discovery and explicitly return the full file through normal checks, never command fallback. No watcher-triggered execution, extra reminder or model request.
- `skills/skill-manager.ts`: carry path activation across explicit refresh only for the same source and path patterns.
- Match paired Skill and nested exec results against complete bodies, not summaries or prefixes. For new full results, preserve the rendered body length alongside the effects marker through scheduling and portable sessions. Compare the entire recorded body with current instructions before ignoring appended warnings or hook context. Length is not approval. Without a boundary, accept only exact bodies, reproducible MCP warnings or a complete reminder envelope (one or two separating newlines). Record the existing effects marker on full loads too so changed declarations cannot inherit approval. Keep legacy resume semantics for unmarked history.
- `core/llm-chat.ts`, microcompaction, and startup restoration: intersect tracking with committed compression history without replaying effects. Uncertain matches cost a later full load, not stale reuse.

## Acceptance

Exercise real file changes and forced reload in an isolated CLI. Test unchanged reuse, shortened bodies, retained versus evicted results, command isolation, trust and permission drift. No new S7 state or open policy decisions.
