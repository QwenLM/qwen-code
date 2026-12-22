/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Backend-facing integration tests for the dialog data/result wiring (R2):
 * model entries + selection persistence, theme application, permissions data
 * + mutations, and the MCP/extension feeds for the mounted dialogs.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { SubscriptionOAuthError } from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';

vi.mock('@qwen-code/qwen-code-core/qwen/subscription-session.js', () => ({
  QwenSubscriptionSession: class {
    isSignedIn = () => true;
    getIdentity = () => 'login';
  },
}));

// theme.ts (via the dialog modules) builds a SyntaxStyle at module scope,
// which needs the OpenTUI native FFI — unavailable in the test runtime. Stub
// the graphics surface like the other dialog tests do.
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));

import {
  AuthType,
  MCPServerStatus,
  type AvailableModel,
  type Config,
  type OAuthToken,
} from '@qwen-code/qwen-code-core';
import { SettingScope } from '../../config/settings.js';
import type { LoadedSettings, Settings } from '../../config/settings.js';
import { themeManager } from '../themes/theme-manager.js';
import {
  addPermissionRule,
  applyExtensionFavorite,
  applyExtensionScopeChange,
  applyExtensionToggle,
  applyExtensionUninstall,
  applyExtensionUpdateCheck,
  applyMcpServerAction,
  applyModelSelection,
  applyThemeSelection,
  buildExtensionRows,
  buildMcpServers,
  buildModelEntries,
  buildPermissionsData,
  computeModelDialogInitialKey,
  deletePermissionRule,
  enrichMcpOAuthState,
  getMcpServerResources,
  getMcpServerTools,
} from './dialog-data.js';
import type { McpServerInfo } from './dialogs-mcp.js';
import {
  buildModelSelectionKey,
  type OpenTuiModelEntry,
} from './dialogs-model.js';

interface WrittenValue {
  scope: SettingScope;
  key: string;
  value: unknown;
}

interface FakeSettings {
  settings: LoadedSettings;
  written: WrittenValue[];
}

function createFakeSettings(options?: {
  isTrusted?: boolean;
  user?: Settings;
  workspace?: Settings;
  system?: Settings;
}): FakeSettings {
  const written: WrittenValue[] = [];
  const user = options?.user ?? {};
  const workspace = options?.workspace ?? {};
  const system = options?.system ?? {};
  const merged: Record<string, unknown> = {};
  const settings = {
    user: { settings: user, originalSettings: user },
    workspace: { settings: workspace, originalSettings: workspace },
    recomputeMerged: vi.fn(),
    get merged() {
      return merged as Settings;
    },
    isTrusted: options?.isTrusted ?? false,
    setValue: (scope: SettingScope, key: string, value: unknown) => {
      written.push({ scope, key, value });
      if (key === 'mcp.excluded') {
        const target = scope === SettingScope.User ? user : workspace;
        target.mcp = { ...target.mcp, excluded: value as string[] };
      }
      if (key === 'ui.theme') {
        const ui = (merged['ui'] ?? {}) as Record<string, unknown>;
        ui['theme'] = value;
        const customThemes: Record<string, unknown> = {};
        for (const scopeSettings of [user, workspace]) {
          const uiCustomThemes = ((
            (scopeSettings.ui ?? {}) as Record<string, unknown>
          )['customThemes'] ?? {}) as Record<string, unknown>;
          Object.assign(customThemes, uiCustomThemes);
        }
        if (Object.keys(customThemes).length > 0) {
          ui['customThemes'] = customThemes;
        }
        merged['ui'] = ui;
      }
      if (key.startsWith('permissions.')) {
        const type = key.split('.')[1] as string;
        const permissions = (merged['permissions'] ?? {}) as Record<
          string,
          string[]
        >;
        permissions[type] = value as string[];
        merged['permissions'] = permissions;
        const target =
          scope === SettingScope.User
            ? user
            : scope === SettingScope.Workspace
              ? workspace
              : null;
        if (target) {
          (target as Record<string, unknown>)['permissions'] = permissions;
        }
      }
    },
    forScope: (scope: SettingScope) => {
      const scoped =
        scope === SettingScope.User
          ? user
          : scope === SettingScope.Workspace
            ? workspace
            : scope === SettingScope.System
              ? system
              : {};
      return { settings: scoped, originalSettings: scoped };
    },
  } as unknown as LoadedSettings;
  return { settings, written };
}

function stubConfig(overrides: Partial<Config>): Config {
  return overrides as Config;
}

describe('buildModelEntries', () => {
  it('keeps the protocol visible for subscription video models', async () => {
    const catalog = await import(
      '@qwen-code/qwen-code-core/qwen/subscription-models.js'
    );
    const cached = vi
      .spyOn(catalog, 'readCachedSubscriptionCatalog')
      .mockReturnValueOnce({
        revision: 'login',
        scenes: { video: [{ id: 'clip' }] },
      });
    const config = stubConfig({
      getModelProvidersConfig: () => ({}),
      getProviderProtocolConfig: () => ({}),
    });
    const entry = buildModelEntries(config, 'video')[0];
    expect(entry.description).toBeUndefined();
    expect(entry.model?.videoProtocol).toBe('dashscope-video');
    cached.mockRestore();
  });

  it('only lists fresh discovery results, preserving scene order and API Key candidates', () => {
    const catalog: AvailableModel[] = [
      {
        id: 'saved-old',
        label: 'Saved old',
        authType: AuthType.QWEN_SUBSCRIPTION,
        subscriptionScenes: ['voice'],
      },
      {
        id: 'second',
        label: 'Second',
        authType: AuthType.QWEN_SUBSCRIPTION,
        subscriptionScenes: ['voice'],
      },
      {
        id: 'first',
        label: 'First',
        authType: AuthType.QWEN_SUBSCRIPTION,
        subscriptionScenes: ['voice'],
      },
      { id: 'api', label: 'API', authType: AuthType.USE_OPENAI },
    ];
    let ids: string[] = [];
    const config = stubConfig({
      getAllConfiguredModels: () => catalog,
      getSubscriptionModelIds: () => ids,
    });
    expect(
      buildModelEntries(config, 'voice', true).map((entry) => entry.modelId),
    ).toEqual(['api']);
    ids = ['first', 'second'];
    expect(
      buildModelEntries(config, 'voice', true).map((entry) => entry.modelId),
    ).toEqual(['first', 'second', 'api']);
    ids = [];
    expect(
      buildModelEntries(config, 'voice', true).map((entry) => entry.modelId),
    ).toEqual(['api']);
  });

  it('only shows subscription models advertised for the requested scene', () => {
    const catalog: AvailableModel[] = [
      {
        id: 'chat',
        label: 'Chat',
        authType: AuthType.QWEN_SUBSCRIPTION,
        subscriptionChatModel: true,
      },
      {
        id: 'audio',
        label: 'Audio',
        authType: AuthType.QWEN_SUBSCRIPTION,
        subscriptionChatModel: false,
        subscriptionScenes: ['voice'],
      },
      {
        id: 'both',
        label: 'Both',
        authType: AuthType.QWEN_SUBSCRIPTION,
        subscriptionChatModel: true,
        subscriptionScenes: ['voice'],
      },
    ];
    const config = stubConfig({ getAllConfiguredModels: () => catalog });
    expect(
      buildModelEntries(config, 'primary', true).map((m) => m.modelId),
    ).toEqual(['chat', 'both']);
    expect(
      buildModelEntries(config, 'voice', true).map((m) => m.modelId),
    ).toEqual(['audio', 'both']);
    expect(buildModelEntries(config, 'fast', true)).toEqual([]);
  });
  it('keeps subscription models in gateway order in the primary picker', () => {
    const catalog = [
      { id: 'api', label: 'API', authType: AuthType.USE_OPENAI },
      { id: 'qwen4', label: 'Qwen4', authType: AuthType.QWEN_SUBSCRIPTION },
      {
        id: 'qwen3.8-flash',
        label: 'Flash',
        authType: AuthType.QWEN_SUBSCRIPTION,
      },
      { id: 'qwen3.8-max', label: 'Max', authType: AuthType.QWEN_SUBSCRIPTION },
      { id: 'qwen3.8-max', label: 'API Max', authType: AuthType.USE_OPENAI },
    ];
    const config = stubConfig({
      getAuthType: () => AuthType.USE_OPENAI,
      getAllConfiguredModels: () => catalog,
    });
    expect(
      buildModelEntries(config, 'primary').map(({ label }) => label),
    ).toEqual(['Qwen4', 'Flash', 'Max', 'API', 'API Max']);
    expect(buildModelEntries(config, 'fast').map(({ label }) => label)).toEqual(
      ['API', 'API Max'],
    );
  });

  const models = [
    {
      id: 'm1',
      label: 'M1',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://provider.example',
      contextWindowSize: 8192,
    },
    {
      id: 'fast1',
      label: 'Fast',
      authType: AuthType.USE_OPENAI,
      fastOnly: true,
    },
    {
      id: 'img1',
      label: 'Image',
      authType: AuthType.USE_OPENAI,
      imageOnly: true,
    },
    {
      id: 'dual1',
      label: 'Dual vision/image',
      authType: AuthType.USE_OPENAI,
      visionOnly: true,
      supportsImageGeneration: true,
    },
    {
      id: 'oauth1',
      label: 'OAuth',
      authType: AuthType.QWEN_OAUTH,
    },
    {
      id: 'rt1',
      label: 'Runtime',
      authType: AuthType.USE_OPENAI,
      isRuntimeModel: true,
      runtimeSnapshotId: '$runtime|openai|rt1',
    },
  ];

  it('lists registry + runtime models for the primary selector', () => {
    const config = stubConfig({
      getAllConfiguredModels: (() =>
        models) as Config['getAllConfiguredModels'],
      getAuthType: () => AuthType.USE_OPENAI,
    } as Partial<Config>);
    const entries = buildModelEntries(config, 'primary');
    const ids = entries.map((entry) => entry.modelId);
    expect(ids).toEqual(['m1', 'rt1']);
    expect(entries[0]?.key).toBe(
      buildModelSelectionKey(
        String(AuthType.USE_OPENAI),
        'm1',
        'https://provider.example',
      ),
    );
  });

  it('includes fast-only entries only in fast mode', () => {
    const config = stubConfig({
      getAllConfiguredModels: (() =>
        models) as Config['getAllConfiguredModels'],
      getAuthType: () => AuthType.USE_OPENAI,
    } as Partial<Config>);
    expect(
      buildModelEntries(config, 'fast').map((entry) => entry.modelId),
    ).toEqual(['m1', 'fast1', 'rt1']);
  });

  it('lists only image models in image mode', () => {
    const config = stubConfig({
      getAllConfiguredModels: (() =>
        models) as Config['getAllConfiguredModels'],
      getAuthType: () => AuthType.USE_OPENAI,
      resolveImageGenerationModel: ((selector: string) =>
        selector.includes('img1') || selector.includes('dual1')
          ? { model: 'img1', baseUrl: 'https://img.example', apiKeyEnv: 'K' }
          : undefined) as Config['resolveImageGenerationModel'],
    } as Partial<Config>);
    // dual1 is visionOnly AND image-capable: ink keeps it in the image
    // selector (isVisionModelMode || isImageModelMode || !m.visionOnly).
    expect(
      buildModelEntries(config, 'image').map((entry) => entry.modelId),
    ).toEqual(['img1', 'dual1']);
  });

  it('shows QWEN_OAUTH models only under that auth type', () => {
    const config = stubConfig({
      getAllConfiguredModels: (() =>
        models) as Config['getAllConfiguredModels'],
      getAuthType: () => AuthType.QWEN_OAUTH,
    } as Partial<Config>);
    expect(
      buildModelEntries(config, 'primary').map((entry) => entry.modelId),
    ).toContain('oauth1');
  });

  it('keys runtime rows by their snapshot id and carries the raw model', () => {
    const config = stubConfig({
      getAllConfiguredModels: (() =>
        models) as Config['getAllConfiguredModels'],
      getAuthType: () => AuthType.USE_OPENAI,
    } as Partial<Config>);
    const entries = buildModelEntries(config, 'primary');
    const runtime = entries.find((entry) => entry.modelId === 'rt1');
    expect(runtime?.key).toBe('$runtime|openai|rt1');
    expect(runtime?.model?.id).toBe('rt1');
  });

  it('synthesizes the row description ink folds the markers into', () => {
    const config = stubConfig({
      getAllConfiguredModels: (() => [
        { id: 'bare', label: 'Bare', authType: AuthType.USE_OPENAI },
        {
          id: 'rt',
          label: 'Rt',
          authType: AuthType.USE_OPENAI,
          isRuntimeModel: true,
          runtimeSnapshotId: '$runtime|openai|rt',
        },
        {
          id: 'rt2',
          label: 'Rt2',
          authType: AuthType.USE_OPENAI,
          description: 'Served live',
          isRuntimeModel: true,
          runtimeSnapshotId: '$runtime|openai|rt2',
        },
        { id: 'oa', label: 'Oa', authType: AuthType.QWEN_OAUTH },
      ]) as Config['getAllConfiguredModels'],
      getAuthType: () => AuthType.QWEN_OAUTH,
    } as Partial<Config>);
    const byId = new Map(
      buildModelEntries(config, 'primary').map((entry) => [
        entry.modelId,
        entry.description,
      ]),
    );
    // A plain row keeps no line under its title…
    expect(byId.get('bare')).toBeUndefined();
    // …a runtime row always gets one, and an OAuth row the switch-away notice.
    expect(byId.get('rt')).toBe('Runtime model');
    expect(byId.get('rt2')).toBe('Served live (Runtime)');
    expect(byId.get('oa')).toBe(
      'Discontinued — switch to Coding Plan or API Key',
    );
  });

  it('drops image rows the runtime cannot resolve', () => {
    const noResolver = stubConfig({
      getAllConfiguredModels: (() =>
        models) as Config['getAllConfiguredModels'],
      getAuthType: () => AuthType.USE_OPENAI,
    } as Partial<Config>);
    expect(buildModelEntries(noResolver, 'image')).toEqual([]);

    const rejectingResolver = stubConfig({
      getAllConfiguredModels: (() =>
        models) as Config['getAllConfiguredModels'],
      getAuthType: () => AuthType.USE_OPENAI,
      resolveImageGenerationModel: (() =>
        undefined) as Config['resolveImageGenerationModel'],
    } as Partial<Config>);
    expect(buildModelEntries(rejectingResolver, 'image')).toEqual([]);
  });

  it('returns no entries without a config', () => {
    expect(buildModelEntries(undefined, 'primary')).toEqual([]);
  });
});

