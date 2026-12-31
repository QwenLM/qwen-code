/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi } from 'vitest';
import type {
  DaemonEvent,
  DaemonModRow,
  DaemonModRowAnswer,
  DaemonSessionTranscriptPage,
  DaemonSseConnectReason,
  GoalStateResponse,
  NonBlockingPromptAccepted,
  PromptResult,
} from '@qwen-code/sdk/daemon';
import type { DaemonConnectionState } from '../daemon/session/DaemonSessionProvider.js';

export interface MockSession {
  backgroundTurn?: import('@qwen-code/sdk/daemon').DaemonBackgroundTurn;
  restoredArtifacts?: import('@qwen-code/sdk/daemon').DaemonSessionArtifact[];
  sessionId: string;
  workspaceCwd: string;
  clientId: string;
  state?: Record<string, unknown>;
  hasActivePrompt?: boolean;
  historyHasMore?: boolean;
  historyAnchorRecordId?: string;
  replayProjectionWatermark?: number;
  replayDegraded?: boolean;
  replaySnapshotComplete?: boolean;
  replayPartial?: boolean;
  replayError?: string;
  eventEpoch?: string;
  askModRow?: (row: DaemonModRow) => Promise<DaemonModRowAnswer>;
  session?: Record<string, unknown>;
  client?: MockClient;
  hydrateTranscriptPage?: (
    page: DaemonSessionTranscriptPage,
  ) => Promise<DaemonSessionTranscriptPage>;
  lastEventId?: number;
  setLastEventId: (lastEventId: number | undefined) => void;
  prompt: (
    req: unknown,
    signal?: AbortSignal,
  ) => Promise<PromptResult | NonBlockingPromptAccepted>;
  submitPrompt: (
    req: unknown,
    signal?: AbortSignal,
  ) => Promise<NonBlockingPromptAccepted>;
  removePendingPrompt: (promptId: string) => Promise<{ removed: boolean }>;
  removeMidTurnMessage: (messageId: string) => Promise<{ removed: boolean }>;
  cancel: () => Promise<void>;
  setModel: (modelId: string) => Promise<{ modelId: string }>;
  heartbeat: () => Promise<{ ok: boolean }>;
  shellCommand: (command: string, signal?: AbortSignal) => Promise<unknown>;
  goal: () => Promise<GoalStateResponse>;
  controlGoal: (request: unknown) => Promise<GoalStateResponse>;
  context: () => Promise<{
    v: 1;
    sessionId: string;
    workspaceCwd: string;
    state: Record<string, unknown>;
    recovery?: NonNullable<DaemonConnectionState['context']>['recovery'];
  }>;
  subscribeGeneratedUiRevocation?: (
    listener: (revision: number) => void,
  ) => () => void;
  supportedCommands: () => Promise<{
    v: 1;
    sessionId: string;
    availableCommands: unknown[];
    availableSkills: string[];
  }>;
  respondToSessionPermission: () => Promise<boolean>;
  close: () => Promise<void>;
  detach: () => Promise<void>;
  updateMetadata: (metadata: {
    displayName?: string;
  }) => Promise<{ displayName?: string }>;
  getTranscriptPage: (opts: unknown) => Promise<{
    events: DaemonEvent[];
    hasMore: boolean;
    nextCursor?: string;
    partial?: true;
    replayError?: string;
  }>;
  getTurnIndexPage: (opts: unknown) => Promise<{
    v: 1;
    sessionId: string;
    snapshot: string;
    totalTurns: number;
    start: number;
    turns: Array<{
      ordinal: number;
      turnId: string;
      kind: 'prompt';
      label: string;
    }>;
  }>;
  replaySnapshot: {
    compactedReplay: DaemonEvent[];
    liveJournal: DaemonEvent[];
    lifecycleReplay?: DaemonEvent[];
    lifecycleReplayIncomplete?: boolean;
  };
  consumeReplaySnapshot: () => {
    compactedReplay: DaemonEvent[];
    liveJournal: DaemonEvent[];
  };
  events: (opts?: {
    signal?: AbortSignal;
    maxQueued?: number;
    sseConnectReason?: DaemonSseConnectReason;
    onEpoch?: (epoch: string) => void;
  }) => AsyncGenerator<DaemonEvent, void, unknown>;
}

