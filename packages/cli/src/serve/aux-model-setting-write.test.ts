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

function makeLoadedSettings(
  userSettings: Record<string, unknown>,
  workspaceSettings: Record<string, unknown> = {},
) {
  const merged = { ...userSettings, ...workspaceSettings };
  return {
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
  } as never;
}

function mockLoadedSettings(
  userSettings: Record<string, unknown>,
  workspaceSettings: Record<string, unknown> = {},
) {
  vi.mocked(loadSettings).mockReturnValue(
    makeLoadedSettings(userSettings, workspaceSettings),
  );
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

  it('passes through non-aux keys and empty values without loading settings', () => {
    expect(
      resolveAuxModelSettingWrites({
        workspace: '/ws',
        scope: SettingScope.Workspace,
        key: 'visionModel',
        value: 'openai:qwen-vl',
        workspaceTrusted: true,
      }),
    ).toEqual({ persistedValue: 'openai:qwen-vl' });

    expect(
      resolveAuxModelSettingWrites({
        workspace: '/ws',
        scope: SettingScope.Workspace,
        key: 'fastModel',
        value: '',
        workspaceTrusted: true,
      }),
    ).toEqual({ persistedValue: '' });

    expect(loadSettings).not.toHaveBeenCalled();
  });

  it('validates plain and colon selectors and preserves a matching persisted endpoint pin', () => {
    const modelProviders = {
      [AuthType.USE_OPENAI]: [
        {
          id: 'qwen-turbo',
          name: 'Qwen Turbo',
          baseUrl: 'https://a.example/v1',
        },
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
        value: 'openai:qwen-turbo',
        workspaceTrusted: true,
      }),
    ).toEqual({ persistedValue: 'openai:qwen-turbo' });

    expect(() =>
      resolveAuxModelSettingWrites({
        workspace: '/ws',
        scope: SettingScope.Workspace,
        key: 'compactionModel',
        value: 'openai:fast-only-model',
        workspaceTrusted: true,
      }),
    ).toThrow('Compaction model is not eligible for compaction');

    expect(() =>
      resolveAuxModelSettingWrites({
        workspace: '/ws',
        scope: SettingScope.Workspace,
        key: 'fastModel',
        value: 'openai:vision-only-model',
        workspaceTrusted: true,
      }),
    ).toThrow('Fast model is not eligible for fast tasks');

    expect(() =>
      resolveAuxModelSettingWrites({
        workspace: '/ws',
        scope: SettingScope.Workspace,
        key: 'fastModel',
        value: 'not-a-model',
        workspaceTrusted: true,
      }),
    ).toThrow('Fast model is unavailable');

    mockLoadedSettings({
      modelProviders: {
        [AuthType.USE_OPENAI]: [
          {
            id: 'qwen-turbo',
            name: 'Qwen Turbo A',
            baseUrl: 'https://a.example/v1',
          },
          {
            id: 'qwen-turbo',
            name: 'Qwen Turbo B',
            baseUrl: 'https://b.example/v1',
          },
        ],
      },
      fastModel: 'openai:qwen-turbo\0https://a.example/v1',
    });
    expect(
      resolveAuxModelSettingWrites({
        workspace: '/ws',
        scope: SettingScope.Workspace,
        key: 'fastModel',
        value: 'qwen-turbo',
        workspaceTrusted: true,
      }),
    ).toEqual({
      persistedValue: 'openai:qwen-turbo\0https://a.example/v1',
    });

    mockLoadedSettings({
      modelProviders: {
        [AuthType.USE_OPENAI]: [
          {
            id: 'qwen-turbo',
            name: 'Qwen Turbo Rotated',
            baseUrl: 'https://new.example/v1',
          },
        ],
      },
      fastModel: 'openai:qwen-turbo\0https://old.example/v1',
    });
    expect(
      resolveAuxModelSettingWrites({
        workspace: '/ws',
        scope: SettingScope.Workspace,
        key: 'fastModel',
        value: 'qwen-turbo',
        workspaceTrusted: true,
      }),
    ).toEqual({
      persistedValue: 'openai:qwen-turbo\0https://new.example/v1',
    });

    const spy = vi
      .spyOn(ModelsConfig.prototype, 'getAllConfiguredModels')
      .mockReturnValueOnce([
        {
          id: 'shared-id',
          label: 'OpenAI Shared',
          authType: AuthType.USE_OPENAI,
          registryBaseUrl: 'https://proxy.example/v1',
        } as never,
        {
          id: 'shared-id',
          label: 'OAuth Shared',
          authType: AuthType.QWEN_OAUTH,
          registryBaseUrl: 'https://proxy.example/v1',
        } as never,
      ]);
    mockLoadedSettings({
      fastModel: 'openai:shared-id\0https://proxy.example/v1',
    });
    try {
      expect(
        resolveAuxModelSettingWrites({
          workspace: '/ws',
          scope: SettingScope.Workspace,
          key: 'fastModel',
          value: 'shared-id',
          workspaceTrusted: true,
        }),
      ).toEqual({
        persistedValue: 'openai:shared-id\0https://proxy.example/v1',
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('rejects non-chat and runtime models and applies the scene-less subscription fallback', () => {
    const modelProviders = {
      [AuthType.USE_OPENAI]: [
        { id: 'voice-only-model', name: 'Voice Only', voiceOnly: true },
        { id: 'image-only-model', name: 'Image Only', imageOnly: true },
      ],
      [AuthType.QWEN_SUBSCRIPTION]: [
        {
          id: 'sub-chat-no-scenes',
          name: 'Sub Chat',
          subscriptionChatModel: true,
        },
        {
          id: 'sub-nonchat-no-scenes',
          name: 'Sub NonChat',
          subscriptionChatModel: false,
        },
      ],
    };
    mockLoadedSettings({ modelProviders });

    expect(() =>
      resolveAuxModelSettingWrites({
        workspace: '/ws',
        scope: SettingScope.Workspace,
        key: 'fastModel',
        value: 'voice-only-model(openai)',
        workspaceTrusted: true,
      }),
    ).toThrow('Fast model ACP route is unavailable');

    expect(() =>
      resolveAuxModelSettingWrites({
        workspace: '/ws',
        scope: SettingScope.Workspace,
        key: 'fastModel',
        value: 'image-only-model(openai)',
        workspaceTrusted: true,
      }),
    ).toThrow('Fast model ACP route is unavailable');

    const chatResult = resolveAuxModelSettingWrites({
      workspace: '/ws',
      scope: SettingScope.Workspace,
      key: 'fastModel',
      value: 'sub-chat-no-scenes(qwen-subscription)',
      workspaceTrusted: true,
    });
    expect(chatResult.persistedValue).toBe(
      `qwen-subscription:sub-chat-no-scenes\0${QWEN_SUBSCRIPTION_BASE_URL}`,
    );
    expect(typeof chatResult.companionWriteFactory).toBe('function');

    expect(() =>
      resolveAuxModelSettingWrites({
        workspace: '/ws',
        scope: SettingScope.Workspace,
        key: 'fastModel',
        value: 'sub-nonchat-no-scenes(qwen-subscription)',
        workspaceTrusted: true,
      }),
    ).toThrow('Fast model ACP route is unavailable');
  });

  it('rejects runtime snapshot models even when a direct ACP selector matches', () => {
    mockLoadedSettings({});
    const spy = vi
      .spyOn(ModelsConfig.prototype, 'getAllConfiguredModels')
      .mockReturnValueOnce([
        {
          id: 'runtime-model',
          label: 'Runtime Model',
          authType: AuthType.USE_OPENAI,
          isRuntimeModel: true,
        } as never,
      ]);
    try {
      expect(() =>
        resolveAuxModelSettingWrites({
          workspace: '/ws',
          scope: SettingScope.Workspace,
          key: 'fastModel',
          value: 'runtime-model(openai)',
          workspaceTrusted: true,
        }),
      ).toThrow('Fast model ACP route is unavailable');
    } finally {
      spy.mockRestore();
    }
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

  it('validates bare model ids against configured models and rejects ineligible, unknown, or ambiguous ids', () => {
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
        { id: 'shared', name: 'A', baseUrl: 'https://a.example/v1' },
        { id: 'shared', name: 'B', baseUrl: 'https://b.example/v1' },
      ],
    };
    mockLoadedSettings({ modelProviders });

    expect(
      resolveAuxModelSettingWrites({
        workspace: '/ws',
        scope: SettingScope.Workspace,
        key: 'fastModel',
        value: 'fast-only-model',
        workspaceTrusted: true,
      }),
    ).toEqual({ persistedValue: 'fast-only-model' });

    expect(() =>
      resolveAuxModelSettingWrites({
        workspace: '/ws',
        scope: SettingScope.Workspace,
        key: 'compactionModel',
        value: 'fast-only-model',
        workspaceTrusted: true,
      }),
    ).toThrow('Compaction model is not eligible for compaction');

    expect(() =>
      resolveAuxModelSettingWrites({
        workspace: '/ws',
        scope: SettingScope.Workspace,
        key: 'fastModel',
        value: 'vision-only-model',
        workspaceTrusted: true,
      }),
    ).toThrow('Fast model is not eligible for fast tasks');

    expect(() =>
      resolveAuxModelSettingWrites({
        workspace: '/ws',
        scope: SettingScope.Workspace,
        key: 'fastModel',
        value: 'missing-model',
        workspaceTrusted: true,
      }),
    ).toThrow('Fast model is unavailable');

    expect(() =>
      resolveAuxModelSettingWrites({
        workspace: '/ws',
        scope: SettingScope.Workspace,
        key: 'compactionModel',
        value: 'shared',
        workspaceTrusted: true,
      }),
    ).toThrow('Compaction model is unavailable');
  });

  it('canonicalizes bare subscription ids with companion snapshots and rejects unmatched subscription selectors', () => {
    const subFastEntry = {
      id: 'qwen-sub-fast',
      name: 'Qwen Sub Fast',
      subscriptionScenes: ['fast'] as const,
    };
    const subCompactionEntry = {
      id: 'qwen-sub-compact',
      name: 'Qwen Sub Compact',
      subscriptionScenes: ['compaction'] as const,
    };
    const modelProviders = {
      [AuthType.QWEN_SUBSCRIPTION]: [subFastEntry, subCompactionEntry],
    };
    mockLoadedSettings({ modelProviders });

    const bareResult = resolveAuxModelSettingWrites({
      workspace: '/ws',
      scope: SettingScope.User,
      key: 'fastModel',
      value: 'qwen-sub-fast',
      workspaceTrusted: true,
    });
    expect(bareResult.persistedValue).toBe(
      `qwen-subscription:qwen-sub-fast\0${QWEN_SUBSCRIPTION_BASE_URL}`,
    );
    expect(typeof bareResult.companionWriteFactory).toBe('function');
    const writes = bareResult.companionWriteFactory?.(
      makeLoadedSettings({ modelProviders }),
    );
    expect(writes?.[0]?.value).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'qwen-sub-fast' }),
        expect.objectContaining({ id: 'qwen-sub-compact' }),
      ]),
    );

    expect(() =>
      resolveAuxModelSettingWrites({
        workspace: '/ws',
        scope: SettingScope.User,
        key: 'compactionModel',
        value: 'qwen-sub-fast',
        workspaceTrusted: true,
      }),
    ).toThrow('Compaction model is not eligible for compaction');

    expect(() =>
      resolveAuxModelSettingWrites({
        workspace: '/ws',
        scope: SettingScope.User,
        key: 'fastModel',
        value: 'qwen-subscription:does-not-exist',
        workspaceTrusted: true,
      }),
    ).toThrow('Fast model subscription selector is unavailable');

    expect(() =>
      resolveAuxModelSettingWrites({
        workspace: '/ws',
        scope: SettingScope.User,
        key: 'compactionModel',
        value: 'qwen-subscription:does-not-exist',
        workspaceTrusted: true,
      }),
    ).toThrow('Compaction model subscription selector is unavailable');

    const matchingBaseUrl = `qwen-subscription:qwen-sub-fast\0${QWEN_SUBSCRIPTION_BASE_URL}`;
    const explicitBaseUrlResult = resolveAuxModelSettingWrites({
      workspace: '/ws',
      scope: SettingScope.User,
      key: 'fastModel',
      value: matchingBaseUrl,
      workspaceTrusted: true,
    });
    expect(explicitBaseUrlResult.persistedValue).toBe(matchingBaseUrl);
    expect(typeof explicitBaseUrlResult.companionWriteFactory).toBe('function');
    expect(() =>
      resolveAuxModelSettingWrites({
        workspace: '/ws',
        scope: SettingScope.User,
        key: 'fastModel',
        value: 'qwen-subscription:qwen-sub-fast\0https://wrong.example/v1',
        workspaceTrusted: true,
      }),
    ).toThrow('Fast model subscription selector is unavailable');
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
    expect(typeof fastResult.companionWriteFactory).toBe('function');
    const fastWrites = fastResult.companionWriteFactory?.(
      makeLoadedSettings({ modelProviders }),
    );
    expect(fastWrites).toHaveLength(1);
    expect(fastWrites?.[0]).toMatchObject({
      scope: SettingScope.User,
      key: `modelProviders.${AuthType.QWEN_SUBSCRIPTION}`,
    });
    expect(fastWrites?.[0]?.value).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'qwen-sub-fast' }),
      ]),
    );

    const freshConcurrentEntry = {
      id: 'qwen-sub-concurrent',
      name: 'Qwen Sub Concurrent',
      baseUrl: 'https://sub.example/v1',
      subscriptionScenes: ['fast', 'compaction'],
    };
    const freshWrites = fastResult.companionWriteFactory?.(
      makeLoadedSettings({
        modelProviders: {
          [AuthType.QWEN_SUBSCRIPTION]: [
            subFastEntry,
            subCompactionEntry,
            freshConcurrentEntry,
          ],
        },
      }),
    );
    expect(freshWrites?.[0]?.value).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'qwen-sub-concurrent' }),
        expect.objectContaining({ id: 'qwen-sub-fast' }),
      ]),
    );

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
    expect(typeof compactionAcpResult.companionWriteFactory).toBe('function');
    const compactionWrites = compactionAcpResult.companionWriteFactory?.(
      makeLoadedSettings({ modelProviders }),
    );
    expect(compactionWrites).toHaveLength(1);
    expect(compactionWrites?.[0]).toMatchObject({
      scope: SettingScope.User,
      key: `modelProviders.${AuthType.QWEN_SUBSCRIPTION}`,
    });
    expect(compactionWrites?.[0]?.value).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'qwen-sub-compact' }),
        expect.objectContaining({ id: 'qwen-sub-fast' }),
      ]),
    );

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
    expect(typeof colonResult.companionWriteFactory).toBe('function');

    const paddedExplicitResult = resolveAuxModelSettingWrites({
      workspace: '/ws',
      scope: SettingScope.User,
      key: 'fastModel',
      value: `  qwen-subscription:qwen-sub-fast\0${QWEN_SUBSCRIPTION_BASE_URL}  `,
      workspaceTrusted: true,
    });
    expect(paddedExplicitResult.persistedValue).toBe(
      `qwen-subscription:qwen-sub-fast\0${QWEN_SUBSCRIPTION_BASE_URL}`,
    );
    expect(typeof paddedExplicitResult.companionWriteFactory).toBe('function');
    const colonWrites = colonResult.companionWriteFactory?.(
      makeLoadedSettings({ modelProviders }),
    );
    expect(colonWrites).toHaveLength(1);
    expect(colonWrites?.[0]).toMatchObject({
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
    });
  });
});
