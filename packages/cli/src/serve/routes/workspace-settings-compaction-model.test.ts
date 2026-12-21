/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { ModelsConfig } from '@qwen-code/qwen-code-core/models/modelsConfig.js';
import { buildAcpModelOptions } from '@qwen-code/serve/support/utils/acpModelUtils.js';
import {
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

describe('compactionModel daemon settings routes', () => {
  const privateUrl = 'https://user:secret@second.example/v1?token=value';
  const modelProviders = {
    openai: [
      { id: 'shared', name: 'First', baseUrl: 'https://first.example/v1' },
      { id: 'shared', name: 'Second', baseUrl: privateUrl },
    ],
  };
  const route = buildAcpModelOptions(
    new ModelsConfig({
      modelProvidersConfig: modelProviders,
    }).getAllConfiguredModels(),
  ).find((option) => option.model.registryBaseUrl === privateUrl)!.modelId;
  const pinned = `openai:shared\0${privateUrl}`;
  const publicPin = 'openai:shared\0https://second.example/v1';

  it.each([
    { label: 'primary', qualified: false, path: '/workspace/settings' },
    {
      label: 'workspace-qualified',
      qualified: true,
      path: '/workspaces/primary/settings',
    },
  ])(
    'exposes compactionModel on GET $path with scrubbed credentials and writableScopes',
    async ({ qualified, path }) => {
      vi.mocked(loadSettings).mockReturnValue({
        merged: { compactionModel: pinned },
        user: { settings: { compactionModel: pinned } },
        workspace: { settings: {} },
        forScope: vi.fn().mockReturnValue({ settings: {} }),
      } as never);
      const { app } = qualified ? makeQualifiedApp() : makeApp();

      const response = await request(app).get(path);
      expect(response.status).toBe(200);
      const descriptor = response.body.settings.find(
        (setting: { key: string }) => setting.key === 'compactionModel',
      );
      expect(descriptor).toMatchObject({
        key: 'compactionModel',
        type: 'string',
        category: 'Model',
        default: '',
        requiresRestart: false,
        writableScopes: ['workspace', 'user'],
        values: {
          effective: publicPin,
          user: publicPin,
        },
      });
      expect(JSON.stringify(descriptor)).not.toContain('secret');
      expect(JSON.stringify(descriptor)).not.toContain('token=value');
    },
  );

  it.each(['user', 'workspace'] as const)(
    'resolves an ACP compactionModel route for %s scope and scrubs credentials in responses',
    async (scope) => {
      const { app, persistSetting, broadcastSettingsChanged } = makeApp({
        userSettings: { modelProviders },
      });
      const response = await request(app).post('/workspace/settings').send({
        key: 'compactionModel',
        scope,
        value: route,
      });

      expect(response.status).toBe(200);
      expect(persistSetting).toHaveBeenCalledWith(
        '/workspace',
        scope === 'user' ? SettingScope.User : SettingScope.Workspace,
        'compactionModel',
        pinned,
      );
      expect(broadcastSettingsChanged).toHaveBeenCalledWith(
        'compactionModel',
        publicPin,
        scope,
        undefined,
      );
      expect(response.body.value).toBe(publicPin);
      expect(JSON.stringify(response.body)).not.toContain('secret');
      expect(JSON.stringify(response.body)).not.toContain('token=value');
    },
  );

  it('resolves compactionModel against the target workspace registry on workspace-qualified writes', async () => {
    const { app, persistSetting } = makeQualifiedApp({
      workspaceCwd: '/selected-workspace',
    });
    vi.mocked(loadSettings).mockImplementation(
      (workspace) =>
        ({
          merged: workspace === '/selected-workspace' ? { modelProviders } : {},
          user: { settings: {} },
          workspace: { settings: {} },
          forScope: vi.fn().mockReturnValue({ settings: {} }),
        }) as never,
    );

    const response = await request(app)
      .post('/workspaces/primary/settings')
      .send({
        key: 'compactionModel',
        scope: 'workspace',
        value: route,
      });

    expect(response.status).toBe(200);
    expect(persistSetting).toHaveBeenCalledWith(
      '/selected-workspace',
      SettingScope.Workspace,
      'compactionModel',
      pinned,
      expect.any(Function),
    );
    expect(loadSettings).toHaveBeenCalledWith('/selected-workspace', {
      skipLoadEnvironment: true,
      skipWorkspaceSettings: false,
      workspaceTrusted: true,
    });
  });

  it('rejects an unavailable ACP compactionModel route without persisting or broadcasting', async () => {
    const { app, persistSetting, broadcastSettingsChanged } = makeApp();
    const response = await request(app).post('/workspace/settings').send({
      key: 'compactionModel',
      scope: 'workspace',
      value: 'qwen-route:v1:stale',
    });

    expect(response.status).toBe(500);
    expect(persistSetting).not.toHaveBeenCalled();
    expect(broadcastSettingsChanged).not.toHaveBeenCalled();
  });

  it.each([
    { path: '/workspace/settings', scope: 'user', qualified: false },
    {
      path: '/workspaces/primary/settings',
      scope: 'workspace',
      qualified: true,
    },
  ] as const)(
    'unsets compactionModel via DELETE $path',
    async ({ path, scope, qualified }) => {
      const { app, persistSetting } = qualified
        ? makeQualifiedApp({ workspaceCwd: '/selected-workspace' })
        : makeApp();

      const response = await request(app).delete(path).send({
        key: 'compactionModel',
        scope,
      });

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        key: 'compactionModel',
        scope,
        unset: true,
      });
      expect(persistSetting).toHaveBeenCalledWith(
        qualified ? '/selected-workspace' : '/workspace',
        scope === 'user' ? SettingScope.User : SettingScope.Workspace,
        'compactionModel',
        undefined,
        ...(qualified ? [expect.any(Function)] : []),
      );
    },
  );
});