export interface MockClient {
  createOrAttachSession: (req: unknown) => Promise<MockSession>;
  capabilities: () => Promise<unknown>;
  brand: () => Promise<unknown>;
  workspaceProviders: () => Promise<unknown>;
  listWorkspaceSessions: () => Promise<unknown[]>;
  listStandaloneSessions: () => Promise<unknown[]>;
  getStandaloneSessionOptions: () => Promise<unknown>;
  closeSession: () => Promise<void>;
  setSessionApprovalMode: () => Promise<{ mode: string }>;
  workspaceMcp: () => Promise<unknown>;
  workspaceMcpTools: () => Promise<unknown>;
  restartMcpServer: () => Promise<unknown>;
  workspaceSkills: () => Promise<unknown>;
  workspaceConfigSkills: () => Promise<unknown>;
  workspaceRuntimeSkills: () => Promise<unknown>;
  ensureRuntime: () => Promise<unknown>;
  runtimeStatus: () => Promise<unknown>;
  workspaceAcpStatus: () => Promise<unknown>;
  workspaceAcpPreheat: () => Promise<unknown>;
  workspaceGit: () => Promise<unknown>;
  workspaceByCwd: (
    workspaceCwd: string,
  ) => Pick<
    MockClient,
    | 'workspaceGit'
    | 'workspaceConfigSkills'
    | 'workspaceRuntimeSkills'
    | 'ensureRuntime'
    | 'runtimeStatus'
  >;
  workspaceTools: () => Promise<unknown>;
  setWorkspaceToolEnabled: () => Promise<unknown>;
  workspaceMemory: () => Promise<unknown>;
  readWorkspaceFile: () => Promise<unknown>;
  writeWorkspaceMemory: () => Promise<unknown>;
  listWorkspaceAgents: () => Promise<unknown>;
  getWorkspaceAgent: () => Promise<unknown>;
  createWorkspaceAgent: () => Promise<unknown>;
  deleteWorkspaceAgent: () => Promise<void>;
  getPendingPrompts: (
    sessionId: string,
    opts?: { clientId?: string },
  ) => Promise<unknown>;
  removePendingPrompt: (
    sessionId: string,
    promptId: string,
    opts?: { clientId?: string },
  ) => Promise<{ removed: boolean }>;
  removeMidTurnMessage: (
    sessionId: string,
    messageId: string,
    opts?: { clientId?: string },
  ) => Promise<{ removed: boolean }>;
  branchSession: (
    sessionId: string,
    req: { name?: string; atRecordId?: string },
    clientId?: string,
  ) => Promise<{
    sessionId: string;
    displayName: string;
    clientId?: string;
  }>;
  getSessionTranscriptPage: (
    sessionId: string,
    opts: unknown,
  ) => Promise<unknown>;
}

