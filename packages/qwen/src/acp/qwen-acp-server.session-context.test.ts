/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ForkSessionRequest,
  LoadSessionRequest,
  NewSessionRequest,
  ResumeSessionRequest,
} from '@agentclientprotocol/sdk';
import {
  CHILD_NOTIFICATIONS,
  SERVE_STATUS_EXT_METHODS,
} from '@qwen-code/acp-protocol/child/methods.js';
import { AcpServer, type AcpModelAdapter } from '@qwen-code/cli/acp';
import type { Config, Model } from '@qwen-code/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  disposeCreatedQwenAcpServers,
  setupQwenAcpServer,
} from './qwen-acp-server.test-helpers.js';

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
            contextLimit: 128_000,
            authType: 'qwencloud-token-plan',
            baseModelId: 'deepseek-v4.1-flash-1017',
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
    const { server, live, manager, sessionUpdate } = setupQwenAcpServer();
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

  it('normalizes uppercase sessionId on loadSession and tolerates requireConfig failure', async () => {
    const { server, live, manager } = setupQwenAcpServer();
    const config = createFakeConfig({ permissionMode: 'acceptEdits' });
    live.add(ID);
    manager['get'] = (id: string) =>
      id === ID ? { requireConfig: () => config } : undefined;
    vi.spyOn(AcpServer.prototype, 'loadSession').mockResolvedValue({
      modes: {
        currentModeId: 'acceptEdits',
        availableModes: [{ id: 'acceptEdits', name: 'Accept Edits' }],
      },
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
    expect(fallback.modes).toMatchObject({ currentModeId: 'acceptEdits' });
  });
});
