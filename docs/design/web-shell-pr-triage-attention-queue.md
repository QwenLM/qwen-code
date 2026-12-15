# Web Shell Cross-Workspace PR Triage War Room & Global Attention Queue

[English](web-shell-pr-triage-attention-queue.md) | [简体中文](web-shell-pr-triage-attention-queue.zh-CN.md)

Status: Implemented

## Problem Statement

When a single Qwen Code daemon operates as a high-concurrency batch engine across dozens of registered workspaces, parallel sessions, sub-sessions, and open pull requests, switching through individual chats one by one is too slow — especially on mobile viewports where users rely on Web Shell instead of GitHub to inspect state and make decisions:

1. **Scattered blockers**: Permission prompts, `AskUserQuestion` waits, turn errors, and PRs needing human review decisions (Changes Requested, unresolved review threads, merge conflicts) are hidden inside individual workspace rows in the sidebar. Users discover blocked sessions only by hunting through workspaces.
2. **No fleet-wide PR delivery triage view**: Bound PR activity (`DaemonSessionSummary.prs[].activity`) is visible per session, but there is no cross-workspace view grouped by actionable decision bucket (Ready to merge, Needs review response, CI failing, Behind/conflicting, Checks pending, Merged/closed closeout).
3. **Repetitive post-merge cleanup**: After PRs merge or close, archiving the associated session and safely removing its clean worktree requires multiple manual hops across dialogs, with no upfront safety preview to prevent deleting a dirty worktree.
4. **Mobile usability gaps**: Hover-only summaries and tiny hit targets make one-handed triage unreliable on phones (`390×844` and narrower viewports).

## Goals

