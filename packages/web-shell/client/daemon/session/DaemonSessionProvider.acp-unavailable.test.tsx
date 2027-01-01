/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, useContext, type ContextType } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonEvent,
  DaemonSessionContextStatus,
} from '@qwen-code/sdk/daemon';
import { McpAppGeneratedUiOwnerContext } from '../../mcpAppHostContext.js';
import {
  DaemonSessionProvider,
  useDaemonActions,
  useDaemonConnection,
  type DaemonConnectionState,
  type DaemonSessionActions,
} from './DaemonSessionProvider.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function createEventQueue() {
  const buffered: DaemonEvent[] = [];
  let waiting: Deferred<IteratorResult<DaemonEvent>> | undefined;
  let closed = false;
  return {
    push(event: DaemonEvent) {
      if (closed) return;
      if (waiting) {
        const w = waiting;
        waiting = undefined;
        w.resolve({ value: event, done: false });
      } else {
        buffered.push(event);
      }
    },
    end() {
      closed = true;
      if (waiting) {
        const w = waiting;
        waiting = undefined;
        w.resolve({ value: undefined, done: true });
      }
    },
    async *iterate(opts?: { signal?: AbortSignal }) {
      opts?.signal?.addEventListener('abort', () => this.end(), { once: true });
      yield {
        v: 1,
        id: 1,
        type: 'replay_complete',
        data: { replayedCount: 0 },
      } as DaemonEvent;
      while (true) {
        if (buffered.length > 0) {
          yield buffered.shift()!;
          continue;
        }
        if (closed || opts?.signal?.aborted) return;
        waiting = createDeferred<IteratorResult<DaemonEvent>>();
        const next = await waiting.promise;
        if (next.done) return;
        yield next.value;
      }
    },
  };
}

function reasoningConfigOptions(currentValue: string) {
  return [
    {
      id: 'reasoning_effort',
      currentValue,
      options: [
        { value: 'none' },
        { value: 'low' },
        { value: 'medium' },
        { value: 'xhigh' },
      ],
      _meta: {
        'qwenCode/reasoning': { defaultEffort: 'xhigh' },
      },
    },
  ];
}

function workflowAndReasoningConfigOptions(effort: string) {
  return [
    ...reasoningConfigOptions(effort),
    {
      id: 'workflow_mode',
      type: 'select',
      currentValue: 'on',
      options: [{ value: 'on' }, { value: 'off' }],
      _meta: {
        'qwen.workflowMode': { available: true, effective: true },
      },
    },
  ];
}

function workspaceProvidersWithoutAuthType() {
  return {
    v: 1,
    workspaceCwd: '/mock-workspace',
    initialized: true,
    current: { modelId: 'qwen3.8-max' },
    providers: [
      {
        kind: 'model_provider',
        status: 'ok',
        authType: 'qwen-oauth',
        current: true,
        models: [
          {
            modelId: 'qwen3.8-max',
            baseModelId: 'qwen3.8-max',
            name: 'Qwen 3.8 Max',
            isCurrent: true,
            isRuntime: false,
            configOptions: reasoningConfigOptions('xhigh'),
          },
        ],
      },
    ],
  };
}

