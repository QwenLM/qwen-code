# Worktree Retention: Open PR Protection and Archived Cleanup Opt-in

[English](2026-12-17-worktree-retention-open-pr-and-archive.md) | [简体中文](2026-12-17-worktree-retention-open-pr-and-archive.zh-CN.md)

**Status**: Implemented
**Date**: 2026-12-17

## 1. Problem Statement

High-concurrency daemon users run dozens of concurrent PR sessions. Count-based worktree retention (`worktree.maxRetained`) currently protects live, pinned, and cron-bound sessions but not sessions that own an open pull request, so active PR checkouts can be evicted once the quota fills. Setting `worktree.maxRetained` to `0` avoids this at the cost of disabling archived-session worktree cleanup as well, leaving orphaned checkouts behind indefinitely. In Web Shell, the delete confirmation also says nothing about worktree handling, leaving users surprised by either the short cleanup delay or leftover dirty checkouts.

## 2. Current State

- `packages/cli/src/serve/server/worktree-retention.ts` discovers workspace retention scopes, collects unpinned/unbound candidates, delegates ordering to `worktree-retention-priority.ts`, and snapshots before removal. `maxRetained === 0` exits before scope discovery and treats the disabled state as an unconditional opt-out.
- `packages/cli/src/serve/server/worktree-retention-priority.ts` already consults persisted `<sessionId>.pr.json` sidecars via `readSessionPrsDetailed` to demote clean terminal-PR sessions, but open owned PRs are not excluded from candidates or the active quota.
- Archived worktrees are reclaimed only when `worktree.maxRetained > 0`; there is no way to keep active quotas frozen while still reclaiming archived checkouts.
- Web Shell's delete confirmation dialog renders only `sidebar.deleteConfirmDescription` / `sidebar.bulkDeleteConfirmDescription`.

## 3. Goals and Non-Goals

### Goals

1. Protect sessions owning an open non-review PR (`source !== 'review'`, `state === 'open'`) from retention eviction, without consuming the `maxRetained` quota.
2. Allow archived worktrees to be reclaimed while `maxRetained === 0` through an opt-in boolean setting `worktree.cleanArchived` (default `false`).
3. Explain worktree cleanup behavior in Web Shell's single and batch delete confirmation dialogs when a target session has a live managed worktree.

### Non-Goals

- No network or GitHub API calls during retention sweeps; PR state comes only from persisted sidecars.
- No change to `worktree.maxRetained: 0` behavior when `worktree.cleanArchived` is absent or `false`.
- No new delete or archive API routes; existing cleanup ownership checks and snapshot guards remain in force.

## 4. Proposed Solution

### 4.1 Open PR Guard (`worktree-retention-pr-guard.ts`)

A new sibling module exports `hasOpenOwnedSessionPr(worktreeSidecarPath, sessionId)`. It derives `<sessionId>.pr.json` beside the session worktree sidecar and reads it through `readSessionPrsDetailed` (the same local sidecar reader used by session-list, with zero network calls). The session is protected when any persisted binding has `state === 'open'` and `source !== 'review'`. An absent sidecar is unprotected; a present but corrupt or unreadable sidecar is preserved conservatively so an unreadable binding cannot cause an open PR checkout to be reclaimed.

`worktree-retention-priority.ts` filters protected candidates out of archived eviction and, when active candidates exceed `maxRetained`, excludes them from active ranking and quota accounting. When active candidates are already within the quota, no PR sidecar probes are added, preserving the existing zero-probe contract. Removal re-checks the guard under the ownership lock and before physical removal, matching pinned-session fences.

### 4.2 `worktree.cleanArchived` Setting

`worktree.cleanArchived` is a boolean setting (default `false`, user and workspace writable, dialog-visible) added to the settings schema, workspace settings service (`WEB_SHELL_SETTINGS` and client aliases), and all Web Shell settings locales. `worktree-retention-settings.ts` now owns settings parsing and validates that the value is boolean.

When `maxRetained === 0 && cleanArchived === false`, retention remains fully disabled exactly as before. When `maxRetained === 0 && cleanArchived === true`:

- Scope discovery and the shared scheduler treat the workspace as sweep-enabled, so sweep cycles run; shared-root coordination accepts holders that opt in via a positive limit or `cleanArchived`.
- Ordering selects only archived candidates (never active sessions), still applying open-PR protection, pinned/cron protection, snapshot capture, and ownership fences.
- Every removal re-reads settings under lock; disabling `cleanArchived` mid-sweep returns `disabled` and stops the sweep.

With `maxRetained > 0`, archived eviction is unchanged and `cleanArchived` has no effect.

### 4.3 Web Shell Delete Confirmation

A new sibling helper `session-delete-worktree-hint.ts` exposes `hasLiveManagedWorktree` (`worktree.path` present and `worktree.worktreeRemoved` absent) and `hasAnyLiveManagedWorktree`. The single delete dialog renders a secondary line when the target has a live worktree; the bulk dialog renders it when at least one selected session does. Copy is added to all five Web Shell locales under `sidebar.deleteConfirmWorktreeHint` and explains that clean managed worktrees are removed automatically while dirty worktrees remain on disk.

## 5. Validation Plan

- `packages/cli/src/serve/server/worktree-retention-open-pr.test.ts`: open owned PR protection and quota exclusion, merged/closed eligibility, review-only open binding not blocking, `maxRetained=0` with `cleanArchived=false` preserving archived worktrees, `maxRetained=0` with `cleanArchived=true` evicting eligible archived worktrees while preserving active, open-PR, pinned, and cron-bound ones, invalid setting rejection, and direct guard tests including absent/terminal/review/corrupt sidecars.
- Existing retention suites (`worktree-retention*.test.ts`) updated for the new protection semantics and run unchanged for the legacy `maxRetained=0` opt-out test.
- `packages/cli/src/serve/routes/workspace-settings.worktree-clean-archived.test.ts` and `workspace-settings-i18n.test.ts` cover schema exposure, boolean validation, scopes, and locale completeness.
- Web Shell tests: `settings.test.ts` alias mirror and `WebShellSidebar.worktree-lifecycle.test.tsx` for helper behavior plus single/bulk delete dialog hint visibility and absence.

## 6. Acceptance Criteria

1. A session with an open non-review PR sidecar is never selected for retention eviction and does not consume `maxRetained` slots.
2. Sessions with only merged/closed or review-only PR bindings remain eligible for eviction.
3. With `worktree.maxRetained: 0` and `worktree.cleanArchived: false` (default), retention evicts nothing.
4. With `worktree.maxRetained: 0` and `worktree.cleanArchived: true`, eligible archived worktrees are snapshotted and evicted while active sessions, pinned/cron sessions, and open-PR sessions are preserved.
5. Web Shell delete confirmation shows a concise worktree impact line only when at least one target session has a live managed worktree, localized across all five locales.
