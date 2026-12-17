/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared session configuration used by Web Shell surfaces so pagination and
 * retention limits cannot drift between the main and split views.
 */
export const SESSION_LIST_PAGE_SIZE = 1000;
// Keep within parseSessionIdsBody's bound in packages/cli/src/serve/routes/session.ts,
// shared by the primary and workspace-qualified delete/archive routes.
export const SESSION_ARCHIVE_BATCH_SIZE = 100;
export const SIDEBAR_SESSION_PREVIEW_LIMIT = 5;
export const SIDEBAR_SESSION_EXPAND_STEP = 10;
export const SESSION_ORGANIZATION_FEATURE = 'session_organization';
export const SESSION_LIVE_STATE_FEATURE = 'workspace_session_live_state';
export const SESSION_LIVE_STATE_BATCH_FEATURE =
  'workspace_session_live_state_batch';
export const SESSION_TRANSCRIPT_PAGINATION_FEATURE =
  'session_transcript_pagination';
export const SESSION_TURN_NAVIGATION_FEATURE = 'session_turn_navigation';
export const SESSION_TIMELINE_MIN_VISIBLE_ENTRIES = 4;
export const SESSION_MONITOR_TOOL_CORRELATION_FEATURE =
  'session_monitor_tool_correlation';
export const SESSION_SIDE_TASK_FEATURE = 'session_side_task';
export const SESSION_SUB_SESSION_SEND_FEATURE = 'session_sub_session_send';
export const SESSION_SUB_SESSION_SEND_DAEMON_FEATURE =
  'session_sub_session_send_daemon';
export const WEB_SHELL_SESSION_SOURCE_TYPE = 'default';
// The daemon's sources for workspace sub-sessions; they act like the above.
const SUB_SESSION_SOURCE_TYPES = new Set(['sub_session', 'workspace_send']);
export function isSubSessionSourceType(sourceType: string | undefined) {
  return sourceType !== undefined && SUB_SESSION_SOURCE_TYPES.has(sourceType);
}
export function isWebShellSessionSource(sourceType: string | undefined) {
  return (
    sourceType === undefined ||
    sourceType === WEB_SHELL_SESSION_SOURCE_TYPE ||
    isSubSessionSourceType(sourceType)
  );
}
// Bound controller sessions of a persistent scheduled task. They stay outside
// the default catalog, so Split View reads them as their own source-scoped page.
export const SCHEDULED_TASK_SESSION_SOURCE_TYPE = 'scheduled_task';
export function isSplitViewSessionSource(sourceType: string | undefined) {
  return (
    sourceType === SCHEDULED_TASK_SESSION_SOURCE_TYPE ||
    isWebShellSessionSource(sourceType)
  );
}
export const WEB_SHELL_SIDE_TASK_SOURCE_TYPE = 'side_task';
export const WEB_SHELL_HISTORY_PAGE_SIZE = 100;
// Search and timeline jumps cover distant turns with fewer round trips.
export const WEB_SHELL_NAVIGATION_PAGE_SIZE = 200;
export const WEB_SHELL_TRANSCRIPT_RELOAD_BLOCKS = 500;
export const WEB_SHELL_TURN_INDEX_PAGE_SIZE = 200;
export const WEB_SHELL_TURN_INDEX_MAX_PAGES = 16;
export const WEB_SHELL_TURN_INDEX_MAX_BYTES = 4 * 1024 * 1024;
export const WEB_SHELL_HISTORICAL_MAX_PAGES = 5;
export const WEB_SHELL_HISTORICAL_MAX_BYTES = 16 * 1024 * 1024;
// Records from peer clients or voice are ordinary conversation content;
// other sources stay excluded as synthetic rows.
export const ORDINARY_RECAP_SOURCES: ReadonlySet<string> = new Set([
  'bridge-echo',
  'realtime_voice',
]);

/**
 * Upper bound on transcript blocks retained in memory per Web Shell session
 * (the main chat and each split pane). The daemon stays the authoritative
 * full-transcript source; this only caps the client's in-memory window.
 *
 * Intentionally equal to the provider's `DEFAULT_MAX_BLOCKS`; the equality is
 * enforced by `sessions.test.ts` (importing the constant here instead of the
 * provider would pull the browser UI barrel into every importer's module graph and
 * break the enumerative `daemon-react-sdk` mocks in component tests). Bounding
 * the window keeps very long sessions responsive: the per-dispatch reducer
 * cost (a full block-array copy) and the full-list message normalization turn
 * a burst of buffered SSE events — e.g. the stream catching up when the tab
 * returns from being hidden — into a long main-thread block on large
 * transcripts.
 */
export const WEB_SHELL_MAX_TRANSCRIPT_BLOCKS = 50_000;
