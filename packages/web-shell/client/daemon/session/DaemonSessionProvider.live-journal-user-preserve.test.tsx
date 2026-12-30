/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonEvent, DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import {
  DaemonSessionProvider,
  useDaemonTranscriptBlocks,
  useDaemonTranscriptHistory,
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
  getTranscriptPage?: typeof sdkMocks.getSessionTranscriptPage;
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
        sessionId: 'sess-live-preserve',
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
  overrides: Partial<MinimalMockSession> & {
    replaySnapshot: {
      compactedReplay: DaemonEvent[];
      liveJournal: DaemonEvent[];
    };
  },
): MinimalMockSession {
  let snapshotConsumed = false;
  const session: MinimalMockSession = {
    sessionId: 'sess-live-preserve',
    workspaceCwd: '/mock-workspace',
    clientId: 'client-reattach',
    state: {},
    eventEpoch: 'epoch-1',
    session: {
      sessionId: 'sess-live-preserve',
      workspaceCwd: '/mock-workspace',
      sourceType: 'default',
    },
    hasActivePrompt: true,
    historyHasMore: true,
    lastEventId: 50,
    replaySnapshotComplete: true,
    replayDegraded: false,
    consumeReplaySnapshot() {
      if (snapshotConsumed) return { compactedReplay: [], liveJournal: [] };
      snapshotConsumed = true;
      return session.replaySnapshot;
    },
    heartbeat: vi.fn(async () => ({ ok: true })),
    events: async function* idleEvents(options: { signal?: AbortSignal } = {}) {
      await new Promise<void>((resolve) =>
        options.signal?.addEventListener('abort', () => resolve(), {
          once: true,
        }),
      );
      yield* [];
    },
    setLastEventId(id) {
      if (id !== undefined) session.lastEventId = id;
    },
    supportedCommands: vi.fn(async () => {
      throw new Error('commands unavailable');
    }),
    context: vi.fn(async () => ({
      v: 1 as const,
      sessionId: 'sess-live-preserve',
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

describe('DaemonSessionProvider preserved opening user message across liveJournal truncation and repair', () => {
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
          autoConnect={true}
          sessionId="sess-live-preserve"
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

  it.each([true, false])(
    'pairs split Skill results only across a retained rewind anchor (%s)',
    async (sameAnchor) => {
      const rewind = createDeferred<void>();
      const sessionId = 'sess-live-preserve';
      const result = (record: string): DaemonEvent => ({
        v: 1,
        type: 'session_update',
        data: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'c',
          status: 'completed',
          _meta: {
            toolName: 'skill',
            'qwen.session.recordId': record,
            qwenTranscript: { sourceRecordIds: [record] },
          },
        },
      });
      const newer: DaemonEvent = {
        v: 1,
        type: 'session_update',
        data: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'remove' },
          _meta: {
            'qwen.session.recordId': 'new',
            qwenTranscript: { sourceRecordIds: ['new'] },
          },
        },
      };
      const timing: DaemonEvent = {
        v: 1,
        type: 'session_update',
        data: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: {
            timing: {
              kind: 'tool',
              toolName: 'skill',
              callId: 'c',
              toolStatus: 'success',
              durationMs: 0,
            },
          },
        },
      };
      sdkMocks.sessions.push(
        makeMockSession({
          getTranscriptPage: sdkMocks.getSessionTranscriptPage,
          hasActivePrompt: false,
          replaySnapshot: {
            compactedReplay: [result('r'), newer],
            liveJournal: [],
          },
          async *events(options) {
            await rewind.promise;
            yield {
              v: 1,
              id: 51,
              type: 'session_rewound',
              data: {
                sessionId,
                promptId: 'target',
                targetTurnIndex: 1,
                filesChanged: [],
                filesFailed: [],
                replay: sameAnchor ? [result('r')] : [newer, result('r')],
              },
            };
            await new Promise<void>((resolve) =>
              options?.signal?.addEventListener('abort', () => resolve(), {
                once: true,
              }),
            );
          },
        }),
      );
      sdkMocks.getSessionTranscriptPage
        .mockResolvedValueOnce({
          v: 1,
          sessionId,
          events: [],
          hasMore: true,
          nextCursor: 'older',
        })
        .mockResolvedValueOnce({
          v: 1,
          sessionId,
          events: [timing],
          hasMore: false,
        });
      let blocks: readonly DaemonTranscriptBlock[] = [];
      let history: ReturnType<typeof useDaemonTranscriptHistory>;
      function Harness() {
        blocks = useDaemonTranscriptBlocks();
        history = useDaemonTranscriptHistory();
        return null;
      }
      await renderWithProvider(<Harness />, { historyPageSize: 2 });
      expect(blocks).toHaveLength(2);
      expect(sdkMocks.getSessionTranscriptPage).not.toHaveBeenCalled();
      await act(async () => {
        rewind.resolve();
        await flushPromises();
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(blocks[0]?.sourceRecordIds).toEqual([sameAnchor ? 'r' : 'new']);
      for (let page = 0; page < 2; page++) {
        await act(async () => {
          await history.loadMore();
          await flushPromises();
        });
      }
      expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledTimes(2);
      const tool = blocks.find((block) => block.kind === 'tool');
      expect(tool?.sourceRecordIds).toEqual(['r']);
      expect(tool?.durationMs).toBe(sameAnchor ? 0 : undefined);
    },
  );

  it('displays the preserved opening user prompt while the truncated turn runs and does not duplicate it after live-journal repair', async () => {
    const terminalGate = createDeferred<void>();
    const promptId = 'webui_promoted-after-compress';
    const compressReplay: DaemonEvent[] = [
      {
        id: 39,
        v: 1,
        type: 'session_update',
        promptId: 'prompt-compress',
        data: {
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: '/compress' },
            _meta: { 'qwen.session.recordId': 'rec-compress' },
          },
        },
      },
      {
        id: 44,
        v: 1,
        type: 'session_update',
        promptId: 'prompt-compress',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'Context compressed (555330 -> ~4597).',
            },
            _meta: {
              source: 'slash_command',
              contextCompression: {
                phase: 'done',
                originalTokenCount: 555330,
                newTokenCount: 4597,
              },
            },
          },
        },
      },
      {
        id: 45,
        v: 1,
        type: 'turn_complete',
        promptId: 'prompt-compress',
        data: { promptId: 'prompt-compress', stopReason: 'end_turn' },
      },
    ];
    const openingUserEvent: DaemonEvent = {
      id: 47,
      v: 1,
      type: 'session_update',
      promptId,
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'handle comments and CI' },
          _meta: { source: 'bridge-echo' },
        },
      },
    };
    const terminalEvent: DaemonEvent = {
      id: 51,
      v: 1,
      type: 'turn_complete',
      promptId,
      data: { promptId, stopReason: 'end_turn' },
    };

    const initialSession = makeMockSession({
      lastEventId: 50,
      replaySnapshot: {
        compactedReplay: compressReplay,
        liveJournal: [
          openingUserEvent,
          {
            v: 1,
            type: 'history_truncated',
            promptId,
            data: {
              reason: 'replay_window_exceeded',
              scope: 'live_journal',
              truncatedEvents: 2944,
              retainedEvents: 3954,
              maxBytes: 2 * 1024 * 1024,
              maxEvents: 10000,
              fullTranscriptAvailable: true,
              recordId: 'rec-compress',
            },
          },
          {
            id: 50,
            v: 1,
            type: 'session_update',
            promptId,
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'working tail' },
              },
            },
          },
        ],
      },
      events: async function* streamEvents(
        options: { signal?: AbortSignal } = {},
      ) {
        await Promise.race([
          terminalGate.promise,
          new Promise<void>((resolve) =>
            options.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          ),
        ]);
        if (options.signal?.aborted) return;
        yield terminalEvent;
        await new Promise<void>((resolve) =>
          options.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        );
      },
    });

    const repairedSession = makeMockSession({
      hasActivePrompt: false,
      lastEventId: 51,
      replaySnapshot: {
        compactedReplay: [
          ...compressReplay,
          openingUserEvent,
          {
            id: 50,
            v: 1,
            type: 'session_update',
            promptId,
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'complete repaired answer' },
              },
            },
          },
          terminalEvent,
        ],
        liveJournal: [],
      },
    });

    sdkMocks.sessions.push(initialSession, repairedSession);

    let blocks: readonly DaemonTranscriptBlock[] = [];
    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />);

    const runningUserBlocks = blocks.filter(
      (b) => b.kind === 'user' && b.text === 'handle comments and CI',
    );
    expect(runningUserBlocks).toHaveLength(1);
    const openingIdx = blocks.indexOf(runningUserBlocks[0]!);
    const truncIdx = blocks.findIndex(
      (b) => b.kind === 'status' && b.source === 'history_truncated',
    );
    expect(openingIdx).toBeGreaterThan(-1);
    expect(truncIdx).toBeGreaterThan(openingIdx);

    await act(async () => {
      terminalGate.resolve();
      await flushPromises();
      await new Promise((resolve) => setTimeout(resolve, 30));
      await flushPromises();
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(2);
    const repairedUserBlocks = blocks.filter(
      (b) => b.kind === 'user' && b.text === 'handle comments and CI',
    );
    expect(repairedUserBlocks).toHaveLength(1);
    expect(
      blocks.some(
        (b) => b.kind === 'status' && b.source === 'history_truncated',
      ),
    ).toBe(false);
    expect(
      blocks.some(
        (b) => b.kind === 'assistant' && b.text === 'complete repaired answer',
      ),
    ).toBe(true);
  });
});
