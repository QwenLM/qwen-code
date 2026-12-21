/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import { maybeRefreshConfigOnModelSwitch } from './session-model-sync.js';
import {
  DaemonSessionProvider,
  useDaemonActions,
  useDaemonConnection,
  type DaemonConnectionState,
  type DaemonSessionProviderProps,
} from './DaemonSessionProvider.js';

const sessionId = 'sess-model-switch';

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await Promise.resolve();
}

interface MinimalMockSession {
  sessionId: string;
  workspaceCwd: string;
  clientId: string;
  client?: unknown;
  state: Record<string, unknown>;
  eventEpoch: string;
  session: Record<string, unknown>;
  hasActivePrompt: boolean;
  historyHasMore: boolean;
  lastEventId: number | undefined;
  replaySnapshotComplete: boolean;
  replayDegraded: boolean;
  replaySnapshot: {
    compactedReplay: DaemonEvent[];
    liveJournal: DaemonEvent[];
  };
  consumeReplaySnapshot: () => {
    compactedReplay: DaemonEvent[];
    liveJournal: DaemonEvent[];
  };
  heartbeat: () => Promise<{ ok: boolean }>;
  events: (options?: {
    signal?: AbortSignal;
    onEpoch?: () => void;
  }) => AsyncGenerator<DaemonEvent>;
  setLastEventId: (id: number | undefined) => void;
  supportedCommands: () => Promise<never>;
  context: () => Promise<{
    v: 1;
    sessionId: string;
    workspaceCwd: string;
    state: Record<string, unknown>;
  }>;
  goal: () => Promise<{
    snapshot: { v: 2; goal: null; activity: 'idle' };
  }>;
  getContextUsage: () => Promise<undefined>;
  getPendingPrompts: () => Promise<{ pendingPrompts: never[] }>;
  getMidTurnMessages: () => Promise<{
    messages: never[];
    settledMessageIds: never[];
    promotedMessageIds: never[];
  }>;
  getTurnIndexPage: () => Promise<{ turns: never[]; totalTurns: number }>;
  detach: () => Promise<void>;
}

