/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonEvent,
  DaemonSessionContextStatus,
  DaemonSessionStatsStatus,
  DaemonSessionSummary,
  DaemonSessionTurnIndexPage,
} from '@qwen-code/sdk/daemon';
import {
  DaemonSessionProvider,
  useDaemonActions,
  useDaemonConnection,
  useDaemonTurnNavigationState,
  type DaemonConnectionState,
  type DaemonSessionActions,
  type DaemonTurnNavigationSnapshot,
} from './DaemonSessionProvider.js';
import { DaemonWorkspaceProvider } from '../workspace/DaemonWorkspaceProvider.js';
import {
  fetchSessionStatsDeduped,
  fetchSessionStatusDeduped,
  fetchTurnIndexPageDeduped,
} from './in-flight-dedup.js';
import { useSessionArtifacts } from '../../hooks/useSessionArtifacts.js';
import { useSessionSources } from '../../hooks/useSessionSources.js';
import { useBackgroundTasks } from '../../hooks/useBackgroundTasks.js';
import { useEnvironmentSubSessions } from '../../hooks/useSubSessionTasks.js';
import { restoreSessionStatusSummary } from '../../hooks/use-session-pr-header-sync.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface EventQueue {
  push: (event: DaemonEvent) => void;
  end: () => void;
  iterate: (opts?: {
    onEpoch?: (epoch: string) => void;
  }) => AsyncGenerator<DaemonEvent, void, unknown>;
}

