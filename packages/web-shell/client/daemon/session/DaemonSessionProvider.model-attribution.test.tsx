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
import {
  DaemonSessionProvider,
  useDaemonActions,
  useDaemonConnection,
  type DaemonConnectionState,
  type DaemonSessionActions,
  type DaemonSessionProviderProps,
} from './DaemonSessionProvider.js';

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await Promise.resolve();
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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

describe('DaemonSessionProvider composer model attribution', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  let connection: DaemonConnectionState | undefined;
  let actions: DaemonSessionActions | undefined;
  let snapshots: DaemonConnectionState[] = [];

  function Harness() {
    actions = useDaemonActions();
    connection = useDaemonConnection();
    if (connection) snapshots.push(connection);
    return null;
  }

  beforeEach(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    sdkMocks.reset();
    connection = undefined;
    actions = undefined;
    snapshots = [];
  });

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
      root = null;
    }
    container?.remove();
    container = null;
  });

  async function renderWithProvider(
    children: ReactNode,
    props: Partial<DaemonSessionProviderProps> = {},
  ) {
    const defaultSessionId =
      props.autoConnect === true &&
      !Object.prototype.hasOwnProperty.call(props, 'sessionId') &&
      sdkMocks.sessions.length > 0
        ? (sdkMocks.sessions[0] as MinimalMockSession | undefined)?.sessionId
        : undefined;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect={true}
          autoReconnect={false}
          {...(defaultSessionId ? { sessionId: defaultSessionId } : {})}
          {...props}
        >
          {children}
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await wait(50);
      await flushPromises();
    });
  }

  it('attributes a same-model target session only after its configuration lands', async () => {
    const contextWithModel = (sessionId: string) =>
      vi.fn(async () => ({
        v: 1 as const,
        sessionId,
        workspaceCwd: '/mock-workspace',
        state: { models: { currentModelId: 'qwen4-max' } },
      }));
    const targetContext =
      createDeferred<Awaited<ReturnType<MinimalMockSession['context']>>>();
    sdkMocks.sessions.push(
      makeMockSession({
        sessionId: 'session-a',
        context: contextWithModel('session-a'),
      }),
      makeMockSession({
        sessionId: 'session-b',
        context: vi.fn(() => targetContext.promise),
      }),
    );
    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });
    expect(connection?.sessionId).toBe('session-a');
    expect(connection?.currentModel).toBe('qwen4-max');
    expect(connection?.currentModelSessionId).toBe('session-a');

    let loadB: Promise<void> | undefined;
    act(() => {
      loadB = actions!.loadSession('session-b').catch(() => undefined);
    });
    await act(async () => {
      await wait(5);
      await flushPromises();
    });
    expect(connection?.sessionId).toBe('session-b');
    expect(connection?.currentModel).toBe('qwen4-max');
    expect(connection?.currentModelSessionId).toBe('session-a');

    await act(async () => {
      targetContext.resolve({
        v: 1,
        sessionId: 'session-b',
        workspaceCwd: '/mock-workspace',
        state: { models: { currentModelId: 'qwen4-max' } },
      });
      await flushPromises();
    });
    await loadB;
    expect(connection?.sessionId).toBe('session-b');
    expect(connection?.currentModel).toBe('qwen4-max');
    expect(connection?.currentModelSessionId).toBe('session-b');
  });

  it.each([401, 403])(
    'clears the composer model attribution when the SSE stream fails with %d',
    async (status) => {
      const streamFailure = createDeferred<void>();
      sdkMocks.sessions.push(
        makeMockSession({
          sessionId: 'session-a',
          context: vi.fn(async () => ({
            v: 1 as const,
            sessionId: 'session-a',
            workspaceCwd: '/mock-workspace',
            state: { models: { currentModelId: 'qwen4-max' } },
          })),
          events: async function* authFailureEvents() {
            await streamFailure.promise;
            yield* [];
            throw Object.assign(new Error('Unauthorized'), { status });
          },
        }),
      );
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        autoReconnect: true,
      });
      await act(async () => {
        await flushPromises();
      });
      expect(connection?.sessionId).toBe('session-a');
      expect(connection?.currentModelSessionId).toBe('session-a');

      await act(async () => {
        streamFailure.resolve();
        await wait(20);
        await flushPromises();
      });

      expect(connection?.status).toBe('error');
      expect(connection?.sessionId).toBeUndefined();
      expect(connection?.currentModelSessionId).toBeUndefined();
    },
  );

  it('clears the composer model attribution when the SSE stream fails terminally', async () => {
    const streamFailure = createDeferred<void>();
    sdkMocks.sessions.push(
      makeMockSession({
        sessionId: 'session-a',
        context: vi.fn(async () => ({
          v: 1 as const,
          sessionId: 'session-a',
          workspaceCwd: '/mock-workspace',
          state: { models: { currentModelId: 'qwen4-max' } },
        })),
        events: async function* terminalErrorEvents() {
          await streamFailure.promise;
          yield* [];
          throw Object.assign(new Error('session gone'), { status: 410 });
        },
      }),
    );
    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });
    expect(connection?.sessionId).toBe('session-a');
    expect(connection?.currentModelSessionId).toBe('session-a');

    await act(async () => {
      streamFailure.resolve();
      await wait(20);
      await flushPromises();
    });

    expect(connection?.status).toBe('disconnected');
    expect(connection?.sessionId).toBeUndefined();
    expect(connection?.currentModelSessionId).toBeUndefined();
  });
});
