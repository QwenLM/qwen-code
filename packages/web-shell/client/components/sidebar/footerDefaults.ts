/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isDesktopShell } from '../../utils/externalOpen';
import { isDesktopMacPlatform, isMobilePlatform } from '../../utils/platform';

// Defined here rather than in WebShellSidebar so the dependency runs strictly
// component → helper; a back-edge would make the module graph cyclic and the
// first value import would give it initialization-order risk.
export type WebShellSidebarFooterItem =
  | 'settings'
  | 'update'
  | 'version'
  | 'theme'
  | 'fontScale'
  | 'sessionsOverview'
  | 'workspacesOverview'
  | 'splitView'
  | 'daemonStatus'
  | 'localFiles'
  | 'desktopRelay'
  | 'collapse';

export const DEFAULT_FOOTER_ITEMS: readonly WebShellSidebarFooterItem[] = [
  'settings',
  'update',
  'version',
  'theme',
  'fontScale',
  'sessionsOverview',
  'splitView',
  'daemonStatus',
  'localFiles',
  'desktopRelay',
  'collapse',
];

function hasDirectoryPicker(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.showDirectoryPicker === 'function'
  );
}

// `showDirectoryPicker` is [SecureContext]-only, so on the plain-http LAN origin
// the QR pairing flow uses it is absent because of the deployment, not the
// browser. detectLocalFilesCapability() diagnoses the origin first for exactly
// this reason; withholding the entry here would hide the panel's HTTPS remedy.
// `=== false` rather than `!window.isSecureContext` keeps callers that never set
// the flag (jsdom, SSR) on the secure-origin behaviour.
function isInsecureContext(): boolean {
  return typeof window !== 'undefined' && window.isSecureContext === false;
}

/**
 * Platform-filtered footer list. The standalone shell uses the full default;
 * embedded hosts pass their intentionally smaller fallback so normalization
 * never opts them into entries they did not request. An explicit `footer.items`
 * bypasses this resolver entirely.
 *
 * The desktop shell always spawns its own loopback daemon, whose regular tools
 * already reach the local disk and desktop, so neither bridge has anything to
 * add there — and on WebKit webviews the local-files one could only ever render
 * a dead entry. On mobile browsers, `localFiles` is withheld unless the engine
 * actually exposes `window.showDirectoryPicker` (for example Chrome for Android
 * 132+ on a secure origin) or the origin is insecure, where the panel still has
 * an actionable HTTPS remedy to offer. An explicit `footer.items` still wins, so
 * both stay reachable.
 */
export function resolveDefaultFooterItems(
  items: readonly WebShellSidebarFooterItem[] = DEFAULT_FOOTER_ITEMS,
): readonly WebShellSidebarFooterItem[] {
  const desktopShell = isDesktopShell();
  const mobile = isMobilePlatform();
  const hasPicker = hasDirectoryPicker();
  const insecure = isInsecureContext();
  const desktopMac = isDesktopMacPlatform();
  return items.filter(
    (item) =>
      !(desktopShell && (item === 'localFiles' || item === 'desktopRelay')) &&
      !(item === 'localFiles' && mobile && !hasPicker && !insecure) &&
      !(item === 'desktopRelay' && !desktopMac),
  );
}
