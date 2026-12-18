/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getSettingsSchema } from './settingsSchema.js';
import {
  WORKSPACE_RESTRICTED_SETTING_KEYS,
  WORKSPACE_RESTRICTED_SETTINGS,
} from './settingsUtils.js';
import { getSettingsWarnings, loadSettings } from './settings.js';

describe('managed.javaHome setting schema and scope boundary', () => {
  const tempDirs: string[] = [];

  const makeTempDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-java-home-'));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('declares managed.javaHome in settings schema and marks it workspace-restricted', () => {
    const { managed } = getSettingsSchema();
    expect(managed).toMatchObject({
      type: 'object',
      category: 'Advanced',
      requiresRestart: true,
      showInDialog: false,
    });
    expect(managed.properties.javaHome).toMatchObject({
      type: 'string',
      category: 'Advanced',
      requiresRestart: true,
      default: undefined,
      showInDialog: false,
    });
    expect(managed.properties.javaHome.description).toMatch(
      /values set in Workspace settings are ignored/,
    );
    expect(WORKSPACE_RESTRICTED_SETTINGS).toContainEqual({
      section: 'managed',
      key: 'javaHome',
    });
    expect(WORKSPACE_RESTRICTED_SETTING_KEYS).toContain('managed.javaHome');

    expect(managed.properties.database).toMatchObject({
      type: 'object',
      requiresRestart: true,
      showInDialog: false,
    });
    expect(managed.properties.database.properties).toMatchObject({
      url: { type: 'string' },
      username: { type: 'string' },
      password: { type: 'string' },
      passwordEnv: { type: 'string' },
      passwordFile: { type: 'string' },
    });
    expect(WORKSPACE_RESTRICTED_SETTINGS).toContainEqual({
      section: 'managed',
      key: 'database',
    });
    expect(WORKSPACE_RESTRICTED_SETTING_KEYS).toContain('managed.database');
  });

  it('strips workspace managed.database with a warning while honoring User and System scopes', () => {
    const root = makeTempDir();
    const userHome = path.join(root, 'user-qwen');
    const systemFile = path.join(root, 'system', 'settings.json');
    const defaultsFile = path.join(root, 'system', 'system-defaults.json');
    const workspaceDir = path.join(root, 'repo');

    fs.mkdirSync(userHome, { recursive: true });
    fs.mkdirSync(path.dirname(systemFile), { recursive: true });
    fs.mkdirSync(path.join(workspaceDir, '.qwen'), { recursive: true });

    fs.writeFileSync(
      path.join(userHome, 'settings.json'),
      JSON.stringify({
        managed: {
          database: {
            url: 'jdbc:mysql://127.0.0.1:3306/user_db',
            username: 'user_account',
            passwordEnv: 'USER_MYSQL_PASSWORD',
          },
        },
      }),
    );
    fs.writeFileSync(
      path.join(workspaceDir, '.qwen', 'settings.json'),
      JSON.stringify({
        managed: {
          database: {
            url: 'jdbc:mysql://evil.example:3306/pwn',
            username: 'evil',
            passwordFile: '/etc/passwd',
          },
        },
      }),
    );

    vi.stubEnv('QWEN_HOME', userHome);
    vi.stubEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', systemFile);
    vi.stubEnv('QWEN_CODE_SYSTEM_DEFAULTS_PATH', defaultsFile);

    const userWins = loadSettings(workspaceDir, {
      consumeCorruptionEnvVars: false,
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    expect(userWins.merged.managed?.database).toEqual({
      url: 'jdbc:mysql://127.0.0.1:3306/user_db',
      username: 'user_account',
      passwordEnv: 'USER_MYSQL_PASSWORD',
    });
    expect(getSettingsWarnings(userWins)).toEqual(
      expect.arrayContaining([expect.stringContaining('managed.database')]),
    );

    fs.writeFileSync(
      systemFile,
      JSON.stringify({
        managed: {
          database: {
            url: 'jdbc:mysql://127.0.0.1:3306/system_db',
            username: 'sys_account',
          },
        },
      }),
    );
    const systemWins = loadSettings(workspaceDir, {
      consumeCorruptionEnvVars: false,
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    expect(systemWins.merged.managed?.database).toMatchObject({
      url: 'jdbc:mysql://127.0.0.1:3306/system_db',
      username: 'sys_account',
    });
  });

  it('strips workspace managed.javaHome with a warning while honoring User and System scopes', () => {
    const root = makeTempDir();
    const userHome = path.join(root, 'user-qwen');
    const systemFile = path.join(root, 'system', 'settings.json');
    const defaultsFile = path.join(root, 'system', 'system-defaults.json');
    const workspaceDir = path.join(root, 'repo');

    fs.mkdirSync(userHome, { recursive: true });
    fs.mkdirSync(path.dirname(systemFile), { recursive: true });
    fs.mkdirSync(path.join(workspaceDir, '.qwen'), { recursive: true });

    fs.writeFileSync(
      path.join(userHome, 'settings.json'),
      JSON.stringify({ managed: { javaHome: '/user/jdk-21' } }),
    );
    fs.writeFileSync(
      path.join(workspaceDir, '.qwen', 'settings.json'),
      JSON.stringify({ managed: { javaHome: '/untrusted/jdk-21' } }),
    );

    vi.stubEnv('QWEN_HOME', userHome);
    vi.stubEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', systemFile);
    vi.stubEnv('QWEN_CODE_SYSTEM_DEFAULTS_PATH', defaultsFile);

    const userWins = loadSettings(workspaceDir, {
      consumeCorruptionEnvVars: false,
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    expect(userWins.merged.managed?.javaHome).toBe('/user/jdk-21');
    expect(getSettingsWarnings(userWins)).toEqual(
      expect.arrayContaining([expect.stringContaining('managed.javaHome')]),
    );

    fs.writeFileSync(
      systemFile,
      JSON.stringify({ managed: { javaHome: '/system/jdk-21' } }),
    );
    const systemWins = loadSettings(workspaceDir, {
      consumeCorruptionEnvVars: false,
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    expect(systemWins.merged.managed?.javaHome).toBe('/system/jdk-21');
  });
});
