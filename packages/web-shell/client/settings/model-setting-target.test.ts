/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSettingDescriptor,
  DaemonSettingUpdateResult,
} from '@qwen-code/sdk/daemon';
import { getTranslator, WEB_SHELL_LANGUAGES } from '../i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from '../test/zh-tw-glyphs';
import {
  buildCompactionPickerModels,
  buildFallbackModelOptions,
  buildModelDialogCatalogs,
  formatAuxModelValue,
  formatModelFallbacksValue,
  formatSubDialogTooltip,
  matchAuxSlashModelCommand,
  matchInstalledModel,
  readCurrentModelSettings,
  runAuxModelSettingWrite,
  settingsKeyToModelDialogMode,
  unsetModelSettingForTarget,
} from './model-setting-target';

describe('matching an installed model from the refreshed picker', () => {
  const installed = {
    authType: 'openai',
    baseUrl: 'https://models.example/v1',
    modelIds: ['my:model'],
  };
  const route = { authType: installed.authType, baseUrl: installed.baseUrl };
  const candidate = { ...route, id: 'opaque-route', baseModelId: 'my:model' };
  it('uses the offered route for a single exact match', () => {
    expect(
      matchInstalledModel(installed, [
        {
          ...candidate,
          id: 'other-endpoint',
          baseUrl: 'https://other.example/v1',
        },
        { ...candidate, id: 'different-api', authType: 'openai-responses' },
        candidate,
      ]),
    ).toBe(candidate.id);
  });
  it.each([
    ['https://models.example', 'https://models.example/'],
    ['https://models.example/v1/', 'https://models.example/v1'],
  ])('matches %s with %s without ignoring the path', (submitted, listed) => {
    expect(
      matchInstalledModel({ ...installed, baseUrl: submitted }, [
        { ...candidate, baseUrl: 'https://models.example/v2' },
        { ...candidate, baseUrl: listed },
      ]),
    ).toBe(candidate.id);
  });
  it.each([
    'my:model',
    'my:model(openai)',
    'openai:my:model\0https://models.example/v1',
  ])('retains the selector %s when there is no separate base ID', (id) =>
    expect(matchInstalledModel(installed, [{ ...route, id }])).toBe(id),
  );
  it('leaves missing, ambiguous, disabled and batch selections to the user', () => {
    for (const models of [
      [],
      [candidate, candidate],
      [{ ...candidate, disabled: true }],
      [{ ...candidate, isRuntime: true }],
    ]) {
      expect(matchInstalledModel(installed, models)).toBeUndefined();
    }
    expect(
      matchInstalledModel({ ...installed, modelIds: ['my:model', 'next'] }, [
        candidate,
      ]),
    ).toBeUndefined();
  });
});

function makeSetting(
  key: string,
  values: { effective: unknown; user?: unknown; workspace?: unknown },
): DaemonSettingDescriptor {
  return {
    key,
    type: 'string',
    label: key,
    category: 'Model',
    requiresRestart: false,
    default: '',
    values,
  };
}

