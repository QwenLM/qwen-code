# Sub-session stacked worktree base and read-only dependency declaration

[English](2026-12-13-sub-session-stack-base.md) | [简体中文](2026-12-13-sub-session-stack-base.zh-CN.md)

## Problem and scope

`create_sub_session` with `isolation: "worktree"` can only cut a new worktree from the parent session's committed HEAD. A stacked PR needs the downstream sub-session to start from the upstream sub-session's branch. Otherwise every PR carries somebody else's commits. The session list also has no field that says which sessions a sub-session builds on.

This design adds three optional parameters to `create_sub_session` and keeps the dependency links visible across a daemon restart. It does not change the UI, the permission policy, the one-level nesting cap, or add a scheduler.

## Current state

- `packages/cli/src/serve/create-sub-session.ts` resolves the caller's own checkout with `resolveBranchWorktreeBaseCheckout` and records `worktreeBase` and `originalBranch`.
- `WorktreeSession` (the `.worktree.json` sidecar) already has a full lifecycle: create, archive move, conflict reconcile, delete cleanup, restore, list enrichment, and a catalog scanner mask bit.
- `DaemonSessionSummary` has `parentSessionId` but no sibling or upstream dependency field.
- `assertMayDelegate` caps nesting at one level. Sibling sub-sessions are peers.

## Design

### Parameters

| Parameter             | Meaning                                                                                   |
| --------------------- | ----------------------------------------------------------------------------------------- |
| `baseSessionId`       | Create the worktree at another session's committed HEAD and branch in the same workspace. |
| `baseRef`             | Create the worktree at an existing Git ref in this repository (branch, tag, commit SHA).  |
| `dependsOnSessionIds` | Read-only list of dependency session ids for the session list.                            |

All three require `isolation: "worktree"`. `baseSessionId` and `baseRef` are mutually exclusive. The existing isolation constraint stays: no combination with `workspace`, `daemon`, `sessionId`, or a scheduled-task run.

`dependsOnSessionIds` accepts 1 to 16 entries. Each entry is validated like `sessionId`: non-empty, at most 256 characters, no control characters. The daemon deduplicates, merges `baseSessionId` in, and drops the new session's own id. A merged list longer than 16 is rejected, never truncated.

Validation runs independently at three layers: the core tool, the ACP bridge boundary, and the daemon. The child is a separate process, so every hop is its own trust boundary.

### Base resolution

The new module `packages/cli/src/serve/sub-session-worktree-base.ts` provides two resolvers. Both return a `BranchWorktreeBaseCheckout` or `null`.

`baseSessionId`: read the live bridge execution snapshot first. When the session is not live (idle-reaped, or never opened this run), read its `.worktree.json` sidecar and synthesize a snapshot. An archived session's sidecar has moved out of the active directory, so the read misses and the launch is refused. A plain session writes no worktree sidecar in either state, so a missing sidecar resolves from its durable `.cwd.json` marker beside the transcript instead: the recorder writes the marker when its first record lands and refreshes it on every `/cd` relocation, so a session moved and reaped without a follow-up record still carries the new cwd. The marker must be readable, name an absolute path, and resolve to an existing path; repository containment is decided by the checkout validation below against the repository top. A workspace subdirectory or a sibling inside the same repository therefore resolves the same as the live snapshot, while a different checkout or a nested repository refuses. The marker is independent of the transcript tail. Legacy plain sessions without a marker refuse on the cold path rather than trusting their creation record. A worktree session whose sidecar is lost also refuses: its marker names the worktree checkout, which fails repository identity without the binding. A fork copies the marker. Archive and unarchive rename it beside the transcript; a cross-project move drops the source marker and writes the target project root into the destination transcript directory; conflict reconciliation and delete cleanup remove it. The recorder stamps the marker with the configured current project root, so a record queued before `/cd` and flushed after it cannot restore the old cwd. Reads and moves do not follow symlinks or non-regular files; writes replace a planted symlink instead of following it; markers larger than 16 KiB are refused. Both paths hand over to `resolveBranchWorktreeBaseCheckout`, which enforces repository identity, worktree-root containment, and marker ownership. Only the committed HEAD is read. The base session is never resumed, relocated, or modified.

`baseRef`: `isValidSubSessionBaseRef` first rejects a leading `-`, whitespace, control characters, `..`, `@{`, backslash, a trailing `.` and `.lock`. Then run `git rev-parse --verify --end-of-options <ref>^{commit}` in the workspace repository. `--end-of-options` stops flag parsing; `^{commit}` peels a tag to its commit. Only `refs/heads/` and `refs/remotes/` record a normalized `baseBranch`. A tag or raw SHA records an empty string. A remote-tracking ref records the branch tail: its first path component (the remote name by ref layout) is cut structurally, because the stack consumer only strips `origin/` and a fork's `upstream/feat/a` would otherwise never match the upstream session's `feat/a`. This also covers a tracking ref whose remote is not configured; a local branch legitimately contains slashes and is left untouched.

A remote HEAD ref likewise records an empty `baseBranch`. A detached upstream checkout records an empty `baseBranch`, not the literal `HEAD`. `HEAD..HEAD` would empty the Change Overview window and hide this layer's own work.

Any resolution failure is fail-closed. Neither resolver falls back to the parent HEAD. A silent fallback would put the new work on the wrong base and make the Change Overview show somebody else's commits.

### Persistence and surfacing

