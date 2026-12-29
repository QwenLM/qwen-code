/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildRuntimeEnvironment,
  hasLoadedEnvironmentValues,
  isFileSourcedEnvKey,
  isWorkspaceSourcedEnvKey,
  reloadEnvironment,
  resetEnvironmentTrackingForTesting,
} from '@qwen-code/settings/config/environment.js';
import { loadSettings } from '@qwen-code/settings/config/settings.js';

const variable = 'QWEN_TEST_DISPLAY_LABEL';
const lower = variable.toLowerCase();
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;

describe('Windows environment names across settings load and reload', () => {
  let root: string;
  let home: string;
  let workspace: string;
  let userSettings: string;
  let systemSettings: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-env-')));
    home = path.join(root, 'home');
    workspace = path.join(root, 'workspace');
    userSettings = path.join(home, '.qwen', 'settings.json');
    systemSettings = path.join(root, 'system.json');
    fs.mkdirSync(path.dirname(userSettings), { recursive: true });
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    fs.writeFileSync(userSettings, '{}');
    fs.writeFileSync(systemSettings, '{}');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('QWEN_HOME', path.dirname(userSettings));
    vi.stubEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', systemSettings);
    vi.stubEnv(
      'QWEN_CODE_SYSTEM_DEFAULTS_PATH',
      path.join(root, 'defaults.json'),
    );
    vi.stubEnv(variable, undefined);
    vi.stubEnv(lower, undefined);
    resetEnvironmentTrackingForTesting();
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', platform);
    resetEnvironmentTrackingForTesting();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    {
      scope: 'home',
      dotenvValue: 'file-value',
      value: 'file-value',
      workspaceSource: false,
    },
    {
      scope: 'workspace',
      dotenvValue: 'file-value',
      value: 'file-value',
      workspaceSource: true,
    },
    {
      scope: 'workspace',
      dotenvValue: '',
      value: 'settings-value',
      workspaceSource: false,
    },
  ])(
    'chooses the same value and source at boot and reload for a $scope .env value of "$dotenvValue"',
    ({ scope, dotenvValue, value, workspaceSource }) => {
      const envRoot = scope === 'home' ? home : workspace;
      fs.writeFileSync(
        path.join(envRoot, '.qwen', '.env'),
        `${lower}=${dotenvValue}\n`,
      );
      fs.writeFileSync(
        userSettings,
        JSON.stringify({ env: { [lower]: 'settings-value' } }),
      );
      const settings = loadSettings(workspace, {
        workspaceTrusted: true,
        skipLoadEnvironment: true,
      });
      const options = { workspaceSettingsEnv: settings.workspaceSettingsEnv };
      const boot = buildRuntimeEnvironment(
        settings.merged,
        workspace,
        {},
        true,
        options,
      );
      const reload = reloadEnvironment(
        settings.merged,
        workspace,
        true,
        options,
      );
      expect(boot.effectiveEnv[variable]).toBe(value);
      expect(boot.workspaceOverlayKeys.includes(variable)).toBe(
        workspaceSource,
      );
      expect(process.env[variable]).toBe(value);
      expect(reload.updatedKeys).toEqual([variable]);
      expect(isWorkspaceSourcedEnvKey(lower)).toBe(workspaceSource);
      expect(isFileSourcedEnvKey(lower)).toBe(true);
    },
  );

  it('keeps the file value during a read error and tracks a case-only rename as the same key', () => {
    const dotenv = path.join(workspace, '.qwen', '.env');
    fs.writeFileSync(dotenv, `${lower}=file-value\n`);
    fs.writeFileSync(
      userSettings,
      JSON.stringify({ env: { [variable]: 'settings-value' } }),
    );
    const settings = loadSettings(workspace, { workspaceTrusted: true });
    fs.rmSync(dotenv);
    fs.mkdirSync(dotenv);
    expect(reloadEnvironment(settings.merged, workspace, true)).toMatchObject({
      updatedKeys: [],
      removedKeys: [],
      envFileReadFailed: true,
    });
    expect(process.env[variable]).toBe('file-value');
    expect(isWorkspaceSourcedEnvKey(lower)).toBe(true);
    fs.rmdirSync(dotenv);
    fs.writeFileSync(dotenv, `${variable}=file-value\n`);
    expect(reloadEnvironment(settings.merged, workspace, true)).toMatchObject({
      updatedKeys: [],
      removedKeys: [],
    });
    fs.rmSync(dotenv);
    expect(reloadEnvironment({}, workspace, true).removedKeys).toEqual([
      variable,
    ]);
    expect(process.env[variable]).toBeUndefined();
    expect(isFileSourcedEnvKey(lower)).toBe(false);
  });

  it('fills an empty .env entry with a later entry using the same Windows name', () => {
    fs.writeFileSync(
      path.join(workspace, '.qwen', '.env'),
      `${lower}=\n${variable}=file-value\n`,
    );
    const settings = { env: { [lower]: 'fallback' } };
    const boot = buildRuntimeEnvironment(settings, workspace, {}, true);
    expect(boot.effectiveEnv[variable]).toBe('file-value');
    expect(reloadEnvironment(settings, workspace, true).updatedKeys).toEqual([
      variable,
    ]);
    expect(process.env[variable]).toBe('file-value');
    expect(isWorkspaceSourcedEnvKey(variable)).toBe(true);
  });

  it('retains the source of workspace settings supplied with their original spelling', () => {
    const workspaceSettingsEnv = { [lower]: 'workspace-value' };
    const snapshot = buildRuntimeEnvironment(
      { env: workspaceSettingsEnv },
      workspace,
      {},
      true,
      { workspaceSettingsEnv },
    );
    expect(snapshot.effectiveEnv[variable]).toBe('workspace-value');
    expect(snapshot.workspaceOverlayKeys).toEqual([variable]);
  });

  it('preserves the spelling of the winning setting for readers and recognizes it as a request-time key', () => {
    fs.writeFileSync(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ env: { [variable]: 'workspace-value' } }),
    );
    fs.writeFileSync(
      systemSettings,
      JSON.stringify({
        env: { [lower]: 'system-value' },
        modelProviders: { openai: [{ id: 'example', envKey: lower }] },
      }),
    );
    const settings = loadSettings(workspace, { workspaceTrusted: true });
    expect(settings.merged.env).toEqual({ [lower]: 'system-value' });
    expect(settings.workspaceSettingsEnv).toEqual({});
    expect(process.env[variable]).toBe('system-value');
    expect(hasLoadedEnvironmentValues()).toBe(false);
  });
});