const sdkMocks = vi.hoisted(() => {
  const load = vi.fn();
  const resume = vi.fn();
  const createOrAttach = vi.fn();
  const capabilities = vi.fn();
  const brand = vi.fn();
  const workspaceProviders = vi.fn();
  const reloadModelProviders = vi.fn();
  const workspaceSkills = vi.fn();
  const workspaceConfigSkills = vi.fn();
  const workspaceRuntimeSkills = vi.fn();
  const workspaceMcp = vi.fn();
  const workspaceGit = vi.fn();
  const listWorkspaceSessions = vi.fn();
  const workspaceByCwd = vi.fn();
  const getPendingPrompts = vi.fn();
  const getSessionTranscriptPage = vi.fn();

  class MockDaemonClient {
    capabilities = capabilities;
    brand = brand;
    workspaceProviders = workspaceProviders;
    workspaceSkills = workspaceSkills;
    workspaceConfigSkills = workspaceConfigSkills;
    workspaceRuntimeSkills = workspaceRuntimeSkills;
    workspaceMcp = workspaceMcp;
    workspaceGit = workspaceGit;
    listWorkspaceSessions = listWorkspaceSessions;
    workspaceByCwd = workspaceByCwd;
    getPendingPrompts = getPendingPrompts;
    getSessionTranscriptPage = getSessionTranscriptPage;
    dispose = vi.fn();
  }

  class MockDaemonSessionClient {
    static load = load;
    static resume = resume;
    static createOrAttach = createOrAttach;
  }

  return {
    load,
    resume,
    createOrAttach,
    capabilities,
    brand,
    workspaceProviders,
    reloadModelProviders,
    workspaceByCwd,
    MockDaemonClient,
    MockDaemonSessionClient,
    reset() {
      load.mockReset();
      resume.mockReset();
      createOrAttach.mockReset();
      capabilities.mockReset().mockResolvedValue({
        workspaceCwd: '/mock-workspace',
        features: [],
      });
      brand.mockReset().mockResolvedValue({});
      workspaceProviders
        .mockReset()
        .mockResolvedValue(workspaceProvidersWithoutAuthType());
      reloadModelProviders.mockReset().mockResolvedValue({ status: 'applied' });
      workspaceSkills.mockReset().mockResolvedValue({
        v: 1,
        initialized: true,
        skills: [],
      });
      workspaceConfigSkills.mockReset().mockResolvedValue({
        v: 1,
        initialized: true,
        skills: [],
      });
      workspaceRuntimeSkills.mockReset().mockResolvedValue({
        v: 1,
        initialized: true,
        skills: [],
      });
      workspaceMcp.mockReset().mockResolvedValue({ v: 1, servers: [] });
      workspaceGit.mockReset().mockResolvedValue({ v: 2, branch: 'main' });
      listWorkspaceSessions.mockReset().mockResolvedValue([]);
      getPendingPrompts.mockReset().mockResolvedValue({ prompts: [] });
      getSessionTranscriptPage.mockReset().mockResolvedValue({
        v: 1,
        sessionId: 'session-1',
        events: [],
        hasMore: false,
      });
      workspaceByCwd.mockReset().mockImplementation(() => ({
        workspaceProviders,
        reloadModelProviders,
        workspaceSkills,
        workspaceConfigSkills,
        workspaceRuntimeSkills,
        workspaceMcp,
        workspaceGit,
        listSessions: listWorkspaceSessions,
      }));
    },
  };
});

vi.mock('@qwen-code/sdk/daemon', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@qwen-code/sdk/daemon')>();
  return {
    ...actual,
    DaemonClient: sdkMocks.MockDaemonClient,
    DaemonSessionClient: sdkMocks.MockDaemonSessionClient,
  };
});

async function flushPromises() {
  for (let i = 0; i < 12; i += 1) {
    await Promise.resolve();
  }
}

