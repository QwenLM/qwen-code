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
import { RESTART_RECOVERY_CONTINUE_CONCURRENCY } from '../routes/session-restart-recovery-continue.js';
import { resolveRestartRecoveryAutoContinueConfig } from './settings.js';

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

  it('fails closed when loadSettings throws an error', () => {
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

    const config = resolveRestartRecoveryAutoContinueConfig(workspaceDir);
    expect(config.autoContinue).toBe(false);
    expect(['settings_load_error', 'settings_decode_error']).toContain(
      config.failClosedReason,
    );
  });
});
