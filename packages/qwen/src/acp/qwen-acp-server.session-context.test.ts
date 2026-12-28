/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AgentSideConnection,
  ForkSessionRequest,
  LoadSessionRequest,
  NewSessionRequest,
  ResumeSessionRequest,
  SessionNotification,
} from '@agentclientprotocol/sdk';
import {
  CHILD_NOTIFICATIONS,
  SERVE_STATUS_EXT_METHODS,
} from '@qwen-code/acp-protocol/child/methods.js';
import {
  AcpServer,
  type AcpModelAdapter,
  type AcpServerParams,
} from '@qwen-code/cli/acp';
import type { Config, Model } from '@qwen-code/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QwenAcpServer } from './qwen-acp-server.js';
import {
  createdQwenAcpServers,
  disposeCreatedQwenAcpServers,
  setupQwenAcpServer,
} from './qwen-acp-server.test-helpers.js';
import { wrapConnectionWithUpdateMeta } from './update-meta.js';

const ID = '11111111-1111-4111-8111-11111111111a';
const MODEL_KEY = 'qwencloud-token-plan/deepseek-v4.1-flash-1017';

function createFakeConfig(
  options: {
    permissionMode?: string;
    planMode?: boolean;
    model?: string;
    contextWindow?: number;
    cwd?: string;
  } = {},
) {
  const modelKey = options.model ?? MODEL_KEY;
  const contextWindow = options.contextWindow ?? 128_000;
  const model = {
    source: 'qwencloud-token-plan',
    key: modelKey,
    displayName: 'DeepSeek V4.1 Flash',
    enabled: true,
    capabilities: {
      vision: false,
      reasoning: { supported: false, supportedEfforts: [] },
      contextWindows: [],
    },
    limits: { maxContextTokens: contextWindow },
  } as unknown as Model;

  return {
    getPermissionMode: () => options.permissionMode ?? 'default',
    isPlanMode: () => options.planMode ?? false,
    getModel: () => modelKey,
    getEffectiveContextWindow: () => contextWindow,
    getWorkingDir: () => options.cwd ?? '/work/repo',
    getTargetDir: () => options.cwd ?? '/work/repo',
    getModelProviderManager: () => ({
      listModels: async () => [model],
      getModel: async (key: string) => (key === modelKey ? model : undefined),
      getModelConfig: () => undefined,
    }),
    getCustomProviderManager: () => ({
      list: async () => [],
    }),
  } as unknown as Config;
}

afterEach(async () => {
  await disposeCreatedQwenAcpServers();
  vi.restoreAllMocks();
});