function createEventQueue(): EventQueue {
  const buffered: DaemonEvent[] = [];
  let waiting: Deferred<IteratorResult<DaemonEvent>> | undefined;
  let closed = false;
  return {
    push(event) {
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
    async *iterate(opts) {
      opts?.onEpoch?.('epoch-1');
      while (true) {
        if (buffered.length > 0) {
          yield buffered.shift()!;
          continue;
        }
        if (closed) return;
        waiting = createDeferred<IteratorResult<DaemonEvent>>();
        const next = await waiting.promise;
        if (next.done) return;
        yield next.value;
      }
    },
  };
}

const sdkMocks = vi.hoisted(() => {
  const load = vi.fn();
  const resume = vi.fn();
  const createOrAttach = vi.fn();
  const capabilities = vi.fn();
  const brand = vi.fn();
  const workspaceProviders = vi.fn();
  const workspaceSkills = vi.fn();
  const workspaceConfigSkills = vi.fn();
  const workspaceRuntimeSkills = vi.fn();
  const workspaceMcp = vi.fn();
  const workspaceGit = vi.fn();
  const listWorkspaceSessions = vi.fn();
  const listSessions = vi.fn();
  const workspaceByCwd = vi.fn();
  const getPendingPrompts = vi.fn();
  const getSessionTranscriptPage = vi.fn();
  const sessionStatus = vi.fn();
  const sessionStats = vi.fn();

  const listWorkspaceSessionsPage = vi.fn();
  const workspaceList = vi.fn();
  const listPendingPrompts = vi.fn();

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
    listWorkspaceSessionsPage = listWorkspaceSessionsPage;
    listSessions = listSessions;
    listWorkspaces = workspaceList;
    workspaceByCwd = workspaceByCwd;
    getPendingPrompts = getPendingPrompts;
    listPendingPrompts = listPendingPrompts;
    getSessionTranscriptPage = getSessionTranscriptPage;
    sessionStatus = sessionStatus;
    sessionStats = sessionStats;
    subscribeWorkspaceEvents = vi.fn(() => (async function* () {})());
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
    workspaceGit,
    listSessions,
    listWorkspaceSessionsPage,
    workspaceByCwd,
    sessionStatus,
    sessionStats,
    MockDaemonClient,
    MockDaemonSessionClient,
    reset() {
      load.mockReset();
      resume.mockReset();
      createOrAttach.mockReset();
      capabilities.mockReset().mockResolvedValue({
        workspaceCwd: '/mock-workspace',
        features: [
          'session_artifacts',
          'session_sources',
          'session_tasks',
          'session_sub_session_send',
          'session_turn_navigation',
          'session_mid_turn_query',
          'session_prompt',
        ],
      });
      brand.mockReset().mockResolvedValue({});
      workspaceProviders.mockReset().mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        providers: [],
      });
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
      workspaceMcp.mockReset().mockResolvedValue({ servers: [] });
      workspaceGit.mockReset().mockResolvedValue({
        isGitRepo: true,
        branch: 'main',
      });
      listWorkspaceSessions.mockReset().mockResolvedValue({ sessions: [] });
      listWorkspaceSessionsPage.mockReset().mockResolvedValue({ sessions: [] });
      listSessions.mockReset().mockResolvedValue({ sessions: [] });
      workspaceList.mockReset().mockResolvedValue({ workspaces: [] });
      listPendingPrompts.mockReset().mockResolvedValue({ prompts: [] });
      getPendingPrompts.mockReset().mockResolvedValue({ prompts: [] });
      getSessionTranscriptPage.mockReset().mockResolvedValue({
        v: 1,
        sessionId: 'sess-1',
        events: [],
        hasMore: false,
      });
      sessionStatus.mockReset().mockResolvedValue({
        sessionId: 'sess-1',
        workspaceCwd: '/mock-workspace',
        clientCount: 1,
        hasActivePrompt: false,
      });
      sessionStats.mockReset().mockResolvedValue({
        v: 1,
        sessionId: 'sess-1',
      });
      workspaceByCwd.mockReset().mockImplementation(() => ({
        workspaceProviders,
        workspaceSkills,
        workspaceConfigSkills,
        workspaceRuntimeSkills,
        workspaceMcp,
        workspaceGit,
        listSessions,
        listWorkspaceSessionsPage,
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

function createContextPayload(sessionId: string): DaemonSessionContextStatus {
  return {
    v: 1,
    sessionId,
    workspaceCwd: '/mock-workspace',
    state: {
      currentModel: 'qwen-test',
      models: [],
      modes: [],
      configOptions: [
        {
          id: 'mode',
          name: 'Mode',
          type: 'select',
          currentValue: 'default',
          options: [{ value: 'default', name: 'Default' }],
        },
      ],
    },
  } as unknown as DaemonSessionContextStatus;
}

function createMockSession(
  sessionId: string,
  options: { attached: boolean; queue?: EventQueue },
) {
  const queue = options.queue ?? createEventQueue();
  const context = vi.fn().mockResolvedValue(createContextPayload(sessionId));
  const supportedCommands = vi.fn().mockResolvedValue({
    availableCommands: [],
    availableSkills: [],
  });
  const goal = vi.fn().mockResolvedValue({
    snapshot: { v: 2, goal: null, activity: 'idle' },
  });
  const artifacts = vi.fn().mockResolvedValue({ artifacts: [] });
  const listSources = vi.fn().mockResolvedValue({ revision: 1, sources: [] });
  const listAttachments = vi.fn().mockResolvedValue([]);
  const tasks = vi.fn().mockResolvedValue({ tasks: [] });
  const workflowTasks = vi.fn().mockResolvedValue({ tasks: [] });
  const stats = vi.fn().mockResolvedValue({
    v: 1,
    sessionId,
  } as DaemonSessionStatsStatus);
  const getMidTurnMessages = vi.fn().mockResolvedValue({
    messages: [],
    revision: 1,
  });
  const getTurnIndexPage = vi.fn().mockResolvedValue({
    v: 1,
    sessionId,
    turns: [],
    totalTurns: 0,
    hasMore: false,
  } as unknown as DaemonSessionTurnIndexPage);
  const getTranscriptPage = vi.fn().mockResolvedValue({
    v: 1,
    sessionId,
    events: [],
    hasMore: false,
  });
  const detach = vi.fn().mockResolvedValue(undefined);
  const consumeReplaySnapshot = vi.fn(() => ({
    compactedReplay: [],
    liveJournal: [],
    lifecycleReplay: [],
  }));

  const session = {
    sessionId,
    clientId: 'client-1',
    workspaceCwd: '/mock-workspace',
    client: {
      createOrAttachSession: sdkMocks.createOrAttach,
    },
    session: {
      sessionId,
      attached: options.attached,
      workspaceCwd: '/mock-workspace',
      createdAt: '2026-12-17T00:00:00.000Z',
    },
    hasActivePrompt: false,
    backgroundTurn: undefined,
    hasRunningBackgroundTasks: false,
    historyHasMore: false,
    replayPartial: false,
    replayDegraded: false,
    lastEventId: undefined,
    restoredArtifacts: undefined,
    replaySnapshot: {
      compactedReplay: [],
      liveJournal: [],
      lifecycleReplay: [],
    },
    consumeReplaySnapshot,
    context,
    supportedCommands,
    goal,
    artifacts,
    listSources,
    listAttachments,
    tasks,
    workflowTasks,
    stats,
    getMidTurnMessages,
    getTurnIndexPage,
    getTranscriptPage,
    detach,
    events: vi.fn((opts?: { onEpoch?: (epoch: string) => void }) =>
      queue.iterate(opts),
    ),
    prompt: vi.fn().mockResolvedValue({ accepted: true }),
    submitPrompt: vi.fn().mockResolvedValue({ accepted: true }),
    updateMetadata: vi.fn().mockResolvedValue(undefined),
  };

  return { session, queue };
}

interface ProbeState {
  connection: DaemonConnectionState;
  actions: DaemonSessionActions;
  turnNav: DaemonTurnNavigationSnapshot;
  artifactsHydrated: boolean;
  sourcesHydrated: boolean;
  refreshArtifacts: () => Promise<void>;
  refreshSources: () => Promise<void>;
}

function HydrationProbe({
  onUpdate,
  tasksRefreshTrigger = 0,
}: {
  onUpdate: (state: ProbeState) => void;
  tasksRefreshTrigger?: number;
}) {
  const connection = useDaemonConnection();
  const actions = useDaemonActions();
  const turnNav = useDaemonTurnNavigationState();
  const artifacts = useSessionArtifacts();
  const sources = useSessionSources();
  useBackgroundTasks(
    connection.sessionId,
    '',
    false,
    connection.status === 'connected',
    tasksRefreshTrigger,
    false,
    undefined,
    '',
    undefined,
    connection.freshEmptySession === true,
  );
  useEnvironmentSubSessions({
    connection,
    tasksSupported: true,
    onSelectSession: () => undefined,
  });
  onUpdate({
    connection,
    actions,
    turnNav,
    artifactsHydrated: artifacts.hydrated,
    sourcesHydrated: sources.hydrated,
    refreshArtifacts: artifacts.refresh,
    refreshSources: sources.refresh,
  });
  return null;
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe('fresh empty session hydration & in-flight deduplication', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    sdkMocks.reset();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
      setTimeout(() => cb(0), 0),
    );
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('marks replayed frames so an attached session issues one turn-index GET', async () => {
    const queue = createEventQueue();
    const { session } = createMockSession('sess-replay-flag', {
      attached: true,
      queue,
    });
    // A resumed stream replays frames after this cursor.
    session.lastEventId = 7;
    sdkMocks.load.mockResolvedValueOnce(session);

    await act(async () => {
      root.render(
        <DaemonWorkspaceProvider baseUrl="http://daemon.test">
          <DaemonSessionProvider
            baseUrl="http://daemon.test"
            workspaceCwd="/mock-workspace"
            sessionId="sess-replay-flag"
            autoConnect
          >
            <HydrationProbe onUpdate={() => {}} />
          </DaemonSessionProvider>
        </DaemonWorkspaceProvider>,
      );
    });
    await flushMicrotasks();
    expect(session.getTurnIndexPage).toHaveBeenCalledTimes(1);

    queue.push({ id: 8, v: 1, type: 'session_update', data: {} });
    queue.push({ id: 9, v: 1, type: 'turn_complete', data: {} });
    await flushMicrotasks();
    // Replayed turn frames must not each fire their own refresh.
    expect(session.getTurnIndexPage).toHaveBeenCalledTimes(1);

    queue.push({ id: 10, v: 1, type: 'replay_complete', data: {} });
    await flushMicrotasks();
    // One unified refresh for the whole replay batch.
    expect(session.getTurnIndexPage).toHaveBeenCalledTimes(2);
    queue.end();
  });

  it('skips redundant empty-state GETs on freshly created sessions vs existing attached sessions', async () => {
    const freshQueue = createEventQueue();
    const { session: freshSession } = createMockSession('sess-fresh', {
      attached: false,
      queue: freshQueue,
    });
    sdkMocks.createOrAttach.mockResolvedValueOnce(freshSession);

    let probe: ProbeState | undefined;
    await act(async () => {
      root.render(
        <DaemonWorkspaceProvider baseUrl="http://daemon.test">
          <DaemonSessionProvider
            baseUrl="http://daemon.test"
            workspaceCwd="/mock-workspace"
            autoConnect
            deferSessionCreation
          >
            <HydrationProbe
              tasksRefreshTrigger={2}
              onUpdate={(next) => {
                probe = next;
              }}
            />
          </DaemonSessionProvider>
        </DaemonWorkspaceProvider>,
      );
    });
    await flushMicrotasks();

    // Deferred connect already prefetched workspace providers & gitBranch.
    expect(sdkMocks.workspaceProviders).toHaveBeenCalledTimes(1);
    expect(sdkMocks.workspaceGit).toHaveBeenCalledTimes(1);
    sdkMocks.workspaceProviders.mockClear();
    sdkMocks.workspaceGit.mockClear();

    await act(async () => {
      await probe!.actions.createSession({ workspaceCwd: '/mock-workspace' });
    });
    let attachFreshPromise!: Promise<void>;
    await act(async () => {
      attachFreshPromise = probe!.actions.attachSession();
    });
    await flushMicrotasks();
    await attachFreshPromise;

    // Push a cursorless replay_complete frame as real daemons do on fresh SSE.
    await act(async () => {
      freshQueue.push({
        id: 1,
        type: 'replay_complete',
        data: {},
      } as unknown as DaemonEvent);
    });
    await flushMicrotasks();

    expect(probe!.connection.freshEmptySession).toBe(true);
    expect(probe!.connection.goalState).toEqual({
      v: 2,
      goal: null,
      activity: 'idle',
    });
    // Single context() read settles workflowModeStatus directly without
    // staying stuck in 'syncing' waiting for a second context() round-trip.
    expect(probe!.connection.workflowModeStatus).toBe('unsupported');
    expect(probe!.artifactsHydrated).toBe(true);
    expect(probe!.sourcesHydrated).toBe(true);
    expect(probe!.turnNav.mode).toBe('ready');
    expect(probe!.turnNav.totalTurns).toBe(0);

    // Count session-level + workspace metadata GETs triggered by creating a fresh empty session.
    const freshGetCount =
      freshSession.context.mock.calls.length +
      freshSession.goal.mock.calls.length +
      freshSession.getTurnIndexPage.mock.calls.length +
      freshSession.artifacts.mock.calls.length +
      freshSession.listSources.mock.calls.length +
      freshSession.tasks.mock.calls.length +
      freshSession.supportedCommands.mock.calls.length +
      sdkMocks.workspaceProviders.mock.calls.length +
      sdkMocks.workspaceGit.mock.calls.length;

    expect(freshSession.context).toHaveBeenCalledTimes(1);
    expect(freshSession.goal).toHaveBeenCalledTimes(0);
    expect(freshSession.getTurnIndexPage).toHaveBeenCalledTimes(0);
    expect(freshSession.artifacts).toHaveBeenCalledTimes(0);
    expect(freshSession.listSources).toHaveBeenCalledTimes(0);
    expect(freshSession.tasks).toHaveBeenCalledTimes(0);
    expect(sdkMocks.workspaceProviders).toHaveBeenCalledTimes(1);
    expect(sdkMocks.workspaceGit).toHaveBeenCalledTimes(0);
    expect(freshGetCount).toBe(3); // context + supportedCommands + workspaceProviders

    // Verify restoreSessionStatusSummary skips full 200-item catalog rescan for fresh empty sessions.
    const client = new sdkMocks.MockDaemonClient() as unknown as DaemonClient;
    restoreSessionStatusSummary({
      client,
      sessionId: 'sess-fresh',
      sessionContextKind: 'workspace',
      logicalSessionKey: 'ws:sess-fresh',
      connectionStatus: 'connected',
      loadingTranscript: false,
      catchingUp: false,
      freshEmptySession: true,
      sessionOwnerGuard: {
        capture: () => ({ isCurrent: () => true }),
      } as never,
      sessionStatusRequestRef: { current: 0 },
      worktreeSessionKeyRef: { current: undefined },
      setCurrentSessionSummary: vi.fn(),
      setSessionWorktree: vi.fn(),
      setSessionBranch: vi.fn(),
      setSessionStatusDisplayName: vi.fn(),
      setWorktreeResolvedSessionId: vi.fn(),
    });
    await flushMicrotasks();
    expect(sdkMocks.sessionStatus).toHaveBeenCalledTimes(1);
    expect(sdkMocks.listWorkspaceSessionsPage).toHaveBeenCalledTimes(0);

    // Compare against an existing cross-client attached session (attached === true)
    // in a clean provider mount so both arms start from the same deferred state.
    freshQueue.end();
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    sdkMocks.workspaceProviders.mockClear();
    sdkMocks.workspaceGit.mockClear();

    const attachedQueue = createEventQueue();
    const { session: attachedSession } = createMockSession('sess-attached', {
      attached: true,
      queue: attachedQueue,
    });
    sdkMocks.createOrAttach.mockResolvedValueOnce(attachedSession);

    await act(async () => {
      root.render(
        <DaemonWorkspaceProvider baseUrl="http://daemon.test">
          <DaemonSessionProvider
            baseUrl="http://daemon.test"
            workspaceCwd="/mock-workspace"
            autoConnect
            deferSessionCreation
          >
            <HydrationProbe
              tasksRefreshTrigger={2}
              onUpdate={(next) => {
                probe = next;
              }}
            />
          </DaemonSessionProvider>
        </DaemonWorkspaceProvider>,
      );
    });
    await flushMicrotasks();
    sdkMocks.workspaceProviders.mockClear();
    sdkMocks.workspaceGit.mockClear();

    await act(async () => {
      await probe!.actions.createSession({ workspaceCwd: '/mock-workspace' });
    });
    let attachAttachedPromise!: Promise<void>;
    await act(async () => {
      attachAttachedPromise = probe!.actions.attachSession();
    });
    await flushMicrotasks();
    await attachAttachedPromise;

    const attachedGetCount =
      attachedSession.context.mock.calls.length +
      attachedSession.goal.mock.calls.length +
      attachedSession.getTurnIndexPage.mock.calls.length +
      attachedSession.artifacts.mock.calls.length +
      attachedSession.listSources.mock.calls.length +
      attachedSession.tasks.mock.calls.length +
      attachedSession.supportedCommands.mock.calls.length +
      sdkMocks.workspaceProviders.mock.calls.length +
      sdkMocks.workspaceGit.mock.calls.length;

    expect(probe!.connection.freshEmptySession).toBeUndefined();
    expect(attachedSession.context).toHaveBeenCalled();
    expect(attachedSession.goal).toHaveBeenCalledTimes(1);
    expect(attachedSession.getTurnIndexPage).toHaveBeenCalledTimes(1);
    expect(attachedSession.artifacts).toHaveBeenCalledTimes(1);
    expect(attachedSession.listSources).toHaveBeenCalledTimes(1);
    expect(attachedSession.tasks).toHaveBeenCalled();
    expect(attachedGetCount).toBeGreaterThanOrEqual(10);
    expect(freshGetCount).toBeLessThan(attachedGetCount);

    attachedQueue.end();
  });

  it('clears freshEmptySession on the first activity event and hydrates normally afterwards', async () => {
    const queue = createEventQueue();
    const { session } = createMockSession('sess-fresh-live', {
      attached: false,
      queue,
    });
    sdkMocks.createOrAttach.mockResolvedValueOnce(session);

    let probe: ProbeState | undefined;
    await act(async () => {
      root.render(
        <DaemonWorkspaceProvider baseUrl="http://daemon.test">
          <DaemonSessionProvider
            baseUrl="http://daemon.test"
            workspaceCwd="/mock-workspace"
            autoConnect
            deferSessionCreation
          >
            <HydrationProbe
              onUpdate={(next) => {
                probe = next;
              }}
            />
          </DaemonSessionProvider>
        </DaemonWorkspaceProvider>,
      );
    });
    await flushMicrotasks();

    await act(async () => {
      await probe!.actions.createSession({ workspaceCwd: '/mock-workspace' });
    });
    let attachLivePromise!: Promise<void>;
    await act(async () => {
      attachLivePromise = probe!.actions.attachSession();
    });
    await flushMicrotasks();
    await attachLivePromise;

    expect(probe!.connection.freshEmptySession).toBe(true);
    expect(session.artifacts).toHaveBeenCalledTimes(0);
    expect(session.listSources).toHaveBeenCalledTimes(0);
    expect(session.getTurnIndexPage).toHaveBeenCalledTimes(0);

    // Manual refresh still works while freshEmptySession is active.
    await act(async () => {
      await probe!.refreshArtifacts();
    });
    expect(session.artifacts).toHaveBeenCalledTimes(1);

    // First real turn event exits freshEmptySession and resumes full hydration.
    await act(async () => {
      queue.push({
        id: 2,
        type: 'turn_complete',
        data: {},
      } as unknown as DaemonEvent);
    });
    await flushMicrotasks();

    expect(probe!.connection.freshEmptySession).toBeUndefined();
    expect(session.listSources).toHaveBeenCalledTimes(1);
    expect(session.getTurnIndexPage).toHaveBeenCalledTimes(1);

    queue.end();
  });

  it('clears freshEmptySession on submitPrompt and refreshes turn navigation before any turn event', async () => {
    const queue = createEventQueue();
    const { session } = createMockSession('sess-fresh-submit', {
      attached: false,
      queue,
    });
    sdkMocks.createOrAttach.mockResolvedValueOnce(session);

    let probe: ProbeState | undefined;
    await act(async () => {
      root.render(
        <DaemonWorkspaceProvider baseUrl="http://daemon.test">
          <DaemonSessionProvider
            baseUrl="http://daemon.test"
            workspaceCwd="/mock-workspace"
            autoConnect
            deferSessionCreation
          >
            <HydrationProbe
              onUpdate={(next) => {
                probe = next;
              }}
            />
          </DaemonSessionProvider>
        </DaemonWorkspaceProvider>,
      );
    });
    await flushMicrotasks();

    await act(async () => {
      await probe!.actions.createSession({ workspaceCwd: '/mock-workspace' });
    });
    let attachPromise!: Promise<void>;
    await act(async () => {
      attachPromise = probe!.actions.attachSession();
    });
    await flushMicrotasks();
    await attachPromise;

    expect(probe!.connection.freshEmptySession).toBe(true);
    expect(session.getTurnIndexPage).toHaveBeenCalledTimes(0);
    session.submitPrompt.mockResolvedValue({
      accepted: true,
      promptId: 'prompt-submit-1',
    });

    await act(async () => {
      await probe!.actions.submitPrompt('hello from the composer');
    });
    await flushMicrotasks();

    expect(probe!.connection.freshEmptySession).toBeUndefined();
    await vi.waitFor(() => {
      expect(session.getTurnIndexPage).toHaveBeenCalled();
    });

    queue.end();
  });

  it('hydrates existing sessions loaded via loadSession normally without skipping reads', async () => {
    const queue = createEventQueue();
    const { session } = createMockSession('sess-existing', {
      attached: false,
      queue,
    });
    sdkMocks.load.mockResolvedValueOnce(session);

    let probe: ProbeState | undefined;
    await act(async () => {
      root.render(
        <DaemonWorkspaceProvider baseUrl="http://daemon.test">
          <DaemonSessionProvider
            baseUrl="http://daemon.test"
            workspaceCwd="/mock-workspace"
            sessionId="sess-existing"
            autoConnect
          >
            <HydrationProbe
              onUpdate={(next) => {
                probe = next;
              }}
            />
          </DaemonSessionProvider>
        </DaemonWorkspaceProvider>,
      );
    });
    await flushMicrotasks();

    expect(probe!.connection.freshEmptySession).toBeUndefined();
    expect(session.goal).toHaveBeenCalledTimes(1);
    expect(session.getTurnIndexPage).toHaveBeenCalledTimes(1);
    expect(session.artifacts).toHaveBeenCalledTimes(1);
    expect(session.listSources).toHaveBeenCalledTimes(1);

    queue.end();
  });

  it('deduplicates concurrent in-flight session reads across callers and re-fetches after settle', async () => {
    const queue = createEventQueue();
    const { session } = createMockSession('sess-dedup', {
      attached: true,
      queue,
    });
    const contextDeferred = createDeferred<DaemonSessionContextStatus>();
    const statusDeferred = createDeferred<DaemonSessionSummary>();

    sdkMocks.load.mockResolvedValueOnce(session);

    let probe: ProbeState | undefined;
    await act(async () => {
      root.render(
        <DaemonWorkspaceProvider baseUrl="http://daemon.test">
          <DaemonSessionProvider
            baseUrl="http://daemon.test"
            workspaceCwd="/mock-workspace"
            sessionId="sess-dedup"
            autoConnect
          >
            <HydrationProbe
              onUpdate={(next) => {
                probe = next;
              }}
            />
          </DaemonSessionProvider>
        </DaemonWorkspaceProvider>,
      );
    });
    await flushMicrotasks();

    // Reset counts after initial hydration.
    session.artifacts.mockClear();
    session.stats.mockClear();
    session.context.mockClear();
    session.getTurnIndexPage.mockClear();
    session.tasks.mockClear();

    const artifactsPending = createDeferred<{ artifacts: never[] }>();
    session.artifacts.mockReturnValueOnce(artifactsPending.promise);
    const a1 = probe!.actions.loadArtifacts();
    const a2 = probe!.actions.loadArtifacts();
    expect(session.artifacts).toHaveBeenCalledTimes(1);
    artifactsPending.resolve({ artifacts: [] });
    await expect(Promise.all([a1, a2])).resolves.toEqual([
      { artifacts: [] },
      { artifacts: [] },
    ]);
    // After settle, a subsequent call issues a fresh request.
    session.artifacts.mockResolvedValueOnce({ artifacts: [] });
    await probe!.actions.loadArtifacts();
    expect(session.artifacts).toHaveBeenCalledTimes(2);

    // Silent getContext deduplication.
    session.context.mockReturnValueOnce(contextDeferred.promise);
    const c1 = probe!.actions.getContext({ silent: true });
    const c2 = probe!.actions.getContext({ silent: true });
    expect(session.context).toHaveBeenCalledTimes(1);
    contextDeferred.resolve(createContextPayload('sess-dedup'));
    await Promise.all([c1, c2]);

    // Stats action deduplication.
    const statsPending = createDeferred<DaemonSessionStatsStatus>();
    session.stats.mockReturnValueOnce(statsPending.promise);
    const s1 = probe!.actions.getStats();
    const s2 = probe!.actions.getStats();
    expect(session.stats).toHaveBeenCalledTimes(1);
    statsPending.resolve({
      v: 1,
      sessionId: 'sess-dedup',
    } as DaemonSessionStatsStatus);
    await Promise.all([s1, s2]);

    // Shared client-level status / stats / turn-index deduplication.
    const client = new sdkMocks.MockDaemonClient() as unknown as DaemonClient;
    sdkMocks.sessionStatus
      .mockReset()
      .mockReturnValueOnce(statusDeferred.promise);
    const st1 = fetchSessionStatusDeduped(client, 'sess-dedup');
    const st2 = fetchSessionStatusDeduped(client, 'sess-dedup');
    expect(sdkMocks.sessionStatus).toHaveBeenCalledTimes(1);
    statusDeferred.resolve({
      sessionId: 'sess-dedup',
      workspaceCwd: '/mock-workspace',
      clientCount: 1,
    } as DaemonSessionSummary);
    await Promise.all([st1, st2]);

    const rejectedStatusDeferred = createDeferred<DaemonSessionSummary>();
    sdkMocks.sessionStatus
      .mockReset()
      .mockReturnValueOnce(rejectedStatusDeferred.promise)
      .mockResolvedValueOnce({
        sessionId: 'sess-dedup',
        workspaceCwd: '/mock-workspace',
        clientCount: 1,
      } as DaemonSessionSummary);
    const sr1 = fetchSessionStatusDeduped(client, 'sess-dedup');
    const sr2 = fetchSessionStatusDeduped(client, 'sess-dedup');
    expect(sdkMocks.sessionStatus).toHaveBeenCalledTimes(1);
    rejectedStatusDeferred.reject(new Error('transient status failure'));
    await expect(sr1).rejects.toThrow('transient status failure');
    await expect(sr2).rejects.toThrow('transient status failure');
    const sr3 = fetchSessionStatusDeduped(client, 'sess-dedup');
    await expect(sr3).resolves.toMatchObject({ sessionId: 'sess-dedup' });
    expect(sdkMocks.sessionStatus).toHaveBeenCalledTimes(2);

    const clientStatsPending = createDeferred<DaemonSessionStatsStatus>();
    sdkMocks.sessionStats
      .mockReset()
      .mockReturnValueOnce(clientStatsPending.promise);
    const cs1 = fetchSessionStatsDeduped(client, 'sess-dedup');
    const cs2 = fetchSessionStatsDeduped(client, 'sess-dedup');
    expect(sdkMocks.sessionStats).toHaveBeenCalledTimes(1);
    clientStatsPending.resolve({
      v: 1,
      sessionId: 'sess-dedup',
    } as DaemonSessionStatsStatus);
    await Promise.all([cs1, cs2]);

    const tiPending = createDeferred<DaemonSessionTurnIndexPage>();
    const rawFetchTurnIndex = vi.fn().mockReturnValueOnce(tiPending.promise);
    const t1 = fetchTurnIndexPageDeduped(
      session,
      'sess-dedup',
      { start: 0, limit: 20 },
      rawFetchTurnIndex,
    );
    const t2 = fetchTurnIndexPageDeduped(
      session,
      'sess-dedup',
      { start: 0, limit: 20 },
      rawFetchTurnIndex,
    );
    expect(rawFetchTurnIndex).toHaveBeenCalledTimes(1);
    tiPending.resolve({
      v: 1,
      sessionId: 'sess-dedup',
      turns: [],
      totalTurns: 0,
      hasMore: false,
    } as unknown as DaemonSessionTurnIndexPage);
    await Promise.all([t1, t2]);

    const tiTzPending = createDeferred<DaemonSessionTurnIndexPage>();
    const rawFetchTurnIndexWithZone = vi
      .fn()
      .mockReturnValue(tiTzPending.promise);
    const tz1 = fetchTurnIndexPageDeduped(
      session,
      'sess-dedup',
      { start: 0, limit: 20, chapterTimeZone: 'UTC' },
      rawFetchTurnIndexWithZone,
    );
    const tz2 = fetchTurnIndexPageDeduped(
      session,
      'sess-dedup',
      { start: 0, limit: 20, chapterTimeZone: 'Asia/Shanghai' },
      rawFetchTurnIndexWithZone,
    );
    expect(rawFetchTurnIndexWithZone).toHaveBeenCalledTimes(2);
    tiTzPending.resolve({
      v: 1,
      sessionId: 'sess-dedup',
      turns: [],
      totalTurns: 0,
      hasMore: false,
    } as unknown as DaemonSessionTurnIndexPage);
    await Promise.all([tz1, tz2]);

    queue.end();
  });

  it('settles workflowModeStatus to unknown without re-fetching when a fresh session context returns unavailable', async () => {
    const freshQueue = createEventQueue();
    const { session: freshSession } = createMockSession('sess-fresh-unavail', {
      attached: false,
      queue: freshQueue,
    });
    freshSession.context.mockResolvedValue({
      v: 1,
      sessionId: 'sess-fresh-unavail',
      workspaceCwd: '/mock-workspace',
      state: { configOptions: [] },
      unavailable: true,
    });
    sdkMocks.createOrAttach.mockResolvedValueOnce(freshSession);

    let probe: ProbeState | undefined;
    await act(async () => {
      root.render(
        <DaemonWorkspaceProvider baseUrl="http://daemon.test">
          <DaemonSessionProvider
            baseUrl="http://daemon.test"
            workspaceCwd="/mock-workspace"
            autoConnect
            deferSessionCreation
          >
            <HydrationProbe
              onUpdate={(next) => {
                probe = next;
              }}
            />
          </DaemonSessionProvider>
        </DaemonWorkspaceProvider>,
      );
    });
    await flushMicrotasks();

    await act(async () => {
      await probe!.actions.createSession({ workspaceCwd: '/mock-workspace' });
    });
    let attachPromise!: Promise<void>;
    await act(async () => {
      attachPromise = probe!.actions.attachSession();
    });
    await flushMicrotasks();
    await attachPromise;

    await act(async () => {
      freshQueue.push({
        id: 1,
        type: 'replay_complete',
        data: {},
      } as unknown as DaemonEvent);
    });
    await flushMicrotasks();

    expect(probe!.connection.workflowModeStatus).toBe('unknown');
    expect(freshSession.context).toHaveBeenCalledTimes(1);
    freshQueue.end();
  });
});