describe('applyModelSelection', () => {
  function modelRow(
    model: Partial<AvailableModel> & { id: string },
  ): OpenTuiModelEntry {
    const full: AvailableModel = {
      label: model.id,
      authType: AuthType.USE_OPENAI,
      ...model,
    };
    const key = buildModelSelectionKey(
      String(full.authType),
      full.id,
      full.baseUrl,
    );
    return {
      key,
      value: key,
      authType: String(full.authType),
      label: full.label,
      modelId: full.id,
      model: full,
    };
  }

  function resolvedConfig(overrides: Partial<Config>): Config {
    return stubConfig({
      getAllConfiguredModels: () => [],
      getAuthType: () => AuthType.USE_OPENAI,
      getContentGeneratorConfig: (() => ({
        authType: AuthType.USE_OPENAI,
        model: 'm2',
        baseUrl: 'https://provider.example',
        apiKey: 'sk-1234567',
      })) as Config['getContentGeneratorConfig'],
      getUsageStatisticsEnabled: (() =>
        false) as Config['getUsageStatisticsEnabled'],
      ...overrides,
    } as Partial<Config>);
  }

  it('hides signed-out subscription entries while retaining an API-key model with the same id', () => {
    const config = resolvedConfig({
      getAuthType: () => AuthType.QWEN_SUBSCRIPTION,
      getModel: () => 'qwen3.8-max',
      getAllConfiguredModels: () => [
        {
          id: 'qwen3.8-max',
          label: 'Subscription',
          authType: AuthType.QWEN_SUBSCRIPTION,
        },
        {
          id: 'qwen3.8-max',
          label: 'API key model',
          authType: AuthType.USE_OPENAI,
        },
      ],
    });
    expect(
      buildModelEntries(config, 'primary', false).map(
        ({ authType }) => authType,
      ),
    ).toEqual([AuthType.USE_OPENAI]);
    expect(
      buildModelEntries(config, 'primary', true).map(
        ({ authType }) => authType,
      ),
    ).toEqual([AuthType.QWEN_SUBSCRIPTION, AuthType.USE_OPENAI]);
    expect(config.getModel()).toBe('qwen3.8-max');
    expect(config.getAuthType()).toBe(AuthType.QWEN_SUBSCRIPTION);
  });

  describe('primary mode (default selection)', () => {
    it.each([undefined, 'workspace', 'user'] as const)(
      'shows only the subscription model selection with scope %s',
      async (persistScope) => {
        const switchModel = vi.fn(async () => {});
        const config = resolvedConfig({
          switchModel,
          getAuthType: () => AuthType.QWEN_SUBSCRIPTION,
          getContentGeneratorConfig: () => ({
            authType: AuthType.QWEN_SUBSCRIPTION,
            model: 'qwen3.8-max',
            baseUrl: 'https://gateway.example/v1',
            apiKey: 'SUBSCRIPTION_TOKEN',
          }),
        });
        const { settings, written } = createFakeSettings({ isTrusted: true });
        const entry = modelRow({
          id: 'qwen3.8-max',
          authType: AuthType.QWEN_SUBSCRIPTION,
        });
        config.getAllConfiguredModels = () => [entry.model!];
        const outcome = await applyModelSelection({
          config,
          settings,
          entries: [entry],
          mode: 'primary',
          selectionKey: entry.key,
          persistScope,
        });
        const suffix =
          persistScope === 'workspace'
            ? ' (this project)'
            : persistScope === 'user'
              ? ' (global)'
              : '';
        expect(outcome).toEqual({
          ok: true,
          message: `Model: qwen3.8-max${suffix}`,
        });
        expect(switchModel).toHaveBeenCalled();
        expect(written).toContainEqual({
          scope:
            persistScope === 'workspace'
              ? SettingScope.Workspace
              : SettingScope.User,
          key: 'model.name',
          value: 'qwen3.8-max',
        });
      },
    );

    it('switches the runtime model before persisting model.name', async () => {
      const switchModel = vi.fn(async () => {});
      const config = resolvedConfig({
        switchModel: switchModel as Config['switchModel'],
      });
      const { settings, written } = createFakeSettings();
      const entries = [
        modelRow({ id: 'm2', baseUrl: 'https://provider.example' }),
      ];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'primary',
        selectionKey: entries[0].key,
      });

      expect(switchModel).toHaveBeenCalledWith(
        AuthType.USE_OPENAI,
        'm2',
        expect.objectContaining({
          baseUrl: 'https://provider.example',
          initializeIfNeeded: true,
        }),
      );
      expect(written).toContainEqual({
        scope: SettingScope.User,
        key: 'model.name',
        value: 'm2',
      });
      expect(written).toContainEqual({
        scope: SettingScope.User,
        key: 'model.baseUrl',
        value: 'https://provider.example',
      });
      expect(written).toContainEqual({
        scope: SettingScope.User,
        key: 'security.auth.selectedType',
        value: AuthType.USE_OPENAI,
      });
      // Persisted only after the runtime switch resolved, with its outcome.
      expect(
        written.findIndex((write) => write.key === 'model.name'),
      ).toBeGreaterThan(-1);
      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        expect(outcome.message).toContain('Using model: m2');
      }
    });

    it('does not persist before the switch resolves', async () => {
      const writesSeenDuringSwitch: number[] = [];
      const { settings, written } = createFakeSettings();
      const switchModel = vi.fn(async () => {
        writesSeenDuringSwitch.push(written.length);
      });
      const config = resolvedConfig({
        switchModel: switchModel as Config['switchModel'],
      });
      const entries = [modelRow({ id: 'm2' })];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'primary',
        selectionKey: entries[0].key,
      });

      expect(outcome.ok).toBe(true);
      expect(writesSeenDuringSwitch).toEqual([0]);
    });

    it('keeps the dialog open and settings untouched when switchModel fails', async () => {
      const switchModel = vi.fn(async () => {
        throw new Error('network down');
      });
      const config = resolvedConfig({
        switchModel: switchModel as Config['switchModel'],
      });
      const { settings, written } = createFakeSettings();
      const entries = [modelRow({ id: 'm2' })];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'primary',
        selectionKey: entries[0].key,
      });

      expect(switchModel).toHaveBeenCalled();
      expect(written).toEqual([]);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error).toContain("Failed to switch model to 'm2'.");
        expect(outcome.error).toContain('network down');
      }
    });

    it('explains expired subscription selection and still permits another provider', async () => {
      const config = resolvedConfig({
        getAuthType: () => AuthType.QWEN_SUBSCRIPTION,
        switchModel: vi.fn(async (authType: AuthType) => {
          if (authType === AuthType.QWEN_SUBSCRIPTION)
            throw new SubscriptionOAuthError('session_changed');
        }),
      });
      const { settings, written } = createFakeSettings();
      const entries = [
        modelRow({ id: 'qwen3.8-flash', authType: AuthType.QWEN_SUBSCRIPTION }),
        modelRow({ id: 'm2' }),
      ];
      const failed = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'primary',
        selectionKey: entries[0].key,
      });
      expect(failed).toEqual({
        ok: false,
        error:
          'Your login credentials are no longer valid. Run /auth to sign in again.',
      });
      expect(written).toEqual([]);
      const switched = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'primary',
        selectionKey: entries[1].key,
      });
      expect(switched.ok).toBe(true);
      expect(written).toContainEqual({
        scope: SettingScope.User,
        key: 'model.name',
        value: 'm2',
      });
    });

    it('honors an explicit persist scope and falls back for untrusted workspaces', async () => {
      const trusted = createFakeSettings({ isTrusted: true });
      await applyModelSelection({
        config: resolvedConfig({
          switchModel: (async () => {}) as Config['switchModel'],
        }),
        settings: trusted.settings,
        entries: [modelRow({ id: 'm2' })],
        mode: 'primary',
        selectionKey: buildModelSelectionKey(String(AuthType.USE_OPENAI), 'm2'),
        persistScope: 'workspace',
      });
      expect(
        trusted.written.every(
          (write) => write.scope === SettingScope.Workspace,
        ),
      ).toBe(true);

      const untrusted = createFakeSettings({ isTrusted: false });
      await applyModelSelection({
        config: resolvedConfig({
          switchModel: (async () => {}) as Config['switchModel'],
        }),
        settings: untrusted.settings,
        entries: [modelRow({ id: 'm2' })],
        mode: 'primary',
        selectionKey: buildModelSelectionKey(String(AuthType.USE_OPENAI), 'm2'),
        persistScope: 'workspace',
      });
      expect(
        untrusted.written.every((write) => write.scope === SettingScope.User),
      ).toBe(true);
    });

    it('blocks discontinued qwen-oauth selections without switching', async () => {
      const switchModel = vi.fn(async () => {});
      const config = resolvedConfig({
        switchModel: switchModel as Config['switchModel'],
      });
      const { settings, written } = createFakeSettings();
      const entries = [
        modelRow({ id: 'old-model', authType: AuthType.QWEN_OAUTH }),
      ];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'primary',
        selectionKey: entries[0].key,
      });

      expect(switchModel).not.toHaveBeenCalled();
      expect(written).toEqual([]);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error).toContain('discontinued');
      }
    });

    it('passes runtime snapshot ids straight to switchModel', async () => {
      const switchModel = vi.fn(async () => {});
      const config = resolvedConfig({
        switchModel: switchModel as Config['switchModel'],
      });
      const { settings } = createFakeSettings();
      const snapshotId = `$runtime|${AuthType.USE_OPENAI}|rt-model`;

      const outcome = await applyModelSelection({
        config,
        settings,
        entries: [],
        mode: 'primary',
        selectionKey: snapshotId,
      });

      expect(outcome.ok).toBe(true);
      expect(switchModel).toHaveBeenCalledWith(
        AuthType.USE_OPENAI,
        snapshotId,
        expect.objectContaining({ baseUrl: undefined }),
      );
    });
  });

  describe('mode-specific selections', () => {
    it('fast mode writes fastModel and syncs Config.setFastModel', async () => {
      const setFastModel = vi.fn();
      const switchModel = vi.fn(async () => {});
      const config = resolvedConfig({
        setFastModel: setFastModel as Config['setFastModel'],
        switchModel: switchModel as Config['switchModel'],
      });
      const { settings, written } = createFakeSettings();
      const entries = [modelRow({ id: 'fast1' })];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'fast',
        selectionKey: entries[0].key,
      });

      expect(setFastModel).toHaveBeenCalledWith('openai:fast1');
      expect(written).toContainEqual({
        scope: SettingScope.User,
        key: 'fastModel',
        value: 'openai:fast1',
      });
      expect(
        written.find((write) => write.key === 'model.name'),
      ).toBeUndefined();
      expect(switchModel).not.toHaveBeenCalled();
      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        expect(outcome.message).toContain('Fast Model: openai:fast1');
      }
    });

    it('fast mode keeps the endpoint disambiguator in the persisted selector (#12760)', async () => {
      const setFastModel = vi.fn();
      const config = resolvedConfig({
        setFastModel: setFastModel as Config['setFastModel'],
      });
      const { settings, written } = createFakeSettings();
      const entries = [
        modelRow({ id: 'shared-fast', baseUrl: 'https://a.example/v1' }),
        modelRow({ id: 'shared-fast', baseUrl: 'https://b.example/v1' }),
      ];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'fast',
        selectionKey: entries[1].key,
      });

      expect(setFastModel).toHaveBeenCalledWith(
        'openai:shared-fast\0https://b.example/v1',
      );
      expect(written).toContainEqual({
        scope: SettingScope.User,
        key: 'fastModel',
        value: 'openai:shared-fast\0https://b.example/v1',
      });
      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        expect(outcome.message).toContain('Fast Model: openai:shared-fast');
        expect(outcome.message).not.toContain('\0');
      }
    });

    it('fast mode keeps a credential endpoint out of workspace-scope settings', async () => {
      const setFastModel = vi.fn();
      const config = resolvedConfig({
        setFastModel: setFastModel as Config['setFastModel'],
      });
      const { settings, written } = createFakeSettings({ isTrusted: true });
      const entries = [
        modelRow({
          id: 'shared-fast',
          baseUrl: 'https://user:tok3n@proxy.corp.example/v1',
        }),
        modelRow({ id: 'shared-fast', baseUrl: 'https://b.example/v1' }),
      ];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'fast',
        selectionKey: entries[0].key,
        persistScope: 'workspace',
      });

      // The shareable .qwen/settings.json only gets the bare selector.
      expect(written).toContainEqual({
        scope: SettingScope.Workspace,
        key: 'fastModel',
        value: 'openai:shared-fast',
      });
      expect(
        written.find((write) => write.key === 'fastModel')?.value,
      ).not.toContain('\0');
      // This session's in-memory pin still binds the row the user picked.
      expect(setFastModel).toHaveBeenCalledWith(
        'openai:shared-fast\0https://user:tok3n@proxy.corp.example/v1',
      );
      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        expect(outcome.message).toBe(
          'Fast Model: openai:shared-fast (this project) (endpoint not saved: project settings are shared)',
        );
      }
    });

    it('fast mode keeps a public endpoint disambiguator in workspace-scope settings', async () => {
      const config = resolvedConfig({
        setFastModel: vi.fn() as Config['setFastModel'],
      });
      const { settings, written } = createFakeSettings({ isTrusted: true });
      const entries = [
        modelRow({ id: 'shared-fast', baseUrl: 'https://a.example/v1' }),
        modelRow({ id: 'shared-fast', baseUrl: 'https://b.example/v1' }),
      ];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'fast',
        selectionKey: entries[1].key,
        persistScope: 'workspace',
      });

      expect(written).toContainEqual({
        scope: SettingScope.Workspace,
        key: 'fastModel',
        value: 'openai:shared-fast\0https://b.example/v1',
      });
      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        expect(outcome.message).toBe(
          'Fast Model: openai:shared-fast (this project)',
        );
      }
    });

    it('fast mode keeps a query-secret endpoint out of workspace-scope settings', async () => {
      const config = resolvedConfig({
        setFastModel: vi.fn() as Config['setFastModel'],
      });
      const { settings, written } = createFakeSettings({ isTrusted: true });
      const entries = [
        modelRow({
          id: 'shared-fast',
          baseUrl: 'https://gw.example/v1?key=sk-1',
        }),
      ];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'fast',
        selectionKey: entries[0].key,
        persistScope: 'workspace',
      });

      // Fail closed: the userinfo-stripping predicate alone would call this URL
      // clean and copy the query secret into the shared file.
      expect(written).toContainEqual({
        scope: SettingScope.Workspace,
        key: 'fastModel',
        value: 'openai:shared-fast',
      });
      expect(outcome.ok).toBe(true);
    });

    it('fast mode keeps a credential endpoint byte-identical at user scope', async () => {
      const setFastModel = vi.fn();
      const config = resolvedConfig({
        setFastModel: setFastModel as Config['setFastModel'],
      });
      const { settings, written } = createFakeSettings();
      const entries = [
        modelRow({
          id: 'shared-fast',
          baseUrl: 'https://user:tok3n@proxy.corp.example/v1',
        }),
      ];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'fast',
        selectionKey: entries[0].key,
        persistScope: 'user',
      });

      // Config.pinnedAuxEndpoint resolves the pin by exact compare, so the
      // private user file keeps the suffix untouched.
      expect(written).toContainEqual({
        scope: SettingScope.User,
        key: 'fastModel',
        value: 'openai:shared-fast\0https://user:tok3n@proxy.corp.example/v1',
      });
      expect(setFastModel).toHaveBeenCalledWith(
        'openai:shared-fast\0https://user:tok3n@proxy.corp.example/v1',
      );
      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        expect(outcome.message).toBe('Fast Model: openai:shared-fast (global)');
      }
    });

    it('compaction mode keeps a credential endpoint out of workspace-scope settings', async () => {
      const setCompactionModel = vi.fn();
      const config = resolvedConfig({
        setCompactionModel: setCompactionModel as Config['setCompactionModel'],
      });
      const { settings, written } = createFakeSettings({ isTrusted: true });
      const entries = [
        modelRow({
          id: 'shared-fast',
          baseUrl: 'https://user:tok3n@proxy.corp.example/v1',
        }),
      ];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'compaction',
        selectionKey: entries[0].key,
        persistScope: 'workspace',
      });

      expect(written).toContainEqual({
        scope: SettingScope.Workspace,
        key: 'compactionModel',
        value: 'openai:shared-fast',
      });
      expect(setCompactionModel).toHaveBeenCalledWith(
        'openai:shared-fast\0https://user:tok3n@proxy.corp.example/v1',
      );
      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        expect(outcome.message).toBe(
          'Compaction Model: openai:shared-fast (this project) (endpoint not saved: project settings are shared)',
        );
      }
    });

    it('vision mode writes visionModel and syncs Config.setVisionModel', async () => {
      const setVisionModel = vi.fn();
      const switchModel = vi.fn(async () => {});
      const config = resolvedConfig({
        setVisionModel: setVisionModel as Config['setVisionModel'],
        isCurrentPrimaryModel: (() => false) as Config['isCurrentPrimaryModel'],
        switchModel: switchModel as Config['switchModel'],
      });
      const { settings, written } = createFakeSettings();
      const entries = [
        modelRow({
          id: 'qv',
          baseUrl: 'https://v.example',
          modalities: { image: true },
        }),
      ];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'vision',
        selectionKey: entries[0].key,
      });

      expect(setVisionModel).toHaveBeenCalledWith(
        'openai:qv\0https://v.example',
      );
      expect(written).toContainEqual({
        scope: SettingScope.User,
        key: 'visionModel',
        value: 'openai:qv\0https://v.example',
      });
      expect(
        written.find((write) => write.key === 'model.name'),
      ).toBeUndefined();
      expect(switchModel).not.toHaveBeenCalled();
      expect(outcome.ok).toBe(true);
    });

    it('vision mode rejects pinning the current primary model', async () => {
      const setVisionModel = vi.fn();
      const config = resolvedConfig({
        setVisionModel: setVisionModel as Config['setVisionModel'],
        isCurrentPrimaryModel: (() => true) as Config['isCurrentPrimaryModel'],
      });
      const { settings, written } = createFakeSettings();
      const entries = [modelRow({ id: 'qv' })];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'vision',
        selectionKey: entries[0].key,
      });

      expect(setVisionModel).not.toHaveBeenCalled();
      expect(written).toEqual([]);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error).toContain('current primary model');
      }
    });

    it('compaction mode writes compactionModel and syncs Config.setCompactionModel', async () => {
      const setCompactionModel = vi.fn();
      const switchModel = vi.fn(async () => {});
      const config = resolvedConfig({
        setCompactionModel: setCompactionModel as Config['setCompactionModel'],
        switchModel: switchModel as Config['switchModel'],
      });
      const { settings, written } = createFakeSettings();
      const entries = [modelRow({ id: 'compact1' })];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'compaction',
        selectionKey: entries[0].key,
      });

      expect(setCompactionModel).toHaveBeenCalledWith('openai:compact1');
      expect(written).toContainEqual({
        scope: SettingScope.User,
        key: 'compactionModel',
        value: 'openai:compact1',
      });
      expect(
        written.find((write) => write.key === 'model.name'),
      ).toBeUndefined();
      expect(switchModel).not.toHaveBeenCalled();
      expect(outcome.ok).toBe(true);
    });

    it.each([
      'primary',
      'advisor',
      'fast',
      'vision',
      'compaction',
      'image',
    ] as const)(
      'rejects a shadowed subscription %s definition without changing the runtime',
      async (mode) => {
        const setters = {
          switchModel: vi.fn(),
          setAdvisorModel: vi.fn(),
          setFastModel: vi.fn(),
          setVisionModel: vi.fn(),
          setCompactionModel: vi.fn(),
          setImageModel: vi.fn(),
        };
        const entries = [
          modelRow({ id: 'selected', authType: AuthType.QWEN_SUBSCRIPTION }),
        ];
        const config = resolvedConfig({
          ...setters,
          getAllConfiguredModels: () => entries.map((entry) => entry.model!),
          resolveImageGenerationModel: () => ({
            model: 'selected',
            baseUrl: 'https://gateway.example/api/v1',
            authType: AuthType.QWEN_SUBSCRIPTION,
          }),
        });
        const { settings, written } = createFakeSettings();
        const forScope = settings.forScope;
        settings.forScope = (scope) =>
          scope === SettingScope.System
            ? ({
                settings: { modelProviders: { 'qwen-subscription': [] } },
                originalSettings: {},
                path: '/mock/settings.json',
              } as ReturnType<LoadedSettings['forScope']>)
            : forScope(scope);
        const result = await applyModelSelection({
          config,
          settings,
          entries,
          mode,
          selectionKey: entries[0].key,
        }).catch((error) => ({ ok: false, error: String(error) }));
        expect(result.ok).toBe(false);
        for (const setter of Object.values(setters))
          expect(setter).not.toHaveBeenCalled();
        expect(written).toEqual([]);
      },
    );

    it('image mode persists the account route without a gateway endpoint', async () => {
      const selector = 'qwen-subscription:qwen-image-3.0';
      const setImageModel = vi.fn(async () => {});
      const config = resolvedConfig({
        setImageModel,
        resolveImageGenerationModel: ((candidate: string) =>
          candidate === selector
            ? {
                model: 'qwen-image-3.0',
                baseUrl: 'https://gateway.example/v1',
                authType: AuthType.QWEN_SUBSCRIPTION,
              }
            : undefined) as Config['resolveImageGenerationModel'],
      });
      const { settings, written } = createFakeSettings();
      const entries = [
        modelRow({
          id: 'qwen-image-3.0',
          authType: AuthType.QWEN_SUBSCRIPTION,
          baseUrl: 'https://gateway.example/v1',
          subscriptionScenes: ['image'],
        }),
      ];
      config.getAllConfiguredModels = () =>
        entries.map((entry) => entry.model!);
      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'image',
        selectionKey: entries[0].key,
      });
      expect(outcome.ok).toBe(true);
      expect(written).toContainEqual({
        scope: SettingScope.User,
        key: 'modelProviders.qwen-subscription',
        value: [expect.objectContaining({ id: entries[0].modelId })],
      });
      expect(setImageModel).toHaveBeenCalledWith(selector);
      expect(written).toContainEqual({
        scope: SettingScope.User,
        key: 'imageModel',
        value: selector,
      });
    });

    it('selects the video endpoint without changing the chat or image model', async () => {
      const baseUrl = 'https://video.example/v1';
      const setVideoModel = vi.fn();
      const config = resolvedConfig({
        setVideoModel,
        resolveVideoGenerationModel: () => ({
          model: 'clip',
          baseUrl,
          apiKeyEnv: 'KEY',
          videoProtocol: 'openai-videos',
        }),
      });
      const { settings, written } = createFakeSettings();
      const entry = modelRow({ id: 'clip', baseUrl });
      const result = await applyModelSelection({
        config,
        settings,
        entries: [entry],
        mode: 'video',
        selectionKey: entry.key,
      });
      expect(result.ok).toBe(true);
      const value = 'openai:clip\0https://video.example/v1';
      expect(written).toEqual([
        { scope: SettingScope.User, key: 'videoModel', value },
      ]);
      expect(setVideoModel).toHaveBeenCalledWith(value);
    });

    it('image mode applies the runtime image model before persisting imageModel', async () => {
      const setImageModel = vi.fn(async () => {});
      const switchModel = vi.fn(async () => {});
      const baseUrl = 'https://img.example/v1';
      const selector = `openai:img-gen\0${baseUrl}`;
      const config = resolvedConfig({
        setImageModel: setImageModel as Config['setImageModel'],
        resolveImageGenerationModel: ((candidate: string) =>
          candidate === selector
            ? { model: 'img-gen', baseUrl, apiKeyEnv: 'IMG_KEY' }
            : undefined) as Config['resolveImageGenerationModel'],
        switchModel: switchModel as Config['switchModel'],
      });
      const { settings, written } = createFakeSettings();
      const entries = [modelRow({ id: 'img-gen', baseUrl, imageOnly: true })];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'image',
        selectionKey: entries[0].key,
      });

      expect(setImageModel).toHaveBeenCalledWith(selector);
      expect(written).toContainEqual({
        scope: SettingScope.User,
        key: 'imageModel',
        value: selector,
      });
      expect(
        written.find((write) => write.key === 'model.name'),
      ).toBeUndefined();
      expect(switchModel).not.toHaveBeenCalled();
      expect(outcome.ok).toBe(true);
    });

    it('image mode rejects models the runtime cannot resolve', async () => {
      const setImageModel = vi.fn(async () => {});
      const config = resolvedConfig({
        setImageModel: setImageModel as Config['setImageModel'],
        resolveImageGenerationModel: (() =>
          undefined) as Config['resolveImageGenerationModel'],
      });
      const { settings, written } = createFakeSettings();
      const entries = [modelRow({ id: 'img-gen', imageOnly: true })];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'image',
        selectionKey: entries[0].key,
      });

      expect(setImageModel).not.toHaveBeenCalled();
      expect(written).toEqual([]);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error).toContain('valid HTTPS baseUrl');
      }
    });

    it('voice mode writes voiceModel for a selectable ASR model', async () => {
      const setFastModel = vi.fn();
      const switchModel = vi.fn(async () => {});
      const config = resolvedConfig({
        setFastModel: setFastModel as Config['setFastModel'],
        switchModel: switchModel as Config['switchModel'],
      });
      const { settings, written } = createFakeSettings();
      const entries = [
        modelRow({
          id: 'qwen3-asr-flash',
          baseUrl: 'https://asr.example/v1',
        }),
      ];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'voice',
        selectionKey: entries[0].key,
      });

      expect(written).toContainEqual({
        scope: SettingScope.User,
        key: 'voiceModel',
        value: 'openai:qwen3-asr-flash\0https://asr.example/v1',
      });
      expect(
        written.find((write) => write.key === 'model.name'),
      ).toBeUndefined();
      expect(switchModel).not.toHaveBeenCalled();
      expect(setFastModel).not.toHaveBeenCalled();
      expect(outcome.ok).toBe(true);
    });

    it('voice mode rejects models without transcription support', async () => {
      const config = resolvedConfig({});
      const { settings, written } = createFakeSettings();
      const entries = [modelRow({ id: 'qwen3-coder' })];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'voice',
        selectionKey: entries[0].key,
      });

      expect(written).toEqual([]);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error).toContain('cannot be used for transcription');
      }
    });

    it('voice mode pins the selected endpoint with duplicate model ids', async () => {
      const config = resolvedConfig({});
      const { settings, written } = createFakeSettings();
      const entries = [
        modelRow({
          id: 'qwen3-asr-flash',
          baseUrl: 'https://asr-one.example/v1',
        }),
        modelRow({
          id: 'qwen3-asr-flash',
          baseUrl: 'https://asr-two.example/v1',
        }),
      ];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'voice',
        selectionKey: entries[0].key,
      });

      expect(written).toContainEqual({
        scope: SettingScope.User,
        key: 'voiceModel',
        value: 'openai:qwen3-asr-flash\0https://asr-one.example/v1',
      });
      expect(outcome.ok).toBe(true);
    });

    it('voice mode persists a subscription selector without its endpoint', async () => {
      const { settings, written } = createFakeSettings();
      const entries = [
        modelRow({
          id: 'qwen-audio-3.0-asr-flash',
          authType: AuthType.QWEN_SUBSCRIPTION,
          baseUrl: 'https://gateway.example/v1',
          subscriptionScenes: ['voice'],
        }),
      ];
      const config = resolvedConfig({
        getAllConfiguredModels: () => entries.map((entry) => entry.model!),
      });
      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'voice',
        selectionKey: entries[0].key,
      });
      expect(outcome.ok).toBe(true);
      expect(written).toContainEqual({
        scope: SettingScope.User,
        key: 'modelProviders.qwen-subscription',
        value: [expect.objectContaining({ id: entries[0].modelId })],
      });
      expect(written).toContainEqual({
        scope: SettingScope.User,
        key: 'voiceModel',
        value: 'qwen-subscription:qwen-audio-3.0-asr-flash',
      });
    });

    it('voice mode strips private endpoints from workspace settings', async () => {
      const { settings, written } = createFakeSettings({ isTrusted: true });
      const entries = [
        modelRow({
          id: 'qwen3-asr-flash',
          baseUrl: 'https://user:secret@asr.example/v1',
        }),
      ];
      const outcome = await applyModelSelection({
        config: resolvedConfig({}),
        settings,
        entries,
        mode: 'voice',
        selectionKey: entries[0].key,
        persistScope: 'workspace',
      });
      expect(outcome.ok).toBe(true);
      expect(written).toContainEqual({
        scope: SettingScope.Workspace,
        key: 'voiceModel',
        value: 'openai:qwen3-asr-flash',
      });
      expect(JSON.stringify(outcome)).not.toContain('secret');
    });
  });
});

