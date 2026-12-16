/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { discoverProviderModels } from '@qwen-code/qwen-code-core/providers/model-discovery.js';
import {
  CODING_PLAN_CHINA_BASE_URL,
  CODING_PLAN_ENV_KEY,
  CODING_PLAN_GLOBAL_BASE_URL,
  codingPlanProvider,
} from '@qwen-code/qwen-code-core/providers/presets/alibaba-coding-plan.js';
import {
  TOKEN_PLAN_BASE_URL,
  TOKEN_PLAN_ENV_KEY,
  TOKEN_PLAN_GLOBAL_BASE_URL,
  tokenPlanProvider,
} from '@qwen-code/qwen-code-core/providers/presets/alibaba-token-plan.js';
import {
  buildProviderTemplate,
  computeModelListVersion,
  PROVIDER_METADATA_NS,
} from '@qwen-code/qwen-code-core/providers/provider-config.js';
import {
  LoadedSettings,
  SettingScope,
  type SettingsFile,
} from '@qwen-code/settings/config/settings.js';
import { setNestedPropertySafe } from '@qwen-code/settings/config/settingsUtils.js';
import { useProviderUpdates } from './useProviderUpdates.js';

vi.mock('@qwen-code/qwen-code-core/providers/model-discovery.js', () => ({
  discoverProviderModels: vi.fn(),
}));

vi.mock(
  '@qwen-code/settings/config/settingsUtils.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/settings/config/settingsUtils.js')
      >();
    return {
      ...actual,
      backupSettingsFile: vi.fn(),
      restoreSettingsFromBackup: vi.fn(),
      cleanupSettingsBackup: vi.fn(),
    };
  },
);

const chinaTemplate = buildProviderTemplate(
  codingPlanProvider,
  CODING_PLAN_CHINA_BASE_URL,
);
const chinaVersion = computeModelListVersion(chinaTemplate);

const tokenTemplate = buildProviderTemplate(
  tokenPlanProvider,
  TOKEN_PLAN_BASE_URL,
);
const tokenVersion = computeModelListVersion(tokenTemplate);

const METADATA_KEY = 'coding-plan';
const TOKEN_METADATA_KEY = 'token-plan';

