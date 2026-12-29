# Stack dependency satisfaction (A4)

[English](session-stack-dependencies.md) | [简体中文](session-stack-dependencies.zh-CN.md)

## Problem and scope

`session-stack-lifecycle.ts` selects one upstream for synchronization. That selection cannot answer whether every direct prerequisite landed. This independent Web Shell slice adds no UI, daemon field, protocol, branch matching or binding selection. It says nothing about the current PR's mergeability, base freshness or need to retarget.

## Decision

In `packages/web-shell/client/components/sidebar/session-stack-dependencies.ts`, `evaluateStackDependencies` takes one entry per direct edge, including unresolved edges. A1 owns resolution and A2 exact binding. Callers supply scoped candidate PRs, not an entire session catalog. Dropping unresolved edges would falsely indicate success.

Keep each edge and its reason in input order, even for repeated session IDs. Ignore review-only PRs. No delivery candidate means unknown (`missing-pr`); multiple mean unknown (`ambiguous-pr`), even when all are merged. A lone candidate without a state remains unknown (`missing-state`). A unique merged PR satisfies the edge; open or closed without merge blocks it. A known blocker outweighs uncertainty without hiding it. Only a nonempty set of satisfied edges succeeds; no edges yields `undefined`.

## Verification and follow-up

Run `npm test -- client/components/sidebar/session-stack-dependencies.test.ts` from `packages/web-shell`. Require two merged parents, mixed blocked and unknown evidence, order independence of the aggregate, and ambiguous bindings without arbitrary selection. Integration with A5/A7 awaits stable upstream inputs; no transport change is planned.
