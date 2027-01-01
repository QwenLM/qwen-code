# Managed Session Details Popover & Menu Parity

**English** | [中文](2027-01-01-managed-session-details-parity.zh-CN.md)

## Problem

When Local Managed Agent (`qwen serve --managed`) renders Managed sessions alongside Local sessions in the Web Shell sidebar, the Managed session details popover and action menus expose significantly less information and fewer actions than Local sessions:

1. **Desktop hover popover (`ManagedSessionNavigationRow`)** passes only `{ sessionId, workspaceCwd, hasActivePrompt }` into `SessionDetailsTooltip`, omitting the latest turn start time, linked pull requests (and inline refresh), waiting-for-approval/user-question/failed/retrying/background/unread states, queued prompt count, and child session count.
2. **Touch action sheet (`ManagedTouchActions`)** omits `SessionDetailsContent` completely and renders plain text items without icons.
3. **Desktop `⋮` menu (`ManagedSessionActions`)** omits **Details** (modal view of `SessionDetailsContent`) and **Copy link** (`?managed=1&managedSession=<id>`), lacks icons/group separators, and omits destructive styling on Delete.
4. **Archived Managed sessions (`ManagedArchivedSessions`)** do not wrap rows in `SessionDetailsTooltip`, leaving hover details unavailable for archived rows.

## Design Decisions

### 1. Java Control-Plane & OpenAPI Additive Fields (`packages/managed-agent-server`)

No database schema migrations are added. Archived timestamps reuse `updatedAt` when `lifecycleStatus === 'archived'`.

- **`WebShellTurn`** adds two optional nullable fields (`@JsonInclude(NON_NULL)`):
  - `retryCount`: positive current retry attempt (`consecutiveFailures`) when the turn is active (`ACCEPTED` / `RUNNING`), not recovery-blocked, and not action-parked (`HARNESS_ACTION_PARKED`). Using `consecutiveFailures` rather than cumulative `retryCount` ensures recovered turns that resumed streaming do not falsely display as retrying.
  - `retryAfter`: epoch ms next retry time while actively retrying (never emitted for action-parked turns whose internal `retry_after` stores `wakeUntil`).
  - Raw diagnostic `ma_turn.error_message` is intentionally not projected; clients rely on the existing bounded public `errorCode`.
  - Zero extra SQL queries: `findLatestTurns` reads `retry_count, consecutive_failures, retry_after` directly from `ma_turn`.
- **`WebShellSession`** adds three optional nullable fields (`@JsonInclude(NON_NULL)`), preserved by `withRecovery`, `withAttention`, `withWorktree`, `withPrs`, and `withSummaryMetrics`:
  - `queuedMessageCount`: count of `ma_user_message` rows with `state = 'queued'` for `ACTIVE` sessions (omitted when 0 or non-active).
  - `hasRunningBackgroundTasks`: `true` for `ACTIVE` sessions when `ma_session_record` has at least one `record_kind = 'DOMAIN'` row with `domain IN ('child_run', 'monitor_run')`, `task_kind IN ('background_shell', 'monitor', 'child_agent', 'workflow')`, and `task_state IN ('pending', 'running', 'waiting', 'degraded')` (omitted when false or non-active).
  - `childSessionCount`: actor-scoped count of visible public child sessions (`session_kind = 'PUBLIC'`, `status NOT IN ('DELETED', 'IMPORTING')`, `deleted_at IS NULL`, `retired_at IS NULL`, enforcing `owner_only` against `actorId`, omitted when 0).
- **Query Budget (O(1) per page)**: All three session summary metrics are fetched in a single batched `UNION ALL` SQL query (chunked by `SESSION_BATCH`) inside `AgentSessionQueries.findSessionSummaryMetrics`, backed by existing indexes (`idx_ma_user_message_pending`, `uk_ma_session_record_business_key`, `idx_ma_session_parent_child_run`). This adds exactly one constant query per `webShellSessions` call regardless of page size, and leaves public session listing untouched.
- **OpenAPI Contract**: Bump `info.version` (`1.197.0` → `1.198.0`), add concise property definitions to `WebShellTurn` and `WebShellSession` keeping total spec size strictly under 1 MiB, and regenerate `packages/web-shell/client/components/managed/generated/managed-agent-api.ts`.

