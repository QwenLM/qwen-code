# D11: Workspace Git journal

[English](managed-git-d11-journal.md) | [简体中文](managed-git-d11-journal.zh-CN.md)

## Scope and rollout

The [read-only surface](managed-workspace-git.md) cannot resolve a lost write reply. D11 ports W3 persistence only. It adds `ma_workspace_git_journal` to `ManagedSchemaContract` without extending the closed operation kinds. No routes, beans, dispatch, grants, W1/W2/W4 or fallback verifier. Integration must reauthorize even replay and supply real fencing, observations and independent stop verification.

Main ends at V13. V15 avoids two pending V14 proposals (#22497 and #22383); recheck ordering and history assertions before merge. Never backfill gaps after shipping. No `compat_`: an older recovery path cannot safely ignore Git ownership. Drain old instances before upgrade; do not edit shipped SQL or repair history.

## Admission and audit

`WorkspaceGitJournal.admit` binds `(tenant, actor, requestId)` to operation, target and canonical request digest, excluding reservation randomness. Insert and SQL reservation share one transaction. Exact duplicates return the current entry without repeating effects; mismatches conflict. Operation IDs and non-null retry sources are unique. Lock the owned source for cancellation or retry; only failed or cancelled jobs allow a successor with fresh receipt and registration IDs.

`Entry` includes `operation` and `cloneJob()`. Store ordered JSON intent, cumulative evidence and sanitized result or error, not messages, credentials or process output. Physical, common, worktree and parent IDs must be canonical `local-storage/1` or `local-storage/2` references, not opaque keys. Syntax does not establish ownership.

## Settlement and recovery

`move` compares the locked entry and commits SQL effects atomically. Only a claim increments generation. `verifyStop` and settlement bind operation, generation, execution, host and boot to independently verified isolation exit, changed boot or rejection before dispatch without an isolation ID. A timeout is not proof. Compare actual HEAD, symbolic ref, index, files, refs and config against both snapshots; only one match can settle. Jobs require publication evidence after dispatch. Unknown outcomes stay held: record `blocked` without releasing, retrying or accepting late completion. `WorkspaceMaintenanceRecovery` refuses Git IDs even after reboot.

`pending(1..256)` only lists candidates. Each replica advances by row ID through a fixed high-water mark then wraps. Restarts can revisit rows; only a current locked entry may advance.

## Acceptance (pending H)

On fresh and upgraded H2 and MySQL 8.4, verify V13 data retention, schema keys and timestamps, one reservation under concurrent replay, rollback, physical ID rejection, row 257 despite new arrivals, proof rejection and durable blocking. Real supervisor and process recovery remain integration gates; this layer cannot enable writes.