describe('QwenAcpServer session context, modes, and model adapter', () => {
  it('handles qwen/status/session/context with live approval mode and model contextLimit', async () => {
    const { server, live, manager } = setupQwenAcpServer();
    const config = createFakeConfig({
      permissionMode: 'default',
      planMode: false,
    });
    live.add(ID);
    manager['requireSession'] = () => ({ requireConfig: () => config });

    const response = await server.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionContext,
      { sessionId: ID },
    );
    expect(response).toMatchObject({
      v: 1,
      sessionId: ID,
      workspaceCwd: '/work/repo',
      state: {
        modes: { currentModeId: 'default' },
        models: {
          currentModelId: MODEL_KEY,
          availableModels: [
            expect.objectContaining({
              modelId: MODEL_KEY,
              _meta: expect.objectContaining({ contextLimit: 128_000 }),
            }),
          ],
        },
      },
    });
  });

  it('overrides createModelAdapter to expose kernel models with _meta.contextLimit', async () => {
    const { server } = setupQwenAcpServer();
    const adapter = (
      server as unknown as { createModelAdapter(): AcpModelAdapter }
    ).createModelAdapter();
    const config = createFakeConfig({ contextWindow: 128_000 });
    const models = await adapter.buildAvailableModels(config);
    expect(models).toEqual({
      currentModelId: MODEL_KEY,
      availableModels: [
        {
          modelId: MODEL_KEY,
          name: 'DeepSeek V4.1 Flash',
          _meta: {
            channelKey: expect.stringMatching(/^[a-f0-9]{64}$/),
            contextLimit: 128_000,
            authType: 'openai',
            baseModelId: 'deepseek-v4.1-flash-1017',
            baseUrl: 'https://api.openai.com/v1',
            channelBaseUrlDigest: expect.stringMatching(
              /^sha256:[a-f0-9]{64}$/,
            ),
            isRuntime: false,
          },
        },
      ],
    });
  });

  it('normalizes modes and configOptions on newSession, loadSession, resumeSession, and forkSession and seeds model tracking', async () => {
    const { server, live, manager, extNotification } = setupQwenAcpServer({
      parentCapability: 'secret',
    });
    const config = createFakeConfig({
      permissionMode: 'acceptEdits',
      planMode: true,
    });
    live.add(ID);
    manager['get'] = (id: string) =>
      id === ID ? { requireConfig: () => config } : undefined;

    const harnessState = {
      modes: {
        currentModeId: 'acceptEdits',
        availableModes: [{ id: 'acceptEdits', name: 'Accept Edits' }],
      },
      models: {
        currentModelId: MODEL_KEY,
        availableModels: [{ modelId: MODEL_KEY, name: 'DeepSeek V4.1 Flash' }],
      },
      configOptions: [
        {
          type: 'select' as const,
          id: 'mode',
          name: 'Mode',
          category: 'mode' as const,
          currentValue: 'acceptEdits',
          options: [{ value: 'acceptEdits', name: 'Accept Edits' }],
        },
      ],
    };

    vi.spyOn(AcpServer.prototype, 'newSession').mockResolvedValue({
      sessionId: ID,
      ...harnessState,
    });
    vi.spyOn(AcpServer.prototype, 'loadSession').mockResolvedValue(
      harnessState,
    );
    vi.spyOn(AcpServer.prototype, 'resumeSession').mockResolvedValue(
      harnessState,
    );
    vi.spyOn(AcpServer.prototype, 'unstable_forkSession').mockResolvedValue({
      sessionId: ID,
      ...harnessState,
    });

    const created = await server.newSession({
      cwd: '/work/repo',
      mcpServers: [],
    } as NewSessionRequest);
    expect(created.modes).toMatchObject({
      currentModeId: 'plan',
      _meta: { planExecutionMode: 'auto-edit' },
    });
    expect(created.configOptions?.[0]).toMatchObject({
      id: 'mode',
      currentValue: 'plan',
    });

    const loaded = await server.loadSession({
      sessionId: ID,
      cwd: '/work/repo',
      mcpServers: [],
    } as LoadSessionRequest);
    expect(loaded.modes).toMatchObject({
      currentModeId: 'plan',
      _meta: { planExecutionMode: 'auto-edit' },
    });

    const resumed = await server.resumeSession({
      sessionId: ID,
      cwd: '/work/repo',
      mcpServers: [],
    } as ResumeSessionRequest);
    expect(resumed.modes).toMatchObject({
      currentModeId: 'plan',
      _meta: { planExecutionMode: 'auto-edit' },
    });

    const forked = await server.unstable_forkSession({
      sessionId: ID,
      cwd: '/work/repo',
      mcpServers: [],
    } as ForkSessionRequest);
    expect(forked.modes).toMatchObject({
      currentModeId: 'plan',
      _meta: { planExecutionMode: 'auto-edit' },
    });

    // Because load/resume seeded reportedModels with MODEL_KEY, the very next
    // availableModelsChanged notice with a new model emits modelUpdate.
    const onThreadEvent = (
      server as unknown as {
        onThreadEvent(id: string, event: Record<string, unknown>): void;
      }
    ).onThreadEvent.bind(server);
    onThreadEvent(ID, {
      kind: 'notice',
      notice: {
        kind: 'availableModelsChanged',
        currentModel: 'qwencloud-token-plan/qwen3.6-plus',
      },
    });
    expect(extNotification).toHaveBeenCalledWith(
      CHILD_NOTIFICATIONS.modelUpdate,
      {
        v: 1,
        sessionId: ID,
        currentModelId: 'qwencloud-token-plan/qwen3.6-plus',
      },
    );
  });

  it('accepts advertised daemon modes via setSessionMode and normalizes setSessionConfigOption responses', async () => {
    const { server, live, manager, sessionUpdate } = setupQwenAcpServer({
      parentCapability: 'secret',
    });
    let mode = 'default';
    let plan = false;
    const config = {
      ...createFakeConfig(),
      getPermissionMode: () => mode,
      isPlanMode: () => plan,
      isPlanEnabled: () => true,
      setPermissionMode: (next: string) => {
        mode = next;
      },
    } as unknown as Config;
    live.add(ID);
    manager['get'] = (id: string) =>
      id === ID ? { requireConfig: () => config } : undefined;
    manager['requireSession'] = () => ({ requireConfig: () => config });
    manager['setPlanMode'] = vi.fn(
      async (_ctx: unknown, _id: string, active: boolean) => {
        plan = active;
      },
    );
    vi.spyOn(
      server as unknown as { getCallContext(id: string): unknown },
      'getCallContext',
    ).mockReturnValue({});
    const superSetMode = vi
      .spyOn(AcpServer.prototype, 'setSessionMode')
      .mockImplementation(async (params) => {
        mode = params.modeId;
        return {};
      });

    // Non-plan daemon mode delegates to super.setSessionMode with kernel vocabulary
    // so the base class sets state.active and refreshes its cached state.
    await server.setSessionMode({ sessionId: ID, modeId: 'auto-edit' });
    expect(superSetMode).toHaveBeenCalledWith({
      sessionId: ID,
      modeId: 'acceptEdits',
    });
    expect(mode).toBe('acceptEdits');
    expect(plan).toBe(false);

    // Plan transitions use handleSessionApprovalMode and emit daemon-vocab updates.
    const planResult = await server.setSessionConfigOption({
      sessionId: ID,
      configId: 'mode',
      value: 'plan',
    });
    expect(plan).toBe(true);
    expect(sessionUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: ID,
        update: {
          sessionUpdate: 'current_mode_update',
          currentModeId: 'plan',
        },
      }),
    );
    expect(planResult.configOptions[0]).toMatchObject({
      id: 'mode',
      currentValue: 'plan',
    });

    vi.spyOn(AcpServer.prototype, 'setSessionConfigOption').mockResolvedValue({
      configOptions: [
        {
          type: 'select',
          id: 'mode',
          name: 'Mode',
          category: 'mode',
          currentValue: 'acceptEdits',
          options: [{ value: 'acceptEdits', name: 'Accept Edits' }],
        },
      ],
    });
    const normalized = await server.setSessionConfigOption({
      sessionId: ID,
      configId: 'reasoning_effort',
      value: 'high',
    });
    expect(normalized.configOptions[0]).toMatchObject({
      id: 'mode',
      currentValue: 'plan',
    });
  });

  it('normalizes uppercase sessionId on loadSession and still translates modes when requireConfig fails', async () => {
    const { server, live, manager } = setupQwenAcpServer({
      parentCapability: 'secret',
    });
    const config = createFakeConfig({ permissionMode: 'acceptEdits' });
    live.add(ID);
    manager['get'] = (id: string) =>
      id === ID ? { requireConfig: () => config } : undefined;
    vi.spyOn(AcpServer.prototype, 'loadSession').mockResolvedValue({
      modes: {
        currentModeId: 'acceptEdits',
        availableModes: [
          { id: 'acceptEdits', name: 'Accept Edits' },
          { id: 'dontAsk', name: "Don't Ask" },
        ],
      },
      configOptions: [
        {
          type: 'select',
          id: 'mode',
          name: 'Mode',
          category: 'mode',
          currentValue: 'acceptEdits',
          options: [{ value: 'acceptEdits', name: 'Accept Edits' }],
        },
      ],
    });

    const loaded = await server.loadSession({
      sessionId: ID.toUpperCase(),
      cwd: '/work/repo',
      mcpServers: [],
    } as LoadSessionRequest);
    expect(loaded.modes).toMatchObject({ currentModeId: 'auto-edit' });

    manager['get'] = () => ({
      requireConfig: () => {
        throw new Error('closing');
      },
    });
    const fallback = await server.loadSession({
      sessionId: ID,
      cwd: '/work/repo',
      mcpServers: [],
    } as LoadSessionRequest);
    expect(fallback.modes).toMatchObject({ currentModeId: 'auto-edit' });
    expect(fallback.modes?.availableModes.map((m) => m.id)).not.toContain(
      'dontAsk',
    );
    expect(fallback.configOptions?.[0]).toMatchObject({
      id: 'mode',
      currentValue: 'auto-edit',
    });

    vi.spyOn(AcpServer.prototype, 'loadSession').mockResolvedValue({
      modes: {
        currentModeId: 'dontAsk',
        availableModes: [{ id: 'dontAsk', name: "Don't Ask" }],
      },
    });
    const dontAskFallback = await server.loadSession({
      sessionId: ID,
      cwd: '/work/repo',
      mcpServers: [],
    } as LoadSessionRequest);
    expect(dontAskFallback.modes).toMatchObject({ currentModeId: 'default' });
    expect(
      dontAskFallback.modes?.availableModes.map((m) => m.id),
    ).not.toContain('dontAsk');
  });

  it('seeds reportedModels from config.getModel() verbatim so bare vs prefixed IDs do not emit a spurious modelUpdate', async () => {
    const { server, live, manager, extNotification } = setupQwenAcpServer({
      parentCapability: 'secret',
    });
    const bareModelId = 'deepseek-v4.1-flash-1017';
    const config = createFakeConfig({ model: bareModelId });
    live.add(ID);
    manager['get'] = (id: string) =>
      id === ID ? { requireConfig: () => config } : undefined;
    vi.spyOn(AcpServer.prototype, 'loadSession').mockResolvedValue({
      models: {
        currentModelId: MODEL_KEY,
        availableModels: [{ modelId: MODEL_KEY, name: 'DeepSeek V4.1 Flash' }],
      },
    });

    await server.loadSession({
      sessionId: ID,
      cwd: '/work/repo',
      mcpServers: [],
    } as LoadSessionRequest);

    const onThreadEvent = (
      server as unknown as {
        onThreadEvent(id: string, event: Record<string, unknown>): void;
      }
    ).onThreadEvent.bind(server);

    // Same bare model reported by availableModelsChanged does not trigger a spurious update.
    onThreadEvent(ID, {
      kind: 'notice',
      notice: { kind: 'availableModelsChanged', currentModel: bareModelId },
    });
    expect(extNotification).not.toHaveBeenCalledWith(
      CHILD_NOTIFICATIONS.modelUpdate,
      expect.anything(),
    );

    // An actual change still emits modelUpdate.
    onThreadEvent(ID, {
      kind: 'notice',
      notice: { kind: 'availableModelsChanged', currentModel: 'qwen3.6-plus' },
    });
    expect(extNotification).toHaveBeenCalledWith(
      CHILD_NOTIFICATIONS.modelUpdate,
      {
        v: 1,
        sessionId: ID,
        currentModelId: 'qwen3.6-plus',
      },
    );
  });

  it('falls back to response.models.currentModelId to seed reportedModels when config.getModel() is empty', async () => {
    const { server, live, manager, extNotification } = setupQwenAcpServer({
      parentCapability: 'secret',
    });
    const config = createFakeConfig({ model: '' });
    live.add(ID);
    manager['get'] = (id: string) =>
      id === ID ? { requireConfig: () => config } : undefined;
    vi.spyOn(AcpServer.prototype, 'loadSession').mockResolvedValue({
      models: {
        currentModelId: MODEL_KEY,
        availableModels: [{ modelId: MODEL_KEY, name: 'DeepSeek V4.1 Flash' }],
      },
    });

    await server.loadSession({
      sessionId: ID,
      cwd: '/work/repo',
      mcpServers: [],
    } as LoadSessionRequest);

    const onThreadEvent = (
      server as unknown as {
        onThreadEvent(id: string, event: Record<string, unknown>): void;
      }
    ).onThreadEvent.bind(server);

    onThreadEvent(ID, {
      kind: 'notice',
      notice: { kind: 'availableModelsChanged', currentModel: 'qwen3.6-plus' },
    });
    expect(extNotification).toHaveBeenCalledWith(
      CHILD_NOTIFICATIONS.modelUpdate,
      {
        v: 1,
        sessionId: ID,
        currentModelId: 'qwen3.6-plus',
      },
    );
  });

  it('wires updateMeta.setConfigReader for daemon children so proxied connection normalizes super.setSessionMode updates to plan mode', async () => {
    const rawUpdates: SessionNotification[] = [];
    const rawConnection = {
      async sessionUpdate(notification: SessionNotification) {
        rawUpdates.push(notification);
      },
      async extNotification() {},
    };
    const { connection, tracker } = wrapConnectionWithUpdateMeta(
      rawConnection as unknown as AgentSideConnection,
    );
    const config = createFakeConfig({
      permissionMode: 'acceptEdits',
      planMode: true,
    });
    const manager = {
      provideHost: vi.fn(),
      subscribe: vi.fn(() => () => {}),
      isLive: (id: string) => id === ID,
      get: (id: string) =>
        id === ID ? { requireConfig: () => config } : undefined,
      requireSession: () => ({ requireConfig: () => config }),
      close: vi.fn(async () => {}),
      shutdown: vi.fn(async () => {}),
    };
    const server = new QwenAcpServer(
      {
        argv: {},
        connection,
        manager,
        managerReady: Promise.resolve(),
      } as unknown as AcpServerParams,
      {
        parentCapability: 'secret',
        toolGuardInstalled: false,
        updateMeta: tracker,
      },
    );
    createdQwenAcpServers.push(server);

    try {
      // Simulate AcpServer emitting raw kernel-vocabulary mode updates over the
      // proxied connection while the session's Config is in plan mode.
      await connection.sessionUpdate({
        sessionId: ID,
        update: {
          sessionUpdate: 'current_mode_update',
          currentModeId: 'acceptEdits',
        },
      });
      await connection.sessionUpdate({
        sessionId: ID,
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: [
            {
              type: 'select',
              id: 'mode',
              name: 'Mode',
              category: 'mode',
              currentValue: 'acceptEdits',
              options: [{ value: 'acceptEdits', name: 'Accept Edits' }],
            },
          ],
        },
      });

      expect(rawUpdates[0]).toEqual({
        sessionId: ID,
        update: {
          sessionUpdate: 'current_mode_update',
          currentModeId: 'plan',
        },
      });
      expect(rawUpdates[1].update).toMatchObject({
        sessionUpdate: 'config_option_update',
        configOptions: [
          expect.objectContaining({
            id: 'mode',
            currentValue: 'plan',
            options: expect.arrayContaining([
              expect.objectContaining({ value: 'plan' }),
              expect.objectContaining({ value: 'auto-edit' }),
            ]),
          }),
        ],
      });
    } finally {
      tracker.dispose();
    }
  });

  it('preserves native Harness mode vocabulary (including dontAsk) for standalone ACP without parentCapability', async () => {
    const rawUpdates: SessionNotification[] = [];
    const rawConnection = {
      async sessionUpdate(notification: SessionNotification) {
        rawUpdates.push(notification);
      },
      async extNotification() {},
    };
    const { connection, tracker } = wrapConnectionWithUpdateMeta(
      rawConnection as unknown as AgentSideConnection,
    );
    const config = createFakeConfig({
      permissionMode: 'dontAsk',
      planMode: false,
    });
    const manager = {
      provideHost: vi.fn(),
      subscribe: vi.fn(() => () => {}),
      isLive: (id: string) => id === ID,
      get: (id: string) =>
        id === ID ? { requireConfig: () => config } : undefined,
      requireSession: () => ({ requireConfig: () => config }),
      close: vi.fn(async () => {}),
      shutdown: vi.fn(async () => {}),
    };
    const server = new QwenAcpServer(
      {
        argv: {},
        connection,
        manager,
        managerReady: Promise.resolve(),
      } as unknown as AcpServerParams,
      {
        parentCapability: undefined,
        toolGuardInstalled: false,
        updateMeta: tracker,
      },
    );
    createdQwenAcpServers.push(server);

    const nativeModes = {
      currentModeId: 'dontAsk',
      availableModes: [
        { id: 'default', name: 'Default' },
        { id: 'acceptEdits', name: 'Accept Edits' },
        { id: 'dontAsk', name: "Don't Ask" },
      ],
    };
    vi.spyOn(AcpServer.prototype, 'loadSession').mockResolvedValue({
      modes: nativeModes,
    });
    const superSetMode = vi
      .spyOn(AcpServer.prototype, 'setSessionMode')
      .mockResolvedValue({});

    try {
      const loaded = await server.loadSession({
        sessionId: ID,
        cwd: '/work/repo',
        mcpServers: [],
      } as LoadSessionRequest);
      expect(loaded.modes).toEqual(nativeModes);

      await server.setSessionMode({ sessionId: ID, modeId: 'dontAsk' });
      expect(superSetMode).toHaveBeenCalledWith({
        sessionId: ID,
        modeId: 'dontAsk',
      });

      await connection.sessionUpdate({
        sessionId: ID,
        update: {
          sessionUpdate: 'current_mode_update',
          currentModeId: 'dontAsk',
        },
      });
      expect(rawUpdates[0]).toEqual({
        sessionId: ID,
        update: {
          sessionUpdate: 'current_mode_update',
          currentModeId: 'dontAsk',
        },
      });
    } finally {
      tracker.dispose();
    }
  });
});
