/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  getSessionIdentity,
  isLiveVoiceCard,
  type OverviewDisplayRow,
  type SessionCard,
} from './overview-model';

export const OVERVIEW_SIDE_PANEL_STORAGE_KEY =
  'qwen-web-shell-session-overview-side-panel';
export const OVERVIEW_SPLIT_RATIO_STORAGE_KEY =
  'qwen-web-shell-session-overview-split-ratio';

export const OVERVIEW_SIDE_BY_SIDE_MIN_WIDTH = 960;
export const OVERVIEW_LEFT_MIN_WIDTH = 320;
export const OVERVIEW_RIGHT_MIN_WIDTH = 420;
export const OVERVIEW_DEFAULT_SPLIT_RATIO = 0.42;
export const OVERVIEW_MIN_SPLIT_RATIO = 0.3;
export const OVERVIEW_MAX_SPLIT_RATIO = 0.65;
export const OVERVIEW_COMPACT_COLUMN_VISIBILITY: Record<string, boolean> = {
  status: false,
  updatedAt: false,
  actions: false,
};
export const OVERVIEW_FULL_COLUMN_VISIBILITY: Record<string, boolean> = {};

export function readOverviewSidePanelPreference(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    const stored = window.localStorage.getItem(OVERVIEW_SIDE_PANEL_STORAGE_KEY);
    if (stored === '0') return false;
    if (stored === '1') return true;
    return true;
  } catch {
    return true;
  }
}