const sdkMocks = vi.hoisted(() => {
  const sessions: MockSession[] = [];
  const daemonClientOptions: unknown[] = [];
  const capabilities = vi.fn();
  const brand = vi.fn();
  const workspaceProviders = vi.fn();
  const scopedWorkspaceProviders = vi.fn();
  const listWorkspaceSessions = vi.fn();
  const listStandaloneSessions = vi.fn();
  const getStandaloneSessionOptions = vi.fn();
  const closeSession = vi.fn();
  const setSessionApprovalMode = vi.fn();
  const workspaceMcp = vi.fn();
  const workspaceMcpTools = vi.fn();
  const restartMcpServer = vi.fn();
  const workspaceSkills = vi.fn();
  const workspaceConfigSkills = vi.fn();
  const workspaceRuntimeSkills = vi.fn();
  const ensureRuntime = vi.fn();
  const runtimeStatus = vi.fn();
  const workspaceAcpStatus = vi.fn();
  const workspaceAcpPreheat = vi.fn();
  const workspaceGit = vi.fn();
  const workspaceByCwd = vi.fn((_workspaceCwd: string) => ({
    workspaceProviders: scopedWorkspaceProviders,
    workspaceGit,
    workspaceConfigSkills,
    workspaceRuntimeSkills,
    ensureRuntime,
    runtimeStatus,
  }));
  const workspaceTools = vi.fn();
  const setWorkspaceToolEnabled = vi.fn();
  const workspaceMemory = vi.fn();
  const readWorkspaceFile = vi.fn();
  const writeWorkspaceMemory = vi.fn();
  const listWorkspaceAgents = vi.fn();
  const getWorkspaceAgent = vi.fn();
  const createWorkspaceAgent = vi.fn();
  const deleteWorkspaceAgent = vi.fn();
  const getPendingPrompts = vi.fn();
  const removePendingPrompt = vi.fn();
  const removeMidTurnMessage = vi.fn();
  const branchSession = vi.fn();
  const getSessionTranscriptPage = vi.fn();

  class MockDaemonClient {
    constructor(opts: unknown) {
      daemonClientOptions.push(opts);
    }

    createOrAttachSession = vi.fn((req: unknown) =>
      MockDaemonSessionClient.createOrAttach(this, req),
    );
    capabilities = capabilities;
    brand = brand;
    workspaceProviders = workspaceProviders;
    listWorkspaceSessions = listWorkspaceSessions;
    listStandaloneSessions = listStandaloneSessions;
    getStandaloneSessionOptions = getStandaloneSessionOptions;
    closeSession = closeSession;
    setSessionApprovalMode = setSessionApprovalMode;
    workspaceMcp = workspaceMcp;
    workspaceMcpTools = workspaceMcpTools;
    restartMcpServer = restartMcpServer;
    workspaceSkills = workspaceSkills;
    workspaceConfigSkills = workspaceConfigSkills;
    workspaceRuntimeSkills = workspaceRuntimeSkills;
    ensureRuntime = ensureRuntime;
    runtimeStatus = runtimeStatus;
    workspaceAcpStatus = workspaceAcpStatus;
    workspaceAcpPreheat = workspaceAcpPreheat;
    workspaceGit = workspaceGit;
    workspaceByCwd = workspaceByCwd;
    workspaceTools = workspaceTools;
    setWorkspaceToolEnabled = setWorkspaceToolEnabled;
    workspaceMemory = workspaceMemory;
    readWorkspaceFile = readWorkspaceFile;
    writeWorkspaceMemory = writeWorkspaceMemory;
    listWorkspaceAgents = listWorkspaceAgents;
    getWorkspaceAgent = getWorkspaceAgent;
    createWorkspaceAgent = createWorkspaceAgent;
    deleteWorkspaceAgent = deleteWorkspaceAgent;
    getPendingPrompts = getPendingPrompts;
    removePendingPrompt = removePendingPrompt;
    removeMidTurnMessage = removeMidTurnMessage;
    branchSession = branchSession;
    getSessionTranscriptPage = getSessionTranscriptPage;
    dispose = vi.fn();
  }

  function takeSession(client: unknown): MockSession {
    const session = sessions.shift();
    if (!session) throw new Error('No mock daemon session queued');
    session.client = client as MockClient;
    return session;
  }

  class MockDaemonSessionClient {
    static createOrAttach = vi.fn(
      async (client: unknown, _req: unknown): Promise<MockSession> =>
        takeSession(client),
    );
    static load = vi.fn(
      async (
        client: unknown,
        _sessionId: string,
        _opts?: unknown,
        _clientId?: string,
      ): Promise<MockSession> => takeSession(client),
    );
    static resume = vi.fn(
      async (
        client: unknown,
        _sessionId: string,
        _opts?: unknown,
        _clientId?: string,
      ): Promise<MockSession> => takeSession(client),
    );
    static restoreWorktree = vi.fn(
      async (
        client: unknown,
        _sessionId: string,
        _opts?: unknown,
        _clientId?: string,
      ): Promise<MockSession> => takeSession(client),
    );
    static createStandalone = vi.fn(
      async (client: unknown, _opts?: unknown): Promise<MockSession> =>
        takeSession(client),
    );
    static loadStandalone = vi.fn(
      async (
        client: unknown,
        _sessionId: string,
        _opts?: unknown,
        _clientId?: string,
      ): Promise<MockSession> => takeSession(client),
    );
    static resumeStandalone = vi.fn(
      async (
        client: unknown,
        _sessionId: string,
        _opts?: unknown,
        _clientId?: string,
      ): Promise<MockSession> => takeSession(client),
    );
  }

  return {
    sessions,
    daemonClientOptions,
    capabilities,
    brand,
    workspaceProviders,
    workspaceSkills,
    workspaceConfigSkills,
    workspaceRuntimeSkills,
    ensureRuntime,
    runtimeStatus,
    listStandaloneSessions,
    getStandaloneSessionOptions,
    workspaceAcpStatus,
    workspaceAcpPreheat,
    workspaceGit,
    workspaceByCwd,
    MockDaemonClient,
    MockDaemonSessionClient,
    workspaceMcpTools,
    closeSession,
    getPendingPrompts,
    removePendingPrompt,
    removeMidTurnMessage,
    branchSession,
    getSessionTranscriptPage,
    reset() {
      sessions.length = 0;
      daemonClientOptions.length = 0;
      capabilities.mockReset();
      capabilities.mockResolvedValue({
        workspaceCwd: '/mock-workspace',
        features: [],
      });
      brand.mockReset();
      brand.mockResolvedValue({});
      workspaceProviders.mockReset();
      workspaceProviders.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        providers: [],
      });
      scopedWorkspaceProviders.mockReset();
      scopedWorkspaceProviders.mockResolvedValue({
        v: 1,
        initialized: true,
        providers: [],
      });
      listWorkspaceSessions.mockReset();
      listWorkspaceSessions.mockResolvedValue([]);
      listStandaloneSessions.mockReset();
      listStandaloneSessions.mockResolvedValue([]);
      getStandaloneSessionOptions.mockReset();
      getStandaloneSessionOptions.mockResolvedValue({
        v: 1,
        initialized: true,
        providers: [],
      });
      closeSession.mockReset();
      closeSession.mockResolvedValue(undefined);
      setSessionApprovalMode.mockReset();
      setSessionApprovalMode.mockResolvedValue({ mode: 'default' });
      workspaceMcp.mockReset();
      workspaceMcp.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        servers: [],
      });
      workspaceMcpTools.mockReset();
      workspaceMcpTools.mockResolvedValue({
        v: 1,
        serverName: 'mock',
        tools: [],
      });
      restartMcpServer.mockReset();
      restartMcpServer.mockResolvedValue({ restarted: true });
      workspaceSkills.mockReset();
      workspaceSkills.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        skills: [],
      });
      workspaceConfigSkills.mockReset();
      workspaceConfigSkills.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        skills: [],
      });
      workspaceRuntimeSkills.mockReset();
      workspaceRuntimeSkills.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        runtimeEpoch: 1,
        skills: [],
      });
      ensureRuntime.mockReset();
      ensureRuntime.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        state: 'idle',
        runtimeLive: true,
        runtimeEpoch: 1,
        capabilities: {
          skills: { state: 'ready', revision: 0, runtimeEpoch: 1 },
        },
      });
      runtimeStatus.mockReset();
      runtimeStatus.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        state: 'idle',
        runtimeLive: true,
        runtimeEpoch: 1,
        capabilities: {
          skills: { state: 'ready', revision: 0, runtimeEpoch: 1 },
        },
      });
      workspaceAcpStatus.mockReset();
      workspaceAcpStatus.mockResolvedValue({ channelLive: true });
      workspaceAcpPreheat.mockReset();
      workspaceAcpPreheat.mockResolvedValue({
        ready: true,
        channelLive: true,
        durationMs: 1,
      });
      workspaceGit.mockReset();
      workspaceGit.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        branch: 'main',
      });
      workspaceByCwd.mockReset();
      workspaceByCwd.mockImplementation((_workspaceCwd: string) => ({
        workspaceProviders: scopedWorkspaceProviders,
        workspaceGit,
        workspaceConfigSkills,
        workspaceRuntimeSkills,
        ensureRuntime,
        runtimeStatus,
      }));
      workspaceTools.mockReset();
      workspaceTools.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        acpChannelLive: true,
        tools: [],
      });
      setWorkspaceToolEnabled.mockReset();
      setWorkspaceToolEnabled.mockResolvedValue({ ok: true });
      workspaceMemory.mockReset();
      workspaceMemory.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        files: [],
      });
      readWorkspaceFile.mockReset();
      readWorkspaceFile.mockResolvedValue({ path: 'QWEN.md', text: '' });
      writeWorkspaceMemory.mockReset();
      writeWorkspaceMemory.mockResolvedValue({ ok: true });
      listWorkspaceAgents.mockReset();
      listWorkspaceAgents.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        agents: [],
      });
      getWorkspaceAgent.mockReset();
      getWorkspaceAgent.mockResolvedValue({ agent: undefined });
      createWorkspaceAgent.mockReset();
      createWorkspaceAgent.mockResolvedValue({ ok: true });
      deleteWorkspaceAgent.mockReset();
      deleteWorkspaceAgent.mockResolvedValue(undefined);
      getPendingPrompts.mockReset();
      getPendingPrompts.mockResolvedValue({ pendingPrompts: [] });
      removePendingPrompt.mockReset();
      removePendingPrompt.mockResolvedValue({ removed: true });
      removeMidTurnMessage.mockReset();
      removeMidTurnMessage.mockResolvedValue({ removed: true });
      branchSession.mockReset();
      branchSession.mockResolvedValue({
        sessionId: 'branch-session',
        displayName: 'Branch Session',
      });
      getSessionTranscriptPage.mockReset();
      MockDaemonSessionClient.createOrAttach.mockReset();
      MockDaemonSessionClient.createOrAttach.mockImplementation(
        async (client: unknown, _req: unknown): Promise<MockSession> =>
          takeSession(client),
      );
      MockDaemonSessionClient.load.mockReset();
      MockDaemonSessionClient.load.mockImplementation(
        async (client: unknown, _sessionId: string): Promise<MockSession> =>
          takeSession(client),
      );
      MockDaemonSessionClient.resume.mockReset();
      MockDaemonSessionClient.resume.mockImplementation(
        async (client: unknown, _sessionId: string): Promise<MockSession> =>
          takeSession(client),
      );
      MockDaemonSessionClient.restoreWorktree.mockReset();
      MockDaemonSessionClient.restoreWorktree.mockImplementation(
        async (client: unknown, _sessionId: string): Promise<MockSession> =>
          takeSession(client),
      );
      MockDaemonSessionClient.createStandalone.mockReset();
      MockDaemonSessionClient.createStandalone.mockImplementation(
        async (client: unknown): Promise<MockSession> => takeSession(client),
      );
      MockDaemonSessionClient.loadStandalone.mockReset();
      MockDaemonSessionClient.loadStandalone.mockImplementation(
        async (client: unknown): Promise<MockSession> => takeSession(client),
      );
      MockDaemonSessionClient.resumeStandalone.mockReset();
      MockDaemonSessionClient.resumeStandalone.mockImplementation(
        async (client: unknown): Promise<MockSession> => takeSession(client),
      );
    },
  };
});

