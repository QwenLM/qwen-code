# PR assignment by module

[English](2026-12-15-pr-routing.md) | [简体中文](2026-12-15-pr-routing.zh-CN.md)

## Scope

PR #20705 touched Serve, Managed Runtime and Managed Agent Server. Only the generic Core pool matched. Add 29 module routes while preserving issue label routing, Goals, Agents, Harness and the generic Core fallback. PR routing uses paths only. Issue-specific version and needs-info rules stay separate.

## Selection

The longest matching literal prefix across all changed paths wins, with configuration order breaking ties. A trailing `*` marks a filename prefix such as `packages/core/src/tools/mcp*`. A single specific file can therefore outweigh many files elsewhere.

Exclude the author and anyone without verified write access. Assign both eligible Web Shell owners together. When no primary qualifies, try backups in order before moving to the next matching area. Shared Core and Harness pools retain inverse open-issue weighting. Existing mapped assignments or non-dismissed reviews still prevent another write, including after a partial assignment.

## Acceptance

Replay #20705 with stubbed GitHub responses and expect doudouOUC, then wenshao and yiliang114 in order if unavailable. Check that Web Shell uses one request, excludes the author and reports incomplete writes. Run the PR and issue assignment tests to check path and label isolation.
