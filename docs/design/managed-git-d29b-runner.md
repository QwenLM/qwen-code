# D29b: Supervised LOCAL Git runner

[English](managed-git-d29b-runner.md) | [简体中文](managed-git-d29b-runner.zh-CN.md)

## Scope

`WorkspaceGitLocalRunner` connects the D28 mutation journal to the D29 witness and the #22925 worker. It adds no routing, provider registration, clone or automatic recovery; `switchBranch` is dispatched only through the D76 opt-in path (`reserveSwitchBranch`, gated by `workspaceGitSwitchPlan: 1`). The runner and journal verifier must share one witness on the calling thread.

The LOCAL supervisor requires an ordinary checkout with its own `.git` directory. After authorization and target validation, the service rejects linked Session worktrees with `409 workspace_git_unsupported` before any worker call or journal admission. It never redirects a request to the primary checkout. Sessions using an ordinary checkout remain eligible.

## Protocol and lifecycle

Check `workspaceGitIndex` and `workspaceGitPlan` at version 1 before inspection and again before reservation. Refs also require `workspaceGitRefs` and `workspaceGitRefsPlan` at version 1. For `stage` and `unstage`, admission still permits up to 256 file entries while the worker caps one bootstrap request at 64 KiB; an oversized but admitted input is refused fail-closed at `prepare` (journal `failed`, client 409) rather than truncated. Recheck checkout and `.git` identities for each request. Target keys may carry either the current identity or the legacy storage identity accepted by `LocalStorageOwners.identity`; both must describe the same inode, host and birth time. The worker's `localRootIdentity` always uses the numeric `readLegacy` device and inode because the worker compares it against `stat`. Limit requests to 64 KiB and replies to 2 MiB.

Use `gitPlan` for both prepare and actual. Dispatch once through `gitIndex` or `gitRefs` only after the journal records the isolation ID. Reuse one commit timestamp so prediction and execution agree. Only cancellation before dispatch without a journaled isolation ID can prove `notDispatched`. A reply cannot prove exit: verify the sealed domain before observing actual state and comparing it with the intended snapshot.

## Claim ownership

Before committing `running`, D28 must record the fresh `executionId` minted by the witness, not the separate fence token used for recheck and release. Keep the attempt on the claiming thread and end it in `finally` even on claim failure. A second thread cannot reconstruct authority from journal fields. A pre-dispatch rejection cancels the same-thread attempt explicitly before asking for proof; `proof` only reads witness state and never cancels. A `notDispatched` proof therefore requires a cancelled attempt with no isolation ID, and cancellation after dispatch must fail. Dispatch uses the deep copy of the prepared input made at preparation, including nested fields; `run` adds `commitTime` to a shallow copy of that private map. Input drift or identity loss must never redirect a write. Closing a domain does not certify exit.

## Acceptance and follow-up

Runner and mutation tests must distinguish capability loss before reservation from lost replies, worker conflicts, unsealed domains and invalid observations after dispatch. The latter retain the fence without retry. Ending the attempt must invalidate proof and permit thread reuse. A restart cannot recreate the witness. MySQL 8.4 and real Linux process recovery checks remain pending.
