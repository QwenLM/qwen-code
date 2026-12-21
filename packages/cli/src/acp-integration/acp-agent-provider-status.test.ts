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
  bootInitializedAcpAgent,
  mockArgv,
  capturedAgentFactory,
  type AgentLike,
  setMockConfig,
} from './__tests__/acp-agent-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import {
  QWEN_SUBSCRIPTION_TOKEN_PLACEHOLDER,
  QWEN_SUBSCRIPTION_BASE_URL,
} from '@qwen-code/qwen-code-core/qwen/oauth-config.js';
import { QwenSubscriptionSession } from '@qwen-code/qwen-code-core/qwen/subscription-session.js';
import { getModelPreferenceKey } from '@qwen-code/qwen-code-core/models/model-preferences.js';
import { runAcpAgent } from './acpAgent.js';
import { AuthType, tokenLimit, type Config } from '@qwen-code/qwen-code-core';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import { modelChannelKey } from '@qwen-code/qwen-code-core/telemetry/model-channel.js';
import {
  HOOK_PUBLIC_PROJECTION,
  IDLE_HOOK_EVENTS,
  SERVE_STATUS_EXT_METHODS,
} from '@qwen-code/acp-bridge/status';

describe('QwenAgent MCP SSE/HTTP support', () => {
  it('shows only freshly discovered subscription candidates while retaining the active saved route', async () => {
    vi.spyOn(QwenSubscriptionSession.prototype, 'isSignedIn').mockReturnValue(
      true,
    );
    const discovered = vi.fn().mockReturnValue(['remote-chat']);
    setMockConfig({
      ...mockConfig,
      getTargetDir: vi.fn().mockReturnValue('/work/status'),
      getWorkingDir: vi.fn().mockReturnValue('/work/status'),
      getAuthType: vi.fn().mockReturnValue(AuthType.QWEN_SUBSCRIPTION),
      getModel: vi.fn().mockReturnValue('saved-chat'),
      getAllConfiguredModels: vi.fn().mockReturnValue([
        {
          id: 'saved-chat',
          label: 'Saved Chat',
          authType: AuthType.QWEN_SUBSCRIPTION,
          baseUrl: QWEN_SUBSCRIPTION_BASE_URL,
          subscriptionChatModel: true,
        },
        {
          id: 'remote-chat',
          label: 'Remote Chat',
          authType: AuthType.QWEN_SUBSCRIPTION,
          baseUrl: QWEN_SUBSCRIPTION_BASE_URL,
          subscriptionChatModel: true,
        },
        {
          id: 'api-chat',
          label: 'API Chat',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://api.example/v1',
        },
      ]),
      getSubscriptionModelIds: discovered,
      getApprovalMode: vi.fn().mockReturnValue('default'),
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        authType: AuthType.QWEN_SUBSCRIPTION,
        model: 'saved-chat',
        baseUrl: QWEN_SUBSCRIPTION_BASE_URL,
      }),
    } as unknown as Config);
    const { agent, agentPromise } = await bootAcpAgent();
    const builders = agent as unknown as {
      buildAvailableModels(config: Config): {
        currentModelId: string;
        availableModels: Array<{ modelId: string }>;
      };
      buildConfigOptions(config: Config): Array<{
        id?: string;
        options?: Array<{ value: string; _meta?: Record<string, unknown> }>;
      }>;
    };
    const apiChatChannelKey = modelChannelKey(
      AuthType.USE_OPENAI,
      'api-chat',
      'https://api.example/v1',
    );
    const status = await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.workspaceProviders,
      {},
    );
    expect(status).toMatchObject({
      current: {
        authType: AuthType.QWEN_SUBSCRIPTION,
        modelId: 'saved-chat(qwen-subscription)',
      },
      providers: expect.arrayContaining([
        expect.objectContaining({
          authType: AuthType.QWEN_SUBSCRIPTION,
          current: false,
          models: [expect.objectContaining({ baseModelId: 'remote-chat' })],
        }),
        expect.objectContaining({
          authType: AuthType.USE_OPENAI,
          models: expect.arrayContaining([
            expect.objectContaining({
              modelId: 'api-chat(openai)',
              channelKey: apiChatChannelKey,
            }),
          ]),
        }),
      ]),
    });
    expect(builders.buildAvailableModels(mockConfig)).toMatchObject({
      currentModelId: 'saved-chat(qwen-subscription)',
      availableModels: [
        expect.objectContaining({ modelId: 'remote-chat(qwen-subscription)' }),
        expect.objectContaining({
          modelId: 'api-chat(openai)',
          _meta: expect.objectContaining({ channelKey: apiChatChannelKey }),
        }),
      ],
    });
    expect(
      builders
        .buildConfigOptions(mockConfig)
        .find((option) => option.id === 'model')
        ?.options?.find((option) => option.value === 'api-chat(openai)')
        ?._meta?.['channelKey'],
    ).toBe(apiChatChannelKey);
    discovered.mockReturnValue([]);
    const failed = await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.workspaceProviders,
      {},
    );
    expect(failed).toMatchObject({
      current: { modelId: 'saved-chat(qwen-subscription)' },
      providers: [expect.objectContaining({ authType: AuthType.USE_OPENAI })],
    });
    expect(builders.buildAvailableModels(mockConfig).availableModels).toEqual([
      expect.objectContaining({ modelId: 'api-chat(openai)' }),
    ]);
    setMockConfig({
      ...mockConfig,
      getChatRecordingService: vi.fn().mockReturnValue({
        getModelHistory: () => [
          { modelId: 'api-chat', authType: AuthType.USE_OPENAI },
          { modelId: 'missing', authType: AuthType.USE_OPENAI },
        ],
      }),
    } as unknown as Config);
    const withHistory = builders.buildAvailableModels(
      mockConfig,
    ) as unknown as {
      _meta?: { modelHistory?: unknown };
    };
    expect(withHistory._meta?.modelHistory).toEqual([
      { at: undefined, name: 'API Chat', id: 'api-chat(openai)' },
      { at: undefined, name: undefined, id: undefined },
    ]);
    mockConnectionState.resolve();
    await agentPromise;
  });

  it('projects the saved reasoning effort for a discovered subscription model in a trusted workspace', async () => {
    vi.spyOn(QwenSubscriptionSession.prototype, 'isSignedIn').mockReturnValue(
      true,
    );
    const modelId = 'qwen3.8-max';
    const preferenceKey = getModelPreferenceKey(
      AuthType.QWEN_SUBSCRIPTION,
      modelId,
      QWEN_SUBSCRIPTION_BASE_URL,
    );
    const settings = makeSessionSettings({
      model: {
        preferences: { [preferenceKey]: { reasoning: { effort: 'low' } } },
      },
    });
    vi.mocked(loadSettings).mockReturnValue(
      Object.assign(settings, { isTrusted: true }),
    );
    setMockConfig({
      ...mockConfig,
      getTargetDir: vi.fn().mockReturnValue('/work/status'),
      getAuthType: vi.fn().mockReturnValue(AuthType.QWEN_SUBSCRIPTION),
      getModel: vi.fn().mockReturnValue(modelId),
      getAllConfiguredModels: vi.fn().mockReturnValue([
        {
          id: modelId,
          label: 'Qwen 3.8 Max',
          authType: AuthType.QWEN_SUBSCRIPTION,
          baseUrl: QWEN_SUBSCRIPTION_BASE_URL,
          subscriptionChatModel: true,
        },
      ]),
      getSubscriptionModelIds: vi.fn().mockReturnValue([modelId]),
    } as unknown as Config);
    const { agent, agentPromise } = await bootInitializedAcpAgent(
      settings,
      'expected-capability',
    );
    const getStatus = (workspaceModelPreferences: boolean) =>
      agent.extMethod(SERVE_STATUS_EXT_METHODS.workspaceProviders, {
        workspaceModelPreferences,
      });
    const expectedPreview = (currentValue: string) => ({
      providers: [
        {
          authType: AuthType.QWEN_SUBSCRIPTION,
          models: [
            {
              baseModelId: modelId,
              configOptions: [{ id: 'reasoning_effort', currentValue }],
            },
          ],
        },
      ],
    });
    try {
      expect(await getStatus(true)).toMatchObject(expectedPreview('low'));
      expect(await getStatus(false)).toMatchObject(expectedPreview('medium'));
      Object.assign(settings, { isTrusted: false });
      expect(await getStatus(true)).toMatchObject(expectedPreview('medium'));
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('lists workspace hooks from the registry with their stored config and state, without subagent entries', async () => {
    const getAllSessionHooks = vi.fn().mockReturnValue([
      {
        hookId: 'session-hook-1',
        eventName: 'Stop',
        matcher: '',
        config: { type: 'function', id: 'goal', errorMessage: 'x' },
      },
    ]);
    setMockConfig({
      ...mockConfig,
      getTargetDir: vi.fn().mockReturnValue('/work/status'),
      getWorkingDir: vi.fn().mockReturnValue('/work/status'),
      isSafeMode: vi.fn().mockReturnValue(false),
      getBareMode: vi.fn().mockReturnValue(false),
      getSessionId: vi.fn().mockReturnValue('workspace-session'),
      getDisableAllHooks: vi.fn().mockReturnValue(false),
      isTrustedFolder: vi.fn().mockReturnValue(true),
      getHookSystem: vi.fn().mockReturnValue({
        getAllHooks: () => [
          {
            eventName: 'PreToolUse',
            source: 'user',
            matcher: 'run_shell_command',
            sequential: true,
            enabled: false,
            config: {
              type: 'command',
              command: './guard.sh',
              args: ['fixture-token-value', 'check this'],
              argsForDisplay: ['${HOOK_TOKEN}', 'check this'],
              timeout: 10,
              env: { TOKEN: 'from-settings' },
            },
          },
          {
            eventName: 'Stop',
            source: 'session',
            agentScope: 'agent-1',
            enabled: true,
            config: {
              type: 'http',
              url: 'https://hooks.example.com/agent-stop',
            },
          },
          {
            eventName: 'Stop',
            source: 'project',
            enabled: true,
            config: {
              type: 'http',
              url: 'https://hooks.example.com/stop',
              headers: { 'X-Team': 'core' },
              once: true,
            },
          },
        ],
        getSessionHooksManager: () => ({ getAllSessionHooks }),
      }),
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

    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.workspaceHooks, {
        includeHealth: true,
      }),
    ).resolves.toEqual({
      v: 1,
      workspaceCwd: '/work/status',
      initialized: true,
      disabled: false,
      hooks: [
        {
          kind: 'hook',
          eventName: 'PreToolUse',
          config: {
            type: 'command',
            command: './guard.sh',
            commandText: './guard.sh ${HOOK_TOKEN} "check this"',
            timeout: 10,
            // `env` is deliberately absent: resolved secrets stay off the wire.
          },
          hookKey: 'v1:PreToolUse:run_shell_command:befe8aea78303b11',
          publicProjection: HOOK_PUBLIC_PROJECTION,
          source: 'user',
          matcher: 'run_shell_command',
          sequential: true,
          enabled: false,
          disabledReason: 'registryDisabled',
          health: { status: 'ok' },
        },
        {
          kind: 'hook',
          eventName: 'Stop',
          config: {
            type: 'http',
            url: 'https://hooks.example.com/stop',
            // `headers` is deliberately absent: auth values stay off the wire.
            once: true,
          },
          hookKey: 'v1:Stop:*:6d73f9365ff94c09',
          publicProjection: HOOK_PUBLIC_PROJECTION,
          source: 'project',
          enabled: true,
          health: { status: 'ok' },
        },
      ],
      events: IDLE_HOOK_EVENTS,
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('returns an uninitialized skills snapshot without warming a cold cache', async () => {
    const extensionRefreshCache = vi.fn().mockResolvedValue(undefined);
    const skillRefreshCache = vi.fn().mockResolvedValue(undefined);
    const listSkills = vi.fn().mockResolvedValue([]);
    setMockConfig({
      ...mockConfig,
      getTargetDir: vi.fn().mockReturnValue('/work/status'),
      getWorkingDir: vi.fn().mockReturnValue('/work/status'),
      isSafeMode: vi.fn().mockReturnValue(false),
      getBareMode: vi.fn().mockReturnValue(false),
      getExtensionManager: vi.fn().mockReturnValue({
        refreshCache: extensionRefreshCache,
        refreshCacheIfSourcesChanged: vi.fn().mockResolvedValue(false),
      }),
      getSkillManager: vi.fn().mockReturnValue({
        refreshCache: skillRefreshCache,
        listSkills,
        getCachedSkills: vi.fn().mockReturnValue(null),
      }),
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

    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.workspaceSkills, {}),
    ).resolves.toEqual({
      v: 1,
      workspaceCwd: '/work/status',
      initialized: false,
      skills: [],
    });
    expect(extensionRefreshCache).not.toHaveBeenCalled();
    expect(skillRefreshCache).not.toHaveBeenCalled();
    expect(listSkills).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('reports an uninitialized snapshot when the config has no skill manager', async () => {
    // The daemon latches any `initialized: true` answer and then prefers it over
    // its own local enumeration, so a config that can never enumerate must not
    // claim to be initialized with an empty list.
    setMockConfig({
      ...mockConfig,
      getTargetDir: vi.fn().mockReturnValue('/work/status'),
      getWorkingDir: vi.fn().mockReturnValue('/work/status'),
      getExtensionManager: vi.fn().mockReturnValue({
        refreshCache: vi.fn().mockResolvedValue(undefined),
        refreshCacheIfSourcesChanged: vi.fn().mockResolvedValue(false),
      }),
      getSkillManager: vi.fn().mockReturnValue(undefined),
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

    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.workspaceSkills, {}),
    ).resolves.toEqual({
      v: 1,
      workspaceCwd: '/work/status',
      initialized: false,
      skills: [],
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('reports an uninitialized snapshot when catalog enumeration throws', async () => {
    // A partial build failure must not look like a valid empty catalog: the
    // daemon latches `initialized: true` and then prefers it over its own
    // enumeration, and sibling routes publish the same envelope.
    setMockConfig({
      ...mockConfig,
      getTargetDir: vi.fn().mockReturnValue('/work/status'),
      getWorkingDir: vi.fn().mockReturnValue('/work/status'),
      isSafeMode: vi.fn().mockReturnValue(false),
      getBareMode: vi.fn().mockReturnValue(false),
      getExtensionManager: vi.fn().mockReturnValue({
        refreshCache: vi.fn().mockResolvedValue(undefined),
        refreshCacheIfSourcesChanged: vi.fn().mockResolvedValue(false),
      }),
      getSkillManager: vi.fn().mockReturnValue({
        getCachedSkills: vi.fn().mockImplementation(() => {
          throw new Error('broken skill catalog');
        }),
      }),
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

    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.workspaceSkills, {}),
    ).resolves.toMatchObject({
      initialized: false,
      skills: [],
      errors: [
        { kind: 'skills', status: 'error', error: 'broken skill catalog' },
      ],
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('refreshes the skill cache when extension sources moved under a read', async () => {
    // Extensions have no watcher, so this is the only path by which an
    // extension installed outside the daemon reaches the snapshot. Extension
    // skills are derived from the extension set, so the skill cache has to
    // follow.
    const skillRefreshCache = vi.fn().mockResolvedValue(undefined);
    const refreshCacheIfSourcesChanged = vi
      .fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);
    setMockConfig({
      ...mockConfig,
      getTargetDir: vi.fn().mockReturnValue('/work/status'),
      getWorkingDir: vi.fn().mockReturnValue('/work/status'),
      isSafeMode: vi.fn().mockReturnValue(false),
      getBareMode: vi.fn().mockReturnValue(false),
      getExtensionManager: vi.fn().mockReturnValue({
        refreshCache: vi.fn().mockResolvedValue(undefined),
        refreshCacheIfSourcesChanged,
      }),
      getSkillManager: vi.fn().mockReturnValue({
        refreshCache: skillRefreshCache,
        getCachedSkills: vi.fn().mockReturnValue([]),
      }),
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

    await agent.extMethod(SERVE_STATUS_EXT_METHODS.workspaceSkills, {});
    expect(skillRefreshCache).toHaveBeenCalledOnce();

    // Sources settled — the second read must not refresh again.
    await agent.extMethod(SERVE_STATUS_EXT_METHODS.workspaceSkills, {});
    expect(refreshCacheIfSourcesChanged).toHaveBeenCalledTimes(2);
    expect(skillRefreshCache).toHaveBeenCalledOnce();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each([
    ['safe mode', { isSafeMode: true, getBareMode: false }],
    ['bare mode', { isSafeMode: false, getBareMode: true }],
  ])('does not revalidate extension sources in %s', async (_label, modes) => {
    // These modes never populate the extension cache, and the snapshot derives
    // extension skills from getExtensions() — so revalidating here would load
    // the extensions the mode exists to exclude.
    const refreshCacheIfSourcesChanged = vi.fn().mockResolvedValue(true);
    const skillRefreshCache = vi.fn().mockResolvedValue(undefined);
    setMockConfig({
      ...mockConfig,
      getTargetDir: vi.fn().mockReturnValue('/work/status'),
      getWorkingDir: vi.fn().mockReturnValue('/work/status'),
      isSafeMode: vi.fn().mockReturnValue(modes.isSafeMode),
      getBareMode: vi.fn().mockReturnValue(modes.getBareMode),
      getExtensionManager: vi.fn().mockReturnValue({
        refreshCache: vi.fn().mockResolvedValue(undefined),
        refreshCacheIfSourcesChanged,
      }),
      getSkillManager: vi.fn().mockReturnValue({
        refreshCache: skillRefreshCache,
        getCachedSkills: vi.fn().mockReturnValue([]),
      }),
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

    await agent.extMethod(SERVE_STATUS_EXT_METHODS.workspaceSkills, {});

    expect(refreshCacheIfSourcesChanged).not.toHaveBeenCalled();
    expect(skillRefreshCache).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('status ext methods return error cells when workspace snapshots fail', async () => {
    setMockConfig({
      ...mockConfig,
      getTargetDir: vi.fn().mockReturnValue('/work/status'),
      getMcpServers: vi.fn(() => {
        throw new Error('broken mcp config');
      }),
      getAuthType: vi.fn().mockReturnValue('qwen'),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue(undefined),
      getModel: vi.fn().mockReturnValue('qwen-plus'),
      getAllConfiguredModels: vi.fn(() => {
        throw new Error('broken provider config');
      }),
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

    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.workspaceMcp, {}),
    ).resolves.toMatchObject({
      v: 1,
      workspaceCwd: '/work/status',
      initialized: true,
      servers: [],
      errors: [{ kind: 'mcp', status: 'error', error: 'broken mcp config' }],
    });
    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.workspaceProviders, {}),
    ).resolves.toMatchObject({
      v: 1,
      workspaceCwd: '/work/status',
      initialized: true,
      providers: [],
      errors: [
        {
          kind: 'providers',
          status: 'error',
          error: 'broken provider config',
        },
      ],
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('extMethod qwen/status/workspace/preflight returns 6 ACP-side cells', async () => {
    setMockConfig({
      ...mockConfig,
      getTargetDir: vi.fn().mockReturnValue('/work/status'),
      getMcpServers: vi.fn().mockReturnValue({}),
      getAuthType: vi.fn().mockReturnValue('qwen'),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue(undefined),
      getModel: vi.fn().mockReturnValue('qwen-plus'),
      getModelsConfig: vi.fn().mockReturnValue({
        getGenerationConfig: vi.fn().mockReturnValue({}),
        getCurrentAuthType: vi.fn().mockReturnValue('qwen'),
        syncAfterAuthRefresh: vi.fn(),
      }),
      getSkillManager: vi.fn().mockReturnValue({
        listSkills: vi.fn().mockResolvedValue([]),
      }),
      getAllConfiguredModels: vi.fn().mockReturnValue([
        {
          id: 'qwen-plus',
          label: 'Qwen Plus',
          authType: 'qwen',
          baseUrl: 'https://api.example.com',
          isRuntimeModel: false,
        },
        {
          id: 'qwen-image-2.0',
          label: 'Qwen Image 2.0',
          authType: 'qwen',
          baseUrl: 'https://api.example.com',
          imageOnly: true,
          isRuntimeModel: false,
        },
      ]),
      getToolRegistry: vi
        .fn()
        .mockReturnValue({ getAllTools: () => [{ name: 'rg' }] }),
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

    const preflight = (await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.workspacePreflight,
      {},
    )) as { cells: Array<{ kind: string; locality: string; status: string }> };

    expect(preflight.cells.map((c) => c.kind)).toEqual([
      'auth',
      'mcp_discovery',
      'skills',
      'providers',
      'tool_registry',
      'egress',
    ]);
    for (const cell of preflight.cells) {
      expect(cell.locality).toBe('acp');
    }
    expect(preflight.cells.find((c) => c.kind === 'egress')?.status).toBe(
      'not_started',
    );
    expect(
      preflight.cells.find((c) => c.kind === 'mcp_discovery')?.status,
    ).toBe('ok');
    expect(
      preflight.cells.find((c) => c.kind === 'tool_registry')?.status,
    ).toBe('ok');
    expect(preflight.cells.find((c) => c.kind === 'providers')).toMatchObject({
      status: 'ok',
      detail: { count: 1, providers: ['qwen'] },
    });

    vi.mocked(mockConfig.getAllConfiguredModels).mockReturnValue([
      {
        id: 'qwen-image-2.0',
        label: 'Qwen Image 2.0',
        authType: AuthType.QWEN_OAUTH,
        imageOnly: true,
      },
    ]);
    const imageOnlyPreflight = (await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.workspacePreflight,
      {},
    )) as { cells: Array<{ kind: string; status: string }> };
    expect(
      imageOnlyPreflight.cells.find((c) => c.kind === 'providers')?.status,
    ).toBe('error');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('extMethod preflight surfaces SkillError as parse_error errorKind', async () => {
    const skillError = new (
      await import('@qwen-code/qwen-code-core')
    ).SkillError('bad frontmatter', 'PARSE_ERROR');
    setMockConfig({
      ...mockConfig,
      getTargetDir: vi.fn().mockReturnValue('/work/status'),
      getMcpServers: vi.fn().mockReturnValue({}),
      getAuthType: vi.fn().mockReturnValue('qwen'),
      getModel: vi.fn().mockReturnValue('qwen-plus'),
      getSkillManager: vi.fn().mockReturnValue({
        listSkills: vi.fn().mockRejectedValue(skillError),
      }),
      getAllConfiguredModels: vi.fn().mockReturnValue([]),
      getToolRegistry: vi.fn().mockReturnValue({ getAllTools: () => [] }),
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

    const preflight = (await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.workspacePreflight,
      {},
    )) as {
      cells: Array<{
        kind: string;
        status: string;
        errorKind?: string;
      }>;
    };
    const skillsCell = preflight.cells.find((c) => c.kind === 'skills');
    expect(skillsCell?.status).toBe('error');
    expect(skillsCell?.errorKind).toBe('parse_error');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('extMethod preflight returns 6 cells even when a Config getter throws synchronously', async () => {
    // Regression guard: `getSkillManager()` is invoked by `buildSkillsPreflightCell`.
    // Before the fix it ran OUTSIDE the try block, so a sync throw escaped
    // out of `buildAcpPreflightCells` → the whole envelope 500'd. The
    // wrapped variant should produce a `skills` error cell instead and
    // keep the other five cells intact.
    setMockConfig({
      ...mockConfig,
      getTargetDir: vi.fn().mockReturnValue('/work/status'),
      getMcpServers: vi.fn().mockReturnValue({}),
      getAuthType: vi.fn().mockReturnValue('qwen'),
      getModel: vi.fn().mockReturnValue('qwen-plus'),
      getModelsConfig: vi.fn().mockReturnValue({
        getGenerationConfig: vi.fn().mockReturnValue({}),
        getCurrentAuthType: vi.fn().mockReturnValue('qwen'),
        syncAfterAuthRefresh: vi.fn(),
      }),
      getSkillManager: vi.fn(() => {
        throw new Error('config getter exploded mid-eval');
      }),
      getAllConfiguredModels: vi.fn().mockReturnValue([]),
      getToolRegistry: vi.fn().mockReturnValue({ getAllTools: () => [] }),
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

    const preflight = (await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.workspacePreflight,
      {},
    )) as { cells: Array<{ kind: string; status: string; error?: string }> };

    expect(preflight.cells.map((c) => c.kind)).toEqual([
      'auth',
      'mcp_discovery',
      'skills',
      'providers',
      'tool_registry',
      'egress',
    ]);
    const skillsCell = preflight.cells.find((c) => c.kind === 'skills');
    expect(skillsCell?.status).toBe('error');
    expect(skillsCell?.error).toContain('config getter exploded');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('extMethod preflight auth cell reports ok when apiKey is in generationConfig but not in env', async () => {
    const savedEnv = process.env['OPENAI_API_KEY'];
    delete process.env['OPENAI_API_KEY'];
    try {
      setMockConfig({
        ...mockConfig,
        getTargetDir: vi.fn().mockReturnValue('/work/status'),
        getMcpServers: vi.fn().mockReturnValue({}),
        getAuthType: vi.fn().mockReturnValue('openai'),
        getModel: vi.fn().mockReturnValue('qwen3.7-max'),
        getModelsConfig: vi.fn().mockReturnValue({
          getGenerationConfig: vi
            .fn()
            .mockReturnValue({ apiKey: 'sk-settings-key' }),
          getCurrentAuthType: vi.fn().mockReturnValue('openai'),
          syncAfterAuthRefresh: vi.fn(),
        }),
        getSkillManager: vi.fn().mockReturnValue({
          listSkills: vi.fn().mockResolvedValue([]),
        }),
        getAllConfiguredModels: vi.fn().mockReturnValue([]),
        getToolRegistry: vi.fn().mockReturnValue({ getAllTools: () => [] }),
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

      const preflight = (await agent.extMethod(
        SERVE_STATUS_EXT_METHODS.workspacePreflight,
        {},
      )) as {
        cells: Array<{
          kind: string;
          status: string;
          detail?: { hasToken: boolean };
        }>;
      };

      const authCell = preflight.cells.find((c) => c.kind === 'auth');
      expect(authCell?.status).toBe('ok');
      expect(authCell?.detail?.hasToken).toBe(true);

      mockConnectionState.resolve();
      await agentPromise;
    } finally {
      if (savedEnv !== undefined) {
        process.env['OPENAI_API_KEY'] = savedEnv;
      }
    }
  });

  it('extMethod preflight auth cell reports unknown for keyless Vertex with a project', async () => {
    const savedKey = process.env['GOOGLE_API_KEY'];
    const savedProject = process.env['GOOGLE_CLOUD_PROJECT'];
    delete process.env['GOOGLE_API_KEY'];
    process.env['GOOGLE_CLOUD_PROJECT'] = 'my-project';
    try {
      setMockConfig({
        ...mockConfig,
        getTargetDir: vi.fn().mockReturnValue('/work/status'),
        getMcpServers: vi.fn().mockReturnValue({}),
        getAuthType: vi.fn().mockReturnValue('vertex-ai'),
        getModel: vi.fn().mockReturnValue('gemini-2.5-pro'),
        getModelsConfig: vi.fn().mockReturnValue({
          getGenerationConfig: vi.fn().mockReturnValue({}),
          getCurrentAuthType: vi.fn().mockReturnValue('vertex-ai'),
          syncAfterAuthRefresh: vi.fn(),
        }),
        getSkillManager: vi.fn().mockReturnValue({
          listSkills: vi.fn().mockResolvedValue([]),
        }),
        getAllConfiguredModels: vi.fn().mockReturnValue([]),
        getToolRegistry: vi.fn().mockReturnValue({ getAllTools: () => [] }),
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

      const preflight = (await agent.extMethod(
        SERVE_STATUS_EXT_METHODS.workspacePreflight,
        {},
      )) as {
        cells: Array<{
          kind: string;
          status: string;
          errorKind?: string;
          detail?: { hasToken: boolean | 'unknown' };
        }>;
      };

      const authCell = preflight.cells.find((c) => c.kind === 'auth');
      // A configured project is routing configuration, not proof that a
      // credential exists, so this must not report a confirmed token.
      expect(authCell?.status).toBe('unknown');
      expect(authCell?.detail?.hasToken).toBe('unknown');
      expect(authCell?.errorKind).toBeUndefined();

      mockConnectionState.resolve();
      await agentPromise;
    } finally {
      if (savedKey !== undefined) {
        process.env['GOOGLE_API_KEY'] = savedKey;
      }
      if (savedProject === undefined) {
        delete process.env['GOOGLE_CLOUD_PROJECT'];
      } else {
        process.env['GOOGLE_CLOUD_PROJECT'] = savedProject;
      }
    }
  });

  it('extMethod preflight auth cell reports warning when no apiKey in env or generationConfig', async () => {
    const savedEnv = process.env['OPENAI_API_KEY'];
    delete process.env['OPENAI_API_KEY'];
    try {
      setMockConfig({
        ...mockConfig,
        getTargetDir: vi.fn().mockReturnValue('/work/status'),
        getMcpServers: vi.fn().mockReturnValue({}),
        getAuthType: vi.fn().mockReturnValue('openai'),
        getModel: vi.fn().mockReturnValue('qwen3.7-max'),
        getModelsConfig: vi.fn().mockReturnValue({
          getGenerationConfig: vi.fn().mockReturnValue({}),
          getCurrentAuthType: vi.fn().mockReturnValue('openai'),
          syncAfterAuthRefresh: vi.fn(),
        }),
        getSkillManager: vi.fn().mockReturnValue({
          listSkills: vi.fn().mockResolvedValue([]),
        }),
        getAllConfiguredModels: vi.fn().mockReturnValue([]),
        getToolRegistry: vi.fn().mockReturnValue({ getAllTools: () => [] }),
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

      const preflight = (await agent.extMethod(
        SERVE_STATUS_EXT_METHODS.workspacePreflight,
        {},
      )) as {
        cells: Array<{ kind: string; status: string; error?: string }>;
      };

      const authCell = preflight.cells.find((c) => c.kind === 'auth');
      expect(authCell?.status).toBe('warning');
      expect(authCell?.error).toContain('OPENAI_API_KEY');

      mockConnectionState.resolve();
      await agentPromise;
    } finally {
      if (savedEnv !== undefined) {
        process.env['OPENAI_API_KEY'] = savedEnv;
      }
    }
  });

  it('extMethod preflight auth cell reports ok for non-env-keyed auth when apiKey is in generationConfig', async () => {
    setMockConfig({
      ...mockConfig,
      getTargetDir: vi.fn().mockReturnValue('/work/status'),
      getMcpServers: vi.fn().mockReturnValue({}),
      getAuthType: vi.fn().mockReturnValue('custom-provider'),
      getModel: vi.fn().mockReturnValue('custom-model'),
      getModelsConfig: vi.fn().mockReturnValue({
        getGenerationConfig: vi
          .fn()
          .mockReturnValue({ apiKey: 'sk-from-settings' }),
        getCurrentAuthType: vi.fn().mockReturnValue('custom-provider'),
        syncAfterAuthRefresh: vi.fn(),
      }),
      getSkillManager: vi.fn().mockReturnValue({
        listSkills: vi.fn().mockResolvedValue([]),
      }),
      getAllConfiguredModels: vi.fn().mockReturnValue([]),
      getToolRegistry: vi.fn().mockReturnValue({ getAllTools: () => [] }),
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

    const preflight = (await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.workspacePreflight,
      {},
    )) as {
      cells: Array<{
        kind: string;
        status: string;
        detail?: { hasToken: boolean | 'unknown'; envVarCandidates: string[] };
      }>;
    };

    const authCell = preflight.cells.find((c) => c.kind === 'auth');
    expect(authCell?.status).toBe('ok');
    expect(authCell?.detail?.hasToken).toBe(true);
    expect(authCell?.detail?.envVarCandidates).toEqual([]);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('extMethod preflight auth cell reports unknown for non-env-keyed auth when no apiKey anywhere', async () => {
    setMockConfig({
      ...mockConfig,
      getTargetDir: vi.fn().mockReturnValue('/work/status'),
      getMcpServers: vi.fn().mockReturnValue({}),
      getAuthType: vi.fn().mockReturnValue('custom-provider'),
      getModel: vi.fn().mockReturnValue('custom-model'),
      getModelsConfig: vi.fn().mockReturnValue({
        getGenerationConfig: vi.fn().mockReturnValue({}),
        getCurrentAuthType: vi.fn().mockReturnValue('custom-provider'),
        syncAfterAuthRefresh: vi.fn(),
      }),
      getSkillManager: vi.fn().mockReturnValue({
        listSkills: vi.fn().mockResolvedValue([]),
      }),
      getAllConfiguredModels: vi.fn().mockReturnValue([]),
      getToolRegistry: vi.fn().mockReturnValue({ getAllTools: () => [] }),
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

    const preflight = (await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.workspacePreflight,
      {},
    )) as {
      cells: Array<{
        kind: string;
        status: string;
        detail?: { hasToken: boolean | 'unknown'; envVarCandidates: string[] };
      }>;
    };

    const authCell = preflight.cells.find((c) => c.kind === 'auth');
    expect(authCell?.status).toBe('unknown');
    expect(authCell?.detail?.hasToken).toBe('unknown');
    expect(authCell?.detail?.envVarCandidates).toEqual([]);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each([
    ['qwen-oauth', 'QWEN_OAUTH_DYNAMIC_TOKEN'],
    ['qwen-subscription', QWEN_SUBSCRIPTION_TOKEN_PLACEHOLDER],
  ])(
    'extMethod preflight auth cell reports unknown for %s even with placeholder apiKey',
    async (authType, apiKey) => {
      setMockConfig({
        ...mockConfig,
        getTargetDir: vi.fn().mockReturnValue('/work/status'),
        getMcpServers: vi.fn().mockReturnValue({}),
        getAuthType: vi.fn().mockReturnValue(authType),
        getModel: vi.fn().mockReturnValue('qwen-plus'),
        getModelsConfig: vi.fn().mockReturnValue({
          getGenerationConfig: vi.fn().mockReturnValue({ apiKey }),
          getCurrentAuthType: vi.fn().mockReturnValue(authType),
          syncAfterAuthRefresh: vi.fn(),
        }),
        getSkillManager: vi.fn().mockReturnValue({
          listSkills: vi.fn().mockResolvedValue([]),
        }),
        getAllConfiguredModels: vi.fn().mockReturnValue([]),
        getToolRegistry: vi.fn().mockReturnValue({ getAllTools: () => [] }),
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

      const preflight = (await agent.extMethod(
        SERVE_STATUS_EXT_METHODS.workspacePreflight,
        {},
      )) as {
        cells: Array<{
          kind: string;
          status: string;
          detail?: { hasToken: boolean | 'unknown' };
        }>;
      };

      mockConnectionState.resolve();
      await agentPromise;

      const authCell = preflight.cells.find((c) => c.kind === 'auth');
      expect(authCell?.status).toBe('unknown');
      expect(authCell?.detail?.hasToken).toBe('unknown');
    },
  );

  it('provider status marks current only for matching models', async () => {
    setMockConfig({
      ...mockConfig,
      getTargetDir: vi.fn().mockReturnValue('/work/status'),
      getAuthType: vi.fn().mockReturnValue('qwen'),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue(undefined),
      getModel: vi.fn().mockReturnValue('missing-model'),
      getAllConfiguredModels: vi.fn().mockReturnValue([
        {
          id: 'qwen-plus',
          label: 'Qwen Plus',
          authType: 'qwen',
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

    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.workspaceProviders, {}),
    ).resolves.toMatchObject({
      current: { authType: 'qwen', modelId: 'missing-model(qwen)' },
      providers: [
        {
          authType: 'qwen',
          current: false,
          models: [
            {
              modelId: 'qwen-plus(qwen)',
              baseModelId: 'qwen-plus',
              contextLimit: 128_000,
              isCurrent: false,
            },
          ],
        },
      ],
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('provider status filters fastOnly and voiceOnly models', async () => {
    setMockConfig({
      ...mockConfig,
      getTargetDir: vi.fn().mockReturnValue('/work/status'),
      getAuthType: vi.fn().mockReturnValue('qwen'),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue(undefined),
      getModel: vi.fn().mockReturnValue('qwen-plus'),
      getAllConfiguredModels: vi.fn().mockReturnValue([
        {
          id: 'qwen-plus',
          label: 'Qwen Plus',
          authType: 'qwen',
        },
        {
          id: 'qwen-flash',
          label: 'Qwen Flash',
          authType: 'qwen',
          fastOnly: true,
        },
        {
          id: 'qwen-asr',
          label: 'Qwen ASR',
          authType: 'qwen',
          voiceOnly: true,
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

    expect(
      (status['providers'] as Array<{ models: Array<{ modelId: string }> }>)
        .flatMap((provider) => provider.models)
        .map((model) => model.modelId),
    ).toEqual(['qwen-plus(qwen)']);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('provider status stamps the registry-effective purpose on each model', async () => {
    setMockConfig({
      ...mockConfig,
      getTargetDir: vi.fn().mockReturnValue('/work/status'),
      getAuthType: vi.fn().mockReturnValue('qwen'),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue(undefined),
      getModel: vi.fn().mockReturnValue('qwen-plus'),
      getAllConfiguredModels: vi.fn().mockReturnValue([
        {
          id: 'qwen-plus',
          label: 'Qwen Plus',
          authType: 'qwen',
        },
        {
          id: 'qwen-vl',
          label: 'Qwen VL',
          authType: 'qwen',
          visionOnly: true,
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
        models: Array<{ modelId: string; purpose?: string }>;
      }>
    ).flatMap((provider) => provider.models);
    expect(models).toHaveLength(2);
    expect(models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          modelId: 'qwen-plus(qwen)',
          purpose: 'chat',
        }),
        expect.objectContaining({
          modelId: 'qwen-vl(qwen)',
          purpose: 'vision',
        }),
      ]),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('provider status uses runtime model ids for base id and token limit', async () => {
    setMockConfig({
      ...mockConfig,
      getTargetDir: vi.fn().mockReturnValue('/work/status'),
      getAuthType: vi.fn().mockReturnValue('qwen'),
      getApprovalMode: vi.fn().mockReturnValue('default'),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue({
        id: 'runtime-qwen-plus',
        authType: 'qwen',
        baseUrl: 'https://runtime.example/v1',
        apiKeyEnvKey: 'RUNTIME_KEY',
      }),
      getCurrentModelRegistryBaseUrl: vi
        .fn()
        .mockReturnValue('https://stale.example/v1'),
      getModel: vi.fn().mockReturnValue('qwen-plus'),
      getAllConfiguredModels: vi.fn().mockReturnValue([
        {
          id: 'qwen-plus',
          runtimeSnapshotId: 'runtime-qwen-plus',
          label: 'Runtime Qwen Plus',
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

    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.workspaceProviders, {}),
    ).resolves.toMatchObject({
      current: { authType: 'qwen', modelId: 'runtime-qwen-plus(qwen)' },
      providers: [
        {
          authType: 'qwen',
          current: true,
          models: [
            {
              modelId: 'runtime-qwen-plus(qwen)',
              baseModelId: 'runtime-qwen-plus',
              channelKey: modelChannelKey(
                'qwen',
                'qwen-plus',
                'https://runtime.example/v1',
                'RUNTIME_KEY',
              ),
              contextLimit: 128_000,
              isCurrent: true,
              isRuntime: true,
            },
          ],
        },
      ],
    });
    const builders = agent as unknown as {
      buildAvailableModels(config: Config): {
        availableModels: Array<{
          modelId: string;
          _meta?: Record<string, unknown>;
        }>;
      };
      buildConfigOptions(config: Config): Array<{
        id?: string;
        options?: Array<{ value: string; _meta?: Record<string, unknown> }>;
      }>;
    };
    const runtimeChannelKey = modelChannelKey(
      'qwen',
      'qwen-plus',
      'https://runtime.example/v1',
      'RUNTIME_KEY',
    );
    expect(builders.buildAvailableModels(mockConfig).availableModels).toEqual([
      expect.objectContaining({
        modelId: 'runtime-qwen-plus(qwen)',
        _meta: expect.objectContaining({ channelKey: runtimeChannelKey }),
      }),
    ]);
    expect(
      builders
        .buildConfigOptions(mockConfig)
        .find((option) => option.id === 'model')?.options,
    ).toEqual([
      expect.objectContaining({
        value: 'runtime-qwen-plus(qwen)',
        _meta: expect.objectContaining({ channelKey: runtimeChannelKey }),
      }),
    ]);
    expect(vi.mocked(tokenLimit)).toHaveBeenCalledWith(
      'runtime-qwen-plus',
      'input',
      { baseUrl: undefined },
    );
    expect(mockConfig.getCurrentModelRegistryBaseUrl).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });
});
