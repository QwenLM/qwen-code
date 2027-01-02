/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { tauriInvoke } from '../utils/externalOpen';

// Only reopen tabs backed by workspace or session references. Preview URLs,
// image sources and live processes belong to a single launch.
export const DESKTOP_PANEL_TAB_KINDS: ReadonlySet<string> = new Set([
  'files',
  'file',
  'review',
  'artifact',
  'artifacts',
  'trajectory',
  'token_usage',
  'context_usage',
  'context_messages',
  'workflow',
]);

let save: ((key: string, value: string | null) => void) | undefined;
const HYDRATED = 'qwen-code-desktop-ui-hydrated';

// Set on every exit path, not only a successful one: once this tab has had
// its chance to seed, a later same-tab reload must not replay the filtered
// desktop copy over state the user has since changed.
function markHydrated(): void {
  try {
    window.sessionStorage.setItem(HYDRATED, '1');
  } catch {
    // A storage-disabled WebView keeps the browser path either way.
  }
}

/** Seed synchronous preference readers before the first standalone render. */
export async function restoreDesktopUiPreferences(): Promise<void> {
  save = undefined;
  const invoke = tauriInvoke();
  if (!invoke || window.top !== window) return;

  // Serialize changes so a quick second selection or reset wins even if
  // the first IPC request is still in flight. Installed before the read: a
  // stalled or unreadable desktop copy must not drop the writes that follow.
  let pending = Promise.resolve<unknown>(undefined);
  save = (key, value) => {
    pending = pending
      .then(() => invoke('set_ui_preference', { key, value }))
      .catch(() => undefined);
  };

  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const preferences = await Promise.race([
      invoke('read_ui_preferences'),
      new Promise<undefined>((resolve) => {
        timeout = setTimeout(() => resolve(undefined), 1500);
      }),
    ]);
    if (!preferences || typeof preferences !== 'object') {
      markHydrated();
      return;
    }

    // Same-tab reloads already have the full local state, including transient
    // panel tabs that are deliberately omitted from the desktop copy.
    if (!window.sessionStorage.getItem(HYDRATED)) {
      for (const [key, value] of Object.entries(preferences)) {
        try {
          if (value === null) window.localStorage.removeItem(key);
          else if (typeof value === 'string')
            window.localStorage.setItem(key, value);
        } catch {
          // One full or unavailable storage entry must not block the others.
        }
      }
      markHydrated();
    }
  } catch {
    // Older shells and storage-disabled WebViews still use the browser path.
    markHydrated();
  } finally {
    clearTimeout(timeout);
  }
}

export function writeUiPreference(
  key: string,
  value: string | null,
  desktopValue?: () => string,
): void {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } finally {
    // The desktop copy must survive a full or blocked local store: it is the
    // only store left once this origin is gone, and a stale one is replayed on
    // the next port. The local failure still propagates to the caller, whose
    // in-memory fallback depends on it.
    save?.(key, desktopValue ? desktopValue() : value);
  }
}