export function writeOverviewSidePanelPreference(enabled: boolean): void {
  try {
    window.localStorage.setItem(
      OVERVIEW_SIDE_PANEL_STORAGE_KEY,
      enabled ? '1' : '0',
    );
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

export function clampOverviewSplitRatio(
  ratio: number,
  containerWidth?: number,
): number {
  let minRatio = OVERVIEW_MIN_SPLIT_RATIO;
  let maxRatio = OVERVIEW_MAX_SPLIT_RATIO;
  if (
    containerWidth !== undefined &&
    Number.isFinite(containerWidth) &&
    containerWidth > 0
  ) {
    minRatio = Math.max(minRatio, OVERVIEW_LEFT_MIN_WIDTH / containerWidth);
    maxRatio = Math.min(
      maxRatio,
      (containerWidth - OVERVIEW_RIGHT_MIN_WIDTH) / containerWidth,
    );
    if (minRatio > maxRatio) {
      return OVERVIEW_DEFAULT_SPLIT_RATIO;
    }
  }
  if (!Number.isFinite(ratio)) return OVERVIEW_DEFAULT_SPLIT_RATIO;
  return Math.min(maxRatio, Math.max(minRatio, ratio));
}

export function readOverviewSplitRatio(): number {
  if (typeof window === 'undefined') return OVERVIEW_DEFAULT_SPLIT_RATIO;
  try {
    const raw = window.localStorage.getItem(OVERVIEW_SPLIT_RATIO_STORAGE_KEY);
    if (!raw) return OVERVIEW_DEFAULT_SPLIT_RATIO;
    const parsed = Number.parseFloat(raw);
    return clampOverviewSplitRatio(parsed);
  } catch {
    return OVERVIEW_DEFAULT_SPLIT_RATIO;
  }
}

export function writeOverviewSplitRatio(ratio: number): void {
  try {
    window.localStorage.setItem(
      OVERVIEW_SPLIT_RATIO_STORAGE_KEY,
      clampOverviewSplitRatio(ratio).toFixed(4),
    );
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

/**
 * Only non-voice sessions with an active workspace/standalone backing can be
 * mounted directly inside the side ChatPane. Live voice sessions use their own
 * dedicated surface and removed worktrees require explicit recovery first.
 */
export function canOpenCardInSidePane(
  card: Pick<SessionCard, 'sourceType' | 'sourceId' | 'worktree'>,
): boolean {
  if (isLiveVoiceCard(card)) return false;
  if (card.worktree?.worktreeRemoved !== undefined) return false;
  return true;
}

export interface OverviewSideSessionQueueAnchor {
  /** Identity (`getSessionIdentity`) of the session this anchor was recorded for. */
  identity: string;
  /** Navigable session identities before the active session, nearest first (e.g. `[B, A]`). */
  precedingIds: readonly string[];
  /** Navigable session identities after the active session, nearest first (e.g. `[D, E]`). */
  followingIds: readonly string[];
}

export interface OverviewSideSessionNavigation {
  /** 1-based index of the active session in the navigable queue, or null if filtered out. */
  position: number | null;
  total: number;
  previous: SessionCard | null;
  next: SessionCard | null;
  /**
   * True when an active session is open (`activeIdentity !== null`) but no
   * longer appears in the current navigable queue.
   */
  departed: boolean;
}

/**
 * Captures the ordered navigable neighbors around `activeIdentity` while it is
 * present in `displayRows`, so queue navigation can continue from where the
 * session sat if it later leaves the filtered list.
 */
export function buildSideSessionQueueAnchor(
  displayRows: readonly OverviewDisplayRow[],
  activeIdentity: string | null,
): OverviewSideSessionQueueAnchor | null {
  if (!activeIdentity) return null;
  const navigable = displayRows
    .map((row) => row.card)
    .filter((card) => canOpenCardInSidePane(card));
  const index = navigable.findIndex(
    (card) => getSessionIdentity(card) === activeIdentity,
  );
  if (index === -1) return null;
  return {
    identity: activeIdentity,
    precedingIds: navigable
      .slice(0, index)
      .reverse()
      .map((card) => getSessionIdentity(card)),
    followingIds: navigable
      .slice(index + 1)
      .map((card) => getSessionIdentity(card)),
  };
}

/**
 * Resolves queue navigation across currently displayed overview rows.
 *
 * - When `activeIdentity` is null, returns `departed: false` with no neighbors.
 * - When `activeIdentity` is present in `navigable`, returns its 1-based
 *   position and immediate neighbors (`departed: false`). New rows inserted
 *   elsewhere shift `position` without jumping away from the open session.
 * - When `activeIdentity` is absent from `navigable` (`departed: true`):
 *   - If `total === 0`, returns `previous: null`, `next: null` so the pane can
 *     show a non-blocking queue-complete notice without closing itself.
 *   - If `anchor` matches `activeIdentity`, `next` resolves to the first
 *     surviving item in `anchor.followingIds` and `previous` to the first
 *     surviving item in `anchor.precedingIds`.
 *   - If no following item survives (for example the tail item departed or no
 *     matching anchor was supplied), `next` falls back to the first remaining
 *     navigable card distinct from `previous`, or `navigable[0]` when only that
 *     single card remains, so clicking Next always reaches remaining backlog.
 */
export function resolveSideSessionNavigation(
  displayRows: readonly OverviewDisplayRow[],
  activeIdentity: string | null,
  anchor?: OverviewSideSessionQueueAnchor | null,
): OverviewSideSessionNavigation {
  const navigable = displayRows
    .map((row) => row.card)
    .filter((card) => canOpenCardInSidePane(card));
  const total = navigable.length;
  if (!activeIdentity) {
    return {
      position: null,
      total,
      previous: null,
      next: null,
      departed: false,
    };
  }
  const index = navigable.findIndex(
    (card) => getSessionIdentity(card) === activeIdentity,
  );
  if (index !== -1) {
    return {
      position: index + 1,
      total,
      previous: index > 0 ? (navigable[index - 1] ?? null) : null,
      next: index + 1 < total ? (navigable[index + 1] ?? null) : null,
      departed: false,
    };
  }
  if (total === 0) {
    return {
      position: null,
      total: 0,
      previous: null,
      next: null,
      departed: true,
    };
  }

  const matchingAnchor = anchor?.identity === activeIdentity ? anchor : null;
  let previous: SessionCard | null = null;
  let next: SessionCard | null = null;

  if (matchingAnchor) {
    const byIdentity = new Map(
      navigable.map((card) => [getSessionIdentity(card), card]),
    );
    for (const id of matchingAnchor.precedingIds) {
      const match = byIdentity.get(id);
      if (match) {
        previous = match;
        break;
      }
    }
    for (const id of matchingAnchor.followingIds) {
      const match = byIdentity.get(id);
      if (match) {
        next = match;
        break;
      }
    }
  }

  if (!next) {
    next = navigable.find((card) => card !== previous) ?? navigable[0] ?? null;
  }

  return {
    position: null,
    total,
    previous,
    next,
    departed: true,
  };
}
