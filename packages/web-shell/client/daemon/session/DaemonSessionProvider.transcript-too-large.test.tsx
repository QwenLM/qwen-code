/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DaemonHttpError, type DaemonEvent } from '@qwen-code/sdk/daemon';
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

function tooLargeError(sessionId: string): DaemonHttpError {
  const message = `Transcript snapshot for session ${sessionId} is too large to index`;
  return new DaemonHttpError(
    413,
    {
      error: message,
      code: 'transcript_too_large',
      sessionId,
      snapshotSize: 1073741825,
      maxBytes: 1073741824,
    },
    message,
  );
}

async function* tooLargeEvents(sessionId: string): AsyncGenerator<DaemonEvent> {
  await Promise.resolve();
  yield* [];
  throw tooLargeError(sessionId);
}

describe('DaemonSessionProvider transcript-too-large recovery lifecycle', () => {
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
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect={true}
          autoReconnect={false}
          sessionId="big-1"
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

  /** Drive the provider to the terminal-413 recovery state for `big-1`. */
  async function mountRecoveryCard() {
    sdkMocks.sessions.push(
      makeMockSession({ events: () => tooLargeEvents('big-1') }),
    );
    await renderWithProvider(<Harness />);
    expect(connection?.transcriptTooLarge?.sessionId).toBe('big-1');
  }

  async function reopen(): Promise<void> {
    let pending!: Promise<void>;
    await act(async () => {
      pending = actions!.loadSession('big-1');
      void pending.catch(() => undefined);
      await wait(50);
      await flushPromises();
    });
    return pending;
  }

  it('keeps the recovery flag when a reopen fails with a server error', async () => {
    await mountRecoveryCard();
    sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
      new DaemonHttpError(500, { error: 'reopen exploded' }, 'reopen exploded'),
    );
    await expect(reopen()).rejects.toThrow('reopen exploded');

    // Dropping the flag here unmounts the recovery card, which owns the only
    // inline error surface for the failed reopen.
    expect(connection?.transcriptTooLarge?.sessionId).toBe('big-1');
    expect(connection?.errorStatus).toBe(500);
  });

  it('keeps the recovery flag when a reopen hits restore_in_progress', async () => {
    await mountRecoveryCard();
    sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        { error: 'Restore already running', code: 'restore_in_progress' },
        'Restore already running',
      ),
    );
    await expect(reopen()).rejects.toThrow('Restore already running');

    expect(connection?.transcriptTooLarge?.sessionId).toBe('big-1');
    expect(connection?.errorStatus).toBe(409);
  });

  it('retires the recovery flag once the reopen actually loads', async () => {
    await mountRecoveryCard();
    sdkMocks.sessions.push(makeMockSession());
    await expect(reopen()).resolves.toBeUndefined();

    // Retention is keyed on the attempt, not permanent: a fulfilled load must
    // take the card down, otherwise it would sit on top of the opened session.
    expect(connection?.transcriptTooLarge).toBeUndefined();
    expect(connection?.sessionId).toBe('big-1');
  });

  it('drops the recovery flag when a different session is loaded', async () => {
    await mountRecoveryCard();
    sdkMocks.sessions.push(makeMockSession({ sessionId: 'other-1' }));
    let switched!: Promise<void>;
    await act(async () => {
      switched = actions!.loadSession('other-1');
      void switched.catch(() => undefined);
      await wait(50);
      await flushPromises();
    });
    await expect(switched).resolves.toBeUndefined();

    // Retention is keyed on the session: a stale card must not sit over the
    // session the user just selected, not even for the connecting frame the
    // switch action publishes before the provider starts its load.
    expect(connection?.transcriptTooLarge).toBeUndefined();
    expect(connection?.sessionId).toBe('other-1');
    expect(
      snapshots.some(
        (s) =>
          s.status === 'connecting' &&
          s.transcriptTooLarge?.sessionId === 'big-1',
      ),
    ).toBe(false);
  });

  it('drops the recovery flag when a workspace session is created', async () => {
    await mountRecoveryCard();
    sdkMocks.sessions.push(makeMockSession({ sessionId: 'created-1' }));
    await act(async () => {
      await actions!.createSession();
      await wait(50);
      await flushPromises();
    });

    expect(connection?.transcriptTooLarge).toBeUndefined();
    expect(connection?.sessionId).toBe('created-1');
  });

  it('surfaces transcript-too-large for a non-retryable standalone load rejection', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });
    const tooLarge = new DaemonHttpError(
      413,
      {
        error:
          'Transcript snapshot for session standalone-big is too large to index',
        code: 'transcript_too_large',
        sessionId: 'standalone-big',
        snapshotSize: 1073741825,
        maxBytes: 1073741824,
        retryable: false,
      },
      'Transcript snapshot for session standalone-big is too large to index',
    );
    sdkMocks.MockDaemonSessionClient.loadStandalone.mockRejectedValueOnce(
      tooLarge,
    );
    await renderWithProvider(<Harness />, {
      sessionId: 'standalone-big',
      sessionContext: { kind: 'standalone' },
    });

    expect(connection?.status).toBe('error');
    expect(connection?.transcriptTooLarge?.sessionId).toBe('standalone-big');
    expect(connection?.transcriptTooLarge?.snapshotSize).toBe(1073741825);
  });
});
