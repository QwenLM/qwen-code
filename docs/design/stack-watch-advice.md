# Stack Watch and Fix advice (A7)

[English](stack-watch-advice.md) | [简体中文](stack-watch-advice.zh-CN.md)

## Problem and scope

Session Overview counts upstream blockers. PR watches detect individual merge conflicts. Neither establishes that a downstream conflict comes from the root. A7 provides a pure read-only policy and a conservative, display-only notice in the existing Watch/Fleet dialogs. It does not change watch execution, scheduling, pause, merge or Git state.

## Decision

`packages/web-shell/client/components/autofixPr/stack-watch-advice.ts` consumes normalized facts for one active member. A4 owns aggregation. The caller must establish a current conflict at the affected chain root and classify the member's conflict against that same snapshot. Only `confirmed-inherited` means the entire conflict is attributable to that root. Mixed, stale or uncertain attribution never qualifies. `DIRTY`, simultaneous conflicts and shared paths are not proof.

- Check the root first when it has a confirmed conflict. Only a downstream member with confirmed inheritance may be advised to wait on that conflict. Otherwise inspect its own conflict if present.
- Separately recommend rechecking in the original maintenance session on a verified upstream update. A creation-time SHA difference alone is insufficient. No session lookup or dispatch.
- Neither signal gates CI, review or watch scheduling. No Git operations, merge, ownership transfer or persistence.

### Watch/Fleet display integration

`packages/web-shell/client/components/autofixPr/watch-stack-conflict.ts` derives a notice for a specific Watch/Fleet card from the current session catalog and merged PR activity. It calls the policy but never supplies inheritance evidence; `wait-for-root` is never generated or rendered.

- Scope the lookup to the same runtime and exact `workspaceCwd`, the card's session and the canonical PR identity. Require explicit `create`/`worktree` delivery provenance on both sides and exclude review sources and `review`/`verify` roles. A target PR's published A2 `dependsOnPrs` field is read defensively without bundling A2 or A4 code; it must declare exactly one canonical HTTPS ref different from the PR itself, otherwise the notice is suppressed. A2/A4 fixed commits are used only for isolated verification.
- Fall back to the existing `dependsOnSessionIds` only when the target session has one delivery PR and every declared upstream session resolves to one delivery PR in the same workspace and repository with a unique owner. Stored PR URL variants (including `/files`, `.diff` and query forms) canonicalize for identity lookup; exact dependency declarations still require a canonical HTTPS URL. Same-session multi-PR dependencies require the exact PR declaration; missing, duplicate, cross-workspace, cross-repository, mixed or self identities suppress the notice.
- Conflict facts come only from fresh activity: `observedAt` must be present and within 10 minutes, matching two default 5-minute PR refresh cycles. The open dialog recomputes the freshness clock every minute so stale advice clears without new PR data. Only `mergeable === "conflicting"` is a known conflict and `mergeable === "mergeable"` is clear; an absent PR state snapshot does not override that fresh activity. `unknown`, missing or stale activity, and `mergeStateStatus === "dirty"` alone are unconfirmed.
- Render known upstream conflicts and this PR's conflict status separately as read-only labels. Advice says to check the upstream PR first and keep independent checks; without a known upstream conflict, a known current conflict says to inspect independently. The notice has no controls and never pauses, merges or infers inheritance.

## Acceptance and follow-up

The policy Vitest suite covers root priority, incomplete evidence, independent conflicts and concurrent updates. Pass the current A4 summary used by A5 as `dependencies` and its exact `StackDependencySummary.edges` entry for the confirmed upstream conflict as `conflictEdge`. Require a blocked summary and membership by object identity: repeated session IDs are legal and a copied or stale edge cannot establish membership. Rebind evidence after refreshing the summary. Only `blocked` / `open` permits waiting with both proofs. Closed, unknown, absent or satisfied edges cannot justify waiting. Satisfaction means delivery, not mergeability. Root checks and verified updates remain independent. Verify with mixed A4 edges.

Integration tests cover exact same-session multi-PR dependencies, source/role filtering, cross-repository and cross-workspace rejection, fresh/stale/mixed/unknown activity, bilingual labels, narrow and desktop layouts, and zero-write behavior. Managed-host build isolation is checked separately: its entry must not include the Watch/Fleet dialog, derivation module or DOM hooks, while shared i18n catalogs may still carry labels. Production watch execution and future transport wiring remain out of scope.