describe('useProviderUpdates', () => {
  let userSettingsFile:
    | {
        settings: Record<string, unknown>;
        originalSettings: Record<string, unknown>;
        path: string;
      }
    | undefined;
  const mockSettings = {
    merged: {
      modelProviders: {} as Record<string, unknown>,
      [PROVIDER_METADATA_NS]: {} as Record<string, unknown>,
    } as Record<string, unknown>,
    setValue: vi.fn(),
    setValues: vi.fn(),
    forScope: vi.fn((scope: SettingScope) =>
      scope === SettingScope.User
        ? mockSettings.user
        : scope === SettingScope.Workspace
          ? mockSettings.workspace
          : scope === SettingScope.System
            ? mockSettings.system
            : mockSettings.systemDefaults,
    ),
    recomputeMerged: vi.fn(),
    isTrusted: true,
    workspace: {
      settings: {},
      originalSettings: {},
      path: '/tmp/workspace-settings.json',
    },
    system: {
      settings: {},
      originalSettings: {},
      path: '/tmp/system-settings.json',
    },
    systemDefaults: {
      settings: {},
      originalSettings: {},
      path: '/tmp/default-settings.json',
    },
    get user() {
      return (userSettingsFile ??= {
        settings: mockSettings.merged,
        originalSettings: structuredClone(mockSettings.merged),
        path: '/tmp/settings.json',
      });
    },
  };

  const mockModelsConfig = {
    syncAfterAuthRefresh: vi.fn(),
  };

  const mockConfig = {
    reloadModelProvidersConfig: vi.fn(),
    refreshAuth: vi.fn(),
    getContentGeneratorConfig: vi.fn().mockReturnValue({
      authType: AuthType.USE_OPENAI,
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      apiKeyEnvKey: CODING_PLAN_ENV_KEY,
    }),
    getModel: vi.fn().mockReturnValue('qwen3.5-plus'),
    getModelsConfig: vi.fn(() => mockModelsConfig),
  };

  const mockAddItem = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    userSettingsFile = undefined;
    mockSettings.workspace.settings = {};
    mockSettings.workspace.originalSettings = {};
    const persistValue = (scope: SettingScope, key: string, value: unknown) => {
      const settingsFile = mockSettings.forScope(scope);
      setNestedPropertySafe(settingsFile.settings, key, value);
      setNestedPropertySafe(settingsFile.originalSettings, key, value);
    };
    mockSettings.setValue.mockReset().mockImplementation(persistValue);
    mockSettings.setValues
      .mockReset()
      .mockImplementation(
        (
          batch: Array<{ scope: SettingScope; key: string; value: unknown }>,
        ) => {
          for (const { scope, key, value } of batch)
            persistValue(scope, key, value);
        },
      );
    mockSettings.merged['modelProviders'] = {};
    mockSettings.merged[PROVIDER_METADATA_NS] = {};
    mockConfig.getContentGeneratorConfig.mockReturnValue({
      authType: AuthType.USE_OPENAI,
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      apiKeyEnvKey: CODING_PLAN_ENV_KEY,
    });
    mockConfig.getModel.mockReturnValue('qwen3.5-plus');
    mockModelsConfig.syncAfterAuthRefresh.mockReset();
    delete process.env[CODING_PLAN_ENV_KEY];
    delete process.env[TOKEN_PLAN_ENV_KEY];
    vi.mocked(discoverProviderModels).mockResolvedValue(null);
  });

  it.each(['update', 'skip', 'later'] as const)(
    'keeps global provider updates in User when the workspace owns a subscription selection (%s)',
    async (choice) => {
      mockSettings.workspace.settings = {
        security: { auth: { selectedType: 'qwen-subscription' } },
        model: { name: 'subscription-model' },
      };
      mockSettings.merged['modelProviders'] = {
        [AuthType.USE_OPENAI]: chinaTemplate,
      };
      mockSettings.merged[PROVIDER_METADATA_NS] = {
        [METADATA_KEY]: {
          baseUrl: CODING_PLAN_CHINA_BASE_URL,
          version: 'old-version-hash',
        },
      };
      const { result } = renderHook(() =>
        useProviderUpdates(
          mockSettings as never,
          mockConfig as never,
          mockAddItem,
        ),
      );
      await waitFor(() =>
        expect(result.current.providerUpdateRequest).toBeDefined(),
      );
      await result.current.providerUpdateRequest!.onConfirm(choice);
      expect(mockSettings.workspace.settings).toEqual({
        security: { auth: { selectedType: 'qwen-subscription' } },
        model: { name: 'subscription-model' },
      });
      for (const [scope] of mockSettings.setValue.mock.calls)
        expect(scope).toBe(SettingScope.User);
      for (const [writes] of mockSettings.setValues.mock.calls)
        for (const write of writes) expect(write.scope).toBe(SettingScope.User);
      expect(
        mockSettings.setValue.mock.calls.length +
          mockSettings.setValues.mock.calls.length,
      ).toBeGreaterThan(0);
    },
  );

  it('does not show update prompt when no version is stored', () => {
    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    expect(result.current.providerUpdateRequest).toBeUndefined();
  });

  it('does not show update prompt when versions match', () => {
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: chinaVersion,
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: chinaTemplate,
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    expect(result.current.providerUpdateRequest).toBeUndefined();
  });

  it('uses the stored non-default base URL when versions match', () => {
    const globalTemplate = buildProviderTemplate(
      codingPlanProvider,
      CODING_PLAN_GLOBAL_BASE_URL,
    );
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_GLOBAL_BASE_URL,
      version: computeModelListVersion(globalTemplate),
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: globalTemplate,
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    expect(result.current.providerUpdateRequest).toBeUndefined();
  });

  it('shows update prompt with structured diff when versions differ', async () => {
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: chinaTemplate,
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });

    const entry = result.current.providerUpdateRequest?.entries[0];
    expect(entry?.providerLabel).toContain('Coding Plan');
    expect(entry?.diff).toBeDefined();
    expect(entry?.diff.currentModelAffected).toBe(false);
  });

  it('excludes user-added custom models from the diff', async () => {
    mockConfig.getModel.mockReturnValue('my-custom-model');
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: [
        ...chinaTemplate,
        {
          id: 'my-custom-model',
          baseUrl: CODING_PLAN_CHINA_BASE_URL,
          envKey: CODING_PLAN_ENV_KEY,
          name: '[Coding Plan] my-custom-model',
        },
      ],
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });

    const entry = result.current.providerUpdateRequest?.entries[0];
    expect(entry?.diff.removed).not.toContain('my-custom-model');
    expect(entry?.diff.currentModelAffected).toBe(false);
  });

  it('detects newly added built-in models when the template grows', async () => {
    // Simulate an older install that lacks the last built-in model.
    const olderTemplate = chinaTemplate.slice(0, -1);
    const addedModelId = chinaTemplate[chinaTemplate.length - 1]!.id;
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: olderTemplate,
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });

    const entry = result.current.providerUpdateRequest?.entries[0];
    expect(entry?.diff.added).toContain(addedModelId);
  });

  it('refreshes template fields and version while preserving custom model settings', async () => {
    const customModel = {
      id: 'my-custom-model',
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      envKey: CODING_PLAN_ENV_KEY,
      name: '[Coding Plan] my-custom-model',
      generationConfig: {
        contextWindowSize: 65536,
        samplingParams: { temperature: 0.2 },
      },
    };
    const responsesModel = {
      ...customModel,
      id: 'responses-only',
      wireApi: 'responses' as const,
    };
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: [
        ...chinaTemplate.map((model) => ({
          ...model,
          name: '[OLD LABEL] ' + model.id,
          generationConfig: { contextWindowSize: 262144 },
        })),
        customModel,
        responsesModel,
      ],
    };
    mockConfig.refreshAuth.mockResolvedValue(undefined);

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });

    expect(
      Object.keys(result.current.providerUpdateRequest!.entries[0]!.diff),
    ).not.toContain('fallbackModel');

    await result.current.providerUpdateRequest!.onConfirm('update');

    await waitFor(() => {
      expect(mockConfig.reloadModelProvidersConfig).toHaveBeenCalled();
    });

    const reloaded = mockConfig.reloadModelProvidersConfig.mock.calls[0][0];
    expect(
      reloaded[AuthType.USE_OPENAI].filter(
        (model: { id: string }) => model.id === 'responses-only',
      ),
    ).toEqual([responsesModel]);
    expect(reloaded[AuthType.USE_OPENAI]).toEqual(
      expect.arrayContaining([customModel, ...chinaTemplate]),
    );
    expect(mockSettings.user.originalSettings['modelProviders']).toEqual(
      reloaded,
    );
    expect(mockSettings.setValue).toHaveBeenCalledWith(
      expect.anything(),
      `${PROVIDER_METADATA_NS}.${METADATA_KEY}.version`,
      chinaVersion,
    );
    expect(
      mockSettings.user.originalSettings[PROVIDER_METADATA_NS],
    ).toMatchObject({ [METADATA_KEY]: { version: chinaVersion } });
  });

  it('executes update when user confirms with "update"', async () => {
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: [
        ...chinaTemplate,
        {
          id: 'custom-model',
          baseUrl: 'https://custom.example.com',
          envKey: 'CUSTOM_API_KEY',
        },
      ],
    };
    mockConfig.refreshAuth.mockResolvedValue(undefined);

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });

    await result.current.providerUpdateRequest!.onConfirm('update');

    await waitFor(() => {
      expect(mockSettings.setValue).toHaveBeenCalled();
    });

    expect(mockSettings.setValue).toHaveBeenCalledWith(
      expect.anything(),
      `${PROVIDER_METADATA_NS}.${METADATA_KEY}.baseUrl`,
      CODING_PLAN_CHINA_BASE_URL,
    );
    expect(mockConfig.reloadModelProvidersConfig).toHaveBeenCalled();
    expect(mockModelsConfig.syncAfterAuthRefresh).not.toHaveBeenCalled();
    expect(mockConfig.refreshAuth).toHaveBeenCalledWith(AuthType.USE_OPENAI);
    expect(mockSettings.setValue).not.toHaveBeenCalledWith(
      expect.anything(),
      'security.auth.selectedType',
      expect.anything(),
    );
  });

  it('preserves the stored global base URL when updating', async () => {
    const globalTemplate = buildProviderTemplate(
      codingPlanProvider,
      CODING_PLAN_GLOBAL_BASE_URL,
    );
    const globalVersion = computeModelListVersion(globalTemplate);
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_GLOBAL_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: globalTemplate,
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });
    await result.current.providerUpdateRequest!.onConfirm('update');

    expect(mockSettings.setValue).toHaveBeenCalledWith(
      expect.anything(),
      `${PROVIDER_METADATA_NS}.${METADATA_KEY}.baseUrl`,
      CODING_PLAN_GLOBAL_BASE_URL,
    );
    expect(mockSettings.setValue).toHaveBeenCalledWith(
      expect.anything(),
      `${PROVIDER_METADATA_NS}.${METADATA_KEY}.version`,
      globalVersion,
    );
  });

  it('updates both provider metadata keys from a batched prompt', async () => {
    const metadataNs = mockSettings.merged[PROVIDER_METADATA_NS] as Record<
      string,
      unknown
    >;
    metadataNs[METADATA_KEY] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    metadataNs[TOKEN_METADATA_KEY] = {
      baseUrl: TOKEN_PLAN_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: [...chinaTemplate, ...tokenTemplate],
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest?.entries).toHaveLength(2);
    });
    await result.current.providerUpdateRequest!.onConfirm('update');

    expect(mockSettings.setValue).toHaveBeenCalledWith(
      expect.anything(),
      `${PROVIDER_METADATA_NS}.${METADATA_KEY}.version`,
      chinaVersion,
    );
    expect(mockSettings.setValue).toHaveBeenCalledWith(
      expect.anything(),
      `${PROVIDER_METADATA_NS}.${TOKEN_METADATA_KEY}.version`,
      tokenVersion,
    );
  });

  it.each([
    {
      name: 'on the same protocol',
      activeConfig: {
        authType: AuthType.USE_OPENAI,
        baseUrl: TOKEN_PLAN_BASE_URL,
        apiKeyEnvKey: TOKEN_PLAN_ENV_KEY,
      },
    },
    {
      name: 'on a different protocol',
      activeConfig: {
        authType: AuthType.USE_GEMINI,
        baseUrl: 'https://generativelanguage.googleapis.com',
        apiKeyEnvKey: 'GEMINI_API_KEY',
      },
    },
  ])(
    'does not change auth when updating an inactive provider $name',
    async ({ activeConfig }) => {
      mockConfig.getContentGeneratorConfig.mockReturnValue(activeConfig);
      (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
        METADATA_KEY
      ] = {
        baseUrl: CODING_PLAN_CHINA_BASE_URL,
        version: 'old-version-hash',
      };
      mockSettings.merged['modelProviders'] = {
        [AuthType.USE_OPENAI]: chinaTemplate,
      };

      const { result } = renderHook(() =>
        useProviderUpdates(
          mockSettings as never,
          mockConfig as never,
          mockAddItem,
        ),
      );

      await waitFor(() => {
        expect(result.current.providerUpdateRequest).toBeDefined();
      });
      await result.current.providerUpdateRequest!.onConfirm('update');

      expect(mockConfig.refreshAuth).not.toHaveBeenCalled();
      expect(mockSettings.setValue).not.toHaveBeenCalledWith(
        expect.anything(),
        'security.auth.selectedType',
        expect.anything(),
      );
    },
  );

  it('does not refresh auth before auth initialization completes', async () => {
    mockConfig.getContentGeneratorConfig.mockReturnValue(undefined as never);
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: chinaTemplate,
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });
    await result.current.providerUpdateRequest!.onConfirm('update');

    expect(mockConfig.reloadModelProvidersConfig).toHaveBeenCalled();
    expect(mockConfig.refreshAuth).not.toHaveBeenCalled();
  });

  it('does not overwrite existing env key with empty value', async () => {
    process.env[CODING_PLAN_ENV_KEY] = 'sk-sp-existing-key';
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: chinaTemplate,
    };
    mockConfig.refreshAuth.mockResolvedValue(undefined);

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });

    await result.current.providerUpdateRequest!.onConfirm('update');

    await waitFor(() => {
      expect(mockSettings.setValue).toHaveBeenCalled();
    });

    const envCalls = mockSettings.setValue.mock.calls.filter(
      (call: unknown[]) =>
        typeof call[1] === 'string' && call[1].startsWith('env.'),
    );
    expect(envCalls).toHaveLength(0);
    expect(process.env[CODING_PLAN_ENV_KEY]).toBe('sk-sp-existing-key');
  });

  it('leaves the model selection alone when the previous model is gone', async () => {
    // Template updates do not carry a model-selection intent; even when the
    // current model is absent from the refreshed list the update must not
    // adopt the provider's default or touch model.name / model.baseUrl.
    mockConfig.getModel.mockReturnValue('removed-model');
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: chinaTemplate,
    };
    mockConfig.refreshAuth.mockImplementation(async () => {
      mockConfig.getModel.mockReturnValue('provider-default-model');
    });

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });

    await result.current.providerUpdateRequest!.onConfirm('update');

    await waitFor(() => {
      expect(mockConfig.reloadModelProvidersConfig).toHaveBeenCalled();
    });

    expect(mockModelsConfig.syncAfterAuthRefresh).not.toHaveBeenCalled();
    expect(mockSettings.setValue).not.toHaveBeenCalledWith(
      expect.anything(),
      'model.name',
      expect.anything(),
    );
    expect(mockSettings.setValue).not.toHaveBeenCalledWith(
      expect.anything(),
      'model.baseUrl',
      expect.anything(),
    );
    expect(mockAddItem).toHaveBeenCalledWith(
      {
        type: 'info',
        text: 'Coding Plan configuration updated successfully.',
      },
      expect.any(Number),
    );
    expect(mockAddItem).not.toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('Model switched to'),
      }),
      expect.any(Number),
    );
  });

  it.each([
    { name: 'registered under the same protocol', registered: true },
    { name: 'provided by the active runtime config only', registered: false },
  ])('does not move the user off a model $name', async ({ registered }) => {
    const foreignModel = {
      id: 'my-own-model',
      baseUrl: 'https://my-own-gateway.example.com/v1',
      envKey: 'MY_OWN_KEY',
      name: '[Mine] my-own-model',
    };
    mockConfig.getModel.mockReturnValue('my-own-model');
    mockConfig.getContentGeneratorConfig.mockReturnValue({
      authType: AuthType.USE_OPENAI,
      baseUrl: foreignModel.baseUrl,
      apiKeyEnvKey: foreignModel.envKey,
    });
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: registered
        ? [foreignModel, ...chinaTemplate]
        : chinaTemplate,
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });

    await result.current.providerUpdateRequest!.onConfirm('update');

    await waitFor(() => {
      expect(mockConfig.reloadModelProvidersConfig).toHaveBeenCalled();
    });

    expect(mockSettings.setValue).not.toHaveBeenCalledWith(
      expect.anything(),
      'model.name',
      expect.anything(),
    );
    expect(mockSettings.setValue).not.toHaveBeenCalledWith(
      expect.anything(),
      'model.baseUrl',
      expect.anything(),
    );
    expect(mockModelsConfig.syncAfterAuthRefresh).not.toHaveBeenCalled();
    expect(mockAddItem).toHaveBeenCalledWith(
      {
        type: 'info',
        text: 'Coding Plan configuration updated successfully.',
      },
      expect.any(Number),
    );
  });

  it('leaves the model selection alone across a multi-provider batch update', async () => {
    // The worst case reported in #8863: several providers update in one
    // confirmation, and each executeUpdate in the loop used to rewrite
    // model.name in turn — the last provider in registry order won,
    // regardless of the user's intent. Neither provider owns the current
    // model here, so the whole batch must leave the selection untouched.
    const foreignModel = {
      id: 'my-own-model',
      baseUrl: 'https://my-own-gateway.example.com/v1',
      envKey: 'MY_OWN_KEY',
      name: '[Mine] my-own-model',
    };
    mockConfig.getModel.mockReturnValue('my-own-model');
    mockConfig.getContentGeneratorConfig.mockReturnValue({
      authType: AuthType.USE_OPENAI,
      baseUrl: foreignModel.baseUrl,
      apiKeyEnvKey: foreignModel.envKey,
    });
    const metadataNs = mockSettings.merged[PROVIDER_METADATA_NS] as Record<
      string,
      unknown
    >;
    metadataNs[METADATA_KEY] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    metadataNs[TOKEN_METADATA_KEY] = {
      baseUrl: TOKEN_PLAN_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: [foreignModel, ...chinaTemplate, ...tokenTemplate],
    };
    mockConfig.refreshAuth.mockResolvedValue(undefined);

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });
    expect(result.current.providerUpdateRequest!.entries.length).toBe(2);

    await result.current.providerUpdateRequest!.onConfirm('update');

    await waitFor(() => {
      expect(mockSettings.setValue).toHaveBeenCalledWith(
        expect.anything(),
        `${PROVIDER_METADATA_NS}.${METADATA_KEY}.version`,
        chinaVersion,
      );
      expect(mockSettings.setValue).toHaveBeenCalledWith(
        expect.anything(),
        `${PROVIDER_METADATA_NS}.${TOKEN_METADATA_KEY}.version`,
        tokenVersion,
      );
    });

    expect(mockSettings.setValue).not.toHaveBeenCalledWith(
      expect.anything(),
      'model.name',
      expect.anything(),
    );
    expect(mockSettings.setValue).not.toHaveBeenCalledWith(
      expect.anything(),
      'model.baseUrl',
      expect.anything(),
    );
    expect(mockModelsConfig.syncAfterAuthRefresh).not.toHaveBeenCalled();
  });

  it('leaves the selection alone even for the active provider in a mixed batch', async () => {
    // A batch mixing the ACTIVE provider (whose plan no longer offers the
    // current model) with an inactive one: since #8889 a template update
    // never applies the plan's model selection, so neither entry may touch
    // model.name — while both updates still run to completion. This pins
    // the batch-loop side of that invariant; the single-provider side is
    // pinned by 'leaves the model selection alone when the previous model
    // is gone' above.
    const metadataNs = mockSettings.merged[PROVIDER_METADATA_NS] as Record<
      string,
      unknown
    >;
    metadataNs[METADATA_KEY] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    metadataNs[TOKEN_METADATA_KEY] = {
      baseUrl: TOKEN_PLAN_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: [...chinaTemplate, ...tokenTemplate],
    };
    // Default mock credentials point at Coding Plan, so only the first entry
    // is the active provider. The current model exists in neither template.
    mockConfig.getModel.mockReturnValue('removed-model');
    mockConfig.refreshAuth.mockResolvedValue(undefined);

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });
    expect(result.current.providerUpdateRequest!.entries.length).toBe(2);

    await result.current.providerUpdateRequest!.onConfirm('update');

    // Both entries ran to completion, regardless of provider order.
    await waitFor(() => {
      expect(mockConfig.reloadModelProvidersConfig).toHaveBeenCalledTimes(2);
    });

    expect(mockSettings.setValue).not.toHaveBeenCalledWith(
      expect.anything(),
      'model.name',
      expect.anything(),
    );
    expect(mockSettings.setValue).not.toHaveBeenCalledWith(
      expect.anything(),
      'model.baseUrl',
      expect.anything(),
    );
    expect(mockModelsConfig.syncAfterAuthRefresh).not.toHaveBeenCalled();
  });

  it('refreshes a built-in Responses override without adding a Chat route', async () => {
    const first = chinaTemplate[0]!;
    const responseModel = { ...first, wireApi: 'responses' as const };
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      openai: [responseModel, ...chinaTemplate.slice(1)],
    };
    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );
    await waitFor(() =>
      expect(result.current.providerUpdateRequest).toBeDefined(),
    );
    await result.current.providerUpdateRequest!.onConfirm('update');
    await waitFor(() =>
      expect(mockConfig.reloadModelProvidersConfig).toHaveBeenCalled(),
    );
    const updated =
      mockConfig.reloadModelProvidersConfig.mock.calls[0][0]['openai'];
    expect(
      updated.filter((model: { id: string }) => model.id === first.id),
    ).toEqual([
      expect.objectContaining({ id: first.id, wireApi: 'responses' }),
    ]);
    expect(updated).toHaveLength(chinaTemplate.length);
  });

  it('persists a cooldown (not a full update) when user chooses "later"', async () => {
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: chinaTemplate,
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });

    // Pin Date.now so the persisted timestamp can be asserted exactly.
    const postponedAt = Date.now();
    const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(postponedAt);
    try {
      await result.current.providerUpdateRequest!.onConfirm('later');
    } finally {
      dateNowSpy.mockRestore();
    }

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeUndefined();
    });
    // "later" persists a postponement cooldown so the prompt does not reappear
    // on every launch, but it must not apply the update. The single batched
    // write also clears the other postponement mode so its old marker
    // cannot inherit the new timestamp.
    expect(mockSettings.setValues).toHaveBeenCalledTimes(1);
    expect(mockSettings.setValues).toHaveBeenCalledWith([
      {
        scope: 'User',
        key: `${PROVIDER_METADATA_NS}.${METADATA_KEY}.postponedVersion`,
        value: chinaVersion,
      },
      {
        scope: 'User',
        key: `${PROVIDER_METADATA_NS}.${METADATA_KEY}.postponedServedModels`,
        value: [],
      },
      {
        scope: 'User',
        key: `${PROVIDER_METADATA_NS}.${METADATA_KEY}.postponedAt`,
        value: postponedAt,
      },
    ]);
    expect(mockSettings.setValue).not.toHaveBeenCalled();
    expect(mockConfig.reloadModelProvidersConfig).not.toHaveBeenCalled();
  });

  it('later persists the cooldown for all providers in one batched write', async () => {
    const metadataNs = mockSettings.merged[PROVIDER_METADATA_NS] as Record<
      string,
      unknown
    >;
    metadataNs[METADATA_KEY] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    metadataNs[TOKEN_METADATA_KEY] = {
      baseUrl: TOKEN_PLAN_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: [...chinaTemplate, ...tokenTemplate],
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });

    const postponedAt = Date.now();
    const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(postponedAt);
    try {
      await result.current.providerUpdateRequest!.onConfirm('later');
    } finally {
      dateNowSpy.mockRestore();
    }

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeUndefined();
    });
    expect(mockSettings.setValues).toHaveBeenCalledTimes(1);
    expect(mockSettings.setValues).toHaveBeenCalledWith([
      {
        scope: 'User',
        key: `${PROVIDER_METADATA_NS}.${METADATA_KEY}.postponedVersion`,
        value: chinaVersion,
      },
      {
        scope: 'User',
        key: `${PROVIDER_METADATA_NS}.${METADATA_KEY}.postponedServedModels`,
        value: [],
      },
      {
        scope: 'User',
        key: `${PROVIDER_METADATA_NS}.${METADATA_KEY}.postponedAt`,
        value: postponedAt,
      },
      {
        scope: 'User',
        key: `${PROVIDER_METADATA_NS}.${TOKEN_METADATA_KEY}.postponedVersion`,
        value: tokenVersion,
      },
      {
        scope: 'User',
        key: `${PROVIDER_METADATA_NS}.${TOKEN_METADATA_KEY}.postponedServedModels`,
        value: [],
      },
      {
        scope: 'User',
        key: `${PROVIDER_METADATA_NS}.${TOKEN_METADATA_KEY}.postponedAt`,
        value: postponedAt,
      },
    ]);
  });

  it('surfaces an error but still dismisses when persisting the cooldown fails', async () => {
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: chinaTemplate,
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });

    mockSettings.setValues.mockImplementationOnce(() => {
      throw new Error('settings file is read-only');
    });

    await result.current.providerUpdateRequest!.onConfirm('later');

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeUndefined();
    });
    expect(mockAddItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        text: expect.stringContaining('settings file is read-only'),
      }),
      expect.any(Number),
    );
  });

  it('does not show prompt while the "later" cooldown is active', () => {
    // Pin Date.now on the read side: 23h elapsed is still inside the 24h
    // cooldown. Together with the 25h expiry test this pins the duration.
    const now = Date.now();
    const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
        METADATA_KEY
      ] = {
        baseUrl: CODING_PLAN_CHINA_BASE_URL,
        version: 'old-version-hash',
        postponedVersion: chinaVersion,
        postponedAt: now - 23 * 60 * 60 * 1000,
      };
      mockSettings.merged['modelProviders'] = {
        [AuthType.USE_OPENAI]: chinaTemplate,
      };

      const { result } = renderHook(() =>
        useProviderUpdates(
          mockSettings as never,
          mockConfig as never,
          mockAddItem,
        ),
      );

      expect(result.current.providerUpdateRequest).toBeUndefined();
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it('shows prompt again after the "later" cooldown expires', async () => {
    // Pin Date.now on the read side: 25h elapsed is past the 24h cooldown.
    const now = Date.now();
    const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
      postponedVersion: chinaVersion,
      postponedAt: now - 25 * 60 * 60 * 1000,
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: chinaTemplate,
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );
    dateNowSpy.mockRestore();

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });
  });

  it('shows prompt when the clock stepped backward after postponement', async () => {
    // A backward clock jump makes the elapsed time negative; the cooldown must
    // be treated as expired rather than suppressing the prompt until the wall
    // clock catches up with postponedAt.
    const now = Date.now();
    const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
      postponedVersion: chinaVersion,
      postponedAt: now + 60 * 60 * 1000,
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: chinaTemplate,
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );
    dateNowSpy.mockRestore();

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });
  });

  it('shows prompt for a newer version despite an active "later" cooldown', async () => {
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
      postponedVersion: 'stale-postponed-hash',
      postponedAt: Date.now(),
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: chinaTemplate,
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });
  });

  it('persists ignoredVersion when user chooses "skip"', async () => {
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: chinaTemplate,
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });

    await result.current.providerUpdateRequest!.onConfirm('skip');

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeUndefined();
    });
    expect(mockSettings.setValues).toHaveBeenCalledWith(
      expect.arrayContaining([
        {
          scope: SettingScope.User,
          key: `${PROVIDER_METADATA_NS}.${METADATA_KEY}.ignoredVersion`,
          value: chinaVersion,
        },
      ]),
    );
    expect(mockConfig.reloadModelProvidersConfig).not.toHaveBeenCalled();
  });

  it('does not show prompt when currentVersion matches ignoredVersion', () => {
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
      ignoredVersion: chinaVersion,
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: chinaTemplate,
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    expect(result.current.providerUpdateRequest).toBeUndefined();
  });

  it('batches multiple provider updates into a single prompt', async () => {
    const metadataNs = mockSettings.merged[PROVIDER_METADATA_NS] as Record<
      string,
      unknown
    >;
    metadataNs[METADATA_KEY] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    metadataNs[TOKEN_METADATA_KEY] = {
      baseUrl: TOKEN_PLAN_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: [...chinaTemplate, ...tokenTemplate],
    };
    mockConfig.refreshAuth.mockResolvedValue(undefined);

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });

    const entries = result.current.providerUpdateRequest!.entries;
    expect(entries.length).toBe(2);

    const labels = entries.map((e) => e.providerLabel);
    expect(labels).toContain('Coding Plan');
    expect(labels).toContain('Token Plan');
  });

  it('skip persists ignoredVersion for all providers in batch', async () => {
    const metadataNs = mockSettings.merged[PROVIDER_METADATA_NS] as Record<
      string,
      unknown
    >;
    metadataNs[METADATA_KEY] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    metadataNs[TOKEN_METADATA_KEY] = {
      baseUrl: TOKEN_PLAN_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: [...chinaTemplate, ...tokenTemplate],
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });

    await result.current.providerUpdateRequest!.onConfirm('skip');

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeUndefined();
    });
    expect(mockSettings.setValues).toHaveBeenCalledTimes(1);
    expect(mockSettings.setValues).toHaveBeenCalledWith(
      expect.arrayContaining([
        {
          scope: SettingScope.User,
          key: `${PROVIDER_METADATA_NS}.${METADATA_KEY}.ignoredVersion`,
          value: chinaVersion,
        },
        {
          scope: SettingScope.User,
          key: `${PROVIDER_METADATA_NS}.${TOKEN_METADATA_KEY}.ignoredVersion`,
          value: tokenVersion,
        },
      ]),
    );
    expect(mockSettings.setValue).not.toHaveBeenCalled();
  });

  it('reports a failed skip write instead of rejecting', async () => {
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: chinaTemplate,
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });
    mockSettings.setValues.mockImplementationOnce(() => {
      throw new Error('EROFS: read-only file system');
    });

    await expect(
      result.current.providerUpdateRequest!.onConfirm('skip'),
    ).resolves.toBeUndefined();
    expect(mockAddItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        text: expect.stringContaining('EROFS'),
      }),
      expect.any(Number),
    );
  });

  it('shows prompt again when a newer version supersedes ignoredVersion', async () => {
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
      ignoredVersion: 'stale-ignored-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: chinaTemplate,
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });
  });

  describe('model discovery', () => {
    // A Personal-edition key is not served the Team-only models.
    const unservedIds = ['kimi-k2.6', 'glm-5'];
    const servedSpecs = tokenPlanProvider
      .models!.filter((model) => !unservedIds.includes(model.id))
      .map((model) => ({ id: model.id }));

    const servedTemplate = tokenTemplate.filter(
      (model) => !unservedIds.includes(model.id),
    );

    const servedRecord = servedSpecs.map((model) => model.id).sort();

    // Every settings write, single or batched.
    const writes = () => [
      ...mockSettings.setValue.mock.calls.map(([, key, value]) => ({
        key,
        value,
      })),
      ...mockSettings.setValues.mock.calls.flatMap(([batch]) =>
        (batch as Array<{ key: string; value: unknown }>).map(
          ({ key, value }) => ({ key, value }),
        ),
      ),
    ];
    const metadataKey = (field: string) =>
      `${PROVIDER_METADATA_NS}.${TOKEN_METADATA_KEY}.${field}`;
    const storedMetadata = () =>
      (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
        TOKEN_METADATA_KEY
      ] as Record<string, unknown>;
    const settleDiscovery = async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };

    const setUpTokenPlanUpdate = (
      currentModel = 'qwen3.7-plus',
      installed = tokenTemplate,
      metadata: Record<string, unknown> = {},
    ) => {
      (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
        TOKEN_METADATA_KEY
      ] = {
        baseUrl: TOKEN_PLAN_BASE_URL,
        version: 'old-version-hash',
        ...metadata,
      };
      mockSettings.merged['modelProviders'] = {
        [AuthType.USE_OPENAI]: installed,
      };
      mockConfig.getModel.mockReturnValue(currentModel);
      return renderHook(() =>
        useProviderUpdates(
          mockSettings as never,
          mockConfig as never,
          mockAddItem,
        ),
      );
    };

    const installedIds = () =>
      (
        mockConfig.reloadModelProvidersConfig.mock.lastCall![0][
          AuthType.USE_OPENAI
        ] as Array<{ id: string }>
      ).map((model) => model.id);

    it('discovers models at the stored international endpoint', async () => {
      process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-global';
      vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);
      const { result } = setUpTokenPlanUpdate(
        'qwen3.7-plus',
        buildProviderTemplate(tokenPlanProvider, TOKEN_PLAN_GLOBAL_BASE_URL),
        { baseUrl: TOKEN_PLAN_GLOBAL_BASE_URL },
      );
      await waitFor(() =>
        expect(result.current.providerUpdateRequest).toBeDefined(),
      );
      expect(discoverProviderModels).toHaveBeenCalledWith(
        expect.objectContaining({
          baseUrl: TOKEN_PLAN_GLOBAL_BASE_URL,
          apiKey: 'sk-sp-global',
        }),
      );
    });

    it('reports an unexpected discovery-chain rejection', async () => {
      process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
      vi.mocked(discoverProviderModels).mockRejectedValueOnce(
        new Error('unexpected discovery failure'),
      );
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        const { result } = setUpTokenPlanUpdate();
        await waitFor(() =>
          expect(mockAddItem).toHaveBeenCalledWith(
            {
              type: 'error',
              text: expect.stringContaining('unexpected discovery failure'),
            },
            expect.any(Number),
          ),
        );
        await settleDiscovery();
        expect(mockAddItem).toHaveBeenCalledTimes(1);
        expect(result.current.providerUpdateRequest).toBeUndefined();
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    it('installs only the built-in models served to the stored key', async () => {
      process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
      vi.mocked(discoverProviderModels).mockResolvedValue([
        ...servedSpecs,
        { id: 'qwen-image-2.0' },
      ]);

      const { result } = setUpTokenPlanUpdate();

      await waitFor(() => {
        expect(result.current.providerUpdateRequest).toBeDefined();
      });
      expect(discoverProviderModels).toHaveBeenCalledWith(
        expect.objectContaining({
          baseUrl: TOKEN_PLAN_BASE_URL,
          apiKey: 'sk-sp-personal',
          signal: expect.any(AbortSignal),
        }),
      );
      expect(result.current.providerUpdateRequest!.entries[0]!.diff).toEqual({
        added: [],
        removed: unservedIds,
        currentModelAffected: false,
      });

      await result.current.providerUpdateRequest!.onConfirm('update');

      await waitFor(() => {
        expect(mockConfig.reloadModelProvidersConfig).toHaveBeenCalled();
      });
      expect(installedIds()).toEqual(servedSpecs.map((model) => model.id));
      expect(writes()).toContainEqual({
        key: metadataKey('version'),
        value: tokenVersion,
      });
    });

    it('keeps the current model when /models does not list it', async () => {
      process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
      vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);

      const { result } = setUpTokenPlanUpdate('kimi-k2.6');

      await waitFor(() => {
        expect(result.current.providerUpdateRequest).toBeDefined();
      });
      expect(result.current.providerUpdateRequest!.entries[0]!.diff).toEqual({
        added: [],
        removed: ['glm-5'],
        currentModelAffected: false,
      });

      await result.current.providerUpdateRequest!.onConfirm('update');

      await waitFor(() => {
        expect(mockConfig.reloadModelProvidersConfig).toHaveBeenCalled();
      });
      expect(installedIds()).toContain('kimi-k2.6');
      expect(installedIds()).not.toContain('glm-5');
    });

    it('records the version without prompting when nothing changes for the key', async () => {
      process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
      vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);

      const { result } = setUpTokenPlanUpdate('qwen3.7-plus', servedTemplate);

      await waitFor(() => {
        expect(writes()).toContainEqual({
          key: metadataKey('version'),
          value: tokenVersion,
        });
      });
      expect(writes()).toContainEqual({
        key: metadataKey('servedModels'),
        value: servedRecord,
      });
      expect(result.current.providerUpdateRequest).toBeUndefined();
      expect(mockConfig.reloadModelProvidersConfig).not.toHaveBeenCalled();
    });

    it('still prompts when a served model template changed', async () => {
      process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
      vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);
      const [first, ...rest] = servedTemplate;

      const { result } = setUpTokenPlanUpdate('qwen3.7-plus', [
        { ...first!, name: 'stale name' },
        ...rest,
      ]);

      await waitFor(() => {
        expect(result.current.providerUpdateRequest).toBeDefined();
      });
      expect(result.current.providerUpdateRequest!.entries[0]!.diff).toEqual({
        added: [],
        removed: [],
        currentModelAffected: false,
      });
    });

    it.each([true, false])(
      'queues discovery when it finishes before the first answer: %s',
      async (discoveryFirst) => {
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
        let resolveDiscovery!: (models: Array<{ id: string }>) => void;
        vi.mocked(discoverProviderModels).mockReturnValue(
          new Promise((resolve) => {
            resolveDiscovery = resolve;
          }),
        );
        const metadataNs = mockSettings.merged[PROVIDER_METADATA_NS] as Record<
          string,
          unknown
        >;
        metadataNs[METADATA_KEY] = {
          baseUrl: CODING_PLAN_CHINA_BASE_URL,
          version: 'old-version-hash',
        };
        metadataNs[TOKEN_METADATA_KEY] = {
          baseUrl: TOKEN_PLAN_BASE_URL,
          version: 'old-version-hash',
        };
        mockSettings.merged['modelProviders'] = {
          [AuthType.USE_OPENAI]: [...chinaTemplate, ...tokenTemplate],
        };

        const { result } = renderHook(() =>
          useProviderUpdates(
            mockSettings as never,
            mockConfig as never,
            mockAddItem,
          ),
        );

        const labels = () =>
          result.current.providerUpdateRequest?.entries.map(
            (entry) => entry.providerLabel,
          );
        await waitFor(() => {
          expect(labels()).toEqual(['Coding Plan']);
        });

        if (discoveryFirst) {
          resolveDiscovery(servedSpecs);
          await settleDiscovery();
          expect(labels()).toEqual(['Coding Plan']);
        }

        // Two Escapes in one input chunk answer the same request twice; the
        // second call must not dismiss the queued prompt.
        const { id, onConfirm } = result.current.providerUpdateRequest!;
        await act(async () => {
          await onConfirm('later');
          await onConfirm('later');
        });
        if (!discoveryFirst) {
          expect(labels()).toBeUndefined();
          resolveDiscovery(servedSpecs);
        }

        await waitFor(() => {
          expect(labels()).toEqual(['Token Plan']);
        });
        expect(mockSettings.setValues).toHaveBeenCalledTimes(1);
        expect(result.current.providerUpdateRequest!.id).not.toBe(id);
        expect(
          result.current.providerUpdateRequest!.entries[0]!.diff.removed,
        ).toEqual(unservedIds);
      },
    );

    it('falls back to the full built-in list when discovery fails', async () => {
      process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';

      const { result } = setUpTokenPlanUpdate('qwen3.7-plus', tokenTemplate, {
        servedModels: servedRecord,
      });

      await waitFor(() => {
        expect(result.current.providerUpdateRequest).toBeDefined();
      });
      expect(discoverProviderModels).toHaveBeenCalled();
      expect(
        result.current.providerUpdateRequest!.entries[0]!.diff.removed,
      ).toEqual([]);

      await result.current.providerUpdateRequest!.onConfirm('update');

      await waitFor(() => {
        expect(mockConfig.reloadModelProvidersConfig).toHaveBeenCalled();
      });
      expect(installedIds()).toEqual(
        tokenPlanProvider.models!.map((model) => model.id),
      );
      expect(writes()).toContainEqual({
        key: metadataKey('servedModels'),
        value: undefined,
      });
      expect(storedMetadata()['servedModels']).toBeUndefined();
    });

    it('keeps a model selected while discovery is in flight', async () => {
      process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
      let resolveDiscovery!: (models: Array<{ id: string }>) => void;
      vi.mocked(discoverProviderModels).mockReturnValue(
        new Promise((resolve) => {
          resolveDiscovery = resolve;
        }),
      );

      const { result } = setUpTokenPlanUpdate('qwen3.7-plus');
      await waitFor(() => {
        expect(discoverProviderModels).toHaveBeenCalled();
      });
      mockConfig.getModel.mockReturnValue('glm-5');
      resolveDiscovery(servedSpecs);

      await waitFor(() => {
        expect(result.current.providerUpdateRequest).toBeDefined();
      });
      expect(result.current.providerUpdateRequest!.entries[0]!.diff).toEqual({
        added: [],
        removed: ['kimi-k2.6'],
        currentModelAffected: false,
      });

      await result.current.providerUpdateRequest!.onConfirm('update');

      await waitFor(() => {
        expect(mockConfig.reloadModelProvidersConfig).toHaveBeenCalled();
      });
      expect(installedIds()).toContain('glm-5');
    });

    it('keeps the model selected when the update is confirmed', async () => {
      process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
      vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);

      const { result } = setUpTokenPlanUpdate('qwen3.7-plus');
      await waitFor(() => {
        expect(result.current.providerUpdateRequest).toBeDefined();
      });
      mockConfig.getModel.mockReturnValue('glm-5');

      await result.current.providerUpdateRequest!.onConfirm('update');

      await waitFor(() => {
        expect(mockConfig.reloadModelProvidersConfig).toHaveBeenCalled();
      });
      expect(installedIds()).toContain('glm-5');
      expect(installedIds()).not.toContain('kimi-k2.6');
    });

    it('falls back to the full built-in list when no served model is built in', async () => {
      process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
      vi.mocked(discoverProviderModels).mockResolvedValue([
        { id: 'org-alias-1' },
      ]);

      const { result } = setUpTokenPlanUpdate();

      await waitFor(() => {
        expect(result.current.providerUpdateRequest).toBeDefined();
      });
      expect(
        result.current.providerUpdateRequest!.entries[0]!.diff.removed,
      ).toEqual([]);

      await result.current.providerUpdateRequest!.onConfirm('update');

      await waitFor(() => {
        expect(mockConfig.reloadModelProvidersConfig).toHaveBeenCalled();
      });
      expect(installedIds()).toEqual(
        tokenPlanProvider.models!.map((model) => model.id),
      );
    });

    it('counts a built-in stored on the Responses wire as installed', async () => {
      process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
      vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);
      const [first, ...rest] = servedTemplate;

      const { result } = setUpTokenPlanUpdate('qwen3.7-plus', [
        { ...first!, wireApi: 'responses' },
        ...rest,
      ]);

      await waitFor(() => {
        expect(writes()).toContainEqual({
          key: metadataKey('version'),
          value: tokenVersion,
        });
      });
      expect(result.current.providerUpdateRequest).toBeUndefined();
    });

    it('reports a failed version write and still prompts the other providers', async () => {
      process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
      process.env[CODING_PLAN_ENV_KEY] = 'sk-sp-coding';
      vi.mocked(discoverProviderModels).mockImplementation(
        async ({ baseUrl }) =>
          baseUrl === TOKEN_PLAN_BASE_URL
            ? servedSpecs
            : codingPlanProvider.models!.map((model) => ({ id: model.id })),
      );
      mockSettings.setValues.mockImplementationOnce(
        (batch: Array<{ key: string }>) => {
          if (batch.some((write) => write.key === metadataKey('version'))) {
            throw new Error('EROFS: read-only file system');
          }
        },
      );
      const metadataNs = mockSettings.merged[PROVIDER_METADATA_NS] as Record<
        string,
        unknown
      >;
      metadataNs[METADATA_KEY] = {
        baseUrl: CODING_PLAN_CHINA_BASE_URL,
        version: 'old-version-hash',
      };
      metadataNs[TOKEN_METADATA_KEY] = {
        baseUrl: TOKEN_PLAN_BASE_URL,
        version: 'old-version-hash',
      };
      // Token Plan has nothing to change; Coding Plan gains its last model.
      mockSettings.merged['modelProviders'] = {
        [AuthType.USE_OPENAI]: [
          ...chinaTemplate.slice(0, -1),
          ...servedTemplate,
        ],
      };
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);

      try {
        const { result } = renderHook(() =>
          useProviderUpdates(
            mockSettings as never,
            mockConfig as never,
            mockAddItem,
          ),
        );

        await waitFor(() => {
          expect(
            result.current.providerUpdateRequest?.entries.map(
              (entry) => entry.providerLabel,
            ),
          ).toEqual(['Coding Plan']);
        });
        expect(mockAddItem).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'error',
            text: expect.stringContaining('EROFS'),
          }),
          expect.any(Number),
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    it('does not record or prompt after the hook unmounts', async () => {
      process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
      let resolveDiscovery!: (models: Array<{ id: string }>) => void;
      vi.mocked(discoverProviderModels).mockReturnValue(
        new Promise((resolve) => {
          resolveDiscovery = resolve;
        }),
      );

      const { result, unmount } = setUpTokenPlanUpdate(
        'qwen3.7-plus',
        servedTemplate,
      );
      await waitFor(() => {
        expect(discoverProviderModels).toHaveBeenCalled();
      });
      unmount();
      resolveDiscovery(servedSpecs);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(writes().map((write) => write.key)).not.toContain(
        metadataKey('version'),
      );
      expect(result.current.providerUpdateRequest).toBeUndefined();
    });

    describe('up-to-date install', () => {
      it('does not inherit cleared user markers after a workspace skip is reloaded', async () => {
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
        vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);
        const installed = tokenTemplate.filter(
          (model) => model.id !== 'kimi-k2.6',
        );
        mockSettings.workspace.settings = {
          modelProviders: { [AuthType.USE_OPENAI]: installed },
        };
        mockSettings.workspace.originalSettings = structuredClone(
          mockSettings.workspace.settings,
        );
        const first = setUpTokenPlanUpdate('qwen3.7-plus', installed, {
          version: tokenVersion,
          servedModels: servedRecord,
          retainedModels: ['glm-5'],
          postponedServedModels: tokenTemplate.map((model) => model.id).sort(),
          postponedVersion: tokenVersion,
          postponedAt: Date.now() - 1000,
        });
        try {
          await waitFor(() =>
            expect(first.result.current.providerUpdateRequest).toBeDefined(),
          );
          await act(async () =>
            first.result.current.providerUpdateRequest!.onConfirm('skip'),
          );
          first.unmount();
          const file = (settings: object): SettingsFile => {
            const persisted = JSON.parse(
              JSON.stringify(settings),
            ) as SettingsFile['settings'];
            return {
              path: '/tmp/provider-update-readback.json',
              settings: persisted,
              originalSettings: structuredClone(persisted),
            };
          };
          const reloaded = new LoadedSettings(
            file({}),
            file({}),
            file(mockSettings.user.originalSettings),
            file(mockSettings.workspace.originalSettings),
            true,
            new Set(),
          );
          const metadata = (reloaded.merged as Record<string, unknown>)[
            PROVIDER_METADATA_NS
          ] as Record<string, Record<string, unknown>>;
          expect(metadata[TOKEN_METADATA_KEY]!['retainedModels']).toEqual([]);
          expect(
            metadata[TOKEN_METADATA_KEY]!['postponedServedModels'],
          ).toEqual([]);
          expect(metadata[TOKEN_METADATA_KEY]!['postponedVersion']).toBe('');
          const next = renderHook(() =>
            useProviderUpdates(reloaded, mockConfig as never, mockAddItem),
          );
          await settleDiscovery();
          expect(next.result.current.providerUpdateRequest).toBeUndefined();
        } finally {
          first.unmount();
          mockSettings.workspace.settings = {};
          mockSettings.workspace.originalSettings = {};
        }
      });

      it('keeps the install when discovery would remove its last built-in', async () => {
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
        vi.mocked(discoverProviderModels).mockResolvedValue(
          tokenPlanProvider.models!,
        );
        const onlyModel = tokenTemplate.filter((model) => model.id === 'glm-5');
        const first = setUpTokenPlanUpdate('other-provider-model', onlyModel, {
          version: tokenVersion,
        });
        await waitFor(() =>
          expect(storedMetadata()['servedModels']).toHaveLength(
            tokenTemplate.length,
          ),
        );
        expect(first.result.current.providerUpdateRequest).toBeUndefined();
        first.unmount();
        const metadata = structuredClone(storedMetadata());
        vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);
        mockSettings.setValues.mockClear();
        for (let launch = 0; launch < 2; launch++) {
          const next = setUpTokenPlanUpdate(
            'other-provider-model',
            onlyModel,
            metadata,
          );
          await settleDiscovery();
          expect(next.result.current.providerUpdateRequest).toBeUndefined();
          expect(mockAddItem).not.toHaveBeenCalled();
          expect(writes()).toEqual([]);
          expect(mockSettings.merged['modelProviders']).toEqual({
            [AuthType.USE_OPENAI]: onlyModel,
          });
          next.unmount();
        }
      });

      it.each(['update', 'skip'] as const)(
        'rechecks retained models after switching away, then honors %s',
        async (choice) => {
          process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
          vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);
          const first = setUpTokenPlanUpdate('glm-5');
          await waitFor(() =>
            expect(first.result.current.providerUpdateRequest).toBeDefined(),
          );
          // Both the discovery-time and confirm-time selections are preserved.
          mockConfig.getModel.mockReturnValue('kimi-k2.6');
          await act(async () =>
            first.result.current.providerUpdateRequest!.onConfirm('update'),
          );
          expect(storedMetadata()['retainedModels']).toEqual([
            'glm-5',
            'kimi-k2.6',
          ]);
          expect(storedMetadata()['servedModels']).toEqual(servedRecord);
          first.unmount();
          const second = setUpTokenPlanUpdate(
            'qwen3.7-plus',
            tokenTemplate,
            structuredClone(storedMetadata()),
          );
          await waitFor(() =>
            expect(second.result.current.providerUpdateRequest).toBeDefined(),
          );
          expect(
            second.result.current.providerUpdateRequest!.entries[0]!.diff
              .removed,
          ).toEqual(unservedIds);
          await act(async () =>
            second.result.current.providerUpdateRequest!.onConfirm(choice),
          );
          expect(storedMetadata()['retainedModels']).toEqual([]);
          if (choice === 'update')
            expect(installedIds()).toEqual(
              servedSpecs.map((model) => model.id),
            );
          second.unmount();
          const third = setUpTokenPlanUpdate(
            'qwen3.7-plus',
            choice === 'update' ? servedTemplate : tokenTemplate,
            structuredClone(storedMetadata()),
          );
          await settleDiscovery();
          expect(third.result.current.providerUpdateRequest).toBeUndefined();
        },
      );

      it('records a retained selection without prompting until the selection changes', async () => {
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
        vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);
        const installed = tokenTemplate.filter(
          (model) => model.id !== 'kimi-k2.6',
        );
        const first = setUpTokenPlanUpdate('glm-5', installed, {
          version: tokenVersion,
        });
        await waitFor(() =>
          expect(storedMetadata()['retainedModels']).toEqual(['glm-5']),
        );
        expect(first.result.current.providerUpdateRequest).toBeUndefined();
        first.unmount();
        const same = setUpTokenPlanUpdate(
          'glm-5',
          installed,
          structuredClone(storedMetadata()),
        );
        await settleDiscovery();
        expect(same.result.current.providerUpdateRequest).toBeUndefined();
        same.unmount();
        const changed = setUpTokenPlanUpdate(
          'qwen3.7-plus',
          installed,
          structuredClone(storedMetadata()),
        );
        await waitFor(() =>
          expect(changed.result.current.providerUpdateRequest).toBeDefined(),
        );
        expect(
          changed.result.current.providerUpdateRequest!.entries[0]!.diff
            .removed,
        ).toEqual(['glm-5']);
      });

      it.each(['update', 'skip', 'noop'] as const)(
        'clears a previous served-set postponement after %s',
        async (choice) => {
          process.env[TOKEN_PLAN_ENV_KEY] = 'sk-team';
          const nextSpecs = tokenPlanProvider.models!.filter(
            (model) => model.id !== 'glm-5',
          );
          const nextTemplate = tokenTemplate.filter(
            (model) => model.id !== 'glm-5',
          );
          vi.mocked(discoverProviderModels).mockResolvedValue(nextSpecs);
          const first = setUpTokenPlanUpdate(
            'qwen3.7-plus',
            choice === 'noop' ? nextTemplate : tokenTemplate,
            {
              version: tokenVersion,
              servedModels: servedRecord,
              postponedServedModels: servedRecord,
              postponedVersion: tokenVersion,
              postponedAt: Date.now() - 1000,
            },
          );
          if (choice === 'noop') {
            await waitFor(() =>
              expect(storedMetadata()['servedModels']).toHaveLength(
                nextTemplate.length,
              ),
            );
            expect(first.result.current.providerUpdateRequest).toBeUndefined();
          } else {
            await waitFor(() =>
              expect(first.result.current.providerUpdateRequest).toBeDefined(),
            );
            await act(async () =>
              first.result.current.providerUpdateRequest!.onConfirm(choice),
            );
          }
          expect(storedMetadata()['postponedServedModels']).toEqual([]);
          expect(storedMetadata()['postponedAt']).toBeUndefined();
          expect(storedMetadata()['postponedVersion']).toBe('');
          first.unmount();
          vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);
          const next = setUpTokenPlanUpdate(
            'qwen3.7-plus',
            choice === 'skip' ? tokenTemplate : nextTemplate,
            structuredClone(storedMetadata()),
          );
          await waitFor(() =>
            expect(next.result.current.providerUpdateRequest).toBeDefined(),
          );
          expect(
            next.result.current.providerUpdateRequest!.entries[0]!.diff.removed,
          ).toEqual(choice === 'skip' ? unservedIds : ['kimi-k2.6']);
        },
      );

      it('rechecks the served set even when the current version was skipped', async () => {
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
        vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);
        const { result } = setUpTokenPlanUpdate('qwen3.7-plus', tokenTemplate, {
          version: tokenVersion,
          ignoredVersion: tokenVersion,
        });
        await waitFor(() =>
          expect(result.current.providerUpdateRequest).toBeDefined(),
        );
        expect(
          result.current.providerUpdateRequest!.entries[0]!.diff.removed,
        ).toEqual(unservedIds);
      });

      it('prompts again after the served-set postponement expires', async () => {
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
        vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);
        const { result } = setUpTokenPlanUpdate('qwen3.7-plus', tokenTemplate, {
          version: tokenVersion,
          postponedServedModels: servedRecord,
          postponedAt: Date.now() - 25 * 60 * 60 * 1000,
        });
        await waitFor(() =>
          expect(result.current.providerUpdateRequest).toBeDefined(),
        );
        expect(
          result.current.providerUpdateRequest!.entries[0]!.diff.removed,
        ).toEqual(unservedIds);
      });

      it('removes unserved models installed by an earlier update', async () => {
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
        vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);

        const { result } = setUpTokenPlanUpdate('qwen3.7-plus', tokenTemplate, {
          version: tokenVersion,
        });

        await waitFor(() => {
          expect(result.current.providerUpdateRequest).toBeDefined();
        });
        expect(result.current.providerUpdateRequest!.entries[0]!.diff).toEqual({
          added: [],
          removed: unservedIds,
          currentModelAffected: false,
        });

        await result.current.providerUpdateRequest!.onConfirm('update');

        await waitFor(() => {
          expect(mockConfig.reloadModelProvidersConfig).toHaveBeenCalled();
        });
        expect(installedIds()).toEqual(servedSpecs.map((model) => model.id));
        expect(writes()).toContainEqual({
          key: metadataKey('servedModels'),
          value: servedRecord,
        });
      });

      it('offers newly served models after the key changes', async () => {
        // Recorded for a Personal key; a Team key is now served everything.
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-team';
        vi.mocked(discoverProviderModels).mockResolvedValue(
          tokenPlanProvider.models!.map((model) => ({ id: model.id })),
        );

        const { result } = setUpTokenPlanUpdate(
          'qwen3.7-plus',
          servedTemplate,
          { version: tokenVersion, servedModels: servedRecord },
        );

        await waitFor(() => {
          expect(result.current.providerUpdateRequest).toBeDefined();
        });
        expect(result.current.providerUpdateRequest!.entries[0]!.diff).toEqual({
          added: unservedIds,
          removed: [],
          currentModelAffected: false,
        });
      });

      it('does not prompt when the served models are unchanged', async () => {
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
        vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);

        const { result } = setUpTokenPlanUpdate(
          'qwen3.7-plus',
          servedTemplate,
          { version: tokenVersion, servedModels: servedRecord },
        );

        await waitFor(() => {
          expect(discoverProviderModels).toHaveBeenCalled();
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(result.current.providerUpdateRequest).toBeUndefined();
        expect(writes()).toEqual([]);
      });

      it('records the served models without prompting when nothing changes', async () => {
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
        vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);

        const { result } = setUpTokenPlanUpdate(
          'qwen3.7-plus',
          servedTemplate,
          { version: tokenVersion },
        );

        await waitFor(() => {
          expect(writes()).toContainEqual({
            key: metadataKey('servedModels'),
            value: servedRecord,
          });
        });
        expect(result.current.providerUpdateRequest).toBeUndefined();
      });

      it('does not prompt when discovery fails', async () => {
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';

        const { result } = setUpTokenPlanUpdate('qwen3.7-plus', tokenTemplate, {
          version: tokenVersion,
          servedModels: servedRecord,
        });

        await waitFor(() => {
          expect(discoverProviderModels).toHaveBeenCalled();
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(result.current.providerUpdateRequest).toBeUndefined();
      });

      it('skip accepts the served models instead of ignoring the version', async () => {
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
        vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);

        const { result } = setUpTokenPlanUpdate('qwen3.7-plus', tokenTemplate, {
          version: tokenVersion,
        });

        await waitFor(() => {
          expect(result.current.providerUpdateRequest).toBeDefined();
        });
        await result.current.providerUpdateRequest!.onConfirm('skip');

        expect(writes()).toContainEqual({
          key: metadataKey('servedModels'),
          value: servedRecord,
        });
        expect(writes().map((write) => write.key)).not.toContain(
          metadataKey('ignoredVersion'),
        );
      });
      it('does not offer a served model the user left out', async () => {
        // No recorded check yet, e.g. right after /auth or an older update.
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
        vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);

        const { result } = setUpTokenPlanUpdate(
          'qwen3.7-plus',
          servedTemplate.filter((model) => model.id !== 'qwen3.6-plus'),
          { version: tokenVersion },
        );

        await waitFor(() => {
          expect(writes()).toContainEqual({
            key: metadataKey('servedModels'),
            value: servedRecord,
          });
        });
        expect(result.current.providerUpdateRequest).toBeUndefined();
        expect(writes().map((write) => write.key)).not.toContain(
          metadataKey('version'),
        );
      });

      it('offers only the models newly served since the last check', async () => {
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-team';
        vi.mocked(discoverProviderModels).mockResolvedValue(
          tokenPlanProvider.models!.map((model) => ({ id: model.id })),
        );

        const { result } = setUpTokenPlanUpdate(
          'qwen3.7-plus',
          servedTemplate.filter((model) => model.id !== 'qwen3.6-plus'),
          { version: tokenVersion, servedModels: servedRecord },
        );

        await waitFor(() => {
          expect(result.current.providerUpdateRequest).toBeDefined();
        });
        expect(result.current.providerUpdateRequest!.entries[0]!.diff).toEqual({
          added: unservedIds,
          removed: [],
          currentModelAffected: false,
        });
      });

      it('later postpones the served models, not the version', async () => {
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
        vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);

        const { result } = setUpTokenPlanUpdate('qwen3.7-plus', tokenTemplate, {
          version: tokenVersion,
        });

        await waitFor(() => {
          expect(result.current.providerUpdateRequest).toBeDefined();
        });
        await result.current.providerUpdateRequest!.onConfirm('later');

        expect(writes()).toContainEqual({
          key: metadataKey('postponedServedModels'),
          value: servedRecord,
        });
        expect(writes()).toContainEqual({
          key: metadataKey('postponedVersion'),
          value: '',
        });
      });

      it('does not prompt for postponed served models during the cooldown', async () => {
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
        vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);

        const { result } = setUpTokenPlanUpdate('qwen3.7-plus', tokenTemplate, {
          version: tokenVersion,
          postponedServedModels: servedRecord,
          postponedAt: Date.now() - 1000,
        });

        await waitFor(() => {
          expect(discoverProviderModels).toHaveBeenCalled();
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(result.current.providerUpdateRequest).toBeUndefined();
      });

      it('prompts when the served models differ from the postponed ones', async () => {
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
        vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);

        const { result } = setUpTokenPlanUpdate('qwen3.7-plus', tokenTemplate, {
          version: tokenVersion,
          postponedServedModels: [...servedRecord, 'glm-5'].sort(),
          postponedAt: Date.now() - 1000,
        });

        await waitFor(() => {
          expect(result.current.providerUpdateRequest).toBeDefined();
        });
      });

      it('ignores a version postponement left from before the update', async () => {
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
        vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);

        const { result } = setUpTokenPlanUpdate('qwen3.7-plus', tokenTemplate, {
          version: tokenVersion,
          postponedVersion: tokenVersion,
          postponedAt: Date.now() - 1000,
        });

        await waitFor(() => {
          expect(result.current.providerUpdateRequest).toBeDefined();
        });
      });
    });

    it('skips discovery when no key is stored', async () => {
      const { result } = setUpTokenPlanUpdate();

      await waitFor(() => {
        expect(result.current.providerUpdateRequest).toBeDefined();
      });
      expect(discoverProviderModels).not.toHaveBeenCalled();
    });
  });
});
