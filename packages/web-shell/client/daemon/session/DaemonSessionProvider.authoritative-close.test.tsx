/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import {
  DaemonSessionProvider,
  useDaemonConnection,
  type DaemonConnectionState,
  type DaemonSessionProviderProps,
} from './DaemonSessionProvider.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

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
        sessionId: 'sess-authoritative-close',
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

function makeClosedSession(): MinimalMockSession {
  const session: MinimalMockSession = {
    sessionId: 'sess-authoritative-close',
    workspaceCwd: '/mock-workspace',
    clientId: 'client-close',
    state: {},
    eventEpoch: 'epoch-1',
    session: {
      sessionId: 'sess-authoritative-close',
      workspaceCwd: '/mock-workspace',
      sourceType: 'default',
    },
    hasActivePrompt: false,
    historyHasMore: false,
    lastEventId: 10,
    replaySnapshotComplete: true,
    replayDegraded: false,
    replaySnapshot: { compactedReplay: [], liveJournal: [] },
    consumeReplaySnapshot() {
      return { compactedReplay: [], liveJournal: [] };
    },
    heartbeat: vi.fn(async () => ({ ok: true })),
    events: async function* closedEvents() {
      yield {
        id: 11,
        v: 1,
        type: 'session_closed',
        data: { reason: 'client_close' },
      };
    },
    setLastEventId() {},
    supportedCommands: vi.fn(async () => {
      throw new Error('commands unavailable');
    }),
    context: vi.fn(async () => ({
      v: 1 as const,
      sessionId: 'sess-authoritative-close',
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
  };
  return session;
}

describe('DaemonSessionProvider authoritative close', () => {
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
          sessionId="sess-authoritative-close"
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

  it('marks the connection closed without reconnecting on session_closed', async () => {
    sdkMocks.sessions.push(makeClosedSession());
    let connection: DaemonConnectionState | undefined;
    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoReconnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      await flushPromises();
    });
    await act(async () => {
      await flushPromises();
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
    expect(connection?.status).toBe('disconnected');
    expect(connection?.sessionId).toBeUndefined();
    expect(connection?.sessionClosed).toBe(true);
  });
});
