/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSettingDescriptor,
} from '@qwen-code/sdk/daemon';
import { getTranslator, WEB_SHELL_LANGUAGES } from '../i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from '../test/zh-tw-glyphs';
import {
  buildCompactionPickerModels,
  buildModelDialogCatalogs,
  formatAuxModelValue,
  formatModelFallbacksValue,
  formatSubDialogTooltip,
  matchAuxSlashModelCommand,
  readCurrentModelSettings,
  settingsKeyToModelDialogMode,
  unsetModelSettingForTarget,
} from './model-setting-target';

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
    });
    expect(matchAuxSlashModelCommand('--fast')).toEqual({
      kind: 'open-picker',
      mode: 'fast',
      settingKey: 'fastModel',
    });
    for (const arg of [
      '--compaction qwen-plus',
      '--compaction\tclear',
      '--compaction clear',
      '--compaction clear --global',
      '--global --compaction qwen-plus',
      '--project --compaction',
    ]) {
      expect(matchAuxSlashModelCommand(arg)).toEqual({
        kind: 'submit-prompt',
        mode: 'compaction',
      });
    }
    for (const arg of ['--fast qwen-turbo', '--global --fast qwen-turbo']) {
      expect(matchAuxSlashModelCommand(arg)).toEqual({
        kind: 'submit-prompt',
        mode: 'fast',
      });
    }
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

  it('provides localized compactionModel strings across all Web Shell locales without simplified glyphs in zh-TW', () => {
    const keys = [
      'model.setCompaction',
      'settings.label.compactionModel',
      'settings.description.compactionModel',
    ] as const;
    for (const lang of WEB_SHELL_LANGUAGES) {
      const t = getTranslator(lang);
      for (const key of keys) {
        const value = t(key);
        expect(value, `${lang}:${key}`).not.toBe(key);
        expect(value.trim().length, `${lang}:${key}`).toBeGreaterThan(0);
        if (lang === 'zh-TW') {
          expect(`${key}: ${value}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });
});
