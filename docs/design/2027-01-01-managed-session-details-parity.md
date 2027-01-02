# Managed Session Details Popover & Menu Parity

**English** | [中文](2027-01-01-managed-session-details-parity.zh-CN.md)

## Problem

When Local Managed Agent (`qwen serve --managed`) renders Managed sessions alongside Local sessions in the Web Shell sidebar, the Managed session details popover and action menus expose significantly less information and fewer actions than Local sessions:

1. **Desktop hover popover (`ManagedSessionNavigationRow`)** passes only `{ sessionId, workspaceCwd, hasActivePrompt, prs }` into `SessionDetailsTooltip`, so PR links render but nothing refreshes them, and it omits the latest turn start time, waiting-for-approval/user-question/failed/retrying/background/unread states, queued prompt count, and child session count.
2. **Touch action sheet (`ManagedTouchActions`)** omits `SessionDetailsContent` completely and renders plain text items without icons.
3. **Desktop `⋮` menu (`ManagedSessionActions`)** omits **Details** (modal view of `SessionDetailsContent`) and **Copy link** (`?managed=1&managedSession=<id>`), lacks icons/group separators, and omits destructive styling on Delete.
4. **Archived Managed sessions (`ManagedArchivedSessions`)** do not wrap rows in `SessionDetailsTooltip`, leaving hover details unavailable for archived rows.

## Design Decisions

### 1. Java Control-Plane & OpenAPI Additive Fields (`packages/managed-agent-server`)

No database schema migrations are added. Archived timestamps reuse `updatedAt` when `lifecycleStatus === 'archived'`.

- **`WebShellTurn`** adds two optional nullable fields (`@JsonInclude(NON_NULL)`):
  - `retryCount`: positive current retry attempt (`consecutiveFailures`) when the turn is active (`ACCEPTED` / `RUNNING`), not recovery-blocked, and not action-parked (`HARNESS_ACTION_PARKED`). Using `consecutiveFailures` rather than cumulative `retryCount` ensures recovered turns that resumed streaming do not falsely display as retrying.
  - `retryAfter`: epoch ms next retry time while actively retrying, omitted once that moment has passed. Both sides of that comparison come from the database clock (`UNIX_TIMESTAMP`), because the column itself is written with it; a claimed retry keeps its elapsed `retry_after` until the harness accepts the turn, and action-parked turns (whose internal `retry_after` stores `wakeUntil`) never emit it.
  - Raw diagnostic `ma_turn.error_message` is intentionally not projected. The retry label also no longer embeds the public `errorCode`: it names the attempt only (`Retrying (#2)`), so an internal identifier such as `upstream_503` never enters the localized retry sentence. Other surfaces (the chat error banner, the fleet card) still show the turn's public code, so this is a retry-label rule, not a global copy policy.
  - No extra SQL for the counters: `findLatestTurns` reads `consecutive_failures, retry_after` directly from `ma_turn`. A page whose latest turns include a retrying turn reads the database clock once (`UNIX_TIMESTAMP`) so an elapsed retry time can be withheld; the read is page-level, never per row.
- **`WebShellSession`** adds three optional nullable fields (`@JsonInclude(NON_NULL)`), preserved by `withRecovery`, `withAttention`, `withWorktree`, `withPrs`, and `withSummaryMetrics`:
  - `queuedMessageCount`: count of `ma_user_message` rows with `state = 'queued'` for `ACTIVE` sessions (omitted when 0 or non-active).
  - `hasRunningBackgroundTasks`: `true` for `ACTIVE` sessions when `ma_session_record` has at least one `record_kind = 'DOMAIN'` row with `domain IN ('child_run', 'monitor_run')`, `task_kind IN ('background_shell', 'monitor', 'child_agent', 'workflow')`, and a `task_state` outside `('completed', 'failed', 'cancelled', 'recovery_blocked')`, so a future non-terminal state is counted by default (omitted when false or non-active).
  - `childSessionCount`: actor-scoped count of visible public child sessions (`session_kind = 'PUBLIC'`, `status NOT IN ('DELETED', 'IMPORTING')`, `deleted_at IS NULL`, `retired_at IS NULL`, enforcing `owner_only` against `actorId`, omitted when 0). The predicate deliberately mirrors child admission rather than the full session-list authorization clause; children inherit their parent's workspace binding and owner key, so a child the parent can see is visible to the same actor. A child with an independent workspace binding would make this a slight over-count, which is acceptable for a count badge and is recorded here rather than approximated silently.