The dependency list is written to the existing `WorktreeSession.dependsOnSessionIds` and lands on disk with the worktree sidecar. `BridgeSessionSummary` and `DaemonSessionSummary` gain a top-level `dependsOnSessionIds?: readonly string[]`, lifted from the worktree binding by the list layer.

- Live path: the bridge's `toSessionSummary` projects it from the entry's worktree meta.
- Persisted path: `enrichWorktreeSidecars` reads it from the sidecar, which is authoritative.
- Merge path: `mergeLiveSessionSummary` prefers the persisted value and falls back to the live one.
- Restore path: `session-restore.ts` carries it when rebuilding worktree meta from the sidecar.

When the sidecar is missing or invalid, the worktree and the dependency field are stripped together. No stale link survives.

## Design decisions

**Why the worktree sidecar instead of transcript metadata.** `parentSessionId` travels in the transcript's `parent_session` record. Following that route means changing `chatRecordingService.ts`, `sessionService.ts`, `Session.ts`, and `session-control-plane.ts`. Measured against the TS file-size ratchet, those files have only 1, 2, 0, and 26 lines of headroom left, and ratchet ceilings only ever go down. A new dedicated sidecar also needs archive-move and delete-cleanup wiring, about 11 added lines in `sessionService.ts`. The worktree sidecar is the only vehicle with zero ratchet cost and a complete lifecycle.

**Why `dependsOnSessionIds` also requires worktree isolation.** The list is durable only on the worktree sidecar. Accepting a dependency declaration from a non-worktree session would create a field that disappears on restart. Fail-closed at the boundary beats a silent degradation. The stacked-PR case already uses a worktree.

**Why no scheduling.** `dependsOnSessionIds` is read-only metadata. Execution order belongs to the parent session, which coordinates it itself. The session layer does not grow a blocking queue or a timer.

**Why reject an over-limit merge instead of truncating.** A silently dropped dependency is a wrong stack. Refusing gives the caller a clear error.

## Constraints

- Do not change the one-level nesting cap in `assertMayDelegate`.
- Do not change `packages/web-shell/**`.
- Do not change the PR-binding services and types (another track owns them).
- Do not raise any TS file-size ratchet ceiling.
- New optional fields are forwarded only when set. Existing callers keep their behavior.
- `dependsOnSessionIds` triggers no daemon-side queueing, blocking, or scheduling.
- Known limitation: the list lives with the worktree binding. Adjacent features that rewrite the sidecar — the `exit_worktree` handoff and the worktree reset — rebuild the binding under their own base semantics and do not propagate the field; those paths are out of scope here. The session's own `parentSessionId` lives in the transcript and is unaffected.

## Risks

- The base session's worktree directory is deleted or its marker rewritten: the resolver fails closed and creates no orphan worktree.
- A cross-workspace `baseSessionId` injection: a snapshot `workspaceCwd` that differs from the bound workspace is refused.
- A dangerous `baseRef` flag injection: the character rejection rules plus `--end-of-options` block it twice, and `execFile` never invokes a shell.
- Dependency links lost across a restart: the sidecar shares the worktree binding's lifecycle, which already covers archive move and delete cleanup.
- Catalog contract drift: the `SessionCatalogListSummary` and `SessionSummary` OpenAPI schemas and both exhaustive field sets are updated together, pinned by the contract test.

## Validation

- Core tool unit tests, 84 cases: mutual exclusion, isolation requirement, format validation, ceilings, deduplication, forwarding, and classifier input.
- ACP bridge unit tests, 194 cases: boundary validation, `baseSessionId` merge, over-limit refusal, unchanged legacy requests.
- Daemon real-Git integration tests, 19 new cases: an upstream with its own commit and branch, dirty edits staying behind, cold sidecar resolution, detached HEAD, unknown session, cross-workspace session, missing directory, branch/tag/SHA/remote-tracking ref, unsafe refs, deduplication and self-edge, and rollback leaving no orphan.
- Request serialization 3 cases, the existing worktree suite 6, the sub-session suite 191, the catalog contract 3, the live fingerprint 4, restore 12, and the session list 125 — all pass.
- The `baseRef` adversarial probe, 22 checks: `$(touch PWNED)`, backticks, `;`, `|`, a newline and `--upload-pack=` are all refused, with no shell side effect.
- Real-environment E2E, 33/33: a real Git repository, the bundled `dist/cli.js serve`, a real ACP child, and a local OpenAI-compatible SSE stub. Covers the stacked base, dirty-edit isolation, the Change Overview window, `baseRef`, ten refusal arms, the one-level nesting cap, session-list surfacing, and daemon restart recovery.
- `npm run build`, `npm run typecheck`, `npm run bundle`, the TS file-size ratchet, and prettier plus eslint on every changed file all pass.
- Two Rust-helper cases in the session-list suite time out at 15s under local load. The pristine `20ef5141a0` source and test files reproduce the same timeouts, and both pass when run individually — a local load flake, not a regression from this change.

## Acceptance

- The downstream worktree HEAD equals the upstream committed HEAD exactly, without the upstream's uncommitted edits.
- The sidecar records the upstream commit in `worktreeBase` and the upstream branch in `originalBranch`.
- `git diff <baseBranch>..HEAD` contains only this layer's incremental work.
- An unsafe ref, an unknown session, and a cross-workspace session are all refused and leave no worktree behind.
- `dependsOnSessionIds` is returned in the session list and survives a daemon restart.
- The one-level nesting cap is unchanged.

## Open questions

None.
