/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type SessionOverviewViewMode = 'list' | 'cards';

export const OVERVIEW_VIEW_MODE_STORAGE_KEY =
  'qwen-web-shell-session-overview-view-mode';

export function readOverviewViewMode(): SessionOverviewViewMode {
  if (typeof window === 'undefined') return 'list';
  try {
    return window.localStorage.getItem(OVERVIEW_VIEW_MODE_STORAGE_KEY) ===
      'cards'
      ? 'cards'
      : 'list';
  } catch {
    return 'list';
  }
}

export function writeOverviewViewMode(mode: SessionOverviewViewMode): void {
  try {
    window.localStorage.setItem(OVERVIEW_VIEW_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}
