/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { QWEN_SUBSCRIPTION_BASE_URL } from '@qwen-code/qwen-code-core/qwen/oauth-config.js';
import {
  loadSettings,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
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

function makeLoadedSnapshot(userSettings: Record<string, unknown>) {
  const workspaceSettings: Record<string, unknown> = {};
  return {
    merged: userSettings,
    isTrusted: true,
    user: { settings: userSettings, originalSettings: userSettings },
    workspace: {
      settings: workspaceSettings,
      originalSettings: workspaceSettings,
    },
    forScope: (scope: SettingScope) =>
      scope === SettingScope.User
        ? { settings: userSettings, originalSettings: userSettings }
        : { settings: workspaceSettings, originalSettings: workspaceSettings },
  } as never;
}

const modelProviders = {
  openai: [
    {
      id: 'fast-only-model',
      name: 'Fast Only',
      baseUrl: 'https://fast.example/v1',
      fastOnly: true,
    },
    {
      id: 'vision-only-model',
      name: 'Vision Only',
      baseUrl: 'https://vision.example/v1',
      visionOnly: true,
    },
    {
      id: 'normal-model',
      name: 'Normal',
      baseUrl: 'https://normal.example/v1',
    },
  ],
  'qwen-subscription': [
    {
      id: 'qwen-sub-fast',
      name: 'Sub Fast',
      subscriptionScenes: ['fast'],
    },
    {
      id: 'qwen-sub-compact',
      name: 'Sub Compact',
      subscriptionScenes: ['compaction'],
    },
  ],
};

describe('aux-model REST write validation', () => {
  it('rejects ineligible and unknown bare ids and unmatched subscription selectors', async () => {
    const {
      app,
      persistSetting,
      persistSettings,
      broadcastSettingsChanged,
      syncAuxModel,
    } = makeApp({ userSettings: { modelProviders } });

    for (const [key, value] of [
      ['compactionModel', 'fast-only-model'],
      ['fastModel', 'vision-only-model'],
      ['fastModel', 'missing-model'],
      ['fastModel', 'qwen-subscription:does-not-exist'],
      ['compactionModel', 'qwen-subscription:does-not-exist'],
      [
        'fastModel',
        'qwen-subscription:qwen-sub-fast\0https://wrong.example/v1',
      ],
      [
        'compactionModel',
        'qwen-subscription:qwen-sub-compact\0https://wrong.example/v1',
      ],
    ] as const) {
      const response = await request(app).post('/workspace/settings').send({
        scope: 'workspace',
        key,
        value,
      });
      expect(response.status, `${key}=${value}`).toBe(500);
      expect(response.body).toMatchObject({ code: 'persist_error' });
    }
    expect(persistSetting).not.toHaveBeenCalled();
    expect(persistSettings).not.toHaveBeenCalled();
    expect(broadcastSettingsChanged).not.toHaveBeenCalled();
    expect(syncAuxModel).not.toHaveBeenCalled();
  });

  it('canonicalizes bare subscription ids and writes the companion provider snapshot', async () => {
    const {
      app,
      persistSetting,
      persistSettings,
      broadcastSettingsChanged,
      syncAuxModel,
    } = makeApp({ userSettings: { modelProviders } });
    vi.mocked(loadSettings).mockReturnValue(
      makeLoadedSnapshot({ modelProviders }),
    );
    const canonical = `qwen-subscription:qwen-sub-compact\0${QWEN_SUBSCRIPTION_BASE_URL}`;

    const response = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'compactionModel',
      value: 'qwen-sub-compact',
    });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      key: 'compactionModel',
      scope: 'user',
      value: canonical,
      requiresRestart: false,
    });
    expect(persistSetting).not.toHaveBeenCalled();
    expect(persistSettings).toHaveBeenCalledOnce();
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'compactionModel',
      canonical,
      'user',
      undefined,
    );
    expect(syncAuxModel).toHaveBeenCalledWith(
      SettingScope.User,
      'compactionModel',
      'POST /workspace/settings',
    );
  });

  it('accepts a subscription selector whose explicit baseUrl matches the subscription endpoint', async () => {
    const { app, persistSetting, persistSettings } = makeApp({
      userSettings: { modelProviders },
    });
    vi.mocked(loadSettings).mockReturnValue(
      makeLoadedSnapshot({ modelProviders }),
    );
    const matching = `qwen-subscription:qwen-sub-fast\0${QWEN_SUBSCRIPTION_BASE_URL}`;

    const response = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'fastModel',
      value: matching,
    });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      key: 'fastModel',
      scope: 'user',
      value: matching,
      requiresRestart: false,
    });
    expect(persistSetting).not.toHaveBeenCalled();
    expect(persistSettings).toHaveBeenCalledOnce();
  });
});