vi.mock('@qwen-code/sdk/daemon', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@qwen-code/sdk/daemon')>();
  return {
    ...actual,
    STANDALONE_SESSION_OPTIONS_CAPABILITY: 'standalone_session_options_v1',
    DaemonClient: sdkMocks.MockDaemonClient,
    DaemonSessionClient: sdkMocks.MockDaemonSessionClient,
  };
});

export function requireActions<T>(actions: T | undefined): T {
  if (!actions) throw new Error('actions were not initialized');
  return actions;
}

export function createTextReplaySnapshot(
  text: string,
): MockSession['replaySnapshot'] {
  return {
    compactedReplay: [
      {
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text },
          },
        },
      },
      {
        id: 2,
        v: 1,
        type: 'turn_complete',
        data: { stopReason: 'end_turn' },
      },
    ],
    liveJournal: [],
  };
}

export function createMockSession(
  opts: Partial<MockSession> = {},
): MockSession {
  const session: MockSession = {
    sessionId: opts.sessionId ?? 'session-1',
    workspaceCwd: opts.workspaceCwd ?? '/mock-workspace',
    clientId: opts.clientId ?? 'client-1',
    state: opts.state ?? {},
    hasActivePrompt: opts.hasActivePrompt ?? false,
    backgroundTurn: opts.backgroundTurn,
    restoredArtifacts: opts.restoredArtifacts,
    historyHasMore: opts.historyHasMore ?? false,
    historyAnchorRecordId: opts.historyAnchorRecordId,
    replayProjectionWatermark: opts.replayProjectionWatermark,
    replayDegraded: opts.replayDegraded ?? false,
    replaySnapshotComplete: opts.replaySnapshotComplete ?? true,
    replayPartial: opts.replayPartial ?? false,
    replayError: opts.replayError,
    eventEpoch: opts.eventEpoch ?? 'epoch-1',
    askModRow: opts.askModRow,
    session:
      opts.session ??
      ({
        sessionId: opts.sessionId ?? 'session-1',
        workspaceCwd: opts.workspaceCwd ?? '/mock-workspace',
        sourceType: 'default',
      } as Record<string, unknown>),
    lastEventId: opts.lastEventId,
    setLastEventId:
      opts.setLastEventId ??
      vi.fn((lastEventId: number | undefined) => {
        session.lastEventId = lastEventId;
      }),
    prompt:
      opts.prompt ??
      vi.fn(async () => ({
        stopReason: 'end_turn',
      })),
    submitPrompt:
      opts.submitPrompt ??
      vi.fn(async () => ({
        promptId: 'prompt-1',
        lastEventId: 0,
      })),
    removePendingPrompt:
      opts.removePendingPrompt ?? vi.fn(async () => ({ removed: true })),
    removeMidTurnMessage:
      opts.removeMidTurnMessage ?? vi.fn(async () => ({ removed: true })),
    cancel: opts.cancel ?? vi.fn(async () => {}),
    setModel:
      opts.setModel ??
      vi.fn(async (modelId: string) => ({
        modelId,
      })),
    heartbeat: opts.heartbeat ?? vi.fn(async () => ({ ok: true })),
    shellCommand: opts.shellCommand ?? vi.fn(async () => undefined),
    goal:
      opts.goal ??
      vi.fn(async () => ({
        snapshot: { v: 2 as const, goal: null, activity: 'idle' as const },
      })),
    controlGoal:
      opts.controlGoal ??
      vi.fn(async () => ({
        snapshot: { v: 2 as const, goal: null, activity: 'idle' as const },
      })),
    context:
      opts.context ??
      vi.fn(async () => ({
        v: 1 as const,
        sessionId: opts.sessionId ?? 'session-1',
        workspaceCwd: opts.workspaceCwd ?? '/mock-workspace',
        state: {},
      })),
    subscribeGeneratedUiRevocation: opts.subscribeGeneratedUiRevocation,
    supportedCommands:
      opts.supportedCommands ??
      vi.fn(async () => ({
        v: 1 as const,
        sessionId: opts.sessionId ?? 'session-1',
        availableCommands: [],
        availableSkills: [],
      })),
    respondToSessionPermission:
      opts.respondToSessionPermission ?? vi.fn(async () => true),
    close: opts.close ?? vi.fn(async () => undefined),
    detach: opts.detach ?? vi.fn(async () => undefined),
    updateMetadata:
      opts.updateMetadata ??
      vi.fn(async (metadata: { displayName?: string }) => metadata),
    getTranscriptPage:
      opts.getTranscriptPage ??
      vi.fn(async (pageOpts: unknown) => {
        if (!session.client) throw new Error('Session client is unavailable');
        return (await session.client.getSessionTranscriptPage(
          session.sessionId,
          pageOpts,
        )) as {
          events: DaemonEvent[];
          hasMore: boolean;
          nextCursor?: string;
          partial?: true;
          replayError?: string;
        };
      }),
    getTurnIndexPage:
      opts.getTurnIndexPage ??
      vi.fn(async () => ({
        v: 1 as const,
        sessionId: opts.sessionId ?? 'session-1',
        snapshot: 'snapshot-1',
        totalTurns: 0,
        start: 0,
        turns: [],
      })),
    replaySnapshot: opts.replaySnapshot ?? {
      compactedReplay: [],
      liveJournal: [],
    },
    consumeReplaySnapshot: vi.fn(() => {
      const snapshot = session.replaySnapshot;
      session.replaySnapshot = { compactedReplay: [], liveJournal: [] };
      return snapshot;
    }),
    events: opts.events ?? createIdleEvents(),
  };
  return session;
}

export function createIdleEvents(): MockSession['events'] {
  return async function* idleEvents(opts: { signal?: AbortSignal } = {}) {
    await untilAborted(opts.signal);
    yield* [];
  };
}

// A fixture stream that returns as soon as it has delivered its events leaves
// the provider's reconnect loop spinning at the fixture's reconnect delay, so a
// `wait(50)` between assertions re-subscribes tens of thousands of times and
// starves the rest of the worker. Stay-alive fixtures park on their own abort
// signal instead, which the provider raises on unmount.
export function untilAborted(signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    signal?.addEventListener('abort', () => resolve(), { once: true });
  });
}

export function createClosableEvents(): {
  events: MockSession['events'];
  close: () => void;
  closed: ReturnType<typeof createDeferred<void>>;
} {
  const closed = createDeferred<void>();
  return {
    events: async function* closableEvents(
      opts: { signal?: AbortSignal } = {},
    ) {
      await closed.promise;
      await untilAborted(opts.signal);
      yield* [];
    },
    close: closed.resolve,
    closed,
  };
}

export function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value?: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value?: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = (value) => res(value as T | PromiseLike<T>);
    reject = rej;
  });
  return { promise, resolve, reject };
}

export async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

export { sdkMocks };
