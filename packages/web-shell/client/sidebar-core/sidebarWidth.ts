/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { writeUiPreference } from '../config/desktop-ui-preferences';

export const SIDEBAR_WIDTH_STORAGE_KEY = 'qwen-code-web-shell-sidebar-width';
export const SIDEBAR_DEFAULT_WIDTH = 300;
export const SIDEBAR_RAIL_WIDTH = 56;
export const SIDEBAR_MIN_WIDTH = 220;
export const SIDEBAR_MAX_WIDTH = 420;
export const SIDEBAR_MAX_WIDTH_WINDOW_RATIO = 0.5;
export const SIDEBAR_FOOTER_COMPACT_WIDTH = 344;
export const SIDEBAR_DRAG_VISUAL_MIN_WIDTH = 200;
export const SIDEBAR_COLLAPSE_DRAG_THRESHOLD = 56;
export const SIDEBAR_COLLAPSE_DRAG_WIDTH =
  SIDEBAR_DRAG_VISUAL_MIN_WIDTH - SIDEBAR_COLLAPSE_DRAG_THRESHOLD;

export function getSidebarMaxWidth(): number {
  if (typeof window === 'undefined') return SIDEBAR_MAX_WIDTH;
  return Math.max(
    SIDEBAR_MAX_WIDTH,
    Math.floor(window.innerWidth * SIDEBAR_MAX_WIDTH_WINDOW_RATIO),
  );
}

export function clampSidebarWidth(width: number, minWidth: number): number {
  return Math.min(getSidebarMaxWidth(), Math.max(minWidth, width));
}

// The sidebar never renders wider than half its container (the CSS width
// cap), so the drag paths clamp to the container-aware cap: persisting a width
// beyond it would store a value the user never saw. The stored preference
// keeps the window-derived cap (`clampSidebarWidth`), so a temporarily narrow
// host cannot shrink it.
export function getSidebarDragMaxWidth(containerWidth?: number): number {
  const windowMax = getSidebarMaxWidth();
  if (typeof window === 'undefined') return windowMax;
  return Math.min(
    windowMax,
    Math.floor(
      Math.min(window.innerWidth, containerWidth ?? window.innerWidth) / 2,
    ),
  );
}

export function clampSidebarVisualWidth(
  width: number,
  minWidth: number,
  containerWidth?: number,
): number {
  return Math.min(
    getSidebarDragMaxWidth(containerWidth),
    Math.max(minWidth, width),
  );
}

export function readSidebarWidth(
  defaultWidth: number,
  minWidth: number,
): number {
  if (typeof window === 'undefined') return defaultWidth;
  try {
    const raw = window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
    const width = raw ? Number(raw) : defaultWidth;
    return Number.isFinite(width)
      ? clampSidebarWidth(width, minWidth)
      : defaultWidth;
  } catch {
    return defaultWidth;
  }
}

export function writeSidebarWidth(width: number): void {
  try {
    writeUiPreference(SIDEBAR_WIDTH_STORAGE_KEY, String(width));
  } catch {
    // localStorage can be unavailable in private or embedded contexts.
  }
}
