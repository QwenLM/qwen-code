/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { ModelsConfig } from '@qwen-code/qwen-code-core/models/modelsConfig.js';
import { QWEN_SUBSCRIPTION_BASE_URL } from '@qwen-code/qwen-code-core/qwen/oauth-config.js';
import { buildAcpModelOptions } from '@qwen-code/serve/support/utils/acpModelUtils.js';
import {
  loadSettings,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import {
  LIVE_RELOAD_AUX_MODEL_KEYS,
  resolveAuxModelSettingWrites,
} from './aux-model-setting-write.js';

vi.mock('@qwen-code/settings/config/settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/settings/config/settings.js')
    >();
  return {
    ...actual,
    loadSettings: vi.fn(),
  };
});

function mockLoadedSettings(
  userSettings: Record<string, unknown>,
  workspaceSettings: Record<string, unknown> = {},
) {
  const merged = { ...userSettings, ...workspaceSettings };
  vi.mocked(loadSettings).mockReturnValue({
    merged,
    user: { settings: userSettings, originalSettings: userSettings },
    workspace: {
      settings: workspaceSettings,
      originalSettings: workspaceSettings,
    },
    forScope: vi.fn((scope: SettingScope) => {
      if (scope === SettingScope.User) {
        return { settings: userSettings, originalSettings: userSettings };
      }
      if (scope === SettingScope.Workspace) {
        return {
          settings: workspaceSettings,
          originalSettings: workspaceSettings,
        };
      }
      return { settings: {}, originalSettings: {} };
    }),
  } as never);
}

