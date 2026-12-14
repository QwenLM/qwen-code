# Web Shell Fleet Parity for Managed Agent Sessions

[English](2026-12-15-managed-webshell-fleet-parity.md) | [简体中文](2026-12-15-managed-webshell-fleet-parity.zh-CN.md)

## Status

Proposed / Implementing (Slice P3-2, 2026-12-15).

## Problem

Qwen Code developers run high-concurrency workloads across dozens of simultaneous sessions, child agents, background tasks, and open pull requests. Today, Web Shell's Mission Control (`SessionOverviewPanel`) covers only Local Daemon sessions:

- Active Managed Agent sessions are invisible in `SessionOverviewPanel`, creating a blind spot whenever a user runs Local Daemon and Managed Agent together (fusion mode).
- Pending Managed approvals and user questions (`actions`, including those raised by child agents) do not appear in a unified fleet attention queue, so operators must manually click through each Managed session in the sidebar to discover blocked turns.
- Running Managed sub-tasks (`child_agent`, `background_shell`, `monitor`, `workflow`, `automation_run`, `channel_delivery`) and active tool execution (`session-activity`) have no fleet-level summary.
- Managed worktree branches (`/workspaces/worktrees/query`, `session.worktree`) and workspace git branches (`/workspaces/worktrees/options`) are absent from the overview; in fusion mode, imported local git workspaces cannot surface read-only local git status or branch-matched read-only PR badges without duplicating GitHub API polling.

## Scope & Non-Goals

This slice is frontend-only inside `packages/web-shell/client`, keeping core logic in new standalone modules and wiring `SessionOverviewPanel.tsx` and `App.tsx` with minimal diff footprint to stay well within `ts-file-size-ratchet` limits.

- **In scope**:
  - Standalone Managed fleet adapter (`packages/web-shell/client/components/managed/managed-fleet-adapter.ts`) and data hook (`use-managed-fleet.ts`).
  - Standalone Managed fleet UI components (`ManagedFleetSection.tsx`, `ManagedFleetSection.module.css`) rendering provider scope tabs (`All / Local / Managed`), a Managed pending approvals/questions queue, and a Managed sessions fleet table with worktree/git/PR signals and sub-task/background-task/tool-activity summaries.
  - Minimal integration in `SessionOverviewPanel.tsx` and `App.tsx` so clicking any Managed fleet row or pending action jumps straight to that Managed session (`ManagedSessionsPage`) to respond or monitor progress, and clicking any Local session exits Managed home cleanly.
  - Full 5-locale i18n coverage (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) via `overview-messages.ts` and `overview-messages.transcript-stub.ts`.
- **Non-goals (strict slice boundaries)**:
  - No edits to `ManagedSessionsPage.tsx` (P1-4), sidebar search/archive/rename or right-panel terminal/trajectory/usage parity (P2-3), Local-to-Managed one-click workspace import (P2-1), Fork to Managed (P3-3), or CLI `serve.ts` flags (P1-2).
  - No Managed server OpenAPI or Java changes; only existing Web Shell v1 endpoints are consumed.
  - No Managed bulk archive/delete/stop mutations from the Local Daemon selection bar; Managed entries remain cleanly separated from Local Daemon bulk selection so they never invoke Local Daemon `cwd`-scoped mutations.

## Existing Managed APIs Consumed

All Managed data is read through existing `ManagedAgentProvider` surfaces backed by `/api/agent/web-shell/v1/*`:

