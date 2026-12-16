# Web Shell Fleet Parity for Managed Agent Sessions

[English](2026-12-15-managed-webshell-fleet-parity.md) | [简体中文](2026-12-15-managed-webshell-fleet-parity.zh-CN.md)

## Status

Implemented (Slice P3-2, 2026-12-15). Landed in [#20611](https://github.com/QwenLM/qwen-code/pull/20611).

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
| `POST /api/agent/web-shell/v1/workspaces/query`             | `provider.workspaceBinding.list`                                            | Workspace `displayName`, `defaultCwdRelative`, and `canImportLocalDirectory` capability (folded across pages; seeded from host catalog when already loaded)                  |
| `POST /api/agent/web-shell/v1/actions/query`                | `provider.actions.listPending(sessionId, { includeChildren: true })`        | Pending permission approvals and user questions for every active session and its child agents                                                                                |
| `POST /api/agent/web-shell/v1/tasks/query`                  | `provider.tasks.list(sessionId, { limit: 50 })`                             | Sub-tasks and background tasks (`child_agent`, `background_shell`, `monitor`, `workflow`, `automation_run`, `channel_delivery`) plus server-authoritative `activeChildCount` |
| `POST /api/agent/web-shell/v1/session-activity/query`       | `provider.diagnostics.listActivity(sessionId, { kind: 'tools', limit: 5 })` | Running tool activity summary for currently running Managed sessions when `capabilities.diagnostics` is true                                                                 |
| `POST /api/agent/web-shell/v1/workspaces/worktrees/query`   | `provider.sessionWorktrees.list(workspaceId)`                               | Reconciles per-workspace session worktrees (deduplicated per unique workspace)                                                                                               |
| `POST /api/agent/web-shell/v1/workspaces/worktrees/options` | `provider.sessionWorktrees.options({ workspaceId, cwdRelative })`           | Read-only checkout `currentBranch`, `baseCommit`, and `branches` list (deduplicated per unique `(workspaceId, cwdRelative)` pair)                                            |

## Architecture & Design Decisions

### 1. Unified Fleet Model with Strict Provider Identity Isolation

`managed-fleet-adapter.ts` normalizes Managed sessions into `ManagedFleetSessionItem` and pending actions into `ManagedFleetPendingItem`:

- Every Managed item carries `provider: 'managed'`, rendered with a clear `Managed` / `托管` badge (`data-web-shell-fleet-provider="managed"`).
- Managed sessions display their Managed `workspaceLabel` (and non-`.` `cwdRelative`) and **never** fabricate or copy a Local Daemon `cwd` into session identity, workspace filters, or Local Daemon mutation targets.
- Unified status derivation (`deriveManagedFleetStatus`):
  1. Any pending permission action (`kind !== 'question'`) → `needsApproval`
  2. Any pending user question (`kind === 'question'`) → `askUserQuestion`
  3. `session.phase === 'failed'` or `session.recovery?.state === 'operator_required'` → `error`
  4. `isManagedSessionRunning(session.phase)`, `tasks.activeTotal > 0`, or an in-progress recovery state (`recovering`, `awaiting_evidence`, `cleanup_pending`) → `running`
  5. `tasks.failedCount > 0` or `session.failure !== undefined` → `error`
  6. `recovery?.nextTurnAllowed === false` → `error`
  7. Otherwise → `idle`
- Status filter semantics match the derived row status: `Error` and `Running` match `item.status` only (like the Local Daemon filters), so tab counts and row badges agree and `attention` stays a superset of `error`; `Idle` additionally requires known, untruncated task data.
- **Child-agent action routing**: Because `ManagedSessionsPage` loads child approvals via `useManagedActions(..., includeChildren: true)` on the owning parent session, each `ManagedFleetPendingItem` keeps both `actionSessionId` and `ownerSessionId` (plus `isChildSession`). Clicking `Respond` opens `ownerSessionId` in `ManagedSessionsPage` so the operator lands directly on the interactive approval/question prompt. When the same action ID is reported by both a parent (`includeChildren`) and a listed child session, the action is attributed once to the direct owning session (`actionSessionId`) when it is listed, otherwise to the parent, keeping row status, attention counts, and the queue consistent.
- Pending actions with `expiresAt <= now` are dropped before normalization (matching the session UI's expiry predicate), so expired approvals never inflate attention counts or block Idle status.
- Recovery verdicts are carried on the item (`state`, `reasonCode`, `nextTurnAllowed`) and rendered as a localized pill using the session recovery vocabulary; `failureMessage` continues to mean an actual `failure`.
- All externally sourced strings (`toolName`, `inputPreview`, question prompt, worktree branch, failure message) are sanitized with `sanitizeControlChars` before display. Permission preview summaries extract only recognized fields (`command`, `file_path`, `path`, `url`, `query`, `description`) from valid or truncated JSON and never echo the raw envelope.

### 2. Bounded Fan-Out & Graceful Partial Degradation

To stay responsive with 50+ concurrent sessions:

- Active sessions are capped at `MAX_MANAGED_FLEET_SESSIONS = 50` per page; a `nextCursor` renders a truncated notice.
- Pending approvals/questions are fetched for **every** active session (bounded by `MANAGED_FLEET_CONCURRENCY = 4`) so blocked turns past the task cap are still surfaced. Tasks and running-only `session-activity` are capped at `MAX_ENRICHED_MANAGED_SESSIONS = 24` per refresh (prioritizing running sessions, then most recently updated active sessions). Sessions outside the task cap carry `tasksUnknown`, are excluded from the Idle filter, and trigger an unenriched notice (`unenrichedSessionIds`).
- Task pages that report `hasMore` (or a `nextCursor`) set `tasks.hasMore`, render a localized truncated-tasks pill, and are excluded from the `Idle` filter so later pages cannot hide active or failed tasks.
- `/workspaces/query` is folded across pages (`MAX_WORKSPACE_PAGES = 10`); an incomplete or truncated workspace set fails closed for shared-local matching and reports a `workspaces` partial warning. `/workspaces/worktrees/options` is queried once per referenced `(workspaceId, cwdRelative)` pair, while `/workspaces/worktrees/query` is deduplicated per workspace. Pre-match local git probing only runs for workspaces whose options are present and `supported`.
- Any optional endpoint failure (including `localGit`) records a stable token (`workspaces`, `worktrees`, `actions`, `tasks`, `activity`, `localGit`) in `partialWarnings`; the UI maps each token to a localized label instead of echoing raw tokens.
- Poll ticks do not start while a refresh is in flight (an in-flight refresh is only aborted by an explicit refresh). The manual Refresh button refreshes Local and Managed; Local-originated mutations (`reloadData`) remain Local-only so a slow Managed refresh never blocks a Local row action. The loading placeholder only appears before the first successful snapshot. Switching to a different Managed provider clears the previous provider's snapshot and error and re-enters loading before the new provider's first fetch.

### 3. Safe Shared Local Git Workspace & Zero-Polling Read-Only PR Signals (Fusion Mode)

Managed server contracts intentionally redact host `localPath` from workspace summaries. To avoid unsafe path guesses and avoid **any** extra GitHub API polling:

1. **Native Managed git signal (always available)**:
   - Session worktree (`session.worktree` or reconciled from `/workspaces/worktrees/query`) provides `branch`, `baseCommit`, and `worktreeState`.
   - Non-worktree sessions fall back to the session's `(workspaceId, cwdRelative)` `currentBranch` and `baseCommit` from `/workspaces/worktrees/options`.
2. **Corroborated fusion-mode shared local workspace match (fail-closed, read-only)**:
   - Enabled only when `canImportLocalDirectory === true`, the Managed workspace set is complete, and both sides have a unique, unambiguous exact `displayName` match to a trusted Local Daemon workspace.
   - Requires supported Managed worktree options with a branch and local read-only `workspaceGit({ wait: false })` (pure local git, zero GitHub API) whose branch is corroborated by the Managed branch set (`currentBranch === localGit.branch` or `branches.includes(localGit.branch)`). Missing options, `supported === false`, unresolved local git, or truncated workspace pagination all fail closed.
   - A local git read failure records a `localGit` partial warning; the hook keeps the failure sticky internally so local-state changes do not re-probe every cwd — only an explicit refresh or a workspace-list change retries. The probe also honors the refresh `AbortSignal`, so a superseded refresh cancels a stalled probe immediately instead of waiting for it to settle.
   - When corroborated and the Managed session runs on the same checkout (not an isolated session worktree), displays read-only local git counts (`staged + unstaged + untracked + conflicted` dirty count, `ahead`, `behind`) attributed to the shared workspace label. Isolated session worktrees keep their own branch and never inherit the main checkout's dirty count.
3. **Zero-polling read-only PR reuse**:
   - Never calls `workspaceGitHubPullRequests`, `workspaceGitHubResolvePullRequest`, or any GitHub API endpoint for Managed rows.
   - Matches each already-loaded Local Daemon `DaemonSessionPrInfo` by its own `headRefName` (falling back to the Local session's `gitBranch`) against the Managed session's exact non-default branch (excluding `main`, `master`, `develop`, `dev`, `trunk`, `HEAD`), deduplicates by URL/number, and renders the existing read-only `SessionPrBadge` without a Managed `sessionId` so no forked acknowledgement state is created.

### 4. Minimal Wiring & UI Contracts

- **Provider filter bar (`All / Local / Managed`)**: Rendered only when `managedAgentProvider` is provided, leaving pure Local Daemon deployments completely unchanged. Switching to `Managed` clears Local table row selection so hidden Local rows are never targeted by bulk actions, hides the Local workspace funnel and Local load-failure notice, and leaves `excludedWorkspaceCwds` intact for when the user returns to `All` / `Local`.
- **Unified attention counts**: Status filter badges (`All`, `Needs attention`, `Running`, `Idle`, ...) reflect the active provider scope (`Local`, `Managed`, or sum when `All`), and `attention` includes error rows. Managed `Error` and `Running` tabs follow the derived status exactly (like Local), so tab counts and row badges cannot disagree.
- **Section states**: A load error with no sessions renders only the error notice and Retry button (never both error and empty); loading, empty, no-matches, partial warnings, unenriched notes, and truncated notices are distinct states.
- **Task drawer**: Toggle and expand/drawer derive from `tasks.total` rather than the 6-item preview slice; overflow renders a localized “+N more tasks” row; child-agent task rows offer a “View child” action that opens the child session; settled tasks never show “Stopping”; automation and channel-delivery tasks keep distinct kind pills/keys consistent with `managed.tasks.kind.*`; task pages with `hasMore` render a localized truncated-tasks pill; `paused`/`pausing` and any future unknown task state render localized labels, with unknown states falling back to a generic label instead of the raw server token.
- **Accessibility & touch**: The Managed tab's attention number carries a visually hidden localized label; pending Respond buttons and row actions include the session title in their accessible name with the visible label as prefix. All ref-accepting wrappers use `React.forwardRef`; shared pill/notice/empty/spinner/touch-control CSS is reused from `SessionOverviewPanel.module.css`; touch targets satisfy `44px` minimum height under `@media (pointer: coarse)`.
- **Local exit safety in `App.tsx`**: `handleOpenSessionFromOverview` clears `managedHome(false)` before the already-connected fast return so clicking a Local session from Overview while previously viewing a Managed session always switches back to Local chat.
- **Pluralization & locale parity**: Every fleet count entry is localized across all 5 locales; Russian counters use `ruPlural` and established `managed.tasks.kind.*` vocabulary, Arabic counters use `arPlural` with all six CLDR forms around established kind labels, and the Russian queue header says approvals-and-questions.

## Acceptance Criteria

1. In fusion mode (`managedAgentProvider` present), `SessionOverviewPanel` shows `All / Local / Managed` filter controls with accurate counts and combines Local + Managed counts in the status filter strip; pure Local Daemon mode renders identically to before.
2. Managed sessions with pending permission requests or user questions (including child-agent actions) appear in the Managed pending queue with clear `Managed` provider identity, sanitized summary, expiry filtering, duplicate-action dedupe, and one-click `Respond` navigation that opens a session able to show the prompt; sessions past the 24 task-enrichment cap still surface every pending action.
3. Managed fleet rows display workspace label (never masquerading as a Local `cwd`), unified status (including error in attention and recovery states), worktree/checkout git branch + state, sub-task/background-task counts by kind (including automation and channel delivery), expandable task preview with overflow count, child-session navigation, and active tool activity when available; un-enriched rows show a tasks-unknown marker, are excluded from Idle, and trigger the enrichment notice; task pages with `hasMore` show a truncated-tasks marker and are excluded from Idle; a 50-session page cap renders a truncated notice.
4. For corroborated imported local git workspaces in fusion mode, Managed rows surface read-only local git status (on shared checkout, attributed to the workspace label) and branch-matched read-only PR badges purely from already-loaded Local Daemon data (per-PR `headRefName` match, zero GitHub API calls), and fail closed on ambiguous names, mismatched branches, unsupported options, unreadable local git, or truncated workspace listings; local git failures report `localGit`, do not re-probe on local-state changes until explicit refresh, and an explicit refresh cancels a stalled probe through its `AbortSignal`.
5. Polling skips ticks while a refresh is in flight, retains the last snapshot across transient errors, does not re-raise loading on settled empty fleets, and manual Refresh updates both Local and Managed without blocking Local row mutations on a slow Managed refresh. Switching Managed provider identity clears the previous snapshot and error before the new provider loads.
6. UI states, accessibility names, shared CSS reuse, and touch sizing follow the contracts above; a load error with no sessions renders only the error notice plus Retry.
7. All new and changed UI messages exist across all 5 locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) with key parity tests, CLDR/ru plural assertions, and no simplified-only glyphs in `zh-TW`.
8. Diff obeys `ts-file-size-ratchet` limits, builds cleanly (`npm run build && npm run typecheck`), passes unit tests under Node 22, and passes real Chromium Playwright E2E verification (`@smoke`, zero unmatched Managed API paths, zero GitHub API calls) with before/after visual evidence.