- Provide a **zero-placeholder global Attention Queue bar** (`AttentionQueueBar`) and **Queue Mode focused drawer** (`AttentionQueueDrawer`) that aggregates blockers across all loaded trusted workspaces without adding extra background polling loops.
- Enable **in-place permission approval/rejection** in Queue Mode with automatic advancement to the next item and one-tap navigation to the underlying session.
- Provide a **cross-workspace PR Triage War Room** (`PrTriagePanel`) grouping `session × PR` records into six actionable decision buckets, with bucket filtering, workspace filtering, single/batch PR snapshot refresh, one-tap session jump, and safe **Closeout** preview & execution for merged/closed PRs.
- Keep everything **pure frontend** inside `packages/web-shell/client/components/triage/`, with minimal wiring in `App.tsx` (≤ 25 net lines) and `WebShellSidebar.tsx` (≤ 15 net lines) to preserve TypeScript file-size ratchet headroom.
- Isolate all triage copy in a dedicated `triage-messages.ts` module with a transcript stub so no triage copy or component code enters the read-only `/export html` transcript JS bundle, with complete localization across all five Web Shell locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`).

## Scope & Orthogonal Boundaries

- **In scope**:
  - New directory `packages/web-shell/client/components/triage/` containing data models, action orchestrators, hooks, components, i18n messages + transcript stub, and collocated unit/DOM tests.
  - Read-only passive snapshot observation hook on `SessionCatalogStore` (`subscribeAnyWorkspacePages`, `peekAllLoadedActiveSessions`) so the global Attention Queue consumes already-loaded workspace pages and live-state patches with zero extra HTTP polling.
  - Minimal wiring in `packages/web-shell/client/App.tsx`, `packages/web-shell/client/components/sidebar/WebShellSidebar.tsx`, `packages/web-shell/vite.lib.config.ts`, and the five `i18n*.ts` entry files.
- **Explicitly out of scope (orthogonal to concurrent work)**:
  - No edits to `SessionPrHeaderStatus.tsx`, `SessionOverviewPanel.tsx`, `SplitView.tsx`, `GitWorktreesDialog.tsx`, `DaemonStatus*.tsx`, `EnvironmentPanel.tsx`, `packages/sdk-typescript/**`, or `packages/cli/**`.
  - No automatic `--force` worktree deletion; dirty, locked, protected, or unreadable worktrees are always skipped by default.

## Architecture & Design Decisions

### 1. Data Aggregation & Workspace Scope Isolation

- **Global Attention Queue (passive, zero extra polling)**:
  - Subscribes to `SessionCatalogStore` via `useSyncExternalStore` using a monotonic `pagesVersion` counter bumped whenever any workspace catalog page or live-state patch updates.
  - Filters strictly by workspace trust and host lock: when `lockedWorkspaceCwd` is active, only sessions in that workspace are included; untrusted workspaces are excluded.
  - Ranks each `(workspaceCwd, sessionId)` row by cursor-less listing head first (ahead of any continuation slice, including the owning workspace's own), then the owning listing over rows merged from another workspace's page, then commit sequence. A cursored page's rows are fenced by the cursor boundary, so a later-fetched slice must never resurrect a blocker the head already cleared; sessions that only a slice holds still surface.
  - The staged reconcile commit (`commitWorkspaceRefresh`) advances the same any-page version as a page commit or live-state patch, so a freshly listed blocker wakes the queue even when the incoming live-state payload already agrees with it.
  - Keys the on-demand detail read on the item's stable id, so an unrelated volatile live-state patch cannot cancel an in-flight hydration and leave the focused card stuck loading.
  - Aggregates four blocker classes across active (non-archived) sessions:
    1. `permission` (`pendingInteractions` with `kind === 'permission'`, or `isWaitingForPermission === true`)
    2. `question` (`pendingInteractions` with `kind === 'user_question'`, or `isWaitingForUserQuestion === true`)
    3. `turn_error` (`hasTurnError === true` or `turnError !== undefined`)
    4. `pr_decision` (open delivery PRs with `source !== 'review'` where `reviewDecision === 'changes_requested'`, `unresolvedReviewThreads > 0`, `mergeable === 'conflicting'`, or `mergeStateStatus === 'dirty'`)
  - Sorted deterministically by `(priority asc, updatedAtMs desc, sessionId asc, id asc)` so permissions surface first and queue positions remain stable across updates.
- **PR Triage War Room (active cross-workspace view)**:
  - When mounted, actively queries the primary workspace (or locked workspace) plus all registered non-primary trusted workspaces (`useOtherWorkspaceSessions` / `useSessionCatalogQueries`), deduplicating rows by `${workspaceCwd}\0${sessionId}` and PR entries by `${workspaceCwd}\0${sessionId}\0${pr.number}`.
  - Excludes review-only PR mentions (`pr.source === 'review'`), matching `useChangeOverview.ts`.
  - Applies the same per-row trust gate as the Attention Queue: because the daemon can merge another workspace's active rows into the primary page, a registered-but-untrusted workspace never becomes an actionable triage card, a workspace filter option, or a session-jump target.

### 2. Attention Queue Bar & Queue Mode Drawer

- **Zero-noise empty state**: When the aggregated queue is empty, `AttentionQueueBar` returns `null` (0 DOM nodes, 0 px layout footprint).
- **Sticky top strip**: When non-empty, renders above `contextBody` inside `contextShell` with total blocker badge, per-category count chips (clickable to open Queue Mode focused on that category), and an optional direct shortcut to the PR Triage War Room when PR decisions are pending. All interactive controls meet ≥ 44 px minimum touch target height.
- **Queue Mode focused drawer**:
  - Uses shared `components/ui/drawer` (mounted into `useWebShellPortalRoot()`, compatible with Shadow DOM and light/dark semantic tokens).
  - Displays one focused card at a time with `index / total` progress, workspace and session labels, and single-handed Previous / Skip / Next navigation.
  - **On-demand detail hydration**: Lightweight live-state polls only carry boolean flags (`isWaitingForPermission`, `isWaitingForUserQuestion`, `hasTurnError`). When the focused card lacks inline `pendingInteractions` or `turnError`, the drawer calls `client.sessionStatus(sessionId)` on demand (with loading and retry states) to hydrate exact tool call details, permission options, question previews, or error messages.
  - **In-place permission voting**: Calls `client.respondToSessionPermission(sessionId, requestId, response)` when `session_permission_vote` is advertised (falling back to `client.respondToPermission(requestId, response)` for older daemons), refreshes the workspace catalog, marks the item resolved locally, and automatically advances to the next pending item. Treating a 404 response (`accepted === false`) as already resolved prevents stale items from wedging the queue.

### 3. PR Triage War Room Buckets & Actions

PR classification reuses `derivePrAttention` from `utils/prAttention.ts` so merge-readiness, conflict, behind-base, CI, and unresolved-thread semantics never drift from the rest of Web Shell:

| Bucket               | Priority | Classification Rule                                                                                                                               |
| -------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ready`              | 0        | Open delivery PR where `derivePrAttention().isMergeReady` is `true`                                                                               |
| `needs_review`       | 1        | Open delivery PR with `reviewDecision === 'changes_requested'` or `unresolvedReviewThreadsCount > 0`                                              |
| `ci_failing`         | 2        | Open delivery PR with `hasFailingCi` or `failingChecksCount > 0`                                                                                  |
| `behind_or_conflict` | 3        | Open delivery PR with `hasConflict`, `mergeStateStatus === 'dirty'`, or `isBehind`                                                                |
| `checks_pending`     | 4        | All remaining open delivery PRs (pending checks, draft, review required, merge-rule blocked, or awaiting first snapshot) — never silently dropped |
| `closeout`           | 5        | Delivery PR with `state === 'merged'` or `state === 'closed'`                                                                                     |

- Every card renders **all active signal badges directly inline** (no hover-only disclosures), ensuring full readability on mobile (`390×844`) and desktop.
- **Single & batch refresh**: Reuses `resolveSessionPrWorkspaceScope` and `createSessionPrRefreshAction` from `components/sidebar/session-pr-refresh.ts`, enforcing workspace trust/scope checks and a concurrency cap of 3 for batch refresh with live progress (`N/M`) and inline per-item failure reporting.

### 4. Safe One-Click Closeout for Merged/Closed PRs

- **Preview before execution (`probePrCloseoutPreview`)**:
  - Resolves workspace scope via `resolveSessionPrWorkspaceScope`; unknown or untrusted workspaces are explicitly blocked and never fall back to the primary runtime.
  - Step 1 (Archive session): Checks whether the session is still active (`!isArchived`) and `session_archive` is supported (and for non-primary workspaces, requires `workspace_qualified_rest_core`).
  - Step 2 (Remove clean worktree): If `session.worktree?.path` exists and `!session.worktree.worktreeRemoved`, queries `workspaceGitWorktrees()` and `workspaceGitWorktreeStatus(path)` via `client.workspaceByCwd(scope.cwd)`. Evaluates safety strictly:
    - Protected (`isMain`, `isWorkspace`, `bare`), `locked`, unavailable status (`!status.available`), or dirty (`staged + unstaged + untracked + conflicted > 0`) worktrees are marked **skipped** with an explicit reason and change count.
    - Already-absent worktrees are marked `already_removed`.
    - Only a clean, unlocked, non-protected worktree is marked `removable_clean`.
- **Execution (`executePrCloseout`)**:
  - Executes Step 1 (`archiveSessionsData([sessionId], { requireIdle: true })` scoped to the session's workspace) and Step 2 (`workspaceGitRemoveWorktree(path, { force: false })` **only** when `removable_clean`).
  - Re-checks the archive capability at execution time: if the daemon lost `workspace_qualified_rest_core` after preview, a non-primary archive is skipped as `archive_unsupported` and never falls back to the primary client.
  - Never passes `force: true`.
  - Reports per-step status (`succeeded` / `skipped` / `failed`) with human-readable details, refreshes the workspace catalog, and notifies the host when the archived session was currently open.

## Constraints & Risks

- **File-size ratchets**: `App.tsx` sits near its line ceiling. All state orchestration, drawer/bar UI, and full-page chrome are encapsulated in `components/triage/TriageWorkspaceMount.tsx`, keeping `App.tsx` net growth at +25 lines (≤ 25) and `WebShellSidebar.tsx` net growth at +15 lines (≤ 15).
- **Transcript export budget**: `packages/web-templates` enforces a tight JS byte ceiling on the read-only transcript bundle (`export-transcript-document.js`) and logs the companion component stylesheet separately without budgeting it. Registering `triage-messages.ts` → `triage-messages.transcript-stub.ts` in `vite.lib.config.ts` keeps all triage copy and components out of the JS bundle; only the i18n spread wiring remains (~165 B). Tailwind's source scan still detects utility classes in `components/triage/**` and adds them to the shared component stylesheet, which the transcript build extracts into `export-transcript-document.css`; on the verified merge tree the transcript entry measured +8,618 B total (+8,453 B CSS, +165 B JS), staying within the JS ceiling, with the triage copy confirmed absent.
- **Control-character safety**: External text (session display names, tool titles, command inputs, error messages, worktree paths) is sanitized before rendering.
- **Race between preview and execution**: A worktree can become dirty between preview and confirm; passing `force: false` guarantees the daemon refuses removal rather than discarding uncommitted work, and the dialog reports that refusal clearly without hiding Step 1's archive outcome.

## Validation Plan & Acceptance Criteria

1. **Pure model unit tests (`triage-model.test.ts`)**: Verify all 6 PR buckets, multi-signal precedence, `source: 'review'` exclusion, deterministic sorting, cross-workspace Attention Queue aggregation, permission option resolution, and every worktree safety classification (`removable_clean`, `skipped_dirty`, `skipped_locked`, `skipped_protected`, `skipped_status_unknown`, `already_removed`).
2. **Action orchestration unit tests (`triage-actions.test.ts`)**: Verify cross-workspace `respondToSessionPermission` + legacy fallback, 404 already-resolved handling, workspace-scoped archive + clean worktree removal (`force: false`), strict skipping of dirty/locked/protected/unknown worktrees, and refusal (never primary fallback) for unknown/untrusted workspaces, for a non-primary workspace whose daemon lacks `workspace_qualified_rest_core` (legacy archive surface stays primary-only), and when that capability disappears between preview and execution.
3. **i18n parity & stub tests (`triage-messages.test.ts`)**: Verify every key in `en`, `zh-CN`, `zh-TW`, `ru`, and `ar` via `getTranslator` and `lazyCatalogs`, placeholder interpolation, zero simplified-only glyphs in `zh-TW`, and empty transcript stubs.
4. **Component DOM tests (`AttentionQueue.dom.test.tsx`, `PrTriagePanel.dom.test.tsx`)**: Verify zero-placeholder empty state, cross-workspace aggregation, Queue Mode hydration + in-place approve/reject + auto-advance + skip/restore, hydration surviving an unrelated in-flight live-state tick, 6-bucket and workspace filtering, untrusted merged rows excluded from cards/filters/jumps, single/batch PR refresh, Closeout preview + dirty-skip execution, 44 px touch affordances, and non-English (`zh-CN`) rendering.
5. **Passive observer store tests (`session-catalog-store.attention-peek.test.ts`)**: Verify the cursor-less listing head outranks a later-fetched continuation slice for the same session, slice-only sessions still surface, archived queries/rows are skipped, foreign rows keep their own workspace attribution, and any-page subscribers fire on live-state patches, summary metadata patches, retention release, and disposal with a stable snapshot between changes.
6. **Repo gates & real browser visuals**: Pass `npm run build`, `npm run typecheck`, `oxlint` + `eslint`, `prettier --check`, `scripts/tests/ts-file-size-ratchet.test.js`, `.github/scripts/check-test-file-size.mjs`, and capture desktop + mobile (`390×844`) real-browser screenshots verifying layout and readability.
