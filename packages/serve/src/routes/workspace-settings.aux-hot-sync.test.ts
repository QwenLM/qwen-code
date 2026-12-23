/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import {
  loadSettings,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import { registerWorkspaceQualifiedSettingsRoutes } from './workspace-settings.js';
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
  const modelProviders = {
    openai: [
      {
        id: 'qwen3-coder-flash',
        name: 'Qwen3 Coder Flash',
        baseUrl: 'https://models.example/v1',
      },
      { id: 'qwen-plus', name: 'Qwen Plus' },
      { id: 'qwen-turbo', name: 'Qwen Turbo' },
    ],
  };
  const userSettings = { modelProviders };
  vi.mocked(loadSettings).mockReturnValue({
    merged: userSettings,
    user: { settings: userSettings, originalSettings: userSettings },
    workspace: { settings: {}, originalSettings: {} },
    forScope: vi.fn((scope: SettingScope) =>
      scope === SettingScope.User
        ? { settings: userSettings, originalSettings: userSettings }
        : { settings: {}, originalSettings: {} },
    ),
  } as never);
});

describe('auxiliary model hot-sync on workspace settings routes', () => {
  it.each([
    ['fastModel', 'user'],
    ['fastModel', 'workspace'],
    ['compactionModel', 'user'],
    ['compactionModel', 'workspace'],
  ] as const)(
    'syncs %s on primary POST (%s scope) after persistence',
    async (key, scope) => {
      const { app, persistSetting, syncAuxModel } = makeApp();
      const value = 'openai:qwen3-coder-flash\0https://models.example/v1';

      const response = await request(app)
        .post('/workspace/settings')
        .send({ scope, key, value });

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        key,
        scope,
        value,
        requiresRestart: false,
      });
      expect(syncAuxModel).toHaveBeenCalledExactlyOnceWith(
        scope === 'user' ? SettingScope.User : SettingScope.Workspace,
        key,
        'POST /workspace/settings',
      );
      expect(persistSetting.mock.invocationCallOrder[0]!).toBeLessThan(
        syncAuxModel.mock.invocationCallOrder[0]!,
      );
    },
  );

  it.each([
    ['fastModel', 'user'],
    ['fastModel', 'workspace'],
    ['compactionModel', 'user'],
    ['compactionModel', 'workspace'],
  ] as const)(
    'syncs %s on primary DELETE (%s scope) and flips requiresRestart on sync failure',
    async (key, scope) => {
      const { app, syncAuxModel } = makeApp({ imageSyncStatus: 'failed' });

      const response = await request(app).delete(
        `/workspace/settings?scope=${scope}&key=${key}`,
      );

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        key,
        scope,
        unset: true,
        requiresRestart: true,
      });
      expect(syncAuxModel).toHaveBeenCalledExactlyOnceWith(
        scope === 'user' ? SettingScope.User : SettingScope.Workspace,
        key,
        'DELETE /workspace/settings',
      );
    },
  );

  it.each(['fastModel', 'compactionModel'] as const)(
    'reports requiresRestart when primary POST %s sync fails or throws',
    async (key) => {
      const { app, syncAuxModel } = makeApp();
      syncAuxModel.mockRejectedValueOnce(new Error('reload boom'));

      const response = await request(app)
        .post('/workspace/settings')
        .send({ scope: 'workspace', key, value: 'openai:qwen-plus' });

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        key,
        scope: 'workspace',
        value: 'openai:qwen-plus',
        requiresRestart: true,
      });
    },
  );

  it.each(['fastModel', 'compactionModel'] as const)(
    'syncs %s on qualified POST and DELETE only on the resolved runtime without touching primary',
    async (key) => {
      const app = express();
      app.use(express.json());
      const primaryReload = vi.fn().mockResolvedValue({ status: 'applied' });
      const secondaryReload = vi.fn().mockResolvedValue({ status: 'applied' });
      const persistSetting = vi.fn().mockResolvedValue(undefined);

      const makeEntry = (
        workspaceCwd: string,
        reloadModelProviders: ReturnType<typeof vi.fn>,
      ) => ({
        state: 'active',
        current: {
          runtime: {
            trusted: true,
            env: { effectiveEnv: {} },
            workspaceCwd,
            routeFileSystemFactory: {},
            bridge: {
              sessionCount: 1,
              invokeWorkspaceCommand: vi.fn(),
              publishWorkspaceEvent: vi.fn(),
            },
            workspaceService: { reloadModelProviders },
            generationGuard: undefined,
          },
        },
      });

      const primaryEntry = makeEntry('/primary-workspace', primaryReload);
      const secondaryEntry = makeEntry('/secondary-workspace', secondaryReload);

      registerWorkspaceQualifiedSettingsRoutes(app, {
        mutate: () => (_req, _res, next) => next(),
        safeBody: (req) =>
          req.body && typeof req.body === 'object' ? req.body : {},
        persistSetting,
        persistSettings: vi.fn().mockResolvedValue(undefined),
        invalidateServeFeaturesCache: vi.fn(),
        workspaceRegistry: {
          getEntryByWorkspaceId: (id: string) =>
            id === 'secondary'
              ? secondaryEntry
              : id === 'primary'
                ? primaryEntry
                : undefined,
          listAll: () => [
            primaryEntry.current.runtime,
            secondaryEntry.current.runtime,
          ],
        } as unknown as Parameters<
          typeof registerWorkspaceQualifiedSettingsRoutes
        >[1]['workspaceRegistry'],
      });

      const postRes = await request(app)
        .post('/workspaces/secondary/settings')
        .send({ scope: 'workspace', key, value: 'openai:qwen-turbo' });

      expect(postRes.status).toBe(200);
      expect(postRes.body).toMatchObject({
        key,
        scope: 'workspace',
        value: 'openai:qwen-turbo',
        requiresRestart: false,
      });
      expect(secondaryReload).toHaveBeenCalledExactlyOnceWith({
        route: `POST /workspaces/:workspace/settings ${key}`,
        workspaceCwd: '/secondary-workspace',
      });
      expect(primaryReload).not.toHaveBeenCalled();

      secondaryReload.mockClear();
      secondaryReload.mockResolvedValueOnce({ status: 'failed' });

      const deleteRes = await request(app).delete(
        `/workspaces/secondary/settings?scope=workspace&key=${key}`,
      );

      expect(deleteRes.status).toBe(200);
      expect(deleteRes.body).toEqual({
        key,
        scope: 'workspace',
        unset: true,
        requiresRestart: true,
      });
      expect(secondaryReload).toHaveBeenCalledExactlyOnceWith({
        route: `DELETE /workspaces/:workspace/settings ${key}`,
        workspaceCwd: '/secondary-workspace',
      });
      expect(primaryReload).not.toHaveBeenCalled();
    },
  );
});

