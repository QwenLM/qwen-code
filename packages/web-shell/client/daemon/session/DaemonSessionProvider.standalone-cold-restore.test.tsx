/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DaemonHttpError, type DaemonEvent } from '@qwen-code/sdk/daemon';
import {
  DaemonSessionProvider,
  useDaemonConnection,
  type DaemonConnectionState,
  type DaemonSessionProviderProps,
} from './DaemonSessionProvider.js';

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await Promise.resolve();
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
  events: (options?: { signal?: AbortSignal }) => AsyncGenerator<DaemonEvent>;
  setLastEventId: (id: number | undefined) => void;
  supportedCommands: () => Promise<{
    v: 1;
    sessionId: string;
    availableCommands: never[];
    availableSkills: never[];
  }>;
  context: () => Promise<{
    v: 1;
    sessionId: string;
    workspaceCwd: string;
    state: Record<string, unknown>;
  }>;
  goal: () => Promise<{ snapshot: { v: 2; goal: null; activity: 'idle' } }>;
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
  const sessions: unknown[] = [];
  const capabilities = vi.fn();
  const workspaceProviders = vi.fn();
  const getStandaloneSession = vi.fn();

  function takeSession(client: unknown) {
    const session = sessions.shift() as Record<string, unknown> | undefined;
    if (!session) throw new Error('No mock daemon session queued');
    session['client'] = client;
    return session;
  }

  class MockDaemonSessionClient {
    static createOrAttach = vi.fn(async (client: unknown) =>
      takeSession(client),
    );
    static load = vi.fn(async (client: unknown) => takeSession(client));
    static resume = vi.fn(async (client: unknown) => takeSession(client));
    static loadStandalone = vi.fn(async (client: unknown) =>
      takeSession(client),
    );
    static resumeStandalone = vi.fn(async (client: unknown) =>
      takeSession(client),
    );
    static createStandalone = vi.fn(async (client: unknown) =>
      takeSession(client),
    );
  }

  class MockDaemonClient {
    capabilities = capabilities;
    getStandaloneSession = getStandaloneSession;
    brand = vi.fn(async () => ({}));
    workspaceProviders = workspaceProviders;
    workspaceGit = vi.fn(async () => ({
      v: 1,
      workspaceCwd: '/mock-workspace',
      branch: 'main',
    }));
    workspaceConfigSkills = vi.fn(async () => ({ skills: [] }));
    workspaceRuntimeSkills = vi.fn(async () => ({ skills: [] }));
    workspaceSkills = vi.fn(async () => ({ commands: [], skills: [] }));
    ensureRuntime = vi.fn(async () => ({ ok: true }));
    runtimeStatus = vi.fn(async () => ({
      state: 'idle',
      runtimeLive: true,
      runtimeEpoch: 1,
    }));
    listWorkspaceSessions = vi.fn(async () => []);
    getPendingPrompts = vi.fn(async () => ({ pendingPrompts: [] }));
    getSessionTranscriptPage = vi.fn(async () => ({
      v: 1,
      sessionId: 'big-1',
      events: [],
      hasMore: false,
    }));
    dispose = vi.fn();
    workspaceByCwd = vi.fn(() => ({
      workspaceProviders,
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
    getStandaloneSession,
    workspaceProviders,
    MockDaemonClient,
    MockDaemonSessionClient,
    reset() {
      sessions.length = 0;
      capabilities.mockReset();
      capabilities.mockResolvedValue({
        v: 1,
        mode: 'http-bridge',
        features: [],
        modelServices: [],
        workspaceCwd: '/mock-workspace',
      });
      workspaceProviders.mockReset();
      workspaceProviders.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        providers: [],
      });
      for (const fn of [
        MockDaemonSessionClient.createOrAttach,
        MockDaemonSessionClient.load,
        MockDaemonSessionClient.resume,
        MockDaemonSessionClient.loadStandalone,
        MockDaemonSessionClient.resumeStandalone,
        MockDaemonSessionClient.createStandalone,
      ]) {
        fn.mockReset();
        fn.mockImplementation(async (client: unknown) => takeSession(client));
      }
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
  const sessionId = overrides.sessionId ?? 'big-1';
  const session: MinimalMockSession = {
    sessionId,
    workspaceCwd: '/mock-workspace',
    clientId: 'client-1',
    state: {},
    eventEpoch: 'epoch-1',
    session: {
      sessionId,
      workspaceCwd: '/mock-workspace',
      sourceType: 'default',
    },
    hasActivePrompt: false,
    historyHasMore: false,
    replaySnapshotComplete: true,
    replayDegraded: false,
    replaySnapshot: { compactedReplay: [], liveJournal: [] },
    consumeReplaySnapshot: () => ({ compactedReplay: [], liveJournal: [] }),
    heartbeat: vi.fn(async () => ({ ok: true })),
    events: async function* idleEvents(options: { signal?: AbortSignal } = {}) {
      await new Promise<void>((resolve) => {
        if (options.signal?.aborted) return resolve();
        options.signal?.addEventListener('abort', () => resolve(), {
          once: true,
        });
      });
      yield* [];
    },
    setLastEventId: vi.fn(),
    supportedCommands: vi.fn(async () => ({
      v: 1 as const,
      sessionId,
      availableCommands: [],
      availableSkills: [],
    })),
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

describe('DaemonSessionProvider contextless standalone restore', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  let connection: DaemonConnectionState | undefined;

  function Harness() {
    connection = useDaemonConnection();
    return null;
  }

  const settle = async () => {
    await act(async () => {
      await wait(50);
      await flushPromises();
    });
  };

  async function render(props: Partial<DaemonSessionProviderProps>) {
    if (!root) {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    }
    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect={true}
          autoReconnect={false}
          {...props}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await settle();
  }

  function notFound() {
    return new DaemonHttpError(
      404,
      { error: 'No standalone session', code: 'standalone_session_not_found' },
      'No standalone session',
    );
  }

  function standaloneSession(id = 'standalone-1') {
    return makeMockSession({
      sessionId: id,
      workspaceCwd: '/Conversations',
      session: {
        sessionId: id,
        workspaceCwd: '/Conversations',
        sourceType: 'standalone',
        context: { kind: 'standalone' },
        projectlessOutputDirectory: '/Conversations',
        workingDirectory: { state: 'ready', warnings: [] },
      },
    });
  }

  beforeEach(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    sdkMocks.reset();
    connection = undefined;
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: ['standalone_sessions_v1'],
      modelServices: [],
      workspaceCwd: '/mock-workspace',
    });
    sdkMocks.getStandaloneSession.mockReset();
    sdkMocks.getStandaloneSession.mockImplementation(async (id: string) => {
      if (id === 'standalone-1') {
        return {
          sessionId: id,
          sourceType: 'standalone',
          context: { kind: 'standalone' },
        };
      }
      throw notFound();
    });
  });

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
      root = null;
    }
    container?.remove();
    container = null;
  });

  const client = () => sdkMocks.MockDaemonSessionClient;

  it.each([undefined, '/Conversations'])(
    'restores a standalone session at startup without context (cwd %s)',
    async (workspaceCwd) => {
      sdkMocks.sessions.push(standaloneSession());
      await render({ sessionId: 'standalone-1', workspaceCwd });
      expect(client().loadStandalone).toHaveBeenCalledTimes(1);
      expect(client().loadStandalone.mock.calls[0]).toEqual(
        expect.arrayContaining(['standalone-1']),
      );
      expect(client().load).not.toHaveBeenCalled();
      expect(connection?.sessionContext).toEqual({ kind: 'standalone' });
      expect(connection?.status).toBe('connected');
    },
  );

  it.each([undefined, '/Conversations'])(
    'routes a controlled transition to a standalone session without context (cwd %s)',
    async (workspaceCwd) => {
      await render({ workspaceCwd });
      sdkMocks.sessions.push(standaloneSession());
      await render({ sessionId: 'standalone-1', workspaceCwd });
      expect(client().loadStandalone).toHaveBeenCalledTimes(1);
      expect(client().load).not.toHaveBeenCalled();
      expect(connection?.sessionContext).toEqual({ kind: 'standalone' });
      expect(connection?.status).toBe('connected');
    },
  );

  it('keeps workspace routing when the session is not standalone', async () => {
    sdkMocks.sessions.push(makeMockSession({ sessionId: 'workspace-1' }));
    await render({ sessionId: 'workspace-1', workspaceCwd: '/mock-workspace' });
    expect(client().load).toHaveBeenCalledTimes(1);
    expect(client().loadStandalone).not.toHaveBeenCalled();
    expect(connection?.sessionContext).toEqual({
      kind: 'workspace',
      cwd: '/mock-workspace',
    });
  });

  it('respects an explicit workspace context', async () => {
    sdkMocks.sessions.push(makeMockSession({ sessionId: 'standalone-1' }));
    await render({
      sessionId: 'standalone-1',
      sessionContext: { kind: 'workspace', cwd: '/mock-workspace' },
    });
    expect(sdkMocks.getStandaloneSession).not.toHaveBeenCalled();
    expect(client().load).toHaveBeenCalledTimes(1);
    expect(client().loadStandalone).not.toHaveBeenCalled();
  });

  it('does not look up standalone sessions on older daemons', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      features: [],
      workspaceCwd: '/mock-workspace',
    });
    sdkMocks.sessions.push(makeMockSession({ sessionId: 'workspace-1' }));
    await render({ sessionId: 'workspace-1' });
    expect(sdkMocks.getStandaloneSession).not.toHaveBeenCalled();
    expect(client().load).toHaveBeenCalledTimes(1);
  });

  it('surfaces lookup failures without loading through the workspace endpoint', async () => {
    sdkMocks.getStandaloneSession.mockRejectedValue(
      new DaemonHttpError(
        403,
        { error: 'Lookup forbidden', code: 'forbidden', retryable: false },
        'Lookup forbidden',
      ),
    );
    await render({ sessionId: 'standalone-1' });
    expect(client().load).not.toHaveBeenCalled();
    expect(client().loadStandalone).not.toHaveBeenCalled();
    expect(connection?.status).toBe('error');
  });

  it('does not load a session when unmounted during the lookup', async () => {
    let resolveLookup!: (value: unknown) => void;
    sdkMocks.getStandaloneSession.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveLookup = resolve;
        }),
    );
    await render({ sessionId: 'standalone-1' });
    act(() => root?.unmount());
    root = null;
    await act(async () => {
      resolveLookup?.({
        sessionId: 'standalone-1',
        sourceType: 'standalone',
        context: { kind: 'standalone' },
      });
    });
    await settle();
    expect(client().load).not.toHaveBeenCalled();
    expect(client().loadStandalone).not.toHaveBeenCalled();
  });

  it('does not reload a restored standalone session when controlled props rerender', async () => {
    sdkMocks.sessions.push(standaloneSession());
    await render({ sessionId: 'standalone-1', workspaceCwd: '/Conversations' });
    await render({
      sessionId: 'standalone-1',
      workspaceCwd: '/another-workspace',
    });
    await render({
      sessionId: 'standalone-1',
      workspaceCwd: '/Conversations',
    });
    expect(client().loadStandalone).toHaveBeenCalledTimes(1);
    expect(client().load).not.toHaveBeenCalled();
    expect(connection?.sessionContext).toEqual({ kind: 'standalone' });
  });

  it('switches between standalone and workspace sessions without context', async () => {
    sdkMocks.sessions.push(standaloneSession());
    await render({ sessionId: 'standalone-1' });
    expect(connection?.sessionContext).toEqual({ kind: 'standalone' });

    sdkMocks.sessions.push(makeMockSession({ sessionId: 'workspace-1' }));
    await render({ sessionId: 'workspace-1' });
    expect(client().load).toHaveBeenCalledTimes(1);
    expect(client().load.mock.calls[0]).toEqual(
      expect.arrayContaining([
        'workspace-1',
        expect.objectContaining({ workspaceCwd: '/mock-workspace' }),
      ]),
    );
    expect(connection?.sessionId).toBe('workspace-1');
    expect(connection?.sessionContext).toEqual({
      kind: 'workspace',
      cwd: '/mock-workspace',
    });
    expect(connection?.status).toBe('connected');

    sdkMocks.sessions.push(standaloneSession());
    await render({ sessionId: 'standalone-1' });
    expect(client().loadStandalone).toHaveBeenCalledTimes(2);
    expect(connection?.sessionId).toBe('standalone-1');
    expect(connection?.sessionContext).toEqual({ kind: 'standalone' });
    expect(connection?.status).toBe('connected');
  });

  it('honors an explicit context change for the same session', async () => {
    sdkMocks.sessions.push(standaloneSession());
    await render({ sessionId: 'standalone-1' });
    sdkMocks.getStandaloneSession.mockClear();

    sdkMocks.sessions.push(makeMockSession({ sessionId: 'standalone-1' }));
    await render({
      sessionId: 'standalone-1',
      sessionContext: { kind: 'workspace', cwd: '/mock-workspace' },
    });
    expect(sdkMocks.getStandaloneSession).not.toHaveBeenCalled();
    expect(client().load).toHaveBeenCalledTimes(1);
    expect(connection?.sessionContext).toEqual({
      kind: 'workspace',
      cwd: '/mock-workspace',
    });
  });

  it('ignores a superseded lookup when the controlled session changes', async () => {
    let resolveLookup!: (value: unknown) => void;
    sdkMocks.getStandaloneSession.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLookup = resolve;
        }),
    );
    await render({ sessionId: 'standalone-1' });
    expect(sdkMocks.getStandaloneSession).toHaveBeenCalledWith('standalone-1');

    sdkMocks.sessions.push(makeMockSession({ sessionId: 'workspace-1' }));
    await render({ sessionId: 'workspace-1' });
    await act(async () => {
      resolveLookup({
        sessionId: 'standalone-1',
        sourceType: 'standalone',
        context: { kind: 'standalone' },
      });
    });
    await settle();

    expect(client().loadStandalone).not.toHaveBeenCalled();
    expect(client().load).toHaveBeenCalledTimes(1);
    expect(client().load.mock.calls[0]).toEqual(
      expect.arrayContaining(['workspace-1']),
    );
    expect(connection?.sessionId).toBe('workspace-1');
    expect(connection?.sessionContext).toEqual({
      kind: 'workspace',
      cwd: '/mock-workspace',
    });
  });

  it('surfaces a controlled transition lookup failure', async () => {
    await render({});
    sdkMocks.getStandaloneSession.mockRejectedValue(
      new DaemonHttpError(
        403,
        { error: 'Lookup forbidden', code: 'forbidden', retryable: false },
        'Lookup forbidden',
      ),
    );
    await render({ sessionId: 'standalone-1' });
    expect(client().load).not.toHaveBeenCalled();
    expect(client().loadStandalone).not.toHaveBeenCalled();
    expect(connection?.status).toBe('error');
    expect(connection?.error).toContain('Lookup forbidden');
  });

  it('keeps standalone routing after an epoch reset', async () => {
    let emitReset!: () => void;
    const first = standaloneSession();
    first.events = async function* (options = {}) {
      await new Promise<void>((resolve) => {
        emitReset = resolve;
        options.signal?.addEventListener('abort', () => resolve(), {
          once: true,
        });
      });
      if (options.signal?.aborted) return;
      yield {
        id: 6,
        v: 1,
        type: 'state_resync_required',
        data: { reason: 'epoch_reset' },
      } satisfies DaemonEvent;
    };
    sdkMocks.sessions.push(first, standaloneSession());
    await render({
      sessionId: 'standalone-1',
      workspaceCwd: '/Conversations',
      autoReconnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    expect(connection?.status).toBe('connected');

    await act(async () => {
      emitReset();
    });
    await settle();

    expect(client().loadStandalone).toHaveBeenCalledTimes(2);
    expect(client().load).not.toHaveBeenCalled();
    expect(connection?.sessionContext).toEqual({ kind: 'standalone' });
    expect(connection?.status).toBe('connected');
  });

  it('retries a transient lookup failure and restores the standalone session', async () => {
    sdkMocks.getStandaloneSession.mockRejectedValueOnce(
      new Error('network failure'),
    );
    sdkMocks.sessions.push(standaloneSession());
    await render({
      sessionId: 'standalone-1',
      autoReconnect: true,
      reconnectDelayMs: 10,
    });
    await settle();

    expect(sdkMocks.getStandaloneSession).toHaveBeenCalledTimes(2);
    expect(client().loadStandalone).toHaveBeenCalledTimes(1);
    expect(client().load).not.toHaveBeenCalled();
    expect(connection?.sessionContext).toEqual({ kind: 'standalone' });
    expect(connection?.status).toBe('connected');
  });

  it('restores the standalone session under StrictMode', async () => {
    sdkMocks.sessions.push(standaloneSession(), standaloneSession());
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <StrictMode>
          <DaemonSessionProvider
            baseUrl="http://127.0.0.1:4170"
            autoConnect={true}
            autoReconnect={false}
            sessionId="standalone-1"
          >
            <Harness />
          </DaemonSessionProvider>
        </StrictMode>,
      );
    });
    await settle();
    expect(client().loadStandalone).toHaveBeenCalled();
    expect(client().load).not.toHaveBeenCalled();
    expect(connection?.sessionContext).toEqual({ kind: 'standalone' });
    expect(connection?.status).toBe('connected');
  });
});
