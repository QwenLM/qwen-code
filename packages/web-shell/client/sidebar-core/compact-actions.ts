/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Header actions collapse once the sidebar layout is narrow enough; before
 * the layout reports a width the mobile viewport flag decides.
 */
export function resolveHeaderCompactActions(
  sidebarLayoutWidth: number | undefined,
  isNarrowMobileViewport: boolean,
): boolean {
  return sidebarLayoutWidth === undefined
    ? isNarrowMobileViewport
    : sidebarLayoutWidth <= 459;
}
