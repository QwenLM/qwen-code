/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, useEffect, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonEvent,
  DaemonSessionTranscriptPage,
} from '@qwen-code/sdk/daemon';
import {
  DaemonSessionProvider,
  useDaemonActions,
  useDaemonConnection,
  type DaemonSessionActions,
  type DaemonSessionProviderProps,
} from './DaemonSessionProvider.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface MockSession {
  sessionId: string;
  workspaceCwd: string;
  clientId: string;
  client?: unknown;
  state: Record<string, unknown>;
  eventEpoch: string;
  session: Record<string, unknown>;
  hasActivePrompt: boolean;
  historyHasMore: boolean;
  lastEventId: number;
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
  supportedCommands: ReturnType<typeof vi.fn>;
  context: ReturnType<typeof vi.fn>;
  goal: ReturnType<typeof vi.fn>;
  getContextUsage: ReturnType<typeof vi.fn>;
  getPendingPrompts: ReturnType<typeof vi.fn>;
  getMidTurnMessages: ReturnType<typeof vi.fn>;
  getTurnIndexPage: ReturnType<typeof vi.fn>;
  getTranscriptPage: ReturnType<typeof vi.fn>;
  listSources: ReturnType<typeof vi.fn>;
  tasks: ReturnType<typeof vi.fn>;
  detach: ReturnType<typeof vi.fn>;
}

const sdkMocks = vi.hoisted(() => {
  const sessions: MockSession[] = [];
  const capabilities = vi.fn();
  const workspaceProviders = vi.fn();
  const workspaceGit = vi.fn();

  function takeSession(client: unknown): MockSession {
    const session = sessions.shift();
    if (!session) throw new Error('No mock daemon session queued');
    session.client = client;
    return session;
  }

  class MockDaemonSessionClient {
    static createOrAttach = vi.fn(
      async (client: unknown): Promise<MockSession> => takeSession(client),
    );
    static load = vi.fn(
      async (client: unknown): Promise<MockSession> => takeSession(client),
    );
  }

  class MockDaemonClient {
    capabilities = capabilities;
    brand = vi.fn(async () => ({}));
    createOrAttachSession = vi.fn(() =>
      MockDaemonSessionClient.createOrAttach(this),
    );
    workspaceProviders = workspaceProviders;
    workspaceGit = workspaceGit;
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
      workspaceGit,
      workspaceConfigSkills: this.workspaceConfigSkills,
      workspaceRuntimeSkills: this.workspaceRuntimeSkills,
      ensureRuntime: this.ensureRuntime,
      runtimeStatus: this.runtimeStatus,
    }));
  }

  return {
    sessions,
    capabilities,
    workspaceProviders,
    workspaceGit,
    MockDaemonClient,
    MockDaemonSessionClient,
    reset() {
      sessions.length = 0;
      capabilities.mockReset().mockResolvedValue({
        workspaceCwd: '/mock-workspace',
        features: [
          'session_transcript_pagination',
          'session_sources',
          'session_tasks',
        ],
      });
      workspaceProviders.mockReset().mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        providers: [],
      });
      workspaceGit.mockReset().mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        branch: 'main',
      });
      MockDaemonSessionClient.createOrAttach.mockClear();
      MockDaemonSessionClient.load.mockClear();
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

function createPendingTranscriptSession(
  sessionId: string,
  transcriptPromise: Promise<DaemonSessionTranscriptPage>,
): MockSession {
  const replaySnapshot = { compactedReplay: [], liveJournal: [] };
  return {
    sessionId,
    workspaceCwd: '/mock-workspace',
    clientId: `client-${sessionId}`,
    state: {},
    eventEpoch: `epoch-${sessionId}`,
    session: { sessionId },
    hasActivePrompt: false,
    historyHasMore: true,
    lastEventId: 0,
    replaySnapshotComplete: false,
    replayDegraded: true,
    replaySnapshot,
    consumeReplaySnapshot: () => replaySnapshot,
    heartbeat: vi.fn(async () => ({ ok: true })),
    events: vi.fn(async function* (opts?: { signal?: AbortSignal }) {
      await new Promise<void>((resolve) => {
        if (opts?.signal?.aborted) resolve();
        else
          opts?.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
      });
      yield* [];
    }),
    setLastEventId: vi.fn(),
    supportedCommands: vi.fn(async () => ({
      v: 1,
      sessionId,
      availableCommands: [],
      availableSkills: [],
    })),
    context: vi.fn(async () => ({
      v: 1,
      sessionId,
      workspaceCwd: '/mock-workspace',
      state: {},
    })),
    goal: vi.fn(async () => ({
      snapshot: { v: 2, goal: null, activity: 'idle' },
    })),
    getContextUsage: vi.fn(async () => undefined),
    getPendingPrompts: vi.fn(async () => ({ pendingPrompts: [] })),
    getMidTurnMessages: vi.fn(async () => ({
      v: 1,
      sessionId,
      messages: [],
    })),
    getTurnIndexPage: vi.fn(async () => ({
      v: 1,
      sessionId,
      snapshot: 's1',
      totalTurns: 0,
      start: 0,
      turns: [],
    })),
    getTranscriptPage: vi.fn(() => transcriptPromise),
    listSources: vi.fn(async () => ({ revision: 1, sources: [] })),
    tasks: vi.fn(async () => ({ v: 1, sessionId, tasks: [] })),
    detach: vi.fn(async () => {}),
  };
}

