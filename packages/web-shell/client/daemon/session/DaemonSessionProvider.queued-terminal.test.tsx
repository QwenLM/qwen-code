/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonEvent, DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import {
  DaemonSessionProvider,
  useDaemonActions,
  useDaemonConnection,
  useDaemonPromptSettled,
  useDaemonPromptStatus,
  useDaemonTranscriptBlocks,
  type DaemonConnectionState,
  type DaemonPromptSettledEvent,
  type DaemonPromptStatus,
  type DaemonSessionActions,
  type DaemonSessionProviderProps,
} from './DaemonSessionProvider.js';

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
  submitPrompt: () => Promise<{ promptId: string; lastEventId: number }>;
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
        features: ['session_transcript_pagination'],
      });
      getSessionTranscriptPage.mockReset();
      getSessionTranscriptPage.mockResolvedValue({
        v: 1,
        sessionId: 'sess-queued',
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
  sessionId: string,
  overrides: Partial<MinimalMockSession> & {
    replaySnapshot: {
      compactedReplay: DaemonEvent[];
      liveJournal: DaemonEvent[];
    };
  },
): MinimalMockSession {
  let snapshotConsumed = false;
  const session: MinimalMockSession = {
    sessionId,
    workspaceCwd: '/mock-workspace',
    clientId: 'client-queued',
    state: {},
    eventEpoch: 'epoch-1',
    session: {
      sessionId,
      workspaceCwd: '/mock-workspace',
      sourceType: 'default',
    },
    hasActivePrompt: true,
    historyHasMore: false,
    lastEventId: 1,
    replaySnapshotComplete: true,
    replayDegraded: false,
    consumeReplaySnapshot() {
      if (snapshotConsumed) return { compactedReplay: [], liveJournal: [] };
      snapshotConsumed = true;
      return session.replaySnapshot;
    },
    heartbeat: vi.fn(async () => ({ ok: true })),
    events: async function* idleEvents(options: { signal?: AbortSignal } = {}) {
      await new Promise<void>((resolve) => {
        if (options.signal?.aborted) {
          resolve();
          return;
        }
        options.signal?.addEventListener('abort', () => resolve(), {
          once: true,
        });
      });
      yield* [];
    },
    submitPrompt: vi.fn(async () => ({
      promptId: 'prompt-1',
      lastEventId: 0,
    })),
    setLastEventId(id) {
      if (id !== undefined) session.lastEventId = id;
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

describe('DaemonSessionProvider queued prompt terminals', () => {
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
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    if (container) {
      container.remove();
      container = null;
    }
    fetchSpy?.mockRestore();
    fetchSpy = null;
  });

  async function renderWithProvider(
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
          autoConnect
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

  it('forwards queuedOnly live terminals as queued settlements', async () => {
    const session = makeMockSession('sess-queued', {
      hasActivePrompt: false,
      lastEventId: 1,
      replaySnapshot: { compactedReplay: [], liveJournal: [] },
      events: async function* queuedTerminals(
        options: { signal?: AbortSignal } = {},
      ) {
        yield {
          id: 2,
          v: 1,
          type: 'turn_complete',
          promptId: 'queued-complete',
          data: {
            promptId: 'queued-complete',
            stopReason: 'cancelled',
            queuedOnly: true,
          },
        };
        yield {
          id: 3,
          v: 1,
          type: 'turn_error',
          promptId: 'queued-error',
          data: {
            promptId: 'queued-error',
            message: 'queued failed',
            queuedOnly: true,
          },
        };
        yield {
          id: 4,
          v: 1,
          type: 'turn_complete',
          promptId: 'normal-complete',
          data: { promptId: 'normal-complete', stopReason: 'end_turn' },
        };
        await new Promise<void>((resolve) => {
          if (options.signal?.aborted) {
            resolve();
            return;
          }
          options.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
      },
    });
    sdkMocks.sessions.push(session);
    const settlements: DaemonPromptSettledEvent[] = [];

    function Harness() {
      useDaemonPromptSettled((event) => settlements.push(event));
      return null;
    }

    await renderWithProvider(<Harness />, {
      sessionId: 'sess-queued',
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await flushPromises();
      await new Promise((resolve) => setTimeout(resolve, 20));
      await flushPromises();
    });

    expect(settlements).toEqual([
      expect.objectContaining({
        promptId: 'queued-complete',
        outcome: 'cancelled',
        queued: true,
      }),
      expect.objectContaining({
        promptId: 'queued-error',
        outcome: 'failed',
        queued: true,
      }),
      expect.objectContaining({
        promptId: 'normal-complete',
        outcome: 'completed',
      }),
    ]);
    expect(settlements[2]).not.toHaveProperty('queued');
  });

  it('does not close streaming assistant on queuedOnly replay terminals', async () => {
    const session = makeMockSession('sess-replay', {
      hasActivePrompt: true,
      lastEventId: 5,
      replaySnapshot: {
        compactedReplay: [
          {
            id: 1,
            v: 1,
            type: 'session_update',
            promptId: 'active-turn',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'partial ' },
              },
            },
          },
          {
            id: 2,
            v: 1,
            type: 'turn_complete',
            promptId: 'queued-complete',
            data: {
              promptId: 'queued-complete',
              stopReason: 'cancelled',
              queuedOnly: true,
            },
          },
          {
            id: 3,
            v: 1,
            type: 'turn_error',
            promptId: 'queued-error',
            data: {
              promptId: 'queued-error',
              message: 'queued failed',
              queuedOnly: true,
            },
          },
          {
            id: 4,
            v: 1,
            type: 'session_update',
            promptId: 'active-turn',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'continued' },
              },
            },
          },
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    const replayDrained = createDeferred<void>();
    session.events = async function* replayComplete(
      options: { signal?: AbortSignal } = {},
    ) {
      yield {
        v: 1,
        type: 'replay_complete',
        data: { replayedCount: 0, lastReplayedEventId: 5 },
      };
      replayDrained.resolve();
      await new Promise<void>((resolve) => {
        if (options.signal?.aborted) {
          resolve();
          return;
        }
        options.signal?.addEventListener('abort', () => resolve(), {
          once: true,
        });
      });
    };
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      sessionId: 'sess-replay',
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await replayDrained.promise;
      await flushPromises();
    });

    const assistants = blocks.filter((block) => block.kind === 'assistant');
    expect(assistants).toHaveLength(1);
    expect(assistants[0]).toMatchObject({
      text: 'partial continued',
      streaming: true,
    });
    expect(
      blocks.some(
        (block) =>
          block.kind === 'error' && block.text.includes('queued failed'),
      ),
    ).toBe(false);
  });

  it('keeps active streaming, retry, and recovery state across live queued terminals', async () => {
    const queuedGate = createDeferred<void>();
    const contextCalls = vi.fn(async () => ({
      v: 1 as const,
      sessionId: 'sess-live-queued',
      workspaceCwd: '/mock-workspace',
      state: {},
      recovery: { canContinue: false },
    }));
    const session = makeMockSession('sess-live-queued', {
      hasActivePrompt: true,
      lastEventId: 2,
      replaySnapshot: {
        compactedReplay: [
          {
            id: 1,
            v: 1,
            type: 'session_update',
            promptId: 'active-other-client',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'active streaming ' },
              },
            },
          },
        ],
        liveJournal: [],
      },
      submitPrompt: vi.fn(async () => ({
        promptId: 'queued-local',
        lastEventId: 2,
      })),
      context: contextCalls as unknown as MinimalMockSession['context'],
      events: async function* liveQueuedTerminals(
        options: { signal?: AbortSignal } = {},
      ) {
        yield {
          v: 1,
          type: 'replay_complete',
          data: { replayedCount: 0, lastReplayedEventId: 2 },
        };
        yield {
          id: 3,
          v: 1,
          type: 'retry_status',
          data: {
            sessionId: 'sess-live-queued',
            active: true,
            attempt: 1,
            maxRetries: 3,
            delayMs: 100,
            retryAt: 123,
          },
        };
        await queuedGate.promise;
        if (options.signal?.aborted) return;
        yield {
          id: 4,
          v: 1,
          type: 'turn_complete',
          promptId: 'queued-other',
          data: {
            promptId: 'queued-other',
            stopReason: 'cancelled',
            queuedOnly: true,
          },
        };
        yield {
          id: 5,
          v: 1,
          type: 'turn_error',
          promptId: 'queued-local',
          data: {
            promptId: 'queued-local',
            message: 'queued failed',
            queuedOnly: true,
          },
        };
        await new Promise<void>((resolve) => {
          if (options.signal?.aborted) {
            resolve();
            return;
          }
          options.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
      },
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let promptStatus: DaemonPromptStatus = 'idle';

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      blocks = useDaemonTranscriptBlocks();
      promptStatus = useDaemonPromptStatus();
      return null;
    }

    await renderWithProvider(<Harness />, {
      sessionId: 'sess-live-queued',
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await flushPromises();
      await new Promise((resolve) => setTimeout(resolve, 20));
      await flushPromises();
    });
    expect(blocks.filter((block) => block.kind === 'assistant')).toMatchObject([
      { text: 'active streaming ', streaming: true },
    ]);
    expect(connection?.retryStatus).toBeTruthy();
    if (!actions) throw new Error('actions were not initialized');

    let localPrompt = Promise.resolve<unknown>(undefined);
    await act(async () => {
      localPrompt = actions!.sendPrompt('queued local', {
        optimisticUserMessage: false,
      });
      localPrompt.catch(() => undefined);
      await flushPromises();
    });
    const localPromptOutcome = localPrompt.catch((error: unknown) => error);
    const contextCallsBefore = contextCalls.mock.calls.length;
    const promptStatusBefore = promptStatus;

    await act(async () => {
      queuedGate.resolve();
      await flushPromises();
      await new Promise((resolve) => setTimeout(resolve, 20));
      await flushPromises();
    });
    expect(await localPromptOutcome).toBeInstanceOf(Error);

    const assistants = blocks.filter((block) => block.kind === 'assistant');
    expect(assistants).toHaveLength(1);
    expect(assistants[0]).toMatchObject({
      text: 'active streaming ',
      streaming: true,
    });
    expect(
      blocks.some(
        (block) =>
          block.kind === 'error' && block.text.includes('queued failed'),
      ),
    ).toBe(false);
    expect(connection?.retryStatus).toBeTruthy();
    expect(contextCalls.mock.calls.length).toBe(contextCallsBefore);
    expect(promptStatus).toBe(promptStatusBefore);
  });

  it('marks locally bound queued replay settlements with queued: true', async () => {
    const resyncGate = createDeferred<void>();
    const firstSession = makeMockSession('sess-replay-queued', {
      hasActivePrompt: false,
      lastEventId: 1,
      replaySnapshot: { compactedReplay: [], liveJournal: [] },
      submitPrompt: vi.fn(async () => ({
        promptId: 'queued-replay-local',
        lastEventId: 1,
      })),
      events: async function* resyncAfterReplay(
        options: { signal?: AbortSignal } = {},
      ) {
        yield {
          v: 1,
          type: 'replay_complete',
          data: { replayedCount: 0, lastReplayedEventId: 1 },
        };
        await resyncGate.promise;
        if (options.signal?.aborted) return;
        yield {
          id: 2,
          v: 1,
          type: 'state_resync_required',
          data: { reason: 'ring_evicted' },
        };
        await new Promise<void>((resolve) => {
          if (options.signal?.aborted) {
            resolve();
            return;
          }
          options.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
      },
    });
    const secondSession = makeMockSession('sess-replay-queued', {
      hasActivePrompt: false,
      lastEventId: 3,
      replaySnapshot: {
        compactedReplay: [
          {
            id: 3,
            v: 1,
            type: 'turn_error',
            promptId: 'queued-replay-local',
            data: {
              promptId: 'queued-replay-local',
              message: 'queued replay failed',
              queuedOnly: true,
            },
          },
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(firstSession, secondSession);
    const settlements: DaemonPromptSettledEvent[] = [];
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      useDaemonPromptSettled((event) => settlements.push(event));
      return null;
    }

    await renderWithProvider(<Harness />, {
      sessionId: 'sess-replay-queued',
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    if (!actions) throw new Error('actions were not initialized');
    let localPrompt = Promise.resolve<unknown>(undefined);
    await act(async () => {
      localPrompt = actions!.sendPrompt('queued replay', {
        optimisticUserMessage: false,
      });
      localPrompt.catch(() => undefined);
      await flushPromises();
    });
    const outcome = localPrompt.catch((error: unknown) => error);
    await act(async () => {
      resyncGate.resolve();
      await flushPromises();
    });
    await vi.waitFor(
      () =>
        expect(settlements).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              promptId: 'queued-replay-local',
              outcome: 'failed',
              queued: true,
              replay: true,
            }),
          ]),
        ),
      { timeout: 5_000 },
    );
    expect(await outcome).toBeInstanceOf(Error);
  });
});
