/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mockConnectionState } from './__tests__/acp-agent-mocks.js';
import {
  mockConfig,
  bootAcpAgent,
  makeSessionSettings,
  mockArgv,
  capturedAgentFactory,
  type AgentLike,
  setupSessionMocks,
  lastSessionMock,
  setMockConfig,
} from './__tests__/acp-agent-fixture.js';
import { describe, it, assert, expect, vi } from 'vitest';
import { runAcpAgent } from './acpAgent.js';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';
import { AuthType, type Config } from '@qwen-code/qwen-code-core';
import type {
  SetSessionConfigOptionResponse,
  NewSessionResponse,
} from '@agentclientprotocol/sdk';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import { SERVE_STATUS_EXT_METHODS } from '@qwen-code/acp-bridge/status';

describe('QwenAgent MCP SSE/HTTP support', () => {
  it.each([
    ['samplingParams', false],
    ['extra_body', false],
    ['extra_body', true],
  ] as const)(
    'projects final DeepSeek %s.model capabilities in live workspace status (auxiliary only: %s)',
    async (source, fastOnly) => {
      const baseUrl = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
      setMockConfig({
        ...mockConfig,
        getTargetDir: vi.fn(() => '/work/status'),
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getModel: vi.fn(() => 'deepseek-v4.1-flash-1017'),
        getActiveRuntimeModelSnapshot: vi.fn(() => undefined),
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'deepseek-v4.1-flash-1017',
            label: 'Flash',
            authType: AuthType.USE_OPENAI,
            baseUrl,
          },
          {
            id: 'deepseek-v4-pro',
            label: 'Pro',
            fastOnly,
            authType: AuthType.USE_OPENAI,
            baseUrl,
          },
        ]),
        getResolvedModelConfig: vi.fn((_auth: AuthType, id: string) => ({
          baseUrl,
          generationConfig:
            id === 'deepseek-v4.1-flash-1017'
              ? { [source]: { model: 'deepseek-v4-pro' } }
              : {},
          capabilities: {
            reasoning: {
              thinking: true,
              disableField: 'enable_thinking',
              efforts: [id === 'deepseek-v4-pro' ? 'max' : 'low'],
              defaultEffort: id === 'deepseek-v4-pro' ? 'max' : 'low',
            },
          },
        })),
      } as unknown as Config);
      const { agent, agentPromise } = await bootAcpAgent();
      try {
        const status = await agent.extMethod(
          SERVE_STATUS_EXT_METHODS.workspaceProviders,
          {},
        );
        expect(status).toMatchObject({
          providers: [
            {
              models: [
                {
                  baseModelId: 'deepseek-v4.1-flash-1017',
                  configOptions: [
                    {
                      currentValue: 'max',
                      options: [{ value: 'none' }, { value: 'max' }],
                    },
                  ],
                },
                ...(!fastOnly
                  ? [
                      {
                        baseModelId: 'deepseek-v4-pro',
                        configOptions: [
                          {
                            currentValue: 'max',
                            options: [{ value: 'none' }, { value: 'max' }],
                          },
                        ],
                      },
                    ]
                  : []),
              ],
            },
          ],
        });
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('projects DeepSeek route defaults in the live workspace provider status', async () => {
    const endpoints = [
      'https://api.deepseek.com/v1',
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
    ];
    setMockConfig({
      ...mockConfig,
      getTargetDir: vi.fn(() => '/work/status'),
      getAuthType: vi.fn(() => AuthType.USE_OPENAI),
      getModel: vi.fn(() => 'deepseek-v4-pro'),
      getCurrentModelRegistryBaseUrl: vi.fn(() => endpoints[0]),
      getActiveRuntimeModelSnapshot: vi.fn(() => undefined),
      getAllConfiguredModels: vi.fn(() =>
        endpoints.map((baseUrl) => ({
          id: 'deepseek-v4-pro',
          label: baseUrl,
          authType: AuthType.USE_OPENAI,
          baseUrl,
          registryBaseUrl: baseUrl,
        })),
      ),
      getResolvedModelConfig: vi.fn(
        (_auth: AuthType, _id: string, baseUrl?: string) => ({
          baseUrl,
          generationConfig:
            baseUrl === endpoints[0]
              ? { reasoning: { effort: 'low' } }
              : { extra_body: { reasoning: { effort: 'max' } } },
        }),
      ),
    } as unknown as Config);
    const { agent, agentPromise } = await bootAcpAgent();
    try {
      const status = await agent.extMethod(
        SERVE_STATUS_EXT_METHODS.workspaceProviders,
        {},
      );
      expect(status['errors']).toBeUndefined();
      const models = (
        status['providers'] as Array<{
          models: Array<{ modelId: string; configOptions?: unknown[] }>;
        }>
      ).flatMap((provider) => provider.models);
      expect(models).toHaveLength(2);
      expect(
        models.every((model) => model.modelId.startsWith('qwen-route:v1:')),
      ).toBe(true);
      expect(models[0]?.configOptions).toMatchObject([{ currentValue: 'low' }]);
      expect(models[1]?.configOptions).toMatchObject([{ currentValue: 'max' }]);
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('projects reasoning preview only for stable non-runtime qwen3.8-max', async () => {
    setMockConfig({
      ...mockConfig,
      getTargetDir: vi.fn().mockReturnValue('/work/status'),
      getAuthType: vi.fn().mockReturnValue('qwen'),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue(undefined),
      getModel: vi.fn().mockReturnValue('qwen3.8-max'),
      getResolvedModelConfig: vi.fn((authType: string, modelId: string) =>
        authType === 'qwen' && modelId === 'qwen3.8-max'
          ? { generationConfig: { thinkingMandatory: true } }
          : undefined,
      ),
      getAllConfiguredModels: vi.fn().mockReturnValue([
        {
          id: 'qwen3.8-max',
          label: 'Qwen 3.8 Max',
          authType: 'qwen',
        },
        {
          id: 'qwen3.8-max-preview',
          label: 'Qwen 3.8 Max Preview',
          authType: 'qwen',
        },
        {
          id: 'qwen3.8-max',
          label: 'Qwen 3.8 Max Route One',
          authType: 'openai',
          baseUrl: 'https://one.example/v1',
        },
        {
          id: 'qwen3.8-max',
          label: 'Qwen 3.8 Max Route Two',
          authType: 'openai',
          baseUrl: 'https://two.example/v1',
        },
        {
          id: 'qwen3.8-max',
          runtimeSnapshotId: 'runtime-qwen3.8-max',
          label: 'Runtime Qwen 3.8 Max',
          authType: 'qwen',
          isRuntimeModel: true,
        },
      ]),
    } as unknown as Config);

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    const status = await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.workspaceProviders,
      {},
    );
    const models = (
      status['providers'] as Array<{
        models: Array<{
          modelId: string;
          baseModelId: string;
          isRuntime: boolean;
          configOptions?: unknown[];
        }>;
      }>
    ).flatMap((provider) => provider.models);
    const stable = models.find(
      (model) =>
        model.baseModelId === 'qwen3.8-max' && model.isRuntime === false,
    );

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
    const routes = models.filter((model) =>
      model.modelId.startsWith('qwen-route:v1:'),
    );
    expect(routes).toHaveLength(2);
    // The tiered stable family keeps its manifest controls on opaque routes.
    for (const route of routes) {
      expect(route.configOptions).toMatchObject([
        {
          id: 'reasoning_effort',
          currentValue: 'xhigh',
          options: [
            { value: 'none' },
            { value: 'low' },
            { value: 'medium' },
            { value: 'xhigh' },
          ],
        },
      ]);
    }
    expect(
      models
        .filter((model) => model !== stable && !routes.includes(model))
        .every((model) => model.configOptions === undefined),
    ).toBe(true);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('keeps healthy model previews when another live reasoning declaration is invalid, ignoring bootstrap snapshots', async () => {
    const models = ['healthy', 'broken'].map((id) => ({
      id,
      label: id,
      authType: AuthType.USE_OPENAI,
      baseUrl: `https://${id}.example/v1`,
      capabilities: {
        reasoning:
          id === 'healthy'
            ? {
                profile: 'openai-effort',
                efforts: ['low', 'medium'],
                defaultEffort: 'medium',
              }
            : { profile: 'invalid-profile' },
      },
    }));
    setMockConfig({
      ...mockConfig,
      getTargetDir: vi.fn(() => '/work/status'),
      getAuthType: vi.fn(() => AuthType.USE_OPENAI),
      getActiveRuntimeModelSnapshot: vi.fn(() => undefined),
      getModel: vi.fn(() => 'healthy'),
      getAllConfiguredModels: vi.fn(() => models),
      getContentGeneratorConfig: vi.fn(() => ({
        model: 'healthy',
        authType: AuthType.USE_OPENAI,
        reasoningSnapshot: [],
      })),
      getResolvedModelConfig: vi.fn((_auth: string, id: string) => ({
        baseUrl: `https://${id}.example/v1`,
        generationConfig: {},
      })),
    } as unknown as Config);
    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;
    try {
      const status = await agent.extMethod(
        SERVE_STATUS_EXT_METHODS.workspaceProviders,
        {},
      );
      expect(status['errors']).toBeUndefined();
      expect(status).toMatchObject({
        providers: [
          {
            models: [
              {
                baseModelId: 'healthy',
                configOptions: [{ currentValue: 'medium' }],
              },
              { baseModelId: 'broken' },
            ],
          },
        ],
      });
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('uses the target provider raw override for cold reasoning preview', async () => {
    setMockConfig({
      ...mockConfig,
      getTargetDir: vi.fn(() => '/work/status'),
      getActiveRuntimeModelSnapshot: vi.fn(() => undefined),
      getAuthType: vi.fn(() => AuthType.USE_OPENAI),
      getModel: vi.fn(() => 'qwen3.8-max'),
      getAllConfiguredModels: vi.fn(() => [
        { id: 'gpt-5.5', label: 'GPT 5.5', authType: AuthType.USE_OPENAI },
      ]),
      getResolvedModelConfig: vi.fn((authType: string, modelId: string) =>
        authType === AuthType.USE_OPENAI && modelId === 'gpt-5.5'
          ? {
              baseUrl: 'https://api.openai.com/v1',
              generationConfig: {
                extra_body: { reasoning: { effort: 'high' } },
              },
            }
          : undefined,
      ),
    } as unknown as Config);
    const settings = makeSessionSettings({
      model: {
        reasoningEffort: 'none',
        generationConfig: { extra_body: { reasoning_effort: 'none' } },
      },
    });
    vi.mocked(loadSettings).mockReturnValue(settings);
    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings({ model: { reasoningEffort: 'high' } }),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;
    try {
      const status = await agent.extMethod(
        SERVE_STATUS_EXT_METHODS.workspaceProviders,
        {},
      );
      expect(status['errors']).toBeUndefined();
      expect(status).toMatchObject({
        providers: [
          {
            models: [
              {
                modelId: 'gpt-5.5(openai)',
                configOptions: [
                  {
                    id: 'reasoning_effort',
                    currentValue: 'none',
                    _meta: {
                      'qwenCode/reasoning': { enableValue: 'default' },
                    },
                  },
                ],
              },
            ],
          },
        ],
      });
      expect(settings.merged.model?.reasoningEffort).toBe('none');
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('session model selectors filter fastOnly and voiceOnly models', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    Object.assign(innerConfig, {
      getModel: vi.fn().mockReturnValue('main-model'),
      getAuthType: vi.fn().mockReturnValue('api-key'),
      getAllConfiguredModels: vi.fn().mockReturnValue([
        {
          id: 'main-model',
          label: 'Main Model',
          authType: 'api-key',
          contextWindowSize: 1_000_000,
          modalities: { image: true, video: true, pdf: false },
          baseUrl: 'https://user:secret@models.example/v1',
          envKey: 'MODEL_API_KEY',
        },
        {
          id: 'fast-model',
          label: 'Fast Model',
          authType: 'api-key',
          fastOnly: true,
        },
        {
          id: 'voice-model',
          label: 'Voice Model',
          authType: 'api-key',
          voiceOnly: true,
        },
      ]),
    });

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    const session = (await agent.newSession({
      cwd: '/tmp',
      mcpServers: [],
    })) as {
      models: { availableModels: Array<{ modelId: string }> };
      configOptions: Array<{
        id: string;
        options: Array<{ value: string }>;
      }>;
    };
    const context = (await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionContext,
      { sessionId },
    )) as {
      state: { models: { availableModels: Array<{ modelId: string }> } };
    };

    expect(
      session.models.availableModels.map((model) => model.modelId),
    ).toEqual(['main-model(api-key)']);
    expect(
      session.configOptions
        .find((option) => option.id === 'model')
        ?.options.map((option) => option.value),
    ).toEqual(['main-model(api-key)']);
    expect(
      context.state.models.availableModels.map((model) => model.modelId),
    ).toEqual(['main-model(api-key)']);
    for (const models of [
      session.models.availableModels,
      context.state.models.availableModels,
    ]) {
      expect(models[0]).toMatchObject({
        _meta: {
          contextLimit: 1_000_000,
          authType: 'api-key',
          baseModelId: 'main-model',
          modalities: { image: true, video: true, pdf: false },
          baseUrl: 'https://models.example/v1',
          envKey: 'MODEL_API_KEY',
          isRuntime: false,
        },
      });
      expect(JSON.stringify(models)).not.toContain('secret');
    }

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects boolean values for select options', async () => {
    const sessionId = 'boolean-config';
    await setupSessionMocks(sessionId);
    const { agent, agentPromise } = await bootAcpAgent();
    try {
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      await expect(
        agent.setSessionConfigOption({
          sessionId,
          configId: 'model',
          type: 'boolean',
          value: true,
        }),
      ).rejects.toThrow('Expected a select option');
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it.each([false, true])(
    'advertises Workflow mode independently of reasoning support (%s)',
    async (available) => {
      const sessionId = 'workflow-mode-options';
      const innerConfig = await setupSessionMocks(sessionId);
      innerConfig.getModel = vi.fn(() => 'ordinary-model');
      innerConfig.getContentGeneratorConfig.mockReturnValue(undefined);
      innerConfig.isWorkflowModeSupported = vi.fn(() => true);
      innerConfig.getWorkflowMode = vi.fn(() => ({
        requested: true,
        available,
        effective: available,
        ...(!available ? { reason: 'workflow_unavailable' } : {}),
      }));
      const { agent, agentPromise } = await bootAcpAgent();
      try {
        const result = (await agent.newSession({
          cwd: '/tmp',
          mcpServers: [],
        })) as NewSessionResponse;
        expect(
          result.configOptions?.find((option) => option.id === 'workflow_mode'),
        ).toMatchObject({
          currentValue: 'on',
          _meta: { 'qwen.workflowMode': { available, effective: available } },
        });
        expect(
          result.configOptions?.find(
            (option) => option.id === 'reasoning_effort',
          ),
        ).toBeUndefined();
        await expect(
          agent.setSessionConfigOption({
            sessionId,
            configId: 'workflow_mode',
            value: 'true',
          }),
        ).rejects.toThrow('on or off');
        await expect(
          agent.setSessionConfigOption({
            sessionId,
            configId: 'workflow_mode',
            value: 'on',
            _meta: { 'qwenCode/persistModelReasoningPreference': true },
          }),
        ).rejects.toThrow('Workflow mode always persists to the session');
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each([
    ['gpt-5.4', 'none', ['none', 'low', 'medium', 'high', 'xhigh']],
    ['gpt-5.3-codex', 'medium', ['low', 'medium', 'high', 'xhigh']],
  ] as const)(
    'advertises the %s reasoning default in an active session',
    async (model, currentValue, values) => {
      const sessionId = 'gpt-reasoning-session';
      const innerConfig = await setupSessionMocks(sessionId);
      innerConfig.getModel = vi.fn(() => model);
      innerConfig.getReasoningEffort = vi.fn(() => undefined);
      const generation = innerConfig.getContentGeneratorConfig();
      generation.model = model;
      generation.reasoning = undefined;
      const { agent, agentPromise } = await bootAcpAgent();
      try {
        const session = (await agent.newSession({
          cwd: '/tmp',
          mcpServers: [],
        })) as NewSessionResponse;
        const option = session.configOptions?.find(
          (candidate) => candidate.id === 'reasoning_effort',
        );
        assert(option?.type === 'select');
        expect(option.currentValue).toBe(currentValue);
        expect(
          option.options.map((choice) =>
            'value' in choice ? choice.value : undefined,
          ),
        ).toEqual(values);
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each([
    ['gpt-5.4', 'xhigh'],
    ['gpt-5-pro', 'high'],
  ] as const)('applies a supported GPT effort for %s', async (model, value) => {
    const sessionId = 'gpt-success-session';
    const innerConfig = await setupSessionMocks(sessionId);
    innerConfig.getModel = vi.fn(() => model);
    const generation = innerConfig.getContentGeneratorConfig();
    Object.assign(generation, { model, reasoning: undefined });
    innerConfig.getReasoningEffort = vi.fn(() =>
      generation.reasoning ? generation.reasoning.effort : undefined,
    );
    const { agent, agentPromise } = await bootAcpAgent();
    try {
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      const result = (await agent.setSessionConfigOption({
        sessionId,
        configId: 'reasoning_effort',
        value,
      })) as SetSessionConfigOptionResponse;
      expect(
        result.configOptions.find((option) => option.id === 'reasoning_effort')
          ?.currentValue,
      ).toBe(value);
      expect(generation.reasoning).toEqual({ effort: value });
      expect(innerConfig.setReasoningEffort).not.toHaveBeenCalled();
      if (model === 'gpt-5-pro') {
        await expect(
          agent.setSessionConfigOption({
            sessionId,
            configId: 'reasoning_effort',
            value: 'medium',
          }),
        ).rejects.toThrow('Unknown reasoning effort: medium');
        expect(generation.reasoning).toEqual({ effort: 'high' });
      }
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it.each(['extra_body', 'samplingParams'] as const)(
    'reports the mandatory GPT default when %s none discards the configured tier',
    async (source) => {
      const sessionId = 'gpt-mandatory-override-session';
      const innerConfig = await setupSessionMocks(sessionId);
      innerConfig.getModel = vi.fn(() => 'gpt-6-astra');
      const generation = innerConfig.getContentGeneratorConfig();
      Object.assign(generation, {
        model: 'gpt-6-astra',
        reasoning: { effort: 'high' },
        [source]: { reasoning_effort: 'none' },
      });
      innerConfig.getReasoningEffort = vi.fn(() =>
        generation.reasoning ? generation.reasoning.effort : undefined,
      );
      const { agent, agentPromise } = await bootAcpAgent();
      try {
        const session = (await agent.newSession({
          cwd: '/tmp',
          mcpServers: [],
        })) as NewSessionResponse;
        expect(
          session.configOptions?.find(
            (option) => option.id === 'reasoning_effort',
          )?.currentValue,
        ).toBe('medium');
        await expect(
          agent.setSessionConfigOption({
            sessionId,
            configId: 'reasoning_effort',
            value: 'xhigh',
          }),
        ).rejects.toThrow('Reasoning selection was not applied: xhigh');
        expect(generation.reasoning).toEqual({ effort: 'high' });
        expect(generation[source]).toEqual({ reasoning_effort: 'none' });
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each([
    [
      { model: 'gpt-5.5', samplingParams: { reasoning_effort: 'none' } },
      'none',
    ],
    [
      { model: 'gpt-5.5', extra_body: { reasoning: { enabled: false } } },
      'medium',
    ],
    [{ model: 'gpt-5.5', samplingParams: { reasoning: null } }, 'medium'],
    [{ model: 'gpt-5.5', extra_body: { reasoning: null } }, 'medium'],
    [
      { model: 'gpt-5.5', samplingParams: { reasoning: { effort: 'none' } } },
      'medium',
    ],
    [{ model: 'gpt-5.5', extra_body: { reasoning: false } }, 'medium'],
    [
      {
        baseUrl: 'https://openrouter.ai/api/v1',
        extra_body: { reasoning: { enabled: false } },
      },
      'none',
    ],
    [
      {
        baseUrl: 'https://openrouter.ai/api/v1',
        extra_body: { reasoning: { effort: 'high' } },
      },
      'high',
    ],
    [{ samplingParams: { reasoning_effort: null } }, 'none'],
    [{ samplingParams: { reasoning: {} } }, 'none'],
    [
      { reasoning: { effort: 'high' }, samplingParams: { reasoning: {} } },
      'none',
    ],
    [
      { reasoning: { effort: 'high' }, extra_body: { reasoning: null } },
      'none',
    ],
    [{ extra_body: { reasoning: { exclude: true } } }, 'none'],
    [{ extra_body: { reasoning: { enabled: true } } }, 'none'],
    [{ extra_body: { reasoning: { max_tokens: 1024 } } }, 'none'],
    [
      {
        samplingParams: { reasoning_effort: 'none' },
        extra_body: { reasoning: { effort: 'high' } },
      },
      'none',
    ],
    [{ samplingParams: { reasoning_effort: 'high' } }, 'high'],
    [{ extra_body: { reasoning_effort: 'high' } }, 'high'],
    [{ samplingParams: { reasoning: { effort: 'high' } } }, 'none'],
    [{ extra_body: { reasoning: { effort: 'high' } } }, 'none'],
    [{ samplingParams: { reasoning_effort: 'none' } }, 'none'],
    [{ extra_body: { reasoning: { enabled: false } } }, 'none'],
    [
      {
        samplingParams: { reasoning_effort: 'none' },
        extra_body: { reasoning_effort: 'high' },
      },
      'high',
    ],
    [{ reasoning: false, extra_body: { reasoning_effort: 'high' } }, 'none'],
  ] as const)(
    'reports the GPT raw override enabled state for %j',
    async (overrides, expected) => {
      const innerConfig = await setupSessionMocks('gpt-raw-reasoning-session');
      innerConfig.getModel = vi.fn(() =>
        'model' in overrides ? overrides.model : 'gpt-5.4',
      );
      innerConfig.getReasoningEffort = vi.fn(() => undefined);
      const generation = innerConfig.getContentGeneratorConfig();
      Object.assign(
        generation,
        {
          model: 'gpt-5.4',
          reasoning: undefined,
          samplingParams: undefined,
          extra_body: undefined,
        },
        overrides,
      );
      const { agent, agentPromise } = await bootAcpAgent();
      try {
        const session = (await agent.newSession({
          cwd: '/tmp',
          mcpServers: [],
        })) as NewSessionResponse;
        expect(
          session.configOptions?.find(
            (option) => option.id === 'reasoning_effort',
          )?.currentValue,
        ).toBe(expected);
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each([{ reasoning_effort: 'none' }, { reasoning: { enabled: false } }])(
    'rejects and rolls back a GPT selection blocked by %j',
    async (extra_body) => {
      const sessionId = 'gpt-disabled-override-session';
      const innerConfig = await setupSessionMocks(sessionId);
      innerConfig.getModel = vi.fn(() => 'gpt-5.5');
      const generation = innerConfig.getContentGeneratorConfig();
      Object.assign(generation, {
        model: 'gpt-5.5',
        reasoning: undefined,
        extra_body,
      });
      innerConfig.getReasoningEffort = vi.fn(() =>
        generation.reasoning ? generation.reasoning.effort : undefined,
      );
      const { agent, agentPromise } = await bootAcpAgent();
      try {
        await agent.newSession({ cwd: '/tmp', mcpServers: [] });
        await expect(
          agent.setSessionConfigOption({
            sessionId,
            configId: 'reasoning_effort',
            value: 'high',
          }),
        ).rejects.toThrow('Reasoning selection was not applied: high');
        expect(generation.reasoning).toBeUndefined();
        expect(generation.extra_body).toEqual(extra_body);
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each(
    (['extra_body', 'samplingParams'] as const).flatMap((layer) => [
      {
        layer,
        model: 'gpt-5.5',
        baseUrl: 'https://api.openai.com/v1',
        raw: { reasoning_effort: 'none' },
      },
      {
        layer,
        model: 'gpt-5.5',
        baseUrl: 'https://openrouter.ai/api/v1',
        raw: { reasoning: { enabled: false } },
      },
      {
        layer,
        model: 'gpt-5.4',
        baseUrl: 'https://api.openai.com/v1',
        raw: { reasoning: null },
      },
      {
        layer,
        model: 'gpt-5.5',
        baseUrl: 'https://api.openai.com/v1',
        raw: { reasoning: { effort: 'high' } },
        disabledDefault: true,
      },
    ]),
  )(
    'does not offer a reset as enable when $layer restores disabled thinking ($model, $baseUrl)',
    async (testCase) => {
      const { layer, model, baseUrl, raw } = testCase;
      const disabledDefault = 'disabledDefault' in testCase;
      const sessionId = 'gpt-raw-disable-switch';
      const innerConfig = await setupSessionMocks(sessionId);
      innerConfig.getModel = vi.fn(() => model);
      if (disabledDefault) {
        Object.assign(innerConfig, {
          getAuthType: vi.fn(() => AuthType.USE_OPENAI),
          getResolvedModelConfig: vi.fn(() => ({
            generationConfig: { reasoning: false },
            capabilities: {},
          })),
        });
      }
      const generation = innerConfig.getContentGeneratorConfig();
      Object.assign(generation, {
        model,
        baseUrl,
        reasoning: disabledDefault ? false : { effort: 'high' },
        [layer]: raw,
      });
      innerConfig.getReasoningEffort = vi.fn(() =>
        generation.reasoning ? generation.reasoning.effort : undefined,
      );
      const { agent, agentPromise } = await bootAcpAgent();
      try {
        const session = (await agent.newSession({
          cwd: '/tmp',
          mcpServers: [],
        })) as NewSessionResponse;
        let options = session.configOptions;
        for (const off of [false, true]) {
          if (off) {
            options = (
              (await agent.setSessionConfigOption({
                sessionId,
                configId: 'reasoning_effort',
                value: 'none',
              })) as SetSessionConfigOptionResponse
            ).configOptions;
          }
          const option = options?.find(
            (option) => option.id === 'reasoning_effort',
          );
          expect(option?.currentValue).toBe('none');
          const metadata = option?._meta?.['qwenCode/reasoning'];
          expect(metadata).toMatchObject({ defaultEffort: 'medium' });
          expect(metadata).not.toHaveProperty('enableValue');
          expect(metadata).toMatchObject({ canEnable: false });
          await expect(
            agent.setSessionConfigOption({
              sessionId,
              configId: 'reasoning_effort',
              value: 'medium',
              _meta: { 'qwenCode/persistReasoningSelection': true },
            }),
          ).rejects.toThrow('Reasoning selection was not applied: medium');
          expect(generation.reasoning).toEqual(
            off || disabledDefault ? false : { effort: 'high' },
          );
          expect(generation[layer]).toEqual(raw);
          expect(
            lastSessionMock?.persistReasoningSelection,
          ).not.toHaveBeenCalled();
        }
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each([
    {
      thinking: true,
      efforts: ['low', 'high'],
      disableField: 'reasoning_effort',
    },
    { thinking: true, toggleOnly: true, disableField: 'reasoning_effort' },
  ] as const)(
    'disables ON for a raw disable with configured capabilities %j',
    async (reasoning) => {
      const sessionId = 'gpt-configured-off';
      const innerConfig = await setupSessionMocks(sessionId);
      innerConfig.getModel = vi.fn(() => 'gpt-5.5');
      Object.assign(innerConfig, {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getResolvedModelConfig: vi.fn(() => ({
          generationConfig: {},
          capabilities: { reasoning },
        })),
      });
      const generation = innerConfig.getContentGeneratorConfig();
      Object.assign(generation, {
        model: 'gpt-5.5',
        reasoning: { effort: 'high' },
        extra_body: { reasoning_effort: 'none' },
      });
      const { agent, agentPromise } = await bootAcpAgent();
      try {
        const response = (await agent.newSession({
          cwd: '/tmp',
          mcpServers: [],
        })) as NewSessionResponse;
        const option = response.configOptions?.find(
          (option) => option.id === 'reasoning_effort',
        );
        expect(option?.currentValue).toBe('none');
        expect(option?._meta?.['qwenCode/reasoning']).toMatchObject({
          canEnable: false,
        });
        expect(option?._meta?.['qwenCode/reasoning']).not.toHaveProperty(
          'defaultEffort',
        );
        expect(
          lastSessionMock?.persistReasoningSelection,
        ).not.toHaveBeenCalled();
        const reset = (await agent.setSessionConfigOption({
          sessionId,
          configId: 'reasoning_effort',
          value: 'default',
          _meta: { 'qwenCode/persistReasoningSelection': true },
        })) as SetSessionConfigOptionResponse;
        expect(
          reset.configOptions.find(
            (option) => option.id === 'reasoning_effort',
          ),
        ).toMatchObject({
          currentValue: 'none',
          _meta: { 'qwenCode/reasoning': { canEnable: false } },
        });
        expect(lastSessionMock?.persistReasoningSelection).toHaveBeenCalledWith(
          'default',
        );
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each([false, undefined] as const)(
    'uses the session default %s after another workspace changes the agent settings cache',
    async (sessionDefault) => {
      const sessionId = 'gpt-session-default';
      const innerConfig = await setupSessionMocks(sessionId);
      innerConfig.getModel = vi.fn(() => 'gpt-5.5');
      Object.assign(innerConfig, {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getResolvedModelConfig: vi.fn(() => undefined),
      });
      vi.mocked(loadSettings).mockReturnValue(
        makeSessionSettings({
          mcpServers: {},
          model: { generationConfig: { reasoning: sessionDefault } },
        }),
      );
      const generation = innerConfig.getContentGeneratorConfig();
      Object.assign(generation, {
        model: 'gpt-5.5',
        reasoning: false,
        extra_body: { reasoning: { effort: 'high' } },
      });
      innerConfig.getReasoningEffort = vi.fn(() =>
        generation.reasoning ? generation.reasoning.effort : undefined,
      );
      // The daemon root IS workspace-b, so the second session legitimately
      // repoints the process-global cache while the first stays foreign.
      mockConfig.getTargetDir = vi.fn().mockReturnValue('/work/workspace-b');
      const { agent, agentPromise } = await bootAcpAgent();
      try {
        await agent.newSession({ cwd: '/work/workspace-a', mcpServers: [] });
        const firstSession = lastSessionMock!;
        await setupSessionMocks('other-workspace');
        vi.mocked(loadSettings).mockReturnValue(
          makeSessionSettings({
            mcpServers: {},
            model: {
              generationConfig: {
                reasoning: sessionDefault === false ? undefined : false,
              },
            },
          }),
        );
        await agent.newSession({ cwd: '/work/workspace-b', mcpServers: [] });
        // Pin the premise: the cache really was repointed by that session.
        const cachedGeneration = (
          (agent as unknown as { settings: LoadedSettings }).settings.merged
            .model as { generationConfig?: { reasoning?: unknown } } | undefined
        )?.generationConfig;
        expect(cachedGeneration?.reasoning).toBe(
          sessionDefault === false ? undefined : false,
        );
        const off = (await agent.setSessionConfigOption({
          sessionId,
          configId: 'reasoning_effort',
          value: 'none',
        })) as SetSessionConfigOptionResponse;
        const metadata = off.configOptions.find(
          (option) => option.id === 'reasoning_effort',
        )?._meta?.['qwenCode/reasoning'] as {
          enableValue?: string;
          defaultEffort: string;
        };
        expect(metadata.enableValue).toBe(
          sessionDefault === false ? undefined : 'default',
        );
        const enable = agent.setSessionConfigOption({
          sessionId,
          configId: 'reasoning_effort',
          value: metadata.enableValue ?? metadata.defaultEffort,
          _meta: { 'qwenCode/persistReasoningSelection': true },
        });
        if (sessionDefault === false) {
          await expect(enable).rejects.toThrow(
            'Reasoning selection was not applied: medium',
          );
          expect(generation.reasoning).toBe(false);
          expect(firstSession.persistReasoningSelection).not.toHaveBeenCalled();
        } else {
          await expect(enable).resolves.toMatchObject({
            configOptions: expect.arrayContaining([
              expect.objectContaining({
                id: 'reasoning_effort',
                currentValue: 'medium',
              }),
            ]),
          });
          expect(generation.reasoning).toBeUndefined();
          expect(firstSession.persistReasoningSelection).toHaveBeenCalledWith(
            'default',
          );
        }
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each([
    ['extra_body', { effort: 'high' }],
    ['samplingParams', { effort: 'high' }],
    ['extra_body', { enabled: false }],
    ['samplingParams', { enabled: false }],
  ] as const)(
    'restores the GPT raw default through switch metadata after off (%s, %j)',
    async (layer, reasoning) => {
      const sessionId = 'gpt-opaque-override-session';
      const innerConfig = await setupSessionMocks(sessionId);
      innerConfig.getModel = vi.fn(() => 'gpt-5.5');
      const generation = innerConfig.getContentGeneratorConfig();
      Object.assign(generation, {
        model: 'gpt-5.5',
        reasoning: undefined,
        [layer]: { reasoning },
      });
      innerConfig.getReasoningEffort = vi.fn(() =>
        generation.reasoning ? generation.reasoning.effort : undefined,
      );
      const { agent, agentPromise } = await bootAcpAgent();
      try {
        await agent.newSession({ cwd: '/tmp', mcpServers: [] });
        const off = (await agent.setSessionConfigOption({
          sessionId,
          configId: 'reasoning_effort',
          value: 'none',
        })) as SetSessionConfigOptionResponse;
        const option = off.configOptions.find(
          (option) => option.id === 'reasoning_effort',
        );
        expect(option?.currentValue).toBe('none');
        expect(option?._meta?.['qwenCode/reasoning']).toMatchObject({
          enableValue: 'default',
        });
        expect(generation.reasoning).toBe(false);
        await expect(
          agent.setSessionConfigOption({
            sessionId,
            configId: 'reasoning_effort',
            value: 'medium',
            _meta: { 'qwenCode/persistReasoningSelection': true },
          }),
        ).rejects.toThrow('Reasoning selection was not applied: medium');
        expect(generation.reasoning).toBe(false);
        expect(
          lastSessionMock?.persistReasoningSelection,
        ).not.toHaveBeenCalled();
        const on = (await agent.setSessionConfigOption({
          sessionId,
          configId: 'reasoning_effort',
          value: 'default',
        })) as SetSessionConfigOptionResponse;
        expect(
          on.configOptions.find((option) => option.id === 'reasoning_effort')
            ?.currentValue,
        ).toBe('medium');
        expect(generation.reasoning).toBeUndefined();
        expect(generation[layer]).toEqual({ reasoning });
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each([
    [
      'native sampling flat',
      { samplingParams: { reasoning_effort: 'high' } },
      'high',
      false,
    ],
    [
      'native extra flat',
      { extra_body: { reasoning_effort: 'high' } },
      'high',
      false,
    ],
    [
      'OpenRouter sampling flat',
      {
        baseUrl: 'https://openrouter.ai/api/v1',
        samplingParams: { reasoning_effort: 'high' },
      },
      'high',
      false,
    ],
    [
      'OpenRouter extra flat',
      {
        baseUrl: 'https://openrouter.ai/api/v1',
        extra_body: { reasoning_effort: 'high' },
      },
      'low',
      true,
    ],
    ...(['samplingParams', 'extra_body'] as const).flatMap(
      (layer) =>
        [
          [
            layer + ' OpenRouter effort',
            {
              baseUrl: 'https://openrouter.ai/api/v1',
              [layer]: { reasoning: { effort: 'high' } },
            },
            'high',
            false,
          ],
          [
            layer + ' OpenRouter enabled',
            {
              baseUrl: 'https://openrouter.ai/api/v1',
              [layer]: { reasoning: { enabled: true } },
            },
            'medium',
            false,
          ],
          [
            layer + ' OpenRouter budget',
            {
              baseUrl: 'https://openrouter.ai/api/v1',
              [layer]: { reasoning: { max_tokens: 1024 } },
            },
            'medium',
            false,
          ],
        ] as const,
    ),
  ] as const)(
    'confirms only applied tiers with %s',
    async (_name, overrides, currentValue, allowed) => {
      const sessionId = 'gpt-raw-confirmation';
      const innerConfig = await setupSessionMocks(sessionId);
      innerConfig.getModel = vi.fn(() => 'gpt-5.5');
      const generation = innerConfig.getContentGeneratorConfig();
      Object.assign(generation, {
        model: 'gpt-5.5',
        reasoning: { effort: 'low' },
        ...overrides,
      });
      innerConfig.getReasoningEffort = vi.fn(() =>
        generation.reasoning ? generation.reasoning.effort : undefined,
      );
      const { agent, agentPromise } = await bootAcpAgent();
      try {
        const session = (await agent.newSession({
          cwd: '/tmp',
          mcpServers: [],
        })) as NewSessionResponse;
        expect(
          session.configOptions?.find(
            (option) => option.id === 'reasoning_effort',
          )?.currentValue,
        ).toBe(currentValue);
        const selection = agent.setSessionConfigOption({
          sessionId,
          configId: 'reasoning_effort',
          value: 'xhigh',
          _meta: { 'qwenCode/persistReasoningSelection': true },
        });
        if (allowed) {
          await expect(selection).resolves.toMatchObject({
            _meta: { 'qwenCode/reasoningSelectionPersisted': true },
          });
          expect(generation.reasoning).toEqual({ effort: 'xhigh' });
          expect(
            lastSessionMock?.persistReasoningSelection,
          ).toHaveBeenCalledWith('xhigh');
        } else {
          await expect(selection).rejects.toThrow(
            'Reasoning selection was not applied: xhigh',
          );
          expect(generation.reasoning).toEqual({ effort: 'low' });
          expect(
            lastSessionMock?.persistReasoningSelection,
          ).not.toHaveBeenCalled();
        }
        expect(generation).toMatchObject(overrides);
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each(['samplingParams', 'extra_body'] as const)(
    'rejects Low and confirms Max for final DeepSeek %s.model in an ACP session',
    async (source) => {
      const sessionId = 'deepseek-static-model';
      const innerConfig = await setupSessionMocks(sessionId);
      const generation = innerConfig.getContentGeneratorConfig();
      Object.assign(generation, {
        model: 'deepseek-v4.1-flash-1017',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        reasoning: { effort: 'low' },
        [source]: { model: 'deepseek-v4-pro' },
      });
      innerConfig.getModel = vi.fn(() => generation.model);
      innerConfig.getAuthType = vi.fn(() => AuthType.USE_OPENAI);
      innerConfig.getReasoningEffort = vi.fn(() =>
        generation.reasoning ? generation.reasoning.effort : undefined,
      );
      const { agent, agentPromise } = await bootAcpAgent();
      try {
        const response = (await agent.newSession({
          cwd: '/tmp',
          mcpServers: [],
        })) as NewSessionResponse;
        expect(
          response.configOptions?.find(
            (option) => option.id === 'reasoning_effort',
          ),
        ).toMatchObject({
          currentValue: 'high',
          options: [{ value: 'none' }, { value: 'high' }, { value: 'max' }],
        });
        await expect(
          agent.setSessionConfigOption({
            sessionId,
            configId: 'reasoning_effort',
            value: 'low',
          }),
        ).rejects.toThrow('Unknown reasoning effort: low');
        const selected = (await agent.setSessionConfigOption({
          sessionId,
          configId: 'reasoning_effort',
          value: 'max',
        })) as {
          configOptions: NonNullable<NewSessionResponse['configOptions']>;
        };
        expect(
          selected.configOptions.find(
            (option) => option.id === 'reasoning_effort',
          )?.currentValue,
        ).toBe('max');
        expect(generation.reasoning).toEqual({ effort: 'max' });
        expect(generation[source]).toEqual({ model: 'deepseek-v4-pro' });
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('keeps a declared Qwen capability on duplicate-endpoint routes in an ACP session', async () => {
    const sessionId = 'qwen4-declared-routes';
    const maasA =
      'https://llm-a.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
    const maasB =
      'https://llm-b.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
    const innerConfig = await setupSessionMocks(sessionId);
    const generation = innerConfig.getContentGeneratorConfig();
    Object.assign(generation, {
      model: 'qwen4-plus',
      authType: AuthType.USE_OPENAI,
      baseUrl: maasA,
    });
    innerConfig.getModel = vi.fn(() => generation.model);
    innerConfig.getAuthType = vi.fn(() => AuthType.USE_OPENAI);
    innerConfig.getCurrentModelRegistryBaseUrl = vi.fn().mockReturnValue(maasA);
    innerConfig.getAllConfiguredModels = vi.fn().mockReturnValue([
      {
        id: 'qwen4-plus',
        label: 'Qwen4 A',
        authType: AuthType.USE_OPENAI,
        baseUrl: maasA,
        registryBaseUrl: maasA,
      },
      {
        id: 'qwen4-plus',
        label: 'Qwen4 B',
        authType: AuthType.USE_OPENAI,
        baseUrl: maasB,
        registryBaseUrl: maasB,
      },
    ]);
    Object.assign(innerConfig, {
      getResolvedModelConfig: vi.fn(() => ({
        baseUrl: maasA,
        generationConfig: {},
        capabilities: {
          reasoning: {
            thinking: true,
            efforts: ['high'],
            defaultEffort: 'high',
            canDisable: false,
            disableField: 'reasoning_effort',
          },
        },
      })),
    });
    const { agent, agentPromise } = await bootAcpAgent();
    try {
      const response = (await agent.newSession({
        cwd: '/tmp',
        mcpServers: [],
      })) as NewSessionResponse;
      // The duplicate endpoints make the selected route opaque; the declared
      // high-only, non-disableable capability must survive the routing rather
      // than being replaced by the tiered manifest. Pin the opaque selector
      // first so the reasoning assertions provably exercise the routed branch.
      expect(
        response.configOptions?.find((entry) => entry.id === 'model')
          ?.currentValue,
      ).toMatch(/^qwen-route:v1:/);
      const option = response.configOptions?.find(
        (entry) => entry.id === 'reasoning_effort',
      );
      assert(option?.type === 'select');
      expect(option.currentValue).toBe('high');
      expect(
        option.options.flatMap((entry) =>
          'value' in entry ? [entry.value] : [],
        ),
      ).toEqual(['high']);
      await expect(
        agent.setSessionConfigOption({
          sessionId,
          configId: 'reasoning_effort',
          value: 'low',
        }),
      ).rejects.toThrow('Unknown reasoning effort: low');
      await expect(
        agent.setSessionConfigOption({
          sessionId,
          configId: 'reasoning_effort',
          value: 'none',
        }),
      ).rejects.toThrow();
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });
});
