# D9: Session Git inspection in the LOCAL Worker

[English](managed-git-d9.md) | [简体中文](managed-git-d9.zh-CN.md)

## Gap and scope

The changes engine has no bootstrap entry. Add `workspaceGitInspect: 1` to Worker help only. Do not change the D8 inventory, Java, the engine or write operations. The trusted caller supplies the Session binding and computes `scopeVersion`; the Worker cannot establish control-plane freshness by itself.

## Dispatch and checks

`managed-runtime-bootstrap.ts` accepts `inspect` only on an exclusive `local-files` probe without SSH identity or marker. Reject unknown fields. `managed-workspace-git.ts` requires protocolVersion 1, a nonzero 40/64-digit lowercase hex `baseCommit` and a 64-digit lowercase hex `scopeVersion`. Only `patch` requires and accepts a 64-digit lowercase hex `snapshot`; `changes` returns it.

Share the read-only directory and checkout checks before and after execution, including the 22 s deadline. Only the bound linked worktree may reach the engine. Return versioned data or a stable error, never raw Git diagnostics. Count the serialized UTF-8 success envelope including escaping and final LF against 2 MiB; reject rather than truncate.

## Acceptance and follow-up

Exercise real changes and patch through bootstrap, stale content and scope, invalid bindings, mixed messages, SSH and size limits. Recheck existing Git reads and help. Connecting the LOCAL caller and enabling the capability inventory remain separate; there are no open Worker protocol questions.
