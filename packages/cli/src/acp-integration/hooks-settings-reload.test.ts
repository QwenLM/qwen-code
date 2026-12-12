/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { LoadedSettings, SettingScope } from '../config/settings.js';
import {
  applyHooksReloadToConfigs,
  startAcpHooksSettingsWatcher,
} from './hooks-settings-reload.js';

const tmpDirs: string[] = [];
const stops: Array<() => void> = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-hooks-reload-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const stop of stops.splice(0)) {
    stop();
  }
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeLoadedSettings(
  userPath: string,
  workspacePath: string,
  userSettings: Record<string, unknown> = {},
  workspaceSettings: Record<string, unknown> = {},
): LoadedSettings {
  return new LoadedSettings(
    { path: '', settings: {}, originalSettings: {} },
    { path: '', settings: {}, originalSettings: {} },
    {
      path: userPath,
      settings: userSettings,
      originalSettings: structuredClone(userSettings),
      rawJson: JSON.stringify(userSettings),
    },
    {
      path: workspacePath,
      settings: workspaceSettings,
      originalSettings: structuredClone(workspaceSettings),
      rawJson: JSON.stringify(workspaceSettings),
    },
    true,
    new Set(),
  );
}

describe('ACP hooks settings reload & watcher', () => {
  it('applies per-workspace settings across primary and session configs and collects failures', async () => {
    const dir = makeTmpDir();
    const primarySettings = makeLoadedSettings(
      path.join(dir, 'user.json'),
      path.join(dir, 'primary.json'),
      { disableAllHooks: true },
    );
    const secondarySettings = makeLoadedSettings(
      path.join(dir, 'user.json'),
      path.join(dir, 'secondary.json'),
      { disableAllHooks: false },
    );

    const events: string[] = [];
    const makeMockConfig = (sessionId: string, throwOnToggle = false): Config =>
      ({
        getSessionId: () => sessionId,
        getHookSystem: () => ({}),
        isHookSystemInitializing: () => false,
        setDisableAllHooks: vi.fn(async () => {
          events.push(`start:${sessionId}`);
          if (sessionId === 'secondary') {
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          events.push(`end:${sessionId}`);
          if (throwOnToggle) throw new Error('toggle boom');
        }),
      }) as unknown as Config;

    const primary = makeMockConfig('primary');
    const secondary = makeMockConfig('secondary');
    const failing = makeMockConfig('failing', true);

    const failures = await applyHooksReloadToConfigs(
      primary,
      primarySettings,
      [secondary, failing],
      (cfg) => (cfg === secondary ? secondarySettings : primarySettings),
    );

    expect(primary.setDisableAllHooks).toHaveBeenCalledWith(true);
    expect(secondary.setDisableAllHooks).toHaveBeenCalledWith(false);
    expect(failures.has(failing)).toBe(true);
    expect(failures.has(primary)).toBe(false);
    expect(failures.has(secondary)).toBe(false);
    expect(events.indexOf('end:secondary')).toBeLessThan(
      events.indexOf('start:primary'),
    );
  });

  it('triggers hooks reload automatically on disk settings edit and stops cleanly when disposed', async () => {
    const dir = makeTmpDir();
    const userDir = path.join(dir, 'user', '.qwen');
    const wsDir = path.join(dir, 'ws', '.qwen');
    fs.mkdirSync(userDir, { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });
    const userPath = path.join(userDir, 'settings.json');
    const wsPath = path.join(wsDir, 'settings.json');
    fs.writeFileSync(userPath, JSON.stringify({ disableAllHooks: false }));
    fs.writeFileSync(wsPath, JSON.stringify({}));

    const settings = makeLoadedSettings(
      userPath,
      wsPath,
      { disableAllHooks: false },
      {},
    );
    const onChange = vi.fn(async () => {});
    const stop = startAcpHooksSettingsWatcher(settings, onChange);
    stops.push(stop);

    // Wait briefly for chokidar to arm, then edit disableAllHooks on disk.
    await new Promise((resolve) => setTimeout(resolve, 150));
    fs.writeFileSync(userPath, JSON.stringify({ disableAllHooks: true }));

    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1), {
      timeout: 5000,
      interval: 50,
    });
    expect(settings.forScope(SettingScope.User).settings.disableAllHooks).toBe(
      true,
    );

    stop();
    stop(); // idempotent
    onChange.mockClear();
    fs.writeFileSync(userPath, JSON.stringify({ disableAllHooks: false }));
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(onChange).not.toHaveBeenCalled();
  });

  it('reuses a caller-supplied SettingsWatcher without stopping it on dispose', async () => {
    const listenerCalls: Array<() => Promise<void> | void> = [];
    const unsubscribe = vi.fn();
    const stopWatching = vi.fn();
    const startWatching = vi.fn();
    const sharedWatcher = {
      addChangeListener: vi.fn((cb: () => Promise<void> | void) => {
        listenerCalls.push(cb);
        return unsubscribe;
      }),
      startWatching,
      stopWatching,
    };
    const onChange = vi.fn(async () => {});
    const stop = startAcpHooksSettingsWatcher(
      {} as LoadedSettings,
      onChange,
      sharedWatcher as unknown as import('../config/settingsWatcher.js').SettingsWatcher,
    );

    expect(startWatching).not.toHaveBeenCalled();
    expect(listenerCalls).toHaveLength(1);
    await listenerCalls[0]();
    expect(onChange).toHaveBeenCalledTimes(1);

    stop();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(stopWatching).not.toHaveBeenCalled();
  });
});
