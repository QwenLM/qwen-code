# Web Shell Worktree Batch Cleanup & Daemon Status Operational Controls

[English](web-shell-ops-controls-worktree-cleanup.md) | [简体中文](web-shell-ops-controls-worktree-cleanup.zh-CN.md)

- **Status**: Implemented (in progress on branch `feat/web-shell-ops-controls-worktree-cleanup`)
- **Date**: 2026-12-14
- **Scope**: Pure Web Shell frontend (`packages/web-shell/**`, `docs/design/**`) — no daemon backend or SDK wire changes

## Problem Statement

Under sustained high-concurrency daemon workloads (20+ workspaces, 30+ active sessions, and 300+ accumulated Git worktrees in a single repository), two Web Shell dialogs become operational bottlenecks:

1. **Worktree cleanup does not scale**: `GitWorktreesDialog` only exposes single-row removal behind a trash button. Operators facing hundreds of stale worktrees have no way to filter safe removal candidates (clean working tree, no active session, non-main) or remove them in a bounded batch.
2. **Daemon Status is read-only**: `DaemonStatusDialog` surfaces active sessions, ring-buffer evictions, queued prompts, and channel worker failures (`channel_restore_failed`, `channel_worker_exited`, `channel_worker_partial_connect`), but provides no in-place navigation, turn cancellation, idle session release, or channel restart actions. Operators must leave the panel and hunt across workspaces manually.

## Current State & Backend Capability Boundaries

All required backend and SDK operations already exist in `origin/main` (`328f51640fb1bae3c64cc1840aeb6ffabc441c6b`):

| Operation               | SDK Method                                                                                                    | Server Route                                         | Route Ownership                                                                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Remove worktree         | `client.workspaceByCwd(cwd).workspaceGitRemoveWorktree(path, { force: false })`                               | `POST /workspaces/:workspace/git/worktrees/remove`   | Workspace-scoped                                                                                                  |
| Cancel running turn     | `client.cancel(sessionId, undefined, { cancelReason: 'user' })`                                               | `POST /session/:id/cancel`                           | Live-session-owner (`withOwnerMutableSession`)                                                                    |
| Release idle session    | `client.closeSession(sessionId)` + `getSessionCatalogStore(client).invalidateWorkspace(session.workspaceCwd)` | `DELETE /session/:id`                                | Live-session-owner (`resolveOwnerSessionRuntime`); catalog invalidation strictly scoped to `session.workspaceCwd` |
| Restart channel         | `client.workspaceByCwd(workspaceCwd).restartWorkspaceChannel(name)`                                           | `POST /workspaces/:workspace/channels/:name/restart` | Workspace-scoped (never falls back to primary)                                                                    |
| List workspace channels | `client.workspaceByCwd(workspaceCwd).workspaceChannels()`                                                     | `GET /workspaces/:workspace/channels`                | Workspace-scoped discovery fallback when status omits names                                                       |

Note: A GitHub API rate-limit/quota card requires new daemon/SDK endpoints and is explicitly out of scope for this slice.

## Goals

1. Add governance filter chips with live counts, safe-only multi-select, and a bounded-concurrency "Safe cleanup" wizard to `GitWorktreesDialog` without regressing existing single-row forced removal flows.
2. Upgrade the `DaemonStatusDialog` Diagnostics active sessions list with risk highlighting, quick filters, session jump navigation, inline-confirmed turn cancellation, and inline-confirmed idle session release.
3. Add workspace-routed in-place channel retry/restart actions for recoverable channel issues (`channel_restore_failed`, `channel_worker_exited`, `channel_worker_partial_connect`) and `ChannelWorkersCard` rows.
4. Keep all new copy in a standalone `daemon-ops-messages.ts` i18n pack with a matching `.transcript-stub.ts` so read-only transcript HTML bundles do not grow.

## Scope & Orthogonality Constraints

