# Phase 2D D4 · Session net changes

[English](managed-workspace-git-d4.md) | [简体中文](managed-workspace-git-d4.zh-CN.md)

## Scope and implementation plan

[Workspace Git reads](managed-workspace-git.md) compare against HEAD, losing committed Session edits. D4 adds isolated G6 modules only. No registration, controller, host mount, mutation or change to the read protocol.

1. Extract `changes.ts` and `SessionChanges.tsx` with their tests from `4a894adc1e6` and `74f45287129`. Reuse #22691 checkout checks, bounded private index copies and `workspaceFilePath` on both rename paths. Keep the source index and refs untouched.
2. Verify with temporary Git repositories and mounted component tests, then build, typecheck and bundle. Defer integration until D2/D3 settle.

## Worker and component

`run(ctx, input)` needs a verified absolute `root`, `signal`, immutable clean start `baseCommit` and server-only `scopeVersion` (64 lowercase hex characters). Never substitute HEAD, first view or merge base. Reject missing, unrelated, unborn or unverified starts. `changes` returns v1 `baseCommit`, `head`, `snapshot`, `files` with `path`, optional `oldPath` and `status`. Compare the start tree directly with current files including committed, staged, unstaged and safe nonignored untracked work and file-to-directory or directory-to-file replacements. This is not actor attribution. Exclude reserved components before rename detection.

`patch` takes only the displayed `snapshot` besides the operation. Each capture builds a private net index via `GIT_INDEX_FILE` and writes clean-filtered blobs only to a temporary `GIT_OBJECT_DIRECTORY` (real objects used read-only via alternates) using `git add`, so external `filter.*` config remains rejected while built-in `eol=crlf` and `working-tree-encoding` rules match Git checkout semantics (clean checkout files do not appear modified or binary). Source index, refs and object files stay untouched. Both visible base tree and visible net tree have reserved paths stripped and use native `git diff`. Bind the snapshot to scope, base, identity, source index entries, index `flags` (including intent-to-add) and the net tree; recapture before returning. A bounded filesystem walk with `git check-ignore` prunes ignored and reserved directories and fails closed on nonignored symlinks, FIFOs or other special files, hard links, `.git` entries outside root, drift or conflicts. Unsafe path characters (such as `:`, control/format/line/paragraph separators, trailing dot or space, or over 1024 characters) also reject the whole request with 409. List binary edits but refuse binary or empty exports. Validate complete unified text with `git apply --check --cached` against a private base index. Reject serialized worker `Output` JSON over 2 MiB (2,097,152 bytes), never truncate; the adapter must separately enforce the 2 MiB limit on the full process stdout and HTTP envelopes (escaping and newline included). Cap each Git output and nonignored current file bytes at 16 MiB, base tree and current visible candidate paths at 10,000 each, and request time via a 30 s abort signal.

`SessionChanges` takes `locator: {sessionId}` and an injected `call`. Send the locator with each request, abort and ignore stale responses, show generic failures and download `session.patch` without rendering its contents. Keep the latest `call` in a ref so parent re-renders with inline callbacks do not restart the list or abort an in-flight download. Use `aria-disabled` with click guards and a token lock on Download so keyboard focus stays on the button and same-tick double triggers issue one request; keep a loaded list visible when only export fails and show a patch-specific alert. Accept replies only with `v === 1`, full hex `baseCommit` and `head` OIDs and a 64 lowercase hex `snapshot`; reject malformed or wrong-version adapter payloads as a generic error (wrong-version patch keeps the list and shows the patch alert).

## Acceptance and deferred integration

Apply the export to a clean base and compare trees, including cancellation of reverted edits, deletion and rename. Check unchanged source index and HEAD, invalidated scopes with identical files, exact size and overflow, cancellation, disabled downloads, refresh focus and late Session replies.

- `710cd14019c`: derive the stable scope from verified tenant, Session, Workspace generation, storage, worktree ID/revision and physical identities. Revalidate under hold and after dispatch. Reject client-supplied context.
- `0897e59037f`: later gate `workspaceGitInspect:1`, pass `baseCommit` and `scopeVersion` via `inspect` protocol v1 and map errors. Recheck the 2 MiB limit including envelope, escaping and newline. Keep SSH disabled until parity is proven. D2/D3 determine the final adapters and capability gates.
