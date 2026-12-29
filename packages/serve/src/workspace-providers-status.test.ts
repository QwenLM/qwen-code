/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { modelChannelKey } from '@qwen-code/qwen-code-core/telemetry/model-channel.js';
import { getModelPreferenceKey } from '@qwen-code/qwen-code-core/models/model-preferences.js';
import {
  loadSettings,
  resetHomeEnvBootstrapForTesting,
} from '@qwen-code/settings/config/settings.js';
import { trustedSystemSettingsDirs } from './test-utils/trusted-system-settings.js';
import {
  createWorkspaceProvidersStatusProvider,
  listWorkspacePreferenceModels,
} from './workspace-providers-status.js';
import { listModelConfigurations } from './model-configuration.js';

// The system settings overrides are only honored for a root-owned file,
// which a non-root test host cannot arrange for its temp fixtures; the
// fixtures stand in for administrator-created system files.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const { trustedSystemSettingsLstat, trustedSystemSettingsStat } =
    await import('./test-utils/trusted-system-settings.js');
  return {
    ...actual,
    lstatSync: trustedSystemSettingsLstat(actual.lstatSync.bind(actual)),
    statSync: trustedSystemSettingsStat(actual.statSync.bind(actual)),
  };
});
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const { trustedSystemSettingsLstat, trustedSystemSettingsStat } =
    await import('./test-utils/trusted-system-settings.js');
  return {
    ...actual,
    lstatSync: trustedSystemSettingsLstat(actual.lstatSync.bind(actual)),
    statSync: trustedSystemSettingsStat(actual.statSync.bind(actual)),
  };
});

const coreMock = vi.hoisted(() => ({
  throwModelsConfigError: false,
  modelsConfigErrorMessage:
    'Failed loading provider https://user:secret@broken.example/v1',
  debugLogger: {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    isEnabled: vi.fn(() => false),
    warn: vi.fn(),
  },
}));

vi.mock(
  '@qwen-code/qwen-code-core/utils/debugLogger.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/utils/debugLogger.js')
    >()),
    createDebugLogger: () => coreMock.debugLogger,
  }),
);

vi.mock(
  '@qwen-code/qwen-code-core/models/modelsConfig.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/models/modelsConfig.js')
      >();
    class TestModelsConfig extends actual.ModelsConfig {
      constructor(
        options: ConstructorParameters<typeof actual.ModelsConfig>[0],
      ) {
        if (coreMock.throwModelsConfigError) {
          throw new Error(coreMock.modelsConfigErrorMessage);
        }
        super(options);
      }
    }
    return {
      ...actual,
      ModelsConfig: TestModelsConfig,
    };
  },
);