describe('applyThemeSelection', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('cancels silently for an undefined theme', () => {
    const { settings, written } = createFakeSettings();
    expect(applyThemeSelection(settings, undefined, SettingScope.User)).toEqual(
      {},
    );
    expect(written).toEqual([]);
  });

  it('persists and applies a valid theme', () => {
    const setActiveTheme = vi
      .spyOn(themeManager, 'setActiveTheme')
      .mockReturnValue(true);
    const { settings, written } = createFakeSettings();
    const result = applyThemeSelection(settings, 'Default', SettingScope.User);
    expect(result).toEqual({ applied: 'Default' });
    expect(written).toContainEqual({
      scope: SettingScope.User,
      key: 'ui.theme',
      value: 'Default',
    });
    expect(setActiveTheme).toHaveBeenCalledWith('Default');
  });

  it('applies a scope-local custom theme', () => {
    const setActiveTheme = vi
      .spyOn(themeManager, 'setActiveTheme')
      .mockReturnValue(true);
    const loadCustomThemes = vi
      .spyOn(themeManager, 'loadCustomThemes')
      .mockImplementation(() => {});
    const { settings } = createFakeSettings({
      user: {
        ui: { customThemes: { mytheme: { name: 'mytheme' } } },
      } as unknown as Settings,
    });
    const result = applyThemeSelection(settings, 'mytheme', SettingScope.User);
    expect(result).toEqual({ applied: 'mytheme' });
    expect(loadCustomThemes).toHaveBeenCalled();
    expect(setActiveTheme).toHaveBeenCalledWith('mytheme');
  });

  it('rejects themes unknown to the selected scope', () => {
    vi.spyOn(themeManager, 'setActiveTheme').mockReturnValue(false);
    const { settings } = createFakeSettings();
    const result = applyThemeSelection(
      settings,
      'no-such-theme',
      SettingScope.User,
    );
    expect(result.applied).toBeUndefined();
    expect(result.error).toContain('no-such-theme');
  });
});

