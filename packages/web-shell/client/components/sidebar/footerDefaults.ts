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
 * Platform-aware default footer list, shared by the sidebar fallback and the
 * standalone shell so the deployed app and an embedded host agree. The desktop
 * shell hides both bridges; a phone hides both (no File System Access picker, no
 * macOS relay); a non-mac desktop hides only the relay, whose installer is
 * darwin-only. An explicit `footer.items` from a host bypasses this entirely.
 */
export function resolveDefaultFooterItems(): readonly WebShellSidebarFooterItem[] {
  if (isDesktopShell()) return DESKTOP_DEFAULT_FOOTER_ITEMS;
  const mobile = isMobilePlatform();
  const desktopMac = isDesktopMacPlatform();
  return DEFAULT_FOOTER_ITEMS.filter(
    (item) =>
      !(item === 'localFiles' && mobile) &&
      !(item === 'desktopRelay' && !desktopMac),
  );
}
