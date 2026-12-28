# D9: Session Git inspection in the LOCAL Worker

[English](managed-git-d9.md) | [简体中文](managed-git-d9.zh-CN.md)

## Gap and scope

The changes engine has no bootstrap entry. Add `workspaceGitInspect: 1` to Worker help only. Do not change the D8 inventory, Java or write operations. Narrow engine changes are allowed for process lifecycle and snapshot completeness bugs exposed by this entry. The trusted caller supplies the Session binding and computes `scopeVersion`; the Worker cannot establish control-plane freshness by itself.

## Dispatch and checks

`managed-runtime-bootstrap.ts` accepts `inspect` only on an exclusive `local-files` probe without SSH identity or marker. Reject unknown top-level and `localRootIdentity` keys and malformed `sessionFileScope` with `invalid_request`; runtime identity mismatches and missing bindings return `workspace_git_scope_invalid`. `managed-workspace-git.ts` requires protocolVersion 1, a nonzero 40/64-digit lowercase hex `baseCommit` and a 64-digit lowercase hex `scopeVersion`. Only `patch` requires and accepts a 64-digit lowercase hex `snapshot`.

Inspect verifies directory anchors (device, inode, birthtime) and private checkout metadata (`HEAD`, index, config, pointers) before and after a successful engine call, sharing the 22 s deadline. Shared `objects`, `refs` and sibling worktree timestamps are not hashed because Git refreshes object mtimes itself; content and HEAD consistency are bound by the engine's before/after snapshot comparison. `target.verify()` runs only on engine success so post-check errors never overwrite an original failure. Threat-model residual of non-mtime directory anchors: a local actor able to rename a shared ancestor away and back with a substituted tree spanning both engine captures and post-read verification could produce a result describing the substituted tree; shared-ancestor mtime is deliberately omitted so concurrent session file work does not fail valid reads, and current Session binding freshness remains the caller's contract. Attribute files are read only when their full realpath equals their path under the worktree (no symlinked ancestor), and `info`/`info/attributes` under the canonical git common directory must likewise be real, non-linked entries charged to the capture byte budget.

## Snapshot and process bounds

The snapshot hashes `scopeVersion`, `baseCommit`, HEAD/index identity, `filemode`, index entries and flags, net tree and verified attribute inputs (all disk `.gitattributes` plus `info/attributes`); global and system attribute files are disabled. A `StaleSnapshot` error maps to `workspace_git_conflict` for `patch` and `workspace_git_unavailable` for `changes`; `PatchTooLarge` maps to `workspace_git_too_large`; other engine failures map to `workspace_git_unavailable`. `checkedGitDirectory` errors keep `not_repository`, map `unavailable` and transient errno codes to `unavailable`, and leave code-less binding failures as `scope_invalid`.

Each capture uses one private Git directory for hashing, diffing and checking patches. It uses the verified HEAD's object format (SHA-1 or SHA-256) and the same verified `info/attributes` bytes that enter the snapshot. It does not copy executable configuration, but copies validated boolean `diff.<driver>.binary` settings into the private config and into the snapshot so flag-only changes invalidate old snapshots. For `text=auto` paths whose staged index blob contains CRLF, clean hashing preserves raw bytes (`--no-filters`) to match `git add`'s indexed CRLF behavior; other paths use normal clean conversion. Index blobs are read via `cat-file` (read-only, never freshening source objects) and new blobs are written only to the temporary object directory with alternates disabled.

Inspect runs every Git child in its own POSIX process group, including the initial and per-capture configuration and directory checks. Abort or timeout kills the group and closes pipes even if descendants hold stdout open. The 22 s worker deadline caps each command, with a 5 s limit for preflight and 10 s for other commands. Index copies receive the same abort signal. Count the serialized UTF-8 success envelope including escaping and final LF against 2 MiB. Reject oversize replies without truncation. Mixed probe operations still use the outer `ok:false` refusal channel.

## Acceptance and follow-up

Verify that an `info/attributes` override makes a Git-visible line ending edit invalidate a previous snapshot. Check clean, edited and deletion-only SHA-256 worktrees and verify that both abort and timeout during preflight leave no running Git descendants.

Exercise real changes and patch through in-process and child-process stdin/stdout bootstrap on tracked clean worktrees and edits, stale content, scope and attribute drift, invalid bindings, mixed messages, SSH, process-group abort cleanup and exact 2 MiB limits. Recheck existing Git reads, the changes engine suite and help. Connecting the LOCAL caller and enabling the capability inventory remain separate; #22802 consumes these error codes directly. There are no open Worker protocol questions.