describe('model-setting-target compactionModel helpers', () => {
  it('reads currentCompactionModel for the active scope and tracks user-scope presence', () => {
    const settings = [
      makeSetting('compactionModel', {
        effective: 'openai:ws-compact',
        user: 'openai:user-compact',
        workspace: 'openai:ws-compact',
      }),
    ];
    const providers = [
      {
        authType: 'openai',
        models: [
          { modelId: 'ws-compact(openai)', baseModelId: 'ws-compact' },
          { modelId: 'user-compact(openai)', baseModelId: 'user-compact' },
        ],
      },
    ];

    const ws = readCurrentModelSettings({
      scope: 'workspace',
      modelSettingWorkspaceCwd: undefined,
      secondarySnapshot: undefined,
      workspaceSettings: settings,
      targetedWorkspaceSettings: settings,
      providers,
      connectionModels: [],
    });
    expect(ws.currentCompactionModel).toBe('ws-compact(openai)');
    expect(ws.compactionUserScopeSet).toBe(true);

    const user = readCurrentModelSettings({
      scope: 'user',
      modelSettingWorkspaceCwd: undefined,
      secondarySnapshot: undefined,
      workspaceSettings: settings,
      targetedWorkspaceSettings: settings,
      providers,
      connectionModels: [],
    });
    expect(user.currentCompactionModel).toBe('user-compact(openai)');
    expect(user.compactionUserScopeSet).toBe(true);
  });

  it('reports compactionUserScopeSet=false when user scope is absent or blank', () => {
    const settings = [
      makeSetting('compactionModel', {
        effective: 'openai:ws-compact',
        user: '   ',
        workspace: 'openai:ws-compact',
      }),
    ];
    const result = readCurrentModelSettings({
      scope: 'workspace',
      modelSettingWorkspaceCwd: undefined,
      secondarySnapshot: undefined,
      workspaceSettings: settings,
      targetedWorkspaceSettings: settings,
      providers: [],
      connectionModels: [],
    });
    expect(result.compactionUserScopeSet).toBe(false);
  });

  it('reads fastModel and compactionModel from targetedWorkspaceSettings over workspaceSettings', () => {
    const workspaceSettings = [
      makeSetting('fastModel', {
        effective: 'openai:primary-fast',
        workspace: 'openai:primary-fast',
      }),
      makeSetting('compactionModel', {
        effective: 'openai:primary-compact',
        workspace: 'openai:primary-compact',
      }),
    ];
    const targetedWorkspaceSettings = [
      makeSetting('fastModel', {
        effective: 'openai:secondary-fast',
        workspace: 'openai:secondary-fast',
      }),
      makeSetting('compactionModel', {
        effective: 'openai:secondary-compact',
        workspace: 'openai:secondary-compact',
      }),
    ];
    const providers = [
      {
        authType: 'openai',
        models: [
          { modelId: 'primary-fast(openai)', baseModelId: 'primary-fast' },
          { modelId: 'secondary-fast(openai)', baseModelId: 'secondary-fast' },
          {
            modelId: 'primary-compact(openai)',
            baseModelId: 'primary-compact',
          },
          {
            modelId: 'secondary-compact(openai)',
            baseModelId: 'secondary-compact',
          },
        ],
      },
    ];
    const result = readCurrentModelSettings({
      scope: 'workspace',
      modelSettingWorkspaceCwd: undefined,
      secondarySnapshot: undefined,
      workspaceSettings,
      targetedWorkspaceSettings,
      providers,
      connectionModels: [],
    });
    expect(result.currentFastModel).toBe('secondary-fast(openai)');
    expect(result.currentCompactionModel).toBe('secondary-compact(openai)');
  });

  it('builds compaction picker rows with conditional Use main model, filtered runtimes, and pinned stale entries', () => {
    const withUseMain = buildCompactionPickerModels({
      baseModels: [{ id: 'qwen-plus(openai)', authType: 'openai' }],
      currentCompactionModel: 'openai:stale-compact\0https://old.example/v1',
      canUseMain: true,
      useMainLabel: 'Use main model',
      catalogReady: true,
    });
    expect(withUseMain).toEqual([
      { id: '', label: 'Use main model' },
      { id: 'qwen-plus(openai)', authType: 'openai' },
      {
        id: 'openai:stale-compact\0https://old.example/v1',
        baseModelId: 'openai:stale-compact\0https://old.example/v1',
        label: 'openai:stale-compact',
        disabled: true,
      },
    ]);

    const withoutUseMain = buildCompactionPickerModels({
      baseModels: [{ id: 'qwen-plus(openai)', authType: 'openai' }],
      currentCompactionModel: undefined,
      canUseMain: false,
      useMainLabel: 'Use main model',
      catalogReady: true,
    });
    expect(withoutUseMain).toEqual([
      { id: 'qwen-plus(openai)', authType: 'openai' },
    ]);

    expect(
      buildCompactionPickerModels({
        baseModels: [{ id: 'qwen-plus(openai)', authType: 'openai' }],
        currentCompactionModel: undefined,
        canUseMain: true,
        useMainLabel: 'Use main model',
        catalogReady: false,
      }),
    ).toEqual([]);
  });

  it('filters runtime models from compactionPickerModels in buildModelDialogCatalogs', () => {
    const catalogs = buildModelDialogCatalogs({
      scopedCatalogActive: false,
      scopedCatalogReady: false,
      pickerProviders: [],
      connectionModels: [
        { id: 'live(openai)', authType: 'openai' },
        { id: 'runtime(openai)', authType: 'openai', isRuntime: true },
      ],
      currentFastModel: undefined,
      currentCompactionModel: undefined,
      currentVisionModel: undefined,
      compactionCanUseMain: true,
      useMainLabel: 'Use main model',
      disabledLabel: 'Disabled',
      roleModelsReady: false,
      providers: [],
      providersReady: false,
      modelConfigurations: [],
      isVisibleModel: () => true,
    });
    expect(catalogs.compactionPickerModels).toEqual([
      { id: '', label: 'Use main model' },
      { id: 'live(openai)', authType: 'openai' },
    ]);

    const providerFallback = buildModelDialogCatalogs({
      scopedCatalogActive: false,
      scopedCatalogReady: false,
      pickerProviders: [],
      connectionModels: [],
      currentFastModel: undefined,
      currentCompactionModel: undefined,
      currentVisionModel: undefined,
      compactionCanUseMain: true,
      useMainLabel: 'Use main model',
      disabledLabel: 'Disabled',
      roleModelsReady: false,
      providers: [
        {
          authType: 'openai',
          models: [
            { modelId: 'provider-compact(openai)', name: 'Provider Compact' },
            { modelId: 'provider-runtime(openai)', isRuntime: true },
          ],
        },
      ],
      providersReady: true,
      modelConfigurations: [],
      isVisibleModel: () => true,
    });
    expect(providerFallback.compactionPickerModels).toEqual([
      { id: '', label: 'Use main model' },
      {
        id: 'provider-compact(openai)',
        baseModelId: undefined,
        label: 'Provider Compact',
        authType: 'openai',
        baseUrl: undefined,
        envKey: undefined,
        contextWindow: undefined,
        modalities: undefined,
      },
    ]);
  });

  it('carries channelKey into scoped picker and advisor catalogs', () => {
    const channelKey = 'a'.repeat(64);
    const provider = {
      authType: 'openai',
      models: [
        {
          modelId: 'studio',
          baseModelId: 'studio',
          name: 'Studio',
          baseUrl: 'https://studio.example/v1',
          channelKey,
          configurationKey: 'openai:studio',
        },
      ],
    };
    const catalogs = buildModelDialogCatalogs({
      scopedCatalogActive: true,
      scopedCatalogReady: true,
      pickerProviders: [provider],
      connectionModels: [],
      currentFastModel: undefined,
      currentCompactionModel: undefined,
      currentVisionModel: undefined,
      compactionCanUseMain: true,
      useMainLabel: 'Use main model',
      disabledLabel: 'Disabled',
      roleModelsReady: true,
      providers: [provider],
      providersReady: true,
      modelConfigurations: [
        { key: 'openai:studio', advisorModel: 'openai:studio' },
      ],
      isVisibleModel: () => true,
    });
    expect(catalogs.scopedWorkspaceCatalog[0]?.channelKey).toBe(channelKey);
    expect(catalogs.fastPickerModels[0]?.channelKey).toBe(channelKey);
    expect(catalogs.visionPickerModels[0]?.channelKey).toBe(channelKey);
    expect(
      catalogs.advisorModels.find((model) => model.id === 'openai:studio')
        ?.channelKey,
    ).toBe(channelKey);
  });

  it('uses disabledLabel for the empty advisorModel option while keeping useMainLabel for compactionModel', () => {
    const catalogs = buildModelDialogCatalogs({
      scopedCatalogActive: false,
      scopedCatalogReady: false,
      pickerProviders: [],
      connectionModels: [],
      currentFastModel: undefined,
      currentCompactionModel: undefined,
      currentVisionModel: undefined,
      compactionCanUseMain: true,
      useMainLabel: 'Use main model',
      disabledLabel: 'Disabled',
      roleModelsReady: true,
      providers: [
        {
          authType: 'openai',
          models: [
            {
              modelId: 'qwen-max(openai)',
              baseModelId: 'qwen-max',
              name: 'Qwen Max',
              configurationKey: 'cfg-1',
            },
          ],
        },
      ],
      providersReady: true,
      modelConfigurations: [{ key: 'cfg-1', advisorModel: 'openai:qwen-max' }],
      isVisibleModel: () => true,
    });

    expect(catalogs.advisorModels[0]).toEqual({ id: '', label: 'Disabled' });
    expect(catalogs.advisorModels[1]?.id).toBe('openai:qwen-max');
    expect(catalogs.compactionPickerModels[0]).toEqual({
      id: '',
      label: 'Use main model',
    });
  });

  it('formats auxiliary model selectors and modelFallbacks cleanly with lookup and raw fallbacks', () => {
    const lookup = {
      providers: [
        {
          authType: 'openai',
          models: [
            {
              modelId: 'qwen3-coder-flash(openai)',
              baseModelId: 'qwen3-coder-flash',
              name: 'Qwen3 Coder Flash',
              baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
            },
            {
              modelId: 'deepseek-v3(openai)',
              baseModelId: 'deepseek-v3',
              name: 'DeepSeek V3',
            },
            {
              modelId: 'qwen-route:v1:opaque-fast',
              baseModelId: 'qwen-turbo',
            },
          ],
        },
      ],
      configurations: [
        {
          authType: 'openai',
          modelId: 'qwen3-coder-flash',
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        },
        {
          authType: 'openai',
          modelId: 'wanx-v1',
          name: 'Wanx Image',
          baseUrl: 'https://images.example/v1',
          imageModel: 'openai:wanx-v1\0https://images.example/v1',
        },
      ],
    };

    expect(
      formatAuxModelValue(
        'openai:qwen3-coder-flash\0https://dashscope.aliyuncs.com/compatible-mode/v1',
        lookup,
      ),
    ).toBe('Qwen3 Coder Flash · dashscope.aliyuncs.com');
    expect(formatAuxModelValue('qwen-route:v1:opaque-fast', lookup)).toBe(
      'qwen-turbo',
    );
    expect(
      formatAuxModelValue(
        'openai:qwen3-coder-flash\0https://dashscope.aliyuncs.com/compatible-mode/v1',
      ),
    ).toBe('qwen3-coder-flash · dashscope.aliyuncs.com');
    expect(
      formatAuxModelValue('openai:wanx-v1\0https://images.example/v1', lookup),
    ).toBe('Wanx Image · images.example');
    expect(formatAuxModelValue('openai:gpt-4o:online')).toBe('gpt-4o:online');
    expect(formatAuxModelValue('gpt-4o:online')).toBe('gpt-4o:online');
    expect(
      formatModelFallbacksValue('qwen3-coder-flash,deepseek-v3', lookup),
    ).toBe('Qwen3 Coder Flash, DeepSeek V3');
    expect(formatModelFallbacksValue('qwen3-coder-flash,deepseek-v3')).toBe(
      'qwen3-coder-flash, deepseek-v3',
    );
    expect(
      formatSubDialogTooltip(
        'fastModel',
        'openai:qwen3-coder-flash\0https://dashscope.aliyuncs.com/compatible-mode/v1',
      ),
    ).toBe(
      'openai:qwen3-coder-flash · https://dashscope.aliyuncs.com/compatible-mode/v1',
    );
    expect(formatSubDialogTooltip('advisorModel', '')).toBeUndefined();
    expect(
      formatSubDialogTooltip('modelFallbacks', 'qwen3-coder-flash,deepseek-v3'),
    ).toBe('qwen3-coder-flash, deepseek-v3');
  });

  it('matches /model --fast and --compaction slash arguments in all flag orders', () => {
    expect(matchAuxSlashModelCommand('--compaction')).toEqual({
      kind: 'open-picker',
      mode: 'compaction',
      settingKey: 'compactionModel',
      scope: 'workspace',
    });
    expect(matchAuxSlashModelCommand('--fast')).toEqual({
      kind: 'open-picker',
      mode: 'fast',
      settingKey: 'fastModel',
      scope: 'workspace',
    });
    expect(matchAuxSlashModelCommand('--project --compaction')).toEqual({
      kind: 'open-picker',
      mode: 'compaction',
      settingKey: 'compactionModel',
      scope: 'workspace',
    });
    expect(matchAuxSlashModelCommand('--global --fast')).toEqual({
      kind: 'open-picker',
      mode: 'fast',
      settingKey: 'fastModel',
      scope: 'user',
    });
    expect(matchAuxSlashModelCommand('--compaction qwen-plus')).toEqual({
      kind: 'set',
      mode: 'compaction',
      settingKey: 'compactionModel',
      scope: 'workspace',
      modelId: 'qwen-plus',
    });
    expect(
      matchAuxSlashModelCommand('--global --compaction qwen-plus'),
    ).toEqual({
      kind: 'set',
      mode: 'compaction',
      settingKey: 'compactionModel',
      scope: 'user',
      modelId: 'qwen-plus',
    });
    expect(matchAuxSlashModelCommand('--compaction\tclear')).toEqual({
      kind: 'unset',
      mode: 'compaction',
      settingKey: 'compactionModel',
      scope: 'workspace',
    });
    expect(matchAuxSlashModelCommand('--compaction clear --global')).toEqual({
      kind: 'unset',
      mode: 'compaction',
      settingKey: 'compactionModel',
      scope: 'user',
    });
    expect(matchAuxSlashModelCommand('--fast qwen-turbo')).toEqual({
      kind: 'set',
      mode: 'fast',
      settingKey: 'fastModel',
      scope: 'workspace',
      modelId: 'qwen-turbo',
    });
    expect(matchAuxSlashModelCommand('--global --fast qwen-turbo')).toEqual({
      kind: 'set',
      mode: 'fast',
      settingKey: 'fastModel',
      scope: 'user',
      modelId: 'qwen-turbo',
    });
    expect(matchAuxSlashModelCommand('--fast clear --global')).toEqual({
      kind: 'unset',
      mode: 'fast',
      settingKey: 'fastModel',
      scope: 'user',
    });
    expect(
      matchAuxSlashModelCommand('--fast --project --global qwen-turbo'),
    ).toEqual({
      kind: 'invalid-option',
      option: '--project/--global',
    });
    expect(matchAuxSlashModelCommand('--fast --bogus')).toEqual({
      kind: 'invalid-option',
      option: '--bogus',
    });
    expect(matchAuxSlashModelCommand('--fast --compaction qwen-plus')).toEqual({
      kind: 'invalid-option',
      option: '--compaction',
    });
    expect(matchAuxSlashModelCommand('--fast --fast')).toEqual({
      kind: 'invalid-option',
      option: '--fast',
    });
    expect(matchAuxSlashModelCommand('--fast modelA modelB')).toEqual({
      kind: 'invalid-option',
      option: 'modelB',
    });
    expect(matchAuxSlashModelCommand('--bogus --fast')).toEqual({
      kind: 'invalid-option',
      option: '--bogus',
    });
    expect(matchAuxSlashModelCommand('--bogus --compaction')).toEqual({
      kind: 'invalid-option',
      option: '--bogus',
    });
    expect(matchAuxSlashModelCommand('--project --global --fast')).toEqual({
      kind: 'invalid-option',
      option: '--project/--global',
    });
    for (const arg of [
      '',
      'qwen-plus',
      '--vision',
      '--voice',
      '--compaction-extra',
    ]) {
      expect(matchAuxSlashModelCommand(arg)).toBeNull();
    }
  });

  it('maps settings keys to ModelDialogMode including compactionModel', () => {
    expect(settingsKeyToModelDialogMode('compactionModel')).toBe('compaction');
    expect(settingsKeyToModelDialogMode('fastModel')).toBe('fast');
    expect(settingsKeyToModelDialogMode('unknown')).toBeNull();
  });

  it('reports aux model write failures only for the current owner and warns only on reload failure', async () => {
    const flushAsync = () => new Promise((resolve) => setTimeout(resolve, 0));
    const writeError = new Error('write failed');
    const onError = vi.fn();
    const onRequiresRestart = vi.fn();
    const reload = vi.fn().mockResolvedValue(undefined);

    runAuxModelSettingWrite({
      mode: 'fast',
      write: Promise.reject(writeError),
      isOwnerCurrent: () => true,
      onRequiresRestart,
      reload,
      onError,
    });
    await flushAsync();
    expect(onError).toHaveBeenCalledExactlyOnceWith(writeError);
    expect(reload).not.toHaveBeenCalled();
    expect(onRequiresRestart).not.toHaveBeenCalled();

    onError.mockClear();
    runAuxModelSettingWrite({
      mode: 'compaction',
      write: Promise.reject(new Error('stale write failed')),
      isOwnerCurrent: () => false,
      onRequiresRestart,
      reload,
      onError,
    });
    await flushAsync();
    expect(onError).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    expect(onRequiresRestart).not.toHaveBeenCalled();

    const staleReload = vi.fn().mockResolvedValue(undefined);
    runAuxModelSettingWrite({
      mode: 'fast',
      write: Promise.resolve({
        requiresRestart: true,
      } as DaemonSettingUpdateResult),
      isOwnerCurrent: () => false,
      onRequiresRestart,
      reload: staleReload,
      onError,
    });
    await flushAsync();
    expect(onRequiresRestart).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(staleReload).toHaveBeenCalledOnce();

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const reloadError = new Error('reload failed');
    runAuxModelSettingWrite({
      mode: 'fast',
      write: Promise.resolve({
        requiresRestart: true,
      } as DaemonSettingUpdateResult),
      isOwnerCurrent: () => true,
      onRequiresRestart,
      reload: vi.fn().mockRejectedValue(reloadError),
      onError,
    });
    await flushAsync();
    expect(onRequiresRestart).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[web-shell] failed to reload settings after fast model save',
      reloadError,
    );
    warn.mockRestore();
  });

  it('routes unsetModelSettingForTarget to workspaceByCwd for secondary workspace writes and fallback otherwise', async () => {
    const secondaryUnset = vi
      .fn()
      .mockResolvedValue({ requiresRestart: false });
    const fallbackUnset = vi.fn().mockResolvedValue({ requiresRestart: false });
    const client = {
      workspaceByCwd: vi.fn().mockReturnValue({
        unsetWorkspaceSetting: secondaryUnset,
      }),
    } as unknown as DaemonClient;

    await unsetModelSettingForTarget({
      client,
      scope: 'workspace',
      key: 'compactionModel',
      targetWorkspaceCwd: '/work/secondary',
      fallbackUnset,
    });
    expect(client.workspaceByCwd).toHaveBeenCalledWith('/work/secondary');
    expect(secondaryUnset).toHaveBeenCalledWith('workspace', 'compactionModel');
    expect(fallbackUnset).not.toHaveBeenCalled();

    await unsetModelSettingForTarget({
      client,
      scope: 'user',
      key: 'compactionModel',
      targetWorkspaceCwd: '/work/secondary',
      fallbackUnset,
    });
    expect(fallbackUnset).toHaveBeenCalledWith('user', 'compactionModel');
  });

  it('tracks fastUserScopeSet independently of workspace overrides in readCurrentModelSettings', () => {
    const providers = [
      {
        authType: 'openai',
        models: [
          { modelId: 'user-fast(openai)', baseModelId: 'user-fast' },
          { modelId: 'ws-fast(openai)', baseModelId: 'ws-fast' },
        ],
      },
    ];
    const withUserFastSettings = [
      makeSetting('fastModel', {
        effective: 'openai:user-fast',
        user: 'openai:user-fast',
        workspace: undefined,
      }),
    ];
    const withUserFast = readCurrentModelSettings({
      scope: 'workspace',
      modelSettingWorkspaceCwd: undefined,
      secondarySnapshot: undefined,
      workspaceSettings: withUserFastSettings,
      targetedWorkspaceSettings: withUserFastSettings,
      providers,
      connectionModels: [],
    });
    expect(withUserFast.currentFastModel).toBeUndefined();
    expect(withUserFast.fastUserScopeSet).toBe(true);

    const withoutUserFastSettings = [
      makeSetting('fastModel', {
        effective: 'openai:ws-fast',
        user: '',
        workspace: 'openai:ws-fast',
      }),
    ];
    const withoutUserFast = readCurrentModelSettings({
      scope: 'workspace',
      modelSettingWorkspaceCwd: undefined,
      secondarySnapshot: undefined,
      workspaceSettings: withoutUserFastSettings,
      targetedWorkspaceSettings: withoutUserFastSettings,
      providers,
      connectionModels: [],
    });
    expect(withoutUserFast.currentFastModel).toBe('ws-fast(openai)');
    expect(withoutUserFast.fastUserScopeSet).toBe(false);
  });

  it('deduplicates fallback options by baseId and summarizes provider/host routes cleanly', () => {
    const options = buildFallbackModelOptions(
      [
        {
          id: 'gpt-4o(openai)',
          baseModelId: 'gpt-4o',
          label: 'GPT-4o',
          authType: 'openai',
          baseUrl: 'https://user:secret@api.openai.com/v1',
        },
        {
          id: 'gpt-4o(openai)#2',
          baseModelId: 'gpt-4o',
          label: 'GPT-4o Mirror',
          authType: 'openai',
          baseUrl: 'https://proxy.corp.internal/v1',
        },
        {
          id: 'gpt-4o(anthropic)',
          baseModelId: 'gpt-4o',
          authType: 'anthropic',
          baseUrl: 'https://api.anthropic.com/v1',
        },
        {
          id: 'qwen-coder(qwen-oauth)',
          baseModelId: 'qwen-coder',
          label: 'Qwen Coder',
          authType: 'qwen-oauth',
          baseUrl: 'https://oauth.hidden.example/v1',
        },
        {
          id: 'plain-model',
        },
      ],
      (raw) => raw,
    );

    expect(options).toEqual([
      {
        baseId: 'gpt-4o',
        label: 'GPT-4o',
        providerHint:
          'openai · api.openai.com, openai · proxy.corp.internal +1',
      },
      {
        baseId: 'qwen-coder',
        label: 'Qwen Coder',
        providerHint: 'qwen-oauth',
      },
      {
        baseId: 'plain-model',
        label: 'plain-model',
      },
    ]);
    expect(options[0]?.providerHint).not.toContain('secret');
  });

  it('provides localized compactionModel and model-dialog strings across all Web Shell locales without simplified glyphs in zh-TW', () => {
    const staticKeys = [
      'model.setCompaction',
      'model.autoVision',
      'model.capability.vision',
      'model.capability.audio',
      'settings.label.compactionModel',
      'settings.description.compactionModel',
      'settings.models.fallbacks.selectedOrder',
    ] as const;
    const dynamicKeys = [
      'settings.models.fallbacks.moveUp',
      'settings.models.fallbacks.moveDown',
      'settings.models.fallbacks.remove',
    ] as const;
    for (const lang of WEB_SHELL_LANGUAGES) {
      const t = getTranslator(lang);
      for (const key of staticKeys) {
        const value = t(key);
        expect(value, `${lang}:${key}`).not.toBe(key);
        expect(value.trim().length, `${lang}:${key}`).toBeGreaterThan(0);
        if (lang === 'zh-TW') {
          expect(`${key}: ${value}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
      for (const key of dynamicKeys) {
        const value = t(key, { model: 'Alpha' });
        expect(value, `${lang}:${key}`).not.toBe(key);
        expect(value, `${lang}:${key}`).toContain('Alpha');
        if (lang === 'zh-TW') {
          expect(`${key}: ${value}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });
});

it('routes the video picker to the configured endpoint without an image selection', () => {
  expect(settingsKeyToModelDialogMode('videoModel')).toBe('video');
  const videoModel = 'openai:movie\0https://video.example/v1';
  expect(
    formatAuxModelValue(videoModel, {
      configurations: [
        {
          authType: 'openai',
          modelId: 'movie',
          name: 'Movie',
          baseUrl: 'https://video.example/v1',
          videoModel,
        },
      ],
    }),
  ).toBe('Movie · video.example');
});
