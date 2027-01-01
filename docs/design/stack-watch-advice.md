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

- Scope the lookup to the same runtime and exact `workspaceCwd`, the displayed watch row's confirmed owner and the canonical PR identity. Each card uses its own owner/workspace even when filters hide another clone of the same PR. Exclude review sources and `review`/`verify` roles.
- An explicit A2 `dependsOnPrs` declaration requires `create`/`worktree` provenance on the declaring PR and a canonical HTTPS declaring URL and reference, matching the A2/A4 declaration format; HTTP, uppercase-host, trailing-slash, query, suffixed, leading-zero or malformed declarations suppress the notice. Exact declarations may cross repositories within one workspace. Stored exact owners accept legacy bindings without `source` and normalize equivalent HTTP/HTTPS, path-casing, `/files`, `.diff`/`.patch` and query spellings while rejecting arbitrary path suffixes; host identity is preserved (no `www` alias folding). Read the optional field without bundling A2 or A4 code; their fixed commits are used only for isolated verification.
- Fall back to `dependsOnSessionIds` only when the target session has one delivery PR and every declared upstream session resolves to one delivery PR in the same workspace and repository with a unique owner. Session-level delivery counts include legacy bindings without `source`; malformed session dependency metadata is ignored. For session-only edges compare repositories across HTTP/HTTPS using only lowercase `/pull/` paths with `/files` or `/commits` suffixes; `.diff`/`.patch`, uppercase suffixes and a different `www` host do not match. Missing, duplicate, cross-workspace, cross-repository, mixed or self identities suppress the notice.
- Keep a bounded raw observation history per PR (at most 8 observations, deduplicated by head and mergeable state) across partial and full refreshes. Choose the latest observation that defines `mergeable` and apply the 10-minute limit to that snapshot's own `observedAt`; a newer checks-only response cannot refresh an older mergeable value. When the latest observation names a `headSha`, ignore mergeability recorded for a different head. The open dialog rechecks the freshness clock every minute so stale advice clears without new PR data. Only `mergeable === "conflicting"` confirms a conflict and `mergeable === "mergeable"` confirms a clear state; an absent PR lifecycle state snapshot does not override fresh activity. Unknown, missing or stale activity and `mergeStateStatus === "dirty"` alone are unconfirmed.
- Render known upstream conflicts and this PR's conflict status separately as read-only labels. Advice says to check the upstream PR first and keep independent checks; without a known upstream conflict, a known current conflict says to inspect independently. One polite `role="status"` live region announces status and advice changes; the notice has no controls and never pauses, merges or infers inheritance.

A7 intentionally stays fail-closed where A4 may retain a graph/session edge: malformed or self exact declarations, a second owner for a session-only PR, and missing or ambiguous identity or conflict state produce no advice. Malformed session dependency fields are ignored as in A1/A4. These are deliberate conservative differences, not a claim that A4's session edge is invalid.

## Acceptance and follow-up

The policy Vitest suite covers root priority, incomplete evidence, independent conflicts and concurrent updates. Pass the current A4 summary used by A5 as `dependencies` and its exact `StackDependencySummary.edges` entry for the confirmed upstream conflict as `conflictEdge`. Require a blocked summary and membership by object identity: repeated session IDs are legal and a copied or stale edge cannot establish membership. Rebind evidence after refreshing the summary. Only `blocked` / `open` permits waiting with both proofs. Closed, unknown, absent or satisfied edges cannot justify waiting. Satisfaction means delivery, not mergeability. Root checks and verified updates remain independent. Verify with mixed A4 edges.

Integration tests cover exact same-session multi-PR dependencies, source/role filtering, repository and workspace boundaries, clone filters, A4 declaration/stored-owner URL variants, legacy delivery counting, malformed metadata, partial/full observation history with head matching, fresh/stale/mixed/unknown activity, bilingual labels, narrow and desktop layouts, and zero-write behavior. Managed-host build isolation is checked separately: its entry must not include the Watch/Fleet dialog, derivation module or DOM hooks, while shared i18n catalogs may still carry labels. Production watch execution and future transport wiring remain out of scope.