- **Query Budget (O(1) per page)**: All three session summary metrics are fetched in a single batched `UNION ALL` SQL query (chunked by `SESSION_BATCH`) inside `AgentSessionQueries.findSessionSummaryMetrics`, backed by existing indexes (`idx_ma_user_message_pending`, `uk_ma_session_record_business_key`, `idx_ma_session_parent_child_run`). This adds exactly one constant query per `webShellSessions` call regardless of page size, and leaves public session listing untouched.
- **OpenAPI Contract**: Bump `info.version` one step past whatever `main` currently publishes (this branch merged `main` at `1.199.0` and publishes `1.200.0`), describe every new property (including the absent-value rules and the `consecutive_failures` source of `retryCount`), keep the total spec size strictly under 1 MiB, and regenerate `packages/web-shell/client/components/managed/generated/managed-agent-api.ts`.

### 2. Web Shell Mapping & Shared Parity (`packages/web-shell`)

- **Separate PR write suppression from read-only progress hiding (`SessionDetailsTooltip`)**: Add `disablePrActions?: boolean` on `SessionDetailsContent` / `SessionDetailsTooltip` so Managed surfaces disable local-daemon-only PR write actions (`Autofix`, `Watch` summary, `Merge`, `Update branch`) while keeping `SessionProgress` (latest turn start time and pending prompts) and inline `onRefreshPr` enabled, without relaxing `readOnly` for unauthorized local sessions. Local read-only rows keep exactly the content they rendered before: the watch summary is gated on `disablePrActions`, not on `readOnly`. The local PR console is separate: each Managed surface clears `PrConsoleOpenerContext` so no console entry point renders.