describe('aux-model-setting-write', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('classifies live-reload auxiliary model keys', () => {
    expect(LIVE_RELOAD_AUX_MODEL_KEYS.has('imageModel')).toBe(true);
    expect(LIVE_RELOAD_AUX_MODEL_KEYS.has('fastModel')).toBe(true);
    expect(LIVE_RELOAD_AUX_MODEL_KEYS.has('compactionModel')).toBe(true);
    expect(LIVE_RELOAD_AUX_MODEL_KEYS.has('visionModel')).toBe(true);
    expect(LIVE_RELOAD_AUX_MODEL_KEYS.has('advisorModel')).toBe(false);
    expect(LIVE_RELOAD_AUX_MODEL_KEYS.has('voiceModel')).toBe(false);
  });

  it('passes through non-aux keys, empty values, and plain non-subscription selectors', () => {
    expect(
      resolveAuxModelSettingWrites({
        workspace: '/ws',
        scope: SettingScope.Workspace,
        key: 'fastModel',
        value: '',
        workspaceTrusted: true,
      }),
    ).toEqual({ persistedValue: '', companionWrites: [] });

    expect(
      resolveAuxModelSettingWrites({
        workspace: '/ws',
        scope: SettingScope.Workspace,
        key: 'fastModel',
        value: 'openai:qwen-turbo',
        workspaceTrusted: true,
      }),
    ).toEqual({ persistedValue: 'openai:qwen-turbo', companionWrites: [] });

    expect(loadSettings).not.toHaveBeenCalled();
  });

  it('allows fastOnly models for fastModel and rejects them for compactionModel', () => {
    const modelProviders = {
      [AuthType.USE_OPENAI]: [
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
      ],
    };
    mockLoadedSettings({ modelProviders });

    expect(
      resolveAuxModelSettingWrites({
        workspace: '/ws',
        scope: SettingScope.Workspace,
        key: 'fastModel',
        value: 'fast-only-model(openai)',
        workspaceTrusted: true,
      }),
    ).toEqual({
      persistedValue: 'openai:fast-only-model\0https://fast.example/v1',
      companionWrites: [],
    });

    expect(() =>
      resolveAuxModelSettingWrites({
        workspace: '/ws',
        scope: SettingScope.Workspace,
        key: 'compactionModel',
        value: 'fast-only-model(openai)',
        workspaceTrusted: true,
      }),
    ).toThrow('Compaction model ACP route is unavailable');

    expect(() =>
      resolveAuxModelSettingWrites({
        workspace: '/ws',
        scope: SettingScope.Workspace,
        key: 'fastModel',
        value: 'vision-only-model(openai)',
        workspaceTrusted: true,
      }),
    ).toThrow('Fast model ACP route is unavailable');
  });

  it('validates qwen-subscription scene eligibility and prepares companion provider persistence', () => {
    const subFastEntry = {
      id: 'qwen-sub-fast',
      name: 'Qwen Sub Fast',
      baseUrl: 'https://sub.example/v1',
      subscriptionScenes: ['fast'] as const,
    };
    const subCompactionEntry = {
      id: 'qwen-sub-compact',
      name: 'Qwen Sub Compact',
      baseUrl: 'https://sub.example/v1',
      subscriptionChatModel: false,
      subscriptionScenes: ['compaction'] as const,
    };
    const modelProviders = {
      [AuthType.QWEN_SUBSCRIPTION]: [subFastEntry, subCompactionEntry],
    };
    mockLoadedSettings({ modelProviders });

    const fastResult = resolveAuxModelSettingWrites({
      workspace: '/ws',
      scope: SettingScope.User,
      key: 'fastModel',
      value: 'qwen-sub-fast(qwen-subscription)',
      workspaceTrusted: true,
    });
    expect(fastResult.persistedValue).toBe(
      `qwen-subscription:qwen-sub-fast\0${QWEN_SUBSCRIPTION_BASE_URL}`,
    );
    expect(fastResult.companionWrites).toHaveLength(1);
    expect(fastResult.companionWrites[0]).toMatchObject({
      scope: SettingScope.User,
      key: `modelProviders.${AuthType.QWEN_SUBSCRIPTION}`,
    });

    const compactionAcpResult = resolveAuxModelSettingWrites({
      workspace: '/ws',
      scope: SettingScope.User,
      key: 'compactionModel',
      value: 'qwen-sub-compact(qwen-subscription)',
      workspaceTrusted: true,
    });
    expect(compactionAcpResult.persistedValue).toBe(
      `qwen-subscription:qwen-sub-compact\0${QWEN_SUBSCRIPTION_BASE_URL}`,
    );
    expect(compactionAcpResult.companionWrites).toHaveLength(1);
    expect(compactionAcpResult.companionWrites[0]).toMatchObject({
      scope: SettingScope.User,
      key: `modelProviders.${AuthType.QWEN_SUBSCRIPTION}`,
    });

    const colonResult = resolveAuxModelSettingWrites({
      workspace: '/ws',
      scope: SettingScope.Workspace,
      key: 'compactionModel',
      value: 'qwen-subscription:qwen-sub-compact',
      workspaceTrusted: true,
    });
    expect(colonResult.persistedValue).toBe(
      'qwen-subscription:qwen-sub-compact',
    );
    expect(colonResult.companionWrites).toHaveLength(1);
    expect(colonResult.companionWrites[0]).toMatchObject({
      scope: SettingScope.Workspace,
      key: `modelProviders.${AuthType.QWEN_SUBSCRIPTION}`,
    });

    expect(() =>
      resolveAuxModelSettingWrites({
        workspace: '/ws',
        scope: SettingScope.User,
        key: 'compactionModel',
        value: 'qwen-sub-fast(qwen-subscription)',
        workspaceTrusted: true,
      }),
    ).toThrow('Compaction model ACP route is unavailable');

    expect(() =>
      resolveAuxModelSettingWrites({
        workspace: '/ws',
        scope: SettingScope.User,
        key: 'compactionModel',
        value: 'qwen-subscription:qwen-sub-fast',
        workspaceTrusted: true,
      }),
    ).toThrow('Compaction model is not eligible for compaction');
  });

  it('resolves exact opaque ACP route IDs across same-id endpoints', () => {
    const modelProviders = {
      [AuthType.USE_OPENAI]: [
        { id: 'shared', name: 'A', baseUrl: 'https://a.example/v1' },
        { id: 'shared', name: 'B', baseUrl: 'https://b.example/v1' },
      ],
    };
    const route = buildAcpModelOptions(
      new ModelsConfig({
        modelProvidersConfig: modelProviders,
      }).getAllConfiguredModels(),
    ).find((o) => o.model.registryBaseUrl === 'https://b.example/v1')!.modelId;
    mockLoadedSettings({ modelProviders });

    expect(
      resolveAuxModelSettingWrites({
        workspace: '/ws',
        scope: SettingScope.Workspace,
        key: 'compactionModel',
        value: route,
        workspaceTrusted: true,
      }),
    ).toEqual({
      persistedValue: 'openai:shared\0https://b.example/v1',
      companionWrites: [],
    });
  });
});