describe('permissions data and mutations', () => {
  const addPersistentRule = vi.fn();
  const removePersistentRule = vi.fn();
  const config = stubConfig({
    getPermissionManager: (() => ({
      listRules: () => [
        {
          rule: { raw: 'Bash(git *)', toolName: 'Bash' },
          type: 'allow',
          scope: 'user',
        },
        {
          rule: { raw: 'Write', toolName: 'Write' },
          type: 'deny',
          scope: 'session',
        },
      ],
      addPersistentRule,
      removePersistentRule,
    })) as unknown as Config['getPermissionManager'],
    getWorkspaceContext: (() => ({
      getDirectories: () => ['/workspace/a'],
      getInitialDirectories: () => ['/workspace/a'],
    })) as unknown as Config['getWorkspaceContext'],
  } as Partial<Config>);

  afterEach(() => {
    addPersistentRule.mockClear();
    removePersistentRule.mockClear();
  });

  it('maps PermissionManager rules and workspace directories', () => {
    const data = buildPermissionsData(config);
    expect(data.rules).toEqual([
      { raw: 'Bash(git *)', toolName: 'Bash', type: 'allow', scope: 'user' },
      { raw: 'Write', toolName: 'Write', type: 'deny', scope: 'session' },
    ]);
    expect(data.directories).toEqual(['/workspace/a']);
    expect(data.initialDirectories).toEqual(['/workspace/a']);
  });

  it('adds a rule to the manager and persists it to the chosen scope', () => {
    const { settings, written } = createFakeSettings();
    addPermissionRule(
      config,
      settings,
      'Read(./src/**)',
      'allow',
      SettingScope.Workspace,
    );
    expect(addPersistentRule).toHaveBeenCalledWith('Read(./src/**)', 'allow');
    expect(written).toContainEqual({
      scope: SettingScope.Workspace,
      key: 'permissions.allow',
      value: ['Read(./src/**)'],
    });
  });

  it('does not duplicate an already-present rule', () => {
    const { settings, written } = createFakeSettings({
      user: { permissions: { allow: ['Bash(git *)'] } } as Settings,
    });
    // Reflect the existing rule in the merged view the code reads.
    (settings.merged as Record<string, unknown>)['permissions'] = {
      allow: ['Bash(git *)'],
    };
    addPermissionRule(
      config,
      settings,
      'Bash(git *)',
      'allow',
      SettingScope.User,
    );
    expect(written).toEqual([]);
  });

  it('deletes a rule from the manager and the persisting scope', () => {
    const { settings, written } = createFakeSettings({
      user: { permissions: { allow: ['Bash(git *)'] } } as Settings,
    });
    deletePermissionRule(config, settings, 'Bash(git *)', 'allow');
    expect(removePersistentRule).toHaveBeenCalledWith('Bash(git *)', 'allow');
    expect(written).toContainEqual({
      scope: SettingScope.User,
      key: 'permissions.allow',
      value: [],
    });
  });
});

