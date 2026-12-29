# Stack Watch and Fix advice (A7)

[English](stack-watch-advice.md) | [简体中文](stack-watch-advice.zh-CN.md)

## Problem and scope

Session Overview counts upstream blockers. PR watches detect individual merge conflicts. Neither establishes that a downstream conflict comes from the root. A7 is an isolated policy for Web Shell, not a change to watch execution or UI.

## Decision

`packages/web-shell/client/components/autofixPr/stack-watch-advice.ts` consumes normalized facts for one active member. A4 owns aggregation. The caller must establish a current conflict at the affected chain root and classify the member's conflict against that same snapshot. Only `confirmed-inherited` means the entire conflict is attributable to that root. Mixed, stale or uncertain attribution never qualifies. `DIRTY`, simultaneous conflicts and shared paths are not proof.

- Check the root first when it has a confirmed conflict. Only a downstream member with confirmed inheritance may be advised to wait on that conflict. Otherwise inspect its own conflict if present.
- Separately recommend rechecking in the original maintenance session on a verified upstream update. A creation-time SHA difference alone is insufficient. No session lookup or dispatch.
- Neither signal gates CI, review or watch scheduling. No Git operations, merge, ownership transfer or persistence.

## Acceptance and follow-up

The adjacent Vitest suite covers root priority, incomplete evidence, independent conflicts and concurrent updates. Pass the current A4 summary used by A5 as `dependencies` and its exact `StackDependencySummary.edges` entry for the confirmed upstream conflict as `conflictEdge`. Require a blocked summary and membership by object identity: repeated session IDs are legal and a copied or stale edge cannot establish membership. Rebind evidence after refreshing the summary. Only `blocked` / `open` permits waiting with both proofs. Closed, unknown, absent or satisfied edges cannot justify waiting. Satisfaction means delivery, not mergeability. Root checks and verified updates remain independent. Verify with mixed A4 edges. Evidence collection and presentation remain out of scope.
