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
- Use Git to check out instructions and ignore rules in place at every depth, ordinary attributes, and supported project skill and agent inputs. Do not concatenate nested instructions into the root prompt. Defer ordinary files, including siblings in these directories. Unsupported imports, filters and project integrations use eager checkout. Custom context settings, startup-dependent hooks and MCP, extensions or LSP trigger full population before session initialization. An empty extension registry is not an extension. The Web Shell intent is internal; older servers can ignore the hint.

Trusted file requests targeting the isolated path, managed Git mutations, branch creation and handoff also wait for population. Git status reads do not. Cleanup may waive only a verified pending index whose omitted paths are still absent. A changed HEAD, index, link, modified startup input or collision with a deferred path blocks population. Only known startup directories can be reused as parents. Attribute conversion stays with Git, including CRLF and binary files. Test both the root and module cwd and compare actual allocated bytes of the checkout and its Git administration directory separately on identical source trees. External changes to private Git metadata are unsupported.

## S16.2: startup dependencies

- Core `lazy-worktree.ts` and `gitWorktreeService.ts`: a generated Husky dispatcher is not itself proof of a business hook. Accept only an exact known wrapper and helper under a local relative hook path with no corresponding script. Preserve one invocation with the source hook path, target cwd, null old object, pinned new object, branch flag and Git environment. Unknown, linked, external or business hooks use ordinary Git checkout. Do not change hooks configuration.
- Serve `support/config/config.ts`: inspect the effective hook scopes, not command names. Empty and persistently disabled entries do not require a checkout. The four tool events (`PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `PostToolBatch`) run behind the existing ACP tool barrier. Startup, prompt and other active hooks remain conservative. Only unambiguous HTTP/SSE MCP connections can start without checkout; stdio and unknown dependencies require files. Registration, trust and approval are unchanged.
- Use fixed decision codes for Git admission and session startup, not paths, commands, hook/server identifiers or URLs. Compare isolated packaged browser sessions on the same tree, including installed Husky alone, tool hooks, remote MCP, the combination, and eager controls. No UI or deployment changes.

For a new session, look for `lazy-worktree: git=` in `<runtime>/debug/daemon/daemon.log` by session ID. `deferred:idle-husky` requires the exact Husky 9.1.7 pair and no `.husky/post-checkout`; an unknown executable gives `eager:git-hook`. With `QWEN_DEBUG_LOG_FILE=1`, check `lazy-worktree: startup=` in `<runtime>/debug/<sessionId>.txt` for the second decision. `eager:startup-hook` or `eager:mcp-local-or-unknown` overrides initial deferral. A tool event does not exempt a separate `SessionStart` command. No startup decision is needed after an eager Git checkout.

## S16.3: command checkout declaration

`requiresCheckout` is an optional boolean on individual command hooks. In `lazy-startup.ts`, only literal `false` removes that command's startup dependency. Omission preserves S16.2, including the tool barrier. `true` requires a complete checkout before execution, not necessarily before the first prompt. Invalid values and non-command hooks never get an exemption. Other active hooks and integrations still decide independently.

Keep this scheduling declaration through settings and edits. It does not change the v1 disable key, event timing, trust, approvals or registration. A command declaring `false` must tolerate missing files and the isolated cwd becoming populated later. It cannot require a repository script. Validate with a real `SessionStart` marker before Q&A, mixed dependencies, and a first tool after the source branch advances.

## S16.4: interrupted first checkout

Inside the existing lock, a bare commit in `qwen-lazy` still requires the original collision check. Atomically record the commit, directory identity and checkout phase only after that check passes. Record the index phase before clearing skip bits. Git replaces the index atomically, so only this last phase may accept an entirely cleared index. Reject mixed flags, drift, missing startup files or missing files after checkout completion. Remove the marker only on success.

On retry, walk real directories without following links. Compare existing tracked files against Git's checked-out bytes and modes in private scratch space, including line-ending conversion. Only write absent deferred paths to the worktree, never force replacement. Recheck the index and worktree before removing the marker. The lock serializes cooperating callers, not external Git or editor writes. Concurrent callers share the same lock. Test both failure windows, concurrent retry, edits, links and conflicts. The normal path does not rebuild a second checkout or hash deferred files; startup inputs are verified before population and recovery hashes existing files.

## S16.5: audit hardening

- Symlinked default worktree roots, `.git/worktrees`, or repository roots return `unsupported-root` from admission and use eager checkout rather than failing lazy initialization.
- Startup dependencies use `ExtensionStore.inspectEmptiness()` (versioned slots and control files included), local `mcp.serverCommand`, tool discovery/call commands, and full materialization for a standalone launch whose workspace is a deferred worktree. Subdirectory cwd resolves its managed root for materialization and lazy-aware context; leaving that root materializes before relocation.
- Git status and ignore checks stay read-only; branch creation materializes its dirty source explicitly. File API mutations and same-host tool writes materialize before resolving the target. Command hooks that omit `requiresCheckout` materialize on execution as well as at admission, covering live hook reloads; only explicit `false` stays deferred.
- A first `cd` into a deferred directory materializes the session's lazy root before the missing-directory check, after allowed-root and trust checks. Shell waiting on materialization rechecks both the worktree-reset barrier and entry ownership before and after awaiting. A running shell command counts as active side work and blocks handoff, reset, branch mutation and idle eviction. Glob recognizers ignore leading `./` segments, reject wildcard slug segments, and skip still-deferred managed trees unless explicitly targeted; the standby pool is skipped only where lazy checkout is actually supported.
- Initialization and materialization share the same guarded lock with explicit stale/update settings; compromised locks stop further mutations and release errors do not mask the original failure. Remote GitHub API actions do not materialize local checkouts. Recovery records completion of the idle Husky stage so it is not repeated after a crash following the hook.
- Existing files are checked by executable bit and content rather than umask-dependent permission bits. `cd` materializes only deferred paths inside allowed roots, including when entered from the main workspace. Invalid path syntax is rejected before file-system materialization, empty context arrays do not force eager checkout, non-command hooks materialize on execution, PR templates fall back to `HEAD` when deferred, and workspace globs skip still-deferred managed trees unless explicitly targeted.
- Initial materialization verifies startup files' bytes, mode, link count and collisions before writing deferred paths. Initialization atomically records an `init` marker before changing the index or worktree and can resume after interruption at either step. Cleanup rechecks the materialization lock and does not waive an unfinished initialization marker. `requiresCheckout` is preserved in hook wire status, and request types expose the internal `lazy` hint.

## Validation and limits

Use private Git and an isolated daemon. Compare file counts and bytes before and after text-only Q&A, then verify first read, reuse, clean main workspace and pinned content after main advances. Test conflicts, concurrent demand, restart and eager fallback. Scope is session operations, not a virtual filesystem for external programs. A partial file, a stale Git index lock, unknown pre-upgrade progress or a changed file requires manual inspection. Recovery uses temporary space for up to 256 existing files per batch, not a second persistent checkout. No new UI controls.