| Endpoint                                                    | Provider method                                                             | Fleet role                                                                                                                                                                   |
| ----------------------------------------------------------- | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/agent/web-shell/v1/sessions/query`               | `provider.listSessions`                                                     | Active Managed sessions, lifecycle/phase, workspace binding, inline `worktree` summary, capabilities                                                                         |
| `POST /api/agent/web-shell/v1/workspaces/query`             | `provider.workspaceBinding.list`                                            | Workspace `displayName`, `defaultCwdRelative`, and `canImportLocalDirectory` capability (seeded from host catalog when already loaded)                                       |
| `POST /api/agent/web-shell/v1/actions/query`                | `provider.actions.listPending(sessionId, { includeChildren: true })`        | Pending permission approvals and user questions for the session and its child agents                                                                                         |
| `POST /api/agent/web-shell/v1/tasks/query`                  | `provider.tasks.list(sessionId, { limit: 50 })`                             | Sub-tasks and background tasks (`child_agent`, `background_shell`, `monitor`, `workflow`, `automation_run`, `channel_delivery`) plus server-authoritative `activeChildCount` |
| `POST /api/agent/web-shell/v1/session-activity/query`       | `provider.diagnostics.listActivity(sessionId, { kind: 'tools', limit: 5 })` | Running tool activity summary for currently running Managed sessions when `capabilities.diagnostics` is true                                                                 |
| `POST /api/agent/web-shell/v1/workspaces/worktrees/query`   | `provider.sessionWorktrees.list(workspaceId)`                               | Reconciles per-workspace session worktrees (deduplicated per unique workspace)                                                                                               |
| `POST /api/agent/web-shell/v1/workspaces/worktrees/options` | `provider.sessionWorktrees.options({ workspaceId, cwdRelative })`           | Read-only source checkout `currentBranch`, `baseCommit`, and `branches` list (deduplicated per unique workspace)                                                             |

## Architecture & Design Decisions

### 1. Unified Fleet Model with Strict Provider Identity Isolation

`managed-fleet-adapter.ts` normalizes Managed sessions into `ManagedFleetSessionItem` and pending actions into `ManagedFleetPendingItem`:

- Every Managed item carries `provider: 'managed'`, rendered with a clear `Managed` / `托管` badge (`data-web-shell-fleet-provider="managed"`).
- Managed sessions display their Managed `workspaceLabel` (and non-`.` `cwdRelative`) and **never** fabricate or copy a Local Daemon `cwd` into session identity, workspace filters, or Local Daemon mutation targets.
- Unified status derivation (`deriveManagedFleetStatus`):
  1. Any pending permission action (`kind !== 'question'`) → `needsApproval`
  2. Any pending user question (`kind === 'question'`) → `askUserQuestion`
  3. `session.phase === 'failed'` or `session.recovery?.state === 'operator_required'` → `error`
  4. `isManagedSessionRunning(session.phase)` or `tasks.activeTotal > 0` → `running`
  5. `tasks.failedCount > 0` or `session.failure !== undefined` → `error`
  6. Otherwise → `idle`
- **Child-agent action routing**: Because `ManagedSessionsPage` loads child approvals via `useManagedActions(..., includeChildren: true)` on the owning parent session, each `ManagedFleetPendingItem` keeps both `actionSessionId` and `ownerSessionId` (plus `isChildSession`). Clicking `Respond` opens `ownerSessionId` in `ManagedSessionsPage` so the operator lands directly on the interactive approval/question prompt.
- All externally sourced strings (`toolName`, `inputPreview`, question prompt, worktree branch, failure message) are sanitized with `sanitizeControlChars` before display.

### 2. Bounded Fan-Out & Graceful Partial Degradation

To stay responsive with 50+ concurrent sessions:

- Session-level enrichment (`actions`, `tasks`, and running-only `session-activity`) is capped at `MAX_ENRICHED_SESSIONS = 24` per refresh (prioritizing running sessions, then most recently updated active sessions) and executed through a bounded worker pool (`CONCURRENCY = 4`).
- Workspace-level queries (`/workspaces/worktrees/query`, `/workspaces/worktrees/options`, and fusion-mode local `workspaceGit({ wait: false })`) are deduplicated once per unique `workspaceId` / matched `cwd`.
- Any optional endpoint failure (for example `404`/`501` on `session-activity` or `sessionWorktrees`, or a transient single-session `tasks` error) records a non-blocking warning in `partialWarnings` and keeps the rest of the fleet snapshot intact.
- Refresh uses `AbortController` to cancel superseded fetches, retains the previous snapshot across transient refresh errors, and polls only while the document is visible (`30s` interval) plus on manual Refresh click.

### 3. Safe Shared Local Git Workspace & Zero-Polling Read-Only PR Signals (Fusion Mode)

Managed server contracts intentionally redact host `localPath` from workspace summaries. To avoid unsafe path guesses and avoid **any** extra GitHub API polling:

1. **Native Managed git signal (always available)**:
   - Session worktree (`session.worktree` or reconciled from `/workspaces/worktrees/query`) provides `branch`, `baseCommit`, and `worktreeState`.
   - Non-worktree sessions fall back to workspace `currentBranch` and `baseCommit` from `/workspaces/worktrees/options`.
2. **Corroborated fusion-mode shared local workspace match (read-only)**:
   - Enabled only when `canImportLocalDirectory === true` and both sides have a unique, unambiguous exact `displayName` match to a trusted Local Daemon workspace.
   - Corroborated against local read-only `workspaceGit({ wait: false })` (pure local git, zero GitHub API): if Managed `worktrees/options` reports `supported === false`, or reports `supported === true` with a branch set that contains neither `currentBranch === localGit.branch` nor `branches.includes(localGit.branch)`, the match is rejected.
   - When corroborated and the Managed session runs on the same checkout (not an isolated session worktree), displays read-only local git counts (`staged + unstaged + untracked` dirty count, `ahead`, `behind`) clearly labeled as read-only local git status. Isolated session worktrees keep their own worktree branch and never inherit the main checkout's dirty count.
3. **Zero-polling read-only PR reuse**:
   - Never calls `workspaceGitHubPullRequests`, `workspaceGitHubResolvePullRequest`, or any GitHub API endpoint for Managed rows.
   - When a Managed session has a non-default git branch (excluding `main`, `master`, `develop`, `dev`, `trunk`, `HEAD`) inside a corroborated shared local workspace, reuses already-loaded Local Daemon `DaemonSessionPrInfo[]` from `SessionOverviewPanel` whose `branch.name` matches that exact branch, rendered via the existing `SessionPrBadge` component (read-only).

### 4. Minimal Wiring & UI Contracts

- **Provider filter bar (`All / Local / Managed`)**: Rendered only when `managedAgentProvider` is provided, leaving pure Local Daemon deployments completely unchanged. Switching to `Managed` clears Local table row selection so hidden Local rows are never targeted by bulk actions.
- **Unified attention counts**: Status filter badges (`All`, `Needs attention`, `Running`, `Idle`) reflect the active provider scope (`Local`, `Managed`, or sum when `All`).
- **Local exit safety in `App.tsx`**: `handleOpenSessionFromOverview` clears `managedHome(false)` before the already-connected fast return so clicking a Local session from Overview while previously viewing a Managed session always switches back to Local chat.
- **React 18/19 & portal compliance**: All interactive primitives reuse `components/ui/*` (`Button`, `Badge`, `Tooltip` with `useWebShellPortalRoot()`), and any new ref-accepting wrapper uses `React.forwardRef`. Touch targets satisfy `44px` minimum height under `@media (pointer: coarse)`.

## Acceptance Criteria

1. In fusion mode (`managedAgentProvider` present), `SessionOverviewPanel` shows `All / Local / Managed` filter controls with accurate counts and combines Local + Managed counts in the status filter strip.
2. Managed sessions with pending permission requests or user questions (including child-agent actions) appear in the Managed pending queue with clear `Managed` provider identity, sanitized summary, and one-click `Respond` navigation that opens the owning Managed session.
3. Managed fleet rows display workspace label (never masquerading as a Local `cwd`), unified status, worktree/checkout git branch + state, sub-task/background-task counts by kind, expandable task preview, and active tool activity when available.
4. For corroborated imported local git workspaces in fusion mode, Managed rows surface read-only local git status (on shared checkout) and branch-matched read-only PR badges purely from already-loaded Local Daemon data with zero GitHub API calls, and reject ambiguous or mismatched repositories.
5. Pure Local Daemon mode (`managedAgentProvider === undefined`) renders identically to before with all existing `SessionOverviewPanel` tests green.
6. All new UI messages exist across all 5 locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) with parity tests passing and no simplified-only glyphs in `zh-TW`.
7. Diff obeys `ts-file-size-ratchet` limits, builds cleanly (`npm run build && npm run typecheck`), passes unit tests under Node 22, and passes real Chromium Playwright E2E verification with before/after visual evidence.