- **Must not modify**: `SessionOverviewPanel.tsx`, `SessionPrHeaderStatus.tsx`, `SplitView.tsx`, `WebShellSidebar.tsx`, `EnvironmentPanel.tsx`, `packages/sdk-typescript/**`, `packages/cli/**`.
- **`App.tsx` net line growth**: strictly `<= 10` lines (limited to passing `onOpenSession` and `currentSessionId` callbacks into `DaemonStatusDialog`).
- **Status polling untouched**: background polling cadence and overload handling in `DaemonStatusDialog` remain untouched so this slice stays orthogonal to status polling work (`#19883`).
- **UI primitives & isolation**: reuse `packages/web-shell/client/components/ui` primitives (`Checkbox`, `Button`), preserve React 18/19 ref forwarding, keep portaled surfaces inside `useWebShellPortalRoot()`, and use semantic CSS tokens with `dir="ltr"` on filesystem paths.

## Proposed Solution

### 1. Worktree Batch Governance (`components/dialogs/worktree-cleanup/*`)

#### Classification Model (`worktree-cleanup-model.ts`)

Each worktree row is classified using its `DaemonGitWorktree`, loaded `DaemonGitWorktreeStatus`, associated `DaemonSessionSummary[]`, and reference clock `nowMs`:

- **Governance filter chips (7 buckets with live counts)**:
  - `all`: all worktrees in the repository
  - `safe`: safe to remove automatically (`!isMain && !isWorkspace && !bare && locked === undefined && !hasRunningSession && (isPrunable || isClean)`)
  - `terminalPr`: associated sessions have at least one bound PR and every bound PR is in terminal state (`merged` or `closed`, with none `open`)
  - `noSession`: non-main worktree with zero associated sessions
  - `clean`: working tree status loaded, `available === true`, and `staged + unstaged + untracked + conflicted === 0`
  - `dirty`: working tree status loaded, `available === true`, and `staged + unstaged + untracked + conflicted > 0`
  - `stale7d`: associated sessions exist, none are running, and the latest session activity timestamp (`recencyAt`, `lastUserPromptAt`, `updatedAt`, `createdAt`) is at least `7` days older than `nowMs`. Worktrees without associated sessions have no timestamp from the Git worktree endpoint and are never guessed as stale.
- **Safety invariants (defense in depth)**:
  - A session counts as running/active when `hasActivePrompt`, `pendingPromptCount > 0`, `activeWorkState === 'active'`, `hasRunningBackgroundTasks`, `isWaitingForPermission`, `isWaitingForUserQuestion`, or `pendingInteractionCount > 0`.
  - Main worktrees (`isMain`), the active workspace checkout (`isWorkspace`), bare worktrees (`bare`), locked worktrees (`locked !== undefined`), dirty worktrees, worktrees with running sessions, and worktrees whose Git status is still loading or unavailable are **never** classified as `safe` and **cannot** be batch-selected.
  - Even if a programmatic caller passes unsafe items into the batch runner, `runBatchWorktreeCleanup` re-evaluates `isSafeToClean` and records them as `skipped` with an explicit reason without invoking `workspaceGitRemoveWorktree`.

#### Bounded Batch Runner (`worktree-cleanup-runner.ts`) & Wizard (`WorktreeCleanupWizard.tsx`)

- Three inline stages (`preview` -> `running` -> `summary`) inside `GitWorktreesDialog` (avoiding nested modal dialogs):
  1. **Preview**: lists every safe target with per-row checkboxes so the operator can deselect individual entries, shows the count of protected/skipped worktrees, and explicitly states `force: false`. While preview is active, the underlying row checkboxes and the bar's top-level cleanup trigger are locked so the preview list remains the single source of truth for the batch.
  2. **Running**: executes `workspaceGitRemoveWorktree(path, { force: false })` with bounded concurrency (`4`), live progress bar/counters, and a **Stop remaining** abort button (in-flight requests finish cleanly; unstarted targets are reported as skipped/aborted).
  3. **Summary**: reports counts for **Removed**, **Skipped**, and **Refused / Failed** (preserving structured daemon refusal codes such as `worktree_dirty`, `worktree_in_use`, `worktree_locked`, `worktree_nested_repository`, plus `directoryRemains` notices), and reloads the worktree list automatically.
- Existing single-row trash button and its two-step force-remove confirmation (`Remove anyway`) remain unchanged for overridable refusals. A `worktree_in_use` refusal is a hard block: it is explained in place with its counts and warnings and offers Cancel only — no override — because the route refuses it at every force level.

### 2. Daemon Status Operational Controls (`components/dialogs/daemon-ops/*`)

#### Diagnostics Active Sessions (`daemon-ops-model.ts`, `DiagnosticsSessionControls.tsx`)

