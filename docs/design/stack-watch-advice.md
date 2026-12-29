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

`packages/web-shell/client/components/autofixPr/watch-stack-conflict.ts` derives a notice for a specific Watch/Fleet card from the current session catalog and individual PR observations. It calls the policy without inheritance evidence, so `wait-for-root` is never generated or rendered.

- Scope the lookup to the same runtime and exact `workspaceCwd`, the card's session and the canonical PR identity. Use each watch row’s confirmed owner even when filters hide another clone of the same PR. Require explicit `create`/`worktree` delivery provenance on both sides and exclude review sources and `review`/`verify` roles.
- An explicit A2 `dependsOnPrs` declaration must name exactly one other PR by canonical HTTPS URL and number. It can name another repository in the same workspace. Same-session dependencies require this precise declaration. Read the optional field without bundling A2 or A4 code. Their fixed commits are used only for isolated verification.
- The same-repository restriction applies to `dependsOnSessionIds`. Use a session edge only when the target session has one delivery PR and the upstream session resolves to one delivery PR with a unique owner. Normalize stored URL variants (including `/files`, `.diff` and query forms) for lookup. Suppress the notice for unresolved, ambiguous, cross-workspace or self-referencing PRs.
- Use the latest observation for each PR in the workspace, keeping `mergeable` and `observedAt` from the same snapshot even on partial refreshes. Updating checks alone cannot refresh a previous conflict. The open dialog checks the 10-minute limit every minute. Only `mergeable === "conflicting"` confirms a conflict and `mergeable === "mergeable"` confirms a clear state. Missing PR state does not override fresh activity. Unknown, missing or stale activity and `mergeStateStatus === "dirty"` alone are unconfirmed.
- Render known upstream conflicts and this PR's conflict status separately as read-only labels. Advice says to check the upstream PR first and keep independent checks; without a known upstream conflict, a known current conflict says to inspect independently. The notice has no controls and never pauses, merges or infers inheritance.

## Acceptance and follow-up

The policy Vitest suite covers root priority, incomplete evidence, independent conflicts and concurrent updates. Pass the current A4 summary used by A5 as `dependencies` and its exact `StackDependencySummary.edges` entry for the confirmed upstream conflict as `conflictEdge`. Require a blocked summary and membership by object identity: repeated session IDs are legal and a copied or stale edge cannot establish membership. Rebind evidence after refreshing the summary. Only `blocked` / `open` permits waiting with both proofs. Closed, unknown, absent or satisfied edges cannot justify waiting. Satisfaction means delivery, not mergeability. Root checks and verified updates remain independent. Verify with mixed A4 edges.

Integration tests cover exact same-session multi-PR dependencies, source/role filtering, repository and workspace boundaries, clone filters, fresh/stale/mixed/unknown activity, bilingual labels, narrow and desktop layouts, and zero-write behavior. Managed-host build isolation is checked separately: its entry must not include the Watch/Fleet dialog, derivation module or DOM hooks, while shared i18n catalogs may still carry labels. Production watch execution and future transport wiring remain out of scope.
