# Typed Restore Errors for Missing Worktree Checkouts

[English](2026-12-15-worktree-restore-typed-errors.md) | [简体中文](2026-12-15-worktree-restore-typed-errors.zh-CN.md)

**Status**: Proposed (tracking Issue `#20646`)
**Date**: 2026-12-15

## 1. Problem Statement

When a worktree checkout is removed out of band (`git worktree remove --force`, a manual `rm -rf`, or cleanup) while its persisted session record still exists, `POST /session/:id/load` returns an untyped HTTP `500`. The restore path throws bare `Error` values from its strict worktree integrity checks, so `sendBridgeError` falls through to its generic `500` fallback. The Web Shell then renders a generic load failure instead of explaining that the session's worktree is gone and offering a next step.

The failure is deterministic on every reload while the record exists. It also self-healed only by accident when the persisted record was later reaped, after which the same URL returned `404 session_not_found` and the UI recovered.

## 2. Current State

- `packages/cli/src/serve/server/session-restore.ts` (`reconcileRestoredSessionWorktree`) throws bare `Error` for every strict (Part 4A) integrity failure: invalid sidecar, missing sidecar workspace (`workspaceCwd` or `originalCwd`), foreign workspace, containment failure, missing checkout, and invalid marker ownership. The outer catch logs `worktree integrity validation failed`, cleans up the restored session, and rethrows unchanged. The module contract says typed errors propagate unchanged so both HTTP and in-process callers classify them the same way.
- `packages/cli/src/serve/server/error-response.ts` (`sendBridgeError`) already maps typed worktree errors to `409`, but has no branch for these bare `Error` values, so they land on the generic `500` fallback.
- `packages/web-shell/client/daemon/session/actions.ts` knows how to dispatch structured notices for `worktree_git_locked`, but load failures carrying worktree state have no typed code to recognize.
- Precedent `#20593` established the pattern on the worktree **create** path: typed `409` response, redacted repo-relative path, server-side full-path log, and localized Web Shell copy in `worktree-lock-messages.ts`.

## 3. Goals and Non-Goals

### Goals

