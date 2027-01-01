/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Which background notices a front end turns into model turns, and how fast.
 * The queue cap and eviction order are in `background-notification-queue.ts`.
 */

/**
 * Minimum interval between model turns led by an interim notice (#10818). A
 * monitor whose command prints on every poll emits one notice per line;
 * without a minimum interval each pulse starts its own turn and the session
 * never returns to idle. Terminal notices stay prompt.
 */
export const INTERIM_MONITOR_MIN_TURN_INTERVAL_MS = 10_000;

/** How long an interim notice still waits before it may start a turn. */
export function interimTurnWaitMs(
  lastInterimTurnAt: number,
  now = Date.now(),
): number {
  return Math.max(
    0,
    INTERIM_MONITOR_MIN_TURN_INTERVAL_MS - (now - lastInterimTurnAt),
  );
}

export type BackgroundNoticeSurface = 'tui' | 'acp';

export interface BackgroundNotice {
  /** The task is still running: a monitor pulse or an MCP Events notice. */
  interim: boolean;
  /** Set for the task of an MCP event subscription. */
  source?: { type: string };
}

export interface BackgroundNoticePolicy {
  /** The notice is queued for a turn at all. */
  deliver: boolean;
  /** A turn it leads waits out {@link INTERIM_MONITOR_MIN_TURN_INTERVAL_MS}. */
  gated: boolean;
  /** A newer notice of the same task replaces it while it is queued. */
  coalesce: boolean;
}

/**
 * The policy of one notice on one front end.
 *
 * - Terminal notices: delivered at once everywhere.
 * - MCP Events notices carry only a count, so a newer one makes a queued one
 *   obsolete. ACP turns each queued notice into a turn of its own and
 *   coalesces them; the TUI drains queued notices as one batch.
 * - Interim pulses of a `monitor` task: the TUI delivers them; ACP drops
 *   them, because it would start one turn per pulse.
 */
export function backgroundNoticePolicy(
  surface: BackgroundNoticeSurface,
  notice: BackgroundNotice,
): BackgroundNoticePolicy {
  if (!notice.interim) return { deliver: true, gated: false, coalesce: false };
  if (notice.source?.type === 'mcp_events') {
    return { deliver: true, gated: true, coalesce: surface === 'acp' };
  }
  return { deliver: surface === 'tui', gated: true, coalesce: false };
}