describe('mcp and extension feeds', () => {
  const config = stubConfig({
    getMcpServers: (() => ({
      docs: { command: 'npx docs-mcp', scope: 'project' },
      legacy: {},
    })) as unknown as Config['getMcpServers'],
    getToolRegistry: (() => ({
      getAllTools: () => [
        { serverName: 'docs', name: 'search', description: 'Search docs' },
        { serverName: 'docs', name: 'broken' },
        {
          serverName: 'docs',
          name: 'annotated',
          description: 'Annotated',
          annotations: { readOnlyHint: true },
        },
        { serverName: 'other', name: 'unrelated' },
      ],
    })) as unknown as Config['getToolRegistry'],
    getPromptRegistry: (() => ({
      getAllPrompts: () => [],
    })) as unknown as Config['getPromptRegistry'],
    getResourceRegistry: (() => ({
      getResourcesByServer: () => [],
    })) as unknown as Config['getResourceRegistry'],
    isMcpServerDisabled: ((name: string) =>
      name === 'legacy') as Config['isMcpServerDisabled'],
  } as Partial<Config>);

  it('builds the MCP server inventory from config + registries', () => {
    const servers = buildMcpServers(config);
    expect(servers).toHaveLength(2);
    const docs = servers.find((server) => server.name === 'docs');
    expect(docs).toMatchObject({
      source: 'project',
      toolCount: 3,
      invalidToolCount: 1,
      isDisabled: false,
      command: 'npx docs-mcp',
    });
    expect(docs?.status).toBeTruthy();
    const legacy = servers.find((server) => server.name === 'legacy');
    expect(legacy).toMatchObject({ source: 'user', isDisabled: true });
  });

  it('feeds the tool list with validity, invalidReason and annotations', () => {
    const tools = getMcpServerTools(config, 'docs');
    expect(tools).toEqual([
      { name: 'search', description: 'Search docs', isValid: true },
      {
        name: 'broken',
        isValid: false,
        invalidReason: 'missing description',
      },
      {
        name: 'annotated',
        description: 'Annotated',
        annotations: { readOnlyHint: true },
        isValid: true,
      },
    ]);
  });

  it('builds extension rows from the loaded extensions', () => {
    const rows = buildExtensionRows(
      stubConfig({
        getExtensions: (() => [
          { name: 'ext-one', path: '/x/ext-one', isActive: true },
          { name: 'ext-two', path: '/x/ext-two', isActive: false },
        ]) as unknown as Config['getExtensions'],
      } as Partial<Config>),
    );
    expect(rows).toMatchObject([
      { key: 'ext-one', label: 'ext-one', meta: '/x/ext-one', enabled: true },
      { key: 'ext-two', label: 'ext-two', meta: '/x/ext-two', enabled: false },
    ]);
  });

  it('enriches extension rows with favorites, scopes and components', () => {
    const manager = {
      getFavorites: () => ['fav-ext'],
      getExtensionScopes: () => ({ 'proj-ext': 'project' }),
    };
    const rows = buildExtensionRows(
      stubConfig({
        getExtensionManager: (() =>
          manager) as unknown as Config['getExtensionManager'],
        getExtensions: (() => [
          {
            name: 'fav-ext',
            path: '/x/fav',
            isActive: true,
            version: '1.2.3',
            installMetadata: {
              source: 'https://github.com/a/b',
              originSource: 'GitHub',
            },
            mcpServers: { a: {}, b: {} },
            skills: [{}],
            workflows: [{}, {}],
          },
          {
            name: 'proj-ext',
            path: '/x/proj',
            isActive: false,
          },
        ]) as unknown as Config['getExtensions'],
      } as Partial<Config>),
    );
    expect(rows[0]).toMatchObject({
      favorite: true,
      scope: 'user',
      version: '1.2.3',
      source: 'https://github.com/a/b',
      origin: 'GitHub',
      components: '2 MCP · 1 Skills · 2 Workflows',
    });
    expect(rows[1]).toMatchObject({
      favorite: false,
      scope: 'project',
      components: 'None',
    });
  });

  it('feeds the resource list for one server', () => {
    const config = stubConfig({
      getResourceRegistry: (() => ({
        getResourcesByServer: (name: string) =>
          name === 'docs'
            ? [{ uri: 'file:///a.md', name: 'a', title: 'Doc A' }]
            : [],
      })) as unknown as Config['getResourceRegistry'],
    } as Partial<Config>);
    expect(getMcpServerResources(config, 'docs')).toEqual([
      { uri: 'file:///a.md', name: 'a', title: 'Doc A' },
    ]);
    expect(getMcpServerResources(config, 'other')).toEqual([]);
  });
});

