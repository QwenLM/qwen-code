# D12b · Standalone managed Git refs worker

[English](managed-git-d12b-refs.md) | [简体中文](managed-git-d12b-refs.zh-CN.md)

## Scope

The baseline has no standalone refs planner. Port only the worker and tests in `packages/serve/src/managed-git/refs/`. They need Node and system Git on `/usr/bin:/bin`, not D12a. The fixed search path avoids inheriting the daemon's PATH. There is no bootstrap registration, production write path, network access or authorization change. A future caller must verify checkout identity, fence concurrent writers and supervise execution through confirmed exit.

## Conditions and evidence

`run` reads local branches, occupation, divergence and redacted remotes. Bind each mutation to `expectedHead` and `refsVersion`, including worktrees and raw config bytes. Invalid requests return 400; unavailable or stale state returns 409. Local switching requires a clean checkout and free target; it is outside the planning contract.

`plan` supports `createBranch`, `addRemote`, `setRemote` and `removeRemote`. `prepare` predicts only the sorted refs digest or config digest change. `actual` independently observes HEAD, symbolic branch, index, empty selected files, refs and config even after the original version expires. Reject predicted refs over 1 MiB. Evidence comparison is not a transaction.

- Require files storage and reject unlisted loose refs, including dangling symbolic tags. Reserve unborn worktree branches and create only against absence at HEAD without checkout or dereferencing.
- Edit a private config copy, verify the exact settings and publish only with the owned `config.lock` and unchanged original bytes. Refuse no-op replacements and removal with dependent branches or tracking refs. Accept only validated GitHub HTTPS URLs for writes; never contact them.

## Acceptance

Use fresh temporary Git repositories for all four operations. Preparation must not mutate the repository; observed results must match predictions with HEAD and checkout unchanged. Verify stale inputs, occupancy, symbolic refs, foreign locks and concurrent byte changes preserve unrelated state. Production integration and recovery from uncertain outcomes remain separate work.