describe('DaemonSessionProvider session-open scheduling integration', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  let fetchSpy: ReturnType<typeof vi.spyOn> | null = null;

  beforeEach(() => {
    sdkMocks.reset();
    localStorage.clear();
    sessionStorage.clear();
    fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
      setTimeout(() => cb(16), 0),
    );
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container?.remove();
    container = null;
    fetchSpy?.mockRestore();
    fetchSpy = null;
    vi.unstubAllGlobals();
  });

  async function renderProvider(
    children: ReactNode,
    sessionId: string,
    props: Partial<DaemonSessionProviderProps> = {},
  ) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          sessionId={sessionId}
          autoConnect
          {...props}
        >
          {children}
        </DaemonSessionProvider>,
      );
    });
  }

  it('defers auxiliary metadata and side-panel queries until initial GET /transcript settles', async () => {
    const transcriptDeferred = createDeferred<DaemonSessionTranscriptPage>();
    const session = createPendingTranscriptSession(
      'sess-big',
      transcriptDeferred.promise,
    );
    sdkMocks.sessions.push(session);

    let sourcesCalled = false;
    function PanelProbe() {
      const connection = useDaemonConnection();
      const actions = useDaemonActions();
      useEffect(() => {
        if (connection.status !== 'connected' || sourcesCalled) return;
        sourcesCalled = true;
        void actions.listSources().catch(() => {});
        void actions.getTasks({ silent: true }).catch(() => {});
      }, [actions, connection.status]);
      return null;
    }

    await renderProvider(<PanelProbe />, 'sess-big');
    await vi.waitFor(() =>
      expect(session.getTranscriptPage).toHaveBeenCalledTimes(1),
    );

    // Priority 0 context() and getTranscriptPage() started immediately.
    expect(session.context).toHaveBeenCalledTimes(1);
    // Tier-1 metadata & Tier-2 side-panel queries are held behind initial transcript.
    expect(sdkMocks.workspaceProviders).not.toHaveBeenCalled();
    expect(session.supportedCommands).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceGit).not.toHaveBeenCalled();
    expect(session.goal).not.toHaveBeenCalled();
    expect(session.listSources).not.toHaveBeenCalled();
    expect(session.tasks).not.toHaveBeenCalled();

    // Once initial GET /transcript settles, all deferred reads release promptly.
    await act(async () => {
      transcriptDeferred.resolve({
        v: 1,
        sessionId: 'sess-big',
        events: [],
        hasMore: false,
      });
    });

    await vi.waitFor(() => {
      expect(sdkMocks.workspaceProviders).toHaveBeenCalledTimes(1);
      expect(session.supportedCommands).toHaveBeenCalledTimes(1);
      expect(sdkMocks.workspaceGit).toHaveBeenCalledTimes(1);
      expect(session.goal).toHaveBeenCalledTimes(1);
      expect(session.listSources).toHaveBeenCalledTimes(1);
      expect(session.tasks).toHaveBeenCalledTimes(1);
    });
  });

  it('cancels queued auxiliary reads on unmount before initial GET /transcript resolves', async () => {
    const transcriptDeferred = createDeferred<DaemonSessionTranscriptPage>();
    const session = createPendingTranscriptSession(
      'sess-abandoned',
      transcriptDeferred.promise,
    );
    sdkMocks.sessions.push(session);

    let actionsRef: DaemonSessionActions | undefined;
    let sourcesOutcome: Promise<{ error?: unknown }> | undefined;
    function Probe() {
      const connection = useDaemonConnection();
      const actions = useDaemonActions();
      actionsRef = actions;
      useEffect(() => {
        if (connection.status !== 'connected' || sourcesOutcome) return;
        sourcesOutcome = actions.listSources().then(
          () => ({}),
          (error: unknown) => ({ error }),
        );
      }, [actions, connection.status]);
      return null;
    }

    await renderProvider(<Probe />, 'sess-abandoned');
    await vi.waitFor(() =>
      expect(session.getTranscriptPage).toHaveBeenCalledTimes(1),
    );
    expect(actionsRef).toBeDefined();
    expect(sourcesOutcome).toBeDefined();

    // Unmount before GET /transcript settles: queued reads must cancel cleanly.
    await act(async () => {
      root?.unmount();
      root = null;
    });

    await expect(sourcesOutcome).resolves.toMatchObject({
      error: { name: 'AbortError' },
    });
    expect(sdkMocks.workspaceProviders).not.toHaveBeenCalled();
    expect(session.supportedCommands).not.toHaveBeenCalled();
    expect(session.goal).not.toHaveBeenCalled();
    expect(session.listSources).not.toHaveBeenCalled();
  });

  it('cancels queued auxiliary reads for session A when switching to session B before session A transcript resolves', async () => {
    const transcriptA = createDeferred<DaemonSessionTranscriptPage>();
    const sessionA = createPendingTranscriptSession(
      'sess-switch-a',
      transcriptA.promise,
    );
    const sessionB = createPendingTranscriptSession(
      'sess-switch-b',
      Promise.resolve({
        v: 1,
        sessionId: 'sess-switch-b',
        events: [],
        hasMore: false,
      }),
    );
    sdkMocks.sessions.push(sessionA, sessionB);

    let actionsRef: DaemonSessionActions | undefined;
    let sourcesOutcomeA: Promise<{ error?: unknown }> | undefined;
    let sourcesCalledB = false;
    function Probe() {
      const connection = useDaemonConnection();
      const actions = useDaemonActions();
      actionsRef = actions;
      useEffect(() => {
        if (connection.status !== 'connected') return;
        if (connection.sessionId === 'sess-switch-a' && !sourcesOutcomeA) {
          sourcesOutcomeA = actions.listSources().then(
            () => ({}),
            (error: unknown) => ({ error }),
          );
        } else if (
          connection.sessionId === 'sess-switch-b' &&
          !sourcesCalledB
        ) {
          sourcesCalledB = true;
          void actions.listSources().catch(() => {});
        }
      }, [actions, connection.sessionId, connection.status]);
      return null;
    }

    await renderProvider(<Probe />, 'sess-switch-a');
    await vi.waitFor(() =>
      expect(sessionA.getTranscriptPage).toHaveBeenCalledTimes(1),
    );
    expect(sourcesOutcomeA).toBeDefined();

    let switchPromise!: Promise<void>;
    act(() => {
      switchPromise = actionsRef!.loadSession('sess-switch-b');
    });
    await act(async () => {
      await switchPromise;
    });

    await expect(sourcesOutcomeA).resolves.toMatchObject({
      error: { name: 'AbortError' },
    });
    expect(sessionA.supportedCommands).not.toHaveBeenCalled();
    expect(sessionA.goal).not.toHaveBeenCalled();
    expect(sessionA.listSources).not.toHaveBeenCalled();

    await vi.waitFor(() => {
      expect(sessionB.getTranscriptPage).toHaveBeenCalledTimes(1);
      expect(sessionB.supportedCommands).toHaveBeenCalledTimes(1);
      expect(sessionB.goal).toHaveBeenCalledTimes(1);
      expect(sessionB.listSources).toHaveBeenCalledTimes(1);
    });
  });

  it('refreshes session context after a live model_switched event repopulates reasoning', async () => {
    const session = createPendingTranscriptSession(
      'sess-model-switch',
      Promise.resolve({
        v: 1,
        sessionId: 'sess-model-switch',
        events: [],
        hasMore: false,
      }),
    );
    // Start from a live stream (no replay window) so model_switched is live.
    (session as { lastEventId?: number }).lastEventId = undefined;
    const queued: DaemonEvent[] = [];
    let wake: (() => void) | undefined;
    session.events = vi.fn(async function* (opts?: { signal?: AbortSignal }) {
      while (!opts?.signal?.aborted) {
        if (queued.length > 0) {
          yield queued.shift()!;
          continue;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
          opts?.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
      }
    });
    let currentModelId = 'model-a';
    let effort = 'low';
    session.context = vi.fn(async () => ({
      v: 1,
      sessionId: 'sess-model-switch',
      workspaceCwd: '/mock-workspace',
      state: {
        models: {
          currentModelId,
          availableModels: [{ modelId: 'model-a' }, { modelId: 'model-b' }],
        },
        configOptions: [
          {
            id: 'reasoning_effort',
            currentValue: effort,
            options: [{ value: 'none' }, { value: 'low' }, { value: 'high' }],
          },
        ],
      },
    }));
    sdkMocks.sessions.push(session);

    let latest: ReturnType<typeof useDaemonConnection> | undefined;
    function Probe() {
      latest = useDaemonConnection();
      return null;
    }
    await renderProvider(<Probe />, 'sess-model-switch');
    await vi.waitFor(() =>
      expect(latest?.reasoning).toMatchObject({ effort: 'low' }),
    );
    // A benign live frame consumes the one-shot initial config read without
    // changing the model, so the next context read can only come from the
    // model_switched refresh.
    await act(async () => {
      queued.push({ v: 1, type: 'heartbeat', data: {} } as DaemonEvent);
      wake?.();
      wake = undefined;
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    const readsBefore = session.context.mock.calls.length;

    currentModelId = 'model-b';
    effort = 'high';
    await act(async () => {
      queued.push({
        v: 1,
        id: 1,
        type: 'model_switched',
        data: { sessionId: 'sess-model-switch', modelId: 'model-b' },
      } as DaemonEvent);
      wake?.();
      wake = undefined;
    });

    await vi.waitFor(() =>
      expect(session.context.mock.calls.length).toBeGreaterThan(readsBefore),
    );
    await vi.waitFor(() => {
      expect(latest?.currentModel).toBe('model-b');
      expect(latest?.reasoning).toMatchObject({ effort: 'high' });
    });
  });
});