describe('DaemonSessionProvider ACP -32601 unavailable event refreshes', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  let queue: ReturnType<typeof createEventQueue> | null = null;

  beforeEach(() => {
    sdkMocks.reset();
    queue = createEventQueue();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
  });

  afterEach(() => {
    queue?.end();
    if (root) {
      act(() => {
        root?.unmount();
      });
    }
    container?.remove();
    root = null;
    container = null;
    queue = null;
    vi.unstubAllGlobals();
  });

  async function mountProvider(
    contextImpl: () => Promise<DaemonSessionContextStatus>,
  ) {
    const sdk = await vi.importActual<typeof import('@qwen-code/sdk/daemon')>(
      '@qwen-code/sdk/daemon',
    );
    const context = vi.fn(contextImpl);
    const loadSession = async (client: unknown, sessionId: string) => {
      Object.assign(client as Record<string, unknown>, {
        sessionContext: context,
      });
      const reader = new sdk.DaemonSessionClient({
        client: client as InstanceType<typeof sdk.DaemonClient>,
        session: {
          sessionId,
          workspaceCwd: '/mock-workspace',
          clientId: 'client-1',
          generatedUi: { version: 1, enabled: true },
        },
      });
      return {
        sessionId,
        workspaceCwd: '/mock-workspace',
        clientId: 'client-1',
        lastEventId: 0,
        setLastEventId: vi.fn(),
        eventEpoch: 'epoch-1',
        state: {},
        replaySnapshot: { compactedReplay: [], liveJournal: [] },
        session: reader.session,
        client,
        events: (opts?: { signal?: AbortSignal }) => queue!.iterate(opts),
        context: vi.fn(async () => reader.context()),
        subscribeGeneratedUiRevocation:
          reader.subscribeGeneratedUiRevocation.bind(reader),
        supportedCommands: vi.fn(async () => ({
          v: 1 as const,
          sessionId,
          availableCommands: [],
          availableSkills: [],
        })),
        goal: vi.fn(async () => ({
          snapshot: { v: 2 as const, activity: 'idle' as const, goal: null },
        })),
        getTranscriptPage: vi.fn(async () => ({ events: [], hasMore: false })),
        getTurnIndexPage: vi.fn(async () => ({
          v: 1,
          sessionId,
          snapshot: 'snap-1',
          entries: [],
          hasMore: false,
        })),
        detach: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
      };
    };
    sdkMocks.load.mockImplementation(loadSession);
    sdkMocks.resume.mockImplementation(loadSession);
    sdkMocks.createOrAttach.mockImplementation(loadSession);

    let connection: DaemonConnectionState | undefined;
    let actions: DaemonSessionActions | undefined;
    let owner: ContextType<typeof McpAppGeneratedUiOwnerContext> = null;
    function Probe() {
      connection = useDaemonConnection();
      actions = useDaemonActions();
      owner = useContext(McpAppGeneratedUiOwnerContext);
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          token="token-a"
          sessionId="session-1"
          workspaceCwd="/mock-workspace"
          autoConnect
          autoReconnect={false}
        >
          <Probe />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });
    expect(connection?.status).toBe('connected');
    return {
      context,
      getConnection: () => connection!,
      getActions: () => actions!,
      getOwner: () => owner,
    };
  }

  it('preserves live reasoning, workflow mode, and recovery on settings_reloaded when context is unavailable while still invalidating policy', async () => {
    let contextResponse: DaemonSessionContextStatus = {
      v: 1,
      sessionId: 'session-1',
      workspaceCwd: '/mock-workspace',
      state: {
        _meta: {
          generatedUi: { version: 1, enabled: true, reason: 'initial' },
        },
        configOptions: [],
      },
      recovery: {
        canContinue: true,
        reason: 'interrupted_prompt',
      },
    };
    const { context, getConnection, getOwner } = await mountProvider(
      async () => contextResponse,
    );

    await act(async () => {
      queue!.push({
        v: 1,
        id: 2,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'config_option_update',
            configOptions: workflowAndReasoningConfigOptions('medium'),
          },
        },
      });
      await flushPromises();
    });

    expect(getConnection().reasoning?.effort).toBe('medium');
    expect(getConnection().workflowModeStatus).toBe('ready');
    expect(getConnection().workflowMode?.effective).toBe(true);
    const capturedOwner = getOwner()!.source.captureOwner();
    expect(capturedOwner.isCurrent()).toBe(true);

    contextResponse = {
      v: 1,
      sessionId: 'session-1',
      workspaceCwd: '/mock-workspace',
      state: { configOptions: [] },
      unavailable: true,
    };
    const callsBefore = context.mock.calls.length;

    await act(async () => {
      queue!.push({ v: 1, id: 3, type: 'settings_reloaded', data: {} });
      await flushPromises();
    });

    expect(context.mock.calls.length).toBeGreaterThan(callsBefore);
    expect(capturedOwner.isCurrent()).toBe(false);
    expect(getConnection().reasoning?.effort).toBe('medium');
    expect(getConnection().workflowModeStatus).toBe('ready');
    expect(getConnection().workflowMode?.effective).toBe(true);
    expect(getConnection().context?.recovery?.canContinue).toBe(true);

    // A genuine (non-unavailable) empty configOptions response still clears config.
    contextResponse = {
      v: 1,
      sessionId: 'session-1',
      workspaceCwd: '/mock-workspace',
      state: { configOptions: [] },
    };
    await act(async () => {
      queue!.push({ v: 1, id: 4, type: 'settings_reloaded', data: {} });
      await flushPromises();
    });
    expect(getConnection().reasoning).toBeUndefined();
    expect(getConnection().workflowModeStatus).toBe('unsupported');
  });

  it('preserves current model, catalog, and reasoning on model.preferences event when context is unavailable', async () => {
    let unavailable = false;
    const { context, getConnection } = await mountProvider(async () =>
      unavailable
        ? {
            v: 1,
            sessionId: 'session-1',
            workspaceCwd: '/mock-workspace',
            state: { configOptions: [] },
            unavailable: true,
          }
        : {
            v: 1,
            sessionId: 'session-1',
            workspaceCwd: '/mock-workspace',
            state: {
              models: {
                currentModelId: 'qwen3.8-max',
                availableModels: [
                  {
                    modelId: 'qwen3.8-max',
                    baseModelId: 'qwen3.8-max',
                    name: 'Qwen 3.8 Max',
                    contextLimit: 131_072,
                  },
                ],
              },
              configOptions: reasoningConfigOptions('xhigh'),
            },
          },
    );

    expect(getConnection().currentModel).toBe('qwen3.8-max');
    expect(getConnection().models).toHaveLength(1);
    expect(getConnection().reasoning?.effort).toBe('xhigh');

    unavailable = true;
    const callsBefore = context.mock.calls.length;

    await act(async () => {
      queue!.push({
        v: 1,
        id: 2,
        type: 'settings_changed',
        data: { key: 'model.preferences', scope: 'workspace', value: [] },
      });
      await flushPromises();
    });

    expect(context.mock.calls.length).toBeGreaterThan(callsBefore);
    expect(getConnection().currentModel).toBe('qwen3.8-max');
    expect(getConnection().models).toHaveLength(1);
    expect(getConnection().models?.[0]?.id).toBe('qwen3.8-max');
    expect(getConnection().reasoning?.effort).toBe('xhigh');
  });

  it('replaces provider-backed model choices on model picker reload when context is unavailable', async () => {
    const initialProviders = {
      ...workspaceProvidersWithoutAuthType(),
      current: { modelId: 'qwen3.8-max', authType: 'qwen-oauth' },
      providers: [
        {
          kind: 'model_provider',
          status: 'ok',
          authType: 'qwen-oauth',
          current: true,
          models: [
            {
              modelId: 'qwen3.8-max',
              baseModelId: 'qwen3.8-max',
              name: 'Qwen 3.8 Max',
              isCurrent: true,
              isRuntime: false,
              configOptions: reasoningConfigOptions('xhigh'),
            },
            {
              modelId: 'old-alt',
              baseModelId: 'old-alt',
              name: 'Old Alt',
              isCurrent: false,
              isRuntime: false,
            },
          ],
        },
      ],
    };
    const reloadedProviders = {
      ...initialProviders,
      providers: [
        {
          ...initialProviders.providers[0],
          models: [
            initialProviders.providers[0].models[0],
            {
              modelId: 'new-alt',
              baseModelId: 'new-alt',
              name: 'New Alt',
              isCurrent: false,
              isRuntime: false,
            },
          ],
        },
      ],
    };
    sdkMocks.workspaceProviders.mockResolvedValue(initialProviders);

    const { getConnection, getActions } = await mountProvider(async () => ({
      v: 1,
      sessionId: 'session-1',
      workspaceCwd: '/mock-workspace',
      state: { configOptions: [] },
      unavailable: true,
    }));

    await act(async () => {
      queue!.push({
        v: 1,
        id: 2,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'config_option_update',
            configOptions: reasoningConfigOptions('medium'),
          },
        },
      });
      await flushPromises();
    });

    expect(getConnection().models?.map((m) => m.id)).toEqual([
      'qwen3.8-max',
      'old-alt',
    ]);
    expect(getConnection().currentModel).toBe('qwen3.8-max');
    expect(getConnection().reasoning?.effort).toBe('medium');

    sdkMocks.workspaceProviders.mockResolvedValue(reloadedProviders);

    await act(async () => {
      await getActions().refreshModels();
      await flushPromises();
    });

    expect(sdkMocks.reloadModelProviders).toHaveBeenCalledTimes(1);
    expect(getConnection().providers).toBe(reloadedProviders);
    expect(getConnection().models?.map((m) => m.id)).toEqual([
      'qwen3.8-max',
      'new-alt',
    ]);
    expect(getConnection().currentModel).toBe('qwen3.8-max');
    expect(getConnection().reasoning?.effort).toBe('medium');
  });
});