describe('MCP OAuth enrichment (real token state)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function serverInfo(name: string): McpServerInfo {
    return {
      name,
      status: MCPServerStatus.DISCONNECTED,
      source: 'user',
      toolCount: 0,
      invalidToolCount: 0,
      promptCount: 0,
      resourceCount: 0,
      isDisabled: false,
      hasOAuthTokens: false,
      requiresAuth: false,
    };
  }

  it('reads hasOAuthTokens from the token storage and derives requiresAuth', async () => {
    const { MCPOAuthTokenStorage } = await import('@qwen-code/qwen-code-core');
    vi.spyOn(
      MCPOAuthTokenStorage.prototype,
      'getCredentials',
    ).mockImplementation(async (name: string) =>
      name === 'with-token' ? ({} as never) : null,
    );
    const config = stubConfig({
      getMcpServers: (() => ({
        'with-token': { oauth: { enabled: true } },
        'no-token-oauth': { oauth: { enabled: true } },
        plain: {},
      })) as unknown as Config['getMcpServers'],
    } as Partial<Config>);
    const enriched = await enrichMcpOAuthState(config, [
      serverInfo('with-token'),
      serverInfo('no-token-oauth'),
      serverInfo('plain'),
    ]);
    expect(enriched[0]).toMatchObject({
      hasOAuthTokens: true,
      requiresAuth: false,
    });
    expect(enriched[1]).toMatchObject({
      hasOAuthTokens: false,
      requiresAuth: true,
    });
    expect(enriched[2]).toMatchObject({
      hasOAuthTokens: false,
      requiresAuth: false,
    });
  });

  it('carries approvalState for gated scopes, unset otherwise', async () => {
    const { MCPOAuthTokenStorage } = await import('@qwen-code/qwen-code-core');
    vi.spyOn(
      MCPOAuthTokenStorage.prototype,
      'getCredentials',
    ).mockResolvedValue(null);
    const config = stubConfig({
      getMcpServers: (() => ({
        'gated-srv': { scope: 'project' },
        'user-srv': {},
      })) as unknown as Config['getMcpServers'],
      getWorkingDir: (() => '/proj') as Config['getWorkingDir'],
    } as Partial<Config>);
    const enriched = await enrichMcpOAuthState(config, [
      serverInfo('gated-srv'),
      serverInfo('user-srv'),
    ]);
    expect(enriched[0].approvalState).toBe('pending');
    expect(enriched[1].approvalState).toBeUndefined();
  });
});

vi.mock('@qwen-code/serve/support/config/mcpApprovals.js', () => ({
  loadMcpApprovals: () => ({
    setState: vi.fn(),
    getState: vi.fn(() => 'pending'),
  }),
}));

