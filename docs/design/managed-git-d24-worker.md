# D24: Exact LOCAL Git probes

[English](managed-git-d24-worker.md) | [简体中文](managed-git-d24-worker.zh-CN.md)

## Contract and limits

The existing index and refs engines can predict changes, but the worker only exposes Git reads. Add independent v1 `workspaceGitIndex`, `workspaceGitRefs`, `workspaceGitPlan` and `workspaceGitRefsPlan` handshakes. The caller must require the matching versions; neither read nor inspection implies write authority. No HTTP, supervision, SSH writes, Windows execution, branch switching or clone transport here.

## Dispatch and identity

`managed-runtime-bootstrap.ts` accepts one probe payload. Reject duplicate JSON members and mixed messages including `inspect`. Only `local-files` with an exact root identity and optional validated Session scope can dispatch `gitIndex`, `gitRefs` or `gitPlan`. Count escaped UTF-8 bytes including the success envelope and LF against 2 MiB.

`managed-workspace-git.ts` checks the exact directory, never a parent or nested checkout. Check the Git directory and full metadata before dispatch. Recheck after execution: reads bind the same metadata; writes may change index, objects, refs and config so bind stable directory identities and worktree pointers instead. A failed postcheck is not proof of rollback. The caller still needs fencing and reconciliation.

A Session linked worktree supports refs only: the current index engine requires a `.git` directory. Reject index execution and planning there rather than targeting the primary checkout. On a normal checkout use `gitIndex` with the same `commitTime` as the plan. `gitRefs` and its plans never take a timestamp.

## Acceptance

In disposable Git repositories compare `gitPlan` (`phase: prepare`, mutation `input`, fixed UTC seconds `commitTime` for commits) with an independent `actual` after execution. Compare `head`, `symbolicRef`, `index`, `files`, `refs`, `config` within each engine. Verify unchanged repository bytes during prediction and observation, conditional write conflicts and refusal of ambiguous or unsafe probes. On top of #22796, verify three mutually exclusive modes. `read` keeps bounded discovery, full metadata checks and existing read budgets. `inspect` retains the Session snapshot, private metadata and common config checks without binding shared object timestamps. `exact` requires the selected checkout. Both inspection and exact replies use the serialized success line for their independent 2 MiB limits.
