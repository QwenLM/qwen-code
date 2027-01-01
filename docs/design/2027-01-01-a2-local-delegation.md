# A2: LOCAL same-workspace delegation

[English](2027-01-01-a2-local-delegation.md) | [简体中文](2027-01-01-a2-local-delegation.zh-CN.md)

## Scope

[A1](2027-01-01-a1-delegation-policy.md) refuses all same-workspace launches. Simply lifting that check would share a directory. Only ordinary LOCAL public roots with a provable project binding qualify. Reject existing private checkouts until their private HEAD and common repository can both be verified. No stacking, continuation, arbitrary refs, recursive delegation or shared fallback. D9 and public `worktree: {}` stay separate.

## Protocol

`qwen.managed-agent.harness.same-workspace-worktree-delegation-enabled` defaults off. Require `same-workspace-worktree-delegation/1` and `sameWorkspaceWorktreeDelegation` on create and every load. Hosted `create_sub_session` takes explicit `isolation: "worktree"`, nonblank `prompt`, optional matching `workspace` and optional `completion: "sent"`. Store only `schemaVersion: 1`, `targetWorkspaceId`, `sourcePromptId` and `worktree: { isolation: "worktree", prompt }` in managed-input. No top-level prompt for older readers. Replay compares the entire launch.

## Admission and acceptance

Look up the ledger before Git. Use the source Session binding, not the Workspace default. Require session-isolated durable local-process, a registered LOCAL root Workspace and a repository below, not at, the storage root. Missing capability (even temporary loss of proof) permanently refuses this local request without changing D9 retries. Preflight freezes committed HEAD and repository identity outside SQL locks. Recheck the binding, A1 participants and policy under lock; admit the actual checkout, first Turn and ledger together. Existing worktree preparation verifies identity before use. Refuse on missing proof. Verify Hosted reload and approval, H2 and MySQL 8.4 including lost receipt, changed HEAD, dirty source and revoked access. Real bridge and recovery remain acceptance gates.

## Managed-local launcher

The launcher filters standalone server variables. Follow [D12](managed-local-cross-workspace-delegation.md) separately for `QWEN_MANAGED_LOCAL_SAME_WORKSPACE_WORKTREE_DELEGATION_ENABLED`: only an operator's exact `true` before channel loading enables the Spring JSON property. Scrub file-sourced values at both daemon handoffs and pin the original decision for update and rollback. Neither child receives the local key. Test both serve modes, independent grants, inherited provenance and Spring aliases at the spawn boundary.

The managed-local profile already enables durable `local-process`, bound isolation defaults to `session`, and the launcher enables Session worktrees outside Windows. Do not change these defaults, D9, external Shell or terminal permissions.
