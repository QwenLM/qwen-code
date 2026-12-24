# S16: Lazy worktree for default Web Shell sessions

[English](lazy-worktree.md) | [简体中文](lazy-worktree.zh-CN.md)

## Problem and scope

The first send creates or claims a full checkout before ACP knows whether any tools are needed. Default and explicit empty requests look identical. Only the untouched Web Shell worktree default sends `worktree.lazy: true`. Explicit, stacked and legacy requests keep existing behavior. No prompt classification or temporary use of the main checkout.

## Design

- Web Shell `App.tsx` and `worktree-create-request.ts` pass intent. Serve `routes/session.ts` admits only trusted, clean, supported default roots, bypassing standby consumption and replenishment. Existing independent pool capacity is not a saving.
- Core `gitWorktreeService.ts` and `lazy-worktree.ts` register a detached linked worktree at the captured commit. Populate its index and mark deferred entries skip-worktree, keeping Git status clean. Preserve startup inputs or take the eager path. Registration, index and ownership metadata still cost space.
- Preserve initial cwd validation, settings, ownership and restore. Before startup integrations that require files, use a full checkout. Report deferred directory context rather than an empty project. ACP `Session.ts` gates tool batches, slash commands and file references; bridge `session-control-plane.ts` gates direct shell after admission. Existing approvals still apply.
- Persist pending state in the linked Git directory. Serialize materialization, verify identity, HEAD and index, never force checkout over existing files, and clear pending state only after success. Fail closed on conflicts or interrupted unsafe states, not back to the main workspace.

## Admission and lifecycle

The first version requires `sourceType: default`, no source ID, a local Linux main checkout and the default `.qwen/worktrees` root. Dirty or sparse repositories, non-regular entries, active Git hooks or custom hook paths, attributes, project integrations, nested instructions and unsupported probes use normal creation. Root instructions and ignore files are checked out up front. Custom context settings, hooks, MCP, extensions or LSP trigger full population before session initialization. An empty extension registry is not an extension. The Web Shell intent is internal; older servers can ignore the hint.

Trusted file requests targeting the isolated path, managed Git mutations, branch creation and handoff also wait for population. Git status reads do not. Cleanup may waive only a verified pending index whose omitted paths are still absent. A changed HEAD, index, link or preexisting top-level source entry blocks population. The check is conservative even for a non-conflicting file inside that directory. External changes to private Git metadata are unsupported.

## Validation and limits

Use private Git and an isolated daemon. Compare file counts and bytes before and after text-only Q&A, then verify first read, reuse, clean main workspace and pinned content after main advances. Test conflicts, concurrent demand, restart and eager fallback. Scope is session operations, not a virtual filesystem for external programs. A crash during checkout may need manual recovery. No new UI controls.