const sdkMocks = vi.hoisted(() => {
  const sessions: MinimalMockSession[] = [];
  const capabilities = vi.fn();
  const getSessionTranscriptPage = vi.fn();
  const workspaceProviders = vi.fn();

  function takeSession(client: unknown): MinimalMockSession {
    const session = sessions.shift();
    if (!session) throw new Error('No mock daemon session queued');
    session.client = client;
    return session;
  }

  class MockDaemonSessionClient {
    static createOrAttach = vi.fn(
      async (client: unknown): Promise<MinimalMockSession> =>
        takeSession(client),
    );
    static load = vi.fn(
      async (client: unknown): Promise<MinimalMockSession> =>
        takeSession(client),
    );
  }

  class MockDaemonClient {
    capabilities = capabilities;
    brand = vi.fn(async () => ({}));
    createOrAttachSession = vi.fn(() =>
      MockDaemonSessionClient.createOrAttach(this),
    );
    getSessionTranscriptPage = getSessionTranscriptPage;
    workspaceProviders = workspaceProviders;
    reloadModelProviders = vi.fn(async () => ({ status: 'applied' }));
    workspaceGit = vi.fn(async () => ({
      v: 1,
      workspaceCwd: '/mock-workspace',
      branch: 'main',
    }));
    workspaceConfigSkills = vi.fn(async () => ({ skills: [] }));
    workspaceRuntimeSkills = vi.fn(async () => ({ skills: [] }));
    ensureRuntime = vi.fn(async () => ({ ok: true }));
    runtimeStatus = vi.fn(async () => ({
      state: 'idle',
      runtimeLive: true,
      runtimeEpoch: 1,
    }));
    listWorkspaceSessions = vi.fn(async () => []);
    getPendingPrompts = vi.fn(async () => ({ pendingPrompts: [] }));
    dispose = vi.fn();
    workspaceByCwd = vi.fn(() => ({
      workspaceProviders,
      reloadModelProviders: this.reloadModelProviders,
      workspaceGit: this.workspaceGit,
      workspaceConfigSkills: this.workspaceConfigSkills,
      workspaceRuntimeSkills: this.workspaceRuntimeSkills,
      ensureRuntime: this.ensureRuntime,
      runtimeStatus: this.runtimeStatus,
    }));
  }

  return {
    sessions,
    capabilities,
    getSessionTranscriptPage,
    workspaceProviders,
    MockDaemonClient,
    MockDaemonSessionClient,
    reset() {
      sessions.length = 0;
      MockDaemonSessionClient.createOrAttach.mockClear();
      MockDaemonSessionClient.load.mockClear();
      capabilities.mockReset();
      capabilities.mockResolvedValue({
        workspaceCwd: '/mock-workspace',
        features: [],
      });
      getSessionTranscriptPage.mockReset();
      getSessionTranscriptPage.mockResolvedValue({
        v: 1,
        sessionId,
        events: [],
        hasMore: false,
      });
      workspaceProviders.mockReset();
      workspaceProviders.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        providers: [],
      });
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

function makeMockSession(
  overrides: Partial<MinimalMockSession> = {},
): MinimalMockSession {
  const session: MinimalMockSession = {
    sessionId,
    workspaceCwd: '/mock-workspace',
    clientId: 'client-local',
    state: {},
    eventEpoch: 'epoch-1',
    session: {
      sessionId,
      workspaceCwd: '/mock-workspace',
      sourceType: 'default',
    },
    hasActivePrompt: false,
    historyHasMore: false,
    lastEventId: undefined,
    replaySnapshotComplete: true,
    replayDegraded: false,
    replaySnapshot: { compactedReplay: [], liveJournal: [] },
    consumeReplaySnapshot: () => ({ compactedReplay: [], liveJournal: [] }),
    heartbeat: vi.fn(async () => ({ ok: true })),
    async *events(options = {}) {
      await new Promise<void>((resolve) =>
        options.signal?.addEventListener('abort', () => resolve(), {
          once: true,
        }),
      );
      yield* [];
    },
    setLastEventId(id) {
      session.lastEventId = id;
    },
    supportedCommands: vi.fn(async () => {
      throw new Error('commands unavailable');
    }),
    context: vi.fn(async () => ({
      v: 1 as const,
      sessionId,
      workspaceCwd: '/mock-workspace',
      state: {},
    })),
    goal: vi.fn(async () => ({
      snapshot: { v: 2 as const, goal: null, activity: 'idle' as const },
    })),
    getContextUsage: vi.fn(async () => undefined),
    getPendingPrompts: vi.fn(async () => ({ pendingPrompts: [] })),
    getMidTurnMessages: vi.fn(async () => ({
      messages: [],
      settledMessageIds: [],
      promotedMessageIds: [],
    })),
    getTurnIndexPage: vi.fn(async () => ({ turns: [], totalTurns: 0 })),
    detach: vi.fn(async () => undefined),
    ...overrides,
  };
  return session;
}

function modelContextHistory(foreign: boolean) {
  return {
    v: 1 as const,
    sessionId,
    workspaceCwd: '/mock-workspace',
    state: {
      models: {
        currentModelId: foreign ? 'beta' : 'alpha',
        availableModels: [{ modelId: 'alpha' }, { modelId: 'beta' }],
        _meta: {
          modelHistory: foreign
            ? [
                { id: 'alpha', name: 'alpha' },
                { id: 'beta', name: 'beta' },
              ]
            : [{ id: 'alpha', name: 'alpha' }],
        },
      },
    },
  };
}

async function waitForAbort(signal?: AbortSignal) {
  await new Promise<void>((resolve) =>
    signal?.addEventListener('abort', () => resolve(), { once: true }),
  );
}

describe('DaemonSessionProvider model switch history refresh', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    sdkMocks.reset();
    localStorage.clear();
    sessionStorage.clear();
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response(null, { status: 204 }),
    );
  });

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
      root = null;
    }
    if (container) {
      container.remove();
      container = null;
    }
    vi.restoreAllMocks();
  });

  async function renderProvider(
    children: ReactNode,
    props: Partial<DaemonSessionProviderProps> = {},
  ) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect={true}
          sessionId={sessionId}
          {...props}
        >
          {children}
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });
  }

  it('refreshes the context and recorded history on a foreign model switch', async () => {
    const switched = createDeferred<void>();
    let foreign = false;
    const context = vi.fn(async () => modelContextHistory(foreign));
    sdkMocks.sessions.push(
      makeMockSession({
        context,
        async *events(options = {}) {
          options.onEpoch?.();
          await switched.promise;
          yield {
            v: 1,
            id: 2,
            type: 'model_switched',
            originatorClientId: 'client-peer',
            data: { sessionId, modelId: 'beta' },
          } as DaemonEvent;
          await waitForAbort(options.signal);
          yield* [];
        },
      }),
    );
    let connection: DaemonConnectionState | undefined;
    function Harness() {
      connection = useDaemonConnection();
      return null;
    }
    await renderProvider(<Harness />);
    await vi.waitFor(() => expect(connection?.currentModel).toBe('alpha'));
    const reads = context.mock.calls.length;
    foreign = true;
    await act(async () => {
      switched.resolve();
      await flushPromises();
    });
    await vi.waitFor(() => expect(connection?.currentModel).toBe('beta'));
    expect(context.mock.calls.length).toBeGreaterThan(reads);
    const models = connection?.context?.state.models as
      | { _meta?: { modelHistory?: unknown[] } }
      | undefined;
    expect(models?._meta?.modelHistory).toHaveLength(2);
  });

  it('refreshes on a model switch attributed to the local client id', async () => {
    const switched = createDeferred<void>();
    let foreign = false;
    const context = vi.fn(async () => modelContextHistory(foreign));
    sdkMocks.sessions.push(
      makeMockSession({
        context,
        async *events(options = {}) {
          options.onEpoch?.();
          await switched.promise;
          yield {
            v: 1,
            id: 2,
            type: 'model_switched',
            originatorClientId: 'client-local',
            data: { sessionId, modelId: 'beta' },
          } as DaemonEvent;
          await waitForAbort(options.signal);
          yield* [];
        },
      }),
    );
    let connection: DaemonConnectionState | undefined;
    function Harness() {
      connection = useDaemonConnection();
      return null;
    }
    await renderProvider(<Harness />);
    await vi.waitFor(() => expect(connection?.currentModel).toBe('alpha'));
    const reads = context.mock.calls.length;
    foreign = true;
    await act(async () => {
      switched.resolve();
      await flushPromises();
    });
    await vi.waitFor(() => expect(connection?.currentModel).toBe('beta'));
    expect(context.mock.calls.length).toBeGreaterThan(reads);
  });

  it('does not let delayed metadata overwrite a newer model context', async () => {
    const metadata = createDeferred<ReturnType<typeof modelContextHistory>>();
    const context = vi
      .fn()
      .mockReturnValueOnce(metadata.promise)
      .mockImplementation(async () => modelContextHistory(true));
    sdkMocks.sessions.push(
      makeMockSession({
        context,
        async *events(options = {}) {
          await waitForAbort(options.signal);
          yield* [];
        },
      }),
    );
    let connection: DaemonConnectionState | undefined;
    let actions: ReturnType<typeof useDaemonActions> | undefined;
    function Harness() {
      connection = useDaemonConnection();
      actions = useDaemonActions();
      return null;
    }
    await renderProvider(<Harness />);
    await act(async () => {
      await actions!.refreshModels();
      await flushPromises();
    });
    const history = () =>
      (
        connection?.context?.state.models as
          | { _meta?: { modelHistory?: { name?: string }[] } }
          | undefined
      )?._meta?.modelHistory;
    expect(history()?.map((row) => row.name)).toEqual(['alpha', 'beta']);
    metadata.resolve(modelContextHistory(false));
    await act(async () => {
      await flushPromises();
    });
    expect(history()?.map((row) => row.name)).toEqual(['alpha', 'beta']);
  });

  it('skips config refresh for replayed and signed-out model switches', () => {
    const refreshConfig = vi.fn();
    const live = {
      v: 1,
      id: 2,
      type: 'model_switched',
      originatorClientId: 'client-peer',
      data: { sessionId, modelId: 'beta' },
    } as DaemonEvent;
    maybeRefreshConfigOnModelSwitch(live, true, true, refreshConfig);
    expect(refreshConfig).not.toHaveBeenCalled();
    maybeRefreshConfigOnModelSwitch(live, false, true, refreshConfig);
    expect(refreshConfig).toHaveBeenCalledTimes(1);
    refreshConfig.mockClear();
    const signedOut = {
      ...live,
      data: { sessionId, modelId: 'beta', subscriptionSignedOut: true },
    } as DaemonEvent;
    maybeRefreshConfigOnModelSwitch(signedOut, false, true, refreshConfig);
    expect(refreshConfig).not.toHaveBeenCalled();
    maybeRefreshConfigOnModelSwitch(signedOut, false, false, refreshConfig);
    expect(refreshConfig).toHaveBeenCalledTimes(1);
  });

  it('does not queue a config refresh for a replayed model switch', async () => {
    const switched = createDeferred<void>();
    const context = vi.fn(async () => modelContextHistory(false));
    sdkMocks.sessions.push(
      makeMockSession({
        lastEventId: 1,
        context,
        async *events(options = {}) {
          options.onEpoch?.();
          await switched.promise;
          yield {
            v: 1,
            id: 2,
            type: 'model_switched',
            originatorClientId: 'client-peer',
            data: { sessionId, modelId: 'beta' },
          } as DaemonEvent;
          await waitForAbort(options.signal);
          yield* [];
        },
      }),
    );
    let connection: DaemonConnectionState | undefined;
    function Harness() {
      connection = useDaemonConnection();
      return null;
    }
    await renderProvider(<Harness />);
    await vi.waitFor(() => expect(connection?.currentModel).toBe('alpha'));
    const reads = context.mock.calls.length;
    await act(async () => {
      switched.resolve();
      await flushPromises();
    });
    expect(context).toHaveBeenCalledTimes(reads);
  });

  it('does not queue an extra config refresh for a signed-out workspace switch', async () => {
    const switched = createDeferred<void>();
    const context = vi.fn(async () => modelContextHistory(false));
    sdkMocks.sessions.push(
      makeMockSession({
        context,
        async *events(options = {}) {
          options.onEpoch?.();
          await switched.promise;
          yield {
            v: 1,
            id: 2,
            type: 'model_switched',
            originatorClientId: 'client-peer',
            data: {
              sessionId,
              modelId: 'beta',
              subscriptionSignedOut: true,
            },
          } as DaemonEvent;
          await waitForAbort(options.signal);
          yield* [];
        },
      }),
    );
    let connection: DaemonConnectionState | undefined;
    function Harness() {
      connection = useDaemonConnection();
      return null;
    }
    await renderProvider(<Harness />, {
      sessionContext: { kind: 'workspace', cwd: '/mock-workspace' },
    });
    await vi.waitFor(() => expect(connection?.currentModel).toBe('alpha'));
    const reads = context.mock.calls.length;
    await act(async () => {
      switched.resolve();
      await flushPromises();
    });
    expect(context.mock.calls.length - reads).toBeLessThanOrEqual(1);
    expect(
      context.mock.calls.length - reads,
      'only the signed-out model refresh may read context',
    ).toBe(1);
  });

  it('refreshes model history after a session rewind event', async () => {
    const rewound = createDeferred<void>();
    let afterRewind = false;
    const context = vi.fn(async () => {
      const base = modelContextHistory(false);
      if (!afterRewind) return base;
      return {
        ...base,
        state: {
          models: {
            currentModelId: 'alpha',
            availableModels: [{ modelId: 'alpha' }, { modelId: 'previous' }],
            _meta: {
              modelHistory: [
                { id: 'previous', name: 'previous' },
                { id: 'alpha', name: 'alpha' },
              ],
            },
          },
        },
      };
    });
    sdkMocks.sessions.push(
      makeMockSession({
        context,
        async *events(options = {}) {
          options.onEpoch?.();
          await rewound.promise;
          yield {
            v: 1,
            id: 2,
            type: 'session_rewound',
            originatorClientId: 'client-local',
            data: { sessionId },
          } as DaemonEvent;
          await waitForAbort(options.signal);
          yield* [];
        },
      }),
    );
    let connection: DaemonConnectionState | undefined;
    function Harness() {
      connection = useDaemonConnection();
      return null;
    }
    const history = () =>
      (
        connection?.context?.state.models as
          | { _meta?: { modelHistory?: unknown[] } }
          | undefined
      )?._meta?.modelHistory;
    await renderProvider(<Harness />);
    await vi.waitFor(() => expect(connection?.currentModel).toBe('alpha'));
    const reads = context.mock.calls.length;
    afterRewind = true;
    await act(async () => {
      rewound.resolve();
      await flushPromises();
    });
    await vi.waitFor(() => expect(history()).toHaveLength(2));
    expect(context.mock.calls.length).toBeGreaterThan(reads);
    expect(connection?.currentModel).toBe('alpha');
  });
});
