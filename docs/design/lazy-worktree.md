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

S16.1 retains `sourceType: default`, no source ID, a local Linux main checkout and the default `.qwen/worktrees` root. Dirty or sparse repositories, non-regular entries and unsupported probes use normal creation. `lazy-worktree.ts` and its Git tests extend S16 without changing the request or session protocol. The S16 root-only startup set excluded repositories with nested instructions, ordinary Git attributes or a relative hook directory.

- Check Git's effective hook location in the source and the tracked target. A relative path alone is not a hook: Git can execute a source hook with the new checkout as cwd. Preserve configured hooks and fall back for executable checkout dependencies or uncertain configuration. An unused worktree configuration extension does not imply sparse checkout.
- Use Git to check out instructions and ignore rules in place at every depth, ordinary attributes, and supported project skill and agent inputs. Do not concatenate nested instructions into the root prompt. Defer ordinary files, including siblings in these directories. Unsupported imports, filters and project integrations use eager checkout. Custom context settings, hooks, MCP, extensions or LSP trigger full population before session initialization. An empty extension registry is not an extension. The Web Shell intent is internal; older servers can ignore the hint.

Trusted file requests targeting the isolated path, managed Git mutations, branch creation and handoff also wait for population. Git status reads do not. Cleanup may waive only a verified pending index whose omitted paths are still absent. A changed HEAD, index, link, modified startup input or collision with a deferred path blocks population. Only known startup directories can be reused as parents. Attribute conversion stays with Git, including CRLF and binary files. Test both the root and module cwd and compare actual allocated bytes of the checkout and its Git administration directory separately on identical source trees. External changes to private Git metadata are unsupported.

## Validation and limits

Use private Git and an isolated daemon. Compare file counts and bytes before and after text-only Q&A, then verify first read, reuse, clean main workspace and pinned content after main advances. Test conflicts, concurrent demand, restart and eager fallback. Scope is session operations, not a virtual filesystem for external programs. A crash during checkout may need manual recovery. No new UI controls.
