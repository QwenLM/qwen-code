/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RESTART_RECOVERY_COOLDOWN_MS,
  MAX_RESTART_RECOVERY_COOLDOWN_MS,
  MAX_RESTART_RECOVERY_MAX_CONCURRENCY,
} from '@qwen-code/settings/config/serve-settings.js';
import {
  readGlobalSettingsLayersSnapshot,
  SETTINGS_VERSION,
  SETTINGS_VERSION_KEY,
} from '@qwen-code/settings/config/settings.js';
import { RESTART_RECOVERY_CONTINUE_CONCURRENCY } from '../routes/session-restart-recovery-continue.js';
import {
  createRestartRecoverySettingsLoader,
  resolveRestartRecoveryAutoContinueConfig,
} from './settings.js';

const tempDirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('resolveRestartRecoveryAutoContinueConfig', () => {
  it('defaults to disabled with bounded concurrency and cooldown', () => {
    const config = resolveRestartRecoveryAutoContinueConfig('/ws', () => ({
      merged: {},
      corruptedPath: undefined,
      wasRecovered: false,
    }));
    expect(config).toEqual({
      autoContinue: false,
      maxConcurrency: RESTART_RECOVERY_CONTINUE_CONCURRENCY,
      cooldownMs: DEFAULT_RESTART_RECOVERY_COOLDOWN_MS,
    });
  });

  it('enables auto-continue only on strict boolean true and clamps bounds', () => {
    expect(
      resolveRestartRecoveryAutoContinueConfig('/ws', () => ({
        merged: {
          serve: {
            restartRecovery: {
              autoContinue: true,
              maxConcurrency: 99,
              cooldownMs: 999_999,
            },
          },
        },
        corruptedPath: undefined,
        wasRecovered: false,
      })),
    ).toEqual({
      autoContinue: true,
      maxConcurrency: MAX_RESTART_RECOVERY_MAX_CONCURRENCY,
      cooldownMs: MAX_RESTART_RECOVERY_COOLDOWN_MS,
    });

    expect(
      resolveRestartRecoveryAutoContinueConfig('/ws', () => ({
        merged: {
          serve: {
            restartRecovery: {
              autoContinue: true,
              maxConcurrency: 0,
              cooldownMs: -50,
            },
          },
        },
        corruptedPath: undefined,
        wasRecovered: false,
      })),
    ).toEqual({
      autoContinue: true,
      maxConcurrency: 1,
      cooldownMs: 0,
    });
  });

  it('reads unversioned settings without rewriting files and strips workspace opt-in', () => {
    const root = fs.mkdtempSync(path.join(tmpdir(), 'rr-auto-settings-'));
    tempDirs.push(root);
    const homeDir = path.join(root, 'home');
    const workspaceDir = path.join(root, 'workspace');
    const workspaceSettingsDir = path.join(workspaceDir, '.qwen');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(workspaceSettingsDir, { recursive: true });

    const userSettingsPath = path.join(homeDir, 'settings.json');
    const userSettings = JSON.stringify({
      serve: { restartRecovery: { autoContinue: true, maxConcurrency: 2 } },
    });
    fs.writeFileSync(userSettingsPath, userSettings);

    const workspaceSettingsPath = path.join(
      workspaceSettingsDir,
      'settings.json',
    );
    const workspaceSettings = JSON.stringify({
      serve: { restartRecovery: { autoContinue: false } },
    });
    fs.writeFileSync(workspaceSettingsPath, workspaceSettings);

    vi.stubEnv('QWEN_HOME', homeDir);
    vi.stubEnv(
      'QWEN_CODE_SYSTEM_SETTINGS_PATH',
      path.join(root, 'missing-system-settings.json'),
    );
    vi.stubEnv(
      'QWEN_CODE_SYSTEM_DEFAULTS_PATH',
      path.join(root, 'missing-system-defaults.json'),
    );

    const enabled = resolveRestartRecoveryAutoContinueConfig(
      workspaceDir,
      createRestartRecoverySettingsLoader(process.env),
    );
    expect(enabled.autoContinue).toBe(true);
    expect(enabled.maxConcurrency).toBe(2);
    expect(fs.readFileSync(userSettingsPath, 'utf8')).toBe(userSettings);
    expect(fs.readFileSync(workspaceSettingsPath, 'utf8')).toBe(
      workspaceSettings,
    );

    fs.rmSync(userSettingsPath);
    const workspaceOnly = resolveRestartRecoveryAutoContinueConfig(
      workspaceDir,
      createRestartRecoverySettingsLoader(process.env),
    );
    expect(workspaceOnly.autoContinue).toBe(false);
    expect(fs.readFileSync(workspaceSettingsPath, 'utf8')).toBe(
      workspaceSettings,
    );
  });

  it('reuses the daemon boot global-layers snapshot without touching files', () => {
    const root = fs.mkdtempSync(path.join(tmpdir(), 'rr-auto-shared-'));
    tempDirs.push(root);
    const homeDir = path.join(root, 'home');
    const workspaceDir = path.join(root, 'workspace');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(path.join(workspaceDir, '.qwen'), { recursive: true });
    const userSettingsPath = path.join(homeDir, 'settings.json');
    fs.writeFileSync(
      userSettingsPath,
      JSON.stringify({
        [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
        serve: { restartRecovery: { autoContinue: true, maxConcurrency: 2 } },
      }),
    );
    const workspaceSettingsPath = path.join(
      workspaceDir,
      '.qwen',
      'settings.json',
    );
    const workspaceRaw = JSON.stringify({
      [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
    });
    fs.writeFileSync(workspaceSettingsPath, workspaceRaw);

    vi.stubEnv('QWEN_HOME', homeDir);
    vi.stubEnv(
      'QWEN_CODE_SYSTEM_SETTINGS_PATH',
      path.join(root, 'missing-system-settings.json'),
    );
    vi.stubEnv(
      'QWEN_CODE_SYSTEM_DEFAULTS_PATH',
      path.join(root, 'missing-system-defaults.json'),
    );
    const snapshot = readGlobalSettingsLayersSnapshot();
    const loader = createRestartRecoverySettingsLoader(process.env, snapshot);

    const first = resolveRestartRecoveryAutoContinueConfig(
      workspaceDir,
      loader,
    );
    expect(first.autoContinue).toBe(true);
    expect(first.maxConcurrency).toBe(2);

    // Post-capture edits are not re-read when the snapshot is supplied.
    fs.writeFileSync(
      userSettingsPath,
      JSON.stringify({
        [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
        serve: { restartRecovery: { autoContinue: false } },
      }),
    );
    const second = resolveRestartRecoveryAutoContinueConfig(
      workspaceDir,
      loader,
    );
    expect(second.autoContinue).toBe(true);
    expect(second.maxConcurrency).toBe(2);
    expect(fs.readFileSync(workspaceSettingsPath, 'utf8')).toBe(workspaceRaw);
  });

  it('fails closed when the settings read throws an error', () => {
    const config = resolveRestartRecoveryAutoContinueConfig('/ws', () => {
      throw new Error('EACCES: permission denied');
    });
    expect(config.autoContinue).toBe(false);
    expect(config.failClosedReason).toBe('settings_load_error');
    expect(config.errorMessages?.[0]).toContain('EACCES');
  });

  it('fails closed when LoadedSettings reports corruption/recovery even if merged has autoContinue=true', () => {
    const config = resolveRestartRecoveryAutoContinueConfig('/ws', () => ({
      merged: {
        serve: {
          restartRecovery: {
            autoContinue: true,
          },
        },
      },
      corruptedPath: '/home/user/.qwen/settings.json',
      wasRecovered: true,
    }));
    expect(config.autoContinue).toBe(false);
    expect(config.failClosedReason).toBe('settings_decode_error');
    expect(config.errorMessages?.[0]).toContain(
      '/home/user/.qwen/settings.json',
    );
  });

  it('fails closed against a real corrupt user settings file on disk even if system settings opt in', () => {
    const root = fs.mkdtempSync(path.join(tmpdir(), 'rr-auto-settings-'));
    tempDirs.push(root);
    const homeDir = path.join(root, 'home');
    const systemDir = path.join(root, 'system');
    const workspaceDir = path.join(root, 'workspace');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(systemDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });

    const systemSettingsPath = path.join(systemDir, 'settings.json');
    fs.writeFileSync(
      systemSettingsPath,
      JSON.stringify({
        $version: 4,
        serve: { restartRecovery: { autoContinue: true } },
      }),
    );
    fs.writeFileSync(
      path.join(homeDir, 'settings.json'),
      '{"$version":4, "serve": {',
    );

    vi.stubEnv('QWEN_HOME', homeDir);
    vi.stubEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', systemSettingsPath);
    vi.stubEnv(
      'QWEN_CODE_SYSTEM_DEFAULTS_PATH',
      path.join(root, 'defaults.json'),
    );

    const config = resolveRestartRecoveryAutoContinueConfig(
      workspaceDir,
      createRestartRecoverySettingsLoader(process.env),
    );
    expect(config.autoContinue).toBe(false);
    expect(['settings_load_error', 'settings_decode_error']).toContain(
      config.failClosedReason,
    );
  });

  it('fails closed against a corrupt workspace settings file even with user opt-in', () => {
    const root = fs.mkdtempSync(path.join(tmpdir(), 'rr-auto-ws-corrupt-'));
    tempDirs.push(root);
    const homeDir = path.join(root, 'home');
    const workspaceDir = path.join(root, 'workspace');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(path.join(workspaceDir, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, 'settings.json'),
      JSON.stringify({
        $version: 4,
        serve: { restartRecovery: { autoContinue: true } },
      }),
    );
    fs.writeFileSync(
      path.join(workspaceDir, '.qwen', 'settings.json'),
      '{"$version":4, broken',
    );

    vi.stubEnv('QWEN_HOME', homeDir);
    vi.stubEnv(
      'QWEN_CODE_SYSTEM_SETTINGS_PATH',
      path.join(root, 'missing-system-settings.json'),
    );
    vi.stubEnv(
      'QWEN_CODE_SYSTEM_DEFAULTS_PATH',
      path.join(root, 'missing-system-defaults.json'),
    );

    const config = resolveRestartRecoveryAutoContinueConfig(
      workspaceDir,
      createRestartRecoverySettingsLoader(process.env),
    );
    expect(config.autoContinue).toBe(false);
    expect(['settings_load_error', 'settings_decode_error']).toContain(
      config.failClosedReason,
    );
  });
});
