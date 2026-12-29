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
import { LoadedSettings, SettingScope } from '../../config/settings.js';
import { applyHooksReloadToConfigs } from '../hooks-settings-reload.js';
import { createAcpHooksSettingsWatcherLifecycle } from './bootstrap-watchers.js';

const tmpDirs: string[] = [];
const stops: Array<() => void> = [];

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
  userSettings: Record<string, unknown>,
  workspaceSettings: Record<string, unknown>,
): LoadedSettings {
  return new LoadedSettings(
    { path: '', settings: {}, originalSettings: {} },
    { path: '', settings: {}, originalSettings: {} },
    {
      path: userPath,
      settings: structuredClone(userSettings),
      originalSettings: structuredClone(userSettings),
      rawJson: JSON.stringify(userSettings),
    },
    {
      path: workspacePath,
      settings: structuredClone(workspaceSettings),
      originalSettings: structuredClone(workspaceSettings),
      rawJson: JSON.stringify(workspaceSettings),
    },
    true,
    new Set(),
  );
}

describe('createAcpHooksSettingsWatcherLifecycle deferred reconciliation', () => {
  it('reconciles disableAllHooks edits made during the Turn-1 deferred window without a second edit', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-boot-watch-'));
    tmpDirs.push(dir);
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
    const primarySetDisable = vi.fn(async () => {});
    const sessionSetDisable = vi.fn(async () => {});
    const makeCfg = (
      sessionId: string,
      setDisableAllHooks: ReturnType<typeof vi.fn>,
    ) =>
      ({
        getSessionId: () => sessionId,
        getHookSystem: () => ({}),
        isHookSystemInitializing: () => false,
        setDisableAllHooks,
      }) as unknown as Config;

    const primaryConfig = makeCfg('primary', primarySetDisable);
    const liveSessionConfig = makeCfg('turn-1-session', sessionSetDisable);

    const readDiskSettings = () => {
      const userJson = JSON.parse(fs.readFileSync(userPath, 'utf8')) as Record<
        string,
        unknown
      >;
      const wsJson = JSON.parse(fs.readFileSync(wsPath, 'utf8')) as Record<
        string,
        unknown
      >;
      return makeLoadedSettings(userPath, wsPath, userJson, wsJson);
    };

    const lifecycle = createAcpHooksSettingsWatcherLifecycle({
      config: primaryConfig,
      settings,
      getAgent: () => ({
        applyHooksReloadToKnownConfigs: () =>
          applyHooksReloadToConfigs(
            primaryConfig,
            readDiskSettings(),
            [liveSessionConfig],
            readDiskSettings,
          ),
        getActiveSessions: () => [{ getConfig: () => liveSessionConfig }],
      }),
      options: { standbyOnlyLightweightBootstrap: true },
      debugLogger: { warn: vi.fn() },
    });
    stops.push(() => lifecycle.stop());

    lifecycle.startImmediateIfEnabled();

    // Edit settings.json during Turn 1 while the deferred watcher is not yet started.
    fs.writeFileSync(userPath, JSON.stringify({ disableAllHooks: true }));
    expect(sessionSetDisable).not.toHaveBeenCalled();

    // Settling Turn 1 starts the deferred watcher and reconciles disk settings once.
    lifecycle.onFirstTurnSettled();
    await vi.waitFor(() => {
      expect(sessionSetDisable).toHaveBeenCalledWith(true);
      expect(primarySetDisable).toHaveBeenCalledWith(true);
    });
    expect(settings.forScope(SettingScope.User).settings.disableAllHooks).toBe(
      true,
    );
  });
});