1. **Typed restore-integrity failures**: Replace every bare integrity throw in the strict restore block with a typed `WorktreeRestoreIntegrityError` subclass carrying a stable `code`.
2. **Typed `409` HTTP responses**: Map those errors in `sendBridgeError` to `409` with `{ error, code, sessionId, path? }`. `error` is actionable and contains no absolute host path. `path` is an optional workspace-relative locator that never includes an absolute prefix.
3. **Path redaction**: Reuse a `formatSafeGitLockPath`-style helper (`formatSafeWorktreePath`) that returns a path only when and relative to the resolved workspace roots; otherwise it omits the path.
4. **Localized Web Shell rendering**: Recognize the typed codes during `load`/`resume`/`attach` failures and render localized, actionable guidance ("This session's worktree no longer exists. Archive or delete the session, or recreate the worktree and try again.") across all five Web Shell locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`).
5. **Non-converging delivery classification**: The Channel worker treats the new `409` codes like the existing worktree-gone conflicts, so it falls back instead of dead-lettering on Resume retries that cannot converge.
6. **Explicit retirement-path decision**: Document which user action retires a persisted session whose checkout is gone.

### Non-Goals

1. **No automatic worktree recreation or healing**: The daemon must not recreate checkouts or silently delete session records.
2. **No persisted schema changes**: Sidecar, marker, and session record formats are unchanged.
3. **No change to legacy sidecar semantics**: Legacy (workspace-less) sidecars keep their existing skip-with-warning behavior.
4. **No new delete/archive route**: Existing archive and delete endpoints remain the retirement surfaces.
5. **No exposure of absolute paths**: The wire response never carries the absolute checkout or workspace paths. Tests pin non-leakage.

## 4. Proposed Solution

### 4.1 Typed Error Classes (`packages/cli/src/serve/server/worktree-restore-errors.ts`)

Add a base class `WorktreeRestoreIntegrityError` with shared `sessionId` and optional safe `path`, and subclasses that map one-to-one to the strict integrity checks:

| Code                                 | Condition (strict sidecar block)                                                                    | Wire fields                           |
| ------------------------------------ | --------------------------------------------------------------------------------------------------- | ------------------------------------- |
| `worktree_checkout_missing`          | `fs.realpathSync(sidecar.worktreePath)` fails                                                       | `error`, `code`, `sessionId`, `path?` |
| `worktree_sidecar_missing`           | `realpathSync` of `sidecar.workspaceCwd` or `sidecar.originalCwd` fails                             | `error`, `code`, `sessionId`, `path?` |
| `worktree_sidecar_foreign_workspace` | `workspaceCwd` differs from the resolved workspace, or `originalCwd` is outside the workspace roots | `error`, `code`, `sessionId`, `path?` |
| `worktree_sidecar_invalid`           | Strict sidecar read is not `valid`                                                                  | `error`, `code`, `sessionId`          |
| `worktree_sidecar_path_invalid`      | Resolved checkout fails managed-root containment                                                    | `error`, `code`, `sessionId`, `path?` |
| `worktree_marker_invalid`            | Marker ownership is invalid or foreign                                                              | `error`, `code`, `sessionId`, `path?` |

Every error also carries whether the legacy bare text is still expected for unrelated failures (`Active session is outside its worktree`, `Worktree relocation was rejected`, `Worktree sidecar changed during restore`), which remain internal `500` invariant failures.

`formatSafeWorktreePath(rawPath, workspaceRoots)` normalizes separators, checks containment against the longest matching root, rejects `.`/`..` segments, and returns the relative path only when contained; otherwise it returns `undefined`. `sendBridgeError` adds a branch before its generic fallback:

```json
{
  "error": "The worktree checkout for session <id> is missing or inaccessible (.qwen/worktrees/<slug>). Archive or delete the session, or recreate the worktree and try again.",
  "code": "worktree_checkout_missing",
  "sessionId": "<id>",
  "path": ".qwen/worktrees/<slug>"
}
```

HTTP status is `409` for all six codes, consistent with the existing `worktree_restore_unavailable`, `worktree_marker_missing`, and `worktree_reset_interrupted` restore responses.

### 4.2 Web Shell Rendering

- `packages/web-shell/client/daemon/session/httpErrors.ts` adds `WorktreeRestoreIntegrityCode`, `getWorktreeRestoreIntegrityError()` (parses `409` `DaemonHttpError` bodies), and a code guard.
- `packages/web-shell/client/daemon/session/worktree-restore-error.ts` maps codes to notice overrides and localized message keys.
- `actions.ts` dispatches a structured `user_action` notice when a load/resume/attach failure carries a restore-integrity code, reusing the existing `dispatchActionError` path and marking the error dispatched so a caller's generic toast does not duplicate it.
- `DaemonSessionProvider.tsx` treats restore-integrity `409` codes as terminal for load/resume so the SSE loop parks on the visible error instead of retrying a state that cannot converge, and retains the typed code on the connection state for a persistent composer-status alert (including deep-link loads that never pass through the action layer).
- `App.tsx` renders that persistent alert and formats notices / `reportError` calls with the localized catalog entries added to `worktree-lock-messages.ts` in all five locales. The `worktree_checkout_missing` message is: “This session's worktree no longer exists. Archive or delete the session, or recreate the worktree and try again.” Other codes use distinct sidecar/foreign/invalid copy.
- Machine-readable `code`, `sessionId`, and safe `path` stay on the HTTP response for clients that want richer UI; the toast relies only on the code.

### 4.3 Channel Worker

`packages/cli/src/commands/channel/daemon-worker.ts` adds the six new codes to the `409` conflicts classified as `BoundSessionGoneError`. A Resume retry cannot repair a missing checkout or corrupt sidecar/marker, so treating these as retry-later backpressure would dead-letter the bound event at the horizon instead of falling back.

### 4.4 Retiring a Broken Session

**Decision**: `DELETE /session/:id` is **not** the documented retirement path. It only closes a live session (`POST /session/:id/detach`-style lifecycle) and leaves the persisted entry and its sidecar intact. For a persisted session whose checkout is gone:

- **Archive** (`POST /sessions/archive` or `POST /workspaces/:workspace/sessions/archive`, exposed in Web Shell's sidebar archive action) is the non-destructive default. The transcript and record remain recoverable from the archive.
- **Delete** (`POST /sessions/delete` or `POST /workspaces/:workspace/sessions/delete`, exposed in Web Shell's delete session dialog) is the destructive alternative that reaps the record.
- **Recreate the worktree** at its recorded path (for example by checking out the same branch again with `git worktree add`) is an alternative for users who want to keep the session active; the next load succeeds once the checkout is back.

The typed error messages and Web Shell copy point to “archive or delete the session, or recreate the worktree” so users are not directed to `DELETE /session/:id`, which would leave the broken entry listed.

## 5. Validation Plan

- **Server tests** (`packages/cli/src/serve/server.test.ts`): update the existing worktree restore expectations from `500` to typed `409` and assert `code`, `sessionId`, optional relative `path`, and non-leakage of absolute workspace/checkout paths. Cover both strict `workspaceCwd` and strict `originalCwd` missing/foreign arms, strict sidecar corruption, marker invalid, containment failure, and the out-of-band missing checkout repro.
- **Helper tests** (`packages/cli/src/serve/server/worktree-restore-errors.test.ts`): redaction containment rules, relative-path fallback, and error payload fields/messages.
- **Channel worker tests** (`packages/cli/src/commands/channel/daemon-worker.test.ts`): each new `409` code classifies as `BoundSessionGoneError`.
- **Web Shell tests**:
  - `daemon/session/worktree-restore-error.test.ts`: error-body parsing, notice override, five-locale message parity, and zh-TW glyph hygiene.
  - `daemon/session/actions.worktree-restore.test.ts`: load failure dispatches a structured notice with the typed code.
  - `App.worktree-restore.test.tsx`: notice effect and `reportError` render localized toast copy.
  - `client/e2e/web-shell.worktree-restore-error.spec.ts`: deep-link load failure shows the localized persistent guidance in `en` and `zh-CN` and issues exactly one load request.
- **Reflection**: `npm run build`, `npm run typecheck`, and targeted Vitest runs for the touched packages.

## 6. Acceptance Criteria

1. Loading a persisted worktree session after `git worktree remove --force` returns `409` with `code: 'worktree_checkout_missing'`, `sessionId`, a workspace-relative `path`, and no absolute path.
2. All strict integrity failures in `reconcileRestoredSessionWorktree` return typed `409` responses with distinct codes and no absolute host paths.
3. Web Shell displays the localized restore message (including the archive-or-recreate guidance) instead of a generic `500` failure, for all supported locales.
4. Existing typed restore/reset behaviors (`worktree_restore_unavailable`, `worktree_marker_missing`, `worktree_reset_interrupted`, `worktree_session_superseded`) are unchanged.
5. Channel delivery treats the new conflicts as non-retryable gone sessions rather than backpressure.
