/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import { getAllowedKeys } from './workspace-settings.js';
import {
  LoadedSettings,
  loadSettings,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import {
  makeApp,
  makeQualifiedApp,
} from './workspace-settings.test-helpers.js';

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

describe('Web Shell auto-compaction threshold setting', () => {
  it('is served with the documented 85% default when unset', async () => {
    expect(getAllowedKeys().has('context.autoCompactThreshold')).toBe(true);
    const { app } = makeApp();
    const response = await request(app).get('/workspace/settings');
    expect(response.status).toBe(200);
    expect(response.body.settings).toContainEqual(
      expect.objectContaining({
        key: 'context.autoCompactThreshold',
        type: 'number',
        category: 'Context',
        default: 0.85,
        requiresRestart: true,
        values: expect.objectContaining({
          effective: 0.85,
          userEffective: 0.85,
        }),
      }),
    );
  });

  it('serves user/workspace overrides with workspace precedence', async () => {
    const { app } = makeApp({
      userSettings: { context: { autoCompactThreshold: 0.65 } },
      workspaceSettings: { context: { autoCompactThreshold: 0.5 } },
    });
    const response = await request(app).get('/workspace/settings');
    expect(response.status).toBe(200);
    expect(response.body.settings).toContainEqual(
      expect.objectContaining({
        key: 'context.autoCompactThreshold',
        values: expect.objectContaining({
          effective: 0.5,
          user: 0.65,
          workspace: 0.5,
        }),
      }),
    );
  });

  it.each(['user', 'workspace'] as const)(
    'accepts a %s fraction override',
    async (scope) => {
      const { app, persistSetting } = makeApp();
      const response = await request(app).post('/workspace/settings').send({
        scope,
        key: 'context.autoCompactThreshold',
        value: 0.65,
      });
      expect(response.status).toBe(200);
      expect(response.body.requiresRestart).toBe(true);
      expect(persistSetting).toHaveBeenCalledWith(
        '/workspace',
        scope === 'user' ? SettingScope.User : SettingScope.Workspace,
        'context.autoCompactThreshold',
        0.65,
      );
    },
  );

  it.each([0.01, 1])(
    'accepts the inclusive threshold limit %s',
    async (value) => {
      const { app, persistSetting } = makeApp();
      const response = await request(app).post('/workspace/settings').send({
        scope: 'workspace',
        key: 'context.autoCompactThreshold',
        value,
      });
      expect(response.status).toBe(200);
      expect(persistSetting).toHaveBeenCalledWith(
        '/workspace',
        SettingScope.Workspace,
        'context.autoCompactThreshold',
        value,
      );
    },
  );

  it('removes the workspace key from disk and reads the inherited threshold', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qwen-threshold-'));
    const path = join(dir, 'settings.json');
    try {
      writeFileSync(
        path,
        JSON.stringify({
          context: { autoCompactThreshold: 0.5 },
          ui: { theme: 'Dark' },
        }),
      );
      const read = () => {
        const workspace = JSON.parse(readFileSync(path, 'utf8'));
        const empty = { path: '', settings: {}, originalSettings: {} };
        const user = { context: { autoCompactThreshold: 0.65 } };
        return new LoadedSettings(
          empty,
          empty,
          { path: '', settings: user, originalSettings: user },
          {
            path,
            settings: workspace,
            originalSettings: structuredClone(workspace),
          },
          true,
          new Set(),
        );
      };
      const { app } = makeApp({
        afterPersist: (_, scope, key, value) =>
          read().setValue(scope, key, value),
      });
      vi.mocked(loadSettings).mockImplementation(read);
      const key = 'context.autoCompactThreshold';
      const response = await request(app)
        .delete('/workspace/settings')
        .query({ scope: 'workspace', key });
      expect(response.status).toBe(200);
      const saved = JSON.parse(readFileSync(path, 'utf8'));
      expect(saved).not.toHaveProperty(key);
      expect(saved.ui.theme).toBe('Dark');
      const status = await request(app).get('/workspace/settings');
      expect(status.body.settings).toContainEqual(
        expect.objectContaining({
          key,
          values: expect.objectContaining({ effective: 0.65, user: 0.65 }),
        }),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['/workspace/settings', '/workspaces/primary/settings'])(
    'clears only the selected override through %s',
    async (url) => {
      const qualified = url.startsWith('/workspaces/');
      const { app, persistSetting } = qualified
        ? makeQualifiedApp({ workspaceCwd: '/selected' })
        : makeApp();
      const key = 'context.autoCompactThreshold';
      const response = await request(app)
        .delete(url)
        .query({ scope: 'workspace', key });
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        key,
        unset: true,
        requiresRestart: true,
      });
      expect(persistSetting).toHaveBeenCalledWith(
        qualified ? '/selected' : '/workspace',
        SettingScope.Workspace,
        key,
        undefined,
        ...(qualified ? [expect.any(Function)] : []),
      );
    },
  );

  it.each([0, -0.5, 1.01, 1.5, '0.65', null])(
    'rejects out-of-range or non-number threshold %s without persisting it',
    async (value) => {
      const { app, persistSetting } = makeApp();
      const response = await request(app).post('/workspace/settings').send({
        scope: 'user',
        key: 'context.autoCompactThreshold',
        value,
      });
      expect(response.status).toBe(400);
      expect(persistSetting).not.toHaveBeenCalled();
    },
  );
});