- **Preserve exact turn start time**: Add `lastTurnStartedAt?: number` on `ManagedAgentSessionSummary`, populated strictly from `activeTurn.submittedAt` (never falling back to `createdAt`) and preserved across live summary updates.
- **Zero-denominator retry formatting**: Update `retryStatus.compact` across all locales so `maxRetries === 0` (Managed turns without a single fixed denominator) formats cleanly without `/0`.
- **Closing a missing session’s details** depends on the server’s unfiltered session IDs. The dialog keeps its snapshot across list remounts. It closes after eight seconds of continuous absence from the active and archived lists once all pages have loaded successfully; while either list still has a page to load, absence is not proof, so the dialog stays open until the reader closes it or a reload returns the row. The lists are deliberately the only evidence: a terminal 4xx belongs to the selected session’s own read, not to a row whose details were opened from the menu, so treating one as proof would close the wrong dialog. Search results and cached detail rows cannot establish membership. Escape restores focus to the original trigger or replacement row in the same sidebar. If the session is missing, focus returns directly to that sidebar’s navigation container so a late 404 cannot remove the focused element.
- **Background tasks** keep a non-selected session in the batched list poll after its turn completes. Polling stops when the last task ends and the session has no other pending activity.
- **Single details mapping helper (`managed-session-details.ts`)**: Map `ManagedAgentSessionSummary` to `SessionDetailsContentProps` once so desktop hover tooltips, archived tooltips, desktop Details dialog, and touch action sheets stay identical in the fields it covers:
  - Maps `recencyAt` & `lastUserPromptAt` from `lastTurnStartedAt`, `createdAt`, `updatedAt`, `isArchived` + `archivedAt` (from `updatedAt`), `prs` + `onRefreshPr`, `isWaitingForPermission`, `isWaitingForUserQuestion`, `hasTurnError`, `retryStatus`, `pendingPromptCount` (`queuedMessageCount` plus the running turn, matching Local's admitted-but-unfinished count), `hasRunningBackgroundTasks`, `childSessionCount`, and `completedUnread`.
  - Worktree badge and prop assembly (`details`, `disablePrActions`, `variant`, `resetSignal`) remain per surface; all four pass the same values.
  - Delegates approval, user-input, active retry, and background-only status text to `SessionDetailsContent` (omitting `statusLabel` override in those states so Local and Managed share identical status priority and `· Background running` tags), while keeping explicit localized Managed phase labels (including `Failed` and `Completed`, where `hasTurnError` and `completedUnread` still drive the shared status dot) and avoiding Local's `0 clients` fallback.
  - Strictly aligns displayed sections with Local sessions without adding extra Managed-only metadata badges.
- **Completed-unread tracking (`use-managed-completed-unread.ts`)**: Mark a Managed session unread when it transitions from a running phase to `completed` while not selected; clear when it is selected, running again, archived, closed, or failed. A snapshot that simply omits the session (the Archived/Active filter clears the list) neither clears the marker nor drops the phase baseline it depends on, so a session that finishes after the filter switched is still flagged. The sidebar row renders the same unread dot as Local (the running ring wins while a turn runs), so completion is visible without hovering.
- **Same-timestamp catalog merges (`managed-sidebar-bridge.ts`)**: A list poll whose `updatedAt` ties the cached row is merged by `lastSequence`, and equal sequences fall back to a field merge that keeps the cached row as the base. The queued, background, child and PR fields are refreshed from the incoming row and removed when it stops reporting them (the absent-means-zero contract); `retryStatus` survives only while the merged row is still running; `lastTurnStartedAt` only moves forward. This keeps a slow poll from erasing newer metrics or PR state.
- **Menu & sheet parity**:
  - Desktop sidebar menus add **Details**, icons, group separators, and destructive Delete styling. The session header stays unchanged. Desktop and touch menus offer **Copy link** only in the Managed gateway or a standalone Managed app with navigation enabled. The link preserves the deployment base path and allowed `managedProvider`. Embedded and daemon-bound pages omit the action.
  - Touch `ManagedTouchActions`: embed `SessionDetailsContent` (`variant="sheet"`) inside `SidebarActionSheet.details` (keeping exporting/lifecycle notices) and supply icons for every action.
  - Archived rows (`ManagedArchivedSessions`): wrap rows in `SessionDetailsTooltip` using the same shared details mapper.

### 3. Explicit Non-Goals (Intentional Daemon-Only Boundaries)

Consistent with `managed-surface-decisions.ts`, daemon-local session organization and local-only PR write flows (`pin`, `group`, `move`, `branch`, `split`, PR merge/autofix/update-branch, `/goal`) are not fabricated on Managed sessions.

## Acceptance Criteria

1. Hovering an active Managed session displays latest turn start time, status dot/label parity (approval/question/retry/error/background/unread), queued prompt count, child session count, PR cards with inline refresh, worktree status, and Session ID copy.
2. Hovering an archived Managed session displays `SessionDetailsTooltip` with archived timestamp (`updatedAt`), PRs, latest turn start time, and Session ID copy.
3. The sidebar menu opens **Details** and shows icons, separators, and destructive Delete styling. Where the app handles `managedSession`, **Copy link** opens the correct session under the deployment base path.
4. Opening touch `⋮` sheet renders `SessionDetailsContent` above icon-labeled actions.
5. Java unit, contract, query-budget, and class-size-ratchet tests pass; OpenAPI spec remains under 1 MiB; Web Shell typecheck, lint, unit, and boundary tests pass.