describe('model.reasoningEffort none option on Web Shell settings routes', () => {
  it('exposes none (Off) first on GET /workspace/settings and accepts none on POST', async () => {
    const { app, persistSetting } = makeApp();

    const getRes = await request(app).get('/workspace/settings');
    expect(getRes.status).toBe(200);
    const descriptor = (
      getRes.body.settings as Array<{
        key: string;
        options?: Array<{ value: string; label: string }>;
      }>
    ).find((s) => s.key === 'model.reasoningEffort');
    expect(descriptor?.options?.[0]).toEqual({ value: 'none', label: 'Off' });
    expect(descriptor?.options?.map((o) => o.value)).toEqual([
      'none',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);

    const postRes = await request(app)
      .post('/workspace/settings')
      .send({ scope: 'user', key: 'model.reasoningEffort', value: 'none' });
    expect(postRes.status).toBe(200);
    expect(postRes.body).toMatchObject({
      key: 'model.reasoningEffort',
      scope: 'user',
      value: 'none',
    });
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.User,
      'model.reasoningEffort',
      'none',
    );

    const badRes = await request(app)
      .post('/workspace/settings')
      .send({ scope: 'user', key: 'model.reasoningEffort', value: 'ultra' });
    expect(badRes.status).toBe(400);
    expect(badRes.body.code).toBe('invalid_value');
    expect(badRes.body.error).toContain('none');
  });

  it('exposes and accepts none on workspace-qualified /workspaces/:workspace/settings', async () => {
    const { app, persistSetting } = makeQualifiedApp();

    const getRes = await request(app).get('/workspaces/secondary/settings');
    expect(getRes.status).toBe(200);
    const descriptor = (
      getRes.body.settings as Array<{
        key: string;
        options?: Array<{ value: string; label: string }>;
      }>
    ).find((s) => s.key === 'model.reasoningEffort');
    expect(descriptor?.options?.[0]).toEqual({ value: 'none', label: 'Off' });

    const postRes = await request(app)
      .post('/workspaces/secondary/settings')
      .send({
        scope: 'workspace',
        key: 'model.reasoningEffort',
        value: 'none',
      });
    expect(postRes.status).toBe(200);
    expect(postRes.body).toMatchObject({
      key: 'model.reasoningEffort',
      scope: 'workspace',
      value: 'none',
    });
    expect(persistSetting).toHaveBeenCalledWith(
      '/selected-workspace',
      SettingScope.Workspace,
      'model.reasoningEffort',
      'none',
      expect.any(Function),
    );
  });
});
