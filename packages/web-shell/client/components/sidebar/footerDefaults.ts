/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isDesktopShell } from '../../utils/externalOpen';
import { isDesktopMacPlatform, isMobilePlatform } from '../../utils/platform';
import type { WebShellSidebarFooterItem } from './WebShellSidebar';

export const DEFAULT_FOOTER_ITEMS: readonly WebShellSidebarFooterItem[] = [
  'settings',
  'update',
  'version',
  'theme',
  'sessionsOverview',
  'splitView',
  'daemonStatus',
  'localFiles',
  'desktopRelay',
  'collapse',
];

// The desktop shell always spawns its own loopback daemon, whose regular tools
// already reach the local disk and desktop, so neither bridge has anything to
// add there — and on WebKit webviews the local-files one could only ever render
// a dead entry. An explicit `footer.items` still wins, so both stay reachable.
export const DESKTOP_DEFAULT_FOOTER_ITEMS: readonly WebShellSidebarFooterItem[] =
  DEFAULT_FOOTER_ITEMS.filter(
    (item) => item !== 'localFiles' && item !== 'desktopRelay',
  );

/**
 * Platform-filtered footer list. The standalone shell uses the full default;
 * embedded hosts pass their intentionally smaller fallback so normalization
 * never opts them into entries they did not request. An explicit `footer.items`
 * bypasses this resolver entirely.
 */
export function resolveDefaultFooterItems(
  items: readonly WebShellSidebarFooterItem[] = DEFAULT_FOOTER_ITEMS,
): readonly WebShellSidebarFooterItem[] {
  const desktopShell = isDesktopShell();
  const mobile = isMobilePlatform();
  const desktopMac = isDesktopMacPlatform();
  return items.filter(
    (item) =>
      !(desktopShell && (item === 'localFiles' || item === 'desktopRelay')) &&
      !(item === 'localFiles' && mobile) &&
      !(item === 'desktopRelay' && !desktopMac),
  );
}