describe('applyMcpServerAction (real server actions)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function serverInfo(overrides: Partial<McpServerInfo>): McpServerInfo {
    return {
      name: 'srv',
      status: MCPServerStatus.DISCONNECTED,
      source: 'user',
      toolCount: 0,
      invalidToolCount: 0,
      promptCount: 0,
      resourceCount: 0,
      isDisabled: false,
      hasOAuthTokens: false,
      requiresAuth: false,
      ...overrides,
    };
  }

  it('reconnect rediscovers the server tools', async () => {
    const discoverToolsForServer = vi.fn(async () => {});
    const config = stubConfig({
      getToolRegistry: (() => ({
        discoverToolsForServer,
      })) as unknown as Config['getToolRegistry'],
    } as Partial<Config>);
    const { settings } = createFakeSettings();
    const result = await applyMcpServerAction(
      config,
      settings,
      serverInfo({}),
      'reconnect',
    );
    expect(discoverToolsForServer).toHaveBeenCalledWith('srv');
    expect(result.changed).toBe(true);
  });

  it('does not report Enabled while an unwritable exclusion still disables it', async () => {
    // The runtime list merges every scope plus `--disable-mcp-server`; a
    // pattern this action cannot write survives the rewrite, so discovery
    // refuses the server again. Reporting success there is a lie the next
    // refresh contradicts (finding R5-4).
    const discoverToolsForServer = vi.fn(async () => {});
    const config = stubConfig({
      getToolRegistry: (() => ({
        discoverToolsForServer,
      })) as unknown as Config['getToolRegistry'],
      getExcludedMcpServers: () => ['docs*'],
      setExcludedMcpServers: () => {},
      isMcpServerDisabled: () => true,
    } as Partial<Config>);
    const { settings } = createFakeSettings();
    const result = await applyMcpServerAction(
      config,
      settings,
      serverInfo({ name: 'docs', isDisabled: true }),
      'toggle-disable',
    );

    expect(result.changed).toBe(false);
    expect(result.message).not.toContain("Enabled 'docs'");
    expect(result.message).toContain('Cannot enable');
    expect(discoverToolsForServer).not.toHaveBeenCalled();
  });

  it('disable writes mcp.excluded to the user scope and disables the server', async () => {
    const disableMcpServer = vi.fn(async () => {});
    const config = stubConfig({
      getMcpServers: (() => ({
        srv: {},
      })) as unknown as Config['getMcpServers'],
      getToolRegistry: (() => ({
        disableMcpServer,
      })) as unknown as Config['getToolRegistry'],
    } as Partial<Config>);
    const { settings, written } = createFakeSettings();
    const result = await applyMcpServerAction(
      config,
      settings,
      serverInfo({}),
      'toggle-disable',
    );
    expect(disableMcpServer).toHaveBeenCalledWith('srv');
    expect(written).toContainEqual({
      scope: SettingScope.User,
      key: 'mcp.excluded',
      value: ['srv'],
    });
    expect(result.message).toContain('Disabled');
  });

  it('project-scoped servers disable into the workspace scope', async () => {
    const disableMcpServer = vi.fn(async () => {});
    const config = stubConfig({
      getMcpServers: (() => ({
        srv: { scope: 'project' },
      })) as unknown as Config['getMcpServers'],
      getToolRegistry: (() => ({
        disableMcpServer,
      })) as unknown as Config['getToolRegistry'],
    } as Partial<Config>);
    const { settings, written } = createFakeSettings();
    await applyMcpServerAction(
      config,
      settings,
      serverInfo({ source: 'project' }),
      'toggle-disable',
    );
    expect(
      written.some(
        (w) => w.scope === SettingScope.Workspace && w.key === 'mcp.excluded',
      ),
    ).toBe(true);
  });

  it('enable removes the exclusion and rediscovers', async () => {
    const discoverToolsForServer = vi.fn(async () => {});
    const setExcludedMcpServers = vi.fn();
    const config = stubConfig({
      getMcpServers: (() => ({
        srv: {},
      })) as unknown as Config['getMcpServers'],
      getToolRegistry: (() => ({
        discoverToolsForServer,
      })) as unknown as Config['getToolRegistry'],
      getExcludedMcpServers: (() => [
        'srv',
      ]) as unknown as Config['getExcludedMcpServers'],
      setExcludedMcpServers,
    } as Partial<Config>);
    const { settings, written } = createFakeSettings({
      user: { mcp: { excluded: ['srv'] } } as Settings,
    });
    const result = await applyMcpServerAction(
      config,
      settings,
      serverInfo({ isDisabled: true }),
      'toggle-disable',
    );
    expect(discoverToolsForServer).toHaveBeenCalledWith('srv');
    expect(setExcludedMcpServers).toHaveBeenCalledWith([]);
    expect(
      written.some(
        (w) => w.key === 'mcp.excluded' && (w.value as string[]).length === 0,
      ),
    ).toBe(true);
    expect(result.message).toContain('Enabled');
  });

  it('refuses to lift a glob exclusion covering the server (#14465)', async () => {
    const discoverToolsForServer = vi.fn(async () => {});
    const setExcludedMcpServers = vi.fn();
    const config = stubConfig({
      getMcpServers: (() => ({
        srv: {},
      })) as unknown as Config['getMcpServers'],
      getToolRegistry: (() => ({
        discoverToolsForServer,
      })) as unknown as Config['getToolRegistry'],
      getExcludedMcpServers: (() => [
        'srv*',
        'other',
      ]) as unknown as Config['getExcludedMcpServers'],
      setExcludedMcpServers,
    } as Partial<Config>);
    const { settings, written } = createFakeSettings({
      isTrusted: true,
      user: { mcp: { excluded: ['srv*', 'keep-*'] } } as Settings,
      workspace: { mcp: { excluded: ['srv'] } } as Settings,
    });
    const result = await applyMcpServerAction(
      config,
      settings,
      serverInfo({ isDisabled: true }),
      'toggle-disable',
    );
    expect(setExcludedMcpServers).not.toHaveBeenCalled();
    expect(written).toEqual([]);
    expect(discoverToolsForServer).not.toHaveBeenCalled();
    expect(result.message).toContain('Cannot enable');
    expect(result.changed).toBe(false);
  });

  it('preserves all exclusions when an operator policy blocks enable', async () => {
    const setExcludedMcpServers = vi.fn();
    const config = stubConfig({
      getMcpServers: (() => ({
        srv: {},
      })) as unknown as Config['getMcpServers'],
      getToolRegistry: (() => ({
        discoverToolsForServer: vi.fn(async () => {}),
      })) as unknown as Config['getToolRegistry'],
      // Merged across scopes: `srv*` comes from a System file neither write
      // below can touch, `srv` from the user file the action does clear.
      getExcludedMcpServers: (() => [
        'srv*',
        'srv',
      ]) as unknown as Config['getExcludedMcpServers'],
      setExcludedMcpServers,
    } as Partial<Config>);
    const { settings } = createFakeSettings({
      user: { mcp: { excluded: ['srv'] } } as Settings,
    });
    await applyMcpServerAction(
      config,
      settings,
      serverInfo({ isDisabled: true }),
      'toggle-disable',
    );
    expect(setExcludedMcpServers).not.toHaveBeenCalled();
  });

  it('clear-auth revokes stored tokens and disconnects', async () => {
    const { MCPOAuthProvider } = await import('@qwen-code/qwen-code-core');
    const revokeAndClearCredentials = vi
      .spyOn(MCPOAuthProvider.prototype, 'revokeAndClearCredentials')
      .mockResolvedValue(undefined);
    const disconnectServer = vi.fn(async () => {});
    const config = stubConfig({
      getMcpServers: (() => ({
        srv: {
          oauth: { enabled: true, clientId: 'cid' },
          httpUrl: 'https://mcp.example/mcp',
        },
      })) as unknown as Config['getMcpServers'],
      getToolRegistry: (() => ({
        disconnectServer,
      })) as unknown as Config['getToolRegistry'],
    } as Partial<Config>);
    const { settings } = createFakeSettings();
    const result = await applyMcpServerAction(
      config,
      settings,
      serverInfo({ hasOAuthTokens: true }),
      'clear-auth',
    );
    expect(revokeAndClearCredentials).toHaveBeenCalledWith(
      'srv',
      { enabled: true, clientId: 'cid' },
      'https://mcp.example/mcp',
    );
    expect(disconnectServer).toHaveBeenCalledWith('srv');
    expect(result.changed).toBe(true);
  });

  it('authenticate passes httpUrl ahead of the SSE url', async () => {
    const { MCPOAuthProvider } = await import('@qwen-code/qwen-code-core');
    const authenticate = vi
      .spyOn(MCPOAuthProvider.prototype, 'authenticate')
      .mockResolvedValue({} as OAuthToken);
    const config = stubConfig({
      getMcpServers: (() => ({
        srv: {
          oauth: { enabled: true },
          httpUrl: 'https://mcp.example/mcp',
          url: 'https://mcp.example/sse',
        },
        'sse-only': { url: 'https://mcp.example/sse' },
      })) as unknown as Config['getMcpServers'],
      getToolRegistry: (() => ({
        discoverToolsForServer: vi.fn(async () => {}),
      })) as unknown as Config['getToolRegistry'],
    } as Partial<Config>);
    const { settings } = createFakeSettings();
    await applyMcpServerAction(
      config,
      settings,
      serverInfo({ name: 'srv', hasOAuthTokens: true }),
      'authenticate',
    );
    expect(authenticate).toHaveBeenCalledWith(
      'srv',
      { enabled: true },
      'https://mcp.example/mcp',
      expect.any(EventEmitter),
    );
    await applyMcpServerAction(
      config,
      settings,
      serverInfo({ name: 'sse-only' }),
      'authenticate',
    );
    expect(authenticate).toHaveBeenLastCalledWith(
      'sse-only',
      { enabled: false },
      'https://mcp.example/sse',
      expect.any(EventEmitter),
    );
  });

  it('reports failures instead of throwing', async () => {
    const config = stubConfig({
      getToolRegistry: (() => ({
        discoverToolsForServer: async () => {
          throw new Error('boom');
        },
      })) as unknown as Config['getToolRegistry'],
    } as Partial<Config>);
    const { settings } = createFakeSettings();
    const result = await applyMcpServerAction(
      config,
      settings,
      serverInfo({}),
      'reconnect',
    );
    expect(result.message).toContain('boom');
  });
});

describe('computeModelDialogInitialKey (/model opens on the current model)', () => {
  it.each([
    ['openai:shared\0https://second.example/v1', 'second'],
    ['qwen-subscription:shared', 'subscription'],
    ['openai:shared\0https://gone.example/v1', undefined],
    ['shared', undefined],
  ])(
    'matches voice routes without falling back for %s',
    (voiceModel, expected) => {
      const entries = [
        {
          key: 'first',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://first.example/v1',
        },
        {
          key: 'second',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://second.example/v1',
        },
        { key: 'subscription', authType: AuthType.QWEN_SUBSCRIPTION },
      ].map((e) => ({
        ...e,
        value: e.key,
        label: 'Shared',
        modelId: 'shared',
      }));
      expect(
        computeModelDialogInitialKey({
          config: stubConfig({}),
          settings: { merged: { voiceModel } } as unknown as LoadedSettings,
          entries,
          mode: 'voice',
        }),
      ).toBe(expected);
    },
  );
  function entry(overrides: Partial<OpenTuiModelEntry>): OpenTuiModelEntry {
    return {
      key: overrides.key ?? 'key',
      value: overrides.key ?? 'key',
      authType: 'api_key',
      label: overrides.label ?? 'Model',
      modelId: overrides.modelId ?? overrides.model?.id ?? 'model',
      ...overrides,
    } as OpenTuiModelEntry;
  }

  const baseEntries = [
    entry({
      key: buildModelSelectionKey(
        AuthType.USE_OPENAI,
        'm1',
        'https://provider.example',
      ),
      authType: AuthType.USE_OPENAI,
      modelId: 'm1',
    }),
    entry({
      key: buildModelSelectionKey(AuthType.USE_OPENAI, 'm2'),
      authType: AuthType.USE_OPENAI,
      modelId: 'm2',
    }),
  ];

  it('highlights the exact current auth/model/baseUrl row in primary mode', () => {
    const { settings } = createFakeSettings();
    const key = computeModelDialogInitialKey({
      config: stubConfig({
        getModel: () => 'm1',
        getAuthType: () => AuthType.USE_OPENAI,
        getContentGeneratorConfig: (() => ({
          baseUrl: 'https://provider.example',
        })) as Config['getContentGeneratorConfig'],
      } as Partial<Config>),
      settings,
      entries: baseEntries,
      mode: 'primary',
    });
    expect(key).toBe(baseEntries[0].key);
  });

  it('falls back to the same-id row when the baseUrl drifted', () => {
    const { settings } = createFakeSettings();
    const key = computeModelDialogInitialKey({
      config: stubConfig({
        getModel: () => 'm2',
        getAuthType: () => AuthType.USE_OPENAI,
        getContentGeneratorConfig: (() => ({
          baseUrl: 'https://moved.example',
        })) as Config['getContentGeneratorConfig'],
      } as Partial<Config>),
      settings,
      entries: baseEntries,
      mode: 'primary',
    });
    expect(key).toBe(baseEntries[1].key);
  });

  it('prefers the active runtime snapshot id when present', () => {
    const { settings } = createFakeSettings();
    const snapshotEntry = entry({ key: '$runtime|api_key|m1', modelId: 'm1' });
    const key = computeModelDialogInitialKey({
      config: stubConfig({
        getModel: () => 'm2',
        getAuthType: () => AuthType.USE_OPENAI,
        getActiveRuntimeModelSnapshot: (() => ({
          id: '$runtime|api_key|m1',
        })) as Config['getActiveRuntimeModelSnapshot'],
      } as Partial<Config>),
      settings,
      entries: [...baseEntries, snapshotEntry],
      mode: 'primary',
    });
    expect(key).toBe('$runtime|api_key|m1');
  });

  it('highlights the entry owning the persisted aux selector', () => {
    const settings = {
      merged: { fastModel: `${AuthType.USE_OPENAI}:m1` },
    } as unknown as LoadedSettings;
    const key = computeModelDialogInitialKey({
      config: stubConfig({}),
      settings,
      entries: baseEntries,
      mode: 'fast',
    });
    expect(key).toBe(baseEntries[0].key);
  });

  it('does not split a colon-bearing model id that is not an authType prefix', () => {
    const settings = {
      merged: { fastModel: 'gpt-4o:online' },
    } as unknown as LoadedSettings;
    const colonEntry = entry({
      key: buildModelSelectionKey(AuthType.USE_OPENAI, 'gpt-4o:online'),
      authType: AuthType.USE_OPENAI,
      modelId: 'gpt-4o:online',
    });
    const key = computeModelDialogInitialKey({
      config: stubConfig({}),
      settings,
      entries: [...baseEntries, colonEntry],
      mode: 'fast',
    });
    expect(key).toBe(colonEntry.key);
  });

  it('returns undefined without a current model (dialog starts on row 1)', () => {
    const { settings } = createFakeSettings();
    const key = computeModelDialogInitialKey({
      config: stubConfig({ getModel: () => 'unknown-model' }),
      settings,
      entries: baseEntries,
      mode: 'primary',
    });
    expect(key).toBeUndefined();
    expect(
      computeModelDialogInitialKey({
        config: stubConfig({}),
        settings,
        entries: [],
        mode: 'primary',
      }),
    ).toBeUndefined();
  });
});