- **Quick filter chips with counts**: `all`, `running` (`hasActivePrompt || pendingPromptCount > 0`), `evicted` (`(eventRingEvictedEvents ?? 0) > 0`), and `releasable` (`!running && sessionId !== currentSessionId`).
- **Risk signals highlighted per row**:
  - Ring-buffer eviction (`eventRingEvictedEvents > 0`, error tone)
  - Prompt backlog (`pendingPromptCount >= 2`, warning tone)
  - Long-held loaded session (`>= 2h` idle since `lastSeenAt ?? createdAt`, or `>= 6h` running since `createdAt`, warning tone)
  - Pending permissions (`pendingPermissionCount > 0`, warning tone)
- **In-place controls**:
  - **Open**: calls `onOpenSession(session.sessionId, session.workspaceCwd)` when wired by `App.tsx`, explicitly passing `session.workspaceCwd`.
  - **Stop turn** (running sessions): inline two-step confirmation -> calls `client.cancel(session.sessionId, undefined, { cancelReason: 'user' })` with busy state, inline feedback, and Diagnostics reload. The armed confirmation is cleared automatically if the session stops running before confirmation, so it cannot resurrect later.
  - **Release** (idle sessions): guarded against releasing the currently open session (`currentSessionId`); inline two-step confirmation -> refuses if active/queued, calls `client.closeSession(session.sessionId)`, invalidates `session.workspaceCwd` in `SessionCatalogStore` (never primary), shows inline feedback, and reloads Diagnostics. If the session becomes active before confirmation, the armed confirmation is cleared rather than re-appearing once it is idle again.

#### Recoverable Channel Actions (`daemon-ops-model.ts`, `daemon-ops-actions.ts`, `ChannelRecoveryAction.tsx`)

- **Supported issue codes**: `channel_restore_failed`, `channel_worker_exited`, `channel_worker_partial_connect`.
- **Strict workspace resolution**:
  - On `ChannelWorkersCard`, each `DaemonChannelWorkerGroupSnapshot` carries its exact `workspaceCwd`.
  - On `IssuesCard`, `resolveRecoverableChannelIssue` matches the workspace from `report.runtime.channelWorkers`, `report.workspaces`, or the structured `for workspace <cwd>` issue text (longest-prefix match first). In multi-workspace reports (`report.runtime.channelWorkers` present), an unresolvable workspace yields `null` and renders no action button rather than ever falling back to the primary workspace. In single-workspace reports without `channelWorkers`, `report.daemon.workspaceCwd` is used explicitly.
- **Target channel resolution**:
  - Prefer failed/missing channels (`startupFailures` + `requestedChannels \ channels`) for partial connects; restart all distinct `requestedChannels`/`channels`/`startupFailures` for exited/failed workers. The reserved `all` startup-selection sentinel is never treated as a channel instance name.
  - If status provides no channel names (e.g., `channel_restore_failed` with truncated message), discover configured channels from the `instances` map returned by `client.workspaceByCwd(workspaceCwd).workspaceChannels()` (preferring `startsWithServe === true`) before calling `restartWorkspaceChannel(name)`. Restore-failure message parsing splits entries only at top-level semicolons so semicolons inside adapter error parentheses cannot produce phantom channel names.
- Shows per-target busy state and inline success/partial-failure/error feedback, then triggers report reload without altering background polling timers. In-flight restart outcomes are tagged to their request and dropped when the workspace target (`baseUrl`) changes before they resolve.

### 3. Standalone i18n Module (`daemon-ops-messages.ts`)

- New catalog `packages/web-shell/client/components/dialogs/daemon-ops-messages.ts` covering all 5 locales (`EN`, `ZH`, `ZH_TW`, `RU`, `AR`) with CLDR Arabic/Russian plural helpers and Traditional Chinese glyph hygiene.
- Matching empty stub `daemon-ops-messages.transcript-stub.ts` registered in `packages/web-shell/vite.lib.config.ts` `TRANSCRIPT_STUBS` so exported transcript bundles remain untouched.

## Design Decisions & Rationale

