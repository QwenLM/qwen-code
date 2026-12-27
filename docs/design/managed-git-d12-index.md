# Managed Git D12a: index operations and observation

[English](managed-git-d12-index.md) | [简体中文](managed-git-d12-index.zh-CN.md)

## Scope and prerequisites

The read worker cannot predict or verify an index mutation. Port only the G8 engine and its tests under `packages/serve/src/managed-git/index/`. No capability, bootstrap, HTTP, UI or environment policy changes. This is not a standalone checkout validator: integration must authorize access, verify the exact canonical checkout and Git metadata using upstream path and configuration checks, and hold exclusive access throughout. Never dispatch directly on a client path. Metadata outside `root` (including external linked worktrees) is rejected. Git defaults to `/usr/bin/git` with `PATH=/usr/bin:/bin`; only the trusted caller may supply an absolute `gitExecutable` in context, never in request data.

## Review and execution

`run({root,signal}, input)` returns `{operation,data}` with `data.v = 1`. `preview` binds `previewId` to branch, HEAD, logical index, local identity suggestion, file versions and staged patch. Keep rename endpoints separate. Reject unsupported configuration, conflicted or detached states, links and managed paths. Limit changes to 256 paths, 16 MiB of working files and 2 MiB per Git output stream.

Recompute under exclusion and require `expectedHead` and `previewId`. `stage` uses only selected, versioned whole-file snapshots (including modes and deletions), not reopened paths. `unstage` restores only selected index entries from HEAD. `commit` requires a complete nonempty text patch, message, explicit one-time identity and `commitTime` in UTC epoch seconds. Commit the staged tree without implicit staging or configuration writes; conditionally update HEAD. Invalid input, conflicts and cancellation return errors with status 400, 409 and 503 respectively.

## Prediction and settlement

`plan(ctx,{phase,input,commitTime?})` takes mutation fields only, with time outside `input` for commit only. Use the same time inside `run` input. Persist `prepare` results `before` and `intended` before execution. Simulate on a private index and object directory with original objects as alternates, never advancing refs. Reject unchanged plans. After verified stop, `actual` reobserves with the original request without requiring a still-current preview. Compare HEAD and all five digests: symbolic branch, logical index, selected files, refs and local configuration. HEAD alone cannot prove success. Isolation, stop proof and handling unknown outcomes remain integration responsibilities.

## Acceptance

Use disposable repositories with real Git. Check stale confirmations and drift during staging, mixed changes, literal paths, rejected configurations, incomplete patches and duplicate commits. For each mutation verify unchanged index bytes, object inventory, refs and reflogs during prediction; observed state must match the prediction after execution and detect subsequent drift.
