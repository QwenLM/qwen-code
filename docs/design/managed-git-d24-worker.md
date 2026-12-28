# D24: Exact LOCAL Git probes

[English](managed-git-d24-worker.md) | [简体中文](managed-git-d24-worker.zh-CN.md)

## Contract and limits

The existing index and refs engines can predict changes, but the worker only exposes Git reads. Add independent v1 `workspaceGitIndex`, `workspaceGitRefs`, `workspaceGitPlan` and `workspaceGitRefsPlan` handshakes. The caller must require the matching versions; neither read nor inspection implies write authority. No HTTP, supervision, SSH writes, Windows execution, branch switching or clone transport here.

## Dispatch and identity

`managed-runtime-bootstrap.ts` accepts one probe payload. Reject duplicate JSON members and mixed messages including `inspect`. Only `local-files` with an exact root identity and optional validated Session scope can dispatch `gitIndex`, `gitRefs` or `gitPlan`. Count escaped UTF-8 bytes including the success envelope and LF against 2 MiB.

`managed-workspace-git.ts` checks the exact directory, never a parent or nested checkout. Check the Git directory and full metadata before dispatch. Recheck after execution: reads bind the same metadata; writes may change index, objects, refs and config so bind stable directory identities and worktree pointers instead. A failed postcheck is not proof of rollback. The caller still needs fencing and reconciliation.

The handshake-to-request mapping is deliberate: `workspaceGitIndex` carries `gitIndex`, `workspaceGitRefs` carries `gitRefs`, and both `workspaceGitPlan` and `workspaceGitRefsPlan` carry `gitPlan`. Index plans require `commitTime` for commits; refs plans are selected by `refsVersion` in `input` and omit `commitTime`. There is no `gitRefsPlan` wire key. `gitKeys` includes `gitClone` only so an ordinary probe answers `workspace_git_unsupported`: an existing root identity cannot authorize a new clone reservation. No `workspaceGitClone` capability is advertised.

`--help` advertises protocol support in this build, not platform readiness or permission. Like the reference worker contract, the four capabilities are listed unconditionally; `runGitProbe` explicitly answers `workspace_git_unsupported` on `win32` and for `gitClone`, `nodeId` other than `local-files`, SSH `identity` or `marker` fields. A consumer must pair capability checks with LOCAL platform admission and handle the `{protocolVersion:1, operation|error, data?}` document under the matching key rather than reusing the read envelope.

A Session linked worktree supports refs only: the current index engine requires a `.git` directory. Reject index execution and planning there rather than targeting the primary checkout. On a normal checkout use `gitIndex` with the same `commitTime` as the plan. `gitRefs` and its plans never take a timestamp.

## Keeping writes observable

Preparation and direct execution must both leave room for the next metadata scan. Count missing loose refs, reflogs and parent directories against the existing 20,000 entries and 32 directory levels. For stage, reserve a loose object and its directory per selected file with content. For commit, reserve the commit, root tree and each distinct ancestor tree of staged paths, with a directory per object. This conservative estimate can refuse a write near the limit even if Git would reuse objects. The separate cache budget is unchanged.

Refuse projected overflow with `workspace_git_unavailable` before writing. Keep `actual` available within the original scan limits regardless of the projected growth. Git startup failures, timeouts and I/O failures during checkout verification also return `workspace_git_unavailable`. A malformed Session document returns `invalid_request`, while a changed checkout identity returns `workspace_git_scope_invalid`.

## Acceptance

Test both sides of the depth and entry limits. Confirm that refused operations leave the repository unchanged and observable, and that a missing Git executable is distinguishable from a changed checkout.

In disposable Git repositories compare `gitPlan` (`phase: prepare`, mutation `input`, fixed UTC seconds `commitTime` for commits) with an independent `actual` after execution. Compare `head`, `symbolicRef`, `index`, `files`, `refs`, `config` within each engine. Verify unchanged repository bytes during prediction and observation, conditional write conflicts and refusal of ambiguous or unsafe probes. On top of #22796, verify three mutually exclusive modes. `read` keeps bounded discovery, full metadata checks and existing read budgets. `inspect` retains the Session snapshot, private metadata and common config checks without binding shared object timestamps. `exact` requires the selected checkout. Both inspection and exact replies use the serialized success line for their independent 2 MiB limits.
