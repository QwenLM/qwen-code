# Worktree artifact release (R1)

[简体中文](worktree-artifact-release-r1.zh-CN.md) | [English](worktree-artifact-release-r1.md)

## Problem and boundary

A linked Git worktree can retain disposable build outputs after its work is no longer active. The existing C1 storage preview remains a read-only observation API and is not changed by this design. R1 adds an explicit preview-then-confirm release action; it does not remove worktrees, inspect arbitrary repositories, add Hibernate, or run a scheduler.

R1 is **Linux-only**: owner-process verification scans `/proc/<pid>/cwd` to prove no host process is still using the linked worktree before deleting build outputs. On non-Linux hosts (macOS and Windows) or under execution sandbox mode, the daemon omits the conditional capability `workspace_git_worktree_artifact_release` so Web Shell hides the release trigger instead of offering an action that cannot succeed. Direct calls on non-Linux hosts fail closed with `409` and `blockReason: 'worktree_process_unknown'`; sandboxed daemons reject the non-allowlisted release routes as unsupported operations. Cross-platform owner-process probing for macOS/Windows is deferred to a follow-up slice.

## Scope

R1 covers only `dist` and `packages/*/dist` entries in a Git-listed linked worktree on Linux hosts without execution sandbox. The action is available through:

- `POST /workspaces/:workspace/git/worktrees/artifacts/release/preview`
- `POST /workspaces/:workspace/git/worktrees/artifacts/release`

The daemon advertises the conditional capability `workspace_git_worktree_artifact_release` only when Linux host support is active and execution sandbox is off. The SDK exposes the two operations through `WorkspaceDaemonClient`, and the Web Shell Git worktree dialog renders the release controls only when that capability is advertised, presenting preview, confirmation, stale, blocked, error, and success states while disabling row release triggers during previewing, confirming, and executing so in-flight confirmation or execution feedback cannot be overwritten.

## Design

The route resolves the selected workspace with `resolveTrustedRuntime()` and uses the current repository listing and ownership serialization. It refuses the main worktree, bare/prunable/locked worktrees, registered workspace-owned worktrees, active sessions, running owner processes, Git operations or index locks, dirty or unknown status, mismatched Git identity, and any candidate that cannot be proven safe.

A candidate is removable only when it is a regular non-symlink file or directory inside the selected worktree, on the same filesystem mount, ignored by Git, untracked, and not protected by the disposable-path policy. Preview records file fingerprints, Git identity, runtime and generation, and expires after five minutes. Execute rechecks the selected runtime, generation, identity, ownership and fingerprints before deleting only the planned candidates. The plan is one-shot; a repeated execution is an explicit no-op after the first successful release.

Preview is read-only. Candidates below nested Git checkouts or mount points are excluded. The confirmation panel identifies the target worktree alongside its relative output paths. Execute compares all candidate roots and descendants before the first deletion and checks for new workspace registrations, sessions and owner processes after scanning.

Execute uses the same strict mutation middleware and repository turn as worktree remove, keyed by the current repository serialization and `takePruneTurn()`. Normal removal checks working tree status inside that turn, including untracked files hidden by Git configuration.

The wire response uses `blockReason` for blocked inspections and stale plans. Stale execution returns `blockReason: 'release_plan_stale'`; the Web Shell accepts both `body.code` and `body.blockReason` for compatibility with HTTP error envelopes, with the stale block reason taking precedence when present.

## Validation

- Serve route tests use canonicalized (`realpathSync`) disposable Git repositories, gate Linux `/proc` success/concurrency paths to Linux while running platform-guard and non-Linux fail-closed (`409 worktree_process_unknown`) coverage across platforms, and verify preview non-mutation, execution, repeated execution, changed-plan rejection, tracked and symlink protection, active-session protection, Git-operation and lock protection, and closed-generation behavior.
- Capability contract tests verify `workspace_git_worktree_artifact_release` registration, conditional advertisement on Linux vs. omission off-Linux or under execution sandbox, protocol docs parity, and Managed parity entries.
- SDK tests verify selected-workspace URL construction, request bodies, typed blocked results, HTTP conflict bodies, and older-daemon 404 behavior.
- Web Shell tests verify capability-gated trigger visibility, disabling row triggers during `confirming`/`executing`, preview-only behavior, loading/error states, block reasons, second confirmation, success, stale `blockReason`, and that release does not invoke worktree removal.
- Run the focused Serve, SDK and Web Shell tests, then root `typecheck` and the required package builds. Do not use port 4170 or scan a real user repository.

## Acceptance criteria

1. Release routes are registered beside the current C1 worktree preview and current remove route without replacing either route.
2. Release and remove share the current repository serialization/ownership semantics.
3. No A1-A5 storage scan, dashboard, trend, retention, or `DaemonGitWorktree.storage` API is introduced.
4. Preview never mutates the checkout, and execute cannot delete tracked, symlinked, cross-mount, or otherwise unproven content.
5. `workspace_git_worktree_artifact_release` is advertised only on Linux hosts without execution sandbox; non-Linux hosts fail closed and Web Shell hides the release trigger when the capability is absent.
6. The SDK types and Web Shell wiring expose the release contract, including stale `blockReason` handling and row-trigger disabling while a release is confirming or executing.
