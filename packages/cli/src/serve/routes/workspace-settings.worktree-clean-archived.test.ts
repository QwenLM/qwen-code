/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import {
  loadSettings,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import { getAllowedKeys } from './workspace-settings.js';
import { makeApp } from './workspace-settings.test-helpers.js';

vi.mock('@qwen-code/settings/config/settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/settings/config/settings.js')
    >();
  const loadSettings = vi.fn();
  return { ...actual, loadSettings, readSettingsSnapshot: loadSettings };
});

beforeEach(() => {
  vi.mocked(loadSettings).mockReturnValue({
    merged: {},
    user: { settings: {} },
    workspace: { settings: {} },
    forScope: vi.fn().mockReturnValue({ settings: {} }),
  } as never);
});

describe('worktree.cleanArchived setting', () => {
  it('is allowed and served with its boolean default and workspace override', async () => {
    expect(getAllowedKeys().has('worktree.cleanArchived')).toBe(true);
    const { app } = makeApp({
      userSettings: { worktree: { cleanArchived: true } },
      workspaceSettings: { worktree: { cleanArchived: false } },
    });
    const response = await request(app).get('/workspace/settings');
    expect(response.status).toBe(200);
    expect(response.body.settings).toContainEqual(
      expect.objectContaining({
        key: 'worktree.cleanArchived',
        type: 'boolean',
        default: false,
        writableScopes: ['workspace', 'user'],
        values: {
          effective: false,
          user: true,
          userEffective: false,
          workspace: false,
        },
      }),
    );
  });

  it.each([
    ['user', true],
    ['workspace', false],
  ] as const)('accepts a %s boolean override', async (scope, value) => {
    const { app, persistSetting } = makeApp();
    const response = await request(app).post('/workspace/settings').send({
      scope,
      key: 'worktree.cleanArchived',
      value,
    });
    expect(response.status).toBe(200);
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      scope === 'user' ? SettingScope.User : SettingScope.Workspace,
      'worktree.cleanArchived',
      value,
    );
  });

  it.each([
    ['yes', 'invalid_value'],
    [1, 'invalid_value'],
    [null, 'missing_value'],
  ] as const)(
    'rejects non-boolean value %s without persisting it',
    async (value, code) => {
      const { app, persistSetting } = makeApp();
      const response = await request(app).post('/workspace/settings').send({
        scope: 'workspace',
        key: 'worktree.cleanArchived',
        value,
      });
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ code });
      expect(persistSetting).not.toHaveBeenCalled();
    },
  );
});
