/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RESTART_RECOVERY_AUTO_CONTINUE,
  DEFAULT_RESTART_RECOVERY_COOLDOWN_MS,
  DEFAULT_RESTART_RECOVERY_MAX_CONCURRENCY,
  MAX_RESTART_RECOVERY_COOLDOWN_MS,
  MAX_RESTART_RECOVERY_MAX_CONCURRENCY,
  SERVE_RESTART_RECOVERY_SETTING,
} from './serve-settings.js';
import { loadSettings } from './settings.js';
import { getSettingsSchema } from './settingsSchema.js';
import { WORKSPACE_RESTRICTED_SETTINGS } from './settingsUtils.js';

const tempDirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('serve.restartRecovery setting schema', () => {
  it('registers serve.restartRecovery with opt-in default false and safe bounds', () => {
    const schema = getSettingsSchema();
    expect(schema.serve.properties.restartRecovery).toBe(
      SERVE_RESTART_RECOVERY_SETTING,
    );
    expect(SERVE_RESTART_RECOVERY_SETTING.properties.autoContinue.default).toBe(
      DEFAULT_RESTART_RECOVERY_AUTO_CONTINUE,
    );
    expect(DEFAULT_RESTART_RECOVERY_AUTO_CONTINUE).toBe(false);
    expect(
      SERVE_RESTART_RECOVERY_SETTING.properties.maxConcurrency,
    ).toMatchObject({
      default: DEFAULT_RESTART_RECOVERY_MAX_CONCURRENCY,
      minimum: 1,
      maximum: MAX_RESTART_RECOVERY_MAX_CONCURRENCY,
    });
    expect(SERVE_RESTART_RECOVERY_SETTING.properties.cooldownMs).toMatchObject({
      default: DEFAULT_RESTART_RECOVERY_COOLDOWN_MS,
      minimum: 0,
      maximum: MAX_RESTART_RECOVERY_COOLDOWN_MS,
    });
  });

  it('restricts serve.restartRecovery from repository workspace overrides', () => {
    expect(WORKSPACE_RESTRICTED_SETTINGS).toContainEqual({
      section: 'serve',
      key: 'restartRecovery',
    });
    const root = fs.mkdtempSync(join(tmpdir(), 'restart-recovery-ws-strip-'));
    tempDirs.push(root);
    const homeDir = join(root, 'home');
    const workspaceDir = join(root, 'workspace');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(join(workspaceDir, '.qwen'), { recursive: true });
    fs.writeFileSync(
      join(homeDir, 'settings.json'),
      JSON.stringify({
        $version: 4,
        serve: {
          restartRecovery: { autoContinue: false, maxConcurrency: 1 },
        },
      }),
    );
    fs.writeFileSync(
      join(workspaceDir, '.qwen', 'settings.json'),
      JSON.stringify({
        $version: 4,
        serve: {
          restartRecovery: {
            autoContinue: true,
            maxConcurrency: 4,
            cooldownMs: 0,
          },
        },
      }),
    );
    vi.stubEnv('QWEN_HOME', homeDir);
    vi.stubEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', join(root, 'system'));
    vi.stubEnv('QWEN_CODE_SYSTEM_DEFAULTS_PATH', join(root, 'defaults'));
    const loaded = loadSettings(workspaceDir, { skipLoadEnvironment: true });
    expect(loaded.merged.serve?.restartRecovery?.autoContinue ?? false).toBe(
      false,
    );
    expect(loaded.merged.serve?.restartRecovery?.maxConcurrency).toBe(1);
  });

  it('fails or marks corruption when user settings JSON is corrupt', () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'restart-recovery-corrupt-'));
    tempDirs.push(dir);
    vi.stubEnv('QWEN_HOME', dir);
    vi.stubEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', join(dir, 'system'));
    vi.stubEnv('QWEN_CODE_SYSTEM_DEFAULTS_PATH', join(dir, 'defaults'));
    fs.writeFileSync(join(dir, 'settings.json'), '{"$version":4, broken');
    let threw = false;
    let corrupted = false;
    try {
      const loaded = loadSettings(dir, { skipLoadEnvironment: true });
      corrupted =
        loaded.corruptedPath !== undefined || loaded.wasRecovered === true;
      expect(loaded.merged.serve?.restartRecovery?.autoContinue ?? false).toBe(
        false,
      );
    } catch {
      threw = true;
    }
    expect(threw || corrupted).toBe(true);
  });
});