describe('extension management actions (audit 01 G-4)', () => {
  function createFakeManager(overrides: Record<string, unknown> = {}) {
    return {
      getExtensionScope: vi.fn(() => 'user' as const),
      getExtensionScopes: vi.fn(() => ({})),
      getFavorites: vi.fn(() => [] as string[]),
      toggleFavorite: vi.fn(() => true),
      enableExtension: vi.fn(async () => ({ warnings: [] })),
      disableExtension: vi.fn(async () => ({ warnings: [] })),
      refreshCache: vi.fn(async () => {}),
      uninstallExtension: vi.fn(async () => ({ warnings: [] })),
      setExtensionActivationScope: vi.fn(async () => ({ warnings: [] })),
      setExtensionScope: vi.fn(() => {}),
      updateExtension: vi.fn(async () => ({ warnings: [] })),
      ...overrides,
    };
  }

  function extensionConfig(
    manager: unknown,
    extensions: Array<Record<string, unknown>> = [
      { name: 'ext-a', id: 'id-a', path: '/x/a', isActive: true },
    ],
  ): Config {
    return stubConfig({
      getExtensionManager: (() =>
        manager) as unknown as Config['getExtensionManager'],
      getExtensions: (() => extensions) as unknown as Config['getExtensions'],
    } as Partial<Config>);
  }

  it('toggles an active extension off through disableExtension', async () => {
    const manager = createFakeManager();
    const result = await applyExtensionToggle(
      extensionConfig(manager),
      'ext-a',
      true,
    );
    expect(manager.disableExtension).toHaveBeenCalledWith('ext-a', 'User');
    expect(manager.refreshCache).toHaveBeenCalled();
    expect(result).toEqual({
      message: '"ext-a" disabled.',
      changed: true,
      level: 'success',
    });
  });

  it('toggles a project-scoped extension on through enableExtension(Workspace)', async () => {
    const manager = createFakeManager({
      getExtensionScope: vi.fn(() => 'project' as const),
    });
    const result = await applyExtensionToggle(
      extensionConfig(manager),
      'ext-a',
      false,
    );
    expect(manager.enableExtension).toHaveBeenCalledWith('ext-a', 'Workspace');
    expect(result).toMatchObject({ changed: true, level: 'success' });
    expect(result.message).toContain('enabled');
  });

  it('surfaces manager warnings and failures on toggle', async () => {
    const warnManager = createFakeManager({
      disableExtension: vi.fn(async () => ({
        warnings: [{ error: 'stale cache' }],
      })),
    });
    const warned = await applyExtensionToggle(
      extensionConfig(warnManager),
      'ext-a',
      true,
    );
    expect(warned.level).toBe('warning');
    expect(warned.message).toContain('stale cache');

    const failing = createFakeManager({
      disableExtension: vi.fn(async () => {
        throw new Error('boom');
      }),
    });
    const errored = await applyExtensionToggle(
      extensionConfig(failing),
      'ext-a',
      true,
    );
    expect(errored).toMatchObject({ changed: false, level: 'error' });
    expect(errored.message).toContain('boom');
  });

  it('toggles the favorite preference and reports the new state', () => {
    const manager = createFakeManager({
      toggleFavorite: vi.fn(() => false),
    });
    const result = applyExtensionFavorite(extensionConfig(manager), 'ext-a');
    expect(manager.toggleFavorite).toHaveBeenCalledWith('ext-a');
    expect(result).toEqual({
      message: 'Removed "ext-a" from favorites.',
      changed: true,
      level: 'info',
    });
  });

  it('uninstalls an extension and reloads the cache', async () => {
    const manager = createFakeManager();
    const result = await applyExtensionUninstall(
      extensionConfig(manager),
      'ext-a',
    );
    expect(manager.uninstallExtension).toHaveBeenCalledWith('ext-a', false);
    expect(manager.refreshCache).toHaveBeenCalled();
    expect(result).toMatchObject({ changed: true, level: 'success' });
    expect(result.message).toContain('Uninstalled');
  });

  it('changes the scope with both activation-scope and preference writes', async () => {
    const manager = createFakeManager();
    const result = await applyExtensionScopeChange(
      extensionConfig(manager),
      'ext-a',
      'project',
    );
    expect(manager.setExtensionActivationScope).toHaveBeenCalledWith('id-a', {
      scope: 'workspace',
      workspacePath: process.cwd(),
    });
    expect(manager.setExtensionScope).toHaveBeenCalledWith('ext-a', 'project');
    expect(result).toMatchObject({ changed: true, level: 'success' });
    expect(result.message).toContain('Project');
  });

  it('reports a preference-write failure as a scope warning', async () => {
    const manager = createFakeManager({
      setExtensionScope: vi.fn(() => {
        throw new Error('pref locked');
      }),
    });
    const result = await applyExtensionScopeChange(
      extensionConfig(manager),
      'ext-a',
      'user',
    );
    expect(result.level).toBe('warning');
    expect(result.message).toContain('pref locked');
  });

  it('maps the update check onto dialog states (not updatable path)', async () => {
    const config = extensionConfig(createFakeManager(), [
      {
        name: 'ext-a',
        id: 'id-a',
        path: '/x/a',
        isActive: true,
        installMetadata: { type: 'local', source: 'upload:foo' },
      },
    ]);
    const result = await applyExtensionUpdateCheck(config, 'ext-a');
    expect(result.state).toBe('not-updatable');
    expect(result.message).toContain('does not support update checks');
  });

  it('degrades honestly without an extension manager', async () => {
    const config = stubConfig({} as Partial<Config>);
    expect(await applyExtensionToggle(config, 'ext-a', true)).toMatchObject({
      changed: false,
      level: 'error',
    });
    expect(applyExtensionFavorite(config, 'ext-a')).toMatchObject({
      changed: false,
      level: 'error',
    });
    expect(await applyExtensionUninstall(config, 'ext-a')).toMatchObject({
      changed: false,
      level: 'error',
    });
  });
});

describe('Advisor model selection', () => {
  it('keeps Off available without models and disables without switching the executor', async () => {
    const setAdvisorModel = vi.fn().mockResolvedValue(true);
    const switchModel = vi.fn();
    const config = stubConfig({
      getAllConfiguredModels: () => [],
      setAdvisorModel,
      switchModel,
    });
    const { settings, written } = createFakeSettings();
    const entries = buildModelEntries(config, 'advisor');
    expect(entries.map((entry) => entry.key)).toEqual(['$advisor-off']);
    expect(
      await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'advisor',
        selectionKey: '$advisor-off',
      }),
    ).toMatchObject({ ok: true });
    expect(setAdvisorModel).toHaveBeenCalledWith(undefined);
    expect(written).toEqual([
      { scope: SettingScope.User, key: 'advisorModel', value: '' },
    ]);
    expect(switchModel).not.toHaveBeenCalled();
  });

  it('pins and highlights the selected registry endpoint, persisting only after acceptance', async () => {
    const models: AvailableModel[] = [
      {
        id: 'shared',
        label: 'Default',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://api.openai.com/v1',
      },
      {
        id: 'shared',
        label: 'Explicit',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://api.openai.com/v1',
        registryBaseUrl: 'https://api.openai.com/v1',
      },
      {
        id: 'vision',
        label: 'Vision',
        authType: AuthType.USE_OPENAI,
        visionOnly: true,
      },
    ];
    const selector = `${AuthType.USE_OPENAI}:shared\0https://api.openai.com/v1`;
    const setAdvisorModel = vi.fn().mockResolvedValue(false);
    const switchModel = vi.fn();
    const config = stubConfig({
      getAllConfiguredModels: () => models,
      getAdvisorModel: () => selector,
      setAdvisorModel,
      switchModel,
    });
    const { settings, written } = createFakeSettings();
    const entries = buildModelEntries(config, 'advisor');
    expect(entries.map((entry) => entry.key)).toEqual([
      '$advisor-off',
      `${AuthType.USE_OPENAI}:shared\0`,
      selector,
    ]);
    expect(
      computeModelDialogInitialKey({
        config,
        settings,
        entries,
        mode: 'advisor',
      }),
    ).toBe(selector);
    const params = {
      config,
      settings,
      entries,
      mode: 'advisor' as const,
      selectionKey: selector,
    };
    expect(await applyModelSelection(params)).toMatchObject({ ok: false });
    expect(written).toEqual([]);
    setAdvisorModel.mockResolvedValue(true);
    expect(await applyModelSelection(params)).toMatchObject({ ok: true });
    expect(setAdvisorModel).toHaveBeenLastCalledWith(selector);
    expect(written).toEqual([
      { scope: SettingScope.User, key: 'advisorModel', value: selector },
    ]);
    expect(switchModel).not.toHaveBeenCalled();
  });
});
