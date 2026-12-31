// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  restoreDesktopUiPreferences,
  writeUiPreference,
} from './desktop-ui-preferences';

const THEME_KEY = 'qwen-code-web-shell-theme';
const PANEL_KEY = 'qwen-code-web-shell-right-panel-state';
const HYDRATED_KEY = 'qwen-code-desktop-ui-hydrated';

function installDesktopBridge(saved: Record<string, string | null>) {
  const invoke = vi.fn(
    async (command: string, args?: { key: string; value: string | null }) => {
      if (command === 'read_ui_preferences') return { ...saved };
      if (command === 'set_ui_preference' && args) saved[args.key] = args.value;
      return undefined;
    },
  );
  vi.stubGlobal('__TAURI__', { core: { invoke } });
  return { invoke, saved };
}

describe('desktop ui preferences', () => {
  afterEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.unstubAllGlobals();
  });

  it('seeds and saves through the bridge in the desktop window', async () => {
    const { invoke, saved } = installDesktopBridge({ [THEME_KEY]: 'dark' });

    await restoreDesktopUiPreferences();
    expect(invoke).toHaveBeenCalledWith('read_ui_preferences');
    expect(window.localStorage.getItem(THEME_KEY)).toBe('dark');

    writeUiPreference(THEME_KEY, 'light');
    await vi.waitFor(() => expect(saved[THEME_KEY]).toBe('light'));
  });

  it('keeps a nested preview frame on browser storage only', async () => {
    const { invoke, saved } = installDesktopBridge({ [THEME_KEY]: 'dark' });
    // A live preview embeds the shell in an iframe, so window.top is the
    // embedding document while the desktop grant belongs to the top window.
    vi.stubGlobal('top', {});

    await restoreDesktopUiPreferences();
    writeUiPreference(THEME_KEY, 'light');

    expect(invoke).not.toHaveBeenCalled();
    expect(saved).toEqual({ [THEME_KEY]: 'dark' });
    expect(window.localStorage.getItem(THEME_KEY)).toBe('light');
  });

  it('does not replay the desktop copy over a same-tab reload', async () => {
    const localPanel = JSON.stringify({
      panel: { tabs: [{ kind: 'files' }, { kind: 'preview' }] },
    });
    // The desktop copy drops preview tabs, so it is stale for this key.
    const { invoke } = installDesktopBridge({
      [THEME_KEY]: 'dark',
      [PANEL_KEY]: JSON.stringify({ panel: { tabs: [{ kind: 'files' }] } }),
    });
    window.localStorage.setItem(PANEL_KEY, localPanel);
    // sessionStorage outlives a same-tab reload, which is what marks the
    // shell as already hydrated from local state.
    window.sessionStorage.setItem(HYDRATED_KEY, '1');

    await restoreDesktopUiPreferences();

    // The read still happens; the hydration gate is what drops the copy.
    expect(invoke).toHaveBeenCalledWith('read_ui_preferences');
    expect(window.localStorage.getItem(PANEL_KEY)).toBe(localPanel);
    expect(window.localStorage.getItem(THEME_KEY)).toBeNull();
  });
});