- **Inline wizard instead of nested modal**: `GitWorktreesDialog` already renders inside `DialogShell`. An inline preview/progress/summary panel avoids nested Radix focus traps and portal stacking conflicts on both desktop and mobile.
- **Conservative staleness calculation**: Because `DaemonGitWorktree` does not include filesystem `mtime`, `stale7d` relies exclusively on bound session activity timestamps (`recencyAt`, `lastUserPromptAt`, `updatedAt`, `createdAt`) and leaves sessionless worktrees out of `stale7d` (they are directly discoverable under `No session`).
- **Live-session-owner close + workspace catalog invalidation**: The daemon serves `DELETE /session/:id` and `POST /session/:id/cancel` on owner-routed paths rather than `/workspaces/:workspace/...`. Calling `client.closeSession` directly (instead of `useSessionActions().releaseSession`) avoids coupling to whichever session the current tab has open, while invalidating `getSessionCatalogStore(client).invalidateWorkspace(session.workspaceCwd)` keeps the owning workspace's sidebar catalog consistent.
- **English copy preservation for existing tests**: Existing `GitWorktreesDialog.test.tsx` asserts `.not.toContain('clean')` when all worktrees are dirty. Using `Safe to remove` / `Remove safe` / `Clean` (capitalized) in English matches the dialog's existing `Remove` verb while avoiding false collisions with lowercase `clean` status assertions.

## Constraints & Risks

- **Partial test mocks**: Existing `DaemonStatusDialog.test.tsx` mocks `useWorkspace()` without `client`. New action wiring checks for `client` methods before enabling mutations so legacy tests remain green.
- **Partial session list pagination in `GitWorktreesDialog`**: `GitWorktreesDialog` fetches up to `SESSION_PAGE_SIZE = 100` sessions via `listWorkspaceSessions`. Repositories with >100 live/recent sessions could miss older session associations; the server-side `worktree_in_use` refusal with `force: false` remains the authoritative backstop so active worktrees are never lost.
- **Diff-scoped test size guard**: All new tests live in topic-split sibling files (`< 1,000` lines each) without expanding `i18n.test.ts`, `DaemonStatusDialog.test.tsx`, or `GitWorktreesDialog.test.tsx`.

## Validation Plan & Acceptance Criteria

1. **Pure unit tests**:
   - `worktree-cleanup-model.test.ts`: all 7 filter chips, counts, PR states (`merged`/`closed`/`open`), 7-day staleness, running/waiting/queued session guards, dirty/main/workspace/locked/unknown-status exclusion.
   - `worktree-cleanup-runner.test.ts`: concurrency ceiling (`<= 4`), defense-in-depth skip of unsafe entries, `force: false` guarantee, partial refusal handling, `directoryRemains`, abort cancellation.
   - `daemon-ops-model.test.ts`: session risk classification, filter counts, strict multi-workspace channel issue resolution (zero primary fallback).
   - `daemon-ops-actions.test.ts`: cross-workspace cancel, idle release + workspace-scoped catalog invalidation, active-session release refusal, workspace-scoped channel restart + discovery fallback + partial failure.
   - `daemon-ops-messages.test.ts`: exact key parity across all 5 locales, non-English translations, Traditional Chinese glyph check, CLDR plurals, stub export parity, and `vite.lib.config.ts` `TRANSCRIPT_STUBS` registration.
2. **Component DOM tests**:
   - `GitWorktreesDialog.batch.test.tsx`: chip filtering, safe-only selection, preview uncheck, live progress & summary with partial refusal, post-cleanup refresh, preserved single-row force-remove flow, non-English (`zh-CN`) rendering.
   - `DaemonStatusDialog.ops.test.tsx`: Diagnostics filter chips & risk badges, jump callback with `(sessionId, workspaceCwd)`, inline-confirmed cancel & release, current-session guard, `channel_restore_failed` / `channel_worker_exited` / `channel_worker_partial_connect` and `ChannelWorkersCard` restart success & error states, non-English (`zh-CN`) rendering.
3. **Repository gates**:
   - `npm run build && npm run typecheck`
   - Web Shell targeted vitest suites (including existing `GitWorktreesDialog.test.tsx`, `DaemonStatusDialog.test.tsx`, `i18n.test.ts`, `build-artifact.test.ts`, `rtl-code-direction.css.test.ts`)
   - `npm run lint` (targeted/scoped) and `scripts/tests/ts-file-size-ratchet.test.js`
   - Real browser visual verification (before/after screenshots for Worktree batch governance wizard and Daemon Status Diagnostics/Channel ops controls).