### 2. Web Shell Mapping & Shared Parity (`packages/web-shell`)

- **Separate PR write suppression from read-only progress hiding (`SessionDetailsTooltip`)**: Add `disablePrActions?: boolean` on `SessionDetailsContent` / `SessionDetailsTooltip` so Managed surfaces disable local-daemon-only PR write actions (`Autofix`, `Watch`, `Merge`, `Update branch`, local PR console) while keeping `SessionProgress` (latest turn start time and queued prompts) and inline `onRefreshPr` enabled, without relaxing `readOnly` for unauthorized local sessions.

- **Preserve exact turn start time**: Add `lastTurnStartedAt?: number` on `ManagedAgentSessionSummary`, populated strictly from `activeTurn.submittedAt` (never falling back to `createdAt`) and preserved across live summary updates.
- **Zero-denominator retry formatting**: Update `retryStatus.compact` across all locales so `maxRetries === 0` (Managed turns without a single fixed denominator) formats cleanly without `/0`.
- **Single details mapping helper (`managed-session-details.ts`)**: Map `ManagedAgentSessionSummary` to `SessionDetailsContentProps` once so desktop hover tooltips, archived tooltips, desktop Details dialog, and touch action sheets stay strictly identical:
  - Maps `recencyAt` & `lastUserPromptAt` from `lastTurnStartedAt`, `createdAt`, `updatedAt`, `isArchived` + `archivedAt` (from `updatedAt`), `prs` + `onRefreshPr`, `isWaitingForPermission`, `isWaitingForUserQuestion`, `hasTurnError`, `retryStatus`, `pendingPromptCount`, `hasRunningBackgroundTasks`, `childSessionCount`, `completedUnread`, and `ManagedWorktreeStatus`.
  - Delegates approval, user-input, active retry, and background-only status text to `SessionDetailsContent` (omitting `statusLabel` override in those states so Local and Managed share identical status priority and `· Background running` tags), while keeping explicit localized Managed phase labels (including `Failed` and `Completed`, where `hasTurnError` and `completedUnread` still drive the shared status dot) and avoiding Local's `0 clients` fallback.
  - Strictly aligns displayed sections with Local sessions without adding extra Managed-only metadata badges.
- **Completed-unread tracking (`use-managed-completed-unread.ts`)**: Mark a Managed session unread when it transitions from a running phase to `completed` while not selected; clear when selected, restarted, archived, or removed.
- **Menu & sheet parity**:
  - Desktop `ManagedSessionActions`: add **Details** (opens `ManagedSessionDetailsDialog` embedding `SessionDetailsContent`) and **Copy link** (`?managed=1&managedSession=<id>`), add lucide icons, section separators, and destructive Delete styling.
  - Touch `ManagedTouchActions`: embed `SessionDetailsContent` (`variant="sheet"`) inside `SidebarActionSheet.details` (keeping exporting/lifecycle notices) and supply icons for every action.
  - Archived rows (`ManagedArchivedSessions`): wrap rows in `SessionDetailsTooltip` using the same shared details mapper.

### 3. Explicit Non-Goals (Intentional Daemon-Only Boundaries)

Consistent with `managed-surface-decisions.ts`, daemon-local session organization and local-only PR write flows (`pin`, `group`, `move`, `branch`, `split`, PR merge/autofix/update-branch, `/goal`) are not fabricated on Managed sessions.

## Acceptance Criteria

1. Hovering an active Managed session displays latest turn start time, status dot/label parity (approval/question/retry/error/background/unread), queued prompt count, child session count, PR cards with inline refresh, worktree status, and Session ID copy.
2. Hovering an archived Managed session displays `SessionDetailsTooltip` with archived timestamp (`updatedAt`), PRs, latest turn start time, and Session ID copy.
3. Opening desktop `⋮` menu shows **Details** (opening the details modal) and **Copy link** (copying `?managed=1&managedSession=<id>`), with icons, separators, and destructive Delete styling.
4. Opening touch `⋮` sheet renders `SessionDetailsContent` above icon-labeled actions.
5. Java unit, contract, query-budget, and class-size-ratchet tests pass; OpenAPI spec remains under 1 MiB; Web Shell typecheck, lint, unit, and boundary tests pass.
