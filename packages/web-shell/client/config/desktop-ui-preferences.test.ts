// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DESKTOP_PANEL_TAB_KINDS,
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
  it('keeps context message inspection tabs in the desktop allowlist', () => {
    expect(DESKTOP_PANEL_TAB_KINDS.has('context_messages')).toBe(true);
  });

  afterEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    // A failed case must not leave fake timers behind for the next one.
    vi.useRealTimers();
    vi.restoreAllMocks();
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

  it('keeps saving to the desktop when the startup read stalls', async () => {
    vi.useFakeTimers();
    const saved: Record<string, string | null> = {};
    const invoke = vi.fn(
      (
        command: string,
        args?: { key: string; value: string | null },
      ): Promise<unknown> => {
        if (command === 'read_ui_preferences') return new Promise(() => {});
        if (command === 'set_ui_preference' && args) {
          const { key, value } = args;
          saved[key] = value;
        }
        return Promise.resolve(undefined);
      },
    );
    vi.stubGlobal('__TAURI__', { core: { invoke } });

    const restore = restoreDesktopUiPreferences();
    // A read past the startup budget must not block rendering, and the
    // choices made afterwards still belong in the desktop copy.
    await vi.advanceTimersByTimeAsync(1500);
    await restore;

    writeUiPreference(THEME_KEY, 'light');
    await vi.advanceTimersByTimeAsync(0);
    expect(saved[THEME_KEY]).toBe('light');
  });

  it('does not re-seed a same-tab reload after the startup read timed out', async () => {
    vi.useFakeTimers();
    // The desktop copy omits the preview tab the user opens afterwards.
    const saved: Record<string, string | null> = {
      [PANEL_KEY]: JSON.stringify({ panel: { tabs: [] } }),
    };
    let stall = true;
    const invoke = vi.fn((command: string): Promise<unknown> => {
      if (command !== 'read_ui_preferences') return Promise.resolve(undefined);
      return stall ? new Promise(() => {}) : Promise.resolve({ ...saved });
    });
    vi.stubGlobal('__TAURI__', { core: { invoke } });

    const restore = restoreDesktopUiPreferences();
    await vi.advanceTimersByTimeAsync(1500);
    await restore;
    expect(window.sessionStorage.getItem(HYDRATED_KEY)).toBe('1');

    const localPanel = JSON.stringify({
      panel: { tabs: [{ kind: 'preview' }] },
    });
    window.localStorage.setItem(PANEL_KEY, localPanel);
    stall = false;
    await restoreDesktopUiPreferences();

    expect(window.localStorage.getItem(PANEL_KEY)).toBe(localPanel);
  });

  it('marks the tab hydrated when the desktop read is rejected', async () => {
    // An older shell without the command rejects instead of stalling, and the
    // tab must still be marked so a later reload does not replay the copy.
    vi.stubGlobal('__TAURI__', {
      core: {
        invoke: vi.fn(() => Promise.reject(new Error('unknown command'))),
      },
    });

    await expect(restoreDesktopUiPreferences()).resolves.toBeUndefined();
    expect(window.sessionStorage.getItem(HYDRATED_KEY)).toBe('1');
  });

  it('still seeds when the hydration marker cannot be written', async () => {
    installDesktopBridge({ [THEME_KEY]: 'dark' });
    // A storage-disabled WebView throws on the marker write; the browser path
    // must still finish instead of throwing out of the startup restore. The
    // spy has to sit on Storage.prototype: jsdom exposes no own setItem on the
    // instance, so vi.spyOn(window.sessionStorage, ...) installs nothing and
    // this case would assert nothing.
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (key === HYDRATED_KEY)
        throw new DOMException('blocked', 'SecurityError');
      return setItem.call(this, key, value);
    });

    await expect(restoreDesktopUiPreferences()).resolves.toBeUndefined();
    expect(window.localStorage.getItem(THEME_KEY)).toBe('dark');
  });

  it('keeps the last write when two selections overlap', async () => {
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
    const saved: Record<string, string | null> = {};
    const release: Array<() => void> = [];
    const invoke = vi.fn(
      (
        command: string,
        args?: { key: string; value: string | null },
      ): Promise<unknown> => {
        if (command === 'read_ui_preferences') return Promise.resolve({});
        if (command === 'set_ui_preference' && args) {
          const { key, value } = args;
          return new Promise<void>((resolve) => {
            release.push(() => {
              saved[key] = value;
              resolve();
            });
          });
        }
        return Promise.resolve(undefined);
      },
    );
    vi.stubGlobal('__TAURI__', { core: { invoke } });

    await restoreDesktopUiPreferences();
    writeUiPreference(THEME_KEY, 'dark');
    writeUiPreference(THEME_KEY, null);
    await flush();

    // The reset waits for the in-flight write instead of racing it.
    expect(release).toHaveLength(1);
    expect(saved).toEqual({});

    release[0]!();
    await flush();
    expect(release).toHaveLength(2);
    release[1]!();
    await flush();
    expect(saved).toEqual({ [THEME_KEY]: null });
    expect(window.localStorage.getItem(THEME_KEY)).toBeNull();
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

  it('still saves to the desktop when the local write is rejected', async () => {
    const { saved } = installDesktopBridge({ [THEME_KEY]: 'dark' });
    await restoreDesktopUiPreferences();

    // A full local store must not cost the desktop copy, which is the only
    // surviving store once this origin is gone. The failure still surfaces so
    // callers such as writeChatNoiseMode keep their in-memory override.
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    expect(() => writeUiPreference(THEME_KEY, 'light')).toThrow(DOMException);

    await vi.waitFor(() => expect(saved[THEME_KEY]).toBe('light'));
  });
});