describe('createWorkspaceProvidersStatusProvider', () => {
  let tmpDir: string;
  let workspace: string;
  let qwenHome: string;
  const originalQwenHome = process.env['QWEN_HOME'];
  const originalQwenRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
  const originalSystemSettings = process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'];
  const originalSystemDefaults = process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'];

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'providers-status-'));
    trustedSystemSettingsDirs.add(tmpDir);
    workspace = path.join(tmpDir, 'workspace');
    qwenHome = path.join(tmpDir, 'qwen-home');
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(qwenHome, { recursive: true });
    process.env['QWEN_HOME'] = qwenHome;
    process.env['QWEN_RUNTIME_DIR'] = path.join(tmpDir, 'runtime');
    process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = path.join(
      tmpDir,
      'system-settings.json',
    );
    process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'] = path.join(
      tmpDir,
      'system-defaults.json',
    );
    // The override fixtures must exist and read as administrator-controlled:
    // the trust gate rejects a missing file, and the operator sandbox reader
    // fails loud for a rejected system layer while the platform default is
    // absent. Empty files keep the system scopes inert.
    await fs.writeFile(path.join(tmpDir, 'system-settings.json'), '{}');
    await fs.writeFile(path.join(tmpDir, 'system-defaults.json'), '{}');
    coreMock.throwModelsConfigError = false;
    coreMock.modelsConfigErrorMessage =
      'Failed loading provider https://user:secret@broken.example/v1';
    coreMock.debugLogger.warn.mockClear();
    resetHomeEnvBootstrapForTesting();
  });

  afterEach(async () => {
    restoreEnv('QWEN_HOME', originalQwenHome);
    restoreEnv('QWEN_RUNTIME_DIR', originalQwenRuntimeDir);
    restoreEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', originalSystemSettings);
    restoreEnv('QWEN_CODE_SYSTEM_DEFAULTS_PATH', originalSystemDefaults);
    resetHomeEnvBootstrapForTesting();
    trustedSystemSettingsDirs.delete(tmpDir);
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('reports effective Responses routing for canonical OpenAI settings', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'same' },
      modelProviders: {
        openai: [
          {
            id: 'same',
            wireApi: 'responses',
            baseUrl: 'https://api.example/v1',
          },
        ],
      },
    });
    expect(await provider(workspace, false)).toMatchObject({
      current: {
        authType: 'openai-responses',
        modelId: 'same(openai-responses)',
      },
    });
  });

  it.each([
    ['auth settings', undefined, undefined, 'https://settings.example/v1'],
    [
      'environment',
      'https://proxy.example/v1',
      undefined,
      'https://proxy.example/v1',
    ],
    [
      'explicit selection',
      'https://proxy.example/v1',
      'https://B.example/v1',
      'https://B.example/v1',
    ],
  ] as const)(
    'uses the effective preference key from %s',
    async (_source, proxy, selected, current) => {
      const endpoints = ['https://a.example/v1', 'https://B.example/v1'];
      const implicit = proxy ?? 'https://settings.example/v1';
      await writeUserSettings({
        $version: 4,
        security: {
          auth: {
            selectedType: 'openai',
            baseUrl: 'https://settings.example/v1',
          },
        },
        model: { name: 'shared', baseUrl: selected },
        modelProviders: {
          openai: [
            { id: 'shared', generationConfig: { contextWindowSize: 200000 } },
            ...endpoints.map((baseUrl) => ({ id: 'shared', baseUrl })),
            { id: 'another' },
          ],
        },
      });
      const rows = listWorkspacePreferenceModels(
        workspace,
        loadSettings(workspace, { skipLoadEnvironment: true }),
        { OPENAI_API_KEY: 'test-key', OPENAI_BASE_URL: proxy },
      ).filter(({ authType }) => authType === 'openai');
      expect(
        rows.filter(({ isCurrent }) => isCurrent).map(({ key }) => key),
      ).toEqual([getModelPreferenceKey('openai', 'shared', current)]);
      expect(new Set(rows.map(({ key }) => key))).toEqual(
        new Set([
          ...[implicit, ...endpoints].map((url) =>
            getModelPreferenceKey('openai', 'shared', url),
          ),
          getModelPreferenceKey('openai', 'another', implicit),
        ]),
      );
      expect(
        rows.find(
          ({ key }) =>
            key === getModelPreferenceKey('openai', 'shared', implicit),
        )?.contextLimit,
      ).toBe(200000);
      const status = await createWorkspaceProvidersStatusProvider({
        env: {
          OPENAI_API_KEY: 'test-key',
          ...(proxy ? { OPENAI_BASE_URL: proxy } : {}),
        },
      })(workspace, false);
      const models = status.providers
        .filter(({ authType }) => authType === 'openai')
        .flatMap((provider) => provider.models);
      const defaultBaseUrl = 'https://api.openai.com/v1';
      expect(new Set(models.map((model) => model.channelKey))).toEqual(
        new Set([
          modelChannelKey('openai', 'shared', defaultBaseUrl),
          ...endpoints.map((url) => modelChannelKey('openai', 'shared', url)),
          modelChannelKey('openai', 'another', defaultBaseUrl),
        ]),
      );
      expect(new Set(models.map((model) => model.preferenceKey))).toEqual(
        new Set(rows.map(({ key }) => key)),
      );
      expect(
        models.find(({ baseModelId }) => baseModelId === 'another'),
      ).toMatchObject({
        baseUrl: 'https://api.openai.com/v1',
        endpointHost: new URL(implicit).host,
      });
    },
  );

  it('does not restore a model default after an unsupported selection was dropped', async () => {
    await writeUserSettings({
      $version: 4,
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'alias', reasoningEffort: 'max' },
      modelProviders: {
        openai: [
          {
            id: 'alias',
            baseUrl: 'https://example.test/v1',
            capabilities: {
              reasoning: {
                thinking: true,
                disableField: 'enable_thinking',
                efforts: ['low', 'high'],
                defaultEffort: 'high',
              },
            },
          },
        ],
      },
    });
    const row = listWorkspacePreferenceModels(
      workspace,
      loadSettings(workspace, { skipLoadEnvironment: true }),
      { OPENAI_API_KEY: 'test' },
    ).find((row) => row.isCurrent);
    expect(row?.resolveReasoning(undefined, 'max')).toEqual({ enabled: true });
    expect(row?.resolveReasoning(undefined, undefined)?.effort).toBe('high');
  });

  it('filters preference rows to the enforced authentication type', async () => {
    await writeUserSettings({
      $version: 4,
      security: { auth: { selectedType: 'openai', enforcedType: 'openai' } },
      model: { name: 'primary' },
      modelProviders: {
        openai: [{ id: 'primary' }],
        anthropic: [{ id: 'blocked', baseUrl: 'https://anthropic.example/v1' }],
      },
    });
    const rows = listWorkspacePreferenceModels(
      workspace,
      loadSettings(workspace, { skipLoadEnvironment: true }),
      { OPENAI_API_KEY: 'test-key' },
    );
    expect(rows.map(({ authType, modelId }) => [authType, modelId])).toEqual([
      ['openai', 'primary'],
    ]);
  });

  it('keeps current route metadata when an implicit endpoint matches an explicit one', async () => {
    const baseUrl = 'https://proxy.example/v1';
    const explicit = {
      id: 'shared',
      name: 'Selected route',
      baseUrl,
      generationConfig: { contextWindowSize: 128000 },
    };
    const settings = {
      $version: 4,
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'shared', baseUrl },
      modelProviders: {
        openai: [
          { id: 'shared', generationConfig: { contextWindowSize: 200000 } },
          explicit,
        ],
      },
    };
    await writeUserSettings(settings);
    const env = { OPENAI_BASE_URL: baseUrl };
    const rows = listWorkspacePreferenceModels(
      workspace,
      loadSettings(workspace, { skipLoadEnvironment: true }),
      env,
    ).filter(({ authType }) => authType === 'openai');
    const provider = createWorkspaceProvidersStatusProvider({ env });
    const status = await provider(workspace, false);
    const models = status.providers.find(
      ({ authType }) => authType === 'openai',
    )?.models;
    const selected = models?.find(({ name }) => name === 'Selected route');
    const implicit = models?.find(({ name }) => name !== 'Selected route');
    expect(selected?.modelId).toBeDefined();
    expect(implicit?.preferenceKey).toBe(selected?.preferenceKey);
    expect(implicit?.registryRouteKey).toBe(
      getModelPreferenceKey('openai', 'shared', undefined),
    );
    expect(rows).toEqual([
      expect.objectContaining({
        key: getModelPreferenceKey('openai', 'shared', baseUrl),
        providerModelId: selected?.modelId,
        registryRouteKey: selected?.registryRouteKey,
        name: 'Selected route',
        isCurrent: true,
        contextLimit: 128000,
      }),
    ]);

    await writeUserSettings({
      ...settings,
      modelProviders: { openai: [explicit] },
    });
    const afterDelete = await provider(workspace, false);
    const [remaining] = afterDelete.providers.find(
      ({ authType }) => authType === 'openai',
    )!.models;
    expect(remaining.modelId).not.toBe(selected?.modelId);
    expect(remaining).toMatchObject({
      preferenceKey: selected?.preferenceKey,
      registryRouteKey: getModelPreferenceKey('openai', 'shared', baseUrl),
    });
  });

  it('keys an unregistered current model by its effective endpoint', async () => {
    const baseUrl = 'https://proxy.example/v1';
    await writeUserSettings({
      $version: 4,
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'unregistered', baseUrl: 'https://old.example/v1' },
    });
    const rows = listWorkspacePreferenceModels(
      workspace,
      loadSettings(workspace, { skipLoadEnvironment: true }),
      { OPENAI_API_KEY: 'test-key', OPENAI_BASE_URL: baseUrl },
    );
    expect(rows.filter(({ isCurrent }) => isCurrent)).toEqual([
      expect.objectContaining({
        key: getModelPreferenceKey('openai', 'unregistered', baseUrl),
        modelId: 'unregistered',
      }),
    ]);
  });

  it('aligns configuration keys for implicit and explicit default endpoints', async () => {
    const endpoint = 'https://api.openai.com/v1';
    await writeUserSettings({
      $version: 4,
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'shared' },
      modelProviders: {
        openai: [
          { id: 'shared', name: 'Implicit default' },
          { id: 'shared', name: 'Explicit default', baseUrl: endpoint },
        ],
      },
    });
    const configurations = listModelConfigurations(
      loadSettings(workspace, { skipLoadEnvironment: true }),
    );
    expect(configurations).toHaveLength(2);
    expect(new Set(configurations.map((model) => model.key)).size).toBe(2);
    expect(configurations[0]?.baseUrl).toBeUndefined();
    expect(configurations[1]?.baseUrl).toBe(endpoint);
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    const status = await provider(workspace, false);
    const models = status.providers
      .filter((entry) => entry.authType === 'openai')
      .flatMap((entry) => entry.models)
      .filter((model) => model.baseModelId === 'shared');
    expect(models).toHaveLength(2);
    for (const configuration of configurations) {
      expect(
        models.find((model) => model.name === configuration.name),
      ).toMatchObject({
        configurationKey: configuration.key,
        baseUrl: endpoint,
      });
    }
  });

  it('previews partial defaults and exact alias routes without losing invalid rows', async () => {
    const reasoning = {
      profile: 'openai-effort',
      efforts: ['low', 'medium', 'high'],
    };
    await writeUserSettings({
      modelProviders: {
        openai: [
          {
            id: 'qwen3.8-max',
            baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
            capabilities: { reasoning: { defaultEffort: 'medium' } },
          },
          {
            id: 'alias',
            name: 'Medium alias',
            baseUrl: 'https://a.example/v1',
            capabilities: {
              reasoning: { ...reasoning, defaultEffort: 'medium' },
            },
          },
          {
            id: 'alias',
            name: 'High alias',
            baseUrl: 'https://b.example/v1',
            capabilities: {
              reasoning: { ...reasoning, defaultEffort: 'high' },
            },
          },
          {
            id: 'invalid-alias',
            capabilities: { reasoning: { profile: 'not-a-profile' } },
          },
        ],
      },
    });
    const status = await createWorkspaceProvidersStatusProvider({ env: {} })(
      workspace,
      false,
    );
    const models = status.providers.flatMap((provider) => provider.models);
    for (const [id, expected] of [
      ['qwen3.8-max', 'medium'],
      ['Medium alias', 'medium'],
      ['High alias', 'high'],
    ]) {
      const model = models.find(
        (model) => model.baseModelId === id || model.name === id,
      );
      expect(model?.configOptions).toMatchObject([{ currentValue: expected }]);
      expect(JSON.stringify(model?.configOptions)).not.toContain(
        '"value":"default"',
      );
    }
    expect(models.some((model) => model.baseModelId === 'invalid-alias')).toBe(
      true,
    );
  });

  it.each(['samplingParams', 'extra_body'] as const)(
    'projects DeepSeek controls for the final %s.model in cold workspace status',
    async (source) => {
      const provider = createWorkspaceProvidersStatusProvider({ env: {} });
      const baseUrl = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
      await writeUserSettings({
        security: { auth: { selectedType: 'openai' } },
        model: { name: 'deepseek-v4.1-flash-1017', reasoningEffort: 'low' },
        modelProviders: {
          openai: [
            {
              id: 'deepseek-v4.1-flash-1017',
              baseUrl,
              generationConfig: { [source]: { model: 'deepseek-v4-pro' } },
            },
          ],
        },
      });
      const result = await provider(workspace, false);
      expect(result.initialized).toBe(true);
      expect(
        result.providers
          .flatMap((entry) => entry.models)
          .find((model) => model.baseModelId === 'deepseek-v4.1-flash-1017'),
      ).toMatchObject({
        baseModelId: 'deepseek-v4.1-flash-1017',
        configOptions: [
          {
            currentValue: 'high',
            options: [{ value: 'none' }, { value: 'high' }, { value: 'max' }],
          },
        ],
      });
    },
  );

  it('uses the final DeepSeek route declaration in cold workspace status', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    const baseUrl = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'deepseek-v4.1-flash-1017' },
      modelProviders: {
        openai: [
          {
            id: 'deepseek-v4.1-flash-1017',
            baseUrl,
            generationConfig: { extra_body: { model: 'deepseek-v4-pro' } },
            capabilities: {
              reasoning: {
                thinking: true,
                disableField: 'enable_thinking',
                efforts: ['low'],
                defaultEffort: 'low',
              },
            },
          },
          {
            id: 'deepseek-v4-pro',
            fastOnly: true,
            baseUrl,
            capabilities: {
              reasoning: {
                thinking: true,
                disableField: 'enable_thinking',
                efforts: ['max'],
                defaultEffort: 'max',
              },
            },
          },
          {
            id: 'deepseek-v4-pro',
            baseUrl: 'https://api.deepseek.com/v1',
            capabilities: {
              reasoning: {
                thinking: true,
                disableField: 'enable_thinking',
                efforts: ['low'],
                defaultEffort: 'low',
              },
            },
          },
        ],
      },
    });
    const result = await provider(workspace, false);
    expect(
      result.providers
        .flatMap((entry) => entry.models)
        .find((model) => model.baseModelId === 'deepseek-v4.1-flash-1017'),
    ).toMatchObject({
      baseModelId: 'deepseek-v4.1-flash-1017',
      configOptions: [
        { currentValue: 'max', options: [{ value: 'none' }, { value: 'max' }] },
      ],
    });
  });

  it('projects endpoint-specific DeepSeek controls for duplicate model routes', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: {
        name: 'deepseek-v4-pro',
        baseUrl: 'https://api.deepseek.com/v1',
        reasoningEffort: 'low',
      },
      modelProviders: {
        openai: [
          {
            id: 'deepseek-v4-pro',
            name: 'Official',
            baseUrl: 'https://api.deepseek.com/v1',
            capabilities: {
              reasoning: {
                thinking: true,
                efforts: ['low', 'high', 'max'],
                defaultEffort: 'high',
                disableField: 'thinking',
              },
            },
          },
          {
            id: 'deepseek-v4-pro',
            name: 'MaaS',
            baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          },
          {
            id: 'deepseek-v4-pro',
            name: 'Custom',
            baseUrl: 'https://custom.example/v1',
          },
        ],
        anthropic: [
          {
            id: 'deepseek-v4-pro',
            name: 'Anthropic',
            baseUrl: 'https://api.deepseek.com/anthropic',
          },
          {
            id: 'deepseek-v4-pro',
            name: 'NativeAnthropic',
            baseUrl: 'https://api.anthropic.com',
          },
        ],
      },
    });

    const result = await provider(workspace, false);
    const models = result.providers.flatMap((entry) => entry.models);
    const official = models.find((model) => model.name === 'Official');
    const maas = models.find((model) => model.name === 'MaaS');
    expect(official?.modelId).toMatch(/^qwen-route:v1:/);
    expect(maas?.modelId).toMatch(/^qwen-route:v1:/);
    expect(official?.configOptions).toMatchObject([
      {
        currentValue: 'low',
        options: [
          { value: 'none' },
          { value: 'low' },
          { value: 'high' },
          { value: 'max' },
        ],
      },
    ]);
    expect(maas?.configOptions).toMatchObject([
      {
        currentValue: 'high',
        options: [{ value: 'none' }, { value: 'high' }, { value: 'max' }],
      },
    ]);
    expect(
      models.find((model) => model.name === 'Custom')?.configOptions,
    ).toMatchObject([
      {
        currentValue: 'high',
        options: [{ value: 'none' }, { value: 'high' }, { value: 'max' }],
      },
    ]);
    expect(
      models.find((model) => model.name === 'Anthropic')?.configOptions,
    ).toMatchObject([
      {
        currentValue: 'low',
        options: [
          { value: 'none' },
          { value: 'low' },
          { value: 'high' },
          { value: 'max' },
        ],
      },
    ]);
    expect(
      models.find((model) => model.name === 'NativeAnthropic')?.configOptions,
    ).toBeUndefined();
  });

  it('projects DeepSeek controls for vendor-prefixed Anthropic proxies without leaking xhigh', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    const idealab = 'https://idealab.alibaba-inc.com/api/anthropic';
    const prefKey = getModelPreferenceKey(
      'anthropic',
      'DeepSeek/deepseek-v4.1-flash',
      idealab,
    );
    const writeRoute = (preferences?: Record<string, unknown>) =>
      writeUserSettings({
        security: { auth: { selectedType: 'anthropic' } },
        model: {
          name: 'DeepSeek/deepseek-v4.1-flash',
          baseUrl: idealab,
          reasoningEffort: 'xhigh',
          ...(preferences ? { preferences } : {}),
        },
        modelProviders: {
          anthropic: [
            {
              id: 'DeepSeek/deepseek-v4.1-flash',
              name: '[IdeaLab] DeepSeek/deepseek-v4.1-flash',
              baseUrl: idealab,
            },
          ],
        },
      });
    const findOption = async () =>
      (await provider(workspace, false)).providers
        .flatMap((entry) => entry.models)
        .find(
          (entry) => entry.name === '[IdeaLab] DeepSeek/deepseek-v4.1-flash',
        )?.configOptions;

    await writeRoute();
    expect(await findOption()).toMatchObject([
      {
        id: 'reasoning_effort',
        currentValue: 'high',
        options: [
          { value: 'none' },
          { value: 'low' },
          { value: 'high' },
          { value: 'max' },
        ],
      },
    ]);

    await writeRoute({ [prefKey]: { reasoning: { effort: 'max' } } });
    expect(await findOption()).toMatchObject([
      { id: 'reasoning_effort', currentValue: 'max' },
    ]);

    await writeRoute({ [prefKey]: { reasoning: { enabled: false } } });
    expect(await findOption()).toMatchObject([
      { id: 'reasoning_effort', currentValue: 'none' },
    ]);
  });

  it('projects tiered Qwen controls for duplicate model routes', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    const maasA =
      'https://llm-a.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
    const maasB =
      'https://llm-b.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: {
        name: 'qwen4-plus',
        baseUrl: maasA,
        reasoningEffort: 'low',
      },
      modelProviders: {
        openai: [
          { id: 'qwen4-plus', name: 'Qwen4 A', baseUrl: maasA },
          { id: 'qwen4-plus', name: 'Qwen4 B', baseUrl: maasB },
          {
            id: 'qwen-latest-series-invite-202610-m6',
            name: 'Invite A',
            baseUrl: maasA,
          },
          {
            id: 'qwen-latest-series-invite-202610-m6',
            name: 'Invite B',
            baseUrl: maasB,
          },
          { id: 'qwen3.8-max', name: 'Stable A', baseUrl: maasA },
          { id: 'qwen3.8-max', name: 'Stable B', baseUrl: maasB },
        ],
      },
    });

    const result = await provider(workspace, false);
    const models = result.providers.flatMap((entry) => entry.models);
    // Only qwen4-max takes the qwen4-max ladder; other qwen4* routes (the
    // qwen4-plus fixtures here), the invitation-only previews, and the stable
    // family all keep the qwen3.8-max ladder (low/medium/xhigh).
    const expectedLadders: Record<string, string[]> = {
      'Qwen4 A': ['none', 'low', 'medium', 'xhigh'],
      'Qwen4 B': ['none', 'low', 'medium', 'xhigh'],
      'Invite A': ['none', 'low', 'medium', 'xhigh'],
      'Invite B': ['none', 'low', 'medium', 'xhigh'],
      'Stable A': ['none', 'low', 'medium', 'xhigh'],
      'Stable B': ['none', 'low', 'medium', 'xhigh'],
    };
    for (const [name, ladder] of Object.entries(expectedLadders)) {
      const entry = models.find((model) => model.name === name);
      expect(entry?.modelId).toMatch(/^qwen-route:v1:/);
      expect(entry?.configOptions).toMatchObject([
        {
          currentValue: 'low',
          options: ladder.map((value) => ({ value })),
        },
      ]);
    }
  });

  it.each([
    [
      'https://api.deepseek.com/v1',
      { reasoning: { effort: 'low' } },
      undefined,
      'low',
    ],
    [
      'https://api.deepseek.com/v1',
      { reasoning: { effort: 'low' }, extra_body: { reasoning_effort: 'max' } },
      undefined,
      'max',
    ],
    [
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
      { samplingParams: { reasoning: { effort: 'max' } } },
      undefined,
      'max',
    ],
    [
      'https://api.deepseek.com/v1',
      { extra_body: { thinking: { type: 'disabled' } } },
      undefined,
      'none',
    ],
    [
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
      { extra_body: { enable_thinking: false } },
      undefined,
      'none',
    ],
    [
      'https://api.deepseek.com/v1',
      {
        extra_body: { thinking: { type: 'disabled' }, reasoning_effort: 'low' },
      },
      'max',
      'max',
    ],
  ] as const)(
    'projects DeepSeek provider defaults from %s with %j and persisted %s',
    async (baseUrl, generationConfig, reasoningEffort, currentValue) => {
      const provider = createWorkspaceProvidersStatusProvider({ env: {} });
      await writeUserSettings({
        security: { auth: { selectedType: 'openai' } },
        model: { name: 'deepseek-flash', reasoningEffort },
        modelProviders: {
          openai: [{ id: 'deepseek-flash', baseUrl, generationConfig }],
        },
      });
      const result = await provider(workspace, false);
      const model = result.providers
        .flatMap((entry) => entry.models)
        .find((entry) => entry.baseModelId === 'deepseek-flash');
      expect(model?.configOptions).toMatchObject([{ currentValue }]);
    },
  );

  it('previews the auth fallback for a missing saved model without rewriting settings', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      $version: 4,
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'qwen3.8-max' },
      modelProviders: {
        openai: [
          {
            id: 'qwen3.8-max-preview',
            name: '[Token Plan] preview',
            baseUrl: 'https://token-plan.example/v1',
            envKey: 'REPRO_PLAN_KEY',
          },
        ],
      },
    });
    const before = await fs.readFile(
      path.join(qwenHome, 'settings.json'),
      'utf8',
    );
    const result = await provider(workspace, false);
    expect(result.current).toMatchObject({
      authType: 'openai',
      modelId: 'qwen3.8-max-preview(openai)',
      baseUrl: 'https://token-plan.example/v1',
    });
    expect(
      result.providers
        .flatMap((entry) => entry.models)
        .find((model) => model.isCurrent)?.baseModelId,
    ).toBe('qwen3.8-max-preview');
    expect(
      await fs.readFile(path.join(qwenHome, 'settings.json'), 'utf8'),
    ).toBe(before);
  });

  it('preserves a missing model backed by explicit connection settings', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: {
        auth: {
          selectedType: 'openai',
          apiKey: 'manual-key',
          baseUrl: 'https://manual.example/v1',
        },
      },
      model: { name: 'manual-model' },
      modelProviders: { openai: [{ id: 'other-model' }] },
    });
    expect((await provider(workspace, false)).current?.modelId).toBe(
      'manual-model',
    );
  });

  it('reads fresh default model settings on every request', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'model-a' },
      modelProviders: {
        openai: [
          {
            id: 'model-a',
            name: 'Model A',
            baseUrl: 'https://user:secret@api-a.example/v1',
          },
          {
            id: 'model-b',
            name: 'Model B',
            baseUrl: 'https://api-b.example/v1',
          },
        ],
      },
    });

    const first = await provider(workspace, false);
    expect(first).toMatchObject({
      initialized: true,
      acpChannelLive: false,
      current: {
        authType: 'openai',
        modelId: 'model-a(openai)',
        baseUrl: 'https://api-a.example/v1',
      },
    });
    expect(JSON.stringify(first)).not.toContain('secret');

    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'model-b' },
      modelProviders: {
        openai: [
          { id: 'model-a', name: 'Model A' },
          { id: 'model-b', name: 'Model B' },
        ],
      },
    });

    const second = await provider(workspace, false);
    expect(second.current?.modelId).toBe('model-b(openai)');
  });

  it('treats a non-positive contextWindowSize as unset in the catalog', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'model-zero' },
      modelProviders: {
        openai: [
          {
            id: 'model-zero',
            name: 'Model Zero',
            generationConfig: { contextWindowSize: 0 },
          },
          {
            id: 'model-big',
            name: 'Model Big',
            generationConfig: { contextWindowSize: 8192 },
          },
        ],
      },
    });

    const status = await provider(workspace, false);
    const models = status.providers.flatMap((entry) => entry.models);
    const zero = models.find((model) => model.baseModelId === 'model-zero');
    const big = models.find((model) => model.baseModelId === 'model-big');

    expect(zero?.contextLimit).toBeGreaterThan(0);
    expect(big?.contextLimit).toBe(8192);
  });

  it('returns the workspace approval mode', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      tools: { approvalMode: 'yolo' },
    });

    const result = await provider(workspace, false);

    expect(result.approvalMode).toBe('yolo');
  });

  it('falls back to auto when no approval mode is configured', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({});

    const result = await provider(workspace, false);

    expect(result.approvalMode).toBe('auto');
  });

  it('normalizes legacy workspace approval mode spelling', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      tools: { approvalMode: 'auto_edit' },
    });

    const result = await provider(workspace, false);

    expect(result.approvalMode).toBe('auto-edit');
  });

  it('warns and falls back for an unknown workspace approval mode', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      tools: { approvalMode: 'auto-edt' },
    });

    const result = await provider(workspace, false);

    expect(result.approvalMode).toBe('auto');
    expect(coreMock.debugLogger.warn).toHaveBeenCalledWith(
      '[workspace-providers-status] unrecognized approvalMode "auto-edt", falling back to auto',
    );
  });

  it('marks only the model matching persisted model.baseUrl as current', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: {
        name: 'shared-model',
        baseUrl: 'https://api-two.example/v1',
      },
      modelProviders: {
        openai: [
          {
            id: 'shared-model',
            name: 'Shared One',
            baseUrl: 'https://api-one.example/v1',
          },
          {
            id: 'shared-model',
            name: 'Shared Two',
            baseUrl: 'https://api-two.example/v1',
          },
        ],
      },
    });

    const result = await provider(workspace, false);
    const models = result.providers.flatMap((p) => p.models);
    const first = models.find(
      (m) => m.baseUrl === 'https://api-one.example/v1',
    );
    const second = models.find(
      (m) => m.baseUrl === 'https://api-two.example/v1',
    );

    expect(first?.modelId).toMatch(/^qwen-route:v1:/);
    expect(second?.modelId).toMatch(/^qwen-route:v1:/);
    expect(first?.modelId).not.toBe(second?.modelId);
    expect(result.current?.modelId).toBe(second?.modelId);
    expect(first?.isCurrent).toBe(false);
    expect(second?.isCurrent).toBe(true);
  });

  it('does not mark a configured route for an unmatched explicit endpoint', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: {
        name: 'shared-model',
        baseUrl: 'https://outside.example/v1',
      },
      modelProviders: {
        openai: [
          {
            id: 'shared-model',
            name: 'Shared One',
            baseUrl: 'https://api-one.example/v1',
          },
          {
            id: 'shared-model',
            name: 'Shared Two',
            baseUrl: 'https://api-two.example/v1',
          },
        ],
      },
    });

    const result = await provider(workspace, false);
    const models = result.providers.flatMap((entry) => entry.models);

    expect(result.current?.modelId).toBe('shared-model');
    expect(result.current?.baseUrl).toBe('https://outside.example/v1');
    expect(models.every((model) => model.isCurrent === false)).toBe(true);
  });

  it('filters fastOnly and voiceOnly models from the workspace provider catalog', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'main-model' },
      modelProviders: {
        openai: [
          { id: 'main-model', name: 'Main Model' },
          { id: 'fast-model', name: 'Fast Model', fastOnly: true },
          { id: 'voice-model', name: 'Voice Model', voiceOnly: true },
        ],
      },
    });

    const result = await provider(workspace, false);
    const modelIds = result.providers.flatMap((p) =>
      p.models.map((m) => m.modelId),
    );

    expect(modelIds).toContain('main-model(openai)');
    expect(modelIds).not.toContain('fast-model(openai)');
    expect(modelIds).not.toContain('voice-model(openai)');
  });

  it('projects reasoning preview only for the exact stable qwen3.8-max model', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'qwen3.8-max' },
      modelProviders: {
        openai: [
          {
            id: 'qwen3.8-max',
            name: 'Qwen 3.8 Max',
            generationConfig: { thinkingMandatory: true },
          },
          { id: 'qwen3.8-max-preview', name: 'Qwen 3.8 Max Preview' },
          { id: 'qwen3.8-max-latest', name: 'Qwen 3.8 Max Alias' },
          { id: 'qwen-plus', name: 'Qwen Plus' },
        ],
      },
    });

    const result = await provider(workspace, false);
    const models = result.providers.flatMap((entry) => entry.models);
    const stable = models.find((model) => model.baseModelId === 'qwen3.8-max');

    expect(stable?.configOptions).toMatchObject([
      {
        id: 'reasoning_effort',
        currentValue: 'xhigh',
        options: [{ value: 'low' }, { value: 'medium' }, { value: 'xhigh' }],
        _meta: {
          'qwenCode/reasoning': {
            defaultEffort: 'xhigh',
            thinkingMandatory: true,
          },
        },
      },
    ]);
    expect(
      models
        .filter((model) => model !== stable)
        .every((model) => model.configOptions === undefined),
    ).toBe(true);
  });

  it.each([
    ['a trusted workspace', true, true, 'xhigh', 'low'],
    ['an untrusted workspace', false, true, 'medium', 'medium'],
    ['a standalone runtime', true, false, 'medium', 'medium'],
  ] as const)(
    'projects route-specific reasoning defaults in %s',
    async (
      _scope,
      workspaceTrusted,
      workspaceModelPreferences,
      workspaceEffort,
      userEffort,
    ) => {
      const modelId = 'qwen3.8-max';
      const workspaceEndpoint = 'https://workspace.example/v1';
      const userEndpoint = 'https://user.example/v1';
      const provider = createWorkspaceProvidersStatusProvider({
        env: { OPENAI_BASE_URL: userEndpoint },
        workspaceTrusted,
        workspaceModelPreferences,
      });
      await writeUserSettings({
        $version: 4,
        security: { auth: { selectedType: 'openai' } },
        model: {
          name: modelId,
          baseUrl: workspaceEndpoint,
          reasoningEffort: 'medium',
          preferences: {
            [getModelPreferenceKey('openai', modelId, userEndpoint)]: {
              reasoning: { effort: 'low' },
            },
          },
        },
        modelProviders: {
          openai: [
            {
              id: modelId,
              name: 'Workspace route',
              baseUrl: workspaceEndpoint,
            },
            { id: modelId, name: 'Inherited endpoint' },
            {
              id: modelId,
              name: 'Other route',
              baseUrl: 'https://other.example/v1',
            },
          ],
        },
      });
      const workspaceSettings = path.join(workspace, '.qwen');
      await fs.mkdir(workspaceSettings);
      await fs.writeFile(
        path.join(workspaceSettings, 'settings.json'),
        JSON.stringify({
          $version: 4,
          model: {
            preferences: {
              [getModelPreferenceKey('openai', modelId, workspaceEndpoint)]: {
                reasoning: { effort: 'xhigh' },
              },
            },
          },
        }),
      );

      const status = await provider(workspace, false);
      const models = status.providers.flatMap((entry) => entry.models);
      for (const [name, currentValue] of [
        ['Workspace route', workspaceEffort],
        ['Inherited endpoint', userEffort],
        ['Other route', 'medium'],
      ]) {
        expect(
          models.find((model) => model.name === name)?.configOptions,
        ).toContainEqual(
          expect.objectContaining({ id: 'reasoning_effort', currentValue }),
        );
      }
    },
  );

  it('projects Kimi K3 reasoning for a custom OpenAI-compatible route', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'kimi-k3.1-pro' },
      modelProviders: {
        openai: [
          {
            id: 'kimi-k3.1-pro',
            baseUrl: 'https://gateway.example.test/v1',
          },
        ],
      },
    });

    const result = await provider(workspace, false);
    const model = result.providers
      .flatMap((entry) => entry.models)
      .find((entry) => entry.baseModelId === 'kimi-k3.1-pro');

    expect(model?.configOptions).toMatchObject([
      {
        id: 'reasoning_effort',
        currentValue: 'max',
        options: [{ value: 'low' }, { value: 'high' }, { value: 'max' }],
        _meta: {
          'qwenCode/reasoning': {
            defaultEffort: 'max',
            thinkingMandatory: true,
          },
        },
      },
    ]);
  });

  it.each([
    {
      name: 'inferred K3 with a samplingParams effort',
      modelId: 'kimi-k3',
      capabilities: undefined,
      generationConfig: { samplingParams: { reasoning_effort: 'low' } },
      currentValue: 'low',
      defaultEffort: 'max',
    },
    {
      name: 'partial K3 with a winning extra_body effort',
      modelId: 'kimi-k3.1-pro',
      capabilities: { reasoning: { defaultEffort: 'high' } },
      generationConfig: {
        samplingParams: { reasoning_effort: 'high' },
        extra_body: { reasoning_effort: 'low' },
      },
      currentValue: 'low',
      defaultEffort: 'high',
    },
    {
      name: 'inferred K3 with a final null placeholder',
      modelId: 'kimi-k3',
      capabilities: undefined,
      generationConfig: {
        samplingParams: { reasoning_effort: 'low' },
        extra_body: { reasoning_effort: null },
      },
      currentValue: 'max',
      defaultEffort: 'max',
    },
    {
      name: 'inferred K3 with a final empty placeholder',
      modelId: 'kimi-k3',
      capabilities: undefined,
      generationConfig: {
        samplingParams: { reasoning_effort: 'low' },
        extra_body: { reasoning_effort: '' },
      },
      currentValue: 'max',
      defaultEffort: 'max',
    },
    {
      name: 'inferred K3 with an explicit nested effort',
      modelId: 'kimi-k3',
      capabilities: undefined,
      generationConfig: {
        samplingParams: {
          reasoning: { effort: 'high' },
          reasoning_effort: 'low',
        },
      },
      currentValue: 'high',
      defaultEffort: 'max',
    },
    {
      name: 'mandatory K3 with a raw off value',
      modelId: 'kimi-k3',
      capabilities: undefined,
      generationConfig: { extra_body: { reasoning_effort: 'none' } },
      currentValue: 'max',
      defaultEffort: 'max',
    },
    {
      name: 'K3 with a complete explicit profile',
      modelId: 'kimi-k3',
      capabilities: {
        reasoning: {
          profile: 'openai-reasoning',
          efforts: ['low', 'high'],
          defaultEffort: 'high',
        },
      },
      generationConfig: { extra_body: { reasoning_effort: 'low' } },
      currentValue: 'high',
      defaultEffort: 'high',
      completeProfile: true,
    },
  ])('projects the OpenRouter raw effort for $name', async (testCase) => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: { name: testCase.modelId },
      modelProviders: {
        openai: [
          {
            id: testCase.modelId,
            baseUrl: 'https://openrouter.ai/api/v1',
            capabilities: testCase.capabilities,
            generationConfig: testCase.generationConfig,
          },
        ],
      },
    });

    const result = await provider(workspace, false);
    const model = result.providers
      .flatMap((entry) => entry.models)
      .find((entry) => entry.baseModelId === testCase.modelId);
    expect(model?.configOptions).toMatchObject([
      {
        id: 'reasoning_effort',
        currentValue: testCase.currentValue,
        _meta: {
          'qwenCode/reasoning': {
            defaultEffort: testCase.defaultEffort,
            ...('completeProfile' in testCase
              ? {}
              : { thinkingMandatory: true }),
          },
        },
      },
    ]);
  });

  it.each([
    {
      persisted: 'medium' as const,
      thinkingMandatory: false,
      currentValue: 'medium',
    },
    {
      persisted: 'none' as const,
      thinkingMandatory: false,
      currentValue: 'none',
    },
    {
      persisted: 'max' as const,
      thinkingMandatory: false,
      currentValue: 'xhigh',
    },
    {
      persisted: 'none' as const,
      thinkingMandatory: true,
      currentValue: 'xhigh',
    },
  ])(
    'projects persisted reasoning $persisted as $currentValue when mandatory=$thinkingMandatory',
    async ({ persisted, thinkingMandatory, currentValue }) => {
      const provider = createWorkspaceProvidersStatusProvider({ env: {} });
      await writeUserSettings({
        security: { auth: { selectedType: 'openai' } },
        model: { name: 'qwen3.8-max', reasoningEffort: persisted },
        modelProviders: {
          openai: [
            {
              id: 'qwen3.8-max',
              name: 'Qwen 3.8 Max',
              generationConfig: { thinkingMandatory },
            },
          ],
        },
      });

      const result = await provider(workspace, false);
      const stable = result.providers
        .flatMap((entry) => entry.models)
        .find((model) => model.baseModelId === 'qwen3.8-max');
      expect(stable?.configOptions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: 'reasoning_effort',
            currentValue,
          }),
        ]),
      );
    },
  );

  it.each([
    {
      name: 'saved off with a native nested override',
      model: 'gpt-5.5',
      persisted: 'none',
      generationConfig: { extra_body: { reasoning: { effort: 'high' } } },
      currentValue: 'none',
      metadata: { enableValue: 'default' },
    },
    {
      name: 'raw off without a saved preference',
      model: 'gpt-5.5',
      generationConfig: { samplingParams: { reasoning_effort: 'none' } },
      currentValue: 'none',
      metadata: { canEnable: false },
    },
    {
      name: 'OpenRouter raw on without a saved preference',
      model: 'gpt-5.4',
      baseUrl: 'https://openrouter.ai/api/v1',
      generationConfig: { samplingParams: { reasoning_effort: 'high' } },
      currentValue: 'high',
      metadata: { enableValue: 'default' },
    },
    {
      name: 'OpenRouter raw off with a saved tier',
      model: 'gpt-5.5',
      persisted: 'high',
      baseUrl: 'https://openrouter.ai/api/v1',
      generationConfig: { extra_body: { reasoning: { enabled: false } } },
      currentValue: 'none',
      metadata: { canEnable: false },
    },
    {
      name: 'provider default disables the raw reset',
      model: 'gpt-5.5',
      persisted: 'none',
      generationConfig: {
        reasoning: false,
        extra_body: { reasoning: { effort: 'high' } },
      },
      currentValue: 'none',
      metadata: { canEnable: false },
    },
    {
      name: 'provider defaults ignore top-level raw restrictions',
      model: 'gpt-5.5',
      persisted: 'none',
      generationConfig: {},
      currentValue: 'none',
      metadata: {},
    },
    {
      name: 'provider disabled default without a saved preference',
      model: 'gpt-5.5',
      generationConfig: {
        reasoning: false,
        extra_body: { reasoning: { effort: 'high' } },
      },
      currentValue: 'none',
      metadata: { canEnable: false },
    },
    {
      name: 'mandatory model removes raw off and uses its default tier',
      model: 'gpt-6-astra',
      persisted: 'high',
      generationConfig: { extra_body: { reasoning_effort: 'none' } },
      currentValue: 'medium',
      metadata: { enableValue: 'default', thinkingMandatory: true },
    },
  ])('projects cold reasoning controls: $name', async (testCase) => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      $version: 4,
      security: { auth: { selectedType: 'openai' } },
      model: {
        name: testCase.model,
        reasoningEffort: testCase.persisted,
        generationConfig: { extra_body: { reasoning_effort: 'none' } },
      },
      modelProviders: {
        openai: [
          {
            id: testCase.model,
            baseUrl: testCase.baseUrl ?? 'https://api.openai.com/v1',
            generationConfig: testCase.generationConfig,
          },
        ],
      },
    });
    const settingsBefore = await fs.readFile(
      path.join(qwenHome, 'settings.json'),
      'utf8',
    );
    const result = await provider(workspace, false);
    const options = result.providers
      .flatMap((entry) => entry.models)
      .find((model) => model.baseModelId === testCase.model)?.configOptions;
    expect(options).toEqual([
      expect.objectContaining({
        id: 'reasoning_effort',
        currentValue: testCase.currentValue,
        _meta: {
          'qwenCode/reasoning': {
            defaultEffort: 'medium',
            ...testCase.metadata,
          },
        },
      }),
    ]);
    expect(
      await fs.readFile(path.join(qwenHome, 'settings.json'), 'utf8'),
    ).toBe(settingsBefore);
  });

  it('does not project reasoning preview onto opaque routes without a tiered manifest', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: {
        name: 'qwen3.7-plus',
        baseUrl: 'https://one.example/v1',
      },
      modelProviders: {
        openai: [
          {
            id: 'qwen3.7-plus',
            name: 'Qwen 3.7 Plus One',
            baseUrl: 'https://one.example/v1',
          },
          {
            id: 'qwen3.7-plus',
            name: 'Qwen 3.7 Plus Two',
            baseUrl: 'https://two.example/v1',
          },
        ],
      },
    });

    const result = await provider(workspace, false);
    const models = result.providers.flatMap((entry) => entry.models);
    const routeModels = models.filter((model) =>
      model.modelId.startsWith('qwen-route:v1:'),
    );

    expect(routeModels).toHaveLength(2);
    expect(
      routeModels.every((model) => model.configOptions === undefined),
    ).toBe(true);
  });

  it('reports custom providerProtocol models under their resolved auth type', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: {
        name: 'custom-model',
        baseUrl: 'https://idealab.example/v1',
      },
      providerProtocol: { idealab: 'openai' },
      modelProviders: {
        idealab: [
          {
            id: 'custom-model',
            name: 'Idealab Current',
            baseUrl: 'https://idealab.example/v1',
          },
        ],
        unmapped: [{ id: 'ignored-model', name: 'Ignored Model' }],
      },
    });

    const result = await provider(workspace, false);
    const openaiProvider = result.providers.find(
      (p) => p.authType === 'openai',
    );

    expect(openaiProvider?.models).toMatchObject([
      {
        modelId: 'custom-model(openai)',
        baseModelId: 'custom-model',
        name: 'Idealab Current',
        baseUrl: 'https://idealab.example/v1',
        isCurrent: true,
      },
    ]);
    expect(openaiProvider?.current).toBe(true);
    expect(
      result.providers
        .flatMap((p) => p.models)
        .some((m) => m.modelId === 'ignored-model(openai)'),
    ).toBe(false);
  });

  it('sanitizes credentials from provider warning URLs', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: {
        name: 'shared-model',
        baseUrl: 'https://user:sec ret@stale.example/v1',
      },
      modelProviders: {
        openai: [
          {
            id: 'shared-model',
            name: 'Shared Current',
            baseUrl: `https://user:cur'rent@current.example/v1`,
          },
        ],
      },
    });

    const result = await provider(workspace, false);
    const warning = result.errors?.[0]?.error;

    expect(warning).toContain('Persisted model.baseUrl');
    expect(warning).toContain('https://stale.example/v1');
    expect(warning).toContain('https://current.example/v1');
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(JSON.stringify(result)).not.toContain('sec ret');
    expect(JSON.stringify(result)).not.toContain(`cur'rent`);
  });

  it('does not mark baseUrl variants current when no baseUrl is resolved', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'shared-model' },
      modelProviders: {
        openai: [
          {
            id: 'shared-model',
            name: 'Shared Default',
          },
          {
            id: 'shared-model',
            name: 'Shared Proxy',
            baseUrl: 'https://proxy.example/v1',
          },
        ],
      },
    });

    const result = await provider(workspace, false);
    const models = result.providers.flatMap((p) => p.models);
    const defaultModel = models.find((m) => m.name === 'Shared Default');

    expect(result.current?.modelId).toBe(defaultModel?.modelId);
    expect(defaultModel?.isCurrent).toBe(true);
    expect(
      models.find((m) => m.baseUrl === 'https://proxy.example/v1')?.isCurrent,
    ).toBe(false);
  });

  it('uses the auth-specific env model when settings.model.name is absent', async () => {
    const provider = createWorkspaceProvidersStatusProvider({
      env: { OPENAI_MODEL: 'env-model' },
    });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      modelProviders: {
        openai: [{ id: 'env-model', name: 'Env Model' }],
      },
    });

    const result = await provider(workspace, false);

    expect(result.current?.modelId).toBe('env-model(openai)');
    expect(
      result.providers
        .flatMap((p) => p.models)
        .find((m) => m.modelId === 'env-model(openai)')?.isCurrent,
    ).toBe(true);
  });

  it('does not load workspace env files into process.env when env is injected', async () => {
    const originalOpenaiApiKey = process.env['OPENAI_API_KEY'];
    delete process.env['OPENAI_API_KEY'];
    await fs.writeFile(path.join(workspace, '.env'), 'OPENAI_API_KEY=leak');
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      modelProviders: {
        openai: [{ id: 'env-model', name: 'Env Model' }],
      },
    });
    const provider = createWorkspaceProvidersStatusProvider({
      env: { OPENAI_MODEL: 'env-model', OPENAI_API_KEY: 'runtime-key' },
    });

    try {
      const result = await provider(workspace, false);

      expect(result.current?.modelId).toBe('env-model(openai)');
      expect(process.env['OPENAI_API_KEY']).toBeUndefined();
    } finally {
      restoreEnv('OPENAI_API_KEY', originalOpenaiApiKey);
    }
  });

  it('loads the workspace env when no runtime env snapshot is injected', async () => {
    const originalOpenaiModel = process.env['OPENAI_MODEL'];
    delete process.env['OPENAI_MODEL'];
    await fs.writeFile(path.join(workspace, '.env'), 'OPENAI_MODEL=env-model');
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      modelProviders: {
        openai: [{ id: 'env-model', name: 'Env Model' }],
      },
    });
    const provider = createWorkspaceProvidersStatusProvider();

    try {
      const result = await provider(workspace, false);

      expect(result.current?.modelId).toBe('env-model(openai)');
    } finally {
      restoreEnv('OPENAI_MODEL', originalOpenaiModel);
    }
  });

  it('includes only non-empty fast model settings in current selection', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'main-model' },
      fastModel: 'fast-model',
      modelProviders: {
        openai: [{ id: 'main-model', name: 'Main Model' }],
      },
    });

    const withFastModel = await provider(workspace, false);
    expect(withFastModel.current?.fastModelId).toBe('fast-model');

    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'main-model' },
      fastModel: '',
      modelProviders: {
        openai: [{ id: 'main-model', name: 'Main Model' }],
      },
    });

    const withEmptyFastModel = await provider(workspace, false);
    expect(withEmptyFastModel.current).not.toHaveProperty('fastModelId');
  });

  it('passes a clean endpoint pin through registry-exact (#12760)', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    // What the CLI picker persists for a same-id endpoint pin: a clean,
    // credential-free suffix is published unchanged — the scrub path only
    // rewrites values that carry userinfo, query, or hash.
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'main-model' },
      fastModel: 'openai:shared-fast\0https://free-quota.example.com/v1',
      modelProviders: {
        openai: [{ id: 'main-model', name: 'Main Model' }],
      },
    });

    const result = await provider(workspace, false);
    expect(result.current?.fastModelId).toBe(
      'openai:shared-fast\0https://free-quota.example.com/v1',
    );
  });

  it('includes only non-empty vision model settings in current selection', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'main-model' },
      visionModel: 'vision-model',
      modelProviders: {
        openai: [{ id: 'main-model', name: 'Main Model' }],
      },
    });

    const withVisionModel = await provider(workspace, false);
    expect(withVisionModel.current?.visionModelId).toBe('vision-model');

    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'main-model' },
      visionModel: '',
      modelProviders: {
        openai: [{ id: 'main-model', name: 'Main Model' }],
      },
    });

    const withEmptyVisionModel = await provider(workspace, false);
    expect(withEmptyVisionModel.current).not.toHaveProperty('visionModelId');
  });

  it('redacts userinfo from aux-model selector ids in the current selection', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'main-model' },
      fastModel: 'openai:fast\0https://user:sk-secret@fast.example/v1',
      visionModel: 'openai:vis\0https://user:sk-secret@vision.example/v1',
      modelProviders: {
        openai: [{ id: 'main-model', name: 'Main Model' }],
      },
    });

    const result = await provider(workspace, false);

    expect(JSON.stringify(result)).not.toContain('sk-secret');
    expect(result.current?.fastModelId).toBe(
      'openai:fast\0https://fast.example/v1',
    );
    expect(result.current?.visionModelId).toBe(
      'openai:vis\0https://vision.example/v1',
    );
  });

  it('does not include runtime models in the workspace provider catalog', async () => {
    const provider = createWorkspaceProvidersStatusProvider({
      argv: { model: 'runtime-only-model' },
      env: { OPENAI_API_KEY: 'sk-test-key' },
    });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      modelProviders: {
        openai: [{ id: 'registry-model', name: 'Registry Model' }],
      },
    });

    const result = await provider(workspace, false);

    expect(result.current?.modelId).toBe('runtime-only-model(openai)');
    expect(
      result.providers
        .flatMap((p) => p.models)
        .some((m) => m.modelId === 'runtime-only-model(openai)'),
    ).toBe(false);
  });

  it('does not report initialized when provider catalog construction fails', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      modelProviders: {
        openai: [{ name: 'Broken Model' }],
      },
    });

    const result = await provider(workspace, true);

    expect(result).toMatchObject({
      initialized: false,
      acpChannelLive: true,
      providers: [],
      errors: [
        {
          kind: 'providers',
          status: 'error',
        },
      ],
    });
  });

  it('sanitizes credentials from provider construction errors', async () => {
    coreMock.throwModelsConfigError = true;
    coreMock.modelsConfigErrorMessage =
      'Failed loading provider https://user:sec ret@broken.example/v1';
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      modelProviders: {
        openai: [{ id: 'model-a', name: 'Model A' }],
      },
    });

    const result = await provider(workspace, true);

    expect(JSON.stringify(result)).toContain('https://broken.example/v1');
    expect(JSON.stringify(result)).not.toContain('sec ret');
    expect(result.initialized).toBe(false);
    expect(() =>
      listWorkspacePreferenceModels(
        workspace,
        loadSettings(workspace, { skipLoadEnvironment: true }),
        {},
      ),
    ).toThrow(
      'Unable to resolve model catalog: Failed loading provider https://broken.example/v1',
    );
  });

  it('reports the registry-resolved purpose when a SystemDefaults provider shadows a writable route', async () => {
    const baseUrl = 'https://api.example/v1';
    await writeUserSettings({
      $version: 4,
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'gpt-x' },
      modelProviders: {
        openai: [{ id: 'gpt-x', baseUrl, name: 'User Chat' }],
      },
    });
    await fs.writeFile(
      process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH']!,
      JSON.stringify({
        $version: 4,
        providerProtocol: { 'sys-defaults': 'openai' },
        modelProviders: {
          'sys-defaults': [
            {
              id: 'gpt-x',
              baseUrl,
              name: 'Defaults Vision',
              visionOnly: true,
            },
          ],
        },
      }),
      'utf8',
    );

    const status = await createWorkspaceProvidersStatusProvider({ env: {} })(
      workspace,
      false,
    );
    const models = status.providers
      .filter((entry) => entry.authType === 'openai')
      .flatMap((entry) => entry.models)
      .filter((entry) => entry.baseModelId === 'gpt-x');
    expect(models).toHaveLength(1);
    expect(models[0]).toMatchObject({
      name: 'Defaults Vision',
      purpose: 'vision',
    });
    expect(models[0]).not.toHaveProperty('configurationKey');
    // The writable configuration list the UI also receives only sees the
    // shadowed user chat entry, so the provider row must carry the effective
    // purpose or the purpose guard fails open.
    expect(
      listModelConfigurations(
        loadSettings(workspace, { skipLoadEnvironment: true }),
      ).filter((config) => config.modelId === 'gpt-x'),
    ).toEqual([expect.objectContaining({ purpose: 'chat', scope: 'user' })]);
  });

  it('reports the registry-resolved purpose when a System provider overrides the writable provider', async () => {
    const baseUrl = 'https://api.example/v1';
    await writeUserSettings({
      $version: 4,
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'gpt-x' },
      modelProviders: {
        openai: [{ id: 'gpt-x', baseUrl, name: 'User Chat' }],
      },
    });
    await fs.writeFile(
      process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH']!,
      JSON.stringify({
        $version: 4,
        modelProviders: {
          openai: [
            {
              id: 'gpt-x',
              baseUrl,
              name: 'System Vision',
              visionOnly: true,
            },
          ],
        },
      }),
      'utf8',
    );

    const status = await createWorkspaceProvidersStatusProvider({ env: {} })(
      workspace,
      false,
    );
    const models = status.providers
      .filter((entry) => entry.authType === 'openai')
      .flatMap((entry) => entry.models)
      .filter((entry) => entry.baseModelId === 'gpt-x');
    expect(models).toHaveLength(1);
    expect(models[0]).toMatchObject({
      name: 'System Vision',
      purpose: 'vision',
    });
    expect(models[0]).not.toHaveProperty('configurationKey');
    expect(
      listModelConfigurations(
        loadSettings(workspace, { skipLoadEnvironment: true }),
      ).filter((config) => config.modelId === 'gpt-x'),
    ).toEqual([]);
  });

  async function writeUserSettings(settings: Record<string, unknown>) {
    await fs.writeFile(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify(settings),
      'utf8',
    );
  }
});

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}
