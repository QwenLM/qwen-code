/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveDaemonCleanupSettings } from './daemon-cleanup.js';
import {
  loadSettings,
  getSettingsWarnings,
} from '@qwen-code/settings/config/settings.js';
import { WORKSPACE_RESTRICTED_SETTING_KEYS } from '@qwen-code/settings/config/settingsUtils.js';
import { arePermissionBitsEnforced } from '@qwen-code/serve/support/test-utils/permission-bits.js';

// Real settings files, no loader mock: the resolver is the only place that
// decides whether an operator value is honored, and its fail-closed arm must
// survive a settings file the loader itself cannot read.
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const permissionBitsEnforced = arePermissionBitsEnforced();

describe('resolveDaemonCleanupSettings', () => {
  let rootDir: string;
  let qwenHome: string;
  let workspace: string;
  let settingsPath: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(
      path.join(fs.realpathSync(os.tmpdir()), 'qwen-cleanup-settings-'),
    );
    qwenHome = path.join(rootDir, 'qwen-home');
    workspace = path.join(rootDir, 'workspace');
    fs.mkdirSync(qwenHome, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    settingsPath = path.join(qwenHome, 'settings.json');
    vi.stubEnv('QWEN_HOME', qwenHome);
    Storage.setRuntimeBaseDir(qwenHome);
  });

  afterEach(() => {
    Storage.setRuntimeBaseDir(null);
    vi.unstubAllEnvs();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  function writeUserSettings(cleanup: unknown): void {
    fs.writeFileSync(settingsPath, JSON.stringify({ serve: { cleanup } }));
  }

  it('defaults every key when serve.cleanup is absent', () => {
    fs.writeFileSync(settingsPath, JSON.stringify({}));
    expect(resolveDaemonCleanupSettings(workspace)).toEqual({
      enabled: true,
      intervalMs: 6 * HOUR_MS,
      keepUpdateVersions: 2,
      staleAgentWorktreeMs: 7 * DAY_MS,
    });
  });

  it('honors valid operator values', () => {
    writeUserSettings({
      enabled: false,
      intervalHours: 12,
      keepUpdateVersions: 5,
      staleAgentWorktreeDays: 3,
    });
    expect(resolveDaemonCleanupSettings(workspace)).toEqual({
      enabled: false,
      intervalMs: 12 * HOUR_MS,
      keepUpdateVersions: 5,
      staleAgentWorktreeMs: 3 * DAY_MS,
    });
  });

  it('accepts the documented interval bounds and stays below the Node timer ceiling', () => {
    writeUserSettings({ intervalHours: 1 });
    expect(resolveDaemonCleanupSettings(workspace).intervalMs).toBe(HOUR_MS);
    writeUserSettings({ intervalHours: 596 });
    const atMax = resolveDaemonCleanupSettings(workspace).intervalMs;
    expect(atMax).toBe(596 * HOUR_MS);
    // Above 2^31-1 ms Node clamps setTimeout to 1 ms, turning the scheduled
    // pass into a busy loop.
    expect(atMax).toBeLessThan(2_147_483_647);
  });

  it('needs no timer clamp: every accepted integer stays below the ceiling', () => {
    // The range bound, not a post-hoc Math.min, is what keeps the derived
    // delay safe. Enumerating the whole accepted range makes that claim
    // measurable instead of an inspection argument.
    for (let hours = 1; hours <= 596; hours++) {
      writeUserSettings({ intervalHours: hours });
      const intervalMs = resolveDaemonCleanupSettings(workspace).intervalMs;
      expect(intervalMs).toBe(hours * HOUR_MS);
      expect(intervalMs).toBeLessThan(2_147_483_647);
    }
  });

  it('falls back to defaults for fractional values instead of rounding them', () => {
    writeUserSettings({
      intervalHours: 1.5,
      keepUpdateVersions: 3.5,
      staleAgentWorktreeDays: 1.5,
    });
    expect(resolveDaemonCleanupSettings(workspace)).toEqual({
      enabled: true,
      intervalMs: 6 * HOUR_MS,
      keepUpdateVersions: 2,
      staleAgentWorktreeMs: 7 * DAY_MS,
    });
  });

  it('falls back to defaults for out-of-range and non-numeric values', () => {
    for (const intervalHours of [0, -1, 597, 100_000, '12', null, true]) {
      writeUserSettings({ intervalHours });
      expect(resolveDaemonCleanupSettings(workspace).intervalMs).toBe(
        6 * HOUR_MS,
      );
    }
    for (const keepUpdateVersions of [0, -2, '3', null]) {
      writeUserSettings({ keepUpdateVersions });
      expect(resolveDaemonCleanupSettings(workspace).keepUpdateVersions).toBe(
        2,
      );
    }
    for (const staleAgentWorktreeDays of [0, 0.5, '7', null]) {
      writeUserSettings({ staleAgentWorktreeDays });
      expect(resolveDaemonCleanupSettings(workspace).staleAgentWorktreeMs).toBe(
        7 * DAY_MS,
      );
    }
  });

  it('ignores workspace settings so an untrusted checkout cannot set policy', () => {
    fs.writeFileSync(settingsPath, JSON.stringify({}));
    const workspaceSettings = path.join(workspace, '.qwen', 'settings.json');
    fs.mkdirSync(path.dirname(workspaceSettings), { recursive: true });
    fs.writeFileSync(
      workspaceSettings,
      JSON.stringify({
        serve: {
          cleanup: {
            enabled: false,
            intervalHours: 1,
            keepUpdateVersions: 1,
            staleAgentWorktreeDays: 1,
          },
        },
      }),
    );
    expect(resolveDaemonCleanupSettings(workspace)).toEqual({
      enabled: true,
      intervalMs: 6 * HOUR_MS,
      keepUpdateVersions: 2,
      staleAgentWorktreeMs: 7 * DAY_MS,
    });
  });

  it('is registered as workspace-restricted, stripped and warned', () => {
    // Named key, not list iteration: the resolver already ignores workspace
    // scope, but without the registration a repository's value is silently
    // kept in merged settings and no warning tells the operator it is ignored.
    expect(WORKSPACE_RESTRICTED_SETTING_KEYS).toContain('serve.cleanup');
    fs.writeFileSync(settingsPath, JSON.stringify({}));
    const workspaceSettings = path.join(workspace, '.qwen', 'settings.json');
    fs.mkdirSync(path.dirname(workspaceSettings), { recursive: true });
    fs.writeFileSync(
      workspaceSettings,
      JSON.stringify({ serve: { cleanup: { enabled: false } } }),
    );
    const loaded = loadSettings(workspace);
    expect(loaded.merged.serve?.cleanup).toBeUndefined();
    expect(
      getSettingsWarnings(loaded).some((warning) =>
        warning.includes('serve.cleanup'),
      ),
    ).toBe(true);
  });

  it('fails closed when the settings file cannot be read', () => {
    // A directory at the settings path is unreadable as JSON for any uid.
    fs.mkdirSync(settingsPath);
    expect(resolveDaemonCleanupSettings(workspace)).toEqual({
      enabled: false,
      intervalMs: 6 * HOUR_MS,
      keepUpdateVersions: 2,
      staleAgentWorktreeMs: 7 * DAY_MS,
    });
  });

  it('fails closed when the settings file is not valid JSON', () => {
    fs.writeFileSync(settingsPath, '{ "serve": ');
    expect(resolveDaemonCleanupSettings(workspace).enabled).toBe(false);
  });

  it.skipIf(!permissionBitsEnforced)(
    'fails closed when the settings file is unreadable by permission',
    () => {
      fs.writeFileSync(settingsPath, JSON.stringify({}));
      fs.chmodSync(settingsPath, 0o000);
      try {
        expect(resolveDaemonCleanupSettings(workspace).enabled).toBe(false);
      } finally {
        fs.chmodSync(settingsPath, 0o600);
      }
    },
  );
});
