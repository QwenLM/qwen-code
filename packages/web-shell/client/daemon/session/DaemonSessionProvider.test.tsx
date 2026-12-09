/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { webcrypto } from 'node:crypto';
import {
  act,
  useContext,
  useLayoutEffect,
  useState,
  type ContextType,
  type ReactNode,
} from 'react';
import {
  TrajectoryLiveContext,
  useTrajectoryLiveSnapshot,
} from '../../trajectory/trajectory-live-context.js';
import {
  McpAppToolsContext,
  McpAppGeneratedUiContext,
  McpAppGeneratedUiOwnerContext,
  type McpAppGeneratedUiInvalidation,
} from '../../mcpAppHostContext.js';
import { BrowserTurnNotifications } from '../../browser-turn-notifications';
import { extractPendingPermission } from '../../adapters/transcriptAdapter.js';
import { I18nProvider } from '../../i18n.js';
import { AskUserQuestion } from '../../components/messages/AskUserQuestion.js';
import { SessionRecoveryBanner } from '../../components/SessionRecoveryBanner.js';
import { useDaemonChatControllerFromState } from '../useDaemonChatController.js';
import { ModRowAskerContext } from '../../components/messages/mod-rows.js';
import type { McpAppDisplay } from '../../components/messages/McpApp.js';
import {
  GeneratedUiInstanceStore,
  instanceKey,
  resourceKey,
  type InstanceSlot,
} from '../../generated-ui/instance-store.js';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonEvent,
  DaemonModRow,
  DaemonModRowAnswer,
  DaemonSessionContextStatus,
  NonBlockingPromptAccepted,
  DaemonSseConnectReason,
  DaemonTranscriptBlock,
  DaemonTranscriptStore,
  DaemonUiSessionActions,
  DaemonUnrecognizedDiagnostic,
  GoalStateResponse,
  PromptResult,
} from '@qwen-code/sdk/daemon';
import {
  DaemonCapabilityMissingError,
  DaemonHttpError,
  DaemonStandaloneCreationOutcomeUnknownError,
  createDaemonTranscriptStore,
  estimateDaemonTranscriptBlockBytes,
  normalizeDaemonEvent,
  UNRECOGNIZED_DIAGNOSTICS_LIMIT,
} from '@qwen-code/sdk/daemon';
import {
  DaemonSessionProvider,
  useDaemonActions,
  useDaemonSessionOwnerGuard,
  useDaemonConnection,
  useDaemonSessionNotices,
  useDaemonPendingPermissions,
  useDaemonPromptSettled,
  useOptionalDaemonPromptSettled,
  useDaemonPromptStatus,
  useDaemonStreamingState,
  useDaemonTranscriptBlocks,
  useDaemonTranscriptHistory,
  useDaemonTranscriptState,
  useDaemonTranscriptStore,
  useDaemonTurnNavigationState,
  useDaemonTurnNavigationStore,
  useDaemonHistoryNavigationStore,
  useDaemonWorkspaceEventSignals,
  type DaemonSessionProviderProps,
  type DaemonConnectionState,
  type DaemonPromptSettledEvent,
  type DaemonSessionActions,
  type DaemonSessionNotice,
  type DaemonTurnNavigationSnapshot,
  type DaemonWorkspaceEventSignals,
} from './DaemonSessionProvider.js';
import {
  DaemonWorkspaceProvider,
  useOptionalDaemonWorkspace,
} from '../workspace/DaemonWorkspaceProvider.js';
import {
  clearSidechannelMidTurnInjected,
  getSidechannelMidTurnInjected,
} from '../midTurnInjectedSidechannel.js';
import {
  createTurnNotificationObserver,
  TurnNotificationContext,
  type TurnNotificationObserver,
} from './turn-notification-context.js';
import { persistStableClientId } from './clientLifecycle.js';
import { DaemonAvailability } from '../availability.js';
import { DaemonAvailabilityContext } from '../availability-context.js';

interface MockSession {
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

interface MockClient {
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

describe('DaemonSessionProvider', () => {
  const lifecycleFrame = (
    id: number,
    phase: 'started' | 'ended',
    executionId = 'tool-1',
    kind: 'request' | 'tool' = 'tool',
  ): DaemonEvent => ({
    id,
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate:
          kind === 'tool' ? 'tool_call_update' : 'agent_message_chunk',
        ...(kind === 'tool'
          ? { toolCallId: 'call-1' }
          : { content: { type: 'text', text: '' } }),
        _meta: {
          [kind === 'tool' ? 'toolLifecycle' : 'executionLifecycle']: {
            v: 1,
            kind,
            executionId,
            sessionId: 'session-1',
            ...(kind === 'tool'
              ? { callId: 'call-1', toolName: 'read_file' }
              : { promptId: 'prompt-1', model: 'qwen-test' }),
            phase,
            startedAt: 100,
            ...(phase === 'ended'
              ? {
                  executionStatus: 'success',
                  endedAt: 120,
                  executionDurationMs: 20,
                  durationMs: 20,
                  outcome: 'success',
                }
              : { executionStatus: 'running' }),
          },
        },
      },
    },
  });
  const replayComplete: DaemonEvent = {
    v: 1,
    type: 'replay_complete',
    data: {},
  };
  const untilAborted = (signal?: AbortSignal) =>
    new Promise<void>((resolve) => {
      if (signal?.aborted) resolve();
      else signal?.addEventListener('abort', () => resolve(), { once: true });
    });

  it('discards Mod row answers and unhooked state when a saved session reopens', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_mod_rows'],
    });
    const beforeClose = vi.fn(async () => ({ status: 'unhooked' as const }));
    const afterReopen = vi.fn(async () => ({
      status: 'answered' as const,
      props: { text: 'Rewritten' },
    }));
    sdkMocks.sessions.push(createMockSession({ askModRow: beforeClose }));
    let current: ContextType<typeof ModRowAskerContext>;
    let actions: DaemonSessionActions | undefined;
    function Harness() {
      current = useContext(ModRowAskerContext);
      actions = useDaemonActions();
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: true });
    const row: DaemonModRow = {
      component: 'AssistantMessage',
      props: { text: 'Original', isFirstOfReply: true },
    };
    const before = requireActions(current);
    before.watch(row, () => {});
    await flushPromises();
    expect(beforeClose).toHaveBeenCalledWith(row);

    await act(async () => requireActions(actions).clearSession());
    expect(current).toBeUndefined();
    sdkMocks.sessions.push(
      createMockSession({ eventEpoch: 'epoch-2', askModRow: afterReopen }),
    );
    let reload!: Promise<void>;
    act(() => {
      reload = requireActions(actions).loadSession('session-1');
    });
    await act(async () => {
      await reload;
      await flushPromises();
    });

    const reopened = requireActions(current);
    expect(reopened).not.toBe(before);
    reopened.watch(row, () => {});
    await flushPromises();
    expect(afterReopen).toHaveBeenCalledWith(row);
    expect(reopened.answer(row)).toEqual({ text: 'Rewritten' });
  });

  it.each(['request', 'tool'] as const)(
    'bridges trajectory replay and metadata-only events on the existing subscription (%s)',
    async (kind) => {
      const frame = (
        id: number,
        phase: 'started' | 'ended',
        executionId = 'tool-1',
      ) => lifecycleFrame(id, phase, executionId, kind);
      const release = createDeferred<void>();
      const seen = createDeferred<void>();
      const events = vi.fn(async function* (
        opts: { signal?: AbortSignal } = {},
      ) {
        await release.promise;
        yield frame(2, 'ended');
        yield replayComplete;
        yield frame(3, 'started', 'tool-2');
        seen.resolve();
        await untilAborted(opts.signal);
      });
      sdkMocks.sessions.push(
        createMockSession({
          lastEventId: 1,
          replaySnapshot: {
            compactedReplay: [frame(1, 'started')],
            liveJournal: [],
          },
          events,
        }),
      );
      let snapshot: ReturnType<typeof useTrajectoryLiveSnapshot> | undefined;
      let blocks: readonly DaemonTranscriptBlock[] = [];
      function Harness() {
        snapshot = useTrajectoryLiveSnapshot();
        blocks = useDaemonTranscriptBlocks();
        return null;
      }
      await renderWithProvider(<Harness />, { autoConnect: true });
      expect(snapshot?.status).toBe('catching-up');
      expect(
        [
          ...snapshot![kind === 'tool' ? 'tools' : 'requests'].entries.values(),
        ].map((entry) => entry.status),
      ).toEqual(['unknown']);
      await act(async () => {
        release.resolve();
        await seen.promise;
        await flushPromises();
      });
      expect(events).toHaveBeenCalledTimes(1);
      expect(snapshot).toMatchObject({
        status: 'live',
        epoch: 'epoch-1',
        lastEventId: 3,
      });
      expect(
        [
          ...snapshot![kind === 'tool' ? 'tools' : 'requests'].entries.values(),
        ].map((entry) => entry.status),
      ).toEqual(['success', 'running']);
      expect(blocks).toEqual([]);
    },
  );

  it.each(['request', 'tool'] as const)(
    'seeds trajectory from the memory supplement while paged history is not yet persisted (%s)',
    async (kind) => {
      const frame = (
        id: number,
        phase: 'started' | 'ended',
        executionId = 'tool-1',
      ) => lifecycleFrame(id, phase, executionId, kind);
      sdkMocks.capabilities.mockResolvedValue({
        workspaceCwd: '/mock-workspace',
        features: ['session_transcript_pagination'],
      });
      sdkMocks.sessions.push(
        createMockSession({
          lastEventId: 2,
          replaySnapshot: {
            compactedReplay: [frame(1, 'started')],
            liveJournal: [],
            lifecycleReplay: [frame(1, 'started'), frame(2, 'ended')],
            lifecycleReplayIncomplete: true,
          },
          async *events(opts = {}) {
            yield replayComplete;
            await untilAborted(opts.signal);
          },
        }),
      );
      let snapshot: ReturnType<typeof useTrajectoryLiveSnapshot> | undefined;
      let blocks: readonly DaemonTranscriptBlock[] = [];
      function Harness() {
        snapshot = useTrajectoryLiveSnapshot();
        blocks = useDaemonTranscriptBlocks();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        historyPageSize: 100,
      });
      expect(snapshot).toMatchObject({
        status: 'live',
        lastEventId: 2,
        incomplete: true,
      });
      expect(
        [
          ...snapshot![kind === 'tool' ? 'tools' : 'requests'].entries.values(),
        ].map((entry) => entry.status),
      ).toEqual(['success']);
      expect(blocks).toEqual([]);
    },
  );

  it('tracks live lifecycle events on a cursorless attachment without replay_complete', async () => {
    const session = createMockSession({
      lastEventId: undefined,
      async *events(opts = {}) {
        session.eventEpoch = 'learned-epoch';
        yield lifecycleFrame(1, 'started', 'request-1', 'request');
        await untilAborted(opts.signal);
      },
    });
    session.eventEpoch = undefined;
    sdkMocks.sessions.push(session);
    let snapshot: ReturnType<typeof useTrajectoryLiveSnapshot> | undefined;
    function Harness() {
      snapshot = useTrajectoryLiveSnapshot();
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: true });
    expect(snapshot).toMatchObject({ status: 'live', epoch: 'learned-epoch' });
    expect([...snapshot!.requests.entries.values()]).toEqual([
      expect.objectContaining({ status: 'running' }),
    ]);
  });

  it('retains trajectory terminals and recovers a short disconnect on the same session', async () => {
    const drop = createDeferred<void>();
    const connected = createDeferred<void>();
    const resumed = createDeferred<void>();
    let subscriptions = 0;
    sdkMocks.sessions.push(
      createMockSession({
        lastEventId: 0,
        async *events(opts = {}) {
          subscriptions++;
          if (subscriptions === 1) {
            yield replayComplete;
            yield lifecycleFrame(1, 'started');
            connected.resolve();
            await drop.promise;
            return;
          }
          yield lifecycleFrame(2, 'ended');
          yield replayComplete;
          resumed.resolve();
          await untilAborted(opts.signal);
        },
      }),
    );
    let snapshot: ReturnType<typeof useTrajectoryLiveSnapshot> | undefined;
    function Harness() {
      snapshot = useTrajectoryLiveSnapshot();
      return null;
    }
    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await connected.promise;
    expect([...snapshot!.tools.entries.values()][0]?.status).toBe('running');
    await act(async () => {
      drop.resolve();
      await resumed.promise;
      await flushPromises();
    });
    expect(subscriptions).toBe(2);
    expect(snapshot?.status).toBe('live');
    expect(
      [...snapshot!.tools.entries.values()].map((entry) => entry.status),
    ).toEqual(['success']);
  });

  it('invalidates the previous trajectory while a same-id workspace switch is loading', async () => {
    sdkMocks.sessions.push(
      createMockSession({
        async *events(opts = {}) {
          yield replayComplete;
          yield lifecycleFrame(1, 'started');
          await untilAborted(opts.signal);
        },
      }),
    );
    let snapshot: ReturnType<typeof useTrajectoryLiveSnapshot> | undefined;
    let actions: DaemonSessionActions | undefined;
    function Harness() {
      snapshot = useTrajectoryLiveSnapshot();
      actions = useDaemonActions();
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: true });
    expect([...snapshot!.tools.entries.values()][0]?.status).toBe('running');
    const pendingLoad = createDeferred<MockSession>();
    sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
      async () => pendingLoad.promise,
    );
    let switched!: Promise<void>;
    await act(async () => {
      switched = requireActions(actions).loadSession('session-1', {
        workspaceCwd: '/other-workspace',
      });
      await flushPromises();
    });
    expect(snapshot).toMatchObject({ status: 'stale' });
    expect([...snapshot!.tools.entries.values()]).toEqual([
      expect.objectContaining({
        event: expect.objectContaining({ executionId: 'tool-1' }),
        status: 'unknown',
      }),
    ]);
    await act(async () => {
      pendingLoad.resolve(
        createMockSession({
          workspaceCwd: '/other-workspace',
          events: createIdleEvents(),
        }),
      );
      await switched;
      await flushPromises();
    });
    expect(snapshot?.scope).toContain('/other-workspace');
  });

  it('rebuilds trajectory from a fresh snapshot after ring eviction', async () => {
    const gap = createDeferred<void>();
    const loaded = createDeferred<void>();
    sdkMocks.sessions.push(
      createMockSession({
        lastEventId: 0,
        async *events() {
          yield replayComplete;
          yield lifecycleFrame(1, 'started');
          await gap.promise;
          yield {
            v: 1,
            type: 'state_resync_required',
            data: { reason: 'ring_evicted' },
          };
        },
      }),
      createMockSession({
        lastEventId: 10,
        replaySnapshot: {
          compactedReplay: [lifecycleFrame(10, 'ended')],
          liveJournal: [],
        },
        async *events(opts = {}) {
          yield replayComplete;
          loaded.resolve();
          await untilAborted(opts.signal);
        },
      }),
    );
    let snapshot: ReturnType<typeof useTrajectoryLiveSnapshot> | undefined;
    function Harness() {
      snapshot = useTrajectoryLiveSnapshot();
      return null;
    }
    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      gap.resolve();
      await loaded.promise;
      await flushPromises();
    });
    expect(snapshot).toMatchObject({ status: 'live', lastEventId: 10 });
    expect(
      [...snapshot!.tools.entries.values()].map((entry) => entry.status),
    ).toEqual(['success']);
  });

  it('retains a persisted viewport boundary after the legacy live window reaches capacity', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const replay = (id: number): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: `turn-${id}` },
          _meta: {
            'qwen.session.recordId': `record-${id}`,
            qwenTranscript: { sourceRecordIds: [`record-${id}`] },
          },
        },
      },
    });
    sdkMocks.sessions.push(
      createMockSession({
        replaySnapshot: {
          compactedReplay: [replay(1), replay(2), replay(3)],
          liveJournal: [],
        },
      }),
    );
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    let navigation:
      | ReturnType<typeof useDaemonHistoryNavigationStore>
      | undefined;
    function Harness() {
      history = useDaemonTranscriptHistory();
      navigation = useDaemonHistoryNavigationStore();
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: true, maxBlocks: 2 });
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      events: [replay(0)],
      hasMore: false,
    });
    expect(navigation?.captureLiveBoundary()).toMatchObject({
      beforeRecordId: 'record-2',
      reachable: true,
    });
    await act(async () => {
      await history?.loadMore();
    });
    expect(history).toMatchObject({ hasMore: false, capacityReached: true });
    expect(navigation?.captureLiveBoundary()).toMatchObject({
      beforeRecordId: 'record-2',
      reachable: true,
    });
  });

  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    sdkMocks.reset();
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
    vi.unstubAllGlobals();
  });

  it('exposes idle connection state without auto connect', async () => {
    let connection: DaemonConnectionState | undefined;
    let blocks: readonly DaemonTranscriptBlock[] | undefined;

    function Harness() {
      connection = useDaemonConnection();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />);

    expect(connection).toEqual({ status: 'idle' });
    expect(blocks).toEqual([]);
  });

  it('loads headless turn metadata only when the capability is present', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_turn_navigation'],
    });
    const getTurnIndexPage = vi.fn(async () => ({
      v: 1 as const,
      sessionId: 'session-navigation',
      snapshot: 'snapshot-1',
      totalTurns: 300,
      start: 299,
      turns: [
        {
          ordinal: 299,
          turnId: 'turn-299',
          kind: 'prompt' as const,
          label: 'Newest turn',
        },
      ],
    }));
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'session-navigation',
        getTurnIndexPage,
      }),
    );
    let navigation: DaemonTurnNavigationSnapshot | undefined;

    function Harness() {
      navigation = useDaemonTurnNavigationState();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await vi.waitFor(() => expect(navigation?.mode).toBe('ready'));
    });

    expect(getTurnIndexPage).toHaveBeenCalledWith({ limit: 200 });
    expect(navigation).toMatchObject({
      sessionId: 'session-navigation',
      totalTurns: 300,
      effectiveTurnCount: 300,
    });
  });

  it('loads turn metadata after replay without animation frames', async () => {
    vi.stubGlobal('requestAnimationFrame', undefined);
    vi.stubGlobal('cancelAnimationFrame', undefined);
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_turn_navigation'],
    });
    const session = createMockSession({
      replaySnapshot: createTextReplaySnapshot('restored transcript'),
    });
    sdkMocks.sessions.push(session);
    let navigation: DaemonTurnNavigationSnapshot | undefined;

    function Harness() {
      navigation = useDaemonTurnNavigationState();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await vi.waitFor(() => expect(navigation?.mode).toBe('ready'));
    });

    expect(navigation?.sessionId).toBe(session.sessionId);
    expect(session.getTurnIndexPage).toHaveBeenCalledExactlyOnceWith({
      limit: 200,
    });
  });

  it('accepts a refreshed turn index while a peer deletion reloads history', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_turn_navigation'],
    });
    const sessionId = 'session-navigation';
    const deletion = createDeferred<DaemonEvent>();
    const reload = createDeferred<void>();
    const refreshedIndex =
      createDeferred<Awaited<ReturnType<MockSession['getTurnIndexPage']>>>();
    const initialIndex = {
      v: 1 as const,
      sessionId,
      snapshot: 'before-deletion',
      totalTurns: 1,
      start: 0,
      turns: [
        {
          ordinal: 0,
          turnId: 'record-1',
          kind: 'prompt' as const,
          label: 'Prompt',
        },
      ],
    };
    const getTurnIndexPage = vi
      .fn<MockSession['getTurnIndexPage']>()
      .mockResolvedValueOnce(initialIndex)
      .mockReturnValue(refreshedIndex.promise);
    sdkMocks.sessions.push(
      createMockSession({
        sessionId,
        getTurnIndexPage,
        async *events(options) {
          yield await deletion.promise;
          yield* createIdleEvents()(options);
        },
      }),
    );
    let connection: DaemonConnectionState | undefined;
    let navigation: ReturnType<typeof useDaemonTurnNavigationStore> | undefined;
    function Harness() {
      connection = useDaemonConnection();
      navigation = useDaemonTurnNavigationStore();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await vi.waitFor(() =>
      expect(navigation?.getSnapshot().mode).toBe('ready'),
    );
    const load = sdkMocks.MockDaemonSessionClient.load;
    load.mockImplementationOnce(async (client) => {
      await reload.promise;
      const replacement = createMockSession({ sessionId });
      replacement.client = client as MockClient;
      return replacement;
    });
    try {
      await act(async () => {
        deletion.resolve({
          v: 1,
          type: 'session_messages_deleted',
          originatorClientId: 'peer-client',
          data: {
            deletedGroupIds: ['record-1'],
            deletedPromptIds: ['prompt-1'],
          },
        });
      });
      expect(load).toHaveBeenCalledTimes(2);
      expect(getTurnIndexPage).toHaveBeenCalledTimes(2);
      expect(connection?.loadingTranscript).toBe(true);
      expect(navigation?.getSnapshot().mode).toBe('loading');

      await act(async () => {
        refreshedIndex.resolve({
          ...initialIndex,
          snapshot: 'after-deletion',
          totalTurns: 0,
          turns: [],
        });
      });
      expect(connection?.loadingTranscript).toBe(true);
      expect(navigation?.getSnapshot()).toMatchObject({
        mode: 'ready',
        totalTurns: 0,
      });
    } finally {
      await act(async () => {
        reload.resolve();
      });
    }
  });

  it('does not read turn metadata from a legacy daemon', async () => {
    const getTurnIndexPage = vi.fn();
    sdkMocks.sessions.push(
      createMockSession({ sessionId: 'session-legacy', getTurnIndexPage }),
    );
    let navigation: DaemonTurnNavigationSnapshot | undefined;

    function Harness() {
      navigation = useDaemonTurnNavigationState();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });

    expect(navigation).toMatchObject({
      sessionId: 'session-legacy',
      mode: 'legacy',
      fallbackReason: 'unsupported',
    });
    expect(getTurnIndexPage).not.toHaveBeenCalled();
  });

  it('keeps the session connected when initial turn metadata fails', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_turn_navigation'],
    });
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'session-navigation',
        getTurnIndexPage: vi.fn(async () => {
          throw new Error('metadata unavailable');
        }),
      }),
    );
    let connection: DaemonConnectionState | undefined;
    let navigation: DaemonTurnNavigationSnapshot | undefined;

    function Harness() {
      connection = useDaemonConnection();
      navigation = useDaemonTurnNavigationState();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await vi.waitFor(() => expect(navigation?.mode).toBe('degraded'));
    });

    expect(connection?.status).toBe('connected');
    expect(navigation?.error).toMatchObject({
      operation: 'index',
      message: 'metadata unavailable',
      retryable: true,
    });
  });

  it('adds an exact provisional turn after prompt admission', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_turn_navigation'],
    });
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'session-navigation',
        getTurnIndexPage: vi.fn(async () => ({
          v: 1 as const,
          sessionId: 'session-navigation',
          snapshot: 'snapshot-1',
          totalTurns: 0,
          start: 0,
          turns: [],
        })),
      }),
    );
    let actions: DaemonSessionActions | undefined;
    let navigation: DaemonTurnNavigationSnapshot | undefined;

    function Harness() {
      actions = useDaemonActions();
      navigation = useDaemonTurnNavigationState();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await vi.waitFor(() => expect(navigation?.mode).toBe('ready'));
      await requireActions(actions).submitPrompt('A precise prompt');
    });

    expect(navigation?.provisionalTurns).toMatchObject([
      {
        provisionalId: 'live:prompt-1',
        promptId: 'prompt-1',
        label: 'A precise prompt',
      },
    ]);
  });

  it('skips malformed persisted events while locating a healthy historical turn', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_turn_navigation'],
    });
    const malformedEvent = {
      v: 1,
      id: { toString: null, valueOf: null },
      type: 'session_update',
      data: { update: { sessionUpdate: 'plan', entries: [] } },
    } as unknown as DaemonEvent;
    sdkMocks.sessions.push(
      createMockSession({
        getTurnIndexPage: vi.fn(async () => ({
          v: 1 as const,
          sessionId: 'session-1',
          snapshot: 'snapshot-1',
          totalTurns: 1,
          start: 0,
          turns: [
            {
              ordinal: 0,
              turnId: 'turn-0',
              kind: 'prompt' as const,
              label: 'Healthy prompt',
            },
          ],
        })),
        getTranscriptPage: vi.fn(async () => ({
          v: 1 as const,
          sessionId: 'session-1',
          hasMore: false,
          targetRecordId: 'turn-0',
          events: [
            malformedEvent,
            {
              v: 1,
              id: 2,
              type: 'session_update',
              data: {
                update: {
                  sessionUpdate: 'user_message_chunk',
                  content: { type: 'text', text: 'Healthy prompt' },
                  _meta: { qwenTranscript: { sourceRecordIds: ['turn-0'] } },
                },
              },
            } as DaemonEvent,
          ],
        })),
      }),
    );
    let navigationStore:
      | ReturnType<typeof useDaemonTurnNavigationStore>
      | undefined;
    let navigation: DaemonTurnNavigationSnapshot | undefined;
    let liveBlocks: readonly DaemonTranscriptBlock[] = [];
    function Harness() {
      navigationStore = useDaemonTurnNavigationStore();
      navigation = useDaemonTurnNavigationState();
      liveBlocks = useDaemonTranscriptBlocks();
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await vi.waitFor(() => expect(navigation?.mode).toBe('ready'));
      await expect(navigationStore!.locateOrdinal(0)).resolves.toMatchObject({
        turnId: 'turn-0',
        view: 'historical',
      });
    });
    expect(navigation?.error).toBeUndefined();
    expect(
      [...navigation!.historicalPages.values()].flatMap((page) => page.blocks),
    ).toContainEqual(
      expect.objectContaining({ kind: 'user', text: 'Healthy prompt' }),
    );
    expect(liveBlocks).toEqual([]);
  });

  it('remembers a removed prompt broadcast that precedes its admission response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_turn_navigation'],
    });
    const accepted = createDeferred<NonBlockingPromptAccepted>();
    const removal = createDeferred<void>();
    const removalDelivered = createDeferred<void>();
    const session = createMockSession({
      submitPrompt: vi.fn(() => accepted.promise),
      async *events(opts = {}) {
        await removal.promise;
        yield {
          v: 1,
          id: 1,
          type: 'pending_prompt_completed',
          originatorClientId: 'client-1',
          data: {
            sessionId: 'session-1',
            promptId: 'removed-prompt',
            state: 'removed',
          },
        } as DaemonEvent;
        removalDelivered.resolve();
        yield* createIdleEvents()(opts);
      },
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;
    let navigation: DaemonTurnNavigationSnapshot | undefined;
    let navigationStore:
      | ReturnType<typeof useDaemonTurnNavigationStore>
      | undefined;
    function Harness() {
      actions = useDaemonActions();
      navigation = useDaemonTurnNavigationState();
      navigationStore = useDaemonTurnNavigationStore();
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: true });
    let submission: Promise<{ promptId: string }> | undefined;
    await act(async () => {
      await vi.waitFor(() => expect(navigation?.mode).toBe('ready'));
      submission = requireActions(actions).submitPrompt('Never executed', {
        optimisticUserMessage: false,
      });
      await vi.waitFor(() =>
        expect(session.submitPrompt).toHaveBeenCalledOnce(),
      );
      removal.resolve();
      await removalDelivered.promise;
    });
    await act(async () => {
      accepted.resolve({ promptId: 'removed-prompt', lastEventId: 0 });
      await submission;
      await navigationStore!.refreshHead();
    });
    expect(navigation?.provisionalTurns).toEqual([]);
    expect(navigation?.effectiveTurnCount).toBe(navigation?.totalTurns);
  });

  it('associates an admitted prompt with the exact optimistic user block', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_turn_navigation'],
    });
    sdkMocks.sessions.push(createMockSession());
    let actions: DaemonSessionActions | undefined;
    let navigation: DaemonTurnNavigationSnapshot | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];
    function Harness() {
      actions = useDaemonActions();
      navigation = useDaemonTurnNavigationState();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await vi.waitFor(() => expect(navigation?.mode).toBe('ready'));
      await requireActions(actions).submitPrompt('Exact optimistic prompt', {
        optimisticUserMessage: true,
      });
    });
    const optimistic = blocks.find(
      (block) =>
        block.kind === 'user' && block.text === 'Exact optimistic prompt',
    );
    expect(optimistic).toBeDefined();
    expect(optimistic?.promptId).toBe('prompt-1');
    expect(navigation?.provisionalTurns).toMatchObject([
      { promptId: 'prompt-1', blockId: optimistic!.id },
    ]);
  });

  it.each(['full', 'summary'] as const)(
    'materializes an anchored turn outside the live transcript in %s mode',
    async (subagentTranscriptMode) => {
      sdkMocks.capabilities.mockResolvedValue({
        workspaceCwd: '/mock-workspace',
        features: ['session_turn_navigation'],
      });
      const liveOverlapEvent = {
        v: 1,
        id: 2,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'Live prompt' },
            _meta: {
              qwenTranscript: { sourceRecordIds: ['live-turn'] },
            },
          },
        },
      } as DaemonEvent;
      const session = createMockSession({
        sessionId: 'session-navigation',
        replaySnapshot: {
          compactedReplay: [],
          liveJournal: [liveOverlapEvent],
        },
        getTurnIndexPage: vi.fn(async () => ({
          v: 1 as const,
          sessionId: 'session-navigation',
          snapshot: 'snapshot-1',
          totalTurns: 1,
          start: 0,
          turns: [
            {
              ordinal: 0,
              turnId: 'turn-0',
              kind: 'prompt' as const,
              label: 'Historical prompt',
            },
          ],
        })),
        getTranscriptPage: vi.fn(async () => ({
          v: 1 as const,
          sessionId: 'session-navigation',
          events: [
            {
              v: 1,
              id: 1,
              type: 'session_update',
              data: {
                update: {
                  sessionUpdate: 'user_message_chunk',
                  content: { type: 'text', text: 'Historical prompt' },
                  _meta: {
                    qwenTranscript: { sourceRecordIds: ['turn-0'] },
                  },
                },
              },
            },
            liveOverlapEvent,
          ],
          hasMore: false,
          targetRecordId: 'turn-0',
          hasOlder: false,
        })),
      });
      sdkMocks.sessions.push(session);
      let navigationStore:
        | ReturnType<typeof useDaemonTurnNavigationStore>
        | undefined;
      let navigation: DaemonTurnNavigationSnapshot | undefined;

      function Harness() {
        navigationStore = useDaemonTurnNavigationStore();
        navigation = useDaemonTurnNavigationState();
        return null;
      }

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        subagentTranscriptMode,
      });
      await act(async () => {
        await vi.waitFor(() => expect(navigation?.mode).toBe('ready'));
      });

      let location: Awaited<
        ReturnType<
          ReturnType<typeof useDaemonTurnNavigationStore>['locateOrdinal']
        >
      >;
      await act(async () => {
        location = await navigationStore!.locateOrdinal(0);
      });

      expect(location!).toMatchObject({
        turnId: 'turn-0',
        view: 'historical',
      });
      expect(navigation?.historicalPages.size).toBe(1);
      expect(navigation?.historicalRanges).toHaveLength(1);
      const historicalPage = [...navigation!.historicalPages.values()][0];
      expect([...historicalPage!.recordIds]).toEqual(['turn-0']);
      expect(navigation?.historicalRanges[0]?.newer).toEqual({ kind: 'live' });
      expect(session.getTranscriptPage).toHaveBeenCalledWith({
        atRecordId: 'turn-0',
        snapshot: 'snapshot-1',
        limit: 200,
        ...(subagentTranscriptMode === 'summary'
          ? { compactedReplayMode: 'summary' }
          : {}),
      });
    },
  );

  it('does not rerender streaming state consumers for equivalent transcript updates', async () => {
    let store: DaemonTranscriptStore | undefined;
    let renderCount = 0;

    function Harness() {
      store = useDaemonTranscriptStore();
      useDaemonStreamingState();
      renderCount += 1;
      return null;
    }

    await renderWithProvider(<Harness />);
    const initialRenderCount = renderCount;

    act(() => {
      store?.appendLocalUserMessage('first');
      store?.appendLocalUserMessage('second');
    });

    expect(renderCount).toBe(initialRenderCount);
  });

  it('keeps capabilities handshake failures out of the transcript', async () => {
    sdkMocks.capabilities.mockRejectedValue(
      Object.assign(new Error('GET /capabilities: HTTP 400'), { status: 400 }),
    );
    let connection: DaemonConnectionState | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      connection = useDaemonConnection();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });

    await act(async () => {
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'error',
      error: 'GET /capabilities: HTTP 400',
    });
    expect(blocks).toEqual([]);
  });

  it('connects without creating a session by default', async () => {
    sdkMocks.workspaceProviders.mockResolvedValueOnce({
      v: 1,
      workspaceCwd: '/mock-workspace',
      initialized: true,
      approvalMode: 'yolo',
      providers: [],
    });
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
    });

    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).not.toHaveBeenCalled();
    expect(connection).toMatchObject({
      status: 'connected',
      workspaceCwd: '/mock-workspace',
      currentMode: 'yolo',
      gitBranch: 'main',
    });
    expect(connection).not.toHaveProperty('sessionId');
  });

  it('loads standalone sessions without workspace fallback or metadata calls', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/primary',
          primary: true,
          trusted: true,
        },
      ],
    });
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'standalone-1',
        workspaceCwd: '/private/standalone-1',
        session: {
          sessionId: 'standalone-1',
          workspaceCwd: '/private/standalone-1',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          projectlessOutputDirectory: '/output/standalone-1',
          workingDirectory: { state: 'ready' },
        },
      }),
    );
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'standalone-1',
      sessionContext: { kind: 'standalone' },
    });
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('connected'));
    });

    expect(
      sdkMocks.MockDaemonSessionClient.loadStandalone,
    ).toHaveBeenCalledWith(
      expect.anything(),
      'standalone-1',
      { timeoutMs: 70_000 },
      expect.any(String),
    );
    expect(sdkMocks.MockDaemonSessionClient.load).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceProviders).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceSkills).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceByCwd).not.toHaveBeenCalled();
    expect(connection).toMatchObject({
      sessionContext: { kind: 'standalone' },
      workspaceCwd: undefined,
      standaloneSession: {
        projectlessOutputDirectory: '/output/standalone-1',
        workingDirectory: { state: 'ready' },
      },
    });

    await act(async () => {
      await actions?.listSessions();
    });
    expect(sdkMocks.listStandaloneSessions).toHaveBeenCalledOnce();
  });

  it('resumes standalone sessions through the dedicated route', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'standalone-resumed',
        workspaceCwd: '/private/standalone-resumed',
        session: {
          sessionId: 'standalone-resumed',
          workspaceCwd: '/private/standalone-resumed',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          projectlessOutputDirectory: '/output/standalone-resumed',
          workingDirectory: { state: 'ready' },
        },
      }),
    );
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
      sessionContext: { kind: 'standalone' },
    });
    await act(async () => flushPromises());
    let resume!: Promise<void>;
    act(() => {
      resume = requireActions(actions).resumeSession('standalone-resumed', {
        sessionContext: { kind: 'standalone' },
      });
    });
    await act(async () => flushPromises());
    await expect(resume).resolves.toBeUndefined();

    expect(
      sdkMocks.MockDaemonSessionClient.resumeStandalone,
    ).toHaveBeenCalledWith(
      expect.anything(),
      'standalone-resumed',
      { timeoutMs: 70_000 },
      expect.any(String),
    );
    expect(sdkMocks.MockDaemonSessionClient.resume).not.toHaveBeenCalled();
    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'standalone-resumed',
      sessionContext: { kind: 'standalone' },
      workspaceCwd: undefined,
    });
  });

  it('keeps standalone working-directory failures target-scoped', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });
    sdkMocks.MockDaemonSessionClient.loadStandalone.mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        { code: 'working_directory_compromised', retryable: false },
        'working directory compromised',
      ),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'standalone-broken',
      sessionContext: { kind: 'standalone' },
    });
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('error'));
    });

    expect(connection).toMatchObject({
      sessionId: 'standalone-broken',
      sessionContext: { kind: 'standalone' },
      standaloneSession: {
        errorCode: 'working_directory_compromised',
      },
    });
    expect(connection?.workspaceCwd).toBeUndefined();
    expect(
      sdkMocks.MockDaemonSessionClient.loadStandalone,
    ).toHaveBeenCalledOnce();
    expect(sdkMocks.MockDaemonSessionClient.load).not.toHaveBeenCalled();
  });

  it.each([
    [409, 'session_writer_conflict'],
    [503, 'session_writer_unavailable'],
    [409, 'session_writer_lost'],
    [409, 'session_transcript_changed'],
  ] as const)(
    'pauses standalone restore on %s %s until explicit retry',
    async (status, code) => {
      sdkMocks.capabilities.mockResolvedValue({
        workspaceCwd: '/primary',
        features: ['standalone_sessions_v1'],
      });
      sdkMocks.MockDaemonSessionClient.loadStandalone.mockRejectedValue(
        new DaemonHttpError(status, { code, retryable: true }, 'writer fenced'),
      );
      let connection: DaemonConnectionState | undefined;
      let actions: DaemonSessionActions | undefined;
      function Harness() {
        connection = useDaemonConnection();
        actions = useDaemonActions();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        autoReconnect: true,
        reconnectDelayMs: 1,
        sessionId: 'fenced',
        sessionContext: { kind: 'standalone' },
      });
      await act(async () => {
        await vi.waitFor(() => expect(connection?.status).toBe('error'));
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
      expect(connection).toMatchObject({
        sessionId: 'fenced',
        standaloneSession: { errorCode: code },
        error: 'writer fenced',
      });
      expect(
        sdkMocks.MockDaemonSessionClient.loadStandalone,
      ).toHaveBeenCalledOnce();
      sdkMocks.MockDaemonSessionClient.loadStandalone.mockReset();
      sdkMocks.MockDaemonSessionClient.loadStandalone.mockRejectedValue(
        new DaemonHttpError(status, { code, retryable: true }, 'writer fenced'),
      );
      let retry!: Promise<void>;
      act(() => {
        retry = requireActions(actions).loadSession('fenced', {
          sessionContext: { kind: 'standalone' },
        });
        void retry.catch(() => undefined);
      });
      await act(async () => {
        await vi.waitFor(() =>
          expect(
            sdkMocks.MockDaemonSessionClient.loadStandalone,
          ).toHaveBeenCalledOnce(),
        );
      });
      await expect(retry).rejects.toMatchObject({ status });
      expect(
        sdkMocks.MockDaemonSessionClient.loadStandalone,
      ).toHaveBeenCalledOnce();
      expect(
        sdkMocks.MockDaemonSessionClient.createStandalone,
      ).not.toHaveBeenCalled();
      expect(sdkMocks.MockDaemonSessionClient.load).not.toHaveBeenCalled();
    },
  );

  it('loads Live sessions through the unique trusted runtime without exposing its cwd', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['multi_workspace_sessions'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/primary',
          primary: true,
          trusted: true,
        },
        {
          id: 'live',
          cwd: '/conversations',
          kind: 'live',
          primary: false,
          trusted: true,
        },
      ],
    });
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'live-1',
        workspaceCwd: '/conversations',
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'live-1',
      sessionContext: { kind: 'live' },
    });
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('connected'));
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledWith(
      expect.anything(),
      'live-1',
      expect.objectContaining({ workspaceCwd: '/conversations' }),
      expect.anything(),
    );
    expect(sdkMocks.workspaceProviders).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceSkills).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceByCwd).not.toHaveBeenCalled();
    expect(connection).toMatchObject({
      sessionContext: { kind: 'live' },
      workspaceCwd: undefined,
    });
  });

  it('fails a Live load once when runtime ownership is ambiguous', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['multi_workspace_sessions'],
      workspaces: [
        {
          id: 'live-a',
          cwd: '/conversations/a',
          kind: 'live',
          primary: false,
          trusted: true,
        },
        {
          id: 'live-b',
          cwd: '/conversations/b',
          kind: 'live',
          primary: false,
          trusted: true,
        },
      ],
    });
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: true,
      sessionId: 'live-ambiguous',
      sessionContext: { kind: 'live' },
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('error'));
      await flushPromises();
    });
    await act(async () => {
      await wait(20);
      await flushPromises();
    });

    expect(connection).toMatchObject({
      error: 'Daemon advertises multiple Live session runtimes',
      sessionContext: { kind: 'live' },
    });
    expect(sdkMocks.capabilities).toHaveBeenCalledOnce();
    expect(sdkMocks.MockDaemonSessionClient.load).not.toHaveBeenCalled();
    expect(
      sdkMocks.MockDaemonSessionClient.loadStandalone,
    ).not.toHaveBeenCalled();
  });

  it('rejects a non-workspace context combined with workspaceCwd before connecting', async () => {
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      workspaceCwd: '/primary',
      sessionContext: { kind: 'standalone' },
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'error',
      error: 'standalone session context cannot include workspaceCwd',
    });
    expect(sdkMocks.capabilities).not.toHaveBeenCalled();

    await act(async () => {
      await expect(requireActions(actions).createSession()).rejects.toThrow(
        'standalone session context cannot include workspaceCwd',
      );
    });
    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).not.toHaveBeenCalled();
    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).not.toHaveBeenCalled();
    expect(connection).toMatchObject({
      status: 'error',
      error: 'standalone session context cannot include workspaceCwd',
    });
  });

  it('does not start a controlled load for conflicting context props', async () => {
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'standalone-conflict',
      workspaceCwd: '/primary',
      sessionContext: { kind: 'standalone' },
    });
    await act(async () => flushPromises());

    expect(connection).toMatchObject({
      status: 'error',
      error: 'standalone session context cannot include workspaceCwd',
    });
    expect(
      sdkMocks.MockDaemonSessionClient.loadStandalone,
    ).not.toHaveBeenCalled();
    expect(sdkMocks.MockDaemonSessionClient.load).not.toHaveBeenCalled();
  });

  it('keeps a connected session attached when controlled props become conflicting', async () => {
    const activeSession = createMockSession({
      sessionId: 'workspace-active',
      workspaceCwd: '/workspace/active',
      events: createIdleEvents(),
    });
    sdkMocks.sessions.push(activeSession);
    let trajectoryStore: ContextType<typeof TrajectoryLiveContext>;
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      trajectoryStore = useContext(TrajectoryLiveContext);
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'workspace-active',
      sessionContext: { kind: 'workspace', cwd: '/workspace/active' },
    });
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('connected'));
    });
    const invalidation = vi.spyOn(trajectoryStore!, 'invalidate');
    sdkMocks.MockDaemonSessionClient.load.mockClear();
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect
          sessionId="standalone-conflict"
          workspaceCwd="/workspace/active"
          sessionContext={{ kind: 'standalone' }}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => flushPromises());

    expect(
      invalidation.mock.calls.filter(
        ([, reason]) => reason === 'stream_closed',
      ),
    ).toHaveLength(2);
    expect(connection).toMatchObject({
      status: 'error',
      error: 'standalone session context cannot include workspaceCwd',
    });
    expect(sdkMocks.MockDaemonSessionClient.load).not.toHaveBeenCalled();
    expect(
      sdkMocks.MockDaemonSessionClient.loadStandalone,
    ).not.toHaveBeenCalled();
    expect(activeSession.detach).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining('/session/workspace-active/detach'),
      expect.anything(),
    );

    await act(async () => {
      await expect(requireActions(actions).createSession()).rejects.toThrow(
        'standalone session context cannot include workspaceCwd',
      );
    });
    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).not.toHaveBeenCalled();
    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).not.toHaveBeenCalled();
    expect(connection).toMatchObject({
      status: 'error',
      error: 'standalone session context cannot include workspaceCwd',
    });
    expect(activeSession.detach).not.toHaveBeenCalled();

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect
          sessionId="workspace-active"
          sessionContext={{ kind: 'workspace', cwd: '/workspace/active' }}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('connected'));
    });

    expect(sdkMocks.MockDaemonSessionClient.load).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining('/session/workspace-active/detach'),
      expect.anything(),
    );
  });

  it('updates an empty controlled provider when its session context changes', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
      sessionContext: { kind: 'workspace', cwd: '/primary' },
    });
    await act(async () => {
      await vi.waitFor(() =>
        expect(connection).toMatchObject({
          status: 'connected',
          sessionContext: { kind: 'workspace', cwd: '/primary' },
        }),
      );
    });

    sdkMocks.workspaceProviders.mockClear();
    sdkMocks.workspaceSkills.mockClear();
    sdkMocks.workspaceByCwd.mockClear();
    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect
          sessionContext={{ kind: 'standalone' }}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });
    await act(async () => {
      await vi.waitFor(() =>
        expect(connection).toMatchObject({
          status: 'connected',
          sessionContext: { kind: 'standalone' },
          workspaceCwd: undefined,
        }),
      );
    });

    expect(sdkMocks.workspaceProviders).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceSkills).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceByCwd).not.toHaveBeenCalled();
    expect(connection?.commands).toBeUndefined();
    expect(connection?.skills).toBeUndefined();
    expect(connection?.models).toBeUndefined();
    expect(connection?.providers).toBeUndefined();
    expect(connection?.currentModel).toBeUndefined();
    expect(connection?.currentMode).toBeUndefined();
    expect(connection?.gitBranch).toBeUndefined();
    expect(connection?.gitStatus).toBeUndefined();
    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).not.toHaveBeenCalled();
  });

  it('rehydrates models after repeatedly clearing a deferred standalone session', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1', 'standalone_session_options_v1'],
    });
    sdkMocks.getStandaloneSessionOptions.mockResolvedValue({
      v: 1,
      initialized: true,
      current: {
        authType: 'USE_OPENAI',
        modelId: 'qwen3.8-max(USE_OPENAI)',
      },
      approvalMode: 'default',
      providers: [
        {
          kind: 'model_provider',
          status: 'ok',
          authType: 'USE_OPENAI',
          models: [
            {
              modelId: 'qwen3.8-max(USE_OPENAI)',
              name: 'Qwen 3.8 Max',
              isCurrent: true,
              contextLimit: 65_536,
            },
          ],
        },
      ],
    });
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
      sessionContext: { kind: 'standalone' },
    });
    await act(async () => {
      await vi.waitFor(() =>
        expect(connection).toMatchObject({
          status: 'connected',
          sessionContext: { kind: 'standalone' },
          currentModel: 'qwen3.8-max(USE_OPENAI)',
          currentMode: 'default',
          contextWindow: 65_536,
        }),
      );
    });

    expect(connection?.models).toEqual([
      expect.objectContaining({
        id: 'qwen3.8-max(USE_OPENAI)',
        label: 'Qwen 3.8 Max',
        contextWindow: 65_536,
      }),
    ]);
    expect(connection?.workspaceCwd).toBeUndefined();
    expect(connection?.providers).toBeUndefined();
    expect(sdkMocks.getStandaloneSessionOptions).toHaveBeenCalledOnce();
    expect(sdkMocks.workspaceProviders).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceSkills).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceByCwd).not.toHaveBeenCalled();

    await act(async () => {
      await actions?.clearSession();
    });
    await act(async () => {
      await vi.waitFor(() => {
        expect(sdkMocks.getStandaloneSessionOptions).toHaveBeenCalledTimes(2);
        expect(connection?.currentModel).toBe('qwen3.8-max(USE_OPENAI)');
        expect(connection?.models).toHaveLength(1);
      });
    });

    await act(async () => {
      await actions?.clearSession();
    });
    await act(async () => {
      await vi.waitFor(() => {
        expect(sdkMocks.getStandaloneSessionOptions).toHaveBeenCalledTimes(3);
        expect(connection?.currentModel).toBe('qwen3.8-max(USE_OPENAI)');
        expect(connection?.models).toHaveLength(1);
      });
    });

    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).not.toHaveBeenCalled();
  });

  it('keeps a standalone draft usable when its options request fails', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1', 'standalone_session_options_v1'],
    });
    sdkMocks.getStandaloneSessionOptions.mockRejectedValue(
      new Error('options unavailable'),
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
      sessionContext: { kind: 'standalone' },
    });
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('connected'));
    });

    expect(connection?.models).toBeUndefined();
    expect(sdkMocks.getStandaloneSessionOptions).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('standalone session options failed'),
      expect.any(Error),
    );
    warn.mockRestore();
  });

  it('does not publish stale standalone options after switching contexts', async () => {
    const options = createDeferred<{
      v: 1;
      initialized: true;
      providers: never[];
    }>();
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1', 'standalone_session_options_v1'],
    });
    sdkMocks.getStandaloneSessionOptions.mockReturnValue(options.promise);
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
      sessionContext: { kind: 'standalone' },
    });
    await vi.waitFor(() =>
      expect(sdkMocks.getStandaloneSessionOptions).toHaveBeenCalledOnce(),
    );

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect
          sessionContext={{ kind: 'workspace', cwd: '/primary' }}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });
    await act(async () => {
      options.resolve({ v: 1, initialized: true, providers: [] });
      await flushPromises();
    });
    await act(async () => {
      await vi.waitFor(() =>
        expect(connection).toMatchObject({
          status: 'connected',
          sessionContext: { kind: 'workspace', cwd: '/primary' },
          workspaceCwd: '/primary',
        }),
      );
    });

    expect(connection?.currentModel).toBeUndefined();
    expect(sdkMocks.workspaceProviders).toHaveBeenCalled();
  });

  it('does not publish late standalone options over an attached session', async () => {
    const options = createDeferred<{
      v: 1;
      initialized: true;
      providers: Array<Record<string, unknown>>;
    }>();
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1', 'standalone_session_options_v1'],
    });
    sdkMocks.getStandaloneSessionOptions.mockReturnValue(options.promise);
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'standalone-fresh',
        workspaceCwd: '/private/standalone-fresh',
        session: {
          sessionId: 'standalone-fresh',
          workspaceCwd: '/private/standalone-fresh',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          projectlessOutputDirectory: '/output/standalone-fresh',
          workingDirectory: { state: 'ready' },
        },
      }),
    );
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
      sessionContext: { kind: 'standalone' },
    });
    await vi.waitFor(() =>
      expect(sdkMocks.getStandaloneSessionOptions).toHaveBeenCalledOnce(),
    );

    await act(async () => {
      await actions?.createSession();
    });
    await vi.waitFor(() =>
      expect(connection?.sessionId).toBe('standalone-fresh'),
    );

    await act(async () => {
      options.resolve({
        v: 1,
        initialized: true,
        providers: [
          {
            kind: 'model_provider',
            status: 'ok',
            authType: 'USE_OPENAI',
            models: [
              {
                modelId: 'qwen-options-late(USE_OPENAI)',
                name: 'Late Options Model',
                baseModelId: 'qwen-options-late',
                isCurrent: true,
                isRuntime: false,
                contextLimit: 65_536,
              },
            ],
          },
        ],
      });
      await flushPromises();
    });

    expect(connection?.sessionId).toBe('standalone-fresh');
    expect(
      connection?.models?.some((m) => m.id === 'qwen-options-late(USE_OPENAI)'),
    ).not.toBe(true);
  });

  it('does not reconnect for an equivalent inline session context', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });

    function Harness() {
      useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
      sessionContext: { kind: 'standalone' },
    });
    await act(async () => {
      await flushPromises();
    });
    expect(sdkMocks.capabilities).toHaveBeenCalledOnce();

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect
          sessionContext={{ kind: 'standalone' }}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });

    expect(sdkMocks.capabilities).toHaveBeenCalledOnce();
  });

  it('keeps a baseUrl-only session when its connected id is echoed as a prop', async () => {
    const keepConnected = createDeferred<void>();
    const createdSession = createMockSession({
      sessionId: 'session-echo',
      events: createPendingEvents(keepConnected),
    });
    sdkMocks.sessions.push(createdSession);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });
    await act(async () => requireActions(actions).newSession());
    await act(async () => {
      await vi.waitFor(() =>
        expect(connection).toMatchObject({
          status: 'connected',
          sessionId: 'session-echo',
        }),
      );
    });

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect
          sessionId={connection?.sessionId}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => flushPromises());

    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).toHaveBeenCalledOnce();
    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'session-echo',
    });
    expect(createdSession.detach).not.toHaveBeenCalled();
    keepConnected.resolve();
  });

  it('reloads a controlled standalone session once after a baseUrl change', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'standalone-controlled',
        workspaceCwd: '/private/standalone-controlled',
        session: {
          sessionId: 'standalone-controlled',
          workspaceCwd: '/private/standalone-controlled',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          workingDirectory: { state: 'ready' },
        },
      }),
      createMockSession({
        sessionId: 'standalone-controlled',
        workspaceCwd: '/private/standalone-controlled',
        session: {
          sessionId: 'standalone-controlled',
          workspaceCwd: '/private/standalone-controlled',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          workingDirectory: { state: 'ready' },
        },
      }),
    );

    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'standalone-controlled',
      sessionContext: { kind: 'standalone' },
    });
    expect(
      sdkMocks.MockDaemonSessionClient.loadStandalone,
    ).toHaveBeenCalledTimes(1);

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4171"
          autoConnect
          sessionId="standalone-controlled"
          sessionContext={{ kind: 'standalone' }}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => flushPromises());

    expect(
      sdkMocks.MockDaemonSessionClient.loadStandalone,
    ).toHaveBeenCalledTimes(2);
    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'standalone-controlled',
      sessionContext: { kind: 'standalone' },
    });
    expect(sdkMocks.daemonClientOptions).toContainEqual({
      baseUrl: 'http://127.0.0.1:4171',
      token: undefined,
    });
    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).not.toHaveBeenCalled();
  });

  it('settles a workspace load when the daemon reports a canonical cwd', async () => {
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'workspace-canonical',
        workspaceCwd: '/private/tmp',
        events: createIdleEvents(),
      }),
    );
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });
    let loadPromise!: Promise<void>;
    await act(async () => {
      loadPromise = requireActions(actions).loadSession('workspace-canonical', {
        workspaceCwd: '/tmp',
      });
      await flushPromises();
    });
    await expect(loadPromise).resolves.toBeUndefined();

    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'workspace-canonical',
      sessionContext: { kind: 'workspace', cwd: '/private/tmp' },
      workspaceCwd: '/private/tmp',
    });
  });

  it('forwards the host source type on workspace session restore', async () => {
    // The VS Code companion claims its pre-attribution sessions back through
    // this: the daemon fills in missing source metadata from the restore
    // request instead of leaving the session invisible to the host's catalog.
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'legacy-unattributed',
        workspaceCwd: '/mock-workspace',
        events: createIdleEvents(),
      }),
    );
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
      sessionSourceType: 'vscode',
    });
    let loadPromise!: Promise<void>;
    await act(async () => {
      loadPromise = requireActions(actions).loadSession('legacy-unattributed');
      await flushPromises();
    });
    await expect(loadPromise).resolves.toBeUndefined();

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenLastCalledWith(
      expect.anything(),
      'legacy-unattributed',
      {
        workspaceCwd: '/mock-workspace',
        timeoutMs: 70_000,
        sourceType: 'vscode',
      },
      expect.any(String),
    );
  });

  it('sends the expected workspace generation on restore', async () => {
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'remote-child',
        workspaceCwd: '/mock-workspace',
        events: createIdleEvents(),
      }),
    );
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
      workspaceGeneration: 'generation-b',
    });
    let loadPromise!: Promise<void>;
    await act(async () => {
      loadPromise = requireActions(actions).loadSession('remote-child');
      await flushPromises();
    });
    await expect(loadPromise).resolves.toBeUndefined();

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenLastCalledWith(
      expect.anything(),
      'remote-child',
      expect.objectContaining({ workspaceGeneration: 'generation-b' }),
      expect.any(String),
    );
  });

  it('omits restore-time attribution for standalone sessions', async () => {
    // BridgeStandaloneRestoreSessionRequest deliberately omits sourceType; the
    // host's restore-time attribution must not leak into that path.
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'standalone-target',
        workspaceCwd: '/private/standalone-target',
        session: {
          sessionId: 'standalone-target',
          workspaceCwd: '/private/standalone-target',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          projectlessOutputDirectory: '/output/standalone-target',
          workingDirectory: { state: 'ready' },
        },
        events: createIdleEvents(),
      }),
    );
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
      sessionContext: { kind: 'standalone' },
      sessionSourceType: 'vscode',
    });
    let loadPromise!: Promise<void>;
    await act(async () => {
      loadPromise = requireActions(actions).loadSession('standalone-target', {
        sessionContext: { kind: 'standalone' },
      });
      await flushPromises();
    });
    await expect(loadPromise).resolves.toBeUndefined();

    expect(
      sdkMocks.MockDaemonSessionClient.loadStandalone,
    ).toHaveBeenLastCalledWith(
      expect.anything(),
      'standalone-target',
      expect.not.objectContaining({ sourceType: expect.anything() }),
      expect.any(String),
    );
  });

  it('does not inherit a failed controlled target in a baseUrl-only provider', async () => {
    sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
      new Error('load failed'),
    );
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    let failedLoad!: Promise<void>;
    await act(async () => {
      failedLoad = requireActions(actions).loadSession('failed-target', {
        workspaceCwd: '/failed-target',
      });
      void failedLoad.catch(() => undefined);
      await flushPromises();
    });
    await expect(failedLoad).rejects.toThrow('load failed');

    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'primary-target',
        workspaceCwd: '/mock-workspace',
        events: createIdleEvents(),
      }),
    );
    let primaryLoad!: Promise<void>;
    await act(async () => {
      primaryLoad = requireActions(actions).loadSession('primary-target');
      await flushPromises();
    });
    await expect(primaryLoad).resolves.toBeUndefined();

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenLastCalledWith(
      expect.anything(),
      'primary-target',
      { workspaceCwd: '/mock-workspace', timeoutMs: 70_000 },
      expect.any(String),
    );
  });

  it('creates a fresh standalone session without the generic route', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'standalone-fresh',
        workspaceCwd: '/private/standalone-fresh',
        session: {
          sessionId: 'standalone-fresh',
          workspaceCwd: '/private/standalone-fresh',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          projectlessOutputDirectory: '/output/standalone-fresh',
          workingDirectory: { state: 'ready' },
        },
      }),
    );
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
      sessionContext: { kind: 'standalone' },
    });
    await act(async () => {
      await actions?.createSession({
        modelServiceId: 'qwen3.8-max(USE_OPENAI)',
      });
      await vi.waitFor(() => expect(connection?.status).toBe('connected'));
    });

    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).toHaveBeenCalledOnce();
    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).toHaveBeenCalledWith(expect.anything(), {
      modelServiceId: 'qwen3.8-max(USE_OPENAI)',
    });
    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).not.toHaveBeenCalled();
    expect(connection).toMatchObject({
      sessionId: 'standalone-fresh',
      sessionContext: { kind: 'standalone' },
      workspaceCwd: undefined,
      standaloneSession: {
        projectlessOutputDirectory: '/output/standalone-fresh',
        workingDirectory: { state: 'ready' },
      },
    });
  });

  it('prefers the per-call modelServiceId over the stored create request', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'standalone-fresh',
        workspaceCwd: '/private/standalone-fresh',
        session: {
          sessionId: 'standalone-fresh',
          workspaceCwd: '/private/standalone-fresh',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          projectlessOutputDirectory: '/output/standalone-fresh',
          workingDirectory: { state: 'ready' },
        },
      }),
    );
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
      sessionContext: { kind: 'standalone' },
      createSessionRequest: { modelServiceId: 'stored-model' },
    });
    await act(async () => {
      await actions?.createSession({ modelServiceId: 'per-call-model' });
    });

    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).toHaveBeenCalledOnce();
    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).toHaveBeenCalledWith(expect.anything(), {
      modelServiceId: 'per-call-model',
    });
  });

  it('forwards modelServiceId when replacing an attached standalone session', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'standalone-a',
        workspaceCwd: '/private/standalone-a',
        session: {
          sessionId: 'standalone-a',
          workspaceCwd: '/private/standalone-a',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          projectlessOutputDirectory: '/output/standalone-a',
          workingDirectory: { state: 'ready' },
        },
      }),
      createMockSession({
        sessionId: 'standalone-b',
        workspaceCwd: '/private/standalone-b',
        session: {
          sessionId: 'standalone-b',
          workspaceCwd: '/private/standalone-b',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          projectlessOutputDirectory: '/output/standalone-b',
          workingDirectory: { state: 'ready' },
        },
      }),
    );
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'standalone-a',
      sessionContext: { kind: 'standalone' },
    });
    await vi.waitFor(() => expect(connection?.sessionId).toBe('standalone-a'));
    sdkMocks.MockDaemonSessionClient.createStandalone.mockClear();

    await act(async () => {
      await actions?.createSession({
        sessionContext: { kind: 'standalone' },
        modelServiceId: 'qwen-next(USE_OPENAI)',
      });
    });

    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).toHaveBeenCalledOnce();
    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).toHaveBeenCalledWith(expect.anything(), {
      modelServiceId: 'qwen-next(USE_OPENAI)',
    });
  });

  it('surfaces direct standalone create recovery without retrying', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });
    const sessionId = '019cf000-0000-7000-8000-000000000003';
    const originalError = new DaemonHttpError(
      503,
      { code: 'standalone_session_creating' },
      'outcome unknown',
    );
    sdkMocks.MockDaemonSessionClient.createStandalone.mockRejectedValueOnce(
      new DaemonStandaloneCreationOutcomeUnknownError(
        sessionId,
        { state: 'creating', sessionId },
        originalError,
      ),
    );
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
      sessionContext: { kind: 'standalone' },
    });
    await act(async () => flushPromises());
    await act(async () => {
      await requireActions(actions).newSession();
    });
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('error'));
    });

    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).toHaveBeenCalledOnce();
    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).not.toHaveBeenCalled();
    expect(connection).toMatchObject({
      status: 'error',
      sessionId,
      sessionContext: { kind: 'standalone' },
      workspaceCwd: undefined,
      standaloneSession: {
        creationRecovery: { state: 'creating', sessionId },
        errorCode: 'standalone_session_creating',
      },
    });

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect
          sessionContext={{ kind: 'standalone' }}
          createSessionRequest={{ modelServiceId: 'next-model' }}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => flushPromises());

    expect(connection).toMatchObject({
      status: 'error',
      sessionId,
      sessionContext: { kind: 'standalone' },
      standaloneSession: {
        creationRecovery: { state: 'creating', sessionId },
      },
    });
    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).toHaveBeenCalledOnce();

    const recoveredSession = createMockSession({
      sessionId,
      workspaceCwd: '/private/recovered-standalone',
      session: {
        sessionId,
        workspaceCwd: '/private/recovered-standalone',
        sourceType: 'standalone',
        context: { kind: 'standalone' },
        projectlessOutputDirectory: '/output/recovered-standalone',
        workingDirectory: { state: 'ready' },
      },
      events: createIdleEvents(),
    });
    sdkMocks.sessions.push(recoveredSession);
    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect
          sessionId={sessionId}
          sessionContext={{ kind: 'standalone' }}
          createSessionRequest={{ modelServiceId: 'next-model' }}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await wait(50);
      await flushPromises();
    });
    expect(connection?.status).toBe('connected');

    expect(
      sdkMocks.MockDaemonSessionClient.loadStandalone,
    ).toHaveBeenCalledOnce();
    expect(connection).toMatchObject({
      status: 'connected',
      sessionId,
      sessionContext: { kind: 'standalone' },
      standaloneSession: {
        projectlessOutputDirectory: '/output/recovered-standalone',
      },
    });
  });

  it('preserves action-created standalone recovery across baseUrl-only dependency churn', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });
    const sessionId = '019cf000-0000-7000-8000-000000000004';
    const originalError = new DaemonHttpError(
      503,
      { code: 'standalone_session_creating' },
      'outcome unknown',
    );
    sdkMocks.MockDaemonSessionClient.createStandalone.mockRejectedValueOnce(
      new DaemonStandaloneCreationOutcomeUnknownError(
        sessionId,
        { state: 'creating', sessionId },
        originalError,
      ),
    );
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('connected'));
    });
    await act(async () => {
      await expect(
        requireActions(actions).createSession({
          sessionContext: { kind: 'standalone' },
        }),
      ).rejects.toBeInstanceOf(DaemonStandaloneCreationOutcomeUnknownError);
    });

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect
          createSessionRequest={{ modelServiceId: 'next-model' }}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => flushPromises());

    expect(connection).toMatchObject({
      status: 'error',
      sessionId,
      sessionContext: { kind: 'standalone' },
      standaloneSession: {
        creationRecovery: { state: 'creating', sessionId },
      },
    });
    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).toHaveBeenCalledOnce();
  });

  it('clears stale standalone identity after a plain fresh-create failure', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });
    const activeSession = createMockSession({
      sessionId: 'standalone-active',
      workspaceCwd: '/private/standalone-active',
      session: {
        sessionId: 'standalone-active',
        workspaceCwd: '/private/standalone-active',
        sourceType: 'standalone',
        context: { kind: 'standalone' },
        projectlessOutputDirectory: '/output/standalone-active',
        workingDirectory: { state: 'ready' },
      },
      events: createIdleEvents(),
    });
    sdkMocks.sessions.push(activeSession);
    sdkMocks.MockDaemonSessionClient.createStandalone.mockRejectedValueOnce(
      new Error('create failed'),
    );
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'standalone-active',
      sessionContext: { kind: 'standalone' },
    });
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('connected'));
    });
    await act(async () => requireActions(actions).newSession());
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('error'));
    });

    expect(connection).toMatchObject({
      status: 'error',
      sessionContext: { kind: 'standalone' },
      error: 'create failed',
    });
    expect(connection?.sessionId).toBeUndefined();
    expect(connection?.displayName).toBeUndefined();
    expect(connection?.standaloneSession?.creationRecovery).toBeUndefined();

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect
          sessionId="standalone-active"
          sessionContext={{ kind: 'standalone' }}
          createSessionRequest={{ modelServiceId: 'next-model' }}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => flushPromises());

    expect(connection).toMatchObject({
      status: 'error',
      sessionContext: { kind: 'standalone' },
      error: 'create failed',
      standaloneSession: { errorCode: undefined },
    });
    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).toHaveBeenCalledOnce();
  });

  it('surfaces a standalone create capability failure without fallback', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });
    sdkMocks.MockDaemonSessionClient.createStandalone.mockRejectedValueOnce(
      new DaemonCapabilityMissingError(
        'standalone_sessions_v1',
        'standalone sessions are unavailable',
      ),
    );
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionContext: { kind: 'standalone' },
    });
    await act(async () => requireActions(actions).newSession());
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('error'));
    });

    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).toHaveBeenCalledOnce();
    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).not.toHaveBeenCalled();
    expect(connection).toMatchObject({
      status: 'error',
      sessionContext: { kind: 'standalone' },
      standaloneSession: { errorCode: 'standalone_sessions_v1' },
    });
    expect(connection?.workspaceCwd).toBeUndefined();
  });

  it('fails a standalone load once when its capability is unavailable', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });
    sdkMocks.MockDaemonSessionClient.loadStandalone.mockRejectedValueOnce(
      new DaemonCapabilityMissingError(
        'standalone_sessions_v1',
        'standalone sessions are unavailable',
      ),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: true,
      sessionId: 'standalone-missing-capability',
      sessionContext: { kind: 'standalone' },
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('error'));
    });
    await act(async () => {
      await wait(20);
      await flushPromises();
    });

    expect(
      sdkMocks.MockDaemonSessionClient.loadStandalone,
    ).toHaveBeenCalledOnce();
    expect(sdkMocks.MockDaemonSessionClient.load).not.toHaveBeenCalled();
    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).not.toHaveBeenCalled();
    expect(connection).toMatchObject({
      status: 'error',
      sessionContext: { kind: 'standalone' },
      standaloneSession: { errorCode: 'standalone_sessions_v1' },
    });
    expect(connection?.workspaceCwd).toBeUndefined();
  });

  it('keeps model preview separate until live reasoning context is authoritative', async () => {
    sdkMocks.workspaceProviders.mockResolvedValueOnce(
      workspaceProvidersWithReasoningPreview(),
    );
    const session = createMockSession({
      sessionId: 'lazy-session',
      context: vi.fn(async () => ({
        v: 1 as const,
        sessionId: 'lazy-session',
        workspaceCwd: '/mock-workspace',
        state: { configOptions: reasoningConfigOptions('medium') },
      })),
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });

    expect(connection?.sessionId).toBeUndefined();
    expect(connection?.context).toBeUndefined();
    expect(connection?.reasoning).toBeUndefined();
    expect(connection?.models?.[0]?.reasoningPreview).toEqual({
      enabled: true,
      effort: 'xhigh',
      efforts: ['low', 'medium', 'xhigh'],
      defaultEffort: 'xhigh',
    });

    const providerActions = requireActions(actions);
    await act(async () => {
      await providerActions.createSession();
    });
    expect(connection?.sessionId).toBe('lazy-session');
    expect(connection?.context).toBeUndefined();
    expect(connection?.reasoning).toBeUndefined();

    let attach: Promise<void> | undefined;
    act(() => {
      attach = providerActions.attachSession();
    });
    await act(async () => {
      await flushPromises();
    });
    await attach;

    expect(connection?.context?.sessionId).toBe('lazy-session');
    expect(connection?.reasoning).toEqual({
      enabled: true,
      effort: 'medium',
      efforts: ['low', 'medium', 'xhigh'],
      defaultEffort: 'xhigh',
    });
  });

  it('reattaches a first-prompt session after its attach is superseded by a controlled switch', async () => {
    const createdSession = createMockSession({ sessionId: 'session-created' });
    const existingSession = createMockSession({
      sessionId: 'session-existing',
    });
    const restoredSession = createMockSession({
      sessionId: 'session-created',
      replaySnapshot: createTextReplaySnapshot('restored after supersede'),
    });
    sdkMocks.sessions.push(createdSession, existingSession, restoredSession);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });

    const providerActions = requireActions(actions);
    await act(async () => {
      await providerActions.createSession();
    });
    expect(connection?.sessionId).toBe('session-created');

    await act(async () => {
      const attach = providerActions.attachSession();
      // A controlled switch to another session arrives while the first-prompt
      // attach is still pending — before the attach's own bootstrap epoch has
      // resolved it. The latest-wins load must supersede the attach with a
      // benign abort. This mirrors the controlled effect firing loadSession
      // in the window between the attach starting and its state commit.
      void providerActions.loadSession('session-existing').catch(() => {
        // Assertion failures below surface any real load error.
      });
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect
          sessionId="session-existing"
        >
          <Harness />
        </DaemonSessionProvider>,
      );
      await expect(attach).rejects.toThrow(
        'Session load superseded by a newer request',
      );
      await flushPromises();
    });

    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('connected'));
    });
    expect(connection).toMatchObject({
      sessionId: 'session-existing',
      error: undefined,
    });
    expect(sdkMocks.closeSession).not.toHaveBeenCalledWith(
      expect.anything(),
      'session-created',
    );

    // Returning the controlled sessionId to the superseded session must run a
    // fresh load instead of reusing the aborted first-prompt attach.
    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect
          sessionId="session-created"
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('connected'));
    });
    expect(connection).toMatchObject({
      sessionId: 'session-created',
      error: undefined,
      loadingTranscript: undefined,
    });
    expect(
      sdkMocks.MockDaemonSessionClient.load.mock.calls.some(
        (call) => call[1] === 'session-created',
      ),
    ).toBe(true);
    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'restored after supersede' },
    ]);
  });

  it('does not restore model preview when live context lacks reasoning capability', async () => {
    sdkMocks.workspaceProviders.mockResolvedValueOnce(
      workspaceProvidersWithReasoningPreview(),
    );
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'lazy-session',
        context: vi.fn(async () => ({
          v: 1 as const,
          sessionId: 'lazy-session',
          workspaceCwd: '/mock-workspace',
          state: { configOptions: [] },
        })),
      }),
    );
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });
    const providerActions = requireActions(actions);
    await act(async () => {
      await providerActions.createSession();
    });
    let attach: Promise<void> | undefined;
    act(() => {
      attach = providerActions.attachSession();
    });
    await act(async () => {
      await flushPromises();
    });
    await attach;

    expect(connection?.context?.sessionId).toBe('lazy-session');
    expect(connection?.reasoning).toBeUndefined();
    expect(connection?.models?.[0]?.reasoningPreview?.effort).toBe('xhigh');
  });

  it('restores workspace reasoning preview after clearing live context models', async () => {
    sdkMocks.workspaceProviders.mockResolvedValue(
      workspaceProvidersWithReasoningPreview(),
    );
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'lazy-session',
        context: vi.fn(async () => ({
          v: 1 as const,
          sessionId: 'lazy-session',
          workspaceCwd: '/mock-workspace',
          state: {
            configOptions: reasoningConfigOptions('medium'),
            models: {
              currentModelId: 'qwen3.8-max',
              availableModels: [
                {
                  modelId: 'qwen3.8-max',
                  baseModelId: 'qwen3.8-max',
                  name: 'Qwen 3.8 Max',
                  contextLimit: 131_072,
                },
              ],
            },
          },
        })),
      }),
    );
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'lazy-session',
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection?.context?.sessionId).toBe('lazy-session');
    expect(connection?.models?.[0]?.reasoningPreview).toBeUndefined();

    await act(async () => {
      await actions?.clearSession();
    });

    expect(connection?.sessionId).toBeUndefined();
    expect(connection?.context).toBeUndefined();
    expect(connection?.models?.[0]?.reasoningPreview).toEqual({
      enabled: true,
      effort: 'xhigh',
      efforts: ['low', 'medium', 'xhigh'],
      defaultEffort: 'xhigh',
    });
  });

  it('populates git branch from the active session workspace', async () => {
    sdkMocks.sessions.push(createMockSession());
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'session-1',
      workspaceCwd: '/mock-workspace',
      gitBranch: 'main',
    });
    expect(sdkMocks.workspaceByCwd).toHaveBeenCalledWith('/mock-workspace');
  });

  it('populates skill slash commands during deferred connect (before first prompt)', async () => {
    sdkMocks.workspaceProviders.mockResolvedValueOnce({
      v: 1,
      workspaceCwd: '/mock-workspace',
      initialized: true,
      providers: [],
    });
    sdkMocks.workspaceSkills.mockResolvedValueOnce({
      v: 1,
      workspaceCwd: '/mock-workspace',
      initialized: true,
      skills: [
        {
          kind: 'skill',
          status: 'ok',
          name: 'review',
          description: 'Review a GitHub pull request',
          level: 'bundled',
          modelInvocable: true,
        },
      ],
    });
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });

    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).not.toHaveBeenCalled();
    expect(connection?.status).toBe('connected');
    expect(connection).not.toHaveProperty('sessionId');
    expect(connection?.skills).toEqual(['review']);
    expect(connection?.commands).toEqual([
      expect.objectContaining({
        name: 'review',
        description: 'Review a GitHub pull request',
      }),
    ]);
  });

  it('preheats ACP and refreshes deferred skills when ACP is not running', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['workspace_acp_preheat', 'workspace_acp_status'],
    });
    sdkMocks.workspaceAcpStatus.mockResolvedValue({ channelLive: false });
    sdkMocks.workspaceSkills
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        skills: [
          {
            kind: 'skill',
            status: 'ok',
            name: 'review',
            description: 'Review code',
            level: 'bundled',
            modelInvocable: true,
          },
        ],
      })
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        skills: [
          {
            kind: 'skill',
            status: 'ok',
            name: 'review',
            description: 'Review code',
            level: 'bundled',
            modelInvocable: true,
          },
          {
            kind: 'skill',
            status: 'ok',
            name: 'pdf',
            description: 'Work with PDFs',
            level: 'extension',
            modelInvocable: true,
          },
        ],
      });
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });
    await act(async () => {
      await flushPromises();
      await flushPromises();
    });

    expect(sdkMocks.workspaceAcpPreheat).toHaveBeenCalledWith(5000);
    expect(sdkMocks.workspaceSkills).toHaveBeenCalledTimes(2);
    expect(connection?.skills).toEqual(['review', 'pdf']);
  });

  it.each([false, true])(
    'skips all Skill preparation when prefetch is disabled (runtime API: %s)',
    async (splitRuntime) => {
      sdkMocks.capabilities.mockResolvedValue({
        workspaceCwd: '/mock-workspace',
        features: [
          'workspace_acp_preheat',
          'workspace_acp_status',
          ...(splitRuntime ? ['workspace_skills_config_runtime'] : []),
        ],
      });
      let connection: DaemonConnectionState | undefined;
      function Harness() {
        connection = useDaemonConnection();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        prefetchSkills: false,
      });
      expect(connection?.status).toBe('connected');
      expect(sdkMocks.workspaceSkills).not.toHaveBeenCalled();
      expect(sdkMocks.workspaceConfigSkills).not.toHaveBeenCalled();
      expect(sdkMocks.workspaceRuntimeSkills).not.toHaveBeenCalled();
      expect(sdkMocks.ensureRuntime).not.toHaveBeenCalled();
      expect(sdkMocks.workspaceAcpStatus).not.toHaveBeenCalled();
      expect(sdkMocks.workspaceAcpPreheat).not.toHaveBeenCalled();
    },
  );

  it('uses the Skills runtime API for a new task when advertised', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: [
        'workspace_skills_config_runtime',
        'workspace_acp_preheat',
        'workspace_acp_status',
      ],
    });
    sdkMocks.workspaceConfigSkills.mockResolvedValue({
      v: 1,
      workspaceCwd: '/mock-workspace',
      initialized: true,
      skills: [
        {
          kind: 'skill',
          status: 'ok',
          name: 'review',
          description: 'Review code',
          level: 'bundled',
          modelInvocable: true,
        },
      ],
    });
    sdkMocks.workspaceRuntimeSkills.mockResolvedValue({
      v: 1,
      workspaceCwd: '/mock-workspace',
      initialized: true,
      runtimeEpoch: 1,
      skills: [
        {
          kind: 'skill',
          status: 'ok',
          name: 'review',
          description: 'Review code',
          level: 'bundled',
          modelInvocable: true,
        },
        {
          kind: 'skill',
          status: 'ok',
          name: 'pdf',
          description: 'Work with PDFs',
          level: 'extension',
          modelInvocable: true,
        },
      ],
    });
    sdkMocks.ensureRuntime.mockResolvedValueOnce({
      v: 1,
      workspaceCwd: '/mock-workspace',
      state: 'idle',
      runtimeLive: true,
      runtimeEpoch: 1,
      capabilities: {
        skills: { state: 'starting', revision: 0, runtimeEpoch: 1 },
      },
    });
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });
    await act(async () => {
      await flushPromises();
      await flushPromises();
    });

    expect(sdkMocks.workspaceConfigSkills).toHaveBeenCalledOnce();
    expect(sdkMocks.ensureRuntime).toHaveBeenCalledOnce();
    expect(sdkMocks.runtimeStatus).toHaveBeenCalledOnce();
    expect(sdkMocks.workspaceRuntimeSkills).toHaveBeenCalledOnce();
    expect(sdkMocks.workspaceSkills).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceAcpStatus).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceAcpPreheat).not.toHaveBeenCalled();
    expect(connection?.skills).toEqual(['review', 'pdf']);
  });

  it('clears deferred skills when ACP refresh returns an empty list', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['workspace_acp_preheat', 'workspace_acp_status'],
    });
    sdkMocks.workspaceAcpStatus.mockResolvedValue({ channelLive: false });
    sdkMocks.workspaceSkills
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        skills: [
          {
            kind: 'skill',
            status: 'ok',
            name: 'review',
            description: 'Review code',
            level: 'bundled',
            modelInvocable: true,
          },
        ],
      })
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        skills: [],
      });
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });
    await act(async () => {
      await flushPromises();
      await flushPromises();
    });

    expect(connection?.skills).toEqual([]);
    expect(connection?.commands).toEqual([]);
  });

  it('skips ACP workspace routes when the daemon lacks their capabilities', async () => {
    function Harness() {
      useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });

    expect(sdkMocks.workspaceAcpStatus).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceAcpPreheat).not.toHaveBeenCalled();
  });

  it('skips primary ACP workspace routes for a secondary workspace', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['workspace_acp_preheat', 'workspace_acp_status'],
    });

    function Harness() {
      useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
      workspaceCwd: '/secondary-workspace',
    });

    expect(sdkMocks.workspaceAcpStatus).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceAcpPreheat).not.toHaveBeenCalled();
  });

  it('preheats without probing status when only preheat is advertised', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['workspace_acp_preheat'],
    });

    function Harness() {
      useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(sdkMocks.workspaceAcpStatus).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceAcpPreheat).toHaveBeenCalledWith(5000);
  });

  it('does not preheat when the advertised ACP status is live', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['workspace_acp_preheat', 'workspace_acp_status'],
    });

    function Harness() {
      useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });

    expect(sdkMocks.workspaceAcpStatus).toHaveBeenCalledOnce();
    expect(sdkMocks.workspaceAcpPreheat).not.toHaveBeenCalled();
  });

  it('still preheats when the advertised ACP status request fails', async () => {
    const statusError = new Error('status unavailable');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['workspace_acp_preheat', 'workspace_acp_status'],
    });
    sdkMocks.workspaceAcpStatus.mockRejectedValue(statusError);

    function Harness() {
      useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(warn).toHaveBeenCalledWith(
      '[DaemonSessionProvider] workspaceAcpStatus failed in deferred connect:',
      statusError,
    );
    expect(sdkMocks.workspaceAcpPreheat).toHaveBeenCalledWith(5000);
  });

  it('keeps the deferred connection usable when preheat fails', async () => {
    const preheatError = new Error('preheat unavailable');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['workspace_acp_preheat'],
    });
    sdkMocks.workspaceAcpPreheat.mockRejectedValue(preheatError);
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'connected',
      workspaceCwd: '/mock-workspace',
    });
    expect(connection).not.toHaveProperty('sessionId');
    expect(warn).toHaveBeenCalledWith(
      '[DaemonSessionProvider] ACP preheat for workspace skills failed:',
      preheatError,
    );
  });

  it('warns when deferred workspace providers fail', async () => {
    const error = new Error('providers unavailable');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    sdkMocks.workspaceProviders.mockRejectedValueOnce(error);
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });

    expect(connection).toMatchObject({
      status: 'connected',
      workspaceCwd: '/mock-workspace',
      models: [],
    });
    expect(warn).toHaveBeenCalledWith(
      '[DaemonSessionProvider] workspaceProviders failed in deferred connect:',
      error,
    );
  });

  it('warns when deferred workspace skills fail', async () => {
    const error = new Error('skills unavailable');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    sdkMocks.workspaceSkills.mockRejectedValueOnce(error);
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });

    // Skills failing must not block the deferred connect: providers still
    // resolve and the connection reports connected, without clearing any
    // previous skill commands.
    expect(connection).toMatchObject({
      status: 'connected',
      workspaceCwd: '/mock-workspace',
    });
    expect(connection?.commands).toBeUndefined();
    expect(connection?.skills).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      '[DaemonSessionProvider] workspaceSkills failed in deferred connect:',
      error,
    );
  });

  it('preserves a concurrently created session during deferred connect', async () => {
    const providers = createDeferred<unknown>();
    sdkMocks.workspaceProviders.mockReturnValueOnce(providers.promise);
    sdkMocks.sessions.push(createMockSession({ sessionId: 'created-session' }));
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });
    await act(async () => {
      await actions?.createSession();
    });
    expect(connection).toMatchObject({ sessionId: 'created-session' });

    providers.resolve({
      v: 1,
      workspaceCwd: '/mock-workspace',
      initialized: true,
      providers: [],
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'created-session',
      clientId: 'client-1',
    });
  });

  it('applies a reasoning write confirmed while the attach metadata is in flight', async () => {
    // attachSession() resolves before the load's metadata settles, so a
    // first-prompt reasoning write runs inside that window. The config-sync
    // domain must already exist by then: recreating it once the metadata
    // landed invalidated the write's ownership token, dropping both the
    // daemon-confirmed value and its reconciliation, and the composer stayed
    // on the pre-write choice (#16065).
    const sessionId = 'lazy-reasoning-session';
    const lateMetadata = createDeferred<unknown>();
    sdkMocks.workspaceProviders.mockReturnValue(lateMetadata.promise);
    // A daemon that confirmed the write reports it on every later context
    // read. Every read issued from the write onwards is held open, so the
    // assertion below can only be satisfied by the write's own apply — a
    // reconciliation that merely republishes the value cannot rescue it.
    let sessionReasoning = 'none';
    let holdContextReads = false;
    const contextAnswer = () => ({
      v: 1 as const,
      sessionId,
      workspaceCwd: '/mock-workspace',
      state: { configOptions: reasoningConfigOptions(sessionReasoning) },
    });
    const postWriteRead = createDeferred<ReturnType<typeof contextAnswer>>();
    const session = createMockSession({
      sessionId,
      context: vi.fn(() =>
        holdContextReads
          ? postWriteRead.promise
          : Promise.resolve(contextAnswer()),
      ),
    });
    session.setConfigOption = vi.fn(async () => {
      sessionReasoning = 'medium';
      return {
        configOptions: reasoningConfigOptions('medium'),
        persisted: true,
      };
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId,
    });
    expect(connection?.sessionId).toBe(sessionId);
    // Pin the window itself: the session is attached and usable while its
    // metadata read is still outstanding, which is exactly where a
    // first-prompt config write lands.
    expect(sdkMocks.workspaceProviders).toHaveBeenCalled();
    const readsBeforeWrite = vi.mocked(session.context).mock.calls.length;
    expect(readsBeforeWrite).toBeGreaterThan(0);

    let writing!: Promise<void>;
    act(() => {
      holdContextReads = true;
      writing = requireActions(actions).setReasoningEffort('medium', {
        persist: true,
      });
    });
    await act(async () => {
      lateMetadata.resolve(workspaceProvidersWithReasoningPreview());
      await writing;
      await flushPromises();
    });

    // The reconciliation was scheduled but has not answered, so this value
    // came from the confirmed write itself.
    expect(vi.mocked(session.context).mock.calls.length).toBeGreaterThan(
      readsBeforeWrite,
    );
    expect(connection?.reasoning).toMatchObject({
      enabled: true,
      effort: 'medium',
    });

    await act(async () => {
      postWriteRead.resolve(contextAnswer());
      await flushPromises();
    });
    expect(connection?.reasoning).toMatchObject({
      enabled: true,
      effort: 'medium',
    });
  });

  it('can create a session after connecting from the empty state', async () => {
    sdkMocks.sessions.push(
      createMockSession({ sessionId: 'lazy-session' }),
      createMockSession({ sessionId: 'lazy-session' }),
    );
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });
    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).not.toHaveBeenCalled();

    await act(async () => {
      await actions?.createSession();
    });

    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        sessionScope: 'thread',
        workspaceCwd: '/mock-workspace',
      }),
      expect.any(String),
    );
  });

  it('keeps an explicit standalone context through detached create and attach', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });
    const standaloneSession = createMockSession({
      sessionId: 'standalone-created',
      workspaceCwd: '/private/standalone-created',
      session: {
        sessionId: 'standalone-created',
        workspaceCwd: '/private/standalone-created',
        sourceType: 'standalone',
        context: { kind: 'standalone' },
        projectlessOutputDirectory: '/output/standalone-created',
        workingDirectory: { state: 'ready' },
      },
    });
    sdkMocks.sessions.push(standaloneSession);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
      createSessionRequest: { approvalMode: 'yolo' },
    });
    sdkMocks.workspaceProviders.mockClear();
    sdkMocks.workspaceSkills.mockClear();
    sdkMocks.workspaceByCwd.mockClear();

    const providerActions = requireActions(actions);
    await act(async () => {
      await providerActions.createSession({
        sessionContext: { kind: 'standalone' },
      });
    });

    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).toHaveBeenCalledWith(expect.anything(), { approvalMode: 'yolo' });
    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).not.toHaveBeenCalled();
    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'standalone-created',
      sessionContext: { kind: 'standalone' },
      workspaceCwd: undefined,
      standaloneSession: {
        projectlessOutputDirectory: '/output/standalone-created',
        workingDirectory: { state: 'ready' },
      },
    });

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect
          createSessionRequest={{
            approvalMode: 'yolo',
            modelServiceId: 'next-model',
          }}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => flushPromises());

    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'standalone-created',
      sessionContext: { kind: 'standalone' },
      workspaceCwd: undefined,
      standaloneSession: {
        projectlessOutputDirectory: '/output/standalone-created',
      },
    });
    expect(sdkMocks.workspaceProviders).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceSkills).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceByCwd).not.toHaveBeenCalled();

    let attach: Promise<void> | undefined;
    act(() => {
      attach = providerActions.attachSession();
    });
    await act(async () => {
      await flushPromises();
    });
    await attach;

    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'standalone-created',
      sessionContext: { kind: 'standalone' },
      workspaceCwd: undefined,
    });
    expect(sdkMocks.workspaceProviders).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceSkills).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceByCwd).not.toHaveBeenCalled();
    expect(standaloneSession.supportedCommands).toHaveBeenCalledOnce();
  });

  it('returns to the workspace prop after clearing a standalone restore', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(undefined, { status: 204 })),
    );
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/workspace',
      features: ['standalone_sessions_v1'],
    });
    const initialWorkspace = createMockSession({
      sessionId: 'workspace-initial',
      workspaceCwd: '/workspace',
      events: createIdleEvents(),
    });
    const loadedStandalone = createMockSession({
      sessionId: 'standalone-loaded',
      workspaceCwd: '/private/standalone-loaded',
      session: {
        sessionId: 'standalone-loaded',
        workspaceCwd: '/private/standalone-loaded',
        sourceType: 'standalone',
        context: { kind: 'standalone' },
        projectlessOutputDirectory: '/output/standalone-loaded',
        workingDirectory: { state: 'ready' },
      },
      events: createIdleEvents(),
    });
    const createdWorkspace = createMockSession({
      sessionId: 'workspace-created',
      workspaceCwd: '/workspace',
      events: createIdleEvents(),
    });
    sdkMocks.sessions.push(initialWorkspace);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'workspace-initial',
      sessionContext: { kind: 'workspace', cwd: '/workspace' },
    });
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('connected'));
    });
    sdkMocks.sessions.push(loadedStandalone, createdWorkspace);
    let loadStandalone!: Promise<void>;
    act(() => {
      loadStandalone = requireActions(actions).loadSession(
        'standalone-loaded',
        {
          sessionContext: { kind: 'standalone' },
        },
      );
    });
    await act(async () => {
      await wait(5);
      await flushPromises();
    });
    await expect(loadStandalone).resolves.toBeUndefined();
    await act(async () => {
      await vi.waitFor(() =>
        expect(connection?.sessionContext).toEqual({ kind: 'standalone' }),
      );
    });
    let newWorkspaceSession!: Promise<void>;
    act(() => {
      newWorkspaceSession = requireActions(actions).newSession();
    });
    await act(async () => {
      await wait(5);
      await flushPromises();
    });
    await expect(newWorkspaceSession).resolves.toBeUndefined();
    await act(async () => {
      await vi.waitFor(() =>
        expect(connection).toMatchObject({
          status: 'connected',
          sessionId: 'workspace-created',
          sessionContext: { kind: 'workspace', cwd: '/workspace' },
        }),
      );
    });

    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).toHaveBeenCalledOnce();
    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).not.toHaveBeenCalled();
  });

  it('can send immediately after creating a session from the empty state', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      workspaceCwd: '/mock-workspace',
      features: ['client_heartbeat'],
    });
    const createdSession = createMockSession({
      sessionId: 'lazy-session',
      supportedCommands: vi.fn(async () => ({
        v: 1 as const,
        sessionId: 'lazy-session',
        availableCommands: [
          {
            name: '/context',
            description: 'Show context',
            input: null,
          },
        ],
        availableSkills: ['review'],
      })),
      events: async function* createdSessionEvents() {
        yield {
          v: 1,
          id: 1,
          type: 'turn_complete',
          timestamp: '2025-01-01T00:00:00.000Z',
          sessionId: 'lazy-session',
          data: { promptId: 'prompt-1', stopReason: 'end_turn' },
        };
      },
    });
    sdkMocks.sessions.push(createdSession);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });
    const providerActions = requireActions(actions);

    let result: Promise<PromptResult> | undefined;
    await act(async () => {
      await providerActions.createSession();
    });
    let attach: Promise<void> | undefined;
    act(() => {
      attach = providerActions.attachSession();
    });
    await act(async () => {
      await flushPromises();
    });
    await attach;
    expect(connection?.commands?.map((command) => command.name)).toContain(
      '/context',
    );
    expect(connection?.skills).toContain('review');
    expect(connection?.capabilities).toMatchObject({
      features: ['client_heartbeat'],
    });
    expect(createdSession.detach).not.toHaveBeenCalled();

    await act(async () => {
      result = providerActions.sendPrompt('hello');
      await flushPromises();
    });

    expect(createdSession.submitPrompt).toHaveBeenCalledTimes(1);
    result?.catch(() => {});
  });

  it('reuses the workspace capabilities request when nested in a workspace provider', async () => {
    sdkMocks.sessions.push(createMockSession());
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root?.render(
        <DaemonWorkspaceProvider baseUrl="http://127.0.0.1:4170">
          <DaemonSessionProvider suppressOwnUserEcho>
            <Harness />
          </DaemonSessionProvider>
        </DaemonWorkspaceProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection?.status).toBe('connected');
    expect(sdkMocks.capabilities).toHaveBeenCalledTimes(1);
  });

  it('updates session connection capabilities after a workspace refresh', async () => {
    sdkMocks.sessions.push(createMockSession());
    let connection: DaemonConnectionState | undefined;
    let refreshCapabilities: (() => Promise<unknown>) | undefined;

    function Harness() {
      connection = useDaemonConnection();
      refreshCapabilities = useOptionalDaemonWorkspace()?.refreshCapabilities;
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <DaemonWorkspaceProvider baseUrl="http://127.0.0.1:4170">
          <DaemonSessionProvider suppressOwnUserEcho>
            <Harness />
          </DaemonSessionProvider>
        </DaemonWorkspaceProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });
    sdkMocks.capabilities.mockResolvedValueOnce({
      workspaceCwd: '/mock-workspace',
      features: ['workspace_runtime_removal'],
    });

    await act(async () => {
      await refreshCapabilities?.();
    });

    expect(connection?.capabilities?.features).toContain(
      'workspace_runtime_removal',
    );
  });

  it('uses session context models over workspace provider defaults', async () => {
    sdkMocks.workspaceProviders.mockResolvedValue({
      v: 1,
      workspaceCwd: '/mock-workspace',
      initialized: true,
      current: {
        authType: 'USE_OPENAI',
        modelId: 'workspace-default(USE_OPENAI)',
      },
      providers: [
        {
          kind: 'model_provider',
          status: 'ok',
          authType: 'USE_OPENAI',
          current: true,
          models: [
            {
              modelId: 'workspace-default(USE_OPENAI)',
              baseModelId: 'workspace-default',
              name: 'Workspace Default',
              contextLimit: 10_000,
              isCurrent: true,
              isRuntime: false,
            },
          ],
        },
      ],
    });
    sdkMocks.sessions.push(
      createMockSession({
        context: vi.fn(async () => ({
          v: 1 as const,
          sessionId: 'session-1',
          workspaceCwd: '/mock-workspace',
          state: {
            models: {
              currentModelId: 'session-current(USE_OPENAI)',
              availableModels: [
                {
                  modelId: 'session-current(USE_OPENAI)',
                  name: 'Session Current',
                  description: 'Session-scoped model',
                  _meta: { contextLimit: 20_000 },
                },
              ],
            },
          },
        })),
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection?.currentModel).toBe('session-current(USE_OPENAI)');
    expect(connection?.contextWindow).toBe(20_000);
    expect(connection?.models).toEqual([
      expect.objectContaining({
        id: 'session-current(USE_OPENAI)',
        label: 'Session Current',
        contextWindow: 20_000,
      }),
    ]);
  });

  it('falls back to provider context window for session context models', async () => {
    sdkMocks.workspaceProviders.mockResolvedValue({
      v: 1,
      workspaceCwd: '/mock-workspace',
      initialized: true,
      current: {
        authType: 'USE_OPENAI',
        modelId: 'workspace-default(USE_OPENAI)',
      },
      providers: [
        {
          kind: 'model_provider',
          status: 'ok',
          authType: 'USE_OPENAI',
          current: true,
          models: [
            {
              modelId: 'workspace-default(USE_OPENAI)',
              baseModelId: 'workspace-default',
              name: 'Workspace Default',
              contextLimit: 10_000,
              isCurrent: true,
              isRuntime: false,
            },
            {
              modelId: 'session-current(USE_OPENAI)',
              baseModelId: 'session-current',
              name: 'Session Current',
              contextLimit: 20_000,
              isCurrent: false,
              isRuntime: false,
            },
          ],
        },
      ],
    });
    sdkMocks.sessions.push(
      createMockSession({
        context: vi.fn(async () => ({
          v: 1 as const,
          sessionId: 'session-1',
          workspaceCwd: '/mock-workspace',
          state: {
            models: {
              currentModelId: 'session-current(USE_OPENAI)',
              availableModels: [
                {
                  modelId: 'session-current(USE_OPENAI)',
                  name: 'Session Current',
                },
              ],
            },
          },
        })),
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection?.currentModel).toBe('session-current(USE_OPENAI)');
    expect(connection?.contextWindow).toBe(20_000);
    expect(connection?.models).toEqual([
      expect.objectContaining({
        id: 'session-current(USE_OPENAI)',
        label: 'Session Current',
      }),
    ]);
    expect(connection?.models?.[0]?.contextWindow).toBeUndefined();
  });

  it('falls back to provider models when session context only has current model', async () => {
    sdkMocks.workspaceProviders.mockResolvedValue({
      v: 1,
      workspaceCwd: '/mock-workspace',
      initialized: true,
      current: {
        authType: 'USE_OPENAI',
        modelId: 'workspace-default(USE_OPENAI)',
      },
      providers: [
        {
          kind: 'model_provider',
          status: 'ok',
          authType: 'USE_OPENAI',
          current: true,
          models: [
            {
              modelId: 'workspace-default(USE_OPENAI)',
              baseModelId: 'workspace-default',
              name: 'Workspace Default',
              contextLimit: 10_000,
              isCurrent: true,
              isRuntime: false,
            },
            {
              modelId: 'session-current(USE_OPENAI)',
              baseModelId: 'session-current',
              name: 'Session Current',
              contextLimit: 20_000,
              isCurrent: false,
              isRuntime: false,
            },
          ],
        },
      ],
    });
    sdkMocks.sessions.push(
      createMockSession({
        context: vi.fn(async () => ({
          v: 1 as const,
          sessionId: 'session-1',
          workspaceCwd: '/mock-workspace',
          state: {
            models: {
              currentModelId: 'session-current(USE_OPENAI)',
            },
          },
        })),
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection?.currentModel).toBe('session-current(USE_OPENAI)');
    expect(connection?.contextWindow).toBe(20_000);
    expect(connection?.models?.map((model) => model.id)).toEqual([
      'workspace-default(USE_OPENAI)',
      'session-current(USE_OPENAI)',
    ]);
  });

  it('does not use provider context window for an unmatched session model', async () => {
    sdkMocks.workspaceProviders.mockResolvedValue({
      v: 1,
      workspaceCwd: '/mock-workspace',
      initialized: true,
      current: {
        authType: 'USE_OPENAI',
        modelId: 'workspace-default(USE_OPENAI)',
      },
      providers: [
        {
          kind: 'model_provider',
          status: 'ok',
          authType: 'USE_OPENAI',
          current: true,
          models: [
            {
              modelId: 'workspace-default(USE_OPENAI)',
              baseModelId: 'workspace-default',
              name: 'Workspace Default',
              contextLimit: 10_000,
              isCurrent: true,
              isRuntime: false,
            },
          ],
        },
      ],
    });
    sdkMocks.sessions.push(
      createMockSession({
        context: vi.fn(async () => ({
          v: 1 as const,
          sessionId: 'session-1',
          workspaceCwd: '/mock-workspace',
          state: {
            models: {
              currentModelId: 'runtime-only(USE_OPENAI)',
            },
          },
        })),
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection?.currentModel).toBe('runtime-only(USE_OPENAI)');
    expect(connection?.contextWindow).toBeUndefined();
  });

  it('adds daemon goal set and paused status metadata to the transcript', async () => {
    const session = createMockSession({
      events: async function* goalStatusEvents() {
        yield {
          id: 11,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '' },
              _meta: {
                goalState: {
                  v: 2,
                  activity: 'running',
                  goal: {
                    goalId: 'goal-sync',
                    revision: 1,
                    objective: 'ship goal sync',
                    status: 'active',
                    evidenceCursor: { recordId: 'goal-record' },
                    turnCount: 0,
                    activeTimeMs: 0,
                    createdAt: 1234,
                    updatedAt: 1234,
                  },
                },
                goalStatus: {
                  kind: 'set',
                  condition: 'ship goal sync',
                  setAt: 1234,
                },
              },
            },
          },
        };
        yield {
          id: 12,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '' },
              _meta: {
                goalStatus: {
                  kind: 'paused',
                  condition: 'ship goal sync',
                  lastReason: 'waiting for review',
                },
              },
            },
          },
        };
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(blocks).toEqual([
      expect.objectContaining({
        kind: 'status',
        text: '',
        source: 'goal',
        data: {
          kind: 'set',
          condition: 'ship goal sync',
          setAt: 1234,
        },
      }),
      expect.objectContaining({
        kind: 'status',
        text: '',
        source: 'goal',
        data: {
          kind: 'paused',
          condition: 'ship goal sync',
          lastReason: 'waiting for review',
        },
      }),
    ]);
    expect(connection?.goalState).toMatchObject({
      v: 2,
      activity: 'running',
      goal: {
        goalId: 'goal-sync',
        revision: 1,
        objective: 'ship goal sync',
      },
    });
  });

  it('restores usage-limited semantics from canonical goal state metadata', async () => {
    const session = createMockSession({
      events: async function* goalStatusEvents() {
        yield {
          id: 13,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '' },
              _meta: {
                goalState: {
                  v: 2,
                  activity: 'idle',
                  goal: {
                    goalId: 'goal-limited',
                    revision: 2,
                    objective: 'finish the evaluation',
                    status: 'usage_limited',
                    limitKind: 'token_budget',
                    evidenceCursor: { recordId: 'goal-record' },
                    turnCount: 4,
                    activeTimeMs: 5000,
                    tokensUsed: 1000,
                    createdAt: 1234,
                    updatedAt: 2345,
                    lastReason: 'token budget reached',
                  },
                },
                goalStatus: {
                  kind: 'aborted',
                  condition: 'finish the evaluation',
                  iterations: 4,
                  durationMs: 5000,
                  lastReason: 'token budget reached',
                },
              },
            },
          },
        };
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(blocks).toContainEqual(
      expect.objectContaining({
        kind: 'status',
        source: 'goal',
        data: {
          kind: 'usage_limited',
          condition: 'finish the evaluation',
          iterations: 4,
          durationMs: 5000,
          lastReason: 'token budget reached',
        },
      }),
    );
  });

  it('restores blocked semantics without rewriting other legacy kinds', async () => {
    const session = createMockSession({
      events: async function* goalStatusEvents() {
        yield {
          id: 14,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '' },
              _meta: {
                goalState: {
                  v: 2,
                  activity: 'idle',
                  goal: {
                    goalId: 'goal-blocked',
                    revision: 2,
                    objective: 'wait for approval',
                    status: 'blocked',
                    evidenceCursor: { recordId: 'goal-record' },
                    turnCount: 4,
                    activeTimeMs: 5000,
                    createdAt: 1234,
                    updatedAt: 2345,
                    lastReason: 'approval required',
                  },
                },
                goalStatus: {
                  kind: 'aborted',
                  condition: 'wait for approval',
                  lastReason: 'approval required',
                },
              },
            },
          },
        };
        yield {
          id: 15,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '' },
              _meta: {
                goalStatus: {
                  kind: 'aborted',
                  condition: 'stop the legacy run',
                },
              },
            },
          },
        };
        yield {
          id: 16,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '' },
              _meta: {
                goalState: {
                  v: 2,
                  activity: 'idle',
                  goal: {
                    goalId: 'goal-limited-edit',
                    revision: 3,
                    objective: 'revise the evaluation',
                    status: 'usage_limited',
                    limitKind: 'token_budget',
                    evidenceCursor: { recordId: 'goal-record' },
                    turnCount: 4,
                    activeTimeMs: 5000,
                    tokensUsed: 1000,
                    createdAt: 1234,
                    updatedAt: 3456,
                  },
                },
                goalStatus: {
                  kind: 'set',
                  condition: 'revise the evaluation',
                },
              },
            },
          },
        };
        yield {
          id: 17,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '' },
              _meta: {
                goalState: {
                  v: 2,
                  activity: 'idle',
                  goal: {
                    goalId: 'goal-complete-edit',
                    revision: 4,
                    objective: 'finish the aborted run',
                    status: 'complete',
                    evidenceCursor: { recordId: 'goal-record' },
                    turnCount: 5,
                    activeTimeMs: 6000,
                    tokensUsed: 1200,
                    createdAt: 1234,
                    updatedAt: 4567,
                  },
                },
                goalStatus: {
                  kind: 'aborted',
                  condition: 'finish the aborted run',
                },
              },
            },
          },
        };
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(blocks).toEqual([
      expect.objectContaining({
        kind: 'status',
        source: 'goal',
        data: {
          kind: 'blocked',
          condition: 'wait for approval',
          lastReason: 'approval required',
        },
      }),
      expect.objectContaining({
        kind: 'status',
        source: 'goal',
        data: {
          kind: 'aborted',
          condition: 'stop the legacy run',
        },
      }),
      expect.objectContaining({
        kind: 'status',
        source: 'goal',
        data: {
          kind: 'set',
          condition: 'revise the evaluation',
        },
      }),
      expect.objectContaining({
        kind: 'status',
        source: 'goal',
        data: {
          kind: 'aborted',
          condition: 'finish the aborted run',
        },
      }),
    ]);
  });

  it('does not overwrite a streamed goal update with the session-load snapshot', async () => {
    const pendingGoal = createDeferred<GoalStateResponse>();
    const streamedGoal: GoalStateResponse['snapshot'] = {
      v: 2,
      activity: 'idle',
      goal: {
        goalId: 'goal-sync',
        revision: 2,
        objective: 'newer objective',
        status: 'paused',
        evidenceCursor: { recordId: 'goal-record' },
        turnCount: 1,
        activeTimeMs: 10,
        createdAt: 1234,
        updatedAt: 2345,
      },
    };
    sdkMocks.sessions.push(
      createMockSession({
        goal: vi.fn(() => pendingGoal.promise),
        controlGoal: vi.fn(async () => ({ snapshot: streamedGoal })),
      }),
    );
    let connection: DaemonConnectionState | undefined;
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      connection = useDaemonConnection();
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });
    await act(async () => {
      await actions?.controlGoal({
        action: 'pause',
        expectedGoalId: 'goal-sync',
        expectedRevision: 1,
      });
    });
    expect(connection?.goalState).toBe(streamedGoal);

    pendingGoal.resolve({
      snapshot: {
        ...streamedGoal,
        activity: 'running',
        goal: { ...streamedGoal.goal!, revision: 1, status: 'active' },
      },
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection?.goalState).toBe(streamedGoal);
  });

  it('applies a cleared session-load Goal snapshot over a stale active one', async () => {
    // The load-time `goal()` is issued before the state below is installed, so
    // a reference-equality guard would discard its authoritative cleared
    // snapshot — and install no tombstone, leaving the stale goal to come back.
    const pendingGoal = createDeferred<GoalStateResponse>();
    const staleActive: GoalStateResponse['snapshot'] = {
      v: 2,
      activity: 'running',
      goal: {
        goalId: 'goal-stale',
        revision: 1,
        objective: 'stale objective',
        status: 'active',
        evidenceCursor: { recordId: 'goal-record' },
        turnCount: 1,
        activeTimeMs: 10,
        createdAt: 1234,
        updatedAt: 2345,
      },
    };
    sdkMocks.sessions.push(
      createMockSession({
        goal: vi.fn(() => pendingGoal.promise),
        controlGoal: vi.fn(async () => ({ snapshot: staleActive })),
      }),
    );
    let connection: DaemonConnectionState | undefined;
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      connection = useDaemonConnection();
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });
    await act(async () => {
      await actions?.controlGoal({
        action: 'pause',
        expectedGoalId: 'goal-stale',
        expectedRevision: 1,
      });
    });
    expect(connection?.goalState).toBe(staleActive);

    pendingGoal.resolve({
      snapshot: {
        v: 2,
        goal: null,
        activity: 'idle',
        clearedGoal: { goalId: 'goal-stale', revision: 3, updatedAt: 4567 },
      },
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection?.goalState?.goal).toBeNull();
  });

  it('does not let a stale bare-null session-load Goal read wipe a Goal created meanwhile', async () => {
    // Mirrors actions.test.ts's `getGoal` case for the OTHER `goal()` reader.
    // The load issues its read while the session is goal-less, so the response
    // carries no `clearedGoal` tombstone; a goal created inside the load window
    // (Web Shell allocates the session, then creates the goal on it) would
    // otherwise be accepted as the clear target — wiping it AND tombstoning its
    // identity, after which its own frames at the same revision are rejected as
    // superseded and the composer stops holding prompts for the Goal queue.
    const pendingGoal = createDeferred<GoalStateResponse>();
    const created: GoalStateResponse['snapshot'] = {
      v: 2,
      activity: 'running',
      goal: {
        goalId: 'goal-new',
        revision: 1,
        objective: 'ship safely',
        status: 'active',
        evidenceCursor: { recordId: 'goal-record' },
        turnCount: 0,
        activeTimeMs: 0,
        createdAt: 1234,
        updatedAt: 2345,
      },
    };
    sdkMocks.sessions.push(
      createMockSession({ goal: vi.fn(() => pendingGoal.promise) }),
    );
    let connection: DaemonConnectionState | undefined;
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      connection = useDaemonConnection();
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    const sessionId = connection?.sessionId;
    expect(sessionId).toBeDefined();
    await act(async () => {
      actions?.applyGoalSnapshot(sessionId!, created);
      pendingGoal.resolve({
        snapshot: { v: 2, goal: null, activity: 'idle' },
      });
      await flushPromises();
    });

    expect(connection?.goalState).toBe(created);
  });

  it('keeps a known Goal state when the session-load Goal request fails', async () => {
    // Only the fresh-connection branch synthesizes an idle snapshot; once a
    // state is known, a transient `goal()` failure must not replace a live goal
    // with idle — that would drop the strip and the composer gating while the
    // daemon still considers the goal live.
    const pendingGoal = createDeferred<GoalStateResponse>();
    const knownGoal: GoalStateResponse['snapshot'] = {
      v: 2,
      activity: 'running',
      goal: {
        goalId: 'goal-known',
        revision: 2,
        objective: 'keep me',
        status: 'active',
        evidenceCursor: { recordId: 'goal-record' },
        turnCount: 1,
        activeTimeMs: 10,
        createdAt: 1234,
        updatedAt: 2345,
      },
    };
    sdkMocks.sessions.push(
      createMockSession({
        goal: vi.fn(() => pendingGoal.promise),
        controlGoal: vi.fn(async () => ({ snapshot: knownGoal })),
      }),
    );
    let connection: DaemonConnectionState | undefined;
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      connection = useDaemonConnection();
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });
    await act(async () => {
      await actions?.controlGoal({
        action: 'resume',
        expectedGoalId: 'goal-known',
        expectedRevision: 1,
      });
    });
    expect(connection?.goalState).toBe(knownGoal);

    pendingGoal.reject(new Error('goal route unavailable'));
    await act(async () => {
      await flushPromises();
    });

    expect(connection?.goalState).toBe(knownGoal);
  });

  it('releases unknown Goal state when the session-load Goal request fails', async () => {
    sdkMocks.sessions.push(
      createMockSession({
        goal: vi.fn().mockRejectedValue(new Error('goal route unavailable')),
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection?.goalState).toEqual({
      v: 2,
      goal: null,
      activity: 'idle',
    });
  });

  it('routes mid_turn_message_injected frames to the sidechannel and transcript', async () => {
    // The frame seeds the dedupe sidechannel and also normalizes into a
    // transcript status block so consumers can show the inserted message.
    clearSidechannelMidTurnInjected();
    const session = createMockSession({
      events: async function* midTurnEvents() {
        yield {
          id: 21,
          v: 1,
          type: 'mid_turn_message_injected',
          originatorClientId: 'client-mt',
          data: { sessionId: 'mt-session', messages: ['also check the tests'] },
        };
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    // Seeded the dedupe sidechannel (with the envelope-level originatorClientId).
    expect(getSidechannelMidTurnInjected()).toEqual([
      {
        sessionId: 'mt-session',
        messages: ['also check the tests'],
        originatorClientId: 'client-mt',
      },
    ]);
    expect(blocks).toMatchObject([
      {
        kind: 'status',
        text: 'also check the tests',
        source: 'mid_turn_message_injected',
        data: {
          sessionId: 'mt-session',
          messages: ['also check the tests'],
        },
      },
    ]);
    clearSidechannelMidTurnInjected();
  });

  it('publishes action error notices when no session is connected', async () => {
    let actions: DaemonUiSessionActions | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let notices: readonly DaemonSessionNotice[] = [];

    function Harness() {
      actions = useDaemonActions();
      blocks = useDaemonTranscriptBlocks();
      notices = useDaemonSessionNotices().notices;
      return null;
    }

    await renderWithProvider(<Harness />);
    const providerActions = actions;
    if (!providerActions) throw new Error('actions were not initialized');

    await act(async () => {
      await expect(providerActions.sendPrompt('hi')).rejects.toThrow(
        'Daemon session is not connected',
      );
    });
    expect(blocks).toEqual([]);
    expect(notices).toMatchObject([
      {
        category: 'user_action',
        operation: 'send_prompt',
        message: 'Prompt failed: Daemon session is not connected',
      },
    ]);

    await act(async () => {
      await expect(providerActions.cancel()).rejects.toThrow(
        'Daemon session is not connected',
      );
    });
    expect(blocks).toEqual([]);
    expect(notices).toMatchObject([
      { operation: 'send_prompt' },
      {
        category: 'user_action',
        operation: 'cancel_prompt',
        message: 'Cancel failed: Daemon session is not connected',
      },
    ]);

    await act(async () => {
      await expect(providerActions.setModel('qwen-plus')).rejects.toThrow(
        'Daemon session is not connected',
      );
    });
    expect(blocks).toEqual([]);
    expect(notices).toMatchObject([
      { operation: 'send_prompt' },
      { operation: 'cancel_prompt' },
      {
        category: 'user_action',
        operation: 'switch_model',
        message: 'Set model failed: Daemon session is not connected',
      },
    ]);

    await act(async () => {
      await expect(
        providerActions.respondToPermission('perm-1', {
          outcome: {
            outcome: 'selected',
            optionId: 'allow',
          },
        }),
      ).rejects.toThrow('Daemon session is not connected');
    });
    expect(blocks).toEqual([]);
    expect(notices).toMatchObject([
      { operation: 'send_prompt' },
      { operation: 'cancel_prompt' },
      { operation: 'switch_model' },
      {
        category: 'user_action',
        operation: 'submit_permission',
        message: 'Permission response failed: Daemon session is not connected',
      },
    ]);
  });

  it('prevents double submit while a prompt is running', async () => {
    const accepted = createDeferred<NonBlockingPromptAccepted>();
    const turnComplete = createDeferred<void>();
    const session = createMockSession({
      submitPrompt: vi.fn(() => accepted.promise),
      events: createTurnCompleteEvents(turnComplete),
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    const providerActions = requireActions(actions);

    let firstPrompt: Promise<unknown> | undefined;
    await act(async () => {
      firstPrompt = providerActions.sendPrompt('first');
      await flushPromises();
    });

    await act(async () => {
      await expect(providerActions.sendPrompt('second')).rejects.toThrow(
        'A prompt is already in progress',
      );
    });

    accepted.resolve({ promptId: 'prompt-1', lastEventId: 10 });
    turnComplete.resolve();
    const runningPrompt = firstPrompt;
    if (!runningPrompt) throw new Error('prompt was not started');
    await act(async () => {
      await expect(runningPrompt).resolves.toEqual({ stopReason: 'end_turn' });
    });
    expect(session.submitPrompt).toHaveBeenCalledTimes(1);
  });

  it('returns the prompt id from submitPrompt', async () => {
    const session = createMockSession({
      submitPrompt: vi.fn(async () => ({
        promptId: 'pending-1',
        lastEventId: 10,
      })),
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    const providerActions = requireActions(actions);

    await expect(
      providerActions.submitPrompt('queued prompt'),
    ).resolves.toEqual({ promptId: 'pending-1' });
  });

  it('removes an accepted pending prompt when submitPrompt was already aborted', async () => {
    const controller = new AbortController();
    controller.abort(createAbortError());
    const removePendingPrompt = vi.fn(async () => ({ removed: true }));
    const session = createMockSession({
      submitPrompt: vi.fn(async () => ({
        promptId: 'pending-1',
        lastEventId: 10,
      })),
      removePendingPrompt,
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    const providerActions = requireActions(actions);

    await act(async () => {
      await expect(
        providerActions.submitPrompt('queued prompt', {
          signal: controller.signal,
          optimisticUserMessage: false,
        }),
      ).resolves.toEqual({
        promptId: 'pending-1',
        removedAfterAbort: true,
      });
    });

    expect(removePendingPrompt).toHaveBeenCalledWith('pending-1');
  });

  it('removes an accepted pending prompt when submitPrompt is aborted', async () => {
    const controller = new AbortController();
    const submitPrompt = vi.fn(async (_req: unknown, signal?: AbortSignal) => {
      expect(signal).toBeUndefined();
      controller.abort(createAbortError());
      return { promptId: 'pending-1', lastEventId: 10 };
    });
    const removePendingPrompt = vi.fn(async () => ({ removed: true }));
    const session = createMockSession({
      submitPrompt,
      removePendingPrompt,
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    const providerActions = requireActions(actions);

    await act(async () => {
      await expect(
        providerActions.submitPrompt('queued prompt', {
          signal: controller.signal,
          optimisticUserMessage: false,
        }),
      ).resolves.toEqual({
        promptId: 'pending-1',
        removedAfterAbort: true,
      });
    });

    expect(removePendingPrompt).toHaveBeenCalledWith('pending-1');
  });

  it('reports a notice when aborted submitPrompt cleanup fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const controller = new AbortController();
    const removeError = new Error('delete failed');
    const session = createMockSession({
      submitPrompt: vi.fn(async () => {
        controller.abort(createAbortError());
        return { promptId: 'pending-1', lastEventId: 10 };
      }),
      removePendingPrompt: vi.fn(async () => {
        throw removeError;
      }),
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;
    let notices: readonly DaemonSessionNotice[] = [];

    function Harness() {
      actions = useDaemonActions();
      notices = useDaemonSessionNotices().notices;
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    const providerActions = requireActions(actions);

    await act(async () => {
      await expect(
        providerActions.submitPrompt('queued prompt', {
          signal: controller.signal,
          optimisticUserMessage: false,
        }),
      ).rejects.toMatchObject({ name: 'AbortError' });
    });

    expect(warn).toHaveBeenCalledWith(
      '[submitPrompt] removePendingPrompt failed after abort',
      removeError,
    );
    expect(notices).toMatchObject([
      {
        category: 'user_action',
        operation: 'send_prompt',
        code: 'daemon.send_prompt.pending_cleanup_failed',
      },
    ]);
    warn.mockRestore();
  });

  it('returns safe pending prompt results when no session is connected', async () => {
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />);
    const providerActions = requireActions(actions);

    await expect(providerActions.getPendingPrompts()).resolves.toEqual({
      pendingPrompts: [],
    });
    await expect(
      providerActions.removePendingPrompt('pending-1'),
    ).resolves.toEqual({ removed: false });
  });

  it('routes stale-session pending prompt removal through the daemon client', async () => {
    const session = createMockSession({
      sessionId: 'session-current',
      clientId: 'client-current',
      removePendingPrompt: vi.fn(async () => ({ removed: true })),
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    const providerActions = requireActions(actions);

    await expect(
      providerActions.removePendingPrompt('pending-old', {
        sessionId: 'session-old',
      }),
    ).resolves.toEqual({ removed: true });

    expect(session.removePendingPrompt).not.toHaveBeenCalled();
    expect(sdkMocks.removePendingPrompt).toHaveBeenCalledWith(
      'session-old',
      'pending-old',
    );
  });

  it('does not record a stale-session removal in the current session turn navigation', async () => {
    // A stale-session removal resolves against a foreign session, so its
    // prompt id must never be written into the current session's
    // turn-navigation store: recording it there would drop the current
    // session's own turn from turn navigation. Deleting the
    // `sessionId === undefined` guard on the `recordPromptRemoved` call makes
    // this assertion fail.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_turn_navigation'],
    });
    const session = createMockSession({
      sessionId: 'session-current',
      clientId: 'client-current',
      removePendingPrompt: vi.fn(async () => ({ removed: true })),
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;
    let navigationStore:
      | ReturnType<typeof useDaemonTurnNavigationStore>
      | undefined;
    let navigation: DaemonTurnNavigationSnapshot | undefined;
    function Harness() {
      actions = useDaemonActions();
      navigationStore = useDaemonTurnNavigationStore();
      navigation = useDaemonTurnNavigationState();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await vi.waitFor(() => expect(navigation?.mode).toBe('ready'));
    });

    const recordPromptRemoved = vi.spyOn(
      navigationStore!,
      'recordPromptRemoved',
    );

    await expect(
      requireActions(actions).removePendingPrompt('pending-old', {
        sessionId: 'session-old',
      }),
    ).resolves.toEqual({ removed: true });

    expect(recordPromptRemoved).not.toHaveBeenCalled();
  });

  it('routes mid-turn message removal through the matching session owner', async () => {
    const removeMidTurnMessage = vi.fn(async () => ({ removed: true }));
    const session = createMockSession({
      sessionId: 'session-current',
      clientId: 'client-current',
      removeMidTurnMessage,
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    const providerActions = requireActions(actions);

    await expect(
      providerActions.removeMidTurnMessage('mid-current'),
    ).resolves.toEqual({ removed: true });
    await expect(
      providerActions.removeMidTurnMessage('mid-old', {
        sessionId: 'session-old',
      }),
    ).resolves.toEqual({ removed: true });

    expect(removeMidTurnMessage).toHaveBeenCalledWith('mid-current');
    // The cross-session branch must forward an id attached to the target
    // session so the bridge authorizes the mutation.
    expect(sdkMocks.removeMidTurnMessage).toHaveBeenCalledWith(
      'session-old',
      'mid-old',
      { clientId: 'client-current' },
    );
  });

  it('forwards the persisted client id of the target session on cross-session removal', async () => {
    window.sessionStorage.clear();
    const removeMidTurnMessage = vi.fn(async () => ({ removed: true }));
    const session = createMockSession({
      sessionId: 'session-current',
      clientId: 'client-current',
      removeMidTurnMessage,
    });
    sdkMocks.sessions.push(session);
    // After switching sessions, forward session-old's persisted id because the
    // current session's id is not attached to the target session.
    persistStableClientId('client-old', 'session-old');
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    const providerActions = requireActions(actions);

    await expect(
      providerActions.removeMidTurnMessage('mid-old', {
        sessionId: 'session-old',
      }),
    ).resolves.toEqual({ removed: true });

    expect(sdkMocks.removeMidTurnMessage).toHaveBeenCalledWith(
      'session-old',
      'mid-old',
      { clientId: 'client-old' },
    );
    window.sessionStorage.clear();
  });

  it('rejects stale-session pending prompt refreshes', async () => {
    const session = createMockSession({ sessionId: 'session-current' });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    const providerActions = requireActions(actions);

    await expect(
      providerActions.getPendingPrompts({ sessionId: 'session-old' }),
    ).rejects.toThrow('Session changed before pending prompts refresh');
  });

  it('does not restart the event stream after prompt acceptance by default', async () => {
    const turnComplete = createDeferred<void>();
    const eventSignals: AbortSignal[] = [];
    const events = vi.fn(async function* defaultPromptEvents(
      opts: { signal?: AbortSignal } = {},
    ) {
      if (opts.signal) eventSignals.push(opts.signal);
      await Promise.race([
        turnComplete.promise,
        new Promise<void>((resolve) =>
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        ),
      ]);
      if (opts.signal?.aborted) return;
      yield {
        v: 1,
        id: 1,
        type: 'turn_complete',
        data: { promptId: 'prompt-1', stopReason: 'end_turn' },
      } satisfies DaemonEvent;
    });
    const session = createMockSession({ events });
    sdkMocks.sessions.push(session);
    let actions: DaemonUiSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    let prompt: Promise<unknown> | undefined;
    await act(async () => {
      prompt = requireActions(actions).sendPrompt('hello');
      await flushPromises();
    });

    expect(events).toHaveBeenCalledTimes(1);
    expect(eventSignals[0]?.aborted).toBe(false);

    turnComplete.resolve();
    const pendingPrompt = prompt;
    if (!pendingPrompt) throw new Error('prompt was not started');
    await act(async () => {
      await expect(pendingPrompt).resolves.toEqual({
        stopReason: 'end_turn',
      });
    });
  });

  it('keeps prompt loading active after non-blocking prompt acceptance', async () => {
    const turnComplete = createDeferred<void>();
    const secondSubscriptionStarted = createDeferred<void>();
    const eventSignals: AbortSignal[] = [];
    const events = vi.fn(async function* acceptedPromptEvents(
      opts: { signal?: AbortSignal } = {},
    ) {
      if (opts.signal) eventSignals.push(opts.signal);
      if (events.mock.calls.length === 2) secondSubscriptionStarted.resolve();
      await Promise.race([
        turnComplete.promise,
        new Promise<void>((resolve) =>
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        ),
      ]);
      if (opts.signal?.aborted) return;
      yield {
        v: 1,
        id: 11,
        type: 'turn_complete',
        data: { promptId: 'prompt-1', stopReason: 'end_turn' },
      } satisfies DaemonEvent;
    });
    const session = createMockSession({
      submitPrompt: vi.fn(async () => ({
        promptId: 'prompt-1',
        lastEventId: 10,
      })),
      events,
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonUiSessionActions | undefined;
    let streamingState: ReturnType<typeof useDaemonStreamingState> = 'idle';
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      actions = useDaemonActions();
      streamingState = useDaemonStreamingState();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      restartEventStreamOnPrompt: true,
    });
    const providerActions = requireActions(actions);
    const providersCalls = sdkMocks.workspaceProviders.mock.calls.length;
    const gitCalls = sdkMocks.workspaceGit.mock.calls.length;
    const supportedCommandsCalls = vi.mocked(session.supportedCommands).mock
      .calls.length;
    const contextCalls = vi.mocked(session.context).mock.calls.length;

    let promptResult: Promise<unknown> | undefined;
    await act(async () => {
      promptResult = providerActions.sendPrompt('hello');
      await secondSubscriptionStarted.promise;
    });
    expect(events).toHaveBeenCalledTimes(2);
    expect(events.mock.calls[1]?.[0]).toMatchObject({
      sseConnectReason: 'prompt_restart',
    });
    expect(eventSignals[0]?.aborted).toBe(true);
    expect(eventSignals[1]?.aborted).toBe(false);
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
    expect(sdkMocks.workspaceProviders).toHaveBeenCalledTimes(providersCalls);
    expect(sdkMocks.workspaceGit).toHaveBeenCalledTimes(gitCalls);
    expect(session.supportedCommands).toHaveBeenCalledTimes(
      supportedCommandsCalls,
    );
    expect(session.context).toHaveBeenCalledTimes(contextCalls);
    expect(streamingState).not.toBe('idle');

    turnComplete.resolve();
    const pendingPrompt = promptResult;
    if (!pendingPrompt) throw new Error('prompt was not started');
    await act(async () => {
      await expect(pendingPrompt).resolves.toEqual({
        stopReason: 'end_turn',
      });
    });
    expect(streamingState).toBe('idle');
    expect(
      blocks.some((block) => block.kind === 'user' && block.text === 'hello'),
    ).toBe(true);
    expect(
      blocks.some(
        (block) =>
          block.kind === 'debug' &&
          block.text.includes('turn_complete (unrecognized daemon event)'),
      ),
    ).toBe(false);
  });

  it('preserves the Plan execution mode when prompt restart reuses metadata', async () => {
    const turnComplete = createDeferred<void>();
    const secondSubscriptionStarted = createDeferred<void>();
    const turnEvents = createTurnCompleteEvents(turnComplete);
    const events = vi.fn(async function* planEvents(
      opts: { signal?: AbortSignal } = {},
    ) {
      if (events.mock.calls.length === 2) secondSubscriptionStarted.resolve();
      yield* turnEvents(opts);
    });
    const session = createMockSession({
      context: vi.fn(async () => ({
        v: 1 as const,
        sessionId: 'session-1',
        workspaceCwd: '/mock-workspace',
        state: {
          modes: {
            currentModeId: 'plan',
            _meta: { planExecutionMode: 'yolo' },
          },
        },
      })),
      events,
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonUiSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      restartEventStreamOnPrompt: true,
    });
    expect(connection).toMatchObject({
      currentMode: 'plan',
      planExecutionMode: 'yolo',
    });
    const contextCalls = vi.mocked(session.context).mock.calls.length;
    let promptResult: Promise<unknown> | undefined;
    await act(async () => {
      promptResult = requireActions(actions).sendPrompt('execute the plan');
      await secondSubscriptionStarted.promise;
    });
    const connectionAfterRestart = connection;
    expect(events.mock.calls[1]?.[0]).toMatchObject({
      sseConnectReason: 'prompt_restart',
    });
    expect(session.context).toHaveBeenCalledTimes(contextCalls);
    turnComplete.resolve();
    await act(async () => {
      await expect(promptResult).resolves.toEqual({ stopReason: 'end_turn' });
    });
    expect(connectionAfterRestart).toMatchObject({
      currentMode: 'plan',
      planExecutionMode: 'yolo',
    });
  });

  it.each([
    ['rejected', 'default'],
    ['missing modes', 'plan'],
  ])(
    'preserves live Plan policy when context is %s and workspace mode is %s',
    async (contextResult, workspaceMode) => {
      sdkMocks.workspaceProviders.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        approvalMode: workspaceMode,
        providers: [],
      });
      const restart = createDeferred<void>();
      const reconnected = createDeferred<void>();
      const idleEvents = createIdleEvents();
      const events = vi.fn(async function* reconnectEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        if (events.mock.calls.length === 1) {
          await restart.promise;
          return;
        }
        reconnected.resolve();
        yield* idleEvents(opts);
      });
      const session = createMockSession({ events });
      vi.mocked(session.context).mockResolvedValueOnce({
        v: 1,
        sessionId: session.sessionId,
        workspaceCwd: session.workspaceCwd,
        state: {
          modes: {
            currentModeId: 'plan',
            _meta: { planExecutionMode: 'yolo' },
          },
        },
      });
      if (contextResult === 'rejected') {
        vi.mocked(session.context).mockRejectedValue(
          new Error('context failed'),
        );
      }
      sdkMocks.sessions.push(session);
      let connection: DaemonConnectionState | undefined;

      function Harness() {
        connection = useDaemonConnection();
        return null;
      }

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      });
      expect(connection).toMatchObject({
        currentMode: 'plan',
        planExecutionMode: 'yolo',
      });
      await act(async () => {
        restart.resolve();
        await reconnected.promise;
      });
      expect(session.context).toHaveBeenCalledTimes(2);
      expect(sdkMocks.workspaceProviders).toHaveBeenCalledTimes(2);
      expect(connection).toMatchObject({
        currentMode: 'plan',
        planExecutionMode: 'yolo',
      });
    },
  );

  it('restarts the event stream when aborting the subscription throws', async () => {
    const turnComplete = createDeferred<void>();
    const secondSubscriptionStarted = createDeferred<void>();
    const eventSignals: AbortSignal[] = [];
    const events = vi.fn(async function* throwingAbortEvents(
      opts: { signal?: AbortSignal } = {},
    ) {
      if (opts.signal) eventSignals.push(opts.signal);
      const subscription = events.mock.calls.length;
      if (subscription === 2) secondSubscriptionStarted.resolve();
      await Promise.race([
        turnComplete.promise,
        new Promise<void>((resolve) =>
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        ),
      ]);
      if (opts.signal?.aborted) {
        if (subscription === 1) throw createAbortError();
        return;
      }
      yield {
        v: 1,
        id: 11,
        type: 'turn_complete',
        data: { promptId: 'prompt-1', stopReason: 'end_turn' },
      } satisfies DaemonEvent;
    });
    const session = createMockSession({
      submitPrompt: vi.fn(async () => ({
        promptId: 'prompt-1',
        lastEventId: 10,
      })),
      events,
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonUiSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      restartEventStreamOnPrompt: true,
    });
    const providerActions = requireActions(actions);
    const providersCalls = sdkMocks.workspaceProviders.mock.calls.length;
    const gitCalls = sdkMocks.workspaceGit.mock.calls.length;
    const supportedCommandsCalls = vi.mocked(session.supportedCommands).mock
      .calls.length;
    const contextCalls = vi.mocked(session.context).mock.calls.length;

    let promptResult: Promise<unknown> | undefined;
    await act(async () => {
      promptResult = providerActions.sendPrompt('hello');
      await secondSubscriptionStarted.promise;
    });

    expect(events).toHaveBeenCalledTimes(2);
    expect(events.mock.calls[1]?.[0]).toMatchObject({
      sseConnectReason: 'prompt_restart',
    });
    expect(eventSignals[0]?.aborted).toBe(true);
    expect(eventSignals[1]?.aborted).toBe(false);
    expect(sdkMocks.workspaceProviders).toHaveBeenCalledTimes(providersCalls);
    expect(sdkMocks.workspaceGit).toHaveBeenCalledTimes(gitCalls);
    expect(session.supportedCommands).toHaveBeenCalledTimes(
      supportedCommandsCalls,
    );
    expect(session.context).toHaveBeenCalledTimes(contextCalls);

    turnComplete.resolve();
    const pendingPrompt = promptResult;
    if (!pendingPrompt) throw new Error('prompt was not started');
    await act(async () => {
      await expect(pendingPrompt).resolves.toEqual({
        stopReason: 'end_turn',
      });
    });
  });

  it('rebuilds the SSE stream immediately when a prompt is submitted while the stream is down', async () => {
    const turnComplete = createDeferred<void>();
    const secondSubscriptionStarted = createDeferred<void>();
    const eventSignals: AbortSignal[] = [];
    const events = vi.fn(async function* downStreamEvents(
      opts: { signal?: AbortSignal } = {},
    ) {
      if (opts.signal) eventSignals.push(opts.signal);
      const subscription = events.mock.calls.length;
      // First subscription ends immediately: the stream is down and the
      // provider enters reconnect backoff.
      if (subscription === 1) {
        yield* [];
        return;
      }
      secondSubscriptionStarted.resolve();
      await Promise.race([
        turnComplete.promise,
        new Promise<void>((resolve) =>
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        ),
      ]);
    });
    const session = createMockSession({
      submitPrompt: vi.fn(async () => ({
        promptId: 'prompt-1',
        lastEventId: 10,
      })),
      events,
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonUiSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      // Long backoff: the rebuild must be triggered by the prompt admission,
      // not by the reconnect timer elapsing.
      reconnectDelayMs: 60_000,
      maxReconnectDelayMs: 60_000,
    });
    const providerActions = requireActions(actions);

    // The first subscription has ended; the provider is now in backoff.
    await vi.waitFor(() => expect(events).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(connection?.status).toBe('disconnected'));

    // Submitting a prompt rebuilds the stream immediately (no backoff wait).
    await act(async () => {
      void providerActions.sendPrompt('hello');
      await secondSubscriptionStarted.promise;
    });

    expect(events).toHaveBeenCalledTimes(2);
    // The session handle is preserved: no full reload, direct SSE resume.
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
    expect(eventSignals[1]?.aborted).toBe(false);

    turnComplete.resolve();
    await act(async () => {
      await flushPromises();
    });
  });

  it('shows waiting state when a queued prompt starts before assistant output', async () => {
    const turnComplete = createDeferred<void>();
    const session = createMockSession({
      events: async function* queuedPromptEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        yield {
          v: 1,
          id: 11,
          type: 'pending_prompt_started',
          timestamp: '2025-01-01T00:00:00.000Z',
          sessionId: 'session-1',
          data: {
            sessionId: 'session-1',
            promptId: 'prompt-queued',
            text: 'queued hello',
          },
        };
        await Promise.race([
          turnComplete.promise,
          new Promise<void>((resolve) =>
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          ),
        ]);
        if (opts.signal?.aborted) return;
        yield {
          v: 1,
          id: 12,
          type: 'turn_complete',
          timestamp: '2025-01-01T00:00:01.000Z',
          sessionId: 'session-1',
          data: { promptId: 'prompt-queued', stopReason: 'end_turn' },
        };
      },
    });
    sdkMocks.sessions.push(session);
    let streamingState: ReturnType<typeof useDaemonStreamingState> = 'idle';

    function Harness() {
      streamingState = useDaemonStreamingState();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });
    expect(streamingState).toBe('waiting');

    await act(async () => {
      turnComplete.resolve();
      await flushPromises();
    });
    expect(streamingState).toBe('idle');
  });

  it.each([
    [
      'a message from another client',
      'user_message_chunk',
      'waiting',
      undefined,
    ],
    [
      'an answer from another client',
      'agent_message_chunk',
      'responding',
      undefined,
    ],
    [
      'a /send message recorded here',
      'user_message_chunk',
      'idle',
      {
        qwenAgentMessage: {
          kind: 'agent_mention',
          mentionedAgentIds: [],
          sentTo: { sessionId: 'kid', workspaceCwd: '/work/b' },
        },
      },
    ],
  ] as const)(
    'reads %s (%s) as %s',
    async (_name, sessionUpdate, expected, meta) => {
      const hold = createDeferred<void>();
      const session = createMockSession({
        events: async function* observedMessage(
          opts: { signal?: AbortSignal } = {},
        ) {
          // This session's own earlier turn, settled: the page is idle.
          yield {
            v: 1,
            id: 8,
            type: 'session_update',
            promptId: 'prompt-0',
            sessionId: 'session-1',
            data: {
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'hello' },
              },
            },
          };
          yield {
            v: 1,
            id: 9,
            type: 'session_update',
            promptId: 'prompt-0',
            sessionId: 'session-1',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'hi' },
              },
            },
          };
          yield {
            v: 1,
            id: 10,
            type: 'turn_complete',
            promptId: 'prompt-0',
            sessionId: 'session-1',
            data: { promptId: 'prompt-0', stopReason: 'end_turn' },
          };
          yield {
            v: 1,
            id: 11,
            type: 'session_update',
            timestamp: '2025-01-01T00:00:00.000Z',
            sessionId: 'session-1',
            data: {
              update: {
                sessionUpdate,
                content: { type: 'text', text: 'look at this' },
                ...(meta ? { _meta: meta } : {}),
              },
            },
          };
          await Promise.race([
            hold.promise,
            new Promise<void>((resolve) =>
              opts.signal?.addEventListener('abort', () => resolve(), {
                once: true,
              }),
            ),
          ]);
        },
      });
      sdkMocks.sessions.push(session);
      let streamingState: ReturnType<typeof useDaemonStreamingState> = 'idle';

      function Harness() {
        streamingState = useDaemonStreamingState();
        return null;
      }

      await renderWithProvider(<Harness />, { autoConnect: true });
      await act(async () => {
        await flushPromises();
      });
      expect(streamingState).toBe(expected);
      hold.resolve();
    },
  );

  it('settles non-blocking prompts when turn completion arrives before acceptance returns', async () => {
    const accepted = createDeferred<NonBlockingPromptAccepted>();
    const turnComplete = createDeferred<void>();
    const session = createMockSession({
      submitPrompt: vi.fn(() => accepted.promise),
      events: async function* acceptedPromptEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        await Promise.race([
          turnComplete.promise,
          new Promise<void>((resolve) =>
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          ),
        ]);
        if (opts.signal?.aborted) return;
        yield {
          v: 1,
          id: 11,
          type: 'turn_complete',
          timestamp: '2025-01-01T00:00:00.000Z',
          sessionId: 'session-1',
          data: { promptId: 'prompt-1', stopReason: 'end_turn' },
        };
      },
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonUiSessionActions | undefined;
    let streamingState: ReturnType<typeof useDaemonStreamingState> = 'idle';

    function Harness() {
      actions = useDaemonActions();
      streamingState = useDaemonStreamingState();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    const providerActions = requireActions(actions);

    let promptResult: Promise<unknown> | undefined;
    await act(async () => {
      promptResult = providerActions.sendPrompt('hello');
      await flushPromises();
    });
    expect(streamingState).toBe('waiting');

    await act(async () => {
      turnComplete.resolve();
      await flushPromises();
    });
    expect(streamingState).not.toBe('idle');

    const pendingPrompt = promptResult;
    if (!pendingPrompt) throw new Error('prompt was not started');
    await act(async () => {
      accepted.resolve({ promptId: 'prompt-1', lastEventId: 10 });
      await expect(pendingPrompt).resolves.toEqual({
        stopReason: 'end_turn',
      });
    });
    expect(streamingState).toBe('idle');
  });

  it('allows the next prompt after acceptance reconciles an early terminal', async () => {
    const firstAccepted = createDeferred<NonBlockingPromptAccepted>();
    const secondAccepted = createDeferred<NonBlockingPromptAccepted>();
    const firstTurnComplete = createDeferred<void>();
    const secondTurnComplete = createDeferred<void>();
    const submitPrompt = vi
      .fn()
      .mockReturnValueOnce(firstAccepted.promise)
      .mockReturnValueOnce(secondAccepted.promise);
    const session = createMockSession({
      submitPrompt,
      events: async function* acceptedPromptEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        await Promise.race([
          firstTurnComplete.promise,
          new Promise<void>((resolve) =>
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          ),
        ]);
        if (opts.signal?.aborted) return;
        yield {
          v: 1,
          id: 11,
          type: 'turn_complete',
          timestamp: '2025-01-01T00:00:00.000Z',
          sessionId: 'session-1',
          data: { promptId: 'prompt-1', stopReason: 'end_turn' },
        };
        await Promise.race([
          secondTurnComplete.promise,
          new Promise<void>((resolve) =>
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          ),
        ]);
        if (opts.signal?.aborted) return;
        yield {
          v: 1,
          id: 12,
          type: 'turn_complete',
          timestamp: '2025-01-01T00:00:01.000Z',
          sessionId: 'session-1',
          data: { promptId: 'prompt-2', stopReason: 'end_turn' },
        };
      },
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonUiSessionActions | undefined;
    let streamingState: ReturnType<typeof useDaemonStreamingState> = 'idle';

    function Harness() {
      actions = useDaemonActions();
      streamingState = useDaemonStreamingState();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    const providerActions = requireActions(actions);

    let firstPrompt: Promise<unknown> | undefined;
    await act(async () => {
      firstPrompt = providerActions.sendPrompt('/directory');
      await flushPromises();
    });
    expect(streamingState).toBe('waiting');

    await act(async () => {
      firstTurnComplete.resolve();
      await flushPromises();
    });
    expect(streamingState).not.toBe('idle');

    const pendingFirstPrompt = firstPrompt;
    if (!pendingFirstPrompt) throw new Error('first prompt was not started');
    await act(async () => {
      firstAccepted.resolve({ promptId: 'prompt-1', lastEventId: 10 });
      await expect(pendingFirstPrompt).resolves.toEqual({
        stopReason: 'end_turn',
      });
    });
    expect(streamingState).toBe('idle');

    let secondPrompt: Promise<unknown> | undefined;
    await act(async () => {
      secondPrompt = providerActions.sendPrompt('next prompt');
      await flushPromises();
    });
    expect(submitPrompt).toHaveBeenCalledTimes(2);

    expect(streamingState).toBe('waiting');

    await act(async () => {
      secondTurnComplete.resolve();
      await flushPromises();
    });
    const pendingSecondPrompt = secondPrompt;
    if (!pendingSecondPrompt) throw new Error('second prompt was not started');
    await act(async () => {
      secondAccepted.resolve({ promptId: 'prompt-2', lastEventId: 11 });
      await expect(pendingSecondPrompt).resolves.toEqual({
        stopReason: 'end_turn',
      });
    });
    expect(streamingState).toBe('idle');
  });

  it('rejects the prompt when turn_error arrives before acceptance returns', async () => {
    const accepted = createDeferred<NonBlockingPromptAccepted>();
    const turnError = createDeferred<void>();
    const submitPrompt = vi.fn().mockReturnValueOnce(accepted.promise);
    const session = createMockSession({
      submitPrompt,
      events: async function* acceptedPromptEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        await Promise.race([
          turnError.promise,
          new Promise<void>((resolve) =>
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          ),
        ]);
        if (opts.signal?.aborted) return;
        yield {
          v: 1,
          id: 11,
          type: 'turn_error',
          timestamp: '2025-01-01T00:00:00.000Z',
          sessionId: 'session-1',
          data: {
            promptId: 'prompt-1',
            message: 'Something went wrong',
            code: 'internal_error',
          },
        };
      },
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonUiSessionActions | undefined;
    let streamingState: ReturnType<typeof useDaemonStreamingState> = 'idle';

    function Harness() {
      actions = useDaemonActions();
      streamingState = useDaemonStreamingState();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    const providerActions = requireActions(actions);

    let promptResult: Promise<unknown> | undefined;
    await act(async () => {
      promptResult = providerActions.sendPrompt('fail me');
      await flushPromises();
    });
    expect(streamingState).toBe('waiting');

    await act(async () => {
      turnError.resolve();
      await flushPromises();
    });
    expect(streamingState).not.toBe('idle');

    const pending = promptResult;
    if (!pending) throw new Error('prompt was not started');
    await act(async () => {
      accepted.resolve({ promptId: 'prompt-1', lastEventId: 10 });
      await expect(pending).rejects.toThrow('Something went wrong');
    });
    expect(streamingState).toBe('idle');
  });

  it.each(['full', 'summary'] as const)(
    'sends image prompt content through the daemon action in %s mode',
    async (subagentTranscriptMode) => {
      const turnComplete = createDeferred<void>();
      const submitPrompt = vi.fn(async () => ({
        promptId: 'prompt-1',
        lastEventId: 10,
      }));
      const session = createMockSession({
        submitPrompt,
        events: createTurnCompleteEvents(turnComplete),
      });
      sdkMocks.sessions.push(session);
      let actions: DaemonSessionActions | undefined;

      function Harness() {
        actions = useDaemonActions();
        return null;
      }

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        subagentTranscriptMode,
      });
      const providerActions = actions;
      if (!providerActions) throw new Error('actions were not initialized');

      await act(async () => {
        const promptResult = providerActions.sendPrompt('describe', {
          optimisticUserMessage: false,
          images: [{ data: 'base64-image', mimeType: 'image/png' }],
        });
        await flushPromises();
        turnComplete.resolve();
        await expect(promptResult).resolves.toEqual({ stopReason: 'end_turn' });
      });

      expect(submitPrompt).toHaveBeenCalledWith(
        {
          eventDetailMode: subagentTranscriptMode,
          prompt: [
            { type: 'text', text: 'describe' },
            { type: 'image', data: 'base64-image', mimeType: 'image/png' },
          ],
        },
        expect.any(AbortSignal),
      );
    },
  );

  it('passes retry prompts through the daemon action', async () => {
    const turnComplete = createDeferred<void>();
    const submitPrompt = vi.fn(async () => ({
      promptId: 'prompt-1',
      lastEventId: 10,
    }));
    const session = createMockSession({
      submitPrompt,
      events: createTurnCompleteEvents(turnComplete),
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    const providerActions = actions;
    if (!providerActions) throw new Error('actions were not initialized');

    await act(async () => {
      const promptResult = providerActions.sendPrompt('retry this', {
        optimisticUserMessage: false,
        retry: true,
      });
      await flushPromises();
      turnComplete.resolve();
      await expect(promptResult).resolves.toEqual({ stopReason: 'end_turn' });
    });

    expect(submitPrompt).toHaveBeenCalledWith(
      {
        eventDetailMode: 'full',
        prompt: [{ type: 'text', text: 'retry this' }],
        retry: true,
      },
      expect.any(AbortSignal),
    );
  });

  it('submits permission selections with optional answers', async () => {
    const respondToSessionPermission = vi.fn(async () => true);
    const session = createMockSession({
      respondToSessionPermission,
      events: createIdleEvents(),
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    const providerActions = actions;
    if (!providerActions) throw new Error('actions were not initialized');

    await act(async () => {
      await expect(
        providerActions.submitPermission('permission-1', 'proceed_once', {
          name: 'Alice',
        }),
      ).resolves.toBe(true);
    });

    expect(respondToSessionPermission).toHaveBeenCalledWith('permission-1', {
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
      answers: { name: 'Alice' },
    });
  });

  it('exposes pending permission blocks', async () => {
    const session = createMockSession({
      events: async function* permissionEvents() {
        yield {
          id: 12,
          v: 1,
          type: 'permission_request',
          data: {
            requestId: 'permission-1',
            sessionId: 'session-1',
            title: 'Ask user 1 question',
            toolCall: {
              toolCallId: 'tool-1',
              rawInput: {
                questions: [
                  {
                    header: 'Name',
                    question: 'Student name?',
                    options: [{ label: 'Alice' }],
                  },
                ],
              },
            },
            options: [
              {
                optionId: 'proceed_once',
                name: 'Submit',
                kind: 'allow_once',
              },
            ],
          },
        };
        await Promise.resolve();
      },
    });
    sdkMocks.sessions.push(session);
    let requests: ReturnType<typeof useDaemonPendingPermissions> = [];

    function Harness() {
      requests = useDaemonPendingPermissions();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      requestId: 'permission-1',
      sessionId: 'session-1',
      title: 'Tool permission',
      toolCall: {
        toolCallId: 'tool-1',
      },
    });
  });

  it('clears an accepted AskUserQuestion and wakes SSE reconnect immediately when submitted during 503 backoff', async () => {
    const respondToSessionPermission = vi.fn(async () => true);
    const secondStreamStarted = createDeferred<void>();
    const releaseSecondStream = createDeferred<void>();
    let eventAttempts = 0;

    const session = createMockSession({
      respondToSessionPermission,
      events: async function* sseWith503Outage() {
        eventAttempts += 1;
        if (eventAttempts === 1) {
          yield {
            id: 12,
            v: 1,
            type: 'permission_request',
            data: {
              requestId: 'permission-503',
              sessionId: 'session-1',
              title: 'Ask user 1 question',
              toolCall: {
                toolCallId: 'tool-503',
                rawInput: {
                  questions: [
                    {
                      header: 'Choice',
                      question: 'Proceed?',
                      options: [{ label: 'Option A' }],
                    },
                  ],
                },
              },
              options: [
                {
                  optionId: 'proceed_once',
                  name: 'Submit',
                  kind: 'allow_once',
                },
              ],
            },
          };
          throw new DaemonHttpError(
            503,
            { code: 'sse_connection_limit_exceeded' },
            'SSE connection limit reached',
          );
        }
        secondStreamStarted.resolve();
        yield {
          id: 13,
          v: 1,
          type: 'permission_resolved',
          data: {
            requestId: 'permission-503',
            outcome: { outcome: 'selected', optionId: 'proceed_once' },
          },
        };
        await releaseSecondStream.promise;
      },
    });
    sdkMocks.sessions.push(session);

    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;
    let requests: ReturnType<typeof useDaemonPendingPermissions> = [];
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      requests = useDaemonPendingPermissions();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 60_000,
      maxReconnectDelayMs: 60_000,
    });
    await vi.waitFor(() => {
      expect(requests).toHaveLength(1);
      expect(connection?.status).toBe('disconnected');
    });
    expect(eventAttempts).toBe(1);

    await act(async () => {
      await expect(
        actions!.submitPermission('permission-503', 'proceed_once', {
          '0': 'Option A',
        }),
      ).resolves.toBe(true);
    });

    // Immediately unblocked without waiting out the 60s reconnect backoff.
    expect(requests).toHaveLength(0);
    const permBlocksBeforeReconnect = blocks.filter(
      (b): b is Extract<DaemonTranscriptBlock, { kind: 'permission' }> =>
        b.kind === 'permission',
    );
    expect(permBlocksBeforeReconnect).toHaveLength(1);
    expect(permBlocksBeforeReconnect[0]).toMatchObject({
      requestId: 'permission-503',
      resolved: 'selected:proceed_once',
    });

    // Backoff was broken immediately so the second SSE attempt started right away.
    await secondStreamStarted.promise;
    await vi.waitFor(() => {
      const permBlocksAfterReconnect = blocks.filter(
        (b): b is Extract<DaemonTranscriptBlock, { kind: 'permission' }> =>
          b.kind === 'permission',
      );
      expect(permBlocksAfterReconnect).toHaveLength(1);
      expect(permBlocksAfterReconnect[0]).toMatchObject({
        requestId: 'permission-503',
        resolved: 'selected:proceed_once',
        eventId: 13,
      });
    });

    releaseSecondStream.resolve();
  });

  it('reconciles an accepted AskUserQuestion when an active SSE stream drops before delivering permission_resolved', async () => {
    const respondToSessionPermission = vi.fn(async () => true);
    const dropFirstStream = createDeferred<void>();
    let eventAttempts = 0;

    const session = createMockSession({
      respondToSessionPermission,
      events: async function* dropMidSubmit() {
        eventAttempts += 1;
        if (eventAttempts === 1) {
          yield {
            id: 20,
            v: 1,
            type: 'permission_request',
            data: {
              requestId: 'permission-race',
              sessionId: 'session-1',
              title: 'Ask user 1 question',
              options: [
                {
                  optionId: 'proceed_once',
                  name: 'Submit',
                  kind: 'allow_once',
                },
              ],
            },
          };
          await dropFirstStream.promise;
          throw new DaemonHttpError(
            503,
            { code: 'sse_connection_limit_exceeded' },
            'SSE connection limit reached',
          );
        }
        await new Promise<void>(() => {});
      },
    });
    sdkMocks.sessions.push(session);

    let actions: DaemonSessionActions | undefined;
    let requests: ReturnType<typeof useDaemonPendingPermissions> = [];

    function Harness() {
      actions = useDaemonActions();
      requests = useDaemonPendingPermissions();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 60_000,
      maxReconnectDelayMs: 60_000,
    });
    await vi.waitFor(() => expect(requests).toHaveLength(1));

    await act(async () => {
      await expect(
        actions!.submitPermission('permission-race', 'proceed_once', {
          '0': 'Yes',
        }),
      ).resolves.toBe(true);
    });

    // While the SSE stream is still alive, wait for the server's resolution event.
    expect(requests).toHaveLength(1);

    // Once the stream drops without delivering permission_resolved, reconcile locally.
    await act(async () => {
      dropFirstStream.resolve();
      await flushPromises();
    });
    await vi.waitFor(() => expect(requests).toHaveLength(0));
  });

  it('keeps a consensus partial-vote permission pending if SSE drops before quorum', async () => {
    const respondToSessionPermission = vi.fn(async () => true);
    const emitPartialVote = createDeferred<void>();
    const dropFirstStream = createDeferred<void>();
    let eventAttempts = 0;

    const session = createMockSession({
      respondToSessionPermission,
      events: async function* consensusPartialThenDrop() {
        eventAttempts += 1;
        if (eventAttempts === 1) {
          yield {
            id: 30,
            v: 1,
            type: 'permission_request',
            data: {
              requestId: 'permission-quorum',
              sessionId: 'session-1',
              title: 'Consensus approval',
              options: [
                {
                  optionId: 'proceed_once',
                  name: 'Allow',
                  kind: 'allow_once',
                },
              ],
            },
          };
          await emitPartialVote.promise;
          yield {
            id: 31,
            v: 1,
            type: 'permission_partial_vote',
            data: {
              requestId: 'permission-quorum',
              sessionId: 'session-1',
              votesReceived: 1,
              votesNeeded: 1,
              quorum: 2,
              optionTallies: { proceed_once: 1 },
            },
          };
          await dropFirstStream.promise;
          throw new DaemonHttpError(503, {}, 'Transient outage');
        }
        await new Promise<void>(() => {});
      },
    });
    sdkMocks.sessions.push(session);

    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;
    let requests: ReturnType<typeof useDaemonPendingPermissions> = [];

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      requests = useDaemonPendingPermissions();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 60_000,
      maxReconnectDelayMs: 60_000,
    });
    await vi.waitFor(() => expect(requests).toHaveLength(1));

    await act(async () => {
      await expect(
        actions!.submitPermission('permission-quorum', 'proceed_once'),
      ).resolves.toBe(true);
    });

    await act(async () => {
      emitPartialVote.resolve();
      await flushPromises();
    });
    await act(async () => {
      dropFirstStream.resolve();
      await flushPromises();
      await flushPromises();
    });
    expect(connection?.status).toBe('disconnected');

    // Quorum was not reached, so the permission must remain pending.
    expect(requests).toHaveLength(1);
  });

  it('unmounts AskUserQuestion and establishes the question intent when Submit succeeds during 503 SSE backoff', async () => {
    const respondToSessionPermission = vi.fn(async () => true);
    let eventAttempts = 0;

    const session = createMockSession({
      respondToSessionPermission,
      events: async function* saturatedSse() {
        eventAttempts += 1;
        if (eventAttempts === 1) {
          yield {
            id: 40,
            v: 1,
            type: 'permission_request',
            data: {
              requestId: 'ask-ui-503',
              sessionId: 'session-1',
              title: 'Ask user 1 question',
              toolCall: {
                toolCallId: 'tool-ui-503',
                rawInput: {
                  questions: [
                    {
                      header: 'Action',
                      question: 'Which option?',
                      options: [{ label: 'Option A' }, { label: 'Option B' }],
                    },
                  ],
                },
              },
              options: [
                {
                  optionId: 'allow-once',
                  name: 'Submit',
                  kind: 'allow_once',
                },
              ],
            },
          };
        }
        throw new DaemonHttpError(
          503,
          { code: 'sse_connection_limit_exceeded' },
          'SSE connection limit reached',
        );
      },
    });
    sdkMocks.sessions.push(session);

    let connection: DaemonConnectionState | undefined;
    let controller:
      | ReturnType<typeof useDaemonChatControllerFromState>
      | undefined;

    function QuestionUiHarness() {
      connection = useDaemonConnection();
      const actions = useDaemonActions();
      const blocks = useDaemonTranscriptBlocks();
      const transcriptHistory = useDaemonTranscriptHistory();
      const pending = extractPendingPermission(blocks);
      const pendingQuestions = pending
        ? [{ id: pending.id, request: pending }]
        : [];
      controller = useDaemonChatControllerFromState({
        connection,
        actions,
        transcriptHistory,
        messages: [],
        pendingApprovals: [],
        pendingQuestions,
        pendingSignature: pending ? `q:${pending.id}` : '',
      });
      const activeQuestion = controller.pendingQuestions[0];
      if (!activeQuestion) return null;
      return (
        <div data-testid="question-overlay">
          <AskUserQuestion
            request={activeQuestion.request}
            onError={vi.fn()}
            onConfirm={async (id, _optionId, answers) => {
              const res = await controller!.respondQuestion(
                id,
                Object.entries(answers ?? {}).map(([questionId, value]) => ({
                  questionId,
                  value,
                })),
              );
              return res.admission === 'accepted';
            }}
          />
        </div>
      );
    }

    await renderWithProvider(
      <I18nProvider>
        <QuestionUiHarness />
      </I18nProvider>,
      {
        autoConnect: true,
        reconnectDelayMs: 60_000,
        maxReconnectDelayMs: 60_000,
      },
    );

    await vi.waitFor(() => {
      expect(connection?.status).toBe('disconnected');
      expect(
        container!.querySelector('[data-testid="question-overlay"]'),
      ).not.toBeNull();
    });

    const buttons = Array.from(container!.querySelectorAll('button'));
    const submitBtn = buttons.find((btn) =>
      btn.textContent?.includes('Submit'),
    );
    expect(submitBtn).toBeDefined();
    expect(submitBtn!.disabled).toBe(false);

    await act(async () => {
      submitBtn!.click();
      await flushPromises();
      await flushPromises();
    });

    expect(respondToSessionPermission).toHaveBeenCalledWith('ask-ui-503', {
      outcome: { outcome: 'selected', optionId: 'allow-once' },
      answers: { '0': 'Option A' },
    });
    // Even though SSE retry still gets 503, the card unmounts cleanly instead
    // of freezing on "Submitting...", and the question intent settles.
    expect(
      container!.querySelector('[data-testid="question-overlay"]'),
    ).toBeNull();
    expect(
      controller?.operations.find(
        (op) => op.kind === 'question' && op.target.requestId === 'ask-ui-503',
      )?.state,
    ).toBe('established');
  });

  it('exposes workspace event signals from daemon session events', async () => {
    const session = createMockSession({
      events: async function* workspaceEvents() {
        yield {
          id: 21,
          v: 1,
          type: 'memory_changed',
          data: {
            scope: 'workspace',
            filePath: '/mock-workspace/QWEN.md',
            mode: 'append',
            bytesWritten: 12,
          },
        };
        yield {
          id: 22,
          v: 1,
          type: 'agent_changed',
          data: {
            change: 'updated',
            name: 'reviewer',
            level: 'project',
          },
        };
        yield {
          id: 23,
          v: 1,
          type: 'tool_toggled',
          data: {
            toolName: 'Bash',
            enabled: false,
          },
        };
        yield {
          id: 24,
          v: 1,
          type: 'settings_changed',
          data: {
            key: 'ui.theme',
            scope: 'workspace',
            value: 'Qwen Dark',
          },
        };
        yield {
          id: 25,
          v: 1,
          type: 'mcp_server_restarted',
          data: {
            serverName: 'chrome-devtools',
            durationMs: 42,
          },
        };
        yield {
          id: 26,
          v: 1,
          type: 'artifact_changed',
          data: {
            sessionId: 'session-1',
            change: {
              action: 'created',
              artifactId: 'artifact-1',
              artifact: {
                id: 'artifact-1',
                kind: 'html',
                storage: 'workspace',
                source: 'tool',
                status: 'available',
                title: 'Report',
                workspacePath: 'report.html',
                createdAt: '2026-07-09T00:00:00.000Z',
                updatedAt: '2026-07-09T00:00:00.000Z',
              },
            },
          },
        };
      },
    });
    sdkMocks.sessions.push(session);
    let signals: DaemonWorkspaceEventSignals | undefined;

    function Harness() {
      signals = useDaemonWorkspaceEventSignals();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });

    expect(signals).toMatchObject({
      memoryVersion: 1,
      agentsVersion: 1,
      toolsVersion: 1,
      settingsVersion: 1,
      mcpVersion: 1,
      artifactsVersion: 1,
      initVersion: 0,
      authVersion: 0,
    });
  });

  it.each(['standalone', 'live'] as const)(
    'only invalidates session artifacts from %s session events',
    async (kind) => {
      const sessionId = `${kind}-signals`;
      const workspaceCwd = `/private/${sessionId}`;
      sdkMocks.capabilities.mockResolvedValue({
        workspaceCwd: '/primary',
        features: ['standalone_sessions_v1', 'multi_workspace_sessions'],
        workspaces: [
          { id: 'primary', cwd: '/primary', primary: true, trusted: true },
          {
            id: 'live',
            cwd: workspaceCwd,
            kind: 'live',
            primary: false,
            trusted: true,
          },
        ],
      });
      sdkMocks.sessions.push(
        createMockSession({
          sessionId,
          workspaceCwd,
          ...(kind === 'standalone'
            ? {
                session: {
                  sessionId,
                  workspaceCwd,
                  sourceType: 'standalone',
                  context: { kind: 'standalone' as const },
                  workingDirectory: { state: 'ready' as const },
                },
              }
            : {}),
          events: async function* standaloneWorkspaceEvents() {
            yield {
              id: 21,
              v: 1,
              type: 'memory_changed',
              data: {
                scope: 'workspace',
                filePath: `${workspaceCwd}/QWEN.md`,
                mode: 'append',
                bytesWritten: 12,
              },
            } satisfies DaemonEvent;
            yield {
              id: 22,
              v: 1,
              type: 'settings_changed',
              data: {
                key: 'ui.theme',
                scope: 'workspace',
                value: 'Qwen Dark',
              },
            } satisfies DaemonEvent;
            yield {
              id: 23,
              v: 1,
              type: 'artifact_changed',
              data: {
                sessionId,
                change: {
                  action: 'created',
                  artifactId: 'artifact-1',
                  artifact: {
                    id: 'artifact-1',
                    kind: 'html',
                    storage: 'workspace',
                    source: 'tool',
                    status: 'available',
                    title: 'Report',
                    workspacePath: 'report.html',
                    createdAt: '2026-09-02T00:00:00.000Z',
                    updatedAt: '2026-09-02T00:00:00.000Z',
                  },
                },
              },
            } satisfies DaemonEvent;
          },
        }),
      );
      let signals: DaemonWorkspaceEventSignals | undefined;

      function Harness() {
        signals = useDaemonWorkspaceEventSignals();
        return null;
      }

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        sessionId,
        sessionContext: { kind },
      });
      await act(async () => flushPromises());

      expect(signals).toMatchObject({
        memoryVersion: 0,
        agentsVersion: 0,
        toolsVersion: 0,
        settingsVersion: 0,
        skillsVersion: 0,
        mcpVersion: 0,
        artifactsVersion: 1,
        initVersion: 0,
        authVersion: 0,
      });
    },
  );

  it('deduplicates skill toggle settings events from the generic settings signal', async () => {
    const mutation = {
      id: 'skill-toggle-1',
      kind: 'skill_toggle' as const,
      skills: [{ name: 'web-search', enabled: false }],
      activation: 'applied' as const,
      sessionsRefreshed: 1,
      sessionsFailed: 0,
    };
    const laterMutation = {
      id: 'skill-toggle-2',
      kind: 'skill_toggle' as const,
      skills: [{ name: 'review', enabled: false }],
      activation: 'partial' as const,
      sessionsRefreshed: 0,
      sessionsFailed: 1,
    };
    const session = createMockSession({
      events: async function* skillToggleEvents() {
        yield {
          id: 27,
          v: 1,
          type: 'settings_changed',
          data: {
            key: 'skills.disabled',
            scope: 'workspace',
            value: ['web-search'],
            mutation,
          },
        };
        yield {
          id: 28,
          v: 1,
          type: 'settings_changed',
          data: {
            key: 'skills.enabled',
            scope: 'workspace',
            value: undefined,
            mutation,
          },
        };
        yield {
          id: 29,
          v: 1,
          type: 'settings_changed',
          data: {
            key: 'ui.theme',
            scope: 'workspace',
            value: 'Qwen Dark',
          },
        };
        yield {
          id: 30,
          v: 1,
          type: 'settings_changed',
          data: {
            key: 'skills.disabled',
            scope: 'workspace',
            value: ['web-search', 'review'],
            mutation: laterMutation,
          },
        };
      },
    });
    sdkMocks.sessions.push(session);
    let signals: DaemonWorkspaceEventSignals | undefined;

    function Harness() {
      signals = useDaemonWorkspaceEventSignals();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });

    expect(signals).toMatchObject({
      settingsVersion: 1,
      skillsVersion: 2,
      lastSkillMutation: laterMutation,
      skillMutationsByCwd: {
        '/mock-workspace': [mutation, laterMutation],
      },
    });
  });

  it('retains every distinct skill mutation from one replay batch', async () => {
    const partialMutation = {
      id: 'replay-skill-toggle-1',
      kind: 'skill_toggle' as const,
      skills: [{ name: 'web-search', enabled: false }],
      activation: 'partial' as const,
      sessionsRefreshed: 0,
      sessionsFailed: 1,
    };
    const appliedMutation = {
      id: 'replay-skill-toggle-2',
      kind: 'skill_toggle' as const,
      skills: [{ name: 'review', enabled: false }],
      activation: 'applied' as const,
      sessionsRefreshed: 1,
      sessionsFailed: 0,
    };
    const session = createMockSession({
      replaySnapshot: {
        compactedReplay: [
          {
            id: 27,
            v: 1,
            type: 'settings_changed',
            data: {
              key: 'skills.disabled',
              scope: 'workspace',
              value: ['web-search'],
              mutation: partialMutation,
            },
          },
          {
            id: 28,
            v: 1,
            type: 'settings_changed',
            data: {
              key: 'skills.disabled',
              scope: 'workspace',
              value: ['web-search', 'review'],
              mutation: appliedMutation,
            },
          },
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    let signals: DaemonWorkspaceEventSignals | undefined;

    function Harness() {
      signals = useDaemonWorkspaceEventSignals();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });

    expect(signals).toMatchObject({
      skillsVersion: 2,
      lastSkillMutation: appliedMutation,
      skillMutationsByCwd: {
        '/mock-workspace': [partialMutation, appliedMutation],
      },
    });
  });

  it('logs settings reloads without inserting daemon debug blocks', async () => {
    const debug = vi
      .spyOn(console, 'debug')
      .mockImplementation(() => undefined);
    const session = createMockSession({
      events: async function* settingsReloadEvents() {
        yield {
          id: 31,
          v: 1,
          type: 'settings_reloaded',
          data: {
            env: { updatedKeys: ['OPENAI_API_KEY'], removedKeys: [] },
            changedKeys: ['env', 'hooks'],
            childReloaded: true,
            sessionsRefreshed: ['session-1'],
            sessionsSkipped: [],
          },
        };
      },
    });
    sdkMocks.sessions.push(session);
    let signals: DaemonWorkspaceEventSignals | undefined;
    let blocks: readonly DaemonTranscriptBlock[] | undefined;

    function Harness() {
      signals = useDaemonWorkspaceEventSignals();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });

    expect(signals?.settingsVersion).toBe(1);
    expect(blocks).not.toContainEqual(
      expect.objectContaining({
        kind: 'debug',
        text: expect.stringContaining(
          'settings_reloaded (unrecognized daemon event)',
        ) as string,
      }),
    );
    expect(debug).toHaveBeenCalledWith(
      '[DaemonSessionProvider] settings reloaded:',
      expect.objectContaining({
        childReloaded: true,
        changedKeys: ['env', 'hooks'],
        env: { updatedKeys: ['OPENAI_API_KEY'], removedKeys: [] },
        sessionsRefreshed: ['session-1'],
        sessionsSkipped: [],
      }),
    );
    debug.mockRestore();
  });

  it('treats prompt abort during cancel as cancellation and keeps busy until cancel completes', async () => {
    const cancel = createDeferred<void>();
    const assistantChunk = createDeferred<void>();
    const secondTurnComplete = createDeferred<void>();
    let submitPromptCalls = 0;
    const session = createMockSession({
      submitPrompt: vi.fn((_req: unknown, signal?: AbortSignal) => {
        submitPromptCalls += 1;
        if (submitPromptCalls > 1) {
          return Promise.resolve({ promptId: 'prompt-2', lastEventId: 11 });
        }
        return new Promise<NonBlockingPromptAccepted>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(createAbortError()), {
            once: true,
          });
        });
      }),
      cancel: vi.fn(() => cancel.promise),
      events: async function* assistantThenIdleEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        await assistantChunk.promise;
        yield {
          id: 10,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'streaming' },
            },
          },
        };
        await Promise.race([
          secondTurnComplete.promise,
          new Promise<void>((resolve) =>
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          ),
        ]);
        if (opts.signal?.aborted) return;
        yield {
          v: 1,
          id: 12,
          type: 'turn_complete',
          timestamp: '2025-01-01T00:00:00.000Z',
          sessionId: 'session-1',
          data: { promptId: 'prompt-2', stopReason: 'end_turn' },
        };
      },
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonUiSessionActions | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      actions = useDaemonActions();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    const providerActions = requireActions(actions);

    let promptResult: Promise<unknown> | undefined;
    let cancelResult: Promise<void> | undefined;
    await act(async () => {
      promptResult = providerActions.sendPrompt('cancel me');
      await flushPromises();
      assistantChunk.resolve();
      await flushPromises();
      await flushTranscriptDispatch();
    });
    expect(blocks).toMatchObject([
      { kind: 'user', text: 'cancel me' },
      { kind: 'assistant', text: 'streaming', streaming: true },
    ]);

    await act(async () => {
      cancelResult = providerActions.cancel();
      await flushPromises();
    });

    const cancelledPrompt = promptResult;
    if (!cancelledPrompt) throw new Error('prompt was not started');
    await expect(cancelledPrompt).resolves.toEqual({
      stopReason: 'cancelled',
    });
    await act(async () => {
      await expect(providerActions.sendPrompt('blocked')).rejects.toThrow(
        'A prompt is already in progress',
      );
    });

    cancel.resolve();
    const pendingCancel = cancelResult;
    if (!pendingCancel) throw new Error('cancel was not started');
    await act(async () => {
      await pendingCancel;
    });
    expect(session.cancel).toHaveBeenCalledTimes(1);
    expect(blocks[0]).toMatchObject({ kind: 'user', text: 'cancel me' });
    expect(blocks[1]).toMatchObject({
      kind: 'assistant',
      text: 'streaming',
      streaming: false,
    });
    await act(async () => {
      const afterCancelPrompt = providerActions.sendPrompt('after cancel');
      await flushPromises();
      secondTurnComplete.resolve();
      await expect(afterCancelPrompt).resolves.toEqual({
        stopReason: 'end_turn',
      });
    });
    expect(session.submitPrompt).toHaveBeenCalledTimes(2);
    expect(
      blocks.some(
        (block) => block.kind === 'error' && block.text.includes('AbortError'),
      ),
    ).toBe(false);
  });

  it('ends assistant streaming when prompt fails with a non-abort error', async () => {
    const prompt = createDeferred<NonBlockingPromptAccepted>();
    const assistantChunk = createDeferred<void>();
    const session = createMockSession({
      submitPrompt: vi.fn(() => prompt.promise),
      events: async function* assistantThenIdleEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        await assistantChunk.promise;
        yield {
          id: 11,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'partial' },
            },
          },
        };
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
      },
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonUiSessionActions | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let notices: readonly DaemonSessionNotice[] = [];

    function Harness() {
      actions = useDaemonActions();
      blocks = useDaemonTranscriptBlocks();
      notices = useDaemonSessionNotices().notices;
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    const providerActions = requireActions(actions);

    let promptResult: Promise<unknown> | undefined;
    await act(async () => {
      promptResult = providerActions.sendPrompt('fail later');
      await flushPromises();
      assistantChunk.resolve();
      await flushPromises();
      await flushTranscriptDispatch();
    });
    expect(blocks).toMatchObject([
      { kind: 'user', text: 'fail later' },
      { kind: 'assistant', text: 'partial', streaming: true },
    ]);

    prompt.reject(new Error('network down'));
    const failedPrompt = promptResult;
    if (!failedPrompt) throw new Error('prompt was not started');
    await act(async () => {
      await expect(failedPrompt).rejects.toThrow('network down');
    });

    expect(blocks).toMatchObject([
      { kind: 'user', text: 'fail later' },
      { kind: 'assistant', text: 'partial', streaming: false },
    ]);
    expect(notices).toMatchObject([
      {
        category: 'user_action',
        operation: 'send_prompt',
        message: 'Prompt failed: network down',
      },
    ]);
  });

  it('coalesces a burst of streamed chunks into one complete ordered transcript', async () => {
    // A burst of buffered SSE events — e.g. the stream catching up after the
    // tab was hidden — must drain into a complete, correctly-ordered
    // transcript even though transcript dispatch is batched onto a macrotask.
    // Regression guard for the batched-dispatch path losing or reordering
    // events.
    const CHUNK_COUNT = 100;
    const burstDrained = createDeferred<void>();
    // Spy on the store factory to record how many events each dispatch
    // receives. Batched dispatch must hand the whole burst to a single reducer
    // pass; a regression to per-event dispatch would surface as many
    // single-event dispatches and fail the batch-size assertion below.
    const sdk = await import('@qwen-code/sdk/daemon');
    const realCreateStore = sdk.createDaemonTranscriptStore;
    const dispatchBatchSizes: number[] = [];
    const createStoreSpy = vi
      .spyOn(sdk, 'createDaemonTranscriptStore')
      .mockImplementation((seed) => {
        const store = realCreateStore(seed);
        const realDispatch = store.dispatch.bind(store);
        store.dispatch = (event) => {
          dispatchBatchSizes.push(Array.isArray(event) ? event.length : 1);
          return realDispatch(event);
        };
        return store;
      });
    const session = createMockSession({
      events: async function* burstEvents(opts: { signal?: AbortSignal } = {}) {
        for (let i = 0; i < CHUNK_COUNT; i += 1) {
          yield {
            id: i + 1,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: `chunk-${i} ` },
              },
            },
          };
        }
        burstDrained.resolve();
        // Stay alive so the consumer loop does not end (which would flush
        // synchronously) — exercise the batched macrotask flush instead.
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];
    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await burstDrained.promise;
      await flushPromises();
      await flushTranscriptDispatch();
    });

    const assistant = blocks.find((block) => block.kind === 'assistant');
    const text = (assistant as { text?: string } | undefined)?.text ?? '';
    // No chunk lost, and all in order.
    let lastIndex = -1;
    for (let i = 0; i < CHUNK_COUNT; i += 1) {
      const idx = text.indexOf(`chunk-${i} `);
      expect(idx).toBeGreaterThan(lastIndex);
      lastIndex = idx;
    }
    // The whole burst reached the store in a single dispatch — the coalescing
    // property this fix exists to provide. `toContain` alone would still pass
    // if a regression also emitted redundant per-event dispatches; pin that the
    // burst is the only dispatch (one reducer pass, nothing duplicated).
    expect(dispatchBatchSizes).toEqual([CHUNK_COUNT]);
    createStoreSpy.mockRestore();
  });

  it('coalesces streamed chunks arriving within the dispatch window', async () => {
    vi.useFakeTimers();
    const sdk = await import('@qwen-code/sdk/daemon');
    const realCreateStore = sdk.createDaemonTranscriptStore;
    const dispatchBatchSizes: number[] = [];
    const createStoreSpy = vi
      .spyOn(sdk, 'createDaemonTranscriptStore')
      .mockImplementation((seed) => {
        const store = realCreateStore(seed);
        const realDispatch = store.dispatch.bind(store);
        store.dispatch = (event) => {
          dispatchBatchSizes.push(Array.isArray(event) ? event.length : 1);
          return realDispatch(event);
        };
        return store;
      });
    try {
      const firstQueued = createDeferred<void>();
      const secondQueued = createDeferred<void>();
      const event = (id: number, text: string): DaemonEvent => ({
        id,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text },
          },
        },
      });
      const session = createMockSession({
        events: async function* spacedEvents(
          opts: { signal?: AbortSignal } = {},
        ) {
          yield event(1, 'first ');
          firstQueued.resolve();
          await new Promise((resolve) => setTimeout(resolve, 5));
          yield event(2, 'second');
          secondQueued.resolve();
          await new Promise<void>((resolve) => {
            if (opts.signal?.aborted) {
              resolve();
              return;
            }
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
        },
      });
      sdkMocks.sessions.push(session);

      await renderWithProvider(null, { autoConnect: true });
      await act(async () => {
        await firstQueued.promise;
        await flushPromises();
        await vi.advanceTimersByTimeAsync(5);
        await secondQueued.promise;
        await flushPromises();
      });
      expect(dispatchBatchSizes).toEqual([]);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(11);
        await flushPromises();
      });
      expect(dispatchBatchSizes).toEqual([2]);
    } finally {
      createStoreSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('flushes buffered transcript events on unmount instead of dropping them', async () => {
    // The SSE client advances lastSeenEventId as each event is yielded, before
    // the batched dispatch runs. If teardown dropped the pending buffer, a
    // same-session incremental resume would skip those events. The cleanup must
    // flush, not drop — assert a still-buffered event lands in the store on
    // unmount. Fake timers keep the batched macrotask flush from racing the
    // pre-unmount assertion (otherwise the setTimeout(0) sometimes fires first).
    vi.useFakeTimers();
    try {
      const eventBuffered = createDeferred<void>();
      const session = createMockSession({
        events: async function* oneChunkThenIdle(
          opts: { signal?: AbortSignal } = {},
        ) {
          yield {
            id: 1,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'buffered-chunk' },
              },
            },
          };
          eventBuffered.resolve();
          // Stay alive so the event sits in the pending buffer (no loop-end
          // flush) until the test unmounts the provider.
          await new Promise<void>((resolve) => {
            if (opts.signal?.aborted) {
              resolve();
              return;
            }
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
        },
      });
      sdkMocks.sessions.push(session);
      let store: DaemonTranscriptStore | undefined;
      function Harness() {
        store = useDaemonTranscriptStore();
        return null;
      }

      await renderWithProvider(<Harness />, { autoConnect: true });
      await act(async () => {
        await eventBuffered.promise;
        await flushPromises();
      });

      expect(store).toBeDefined();
      // The macrotask flush has not run (timer not advanced), so the event is
      // still only in the pending buffer.
      expect(
        store?.getSnapshot().blocks.some((block) => block.kind === 'assistant'),
      ).toBe(false);

      await act(async () => {
        root?.unmount();
        root = null;
      });

      // Unmount flushed the buffered event into the store rather than dropping
      // it. flushTranscriptSync runs synchronously, independent of timers.
      const assistant = store
        ?.getSnapshot()
        .blocks.find((block) => block.kind === 'assistant') as
        | { text?: string }
        | undefined;
      expect(assistant?.text ?? '').toContain('buffered-chunk');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps an observer assistant burst in one block when a debug event interleaves', async () => {
    // Regression for the batched-dispatch debug guard (ytahdn, PR #7012 review).
    // In observer mode a `debug` event (an unrecognized daemon event)
    // interleaved between two assistant chunks must be filtered so the chunks
    // stay in ONE assistant block. Batching leaves the first chunk in the
    // pending buffer (not yet committed to the store), so the guard must flush
    // before reading `activeAssistantBlockId` — otherwise the debug event is
    // not filtered and splits the assistant block.
    const burstDrained = createDeferred<void>();
    const session = createMockSession({
      events: async function* observerDebugBurst(
        opts: { signal?: AbortSignal } = {},
      ) {
        yield {
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'first ' },
            },
          },
        };
        // An unrecognized daemon event normalizes to a `debug` UI event.
        yield {
          id: 2,
          v: 1,
          type: 'mystery_unrecognized_event',
          data: {
            note: 'should be filtered while an assistant block is active',
          },
        };
        yield {
          id: 3,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'second' },
            },
          },
        };
        burstDrained.resolve();
        // Stay alive so the burst rides the batched macrotask flush rather than
        // a synchronous loop-end flush.
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let diagnostics: readonly DaemonUnrecognizedDiagnostic[] = [];
    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      diagnostics = useDaemonTranscriptState().unrecognizedDiagnostics;
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await burstDrained.promise;
      await flushPromises();
      await flushTranscriptDispatch();
    });

    // One assistant block with both chunks merged, and no debug block splitting
    // it. Without the flush-before-guard fix this is
    // `[assistant("first "), debug, assistant("second")]`.
    const assistantBlocks = blocks.filter((b) => b.kind === 'assistant');
    expect(assistantBlocks).toHaveLength(1);
    expect((assistantBlocks[0] as { text?: string }).text).toBe('first second');
    expect(blocks.some((b) => b.kind === 'debug')).toBe(false);
    // The narrowed guard (#8823 review) lets `unrecognized_*` debug events
    // through to the reducer: they route onto the sidechannel instead of
    // `blocks[]`, so they cannot split the burst and must not be dropped
    // before dispatch.
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toEqual(
      expect.objectContaining({ debugReason: 'unrecognized_event' }),
    );
  });

  it('keeps the burst in one block when a malformed_payload debug event interleaves', async () => {
    // Sibling of the test above for the stimulus that STILL takes the block
    // path: unrecognized_* diagnostics now route to the sidechannel without
    // `clearActiveText`, so they can no longer discriminate the
    // flush-before-guard fix (#7012) — deleting the guard leaves that test
    // green. `malformed_payload` still appends a status block (with
    // `clearActiveText`), so this interleaved frame splits the assistant
    // burst unless the guard flushes first (#8823 review).
    const burstDrained = createDeferred<void>();
    const session = createMockSession({
      events: async function* observerMalformedBurst(
        opts: { signal?: AbortSignal } = {},
      ) {
        yield {
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'first ' },
            },
          },
        };
        // An unusable session_update discriminator normalizes to a `debug`
        // UI event with `debugReason: 'malformed_payload'`.
        yield {
          id: 2,
          v: 1,
          type: 'session_update',
          data: { update: { sessionUpdate: 42 } },
        };
        yield {
          id: 3,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'second' },
            },
          },
        };
        burstDrained.resolve();
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];
    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await burstDrained.promise;
      await flushPromises();
      await flushTranscriptDispatch();
    });

    const assistantBlocks = blocks.filter((b) => b.kind === 'assistant');
    expect(assistantBlocks).toHaveLength(1);
    expect((assistantBlocks[0] as { text?: string }).text).toBe('first second');
  });

  it('does not insert abort errors from shell commands into the transcript', async () => {
    const session = createMockSession({
      events: createIdleEvents(),
      shellCommand: vi.fn(async () => {
        throw createAbortError();
      }),
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      actions = useDaemonActions();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });

    await act(async () => {
      await expect(
        requireActions(actions).sendShellCommand('echo ok'),
      ).rejects.toMatchObject({ name: 'AbortError' });
    });
    expect(blocks.some((block) => block.kind === 'error')).toBe(false);
  });

  it('keeps cancellation turn errors in the transcript', async () => {
    const session = createMockSession({
      events: async function* cancellationTurnErrorEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        yield {
          id: 11,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'working' },
            },
          },
        };
        yield {
          id: 12,
          v: 1,
          type: 'turn_error',
          data: {
            promptId: 'prompt-1',
            message: 'Request was aborted.',
          },
        };
        if (opts.signal?.aborted) return;
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });

    expect(blocks).toEqual([
      expect.objectContaining({
        kind: 'assistant',
        text: 'working',
        streaming: false,
      }),
      expect.objectContaining({
        kind: 'error',
        text: 'Request was aborted.',
        source: 'turn_error',
      }),
    ]);
  });

  it('exposes prompt cancellation events as transcript blocks', async () => {
    const session = createMockSession({
      events: async function* promptCancelledEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        yield {
          id: 11,
          v: 1,
          type: 'prompt_cancelled',
          data: {
            sessionId: 'session-1',
            reason: 'user_cancel',
          },
        };
        if (opts.signal?.aborted) return;
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });

    expect(blocks).toMatchObject([
      {
        kind: 'prompt_cancelled',
        reason: 'user_cancel',
      },
    ]);
  });

  it('updates the cancellation marker from the terminal event', async () => {
    sdkMocks.sessions.push(
      createMockSession({
        async *events() {
          yield {
            id: 11,
            v: 1,
            type: 'prompt_cancelled',
            promptId: 'p1',
            data: { sessionId: 'session-1' },
          };
          yield {
            id: 12,
            v: 1,
            type: 'turn_complete',
            promptId: 'p1',
            data: {
              sessionId: 'session-1',
              promptId: 'p1',
              stopReason: 'cancelled',
              promptCancelled: { elapsedMs: 10999, cancelledAt: 12000 },
            },
          };
        },
      }),
    );
    let blocks: readonly DaemonTranscriptBlock[] = [];
    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });
    expect(blocks).toEqual([
      expect.objectContaining({
        kind: 'prompt_cancelled',
        promptId: 'p1',
        elapsedMs: 10999,
        serverTimestamp: 12000,
      }),
    ]);
  });

  it('keeps forward-failed prompt cancellations out of blocks', async () => {
    const session = createMockSession({
      events: async function* forwardFailedPromptCancelledEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        yield {
          id: 11,
          v: 1,
          type: 'prompt_cancelled',
          data: {
            sessionId: 'session-1',
            reason: 'forward_failed',
          },
        };
        yield {
          id: 12,
          v: 1,
          type: 'turn_error',
          data: {
            sessionId: 'session-1',
            message: '无效的api key',
            code: '-32603',
          },
        };
        if (opts.signal?.aborted) return;
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });

    expect(blocks).toEqual([
      expect.objectContaining({
        kind: 'error',
        text: '无效的api key',
        source: 'turn_error',
      }),
    ]);
  });

  it('exposes catchingUp on resume and clears it on replay_complete', async () => {
    // Resume subscriptions (session carries a Last-Event-ID) get a
    // deterministic catch-up indicator: `catchingUp` arms on connect and
    // clears when the daemon's `replay_complete` sentinel arrives.
    const replayDrained = createDeferred<void>();
    const session = createMockSession({
      lastEventId: 5,
      events: async function* resumeThenIdle(
        opts: { signal?: AbortSignal } = {},
      ) {
        // First a replayed history frame, then the sentinel, then idle.
        yield {
          id: 6,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'replayed' },
            },
          },
        };
        yield {
          v: 1,
          type: 'replay_complete',
          data: { replayedCount: 1, lastReplayedEventId: 6 },
        };
        replayDrained.resolve();
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
      },
    });
    sdkMocks.sessions.push(session);

    const states: DaemonConnectionState[] = [];
    function Harness() {
      const connection = useDaemonConnection();
      states.push(connection);
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await replayDrained.promise;
      await flushPromises();
    });

    // While catching up we surface catchingUp:true; after replay_complete
    // it clears to a plain connected state.
    expect(states.some((s) => s.status === 'connected' && s.catchingUp)).toBe(
      true,
    );
    const last = states[states.length - 1];
    expect(last?.status).toBe('connected');
    expect(last?.catchingUp).toBeFalsy();
  });

  it('does not re-arm catchingUp after injecting replay for a resumed session', async () => {
    const session = createMockSession({
      lastEventId: 5,
      replaySnapshot: createTextReplaySnapshot('replayed transcript'),
      events: createIdleEvents(),
    });
    sdkMocks.sessions.push(session);

    const states: DaemonConnectionState[] = [];
    let blocks: readonly DaemonTranscriptBlock[] = [];
    function Harness() {
      const connection = useDaemonConnection();
      states.push(connection);
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });

    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'replayed transcript' },
    ]);
    expect(states.every((s) => !s.catchingUp)).toBe(true);
    expect(states[states.length - 1]).toMatchObject({
      status: 'connected',
      sessionId: 'session-1',
      catchingUp: undefined,
    });
  });

  it('never sets catchingUp on a fresh subscription (no Last-Event-ID)', async () => {
    // A first-time attach has no resume cursor → the daemon emits no
    // replay_complete → arming catchingUp would stick forever. The Provider
    // only arms it when session.lastEventId is defined.
    const session = createMockSession({
      lastEventId: undefined, // fresh subscribe, live tail
      events: createIdleEvents(),
    });
    sdkMocks.sessions.push(session);

    const states: DaemonConnectionState[] = [];
    function Harness() {
      states.push(useDaemonConnection());
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });

    expect(states.some((s) => s.status === 'connected')).toBe(true);
    expect(states.every((s) => !s.catchingUp)).toBe(true);
  });

  it('commits the load-embedded artifact snapshot before the replay injects', async () => {
    // The initial autoConnect session has an empty transcript; the load target
    // carries the embedded snapshot plus a replay that must NOT be injected at
    // the early commit. Ordering is the assertion: a test that only checks the
    // settled connection state passes with the flushSync removed.
    sdkMocks.sessions.push(
      createMockSession({ sessionId: 'session-1', events: createIdleEvents() }),
      createMockSession({
        sessionId: 'session-2',
        restoredArtifacts: [
          {
            id: 'a1',
            kind: 'link',
            storage: 'external_url',
            source: 'client',
            status: 'available',
            title: 'Early artifact',
            url: 'https://example.com/early',
            retention: 'restorable',
            clientRetained: true,
            createdAt: '2026-09-07T00:00:00.000Z',
            updatedAt: '2026-09-07T00:00:00.000Z',
          },
        ],
        replaySnapshot: createTextReplaySnapshot('replayed transcript'),
        events: createIdleEvents(),
      }),
    );
    const frames: Array<{
      connection: DaemonConnectionState;
      blocks: readonly DaemonTranscriptBlock[];
    }> = [];
    let actions: DaemonSessionActions | undefined;
    function Harness() {
      const connection = useDaemonConnection();
      const blocks = useDaemonTranscriptBlocks();
      frames.push({ connection, blocks });
      actions = useDaemonActions();
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await requireActions(actions).loadSession('session-2', {
        workspaceCwd: '/mock-workspace',
        artifactCountHint: 7,
      });
      await flushPromises();
    });

    // The click-time hint rides the optimistic switch, keyed to the target.
    const hinted = frames.find(
      (frame) => frame.connection.artifactCountHint !== undefined,
    );
    expect(hinted?.connection.artifactCountHint).toBe(7);
    expect(hinted?.connection.artifactCountHintSessionId).toBe('session-2');

    const early = frames.find(
      (frame) => frame.connection.restoredArtifacts !== undefined,
    );
    expect(early).toBeTruthy();
    expect(early!.connection.sessionId).toBe('session-2');
    expect(early!.connection.restoredArtifactsSessionId).toBe('session-2');
    // Authoritative data landed: the early commit retires the hint.
    expect(early!.connection.artifactCountHint).toBeUndefined();
    expect(early!.connection.artifactCountHintSessionId).toBeUndefined();
    // The replay has not injected yet at the early commit.
    expect(
      early!.blocks.some(
        (block) =>
          block.kind === 'assistant' && block.text === 'replayed transcript',
      ),
    ).toBe(false);
    // …and it injects afterwards.
    expect(frames[frames.length - 1]!.blocks).toMatchObject([
      { kind: 'assistant', text: 'replayed transcript' },
    ]);
    expect(
      frames[frames.length - 1]!.connection.artifactCountHint,
    ).toBeUndefined();
  });

  it('does not early-commit the artifact key when the restore has no artifacts', async () => {
    sdkMocks.sessions.push(
      createMockSession({ sessionId: 'session-1', events: createIdleEvents() }),
      createMockSession({
        sessionId: 'session-2',
        replaySnapshot: createTextReplaySnapshot('replayed transcript'),
        events: createIdleEvents(),
      }),
    );
    const frames: Array<{
      connection: DaemonConnectionState;
      blocks: readonly DaemonTranscriptBlock[];
    }> = [];
    let actions: DaemonSessionActions | undefined;
    function Harness() {
      const connection = useDaemonConnection();
      const blocks = useDaemonTranscriptBlocks();
      frames.push({ connection, blocks });
      actions = useDaemonActions();
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await requireActions(actions).loadSession('session-2', {
        workspaceCwd: '/mock-workspace',
        artifactCountHint: 7,
      });
      await flushPromises();
    });

    // With no embedded snapshot the early commit must not run: no recorded
    // connection state ever carries restoredArtifacts.
    expect(
      frames.every((frame) => frame.connection.restoredArtifacts === undefined),
    ).toBe(true);
    // The hint bridges the whole load window when no early commit runs, and
    // the attach retires it once the session is bound.
    expect(
      frames.some(
        (frame) =>
          frame.connection.sessionId === 'session-2' &&
          frame.connection.artifactCountHint === 7,
      ),
    ).toBe(true);
    expect(
      frames[frames.length - 1]!.connection.artifactCountHint,
    ).toBeUndefined();
    expect(
      frames[frames.length - 1]!.connection.artifactCountHintSessionId,
    ).toBeUndefined();
    expect(frames[frames.length - 1]!.blocks).toMatchObject([
      { kind: 'assistant', text: 'replayed transcript' },
    ]);
    // Ordering, not field absence: the attach update legitimately sets the key
    // alongside an undefined snapshot, but only AFTER the replay injects. With
    // the guard relaxed to `true`, flushSync would commit sessionId + key for
    // session-2 in its own synchronous render before the store is reset, i.e.
    // a frame carrying both before the replayed transcript appears.
    const replayIdx = frames.findIndex((frame) =>
      frame.blocks.some(
        (block) =>
          block.kind === 'assistant' && block.text === 'replayed transcript',
      ),
    );
    expect(replayIdx).toBeGreaterThan(-1);
    expect(
      frames
        .slice(0, replayIdx)
        .some(
          (frame) =>
            frame.connection.sessionId === 'session-2' &&
            frame.connection.restoredArtifactsSessionId === 'session-2',
        ),
    ).toBe(false);
  });

  it('clears prompt state and transcript when reconnect attaches a different session', async () => {
    const firstEvents = createClosableEvents();
    const firstSession = createMockSession({
      sessionId: 'session-a',
      submitPrompt: vi.fn(
        (_req: unknown, signal?: AbortSignal) =>
          new Promise<NonBlockingPromptAccepted>((_resolve, reject) => {
            signal?.addEventListener(
              'abort',
              () => reject(createAbortError()),
              { once: true },
            );
          }),
      ),
      events: async function* missingSessionEvents() {
        await firstEvents.closed.promise;
        yield* [];
        throw Object.assign(new Error('missing session'), { status: 404 });
      },
    });
    const secondTurnComplete = createDeferred<void>();
    const secondSession = createMockSession({
      sessionId: 'session-b',
      submitPrompt: vi.fn(async () => ({
        promptId: 'prompt-1',
        lastEventId: 10,
      })),
      events: createTurnCompleteEvents(secondTurnComplete),
    });
    sdkMocks.sessions.push(firstSession, secondSession);
    let actions: DaemonUiSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    const providerActions = requireActions(actions);

    let promptResult: Promise<unknown> | undefined;
    await act(async () => {
      promptResult = providerActions.sendPrompt('old prompt');
      await flushPromises();
    });
    expect(blocks).toMatchObject([{ kind: 'user', text: 'old prompt' }]);

    firstEvents.close();
    await act(async () => {
      await wait(20);
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'disconnected',
      error: 'missing session',
    });
    expect(connection?.missingSession).not.toBe(true);
    expect(connection?.sessionId).toBeUndefined();
    const abortedPrompt = promptResult;
    if (!abortedPrompt) throw new Error('prompt was not started');
    await expect(abortedPrompt).resolves.toEqual({ stopReason: 'cancelled' });

    await act(async () => {
      await expect(providerActions.sendPrompt('new prompt')).rejects.toThrow(
        'Daemon session is not connected',
      );
    });
    expect(secondSession.submitPrompt).not.toHaveBeenCalled();
  });

  it('reuses the same session client after a normal SSE stream end', async () => {
    const events = vi.fn(async function* reusableEvents(
      opts: { signal?: AbortSignal } = {},
    ) {
      if (events.mock.calls.length === 1) {
        const event: DaemonEvent = {
          id: 5,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'hello' },
            },
          },
        };
        yield event;
        return;
      }
      await new Promise<void>((resolve) => {
        if (opts.signal?.aborted) {
          resolve();
          return;
        }
        opts.signal?.addEventListener('abort', () => resolve(), {
          once: true,
        });
      });
      yield* [];
    });
    const session = createMockSession({ events });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await wait(5);
      await flushPromises();
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
    expect(events).toHaveBeenCalledTimes(2);
    expect(events.mock.calls[1]?.[0]).toMatchObject({
      sseConnectReason: 'stream_end',
    });
    expect(connection?.error).toBeUndefined();
    expect(blocks).toMatchObject([{ kind: 'assistant', text: 'hello' }]);
  });

  it('requests summary live and compacted replay for summary transcript mode', async () => {
    sdkMocks.sessions.push(createMockSession());

    await renderWithProvider(null, {
      autoConnect: true,
      subagentTranscriptMode: 'summary',
    });
    await act(async () => {
      await flushPromises();
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      expect.objectContaining({
        liveReplayMode: 'summary',
        compactedReplayMode: 'summary',
      }),
      expect.any(String),
    );
  });

  it('does not inject replay snapshot again after a normal SSE stream end', async () => {
    const events = vi.fn(async function* replayThenReusableEvents(
      opts: { signal?: AbortSignal } = {},
    ) {
      if (events.mock.calls.length === 1) {
        return;
      }
      await new Promise<void>((resolve) => {
        if (opts.signal?.aborted) {
          resolve();
          return;
        }
        opts.signal?.addEventListener('abort', () => resolve(), {
          once: true,
        });
      });
      yield* [];
    });
    const session = createMockSession({
      replaySnapshot: {
        compactedReplay: [
          {
            id: 1,
            v: 1,
            type: 'session_update',
            originatorClientId: 'client-1',
            data: {
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'replayed prompt' },
              },
            },
          },
          {
            id: 2,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'replayed answer' },
              },
            },
          },
          {
            id: 3,
            v: 1,
            type: 'turn_complete',
            data: { stopReason: 'end_turn' },
          },
        ],
        liveJournal: [],
      },
      events,
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await wait(5);
      await flushPromises();
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
    expect(events).toHaveBeenCalledTimes(2);
    expect(blocks.filter((block) => block.kind === 'user')).toHaveLength(1);
    expect(blocks.filter((block) => block.kind === 'assistant')).toHaveLength(
      1,
    );
    expect(blocks).toMatchObject([
      { kind: 'user', text: 'replayed prompt' },
      { kind: 'assistant', text: 'replayed answer', streaming: false },
    ]);
  });

  it('injects replay snapshot on initial session load', async () => {
    const sdk = await import('@qwen-code/sdk/daemon');
    const realCreateStore = sdk.createDaemonTranscriptStore;
    const replayDispatchBatchSizes: number[] = [];
    // The first store created is the provider's main store; every later
    // store in this flow is the replay rebuild store (replay now rebuilds
    // under the same maxBlocks cap, so the seed no longer identifies it).
    let createStoreCalls = 0;
    const createStoreSpy = vi
      .spyOn(sdk, 'createDaemonTranscriptStore')
      .mockImplementation((seed) => {
        const store = realCreateStore(seed);
        createStoreCalls += 1;
        if (createStoreCalls > 1) {
          const realDispatch = store.dispatch.bind(store);
          store.dispatch = (event) => {
            replayDispatchBatchSizes.push(
              Array.isArray(event) ? event.length : 1,
            );
            return realDispatch(event);
          };
        }
        return store;
      });
    const session = createMockSession({
      replaySnapshot: {
        compactedReplay: [
          {
            id: 1,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'initial replay' },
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
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'initial replay', streaming: false },
    ]);
    expect(replayDispatchBatchSizes).toEqual([2]);
    createStoreSpy.mockRestore();
  });

  it.each([
    [undefined, false],
    ['future_scope', true],
  ] as const)(
    'uses bounded replay truncation for pagination without hiding scope %s incorrectly',
    async (scope, markerVisible) => {
      sdkMocks.capabilities.mockResolvedValue({
        workspaceCwd: '/mock-workspace',
        features: ['session_transcript_pagination'],
      });
      const session = createMockSession({
        replaySnapshot: {
          compactedReplay: [
            {
              v: 1,
              type: 'history_truncated',
              data: {
                reason: 'replay_window_exceeded',
                ...(scope ? { scope } : {}),
                truncatedEvents: 4,
                retainedEvents: 2,
                maxBytes: 512,
                fullTranscriptAvailable: true,
              },
            },
            {
              id: 5,
              v: 1,
              type: 'session_update',
              data: {
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'retained replay' },
                  _meta: { 'qwen.session.recordId': 'record-retained' },
                },
              },
            },
          ],
          liveJournal: [],
        },
      });
      sdkMocks.sessions.push(session);
      sdkMocks.getSessionTranscriptPage.mockResolvedValue({
        v: 1,
        sessionId: session.sessionId,
        events: [],
        hasMore: false,
      });
      let blocks: readonly DaemonTranscriptBlock[] = [];
      let awaitingResync = false;
      let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;

      function Harness() {
        blocks = useDaemonTranscriptBlocks();
        awaitingResync = useDaemonTranscriptState().awaitingResync;
        history = useDaemonTranscriptHistory();
        return null;
      }

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
        historyPageSize: 25,
      });
      await act(async () => {
        await flushPromises();
      });

      expect(awaitingResync).toBe(false);
      expect(blocks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'assistant',
            text: 'retained replay',
          }),
        ]),
      );
      expect(
        blocks.some(
          (block) =>
            block.kind === 'status' && block.source === 'history_truncated',
        ),
      ).toBe(markerVisible);
      expect(history?.hasMore).toBe(true);
      await act(async () => history?.loadMore());
      expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledWith(
        session.sessionId,
        {
          beforeRecordId: 'record-retained',
          limit: 25,
          clientId: session.clientId,
        },
      );
    },
  );

  it('keeps replay-derived pagination state across a same-session reconnect', async () => {
    // Regression coverage: once consumeReplaySnapshot() releases the
    // snapshot, a same-session reconnect (stream-end resubscribe) recomputes
    // the history inputs empty — firstPersistedRecordId degrades to
    // historyAnchorRecordId and replayHistoryWasTruncated to false. The
    // history state the original injection initialized (hasMore /
    // beforeRecordId derived from the replay window) must survive instead of
    // being clobbered with the degraded recomputation, which would make
    // older history unloadable until a page reload.
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const events = vi.fn(async function* endOnceThenIdle(
      opts: { signal?: AbortSignal } = {},
    ) {
      if (events.mock.calls.length === 1) {
        return;
      }
      await new Promise<void>((resolve) => {
        if (opts.signal?.aborted) {
          resolve();
          return;
        }
        opts.signal?.addEventListener('abort', () => resolve(), {
          once: true,
        });
      });
      yield* [];
    });
    const session = createMockSession({
      sessionId: 'session-pagination-reconnect',
      // historyHasMore / historyAnchorRecordId stay at their defaults
      // (false / undefined): pagination state derives solely from the replay
      // window, so a clobbering recomputation would drop both.
      replaySnapshot: {
        compactedReplay: [
          {
            v: 1,
            type: 'history_truncated',
            data: {
              reason: 'replay_window_exceeded',
              truncatedEvents: 4,
              retainedEvents: 2,
              maxBytes: 512,
              fullTranscriptAvailable: true,
            },
          },
          {
            id: 5,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'retained replay' },
                _meta: { 'qwen.session.recordId': 'record-retained' },
              },
            },
          },
        ],
        liveJournal: [],
      },
      events,
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: [],
      hasMore: false,
    });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;

    function Harness() {
      history = useDaemonTranscriptHistory();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
      historyPageSize: 25,
    });
    await act(async () => {
      await wait(5);
      await flushPromises();
    });

    // The stream ended once and the provider resubscribed the same session...
    expect(events).toHaveBeenCalledTimes(2);
    expect(events.mock.calls[1]?.[0]).toMatchObject({
      sseConnectReason: 'stream_end',
    });
    // ...and the pagination state initialized by the replay injection
    // survives the reconnect even though the snapshot was consumed.
    expect(history?.hasMore).toBe(true);
    await act(async () => history?.loadMore());
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledWith(
      session.sessionId,
      {
        beforeRecordId: 'record-retained',
        limit: 25,
        clientId: session.clientId,
      },
    );
  });

  it('keeps history-sourced unrecognized diagnostics on the sidechannel when paging (#8823)', async () => {
    // A session recorded by a newer daemon is exactly the forward-compat
    // case the sidechannel exists for: unknown persisted session_update
    // kinds normalize to `unrecognized_session_update` debug events in the
    // throwaway history store, and applyTranscriptHistory must merge them
    // onto the live store instead of dropping them.
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const session = createMockSession({
      replaySnapshot: {
        compactedReplay: [
          {
            v: 1,
            type: 'history_truncated',
            data: {
              reason: 'replay_window_exceeded',
              truncatedEvents: 4,
              retainedEvents: 1,
              maxBytes: 512,
              fullTranscriptAvailable: true,
            },
          },
          {
            id: 5,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'retained tail' },
                _meta: {
                  'qwen.session.recordId': 'record-retained',
                  qwenTranscript: { sourceRecordIds: ['record-retained'] },
                },
              },
            },
          },
        ],
        liveJournal: [],
      },
      events: async function* liveDiagnostics(
        opts: { signal?: AbortSignal } = {},
      ) {
        // LIMIT-2 live events so the post-merge total (live + the two
        // fresh history entries, the overlap deduped away) lands exactly
        // on the cap without newest-wins eviction.
        for (
          let index = 0;
          index < UNRECOGNIZED_DIAGNOSTICS_LIMIT - 2;
          index++
        ) {
          if (index === 0) {
            yield {
              id: 100,
              v: 1,
              type: 'session_update',
              data: {
                update: {
                  sessionUpdate: 'mystery_kind_from_newer_daemon_overlap',
                  // Production replay frames stamp BOTH keys (acp-bridge
                  // buildUpdateMeta); the normalizer's dedupe reads
                  // qwenTranscript.sourceRecordIds.
                  _meta: {
                    'qwen.session.recordId': 'record-overlap',
                    qwenTranscript: { sourceRecordIds: ['record-overlap'] },
                  },
                },
              },
            };
            continue;
          }
          yield {
            id: 100 + index,
            v: 1,
            type: `mystery_live_event_${index}`,
            data: { label: `live-${index}` },
          };
        }
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: [
        ...[1, 2].map((id) => ({
          id,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: `mystery_kind_from_newer_daemon_${id}`,
              _meta: {
                'qwen.session.recordId': `record-old-${id}`,
                qwenTranscript: { sourceRecordIds: [`record-old-${id}`] },
              },
            },
          },
        })),
        {
          id: 5,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'mystery_kind_from_newer_daemon_overlap',
              _meta: {
                'qwen.session.recordId': 'record-overlap',
                qwenTranscript: { sourceRecordIds: ['record-overlap'] },
              },
            },
          },
        },
      ],
      hasMore: false,
    });
    let diagnostics: readonly DaemonUnrecognizedDiagnostic[] = [];
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;

    function Harness() {
      diagnostics = useDaemonTranscriptState().unrecognizedDiagnostics;
      history = useDaemonTranscriptHistory();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
      historyPageSize: 25,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(history?.hasMore).toBe(true);
    await vi.waitFor(() =>
      expect(diagnostics).toHaveLength(UNRECOGNIZED_DIAGNOSTICS_LIMIT - 2),
    );

    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });

    // Merge order: history entries first (older), then the live ones; the
    // page's duplicate of the live overlap record is deduped away, so the
    // two fresh history entries plus the live stream land exactly on the
    // cap.
    expect(diagnostics).toHaveLength(UNRECOGNIZED_DIAGNOSTICS_LIMIT);
    expect(diagnostics[0]).toEqual(
      expect.objectContaining({
        debugReason: 'unrecognized_session_update',
        sourceRecordIds: ['record-old-1'],
      }),
    );
    expect(diagnostics[1]).toEqual(
      expect.objectContaining({
        debugReason: 'unrecognized_session_update',
        sourceRecordIds: ['record-old-2'],
      }),
    );
    expect(diagnostics[2]).toEqual(
      expect.objectContaining({
        debugReason: 'unrecognized_session_update',
        sourceRecordIds: ['record-overlap'],
      }),
    );
    expect(
      diagnostics.filter((entry) =>
        entry.sourceRecordIds?.includes('record-overlap'),
      ),
    ).toHaveLength(1);
    expect(
      diagnostics.filter((entry) =>
        entry.sourceRecordIds?.includes('record-old-1'),
      ),
    ).toHaveLength(1);
    expect(diagnostics[3]).toEqual(
      expect.objectContaining({ debugReason: 'unrecognized_event' }),
    );
  });

  it('uses history_truncated marker recordId as pagination anchor when session_updates lack one', async () => {
    // Regression coverage: a live-journal truncation during a single long
    // in-flight turn can leave the retained window with no
    // `session_update` carrying a `qwen.session.recordId`. The daemon's
    // compaction engine now stamps the last-seen recordId on the
    // `history_truncated` marker itself; the client must fall back to
    // that anchor so `loadMore()` keeps working instead of rendering the
    // banner with no recovery path.
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const session = createMockSession({
      replaySnapshot: {
        compactedReplay: [],
        liveJournal: [
          {
            v: 1,
            type: 'history_truncated',
            data: {
              reason: 'replay_window_exceeded',
              scope: 'live_journal',
              truncatedEvents: 7602,
              retainedEvents: 10000,
              maxBytes: 8 * 1024 * 1024,
              maxEvents: 10000,
              fullTranscriptAvailable: true,
              recordId: 'record-anchor',
            },
          },
          {
            id: 9001,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'streaming chunk 1' },
              },
            },
          },
          {
            id: 9002,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'streaming chunk 2' },
              },
            },
          },
        ],
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: [],
      hasMore: false,
    });
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      history = useDaemonTranscriptHistory();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
    });
    await act(async () => {
      await flushPromises();
    });

    // Live journal loss stays visible even when persisted history can page.
    expect(history?.hasMore).toBe(true);
    expect(blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'status',
          text: expect.stringContaining('History truncated'),
        }),
      ]),
    );
    await act(async () => history?.loadMore());
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledWith(
      session.sessionId,
      {
        beforeRecordId: 'record-anchor',
        limit: 25,
        clientId: session.clientId,
      },
    );
  });

  it('prefers session_update recordId over marker recordId for pagination anchor', async () => {
    // Critical regression: when the retained window has session_updates
    // carrying an earlier recordId than the marker's stamped anchor, the
    // client must use the session_update's recordId — otherwise
    // `beforeRecordId` re-fetches records already displayed.
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const session = createMockSession({
      replaySnapshot: {
        compactedReplay: [],
        liveJournal: [
          {
            v: 1,
            type: 'history_truncated',
            data: {
              reason: 'replay_window_exceeded',
              scope: 'live_journal',
              truncatedEvents: 100,
              retainedEvents: 3,
              maxBytes: 8 * 1024 * 1024,
              maxEvents: 10000,
              fullTranscriptAvailable: true,
              recordId: 'record-recent',
            },
          },
          {
            id: 9001,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'earlier turn' },
                _meta: { 'qwen.session.recordId': 'record-earlier' },
              },
            },
          },
          {
            id: 9002,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'streaming chunk' },
              },
            },
          },
        ],
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: [],
      hasMore: false,
    });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;

    function Harness() {
      history = useDaemonTranscriptHistory();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(history?.hasMore).toBe(true);
    await act(async () => history?.loadMore());
    // Uses the session_update's earlier recordId, NOT the marker's.
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledWith(
      session.sessionId,
      {
        beforeRecordId: 'record-earlier',
        limit: 25,
        clientId: session.clientId,
      },
    );
  });

  it('renders bounded replay truncation when no pagination anchor is available', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const session = createMockSession({
      replaySnapshot: {
        compactedReplay: [
          {
            v: 1,
            type: 'history_truncated',
            data: {
              reason: 'replay_window_exceeded',
              truncatedEvents: 4,
              retainedEvents: 1,
              maxBytes: 512,
              fullTranscriptAvailable: true,
            },
          },
          {
            id: 5,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'retained replay' },
              },
            },
          },
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      history = useDaemonTranscriptHistory();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(history?.hasMore).toBe(false);
    expect(blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'status',
          text: expect.stringContaining('History truncated'),
        }),
      ]),
    );
  });

  it('uses daemon historyAnchorRecordId when neither marker nor session_updates carry a recordId', async () => {
    // Regression for the live-session case: an in-flight turn caps the
    // journal before any turn boundary fires, so the retained window has
    // no recordId-bearing session_update AND the marker ships without
    // one (recordId is only stamped during transcript replay, never on
    // the live stream). The daemon backfills `historyAnchorRecordId`
    // from the persisted transcript; the client must use it as the
    // pagination anchor so loadMore keeps working.
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const session = createMockSession({
      historyAnchorRecordId: 'record-daemon-anchor',
      replaySnapshot: {
        compactedReplay: [],
        liveJournal: [
          {
            v: 1,
            type: 'history_truncated',
            data: {
              reason: 'replay_window_exceeded',
              scope: 'live_journal',
              truncatedEvents: 1259,
              retainedEvents: 10000,
              maxBytes: 8 * 1024 * 1024,
              maxEvents: 10000,
              fullTranscriptAvailable: true,
            },
          },
          {
            id: 9001,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'streaming chunk' },
              },
            },
          },
        ],
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: [],
      hasMore: false,
    });
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      history = useDaemonTranscriptHistory();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
    });
    await act(async () => {
      await flushPromises();
    });

    // Live journal loss stays visible even when the daemon supplied an anchor.
    expect(history?.hasMore).toBe(true);
    expect(blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'status',
          text: expect.stringContaining('History truncated'),
        }),
      ]),
    );
    await act(async () => history?.loadMore());
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledWith(
      session.sessionId,
      {
        beforeRecordId: 'record-daemon-anchor',
        limit: 25,
        clientId: session.clientId,
      },
    );
  });

  it.each([
    ['complete', 'turn_complete', 'end_turn'],
    ['cancelled', 'turn_complete', 'cancelled'],
    ['error', 'turn_error', undefined],
  ] as const)(
    'repairs a truncated live turn after a matching %s terminal',
    async (_label, terminalType, stopReason) => {
      clearSidechannelMidTurnInjected();
      sdkMocks.capabilities.mockResolvedValue({
        workspaceCwd: '/mock-workspace',
        features: ['session_transcript_pagination'],
      });
      const terminalGate = createDeferred<void>();
      const localPromptAcceptance = createDeferred<NonBlockingPromptAccepted>();
      const terminalEvent: DaemonEvent = {
        id: 11,
        v: 1,
        type: terminalType,
        promptId: 'prompt-live',
        data:
          terminalType === 'turn_complete'
            ? { promptId: 'prompt-live', stopReason }
            : { promptId: 'prompt-live', message: 'model failed' },
      };
      const observedMidTurnEvent: DaemonEvent = {
        id: 10,
        v: 1,
        type: 'mid_turn_message_injected',
        promptId: 'prompt-live',
        originatorClientId: 'client-live',
        data: {
          sessionId: 'session-live-repair',
          messages: ['observed queued message'],
          messageIds: ['observed-message'],
        },
      };
      const followupUserEvent: DaemonEvent = {
        id: 12,
        v: 1,
        type: 'session_update',
        promptId: 'prompt-next',
        data: {
          update: {
            sessionUpdate: 'user_message_chunk',
            content: {
              type: 'text',
              text: 'follow-up created during reload',
            },
          },
        },
      };
      const metadataEvent: DaemonEvent = {
        id: 13,
        v: 1,
        type: 'session_metadata_updated',
        promptId: 'prompt-next',
        data: {
          sessionId: 'session-live-repair',
          displayName: 'Updated during repair',
        },
      };
      const prefix: DaemonEvent[] = [
        {
          id: 1,
          v: 1,
          type: 'session_update',
          promptId: 'prompt-old',
          data: {
            update: {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: 'older prompt' },
              _meta: { 'qwen.session.recordId': 'record-old' },
            },
          },
        },
        {
          id: 2,
          v: 1,
          type: 'session_update',
          promptId: 'prompt-old',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'older answer' },
            },
          },
        },
        {
          id: 3,
          v: 1,
          type: 'turn_complete',
          promptId: 'prompt-old',
          data: { promptId: 'prompt-old', stopReason: 'end_turn' },
        },
      ];
      const initialSession = createMockSession({
        sessionId: 'session-live-repair',
        hasActivePrompt: true,
        historyHasMore: true,
        lastEventId: 9,
        replaySnapshot: {
          compactedReplay: prefix,
          liveJournal: [
            {
              v: 1,
              type: 'history_truncated',
              promptId: 'prompt-live',
              data: {
                reason: 'replay_window_exceeded',
                scope: 'live_journal',
                truncatedEvents: 8,
                retainedEvents: 1,
                maxBytes: 1024,
                maxEvents: 1,
                fullTranscriptAvailable: true,
                recordId: 'record-old',
              },
            },
            {
              id: 8,
              v: 1,
              type: 'memory_changed',
              promptId: 'prompt-live',
              data: {
                scope: 'workspace',
                filePath: '/mock-workspace/QWEN.md',
                mode: 'append',
                bytesWritten: 12,
              },
            },
            {
              id: 9,
              v: 1,
              type: 'session_update',
              promptId: 'prompt-live',
              data: {
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'partial tail' },
                },
              },
            },
          ],
        },
        events: async function* terminalEvents(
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
          yield observedMidTurnEvent;
          yield terminalEvent;
          await new Promise<void>((resolve) =>
            options.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          );
        },
        submitPrompt: vi.fn(() => localPromptAcceptance.promise),
        supportedCommands: vi.fn(async () => {
          throw new Error('commands unavailable');
        }),
      });
      const targetTurn: DaemonEvent[] = [
        {
          id: 4,
          v: 1,
          type: 'session_update',
          promptId: 'prompt-live',
          data: {
            update: {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: 'long prompt' },
            },
          },
        },
        {
          id: 5,
          v: 1,
          type: 'session_update',
          promptId: 'prompt-live',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `complete ${_label} answer` },
            },
          },
        },
        {
          id: 6,
          v: 1,
          type: 'mid_turn_message_injected',
          promptId: 'prompt-live',
          originatorClientId: 'client-live',
          data: {
            sessionId: 'session-live-repair',
            messages: ['evicted queued message'],
            messageIds: ['evicted-message'],
          },
        },
        {
          id: 8,
          v: 1,
          type: 'memory_changed',
          promptId: 'prompt-live',
          data: {
            scope: 'workspace',
            filePath: '/mock-workspace/QWEN.md',
            mode: 'append',
            bytesWritten: 12,
          },
        },
        observedMidTurnEvent,
        terminalEvent,
      ];
      const repairedSession = createMockSession({
        sessionId: 'session-live-repair',
        hasActivePrompt: true,
        lastEventId: 13,
        replaySnapshot: {
          compactedReplay: [...prefix, ...targetTurn],
          liveJournal: [followupUserEvent, metadataEvent],
        },
        supportedCommands: vi.fn(async () => {
          throw new Error('commands unavailable');
        }),
      });
      sdkMocks.sessions.push(initialSession, repairedSession);
      const historyPageGate = createDeferred<unknown>();
      const historyPage = {
        v: 1,
        sessionId: initialSession.sessionId,
        events: [
          {
            id: 0,
            v: 1,
            type: 'session_update',
            promptId: 'prompt-earliest',
            data: {
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'earliest loaded prompt' },
                _meta: { 'qwen.session.recordId': 'record-earliest' },
              },
            },
          },
        ],
        hasMore: true,
      };
      sdkMocks.getSessionTranscriptPage.mockReturnValue(
        historyPageGate.promise,
      );
      let blocks: readonly DaemonTranscriptBlock[] = [];
      let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
      let signals: DaemonWorkspaceEventSignals | undefined;
      let connection: DaemonConnectionState | undefined;
      let actions: DaemonSessionActions | undefined;

      function Harness() {
        blocks = useDaemonTranscriptBlocks();
        history = useDaemonTranscriptHistory();
        signals = useDaemonWorkspaceEventSignals();
        connection = useDaemonConnection();
        actions = useDaemonActions();
        return null;
      }

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        historyPageSize: 25,
        loadWarnings: { commands: 'Commands are temporarily unavailable.' },
      });
      await act(async () => flushPromises());
      expect(blocks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'status',
            source: 'history_truncated',
          }),
        ]),
      );
      const prefixBlockId = blocks.find(
        (block) => block.kind === 'user' && block.text === 'older prompt',
      )?.id;
      let historyLoad: Promise<void> | undefined;
      await act(async () => {
        historyLoad = history?.loadMore();
        await flushPromises();
      });
      expect(historyLoad).toBeDefined();
      expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledOnce();

      await act(async () => {
        terminalGate.resolve();
        await flushPromises();
      });
      expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
      let localPrompt: Promise<unknown> | undefined;
      if (_label === 'complete') {
        await act(async () => {
          localPrompt = requireActions(actions).sendPrompt(
            'next local prompt',
            { optimisticUserMessage: false },
          );
          await vi.waitFor(() =>
            expect(initialSession.submitPrompt).toHaveBeenCalledOnce(),
          );
        });
      }

      await act(async () => {
        historyPageGate.resolve(historyPage);
        await historyLoad;
        await flushPromises();
      });
      const loadedHistoryBlockId = blocks.find(
        (block) =>
          block.kind === 'user' && block.text === 'earliest loaded prompt',
      )?.id;
      expect(loadedHistoryBlockId).toBeDefined();
      if (_label === 'complete') {
        expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
        await act(async () => {
          localPromptAcceptance.reject(new Error('next prompt rejected'));
          await expect(localPrompt).rejects.toThrow('next prompt rejected');
          await flushPromises();
        });
      }

      await act(async () => {
        await vi.waitFor(() =>
          expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(
            2,
          ),
        );
        await vi.waitFor(() =>
          expect(JSON.stringify(blocks)).toContain(`complete ${_label} answer`),
        );
        await flushPromises();
      });

      expect(
        blocks.find(
          (block) => block.kind === 'user' && block.text === 'older prompt',
        )?.id,
      ).toBe(prefixBlockId);
      expect(
        blocks.find(
          (block) =>
            block.kind === 'user' && block.text === 'earliest loaded prompt',
        )?.id,
      ).toBe(loadedHistoryBlockId);
      expect(history?.hasMore).toBe(true);
      expect(signals?.memoryVersion).toBe(1);
      expect(connection?.displayName).toBe('Updated during repair');
      expect(JSON.stringify(blocks)).not.toContain('partial tail');
      expect(JSON.stringify(blocks)).toContain(
        'follow-up created during reload',
      );
      expect(
        blocks.filter(
          (block) =>
            block.kind === 'assistant' &&
            block.text === `complete ${_label} answer`,
        ),
      ).toHaveLength(1);
      expect(blocks).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ source: 'history_truncated' }),
        ]),
      );
      expect(
        blocks.filter(
          (block) =>
            block.kind === 'status' &&
            block.text === 'Commands are temporarily unavailable.',
        ),
      ).toHaveLength(1);
      expect(
        sdkMocks.MockDaemonSessionClient.load.mock.calls[1]?.[2],
      ).not.toHaveProperty('historyPageSize');
      expect(initialSession.prompt).not.toHaveBeenCalled();
      expect(repairedSession.prompt).not.toHaveBeenCalled();
      const midTurnInjected = getSidechannelMidTurnInjected();
      clearSidechannelMidTurnInjected();
      expect(midTurnInjected).toEqual([
        {
          sessionId: 'session-live-repair',
          messages: ['observed queued message'],
          messageIds: ['observed-message'],
          originatorClientId: 'client-live',
        },
        {
          sessionId: 'session-live-repair',
          messages: ['evicted queued message'],
          messageIds: ['evicted-message'],
          originatorClientId: 'client-live',
        },
      ]);
    },
  );

  it('does not repair a live marker for a non-matching queued terminal', async () => {
    const terminalGate = createDeferred<void>();
    const session = createMockSession({
      sessionId: 'session-live-mismatch',
      hasActivePrompt: true,
      lastEventId: 5,
      replaySnapshot: {
        compactedReplay: [],
        liveJournal: [
          {
            v: 1,
            type: 'history_truncated',
            promptId: 'prompt-live',
            data: {
              reason: 'replay_window_exceeded',
              scope: 'live_journal',
              truncatedEvents: 2,
              retainedEvents: 1,
              maxBytes: 512,
              maxEvents: 1,
              fullTranscriptAvailable: true,
            },
          },
          {
            id: 5,
            v: 1,
            type: 'session_update',
            promptId: 'prompt-live',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'retained tail' },
              },
            },
          },
        ],
      },
      events: async function* mismatchedTerminal(
        options: { signal?: AbortSignal } = {},
      ) {
        await terminalGate.promise;
        yield {
          id: 6,
          v: 1,
          type: 'turn_complete',
          promptId: 'prompt-queued',
          data: { promptId: 'prompt-queued', stopReason: 'end_turn' },
        } satisfies DaemonEvent;
        await new Promise<void>((resolve) =>
          options.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        );
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      terminalGate.resolve();
      await flushPromises();
      await flushTranscriptDispatch();
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
    expect(blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: 'history_truncated' }),
      ]),
    );
  });

  it('uses a bounded full-snapshot fallback after the marker block is trimmed', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    sdkMocks.getSessionTranscriptPage
      .mockResolvedValueOnce({
        v: 1,
        sessionId: 'session-live-trimmed-marker',
        events: [],
        nextCursor: 'stale-cursor',
        hasMore: true,
      })
      .mockResolvedValueOnce({
        v: 1,
        sessionId: 'session-live-trimmed-marker',
        events: [],
        hasMore: false,
      });
    const toolGate = createDeferred<void>();
    const terminalGate = createDeferred<void>();
    const toolEvent: DaemonEvent = {
      id: 6,
      v: 1,
      type: 'session_update',
      promptId: 'prompt-live',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-live',
          title: 'long tool',
          status: 'running',
        },
      },
    };
    const secondToolEvent: DaemonEvent = {
      id: 7,
      v: 1,
      type: 'session_update',
      promptId: 'prompt-live',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-live-2',
          title: 'another long tool',
          status: 'running',
        },
      },
    };
    const terminalEvent: DaemonEvent = {
      id: 8,
      v: 1,
      type: 'turn_complete',
      promptId: 'prompt-live',
      data: { promptId: 'prompt-live', stopReason: 'end_turn' },
    };
    const initialSession = createMockSession({
      sessionId: 'session-live-trimmed-marker',
      hasActivePrompt: true,
      lastEventId: 5,
      replaySnapshot: {
        compactedReplay: [],
        liveJournal: [
          {
            v: 1,
            type: 'history_truncated',
            promptId: 'prompt-live',
            data: {
              reason: 'replay_window_exceeded',
              scope: 'live_journal',
              truncatedEvents: 4,
              retainedEvents: 1,
              maxBytes: 512,
              maxEvents: 1,
              fullTranscriptAvailable: true,
              recordId: 'record-stale-anchor',
            },
          },
          {
            id: 5,
            v: 1,
            type: 'session_update',
            promptId: 'prompt-live',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'partial tail' },
              },
            },
          },
        ],
      },
      events: async function* trimMarkerThenFinish(
        options: { signal?: AbortSignal } = {},
      ) {
        await toolGate.promise;
        if (options.signal?.aborted) return;
        yield toolEvent;
        yield secondToolEvent;
        await terminalGate.promise;
        if (options.signal?.aborted) return;
        yield terminalEvent;
        await new Promise<void>((resolve) =>
          options.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        );
      },
    });
    const repairedSession = createMockSession({
      sessionId: initialSession.sessionId,
      lastEventId: 8,
      replaySnapshot: {
        compactedReplay: [
          {
            id: 1,
            v: 1,
            type: 'session_update',
            promptId: 'prompt-live',
            data: {
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'complete prompt' },
                _meta: { 'qwen.session.recordId': 'record-fresh-anchor' },
              },
            },
          },
          toolEvent,
          secondToolEvent,
          {
            id: 2,
            v: 1,
            type: 'session_update',
            promptId: 'prompt-live',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'complete bounded answer' },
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
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      history = useDaemonTranscriptHistory();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      maxBlocks: 3,
    });
    await act(async () => {
      await vi.waitFor(() => expect(history?.hasMore).toBe(true));
      await history?.loadMore();
    });
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenNthCalledWith(
      1,
      initialSession.sessionId,
      {
        beforeRecordId: 'record-stale-anchor',
        limit: 100,
        clientId: initialSession.clientId,
      },
    );
    await act(async () => {
      toolGate.resolve();
    });
    await act(async () => {
      await vi.waitFor(() =>
        expect(
          blocks.some(
            (block) =>
              'source' in block && block.source === 'history_truncated',
          ),
        ).toBe(false),
      );
    });
    await act(async () => {
      terminalGate.resolve();
    });
    await act(async () => {
      await vi.waitFor(() =>
        expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(2),
      );
      await vi.waitFor(() =>
        expect(JSON.stringify(blocks)).toContain('complete bounded answer'),
      );
    });

    expect(blocks.length).toBeLessThanOrEqual(3);
    expect(JSON.stringify(blocks)).not.toContain('partial tail');
    // R11-12: the bounded rebuild evicts the fresh snapshot's anchor record
    // (record-fresh-anchor), and no retained block carries a recordId, so the
    // re-anchor is uncomputable. Anchoring to the evicted record would leave
    // it silently unreachable (exclusive-before never returns the anchor), so
    // the affordance fails closed instead of paging from a stale anchor.
    expect(history?.hasMore).toBe(false);
    expect(history?.capacityReached).toBe(true);
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledTimes(1);
  });

  it.each([
    'missing input',
    'missing terminal',
    'degraded',
    'network error',
    'auth error',
    'missing session',
    'server error',
  ] as const)(
    'keeps the retained transcript and reports one repair failure for %s',
    async (invalidCase) => {
      const terminalGate = createDeferred<void>();
      let streamAttempt = 0;
      const terminalEvent: DaemonEvent = {
        id: 6,
        v: 1,
        type: 'turn_complete',
        promptId: 'prompt-live',
        data: { promptId: 'prompt-live', stopReason: 'end_turn' },
      };
      const session = createMockSession({
        sessionId: 'session-live-invalid-repair',
        hasActivePrompt: true,
        lastEventId: 5,
        replaySnapshot: {
          compactedReplay: [],
          liveJournal: [
            {
              v: 1,
              type: 'history_truncated',
              promptId: 'prompt-live',
              data: {
                reason: 'replay_window_exceeded',
                scope: 'live_journal',
                truncatedEvents: 2,
                retainedEvents: 1,
                maxBytes: 512,
                maxEvents: 1,
                fullTranscriptAvailable: true,
              },
            },
            {
              id: 5,
              v: 1,
              type: 'session_update',
              promptId: 'prompt-live',
              data: {
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'retained tail' },
                },
              },
            },
          ],
        },
        events: async function* matchingTerminal(
          options: { signal?: AbortSignal } = {},
        ) {
          streamAttempt += 1;
          if (streamAttempt > 1) {
            yield {
              id: 7,
              v: 1,
              type: 'session_update',
              promptId: 'prompt-live',
              data: {
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'old SSE resumed' },
                },
              },
            } satisfies DaemonEvent;
            await new Promise<void>((resolve) =>
              options.signal?.addEventListener('abort', () => resolve(), {
                once: true,
              }),
            );
            return;
          }
          await terminalGate.promise;
          if (options.signal?.aborted) return;
          yield terminalEvent;
          await new Promise<void>((resolve) =>
            options.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          );
        },
      });
      const freshUserEvent: DaemonEvent = {
        id: 4,
        v: 1,
        type: 'session_update',
        promptId: 'prompt-live',
        data: {
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'complete prompt' },
          },
        },
      };
      const invalidFreshSession = createMockSession({
        sessionId: session.sessionId,
        lastEventId: 6,
        replayDegraded: invalidCase === 'degraded',
        replaySnapshot: {
          compactedReplay:
            invalidCase === 'missing input'
              ? [terminalEvent]
              : invalidCase === 'missing terminal'
                ? [freshUserEvent]
                : [freshUserEvent, terminalEvent],
          liveJournal: [],
        },
      });
      sdkMocks.sessions.push(session, invalidFreshSession);
      let blocks: readonly DaemonTranscriptBlock[] = [];
      let notices: readonly DaemonSessionNotice[] = [];
      let connection: DaemonConnectionState | undefined;

      function Harness() {
        blocks = useDaemonTranscriptBlocks();
        notices = useDaemonSessionNotices().notices;
        connection = useDaemonConnection();
        return null;
      }

      await renderWithProvider(<Harness />, { autoConnect: true });
      if (invalidCase === 'network error') {
        sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
          new Error('repair load unavailable'),
        );
      } else if (invalidCase === 'auth error') {
        sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
          new DaemonHttpError(401, undefined, 'Unauthorized'),
        );
      } else if (invalidCase === 'missing session') {
        sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
          new DaemonHttpError(404, undefined, 'Session not found'),
        );
      } else if (invalidCase === 'server error') {
        sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
          new DaemonHttpError(500, undefined, 'Server unavailable'),
        );
      }
      await act(async () => {
        terminalGate.resolve();
      });
      await act(async () => {
        await vi.waitFor(() =>
          expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(
            2,
          ),
        );
        await vi.waitFor(() =>
          expect(
            notices.some(
              (notice) => notice.code === 'daemon.live_journal_repair.failed',
            ),
          ).toBe(true),
        );
        if (invalidCase !== 'auth error' && invalidCase !== 'missing session') {
          await vi.waitFor(() =>
            expect(JSON.stringify(blocks)).toContain('old SSE resumed'),
          );
        }
      });

      expect(JSON.stringify(blocks)).toContain('retained tail');
      expect(
        notices.filter(
          (notice) => notice.code === 'daemon.live_journal_repair.failed',
        ),
      ).toHaveLength(1);
      if (
        invalidCase === 'network error' ||
        invalidCase === 'auth error' ||
        invalidCase === 'missing session' ||
        invalidCase === 'server error'
      ) {
        expect(invalidFreshSession.detach).not.toHaveBeenCalled();
      } else {
        expect(invalidFreshSession.detach).toHaveBeenCalledOnce();
      }
      if (invalidCase === 'auth error') {
        expect(connection).toMatchObject({
          status: 'error',
          sessionId: undefined,
          missingSession: false,
        });
      } else if (invalidCase === 'missing session') {
        expect(connection).toMatchObject({
          status: 'disconnected',
          sessionId: undefined,
          missingSession: true,
        });
      }
    },
  );

  it('keeps replayed non-turn events from marking a prompt as waiting', async () => {
    const session = createMockSession({
      replaySnapshot: {
        compactedReplay: [
          {
            id: 1,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'initial replay' },
              },
            },
          },
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';

    function Harness() {
      promptStatus = useDaemonPromptStatus();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(promptStatus).toBe('idle');
  });

  it('keeps restored active prompts streaming after replay completes', async () => {
    const replayDrained = createDeferred<void>();
    const session = createMockSession({
      hasActivePrompt: true,
      lastEventId: 5,
      events: async function* restoredPromptThenReplayComplete(
        opts: { signal?: AbortSignal } = {},
      ) {
        yield {
          v: 1,
          type: 'replay_complete',
          data: { replayedCount: 0, lastReplayedEventId: 5 },
        };
        replayDrained.resolve();
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
      },
    });
    sdkMocks.sessions.push(session);
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';

    function Harness() {
      promptStatus = useDaemonPromptStatus();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await replayDrained.promise;
      await flushPromises();
    });

    expect(promptStatus).toBe('streaming');
  });

  it('keeps restored active prompts streaming after an SSE stream end', async () => {
    const streamEnded = createDeferred<void>();
    const events = vi.fn(async function* restoredPromptThenStreamEnd(
      opts: { signal?: AbortSignal } = {},
    ) {
      for (const event of [] as DaemonEvent[]) yield event;
      if (events.mock.calls.length === 1) {
        streamEnded.resolve();
        return;
      }
      await new Promise<void>((resolve) => {
        if (opts.signal?.aborted) {
          resolve();
          return;
        }
        opts.signal?.addEventListener('abort', () => resolve(), {
          once: true,
        });
      });
    });
    const session = createMockSession({
      hasActivePrompt: true,
      events,
    });
    sdkMocks.sessions.push(session);
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';

    function Harness() {
      promptStatus = useDaemonPromptStatus();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1000,
      maxReconnectDelayMs: 1000,
    });
    await act(async () => {
      await streamEnded.promise;
      await flushPromises();
    });

    expect(promptStatus).toBe('streaming');
  });

  it('keeps local prompts active when a restored prompt completes', async () => {
    const accepted = createDeferred<NonBlockingPromptAccepted>();
    const releaseRestoredComplete = createDeferred<void>();
    const restoredCompleteDelivered = createDeferred<void>();
    const releaseLocalComplete = createDeferred<void>();
    const localCompleteDelivered = createDeferred<void>();
    const session = createMockSession({
      hasActivePrompt: true,
      submitPrompt: vi.fn(() => accepted.promise),
      events: async function* restoredPromptCompleteDuringLocalPrompt(
        opts: { signal?: AbortSignal } = {},
      ) {
        await releaseRestoredComplete.promise;
        yield {
          id: 6,
          v: 1,
          type: 'turn_complete',
          data: { promptId: 'restored-prompt', stopReason: 'end_turn' },
        } satisfies DaemonEvent;
        restoredCompleteDelivered.resolve();
        await releaseLocalComplete.promise;
        yield {
          id: 7,
          v: 1,
          type: 'turn_complete',
          data: { promptId: 'local-prompt', stopReason: 'end_turn' },
        } satisfies DaemonEvent;
        localCompleteDelivered.resolve();
        await untilAborted(opts.signal);
      },
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonUiSessionActions | undefined;
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';

    function Harness() {
      actions = useDaemonActions();
      promptStatus = useDaemonPromptStatus();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    let promptResult: Promise<unknown> | undefined;
    await act(async () => {
      promptResult = requireActions(actions).sendPrompt('local prompt');
      accepted.resolve({ promptId: 'local-prompt', lastEventId: 10 });
      await flushPromises();
      releaseRestoredComplete.resolve();
      await restoredCompleteDelivered.promise;
      await flushPromises();
    });

    expect(promptStatus).not.toBe('idle');

    await act(async () => {
      releaseLocalComplete.resolve();
      await localCompleteDelivered.promise;
      await flushPromises();
    });
    await expect(promptResult).resolves.toEqual({ stopReason: 'end_turn' });
  });

  it('keeps restored active prompts busy after shell commands finish', async () => {
    const session = createMockSession({
      hasActivePrompt: true,
      shellCommand: vi.fn(async () => undefined),
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';

    function Harness() {
      actions = useDaemonActions();
      promptStatus = useDaemonPromptStatus();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await requireActions(actions).sendShellCommand('echo ok');
      await flushPromises();
    });

    expect(promptStatus).not.toBe('idle');
  });

  it.each([
    [false, false, 'turn_complete'],
    [false, true, 'turn_complete'],
    [true, false, 'turn_complete'],
    [true, true, 'turn_complete'],
    [false, true, 'turn_error'],
  ] as const)(
    'settles local input across a background handoff (old end: %s, early terminal: %s, %s)',
    async (deliverOldTerminal, earlyTerminal, terminalType) => {
      const accepted = createDeferred<NonBlockingPromptAccepted>();
      const oldEnd = createDeferred<void>();
      const newEnd = createDeferred<void>();
      const oldSeen = createDeferred<void>();
      const session = createMockSession({
        hasActivePrompt: true,
        backgroundTurn: {
          turnId: 'old-auto',
          taskId: 'old-task',
          kind: 'agent',
          startedAt: 1,
        },
        submitPrompt: vi.fn(() => accepted.promise),
        async *events(opts = {}) {
          await oldEnd.promise;
          if (opts.signal?.aborted) return;
          if (deliverOldTerminal)
            yield {
              v: 1,
              id: 6,
              type: 'turn_complete',
              data: { promptId: 'old-auto', stopReason: 'end_turn' },
            } as DaemonEvent;
          oldSeen.resolve();
          await newEnd.promise;
          if (opts.signal?.aborted) return;
          yield {
            v: 1,
            id: 7,
            type: terminalType,
            data: {
              promptId: 'local-P',
              stopReason: 'end_turn',
              message: 'Local prompt failed',
              code: 'internal_error',
            },
          } as DaemonEvent;
          await new Promise<void>((resolve) => {
            if (opts.signal?.aborted) resolve();
            else
              opts.signal?.addEventListener('abort', () => resolve(), {
                once: true,
              });
          });
        },
      });
      sdkMocks.sessions.push(session);
      let actions: DaemonUiSessionActions | undefined;
      let status = 'idle';
      function Harness() {
        actions = useDaemonActions();
        status = useDaemonPromptStatus();
        return null;
      }
      await renderWithProvider(<Harness />, { autoConnect: true });
      let pending!: Promise<unknown>;
      let settled = false;
      await act(async () => {
        pending = requireActions(actions)
          .sendPrompt('Local user P')
          .then(
            (result) => {
              settled = true;
              return result;
            },
            (error: unknown) => {
              settled = true;
              return error;
            },
          );
        await flushPromises();
        oldEnd.resolve();
        await oldSeen.promise;
        await flushPromises();
      });
      expect(settled).toBe(false);
      expect(status).not.toBe('idle');
      await act(async () => {
        if (earlyTerminal) {
          newEnd.resolve();
          await flushPromises();
        }
        accepted.resolve({ promptId: 'local-P', lastEventId: 6 });
        await flushPromises();
      });
      expect(settled).toBe(earlyTerminal);
      await act(async () => {
        newEnd.resolve();
        if (terminalType === 'turn_complete') {
          expect(await pending).toEqual({ stopReason: 'end_turn' });
        } else {
          expect(await pending).toMatchObject({
            message: 'Local prompt failed',
          });
        }
        await flushPromises();
      });
      expect(settled).toBe(true);
      expect(status).toBe('idle');
    },
  );

  it('keeps an unbound local prompt pending after a foreign terminal', async () => {
    const accepted = createDeferred<NonBlockingPromptAccepted>();
    const foreignEnd = createDeferred<void>();
    const foreignSeen = createDeferred<void>();
    const localEnd = createDeferred<void>();
    const session = createMockSession({
      hasActivePrompt: true,
      backgroundTurn: {
        turnId: 'old-auto',
        taskId: 'old-task',
        kind: 'agent',
        startedAt: 1,
      },
      submitPrompt: vi.fn(() => accepted.promise),
      async *events(opts = {}) {
        await foreignEnd.promise;
        yield {
          v: 1,
          id: 6,
          type: 'turn_complete',
          data: { promptId: 'stale-F', stopReason: 'end_turn' },
        } as DaemonEvent;
        foreignSeen.resolve();
        await localEnd.promise;
        yield {
          v: 1,
          id: 7,
          type: 'turn_complete',
          data: { promptId: 'local-P', stopReason: 'end_turn' },
        } as DaemonEvent;
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) resolve();
          else
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
        });
      },
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonUiSessionActions | undefined;
    let status = 'idle';
    function Harness() {
      actions = useDaemonActions();
      status = useDaemonPromptStatus();
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: true });
    let pending!: Promise<unknown>;
    let settled = false;
    await act(async () => {
      pending = requireActions(actions)
        .sendPrompt('Local user P')
        .then((result) => {
          settled = true;
          return result;
        });
      await flushPromises();
      foreignEnd.resolve();
      await foreignSeen.promise;
      await flushPromises();
    });
    expect(settled).toBe(false);
    expect(status).not.toBe('idle');
    await act(async () => {
      accepted.resolve({ promptId: 'local-P', lastEventId: 6 });
      await flushPromises();
    });
    expect(settled).toBe(false);
    expect(status).not.toBe('idle');
    await act(async () => {
      localEnd.resolve();
      expect(await pending).toEqual({ stopReason: 'end_turn' });
      await flushPromises();
    });
    expect(settled).toBe(true);
    expect(status).toBe('idle');
  });

  it.each([false, true])(
    'retains an observer terminal error with background execution: %s',
    async (withBackground) => {
      const seen = createDeferred<void>();
      const release = createDeferred<void>();
      const session = createMockSession({
        hasActivePrompt: true,
        backgroundTurn: withBackground
          ? { turnId: 'old-auto', taskId: 'task', kind: 'agent', startedAt: 1 }
          : undefined,
        lastEventId: 5,
        async *events(opts = {}) {
          await release.promise;
          yield {
            id: 6,
            v: 1,
            type: 'turn_error',
            data: {
              promptId: 'other-X',
              message: 'Boom X',
              code: 'internal_error',
            },
          } as DaemonEvent;
          seen.resolve();
          await new Promise<void>((resolve) => {
            if (opts.signal?.aborted) resolve();
            else
              opts.signal?.addEventListener('abort', () => resolve(), {
                once: true,
              });
          });
        },
      });
      sdkMocks.sessions.push(session);
      let blocks: readonly DaemonTranscriptBlock[] = [];
      let notices: readonly DaemonSessionNotice[] = [];
      let status = 'idle';
      function Harness() {
        blocks = useDaemonTranscriptBlocks();
        notices = useDaemonSessionNotices().notices;
        status = useDaemonPromptStatus();
        return null;
      }
      await renderWithProvider(<Harness />, { autoConnect: true });
      await act(async () => {
        release.resolve();
        await seen.promise;
        await flushPromises();
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      expect(blocks).toMatchObject([
        {
          kind: 'error',
          text: 'Boom X',
          promptId: 'other-X',
          source: 'turn_error',
        },
      ]);
      expect(notices).toEqual([]);
      expect(status === 'idle').toBe(!withBackground);
    },
  );

  it('does not revive a background execution cleared by reload', async () => {
    const resync = createDeferred<void>();
    const reloaded = createDeferred<void>();
    const replay = createDeferred<void>();
    const replaySeen = createDeferred<void>();
    const backgroundTurn = {
      turnId: 'auto-1',
      taskId: 'task-1',
      kind: 'agent' as const,
      startedAt: 1,
    };
    const sessionId = 'background-resync';
    const firstSession = createMockSession({
      sessionId,
      hasActivePrompt: true,
      backgroundTurn,
      async *events() {
        await resync.promise;
        yield {
          id: 6,
          v: 1,
          type: 'state_resync_required',
          data: { reason: 'ring_evicted' },
        } satisfies DaemonEvent;
      },
    });
    const secondSession = createMockSession({
      sessionId,
      hasActivePrompt: false,
      backgroundTurn: undefined,
      async *events(opts = {}) {
        reloaded.resolve();
        await replay.promise;
        yield {
          id: 7,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '' },
              _meta: {
                source: 'background_notification_turn_started',
                backgroundTurn,
              },
            },
          },
        } satisfies DaemonEvent;
        replaySeen.resolve();
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) resolve();
          else
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
        });
      },
    });
    sdkMocks.sessions.push(firstSession, secondSession);
    let connection: ReturnType<typeof useDaemonConnection> | undefined;
    function Harness() {
      connection = useDaemonConnection();
      return null;
    }
    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    expect(connection?.backgroundTurn).toEqual(backgroundTurn);
    await act(async () => {
      resync.resolve();
      await reloaded.promise;
      await flushPromises();
    });
    expect(connection?.backgroundTurn).toBeUndefined();
    await act(async () => {
      replay.resolve();
      await replaySeen.promise;
      await flushPromises();
    });
    expect(connection?.backgroundTurn).toBeUndefined();
    expect(connection?.finishedBackgroundTurnId).toBe('auto-1');
  });

  it('restores background execution and ignores a stale terminal before its own completion', async () => {
    const staleSeen = createDeferred<void>();
    const finish = createDeferred<void>();
    const finished = createDeferred<void>();
    const backgroundTurn = {
      turnId: 'auto-1',
      taskId: 'task-1',
      kind: 'agent' as const,
      startedAt: 100,
    };
    const session = createMockSession({
      hasActivePrompt: true,
      backgroundTurn,
      lastEventId: 5,
      async *events(opts: { signal?: AbortSignal } = {}) {
        yield {
          id: 6,
          v: 1,
          type: 'turn_complete',
          data: { promptId: 'old-user', stopReason: 'end_turn' },
        };
        staleSeen.resolve();
        await finish.promise;
        yield {
          id: 7,
          v: 1,
          type: 'turn_complete',
          data: { promptId: 'auto-1', stopReason: 'end_turn' },
        };
        finished.resolve();
        await untilAborted(opts.signal);
      },
    });
    sdkMocks.sessions.push(session);
    let connection: ReturnType<typeof useDaemonConnection> | undefined;
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';
    function Harness() {
      connection = useDaemonConnection();
      promptStatus = useDaemonPromptStatus();
      return null;
    }
    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await staleSeen.promise;
      await flushPromises();
    });
    expect(connection?.backgroundTurn).toEqual(backgroundTurn);
    expect(promptStatus).not.toBe('idle');
    await act(async () => {
      finish.resolve();
      await finished.promise;
      await flushPromises();
    });
    expect(connection?.backgroundTurn).toBeUndefined();
    expect(promptStatus).toBe('idle');
  });

  it('does not settle a restored foreground prompt on a background terminal while the daemon reports activity', async () => {
    const eventsGate = createDeferred<void>();
    const backgroundSeen = createDeferred<void>();
    const finish = createDeferred<void>();
    const finished = createDeferred<void>();
    const backgroundTurn = {
      turnId: 'auto-1',
      taskId: 'task-1',
      kind: 'agent' as const,
      startedAt: 100,
    };
    const session = createMockSession({
      hasActivePrompt: true,
      backgroundTurn,
      lastEventId: 5,
      async *events() {
        await eventsGate.promise;
        yield {
          id: 6,
          v: 1,
          type: 'turn_complete',
          data: { promptId: 'auto-1', stopReason: 'end_turn' },
        };
        backgroundSeen.resolve();
        await finish.promise;
        yield {
          id: 7,
          v: 1,
          type: 'turn_complete',
          data: { promptId: 'user-1', stopReason: 'end_turn' },
        };
        finished.resolve();
      },
    });
    sdkMocks.sessions.push(session);
    let connection: ReturnType<typeof useDaemonConnection> | undefined;
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';
    let actions: DaemonSessionActions | undefined;
    function Harness() {
      connection = useDaemonConnection();
      promptStatus = useDaemonPromptStatus();
      actions = useDaemonActions();
      return null;
    }
    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await flushPromises();
    });
    expect(connection?.backgroundTurn).toEqual(backgroundTurn);
    expect(promptStatus).not.toBe('idle');
    // The live-state authority reports the restored foreground prompt still
    // in flight: the background execution's own terminal must not settle it.
    // (The bridge re-supplies the tracked descriptor on every publish, the
    // way useDaemonSessionActivityBridge does from the live-state response.)
    await act(async () => {
      actions?.setDaemonActivePrompt(true, undefined, backgroundTurn);
      eventsGate.resolve();
      await backgroundSeen.promise;
      await flushPromises();
    });
    // The background bookkeeping completes (the descriptor is consumed) while
    // the restored foreground prompt keeps the pane streaming.
    expect(connection?.backgroundTurn).toBeUndefined();
    expect(promptStatus).not.toBe('idle');
    await act(async () => {
      finish.resolve();
      await finished.promise;
      await flushPromises();
    });
    expect(promptStatus).toBe('idle');
  });

  it('settles restored active prompts when turn_complete arrives', async () => {
    const turnCompleted = createDeferred<void>();
    const session = createMockSession({
      hasActivePrompt: true,
      lastEventId: 5,
      events: async function* restoredPromptThenTurnComplete() {
        yield {
          id: 6,
          v: 1,
          type: 'turn_complete',
          data: { promptId: 'restored-prompt', stopReason: 'end_turn' },
        };
        turnCompleted.resolve();
      },
    });
    sdkMocks.sessions.push(session);
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';

    function Harness() {
      promptStatus = useDaemonPromptStatus();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await turnCompleted.promise;
      await flushPromises();
    });

    expect(promptStatus).toBe('idle');
  });

  it('attaches a live branch point only to its restored prompt response', async () => {
    const turnCompleted = createDeferred<void>();
    const session = createMockSession({
      hasActivePrompt: true,
      lastEventId: 5,
      events: async function* restoredPromptThenBranchPoint() {
        yield {
          id: 6,
          v: 1,
          type: 'session_update',
          promptId: 'restored-prompt',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'completed answer' },
            },
          },
        };
        yield {
          id: 7,
          v: 1,
          type: 'turn_complete',
          promptId: 'restored-prompt',
          data: {
            promptId: 'restored-prompt',
            stopReason: 'end_turn',
            branchPoint: {
              assistantRecordUuid: 'a1b2c3d4-e5f6-1a2b-8c3d-4e5f6a7b8c9d',
              checkpointUuid: 'f9e8d7c6-b5a4-1f2e-9a3b-4c5d6e7f8a9b',
            },
          },
        };
        turnCompleted.resolve();
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await turnCompleted.promise;
      await flushPromises();
    });

    expect(blocks).toMatchObject([
      {
        kind: 'assistant',
        text: 'completed answer',
        promptId: 'restored-prompt',
        sourceRecordIds: ['a1b2c3d4-e5f6-1a2b-8c3d-4e5f6a7b8c9d'],
        branchRecordId: 'f9e8d7c6-b5a4-1f2e-9a3b-4c5d6e7f8a9b',
        streaming: false,
      },
    ]);
  });

  it('settles restored active prompts when turn_error arrives', async () => {
    const turnErrored = createDeferred<void>();
    const session = createMockSession({
      hasActivePrompt: true,
      lastEventId: 5,
      events: async function* restoredPromptThenTurnError() {
        yield {
          id: 6,
          v: 1,
          type: 'turn_error',
          data: {
            promptId: 'restored-prompt',
            message: 'failed',
            code: 'error',
          },
        } satisfies DaemonEvent;
        turnErrored.resolve();
      },
    });
    sdkMocks.sessions.push(session);
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';

    function Harness() {
      promptStatus = useDaemonPromptStatus();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await turnErrored.promise;
      await flushPromises();
    });

    expect(promptStatus).toBe('idle');
  });

  it('settles restored active prompts when prompt_cancelled arrives', async () => {
    const promptCancelled = createDeferred<void>();
    const session = createMockSession({
      hasActivePrompt: true,
      lastEventId: 5,
      events: async function* restoredPromptThenPromptCancelled() {
        yield {
          id: 6,
          v: 1,
          type: 'prompt_cancelled',
          originatorClientId: 'client-1',
          data: {
            sessionId: 'session-1',
            reason: 'user_cancel',
          },
        } satisfies DaemonEvent;
        promptCancelled.resolve();
      },
    });
    sdkMocks.sessions.push(session);
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';

    function Harness() {
      promptStatus = useDaemonPromptStatus();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await promptCancelled.promise;
      await flushPromises();
    });

    expect(promptStatus).toBe('idle');
  });

  it.each([false, true])(
    'keeps local prompts active when a restored prompt is cancelled (timed terminal: %s)',
    async (timedTerminal) => {
      const accepted = createDeferred<NonBlockingPromptAccepted>();
      const releaseRestoredCancel = createDeferred<void>();
      const restoredCancelDelivered = createDeferred<void>();
      const releaseLocalComplete = createDeferred<void>();
      const localCompleteDelivered = createDeferred<void>();
      const session = createMockSession({
        hasActivePrompt: true,
        submitPrompt: vi.fn(() => accepted.promise),
        events: async function* restoredPromptCancelDuringLocalPrompt() {
          await releaseRestoredCancel.promise;
          yield {
            id: 6,
            v: 1,
            type: 'prompt_cancelled',
            promptId: 'restored-prompt',
            originatorClientId: 'client-2',
            data: { sessionId: 'session-1', reason: 'user_cancel' },
          } satisfies DaemonEvent;
          if (timedTerminal) {
            yield {
              id: 7,
              v: 1,
              type: 'turn_complete',
              promptId: 'restored-prompt',
              originatorClientId: 'client-2',
              data: {
                promptId: 'restored-prompt',
                stopReason: 'cancelled',
                promptCancelled: { cancelledAt: 12000, elapsedMs: 11000 },
              },
            } satisfies DaemonEvent;
          }
          restoredCancelDelivered.resolve();
          await releaseLocalComplete.promise;
          yield {
            id: 8,
            v: 1,
            type: 'turn_complete',
            data: { promptId: 'local-prompt', stopReason: 'end_turn' },
          } satisfies DaemonEvent;
          localCompleteDelivered.resolve();
        },
      });
      sdkMocks.sessions.push(session);
      let actions: DaemonUiSessionActions | undefined;
      let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';

      function Harness() {
        actions = useDaemonActions();
        promptStatus = useDaemonPromptStatus();
        return null;
      }

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      });
      let promptResult: Promise<unknown> | undefined;
      await act(async () => {
        promptResult = requireActions(actions).sendPrompt('local prompt');
        accepted.resolve({ promptId: 'local-prompt', lastEventId: 10 });
        await flushPromises();
        releaseRestoredCancel.resolve();
        await restoredCancelDelivered.promise;
        await flushPromises();
      });

      expect(promptStatus).not.toBe('idle');

      await act(async () => {
        releaseLocalComplete.resolve();
        await localCompleteDelivered.promise;
        await flushPromises();
      });
      await expect(promptResult).resolves.toEqual({ stopReason: 'end_turn' });
    },
  );

  it('does not revive settled restored active prompts after SSE reconnect', async () => {
    const turnCompleted = createDeferred<void>();
    const reconnected = createDeferred<void>();
    const events = vi.fn(async function* restoredPromptThenReconnect(
      opts: { signal?: AbortSignal } = {},
    ) {
      if (events.mock.calls.length === 1) {
        yield {
          id: 6,
          v: 1,
          type: 'turn_complete',
          data: { promptId: 'restored-prompt', stopReason: 'end_turn' },
        } satisfies DaemonEvent;
        turnCompleted.resolve();
        return;
      }
      reconnected.resolve();
      await new Promise<void>((resolve) => {
        if (opts.signal?.aborted) {
          resolve();
          return;
        }
        opts.signal?.addEventListener('abort', () => resolve(), {
          once: true,
        });
      });
    });
    const session = createMockSession({
      hasActivePrompt: true,
      events,
    });
    sdkMocks.sessions.push(session);
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';

    function Harness() {
      promptStatus = useDaemonPromptStatus();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await turnCompleted.promise;
      await reconnected.promise;
      await flushPromises();
    });

    expect(promptStatus).toBe('idle');
  });

  it.each(['active', 'idle', 'completed', 'error'] as const)(
    'reconciles an observer after activity coverage is lost (%s snapshot)',
    async (result) => {
      const owner = {
        workspaceCwd: '/mock-workspace',
        sessionId: 'session-activity-recovery',
      };
      const reloadEntered = createDeferred<void>();
      const snapshot = createDeferred<MockSession>();
      let sentPromptChunk = false;
      const firstSession = createMockSession({
        sessionId: owner.sessionId,
        hasActivePrompt: false,
        events: async function* observedPrompt(opts = {}) {
          if (!sentPromptChunk) {
            sentPromptChunk = true;
            yield {
              id: 9,
              v: 1,
              type: 'session_update',
              originatorClientId: 'client-other',
              data: {
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'Still working' },
                },
              },
            } satisfies DaemonEvent;
          }
          yield* createIdleEvents()(opts);
        },
      });
      sdkMocks.sessions.push(firstSession);
      let actions: DaemonUiSessionActions | undefined;
      let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';
      let connection: ReturnType<typeof useDaemonConnection> | undefined;
      let blocks: readonly DaemonTranscriptBlock[] = [];
      function Harness() {
        actions = useDaemonActions();
        promptStatus = useDaemonPromptStatus();
        connection = useDaemonConnection();
        blocks = useDaemonTranscriptBlocks();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      });
      await act(async () => {
        await wait(20);
        actions?.setDaemonActivePrompt(true, owner);
        await flushPromises();
      });
      expect(promptStatus).toBe('streaming');
      sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(async () => {
        reloadEntered.resolve();
        return snapshot.promise;
      });

      await act(async () => {
        actions?.setDaemonActivePrompt(undefined, owner);
        await flushPromises();
      });
      expect(promptStatus).toBe('streaming');
      expect(
        blocks.some(
          (block) =>
            block.kind === 'assistant' && block.text === 'Still working',
        ),
      ).toBe(true);
      if (result === 'completed') {
        await act(async () => {
          await reloadEntered.promise;
          actions?.setDaemonActivePrompt(false, owner);
          await flushPromises();
        });
        expect(promptStatus).toBe('idle');
      }
      await act(async () => {
        await reloadEntered.promise;
        if (result === 'idle' || result === 'completed') {
          actions?.setDaemonActivePrompt(true, owner);
        }
        if (result === 'error') {
          snapshot.reject(new Error('Activity recovery unavailable'));
        } else {
          snapshot.resolve(
            createMockSession({
              sessionId: owner.sessionId,
              hasActivePrompt: result === 'active' || result === 'completed',
              events: createIdleEvents(),
            }),
          );
        }
        await wait(20);
        await flushPromises();
      });
      expect(promptStatus).toBe(result === 'active' ? 'streaming' : 'idle');
      if (result === 'error') {
        expect(connection?.error).toContain('Activity recovery unavailable');
      } else {
        expect(connection?.error).toBeUndefined();
      }
      if (result === 'idle' || result === 'completed') {
        await act(async () => {
          actions?.setDaemonActivePrompt(true, owner);
          await flushPromises();
        });
        expect(promptStatus).toBe('idle');
      }
    },
  );

  it.each([
    { workspaceCwd: '/other-workspace', sessionId: 'session-owner-check' },
    { workspaceCwd: '/mock-workspace', sessionId: 'other-session' },
  ])(
    'keeps observer activity when an unrelated owner publishes %j',
    async (otherOwner) => {
      const streamEnd = createDeferred<void>();
      const reconnected = createDeferred<void>();
      let subscriptions = 0;
      const session = createMockSession({
        sessionId: 'session-owner-check',
        hasActivePrompt: false,
        events: async function* observedThenCut(opts = {}) {
          subscriptions += 1;
          if (subscriptions === 1) {
            yield {
              id: 9,
              v: 1,
              type: 'session_update',
              originatorClientId: 'client-other',
              data: {
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'Still working' },
                },
              },
            } satisfies DaemonEvent;
            await streamEnd.promise;
            return;
          }
          reconnected.resolve();
          yield* createIdleEvents()(opts);
        },
      });
      sdkMocks.sessions.push(session);
      let actions: DaemonUiSessionActions | undefined;
      let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';
      function Harness() {
        actions = useDaemonActions();
        promptStatus = useDaemonPromptStatus();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      });
      await act(async () => {
        await wait(20);
        actions?.setDaemonActivePrompt(true, {
          workspaceCwd: '/mock-workspace',
          sessionId: session.sessionId,
        });
        await flushPromises();
      });
      expect(promptStatus).toBe('streaming');
      const loadsBeforeResume =
        sdkMocks.MockDaemonSessionClient.load.mock.calls.length;
      await act(async () => {
        actions?.setDaemonActivePrompt(true, otherOwner);
        streamEnd.resolve();
        await reconnected.promise;
        await flushPromises();
      });
      expect(promptStatus).toBe('streaming');
      expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(
        loadsBeforeResume,
      );
    },
  );

  it('reloads restored active prompts after epoch reset', async () => {
    const reloaded = createDeferred<void>();
    const firstSession = createMockSession({
      sessionId: 'session-epoch-active',
      hasActivePrompt: true,
      events: async function* restoredPromptEpochReset() {
        yield {
          id: 6,
          v: 1,
          type: 'state_resync_required',
          data: { reason: 'epoch_reset' },
        } satisfies DaemonEvent;
      },
    });
    const reloadedSession = createMockSession({
      sessionId: 'session-epoch-active',
      hasActivePrompt: true,
      events: createPendingEvents(reloaded),
    });
    sdkMocks.sessions.push(firstSession, reloadedSession);
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';

    function Harness() {
      promptStatus = useDaemonPromptStatus();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await reloaded.promise;
      await flushPromises();
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledWith(
      expect.anything(),
      'session-epoch-active',
      { workspaceCwd: '/mock-workspace', timeoutMs: 70_000 },
      expect.any(String),
    );
    expect(promptStatus).toBe('streaming');
  });

  it('reloads standalone sessions through the standalone route after resync', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });
    const reloaded = createDeferred<void>();
    const firstSession = createMockSession({
      sessionId: 'standalone-resync',
      workspaceCwd: '/private/standalone-resync',
      session: {
        sessionId: 'standalone-resync',
        workspaceCwd: '/private/standalone-resync',
        sourceType: 'standalone',
        context: { kind: 'standalone' },
        projectlessOutputDirectory: '/output/standalone-resync',
        workingDirectory: { state: 'ready' },
      },
      events: async function* standaloneEpochReset() {
        yield {
          id: 6,
          v: 1,
          type: 'state_resync_required',
          data: { reason: 'epoch_reset' },
        } satisfies DaemonEvent;
      },
    });
    const reloadedSession = createMockSession({
      sessionId: 'standalone-resync',
      workspaceCwd: '/private/standalone-resync',
      session: {
        sessionId: 'standalone-resync',
        workspaceCwd: '/private/standalone-resync',
        sourceType: 'standalone',
        context: { kind: 'standalone' },
        projectlessOutputDirectory: '/output/standalone-resync',
        workingDirectory: { state: 'ready' },
      },
      events: createPendingEvents(reloaded),
    });
    sdkMocks.sessions.push(firstSession, reloadedSession);
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'standalone-resync',
      sessionContext: { kind: 'standalone' },
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await reloaded.promise;
      await flushPromises();
    });

    expect(
      sdkMocks.MockDaemonSessionClient.loadStandalone,
    ).toHaveBeenCalledTimes(2);
    expect(
      sdkMocks.MockDaemonSessionClient.loadStandalone,
    ).toHaveBeenLastCalledWith(
      expect.anything(),
      'standalone-resync',
      { timeoutMs: 70_000 },
      expect.any(String),
    );
    expect(sdkMocks.MockDaemonSessionClient.load).not.toHaveBeenCalled();
    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'standalone-resync',
      sessionContext: { kind: 'standalone' },
      workspaceCwd: undefined,
      standaloneSession: {
        workingDirectory: { state: 'ready' },
      },
    });
  });

  it('clears restored active prompts when epoch reload is idle', async () => {
    const reloaded = createDeferred<void>();
    const firstSession = createMockSession({
      sessionId: 'session-epoch-idle',
      hasActivePrompt: true,
      events: async function* restoredPromptEpochReset() {
        yield {
          id: 6,
          v: 1,
          type: 'state_resync_required',
          data: { reason: 'epoch_reset' },
        } satisfies DaemonEvent;
      },
    });
    const reloadedSession = createMockSession({
      sessionId: 'session-epoch-idle',
      hasActivePrompt: false,
      events: createPendingEvents(reloaded),
    });
    sdkMocks.sessions.push(firstSession, reloadedSession);
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';

    function Harness() {
      promptStatus = useDaemonPromptStatus();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await reloaded.promise;
      await flushPromises();
    });

    expect(promptStatus).toBe('idle');
  });

  it('keeps restored active prompts streaming after retriable SSE errors', async () => {
    const streamFailed = createDeferred<void>();
    const session = createMockSession({
      hasActivePrompt: true,
      events: async function* restoredPromptThenRetriableError() {
        for (const event of [] as DaemonEvent[]) yield event;
        streamFailed.resolve();
        throw new Error('network reset');
      },
    });
    sdkMocks.sessions.push(session);
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';

    function Harness() {
      promptStatus = useDaemonPromptStatus();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1000,
      maxReconnectDelayMs: 1000,
    });
    await act(async () => {
      await streamFailed.promise;
      await flushPromises();
    });

    expect(promptStatus).toBe('streaming');
  });

  it('keeps locally submitted prompts active after retriable SSE errors', async () => {
    const accepted = createDeferred<NonBlockingPromptAccepted>();
    const streamFailed = createDeferred<void>();
    let callCount = 0;
    const events = vi.fn(async function* localPromptThenRetriableError(
      opts: { signal?: AbortSignal } = {},
    ) {
      callCount += 1;
      if (callCount === 1) {
        yield {
          id: 5,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'working' },
            },
          },
        } satisfies DaemonEvent;
        streamFailed.resolve();
        throw new Error('network reset');
      }
      await new Promise<void>((resolve) => {
        if (opts.signal?.aborted) {
          resolve();
          return;
        }
        opts.signal?.addEventListener('abort', () => resolve(), {
          once: true,
        });
      });
    });
    const session = createMockSession({
      submitPrompt: vi.fn(() => accepted.promise),
      events,
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonUiSessionActions | undefined;
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';

    function Harness() {
      actions = useDaemonActions();
      promptStatus = useDaemonPromptStatus();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    const providerActions = requireActions(actions);

    await act(async () => {
      void providerActions.sendPrompt('keep running');
      accepted.resolve({ promptId: 'prompt-1', lastEventId: 10 });
      await streamFailed.promise;
      await wait(20);
      await flushPromises();
    });

    expect(events).toHaveBeenCalledTimes(2);
    expect(events.mock.calls[1]?.[0]).toMatchObject({
      sseConnectReason: 'transport_error',
    });
    expect(promptStatus).not.toBe('idle');
  });

  it('keeps restored active prompts streaming after resync requests', async () => {
    const resyncSeen = createDeferred<void>();
    const reloaded = createDeferred<void>();
    const reloadedEvents = vi.fn(createPendingEvents(reloaded));
    const session = createMockSession({
      sessionId: 'session-restored-resync',
      hasActivePrompt: true,
      events: async function* restoredPromptThenResync() {
        resyncSeen.resolve();
        yield {
          id: 6,
          v: 1,
          type: 'state_resync_required',
          data: { reason: 'epoch_reset' },
        } satisfies DaemonEvent;
      },
    });
    const reloadedSession = createMockSession({
      sessionId: 'session-restored-resync',
      hasActivePrompt: true,
      events: reloadedEvents,
    });
    sdkMocks.sessions.push(session, reloadedSession);
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';

    function Harness() {
      promptStatus = useDaemonPromptStatus();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1000,
      maxReconnectDelayMs: 1000,
    });
    await act(async () => {
      await resyncSeen.promise;
      await reloaded.promise;
      await flushPromises();
    });

    expect(promptStatus).toBe('streaming');
    expect(reloadedEvents.mock.calls[0]?.[0]).toMatchObject({
      sseConnectReason: 'state_resync',
    });
  });

  it('does not infer active prompts from replayed user turns without terminal events', async () => {
    const session = createMockSession({
      replaySnapshot: {
        compactedReplay: [
          {
            id: 1,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'replayed prompt' },
              },
            },
          },
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';

    function Harness() {
      promptStatus = useDaemonPromptStatus();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(promptStatus).toBe('idle');
  });

  it('finishes replayed assistant streaming when replay ends with turn_error', async () => {
    const session = createMockSession({
      replaySnapshot: {
        compactedReplay: [
          {
            id: 1,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'partial replay' },
              },
            },
          },
          {
            id: 2,
            v: 1,
            type: 'turn_error',
            data: { message: 'model overloaded' },
          },
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    let streamingState: ReturnType<typeof useDaemonStreamingState> = 'idle';
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      streamingState = useDaemonStreamingState();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(streamingState).toBe('idle');
    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'partial replay', streaming: false },
      {
        kind: 'error',
        text: 'model overloaded',
        source: 'turn_error',
      },
    ]);
  });

  it('finishes each completed turn in replay snapshots', async () => {
    const session = createMockSession({
      replaySnapshot: {
        compactedReplay: [
          {
            id: 1,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'first done' },
              },
            },
          },
          {
            id: 2,
            v: 1,
            type: 'turn_complete',
            data: { stopReason: 'end_turn' },
          },
          {
            id: 3,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'second done' },
              },
            },
          },
          {
            id: 4,
            v: 1,
            type: 'turn_complete',
            data: { stopReason: 'end_turn' },
          },
        ],
        liveJournal: [
          {
            id: 5,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'still running' },
              },
            },
          },
        ],
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(blocks.filter((block) => block.kind === 'assistant')).toMatchObject([
      { text: 'first done', streaming: false },
      { text: 'second done', streaming: false },
      { text: 'still running', streaming: true },
    ]);
  });

  it('publishes a settlement when a replayed terminal settles a bound prompt', async () => {
    // A ring eviction mid-turn reloads the session; the turn's terminal then
    // arrives through the replay snapshot instead of the live stream. The
    // snapshot is released after injection and SSE resumes from `lastEventId`,
    // so the replay branch is the only place this settlement can be published.
    const { sessions, resyncGate, reloaded } = createResyncReplayFixture({
      sessionId: 'session-settle-replay',
      reason: 'ring_evicted',
      terminalStopReason: 'end_turn',
    });
    sdkMocks.sessions.push(...sessions);
    const settlements: DaemonPromptSettledEvent[] = [];
    let actions: DaemonUiSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      useDaemonPromptSettled((event) => {
        settlements.push(event);
      });
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });

    let prompt: Promise<unknown> | undefined;
    await act(async () => {
      prompt = requireActions(actions).sendPrompt('hello');
      await flushPromises();
    });
    expect(settlements).toEqual([]);

    await act(async () => {
      resyncGate.resolve();
      await reloaded.promise;
      await flushPromises();
    });

    const pending = prompt;
    if (!pending) throw new Error('prompt was not started');
    await act(async () => {
      await expect(pending).resolves.toEqual({ stopReason: 'end_turn' });
      await flushPromises();
    });

    expect(settlements).toEqual([
      {
        sessionId: 'session-settle-replay',
        promptId: 'prompt-1',
        outcome: 'completed',
        stopReason: 'end_turn',
        replay: true,
      },
    ]);
  });

  it('publishes the replayed terminal when an epoch reset discards the binding', async () => {
    // `requestEpochResetReload` deletes the ActivePrompt before the reload, so
    // `settleActivePromptFromTurnEvent` returns false for the replayed
    // terminal; the admission-key gate must still publish it.
    const { sessions, resyncGate, reloaded } = createResyncReplayFixture({
      sessionId: 'session-settle-epoch',
      reason: 'epoch_reset',
      terminalStopReason: 'end_turn',
    });
    sdkMocks.sessions.push(...sessions);
    const settlements: DaemonPromptSettledEvent[] = [];
    let actions: DaemonUiSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      useDaemonPromptSettled((event) => {
        settlements.push(event);
      });
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });

    let prompt: Promise<unknown> | undefined;
    await act(async () => {
      prompt = requireActions(actions).sendPrompt('hello');
      await flushPromises();
    });
    expect(settlements).toEqual([]);

    await act(async () => {
      resyncGate.resolve();
      await reloaded.promise;
      await flushPromises();
    });

    // The epoch reset aborts the local binding, so the submitter's promise
    // resolves as `cancelled` while the replayed terminal publishes a
    // `completed` settlement. Pin the cancelled resolution so the
    // contradiction is observable instead of silently discarded.
    const pending = prompt;
    if (!pending) throw new Error('prompt was not started');
    await act(async () => {
      await expect(pending).resolves.toEqual({ stopReason: 'cancelled' });
      await flushPromises();
    });

    expect(settlements).toEqual([
      {
        sessionId: 'session-settle-epoch',
        promptId: 'prompt-1',
        outcome: 'completed',
        stopReason: 'end_turn',
        replay: true,
      },
    ]);
  });

  it('publishes a replayed cancelled terminal after the prompt was cancelled', async () => {
    // `cancel()` removes the ActivePrompt (deletes it in `finally`) but the
    // admission key survives; a `turn_complete{stopReason:'cancelled'}` that
    // only reaches the client through replay must still be published.
    const resyncGate = createDeferred<void>();
    const reloaded = createDeferred<void>();
    const firstSession = createMockSession({
      sessionId: 'session-settle-cancel',
      submitPrompt: vi.fn(async () => ({
        promptId: 'prompt-1',
        lastEventId: 9,
      })),
      events: async function* cancelThenResync(
        opts: { signal?: AbortSignal } = {},
      ) {
        await Promise.race([
          resyncGate.promise,
          new Promise<void>((resolve) =>
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          ),
        ]);
        if (opts.signal?.aborted) return;
        yield {
          id: 10,
          v: 1,
          type: 'state_resync_required',
          data: { reason: 'ring_evicted' },
        } satisfies DaemonEvent;
      },
    });
    const reloadedSession = createMockSession({
      sessionId: 'session-settle-cancel',
      events: createPendingEvents(reloaded),
      replaySnapshot: {
        compactedReplay: [
          {
            id: 11,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'replayed answer' },
              },
            },
          },
          {
            id: 12,
            v: 1,
            type: 'turn_complete',
            data: { promptId: 'prompt-1', stopReason: 'cancelled' },
          },
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(firstSession, reloadedSession);
    const settlements: DaemonPromptSettledEvent[] = [];
    let actions: DaemonUiSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      useDaemonPromptSettled((event) => {
        settlements.push(event);
      });
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });

    let prompt: Promise<unknown> | undefined;
    await act(async () => {
      prompt = requireActions(actions).sendPrompt('hello');
      await flushPromises();
    });
    await act(async () => {
      await requireActions(actions).cancel();
      await flushPromises();
    });
    expect(settlements).toEqual([]);

    await act(async () => {
      resyncGate.resolve();
      await reloaded.promise;
      await flushPromises();
    });

    // `cancel()` aborts the local binding, so the submitter's promise resolves
    // `cancelled` — matching the replayed `cancelled` settlement below. Observe
    // the promise to keep this consistent with the resync siblings above.
    const pending = prompt;
    if (!pending) throw new Error('prompt was not started');
    await act(async () => {
      await expect(pending).resolves.toEqual({ stopReason: 'cancelled' });
      await flushPromises();
    });

    expect(settlements).toEqual([
      {
        sessionId: 'session-settle-cancel',
        promptId: 'prompt-1',
        outcome: 'cancelled',
        stopReason: 'cancelled',
        replay: true,
      },
    ]);
  });

  it('does not publish settlements when a first attach replays a finished turn', async () => {
    // Ordinary history loading stays silent: with no locally bound prompt the
    // replay branch settles nothing, so it must not publish either.
    const session = createMockSession({
      replaySnapshot: {
        compactedReplay: [
          {
            id: 1,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'already finished' },
              },
            },
          },
          {
            id: 2,
            v: 1,
            type: 'turn_complete',
            data: { promptId: 'prompt-1', stopReason: 'end_turn' },
          },
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    const settlements: DaemonPromptSettledEvent[] = [];

    function Harness() {
      useDaemonPromptSettled((event) => {
        settlements.push(event);
      });
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });

    expect(settlements).toEqual([]);
  });

  it('defaults the settlement error code when a turn_error frame omits it', async () => {
    // `matchTurnEvent` rejects the submitter's promise with
    // `DaemonHttpError(500, data.code ?? 'turn_error', …)`. The published
    // settlement reports the same failure, so it must apply the same default
    // rather than dropping the field.
    const turnError = createDeferred<void>();
    const session = createMockSession({
      submitPrompt: vi.fn(async () => ({
        promptId: 'prompt-1',
        lastEventId: 10,
      })),
      events: async function* codelessTurnError(
        opts: { signal?: AbortSignal } = {},
      ) {
        await Promise.race([
          turnError.promise,
          new Promise<void>((resolve) =>
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          ),
        ]);
        if (opts.signal?.aborted) return;
        yield {
          v: 1,
          id: 11,
          type: 'turn_error',
          timestamp: '2025-01-01T00:00:00.000Z',
          sessionId: 'session-1',
          data: { promptId: 'prompt-1', message: 'Loop detected' },
        };
      },
    });
    sdkMocks.sessions.push(session);
    const settlements: DaemonPromptSettledEvent[] = [];
    let actions: DaemonUiSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      useDaemonPromptSettled((event) => {
        settlements.push(event);
      });
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });

    let rejection: unknown;
    await act(async () => {
      // Attach the handler up front: the terminal below rejects this promise
      // inside the provider's own flush, before any assertion can await it.
      const prompt = requireActions(actions).sendPrompt('hello');
      void prompt.catch((error: unknown) => {
        rejection = error;
      });
      await flushPromises();
    });

    await act(async () => {
      turnError.resolve();
      await flushPromises();
    });

    // One failure, two reports: the submitter's `DaemonHttpError` exposes the
    // code as `body`, the host's settlement as `error.code`. Both default to
    // `turn_error` when the frame carries no code.
    expect(rejection).toBeInstanceOf(DaemonHttpError);
    expect((rejection as DaemonHttpError).message).toBe('Loop detected');
    expect((rejection as DaemonHttpError).body).toBe('turn_error');
    expect(settlements).toEqual([
      {
        sessionId: 'session-1',
        promptId: 'prompt-1',
        outcome: 'failed',
        error: { message: 'Loop detected', code: 'turn_error' },
      },
    ]);
  });

  it('publishes one settlement when the same live terminal is delivered twice', async () => {
    // The wire can hand the same terminal over twice: a resumed stream
    // re-delivering its last frame, or a proxy re-emitting one. The live
    // publish is not gated on local admission — `promptSettledFromTurnEvent`
    // builds a settlement for any terminal carrying a prompt id — so the
    // published-key set in `publishPromptSettlement` is the only thing keeping
    // one terminal from reaching hosts twice. Deleting its
    // `publishedPromptSettlementsRef.current.has(key)` early return turns this
    // red with two identical settlements.
    const terminalGate = createDeferred<void>();
    const session = createMockSession({
      sessionId: 'session-settle-dedupe',
      submitPrompt: vi.fn(async () => ({
        promptId: 'prompt-1',
        lastEventId: 10,
      })),
      events: async function* duplicatedTerminal(
        opts: { signal?: AbortSignal } = {},
      ) {
        await Promise.race([
          terminalGate.promise,
          new Promise<void>((resolve) =>
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          ),
        ]);
        if (opts.signal?.aborted) return;
        yield {
          id: 11,
          v: 1,
          type: 'turn_complete',
          promptId: 'prompt-1',
          data: { promptId: 'prompt-1', stopReason: 'end_turn' },
        } satisfies DaemonEvent;
        yield {
          id: 12,
          v: 1,
          type: 'turn_complete',
          promptId: 'prompt-1',
          data: { promptId: 'prompt-1', stopReason: 'end_turn' },
        } satisfies DaemonEvent;
        await new Promise<void>((resolve) =>
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        );
      },
    });
    sdkMocks.sessions.push(session);
    const settlements: DaemonPromptSettledEvent[] = [];
    let actions: DaemonUiSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      useDaemonPromptSettled((event) => {
        settlements.push(event);
      });
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });

    let prompt: Promise<unknown> | undefined;
    await act(async () => {
      prompt = requireActions(actions).sendPrompt('hello');
      await flushPromises();
    });
    expect(settlements).toEqual([]);

    await act(async () => {
      terminalGate.resolve();
      await flushPromises();
    });

    const pending = prompt;
    if (!pending) throw new Error('prompt was not started');
    await act(async () => {
      await expect(pending).resolves.toEqual({ stopReason: 'end_turn' });
      await flushPromises();
    });

    // Both frames settled the same `(sessionId, promptId)`; only one is
    // published, and the submitter's own promise resolves once.
    expect(settlements).toEqual([
      {
        sessionId: 'session-settle-dedupe',
        promptId: 'prompt-1',
        outcome: 'completed',
        stopReason: 'end_turn',
      },
    ]);
  });

  it('carries the terminal frame originator on the settlement', async () => {
    // The composer's take-back of a cancelled prompt recognises its own turn
    // by this stamp when the cancel cut the admission response short, so the
    // envelope's `originatorClientId` must survive into the settlement.
    const terminalGate = createDeferred<void>();
    const session = createMockSession({
      sessionId: 'session-settle-originator',
      submitPrompt: vi.fn(async () => ({
        promptId: 'prompt-1',
        lastEventId: 10,
      })),
      events: async function* stampedTerminal(
        opts: { signal?: AbortSignal } = {},
      ) {
        await Promise.race([
          terminalGate.promise,
          new Promise<void>((resolve) =>
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          ),
        ]);
        if (opts.signal?.aborted) return;
        yield {
          id: 11,
          v: 1,
          type: 'turn_complete',
          promptId: 'prompt-1',
          originatorClientId: 'client-submitter',
          data: { promptId: 'prompt-1', stopReason: 'cancelled' },
        } satisfies DaemonEvent;
        await new Promise<void>((resolve) =>
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        );
      },
    });
    sdkMocks.sessions.push(session);
    const settlements: DaemonPromptSettledEvent[] = [];
    let actions: DaemonUiSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      useDaemonPromptSettled((event) => {
        settlements.push(event);
      });
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });

    let prompt: Promise<unknown> | undefined;
    await act(async () => {
      prompt = requireActions(actions).sendPrompt('hello');
      await flushPromises();
    });
    await act(async () => {
      terminalGate.resolve();
      await flushPromises();
    });
    const pending = prompt;
    if (!pending) throw new Error('prompt was not started');
    await act(async () => {
      await expect(pending).resolves.toEqual({ stopReason: 'cancelled' });
      await flushPromises();
    });

    expect(settlements).toEqual([
      {
        sessionId: 'session-settle-originator',
        promptId: 'prompt-1',
        originatorClientId: 'client-submitter',
        outcome: 'cancelled',
        stopReason: 'cancelled',
      },
    ]);
  });

  it('withholds the live settlement while a journal repair targets the same prompt', async () => {
    // The load arms a live-journal repair for `prompt-live` and the same
    // prompt's terminal then arrives on the live stream. Publishing there
    // would certify the truncated projection as the turn's final message, and
    // the key burn makes it uncorrectable, so the live path withholds it until
    // the repair resolves. Dropping `!repairTargetsTerminal` from the publish
    // condition turns this red.
    const terminalGate = createDeferred<void>();
    const initialSession = createMockSession({
      sessionId: 'session-settle-repair',
      hasActivePrompt: true,
      lastEventId: 5,
      replaySnapshot: {
        compactedReplay: [],
        liveJournal: [
          {
            v: 1,
            type: 'history_truncated',
            promptId: 'prompt-live',
            data: {
              reason: 'replay_window_exceeded',
              scope: 'live_journal',
              truncatedEvents: 2,
              retainedEvents: 1,
              maxBytes: 512,
              maxEvents: 1,
              fullTranscriptAvailable: true,
            },
          },
          {
            id: 5,
            v: 1,
            type: 'session_update',
            promptId: 'prompt-live',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'retained tail' },
              },
            },
          },
        ],
      },
      events: async function* matchingTerminal(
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
        yield {
          id: 6,
          v: 1,
          type: 'turn_complete',
          promptId: 'prompt-live',
          data: { promptId: 'prompt-live', stopReason: 'end_turn' },
        } satisfies DaemonEvent;
        await new Promise<void>((resolve) =>
          options.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        );
      },
    });
    // The repair reload reads the whole turn back. Its replay publishes
    // nothing here either — the prompt was never locally bound — so the
    // assertion below cannot be satisfied by a second, post-repair publish.
    const repairedSession = createMockSession({
      sessionId: 'session-settle-repair',
      lastEventId: 7,
      replaySnapshot: {
        compactedReplay: [
          {
            id: 4,
            v: 1,
            type: 'session_update',
            promptId: 'prompt-live',
            data: {
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'long prompt' },
              },
            },
          },
          {
            id: 5,
            v: 1,
            type: 'session_update',
            promptId: 'prompt-live',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'repaired answer' },
              },
            },
          },
          {
            id: 6,
            v: 1,
            type: 'turn_complete',
            promptId: 'prompt-live',
            data: { promptId: 'prompt-live', stopReason: 'end_turn' },
          },
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(initialSession, repairedSession);
    const settlements: DaemonPromptSettledEvent[] = [];

    function Harness() {
      useDaemonPromptSettled((event) => {
        settlements.push(event);
      });
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      terminalGate.resolve();
      await flushPromises();
      await flushTranscriptDispatch();
    });

    expect(settlements).toEqual([]);
    // Positive control: the episode really was armed for this prompt, and the
    // terminal really did trigger the repair reload rather than being ignored.
    await act(async () => {
      await vi.waitFor(() =>
        expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(2),
      );
      await flushPromises();
    });
    // Current behavior, not desired, pinned deliberately: the replay publish is
    // gated on local admission and this prompt was never admitted, so the
    // settlement the live path withheld is never re-published (#12230).
    expect(settlements).toEqual([]);
  });

  it('useOptionalDaemonPromptSettled is a no-op outside a provider, delivers inside one, and tracks updated listeners', async () => {
    // 1) Outside DaemonSessionProvider: must not throw.
    const orphanContainer = document.createElement('div');
    document.body.append(orphanContainer);
    const orphanRoot = createRoot(orphanContainer);
    function OrphanHarness() {
      useOptionalDaemonPromptSettled(() => {});
      return null;
    }
    try {
      await act(async () => {
        orphanRoot.render(<OrphanHarness />);
      });
    } finally {
      await act(async () => {
        orphanRoot.unmount();
      });
      orphanContainer.remove();
    }

    // 2) Inside DaemonSessionProvider: receives fired settlement, and after
    // re-rendering with a new listener, the latest listener receives the next.
    const firstBatch: DaemonPromptSettledEvent[] = [];
    const secondBatch: DaemonPromptSettledEvent[] = [];
    let currentListener = (event: DaemonPromptSettledEvent) => {
      firstBatch.push(event);
    };
    let rerenderHarness!: () => void;
    let actions: DaemonUiSessionActions | undefined;
    const firstGate = createDeferred<void>();
    const secondGate = createDeferred<void>();
    let submitCount = 0;
    const session = createMockSession({
      sessionId: 'session-optional-settled',
      submitPrompt: vi.fn(async () => {
        submitCount += 1;
        return {
          promptId: `prompt-${submitCount}`,
          lastEventId: submitCount * 10 - 1,
        };
      }),
      events: async function* twoSettlements(
        opts: { signal?: AbortSignal } = {},
      ) {
        const waitGate = (gate: Promise<void>) =>
          Promise.race([
            gate,
            new Promise<void>((resolve) =>
              opts.signal?.addEventListener('abort', () => resolve(), {
                once: true,
              }),
            ),
          ]);
        await waitGate(firstGate.promise);
        if (opts.signal?.aborted) return;
        yield {
          id: 10,
          v: 1,
          type: 'turn_complete' as const,
          data: { promptId: 'prompt-1', stopReason: 'end_turn' },
        };
        await waitGate(secondGate.promise);
        if (opts.signal?.aborted) return;
        yield {
          id: 20,
          v: 1,
          type: 'turn_complete' as const,
          data: { promptId: 'prompt-2', stopReason: 'end_turn' },
        };
      },
    });
    sdkMocks.sessions.push(session);

    function ProviderHarness() {
      const [, bump] = useState(0);
      rerenderHarness = () => bump((n) => n + 1);
      actions = useDaemonActions();
      useOptionalDaemonPromptSettled(currentListener);
      return null;
    }

    await renderWithProvider(<ProviderHarness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });

    let firstPrompt: Promise<unknown> | undefined;
    await act(async () => {
      firstPrompt = requireActions(actions).sendPrompt('first');
      await flushPromises();
    });
    await act(async () => {
      firstGate.resolve();
      await expect(firstPrompt).resolves.toEqual({ stopReason: 'end_turn' });
      await flushPromises();
    });
    expect(firstBatch).toEqual([
      {
        sessionId: 'session-optional-settled',
        promptId: 'prompt-1',
        outcome: 'completed',
        stopReason: 'end_turn',
      },
    ]);

    // Swap listener and trigger a second settlement.
    currentListener = (event: DaemonPromptSettledEvent) => {
      secondBatch.push(event);
    };
    await act(async () => {
      rerenderHarness();
    });
    let secondPrompt: Promise<unknown> | undefined;
    await act(async () => {
      secondPrompt = requireActions(actions).sendPrompt('second');
      await flushPromises();
    });
    await act(async () => {
      secondGate.resolve();
      await expect(secondPrompt).resolves.toEqual({ stopReason: 'end_turn' });
      await flushPromises();
    });
    expect(firstBatch).toHaveLength(1);
    expect(secondBatch).toEqual([
      {
        sessionId: 'session-optional-settled',
        promptId: 'prompt-2',
        outcome: 'completed',
        stopReason: 'end_turn',
      },
    ]);
  });

  it('does not let replay state events overwrite fresh connection status', async () => {
    sdkMocks.workspaceProviders.mockResolvedValueOnce({
      v: 1,
      workspaceCwd: '/mock-workspace',
      initialized: true,
      current: { authType: 'openai', modelId: 'provider-model' },
      providers: [
        {
          kind: 'model_provider',
          status: 'ok',
          authType: 'openai',
          current: true,
          models: [
            {
              modelId: 'provider-model',
              name: 'Provider Model',
              contextLimit: 1000,
              isCurrent: true,
            },
            {
              modelId: 'fresh-model',
              name: 'Fresh Model',
              contextLimit: 2000,
              isCurrent: false,
            },
          ],
        },
      ],
    });
    const session = createMockSession({
      context: vi.fn(async () => ({
        v: 1 as const,
        sessionId: 'session-1',
        workspaceCwd: '/mock-workspace',
        state: {
          modes: { currentModeId: 'fresh-mode' },
          models: { currentModelId: 'fresh-model' },
        },
      })),
      supportedCommands: vi.fn(async () => ({
        v: 1 as const,
        sessionId: 'session-1',
        availableCommands: [
          {
            name: 'fresh-command',
            description: 'Fresh command',
            input: null,
            _meta: { source: 'builtin' },
          },
        ],
        availableSkills: ['fresh-skill'],
      })),
      replaySnapshot: {
        compactedReplay: [
          {
            id: 1,
            v: 1,
            type: 'approval_mode_changed',
            data: { next: 'stale-mode' },
          },
          {
            id: 2,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'available_commands_update',
                availableCommands: [
                  {
                    name: 'stale-command',
                    description: 'Stale command',
                    input: null,
                    _meta: { source: 'builtin' },
                  },
                ],
                availableSkills: ['stale-skill'],
              },
            },
          },
          {
            id: 3,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'replayed answer' },
              },
            },
          },
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    let connection: DaemonConnectionState | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      connection = useDaemonConnection();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'assistant',
          text: 'replayed answer',
        }),
      ]),
    );
    expect(connection).toMatchObject({
      currentMode: 'fresh-mode',
      currentModel: 'fresh-model',
      contextWindow: 2000,
      skills: ['fresh-skill'],
    });
    expect(connection?.commands?.map((command) => command.name)).toEqual([
      'fresh-command',
      'fresh-skill',
    ]);
  });

  it('uses providers current model when session context has no model', async () => {
    sdkMocks.workspaceProviders.mockResolvedValueOnce({
      v: 1,
      workspaceCwd: '/mock-workspace',
      initialized: true,
      current: { authType: 'openai', modelId: 'provider-default' },
      providers: [
        {
          kind: 'model_provider',
          status: 'ok',
          authType: 'openai',
          current: true,
          models: [
            {
              modelId: 'provider-default',
              name: 'Provider Default',
              contextLimit: 4096,
              isCurrent: true,
            },
          ],
        },
      ],
    });
    const session = createMockSession({
      context: vi.fn(async () => ({
        v: 1 as const,
        sessionId: 'session-1',
        workspaceCwd: '/mock-workspace',
        state: { modes: { currentModeId: 'default' } },
      })),
    });
    sdkMocks.sessions.push(session);
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection).toMatchObject({
      currentModel: 'provider-default',
      contextWindow: 4096,
    });
  });

  it('seeds tokenCount from the latest replay usage on attach', async () => {
    const session = createMockSession({
      replaySnapshot: {
        compactedReplay: [
          {
            id: 1,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'old answer' },
                _meta: { usage: { inputTokens: 11_000, totalTokens: 12_000 } },
              },
            },
          },
          {
            id: 2,
            v: 1,
            type: 'turn_complete',
            data: { stopReason: 'end_turn' },
          },
          {
            id: 3,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'latest answer' },
                _meta: { usage: { inputTokens: 23_000, totalTokens: 25_000 } },
              },
            },
          },
          {
            id: 4,
            v: 1,
            type: 'turn_complete',
            data: { stopReason: 'end_turn' },
          },
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection?.tokenCount).toBe(23_000);
    expect(connection?.tokenUsage).toEqual({
      inputTokens: 23_000,
      totalTokens: 25_000,
    });
  });

  it('keeps the in-memory tokenCount across SSE re-subscribe when replay has no usage', async () => {
    const events = vi.fn(async function* usageThenReusableEvents(
      opts: { signal?: AbortSignal } = {},
    ) {
      if (events.mock.calls.length === 1) {
        const event: DaemonEvent = {
          id: 5,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'counted' },
              _meta: { usage: { inputTokens: 7_000, totalTokens: 7_500 } },
            },
          },
        };
        yield event;
        return;
      }
      await new Promise<void>((resolve) => {
        if (opts.signal?.aborted) {
          resolve();
          return;
        }
        opts.signal?.addEventListener('abort', () => resolve(), {
          once: true,
        });
      });
      yield* [];
    });
    const session = createMockSession({ events });
    sdkMocks.sessions.push(session);
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await wait(5);
      await flushPromises();
    });

    // The stream ended once and the provider re-subscribed on the same
    // session object; its (empty) original replay snapshot must not reset
    // the live count.
    expect(events).toHaveBeenCalledTimes(2);
    expect(connection?.tokenCount).toBe(7_000);
    expect(connection?.tokenUsage).toEqual({
      inputTokens: 7_000,
      totalTokens: 7_500,
    });
  });

  it('resets tokenCount when reconnect attaches a different session without replay usage', async () => {
    const firstEvents = createClosableEvents();
    const firstSession = createMockSession({
      sessionId: 'session-usage-a',
      events: async function* usageThenGoneEvents() {
        const event: DaemonEvent = {
          id: 5,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'counted' },
              _meta: { usage: { inputTokens: 7_000, totalTokens: 7_500 } },
            },
          },
        };
        yield event;
        await firstEvents.closed.promise;
        yield* [];
        throw Object.assign(new Error('missing session'), { status: 404 });
      },
    });
    const secondSession = createMockSession({
      sessionId: 'session-usage-b',
      events: createIdleEvents(),
    });
    sdkMocks.sessions.push(firstSession, secondSession);
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await flushPromises();
    });
    expect(connection?.tokenCount).toBe(7_000);
    expect(connection?.tokenUsage).toEqual({
      inputTokens: 7_000,
      totalTokens: 7_500,
    });

    firstEvents.close();
    await act(async () => {
      await wait(20);
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'disconnected',
      error: 'missing session',
    });
    expect(connection?.missingSession).not.toBe(true);
    expect(connection?.sessionId).toBeUndefined();
  });

  it('bumps workspace event signals from replay snapshot events', async () => {
    const session = createMockSession({
      replaySnapshot: {
        compactedReplay: [
          {
            id: 1,
            v: 1,
            type: 'memory_changed',
            data: {
              scope: 'workspace',
              filePath: '/mock-workspace/QWEN.md',
              mode: 'append',
              bytesWritten: 12,
            },
          },
          {
            id: 2,
            v: 1,
            type: 'agent_changed',
            data: {
              change: 'updated',
              name: 'reviewer',
              level: 'project',
            },
          },
          {
            id: 3,
            v: 1,
            type: 'artifact_changed',
            data: {
              sessionId: 'session-1',
              change: { action: 'removed', artifactId: 'artifact-1' },
            },
          },
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    let signals: DaemonWorkspaceEventSignals | undefined;

    function Harness() {
      signals = useDaemonWorkspaceEventSignals();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(signals).toMatchObject({
      memoryVersion: 1,
      agentsVersion: 1,
      toolsVersion: 0,
      mcpVersion: 0,
      artifactsVersion: 0,
      initVersion: 0,
      authVersion: 0,
    });
  });

  it.each([
    {
      callId: 'mcp-app-success',
      terminalStatus: 'completed',
      expectedPrompt: 'idle',
    },
    {
      callId: 'mcp-app-error',
      terminalStatus: 'failed',
      expectedPrompt: 'idle',
    },
    {
      callId: 'model-tool-call',
      terminalStatus: 'completed',
      expectedPrompt: 'streaming',
    },
  ])(
    'keeps model activity separate from $callId tool updates',
    async ({ callId, terminalStatus, expectedPrompt }) => {
      const startTool = createDeferred<void>();
      const finishTool = createDeferred<void>();
      const session = createMockSession({
        replaySnapshot: createTextReplaySnapshot('Model answer completed'),
        events: async function* appToolEvents(
          opts: { signal?: AbortSignal } = {},
        ) {
          await startTool.promise;
          if (opts.signal?.aborted) return;
          yield {
            id: 3,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: callId,
                title: 'Get embed token',
                status: 'in_progress',
              },
            },
          };
          await finishTool.promise;
          if (opts.signal?.aborted) return;
          yield {
            id: 4,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: callId,
                status: terminalStatus,
              },
            },
          };
          yield* createPendingEvents(createDeferred<void>())(opts);
        },
      });
      sdkMocks.sessions.push(session);
      let promptStatus: ReturnType<typeof useDaemonPromptStatus> | undefined;
      let streaming: ReturnType<typeof useDaemonStreamingState> | undefined;
      let blocks: readonly DaemonTranscriptBlock[] = [];
      function Harness() {
        promptStatus = useDaemonPromptStatus();
        streaming = useDaemonStreamingState();
        blocks = useDaemonTranscriptBlocks();
        return null;
      }
      await renderWithProvider(<Harness />, { autoConnect: true });
      expect(promptStatus).toBe('idle');
      await act(async () => {
        startTool.resolve();
        await flushPromises();
        await flushTranscriptDispatch();
      });
      expect(blocks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'tool',
            toolCallId: callId,
            status: 'in_progress',
          }),
        ]),
      );
      expect(promptStatus).toBe(expectedPrompt);
      if (expectedPrompt === 'idle') expect(streaming).toBe('idle');
      else expect(streaming).not.toBe('idle');
      await act(async () => {
        finishTool.resolve();
        await flushPromises();
        await flushTranscriptDispatch();
      });
      expect(blocks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'tool',
            toolCallId: callId,
            status: terminalStatus,
          }),
        ]),
      );
      expect(promptStatus).toBe(expectedPrompt);
      if (expectedPrompt === 'idle') expect(streaming).toBe('idle');
    },
  );

  it('finishes passive assistant streaming when no prompt action is active', async () => {
    vi.useFakeTimers();
    try {
      const session = createMockSession({
        events: async function* passiveAssistantEvents(
          opts: { signal?: AbortSignal } = {},
        ) {
          yield {
            id: 9,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'passive' },
              },
            },
          };
          await new Promise<void>((resolve) => {
            if (opts.signal?.aborted) {
              resolve();
              return;
            }
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
        },
      });
      sdkMocks.sessions.push(session);
      let blocks: readonly DaemonTranscriptBlock[] = [];

      function Harness() {
        blocks = useDaemonTranscriptBlocks();
        return null;
      }

      await renderWithProvider(<Harness />, { autoConnect: true });
      await act(async () => {
        await flushPromises();
        // Advance through the transcript batching window so the passive
        // assistant chunk lands before asserting.
        await vi.advanceTimersByTimeAsync(20);
        await flushPromises();
      });
      expect(blocks).toMatchObject([
        { kind: 'assistant', text: 'passive', streaming: true },
      ]);

      await act(async () => {
        vi.advanceTimersByTime(3000);
        await flushPromises();
      });

      expect(blocks).toMatchObject([
        { kind: 'assistant', text: 'passive', streaming: false },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('observed turn loading across silent tool gaps (#9487)', () => {
    // An observer pane is one that did not submit the running prompt — a
    // refreshed page, a second tab, a split pane, or a turn driven by a
    // scheduler. It only has the event stream to go on, and a single tool call
    // routinely runs far longer than the passive settle window without
    // emitting anything.
    function createObservedSparseTurnSession(
      silentToolGap: { promise: Promise<void> },
      sessionId?: string,
    ) {
      return createMockSession({
        sessionId,
        events: async function* observedSparseTurn(
          opts: { signal?: AbortSignal } = {},
        ) {
          yield {
            id: 9,
            v: 1,
            type: 'session_update',
            originatorClientId: 'client-other',
            data: {
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'run long task' },
              },
            },
          };
          yield {
            id: 10,
            v: 1,
            type: 'session_update',
            originatorClientId: 'client-other',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'starting' },
              },
            },
          };
          await new Promise<void>((resolve) => {
            if (opts.signal?.aborted) {
              resolve();
              return;
            }
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
            void silentToolGap.promise.then(() => resolve());
          });
          if (opts.signal?.aborted) return;
          yield {
            id: 11,
            v: 1,
            type: 'turn_complete',
            timestamp: '2025-01-01T00:00:00.000Z',
            sessionId: 'session-1',
            data: { stopReason: 'end_turn' },
          };
          await new Promise<void>((resolve) => {
            if (opts.signal?.aborted) {
              resolve();
              return;
            }
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
        },
      });
    }

    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';
    let streamingState: ReturnType<typeof useDaemonStreamingState> = 'idle';
    let actions: DaemonSessionActions | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      promptStatus = useDaemonPromptStatus();
      streamingState = useDaemonStreamingState();
      actions = useDaemonActions();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    const streamingAssistantBlocks = () =>
      blocks.filter(
        (block) => block.kind === 'assistant' && block.streaming === true,
      );

    beforeEach(() => {
      promptStatus = 'idle';
      streamingState = 'idle';
      actions = undefined;
      blocks = [];
    });

    it('closes a chunk still buffered when the daemon settles the turn', async () => {
      vi.useFakeTimers();
      try {
        // The backstop reads the store to decide what to close, but transcript
        // events are batched for TRANSCRIPT_DISPATCH_BATCH_MS. A chunk burst
        // still inside that window when live state flips must be folded into
        // the block this settle closes — otherwise it lands after the
        // `assistant.done`, the reducer mints a fresh streaming block, and
        // nothing is left to close it: the message keeps a streaming cursor
        // for the life of the pane.
        const tailGate = createDeferred<void>();
        const chunk = (id: number, text: string) => ({
          id,
          v: 1,
          type: 'session_update',
          originatorClientId: 'client-other',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text },
            },
          },
        });
        sdkMocks.sessions.push(
          createMockSession({
            events: async function* bufferedTail(
              opts: { signal?: AbortSignal } = {},
            ) {
              yield chunk(9, 'starting');
              await tailGate.promise;
              yield chunk(10, ' tail');
              await new Promise<void>((resolve) => {
                if (opts.signal?.aborted) {
                  resolve();
                  return;
                }
                opts.signal?.addEventListener('abort', () => resolve(), {
                  once: true,
                });
              });
            },
          }),
        );

        await renderWithProvider(<Harness />, { autoConnect: true });
        await act(async () => {
          await flushPromises();
          await vi.advanceTimersByTimeAsync(20);
          await flushPromises();
        });
        expect(streamingAssistantBlocks()).toHaveLength(1);

        await act(async () => {
          actions?.setDaemonActivePrompt(true);
          await flushPromises();
        });

        // Release the tail chunk but do not advance the batch window, so it is
        // still buffered when the daemon reports the turn finished.
        await act(async () => {
          tailGate.resolve();
          await flushPromises();
          actions?.setDaemonActivePrompt(false);
          await flushPromises();
        });

        await act(async () => {
          await vi.advanceTimersByTimeAsync(60_000);
          await flushPromises();
        });

        expect(promptStatus).toBe('idle');
        expect(streamingAssistantBlocks()).toEqual([]);
        // Folded, not discarded: a settle that dropped the pending batch
        // instead of flushing it would also leave no streaming block, while
        // silently losing the tail of the final assistant message.
        expect(
          blocks.some(
            (block) =>
              block.kind === 'assistant' && block.text.includes(' tail'),
          ),
        ).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps the pane loading while the daemon reports the prompt in flight', async () => {
      vi.useFakeTimers();
      try {
        const silentToolGap = createDeferred<void>();
        sdkMocks.sessions.push(createObservedSparseTurnSession(silentToolGap));

        await renderWithProvider(<Harness />, { autoConnect: true });
        await act(async () => {
          await flushPromises();
          await vi.advanceTimersByTimeAsync(20);
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');

        // The workspace live-state poll says the turn is still running.
        await act(async () => {
          actions?.setDaemonActivePrompt(true);
          await flushPromises();
        });

        // A long tool call goes quiet well past the passive settle window.
        await act(async () => {
          vi.advanceTimersByTime(10_000);
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');
        expect(streamingState).not.toBe('idle');

        await act(async () => {
          silentToolGap.resolve();
          await flushPromises();
          await vi.advanceTimersByTimeAsync(20);
          await flushPromises();
        });
        expect(promptStatus).toBe('idle');
        expect(streamingState).toBe('idle');
      } finally {
        vi.useRealTimers();
      }
    });

    it('settles on the daemon reporting the prompt finished without a terminal event', async () => {
      vi.useFakeTimers();
      try {
        // Backstop for terminal events that never arrive (dropped stream,
        // daemon restart mid-turn): the turn never emits turn_complete here.
        const silentToolGap = createDeferred<void>();
        sdkMocks.sessions.push(createObservedSparseTurnSession(silentToolGap));

        await renderWithProvider(<Harness />, { autoConnect: true });
        await act(async () => {
          await flushPromises();
          await vi.advanceTimersByTimeAsync(20);
          await flushPromises();
        });
        await act(async () => {
          actions?.setDaemonActivePrompt(true);
          await flushPromises();
        });
        await act(async () => {
          vi.advanceTimersByTime(10_000);
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');

        await act(async () => {
          actions?.setDaemonActivePrompt(false);
          await flushPromises();
        });
        expect(promptStatus).toBe('idle');
        expect(streamingState).toBe('idle');
      } finally {
        vi.useRealTimers();
      }
    });

    it('survives a replay_complete that lands mid-turn', async () => {
      vi.useFakeTimers();
      try {
        // Reconnecting mid-turn replays history and ends with
        // replay_complete. That means "history caught up", not "turn
        // finished" — and inside a long silent tool call there is no next
        // event to revive the indicator, so settling here would drop it for
        // the rest of the turn.
        const silentToolGap = createDeferred<void>();
        const replayGate = createDeferred<void>();
        const session = createMockSession({
          events: async function* replayThenSilence(
            opts: { signal?: AbortSignal } = {},
          ) {
            yield {
              id: 9,
              v: 1,
              type: 'session_update',
              originatorClientId: 'client-other',
              data: {
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'starting' },
                },
              },
            };
            // Hold the sentinel until the test has published the daemon's
            // live prompt state, so replay_complete lands with the turn
            // already known to be in flight.
            await replayGate.promise;
            yield {
              v: 1,
              type: 'replay_complete',
              data: { lastEventId: 9, replayedCount: 1 },
            };
            await new Promise<void>((resolve) => {
              if (opts.signal?.aborted) {
                resolve();
                return;
              }
              opts.signal?.addEventListener('abort', () => resolve(), {
                once: true,
              });
              void silentToolGap.promise.then(() => resolve());
            });
          },
        });
        sdkMocks.sessions.push(session);

        await renderWithProvider(<Harness />, { autoConnect: true });
        await act(async () => {
          await flushPromises();
          await vi.advanceTimersByTimeAsync(20);
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');
        await act(async () => {
          actions?.setDaemonActivePrompt(true);
          replayGate.resolve();
          await flushPromises();
          await vi.advanceTimersByTimeAsync(20);
          await flushPromises();
        });
        await act(async () => {
          vi.advanceTimersByTime(10_000);
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');
        expect(streamingState).not.toBe('idle');
      } finally {
        vi.useRealTimers();
      }
    });

    it('survives a non-epoch resync that lands mid-turn', async () => {
      // A ring eviction asks the client to rebuild transcript state. It is a
      // recovery signal, not a prompt terminal signal — settling here drops an
      // observer pane's indicator for the rest of a silent tool call, with no
      // event left to revive it.
      const resyncGate = createDeferred<void>();
      const reloaded = createDeferred<void>();
      const firstSession = createMockSession({
        sessionId: 'session-resync-active',
        events: async function* observedThenResync() {
          yield {
            id: 9,
            v: 1,
            type: 'session_update',
            originatorClientId: 'client-other',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'starting' },
              },
            },
          };
          await resyncGate.promise;
          yield {
            id: 10,
            v: 1,
            type: 'state_resync_required',
            data: { reason: 'ring_evicted' },
          } satisfies DaemonEvent;
        },
      });
      const reloadedSession = createMockSession({
        sessionId: 'session-resync-active',
        events: createPendingEvents(reloaded),
      });
      sdkMocks.sessions.push(firstSession, reloadedSession);

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      });
      await act(async () => {
        await flushPromises();
      });
      expect(promptStatus).not.toBe('idle');

      await act(async () => {
        actions?.setDaemonActivePrompt(true, {
          workspaceCwd: '/mock-workspace',
          sessionId: 'session-resync-active',
        });
        await flushPromises();
      });

      await act(async () => {
        resyncGate.resolve();
        await reloaded.promise;
        await flushPromises();
      });

      expect(promptStatus).not.toBe('idle');
    });

    it('does not revive a backstop-settled restored prompt on reconnect', async () => {
      // The /load snapshot's `hasActivePrompt` is one-shot: once something
      // consumes it, a reconnect on the same session client must not recompute
      // it as still running. The backstop is one of those consumers — without
      // it marking the snapshot settled, an ordinary Last-Event-ID resume
      // flips the pane back to streaming for a turn the daemon already
      // finished.
      const streamEnd = createDeferred<void>();
      const reattached = createDeferred<void>();
      let attach = 0;
      const session = createMockSession({
        sessionId: 'session-restored-backstop',
        hasActivePrompt: true,
        events: async function* restoredThenReconnect(
          opts: { signal?: AbortSignal } = {},
        ) {
          attach += 1;
          if (attach === 1) {
            await streamEnd.promise;
            return;
          }
          reattached.resolve();
          await new Promise<void>((resolve) => {
            if (opts.signal?.aborted) {
              resolve();
              return;
            }
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
          yield* [];
        },
      });
      // The same client instance on both attaches: a PATH-A resume, which is
      // what makes the one-shot snapshot recomputable.
      sdkMocks.sessions.push(session, session);

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      });
      await act(async () => {
        await flushPromises();
      });
      expect(promptStatus).toBe('streaming');

      await act(async () => {
        actions?.setDaemonActivePrompt(true, {
          workspaceCwd: '/mock-workspace',
          sessionId: 'session-restored-backstop',
        });
        actions?.setDaemonActivePrompt(false);
        await flushPromises();
      });
      expect(promptStatus).toBe('idle');

      await act(async () => {
        streamEnd.resolve();
        await reattached.promise;
        await flushPromises();
      });

      expect(attach).toBe(2);
      expect(promptStatus).toBe('idle');
    });

    it('survives a same-session reload that carries a replay snapshot', async () => {
      // A ring-evicted reload rebuilds the store from a fresh replay snapshot.
      // That reset is not a turn boundary, and it runs before the episode-start
      // updater — so if it flattens the state unconditionally there is nothing
      // left for the updater to preserve, and an observer pane mid-turn loses
      // the indicator with no event left to revive it.
      const resyncGate = createDeferred<void>();
      const reloaded = createDeferred<void>();
      const firstSession = createMockSession({
        sessionId: 'session-replay-reload',
        events: async function* observedThenResync() {
          yield {
            id: 9,
            v: 1,
            type: 'session_update',
            originatorClientId: 'client-other',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'starting' },
              },
            },
          };
          await resyncGate.promise;
          yield {
            id: 10,
            v: 1,
            type: 'state_resync_required',
            data: { reason: 'ring_evicted' },
          } satisfies DaemonEvent;
        },
      });
      const reloadedSession = createMockSession({
        sessionId: 'session-replay-reload',
        // Non-empty, and with no terminal in it: the turn is still running.
        replaySnapshot: {
          compactedReplay: [
            {
              id: 1,
              v: 1,
              type: 'session_update',
              data: {
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'starting' },
                },
              },
            },
          ],
          liveJournal: [],
        },
        events: createPendingEvents(reloaded),
      });
      sdkMocks.sessions.push(firstSession, reloadedSession);

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      });
      await act(async () => {
        await flushPromises();
      });
      expect(promptStatus).not.toBe('idle');

      await act(async () => {
        actions?.setDaemonActivePrompt(true, {
          workspaceCwd: '/mock-workspace',
          sessionId: 'session-replay-reload',
        });
        await flushPromises();
      });

      await act(async () => {
        resyncGate.resolve();
        await reloaded.promise;
        await flushPromises();
      });

      expect(promptStatus).not.toBe('idle');
    });

    it('still settles on silence when no daemon prompt state is available', async () => {
      vi.useFakeTimers();
      try {
        // Hosts that never publish live state (or daemons without
        // workspace_session_live_state) keep the pre-existing silence
        // heuristic, so an observer pane cannot be left spinning forever.
        const silentToolGap = createDeferred<void>();
        sdkMocks.sessions.push(createObservedSparseTurnSession(silentToolGap));

        await renderWithProvider(<Harness />, { autoConnect: true });
        await act(async () => {
          await flushPromises();
          await vi.advanceTimersByTimeAsync(20);
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');

        await act(async () => {
          vi.advanceTimersByTime(10_000);
          await flushPromises();
        });
        expect(promptStatus).toBe('idle');
        expect(streamingState).toBe('idle');
      } finally {
        vi.useRealTimers();
      }
    });

    it('settles a restored prompt when the daemon reports the turn finished', async () => {
      vi.useFakeTimers();
      try {
        // Refreshing mid-turn re-attaches to the running prompt via /load. If
        // the terminal event then never arrives (dropped stream, daemon
        // restart mid-turn), the daemon's live-state flip is the only settle
        // signal left — it must settle the restored prompt too, not just the
        // pure-observer case (#9487).
        const session = createMockSession({
          hasActivePrompt: true,
          events: async function* restoredTurnNeverCompletes(
            opts: { signal?: AbortSignal } = {},
          ) {
            yield {
              id: 9,
              v: 1,
              type: 'session_update',
              originatorClientId: 'client-other',
              data: {
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'starting' },
                },
              },
            };
            await new Promise<void>((resolve) => {
              if (opts.signal?.aborted) {
                resolve();
                return;
              }
              opts.signal?.addEventListener('abort', () => resolve(), {
                once: true,
              });
            });
          },
        });
        sdkMocks.sessions.push(session);

        await renderWithProvider(<Harness />, { autoConnect: true });
        await act(async () => {
          await flushPromises();
          await vi.advanceTimersByTimeAsync(20);
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');

        await act(async () => {
          actions?.setDaemonActivePrompt(true);
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');

        await act(async () => {
          actions?.setDaemonActivePrompt(false);
          await flushPromises();
        });
        expect(promptStatus).toBe('idle');
        expect(streamingState).toBe('idle');
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps daemon authority across a switch to another running turn', async () => {
      vi.useFakeTimers();
      try {
        // The host bridge republishes the same live value with the target
        // owner. The provider must retain that target-scoped authority while
        // the new session is still attaching (#9487).
        const gapA = createDeferred<void>();
        const gapB = createDeferred<void>();
        sdkMocks.sessions.push(
          createObservedSparseTurnSession(gapA, 'session-a'),
        );

        await renderWithProvider(<Harness />, { autoConnect: true });
        await act(async () => {
          await flushPromises();
          await vi.advanceTimersByTimeAsync(20);
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');
        await act(async () => {
          actions?.setDaemonActivePrompt(true, {
            workspaceCwd: '/mock-workspace',
            sessionId: 'session-a',
          });
          await flushPromises();
        });

        // Session B is running too. Its `true` can arrive before the load
        // finishes, so the signal must carry B's identity instead of reading
        // the still-transitioning Provider ref.
        sdkMocks.sessions.push(
          createObservedSparseTurnSession(gapB, 'session-b'),
        );
        let switched: Promise<void> | undefined;
        act(() => {
          switched = requireActions(actions).loadSession('session-b');
        });
        if (!switched) throw new Error('Session switch was not started');
        await act(async () => {
          actions?.setDaemonActivePrompt(true, {
            workspaceCwd: '/mock-workspace',
            sessionId: 'session-b',
          });
          await switched;
          await flushPromises();
          await vi.advanceTimersByTimeAsync(20);
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');

        // A silent tool gap long past the passive settle window on B.
        await act(async () => {
          vi.advanceTimersByTime(10_000);
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');
        expect(streamingState).not.toBe('idle');
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not settle a new session from the previous session signal', async () => {
      vi.useFakeTimers();
      try {
        const gapA = createDeferred<void>();
        const gapB = createDeferred<void>();
        sdkMocks.sessions.push(
          createObservedSparseTurnSession(gapA, 'session-a'),
        );

        await renderWithProvider(<Harness />, { autoConnect: true });
        await act(async () => {
          await flushPromises();
          await vi.advanceTimersByTimeAsync(20);
          actions?.setDaemonActivePrompt(true);
          await flushPromises();
        });

        const sessionB = createObservedSparseTurnSession(gapB, 'session-b');
        sessionB.hasActivePrompt = true;
        sdkMocks.sessions.push(sessionB);
        let switched: Promise<void> | undefined;
        act(() => {
          switched = requireActions(actions).loadSession('session-b');
        });
        if (!switched) throw new Error('Session switch was not started');
        await act(async () => {
          await switched;
          await flushPromises();
          await vi.advanceTimersByTimeAsync(20);
          await flushPromises();
        });
        expect(streamingAssistantBlocks()).toHaveLength(1);

        await act(async () => {
          actions?.setDaemonActivePrompt(undefined);
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');
        expect(streamingAssistantBlocks()).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not consume stale idle authority for a newly loaded session', async () => {
      const sessionA = createMockSession({ sessionId: 'session-a' });
      const sessionB = createMockSession({
        sessionId: 'session-b',
        hasActivePrompt: true,
      });
      sdkMocks.sessions.push(sessionA);

      await renderWithProvider(<Harness />, { autoConnect: true });
      await act(async () => {
        await flushPromises();
        actions?.setDaemonActivePrompt(true, {
          workspaceCwd: '/mock-workspace',
          sessionId: 'session-a',
        });
        actions?.setDaemonActivePrompt(false, {
          workspaceCwd: '/mock-workspace',
          sessionId: 'session-a',
        });
      });

      sdkMocks.sessions.push(sessionB);
      await act(async () => {
        await requireActions(actions).loadSession('session-b');
        await flushPromises();
      });

      expect(promptStatus).not.toBe('idle');
      expect(streamingState).not.toBe('idle');
    });

    it('settles a restored prompt from the first fresh idle observation', async () => {
      const pendingLoad = createDeferred<MockSession>();
      sdkMocks.sessions.push(createMockSession({ sessionId: 'session-a' }));

      await renderWithProvider(<Harness />, { autoConnect: true });
      sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
        async () => pendingLoad.promise,
      );

      let switched: Promise<void> | undefined;
      act(() => {
        switched = requireActions(actions).loadSession('session-b');
      });
      if (!switched) throw new Error('Session switch was not started');
      await act(async () => {
        await flushPromises();
        actions?.setDaemonActivePrompt(undefined, {
          workspaceCwd: '/mock-workspace',
          sessionId: 'session-b',
        });
        pendingLoad.resolve(
          createMockSession({
            sessionId: 'session-b',
            hasActivePrompt: true,
          }),
        );
        await switched;
        await flushPromises();
      });

      expect(promptStatus).not.toBe('idle');
      expect(streamingState).not.toBe('idle');

      await act(async () => {
        actions?.setDaemonActivePrompt(false, {
          workspaceCwd: '/mock-workspace',
          sessionId: 'session-b',
        });
        await flushPromises();
      });

      expect(promptStatus).toBe('idle');
      expect(streamingState).toBe('idle');
    });

    it('does not reuse stale idle authority after returning to a session', async () => {
      sdkMocks.sessions.push(createMockSession({ sessionId: 'session-b' }));
      await renderWithProvider(<Harness />, { autoConnect: true });

      await act(async () => {
        actions?.setDaemonActivePrompt(false, {
          workspaceCwd: '/mock-workspace',
          sessionId: 'session-b',
        });
        sdkMocks.sessions.push(createMockSession({ sessionId: 'session-a' }));
        await requireActions(actions).loadSession('session-a');
        await flushPromises();
      });

      const pendingLoad = createDeferred<MockSession>();
      sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
        async () => pendingLoad.promise,
      );
      let switched: Promise<void> | undefined;
      act(() => {
        switched = requireActions(actions).loadSession('session-b');
      });
      if (!switched) throw new Error('Session switch was not started');
      await act(async () => {
        pendingLoad.resolve(
          createMockSession({
            sessionId: 'session-b',
            hasActivePrompt: true,
          }),
        );
        await switched;
        await flushPromises();
      });

      expect(promptStatus).not.toBe('idle');
      expect(streamingState).not.toBe('idle');
    });

    it('settles authority that starts before the session finishes loading', async () => {
      const pendingLoad = createDeferred<MockSession>();
      const streamEnd = createDeferred<void>();
      const reattached = createDeferred<void>();
      let attach = 0;
      sdkMocks.sessions.push(createMockSession({ sessionId: 'session-a' }));

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      });
      sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
        async () => pendingLoad.promise,
      );

      let switched: Promise<void> | undefined;
      act(() => {
        switched = requireActions(actions).loadSession('session-b');
      });
      if (!switched) throw new Error('Session switch was not started');
      await act(async () => {
        await flushPromises();
        actions?.setDaemonActivePrompt(true, {
          workspaceCwd: '/mock-workspace',
          sessionId: 'session-b',
        });
        pendingLoad.resolve(
          createMockSession({
            sessionId: 'session-b',
            hasActivePrompt: true,
            events: async function* reconnectAfterLateLoad(
              opts: { signal?: AbortSignal } = {},
            ) {
              attach += 1;
              if (attach === 1) {
                await streamEnd.promise;
                return;
              }
              reattached.resolve();
              await new Promise<void>((resolve) => {
                if (opts.signal?.aborted) {
                  resolve();
                  return;
                }
                opts.signal?.addEventListener('abort', () => resolve(), {
                  once: true,
                });
              });
              yield* [];
            },
          }),
        );
        await switched;
        await flushPromises();
      });

      expect(promptStatus).not.toBe('idle');
      expect(streamingState).not.toBe('idle');

      await act(async () => {
        actions?.setDaemonActivePrompt(false, {
          workspaceCwd: '/mock-workspace',
          sessionId: 'session-b',
        });
        await flushPromises();
      });

      expect(promptStatus).toBe('idle');
      expect(streamingState).toBe('idle');

      await act(async () => {
        actions?.setDaemonActivePrompt(undefined, {
          workspaceCwd: '/mock-workspace',
          sessionId: 'session-b',
        });
        streamEnd.resolve();
        await reattached.promise;
        await flushPromises();
      });
      expect(promptStatus).toBe('idle');
      expect(streamingState).toBe('idle');
    });

    it('keeps an observed turn loading across a transport close', async () => {
      vi.useFakeTimers();
      try {
        // A proxy idle timeout can drop the SSE stream inside a long silent
        // tool gap. While the daemon reports the turn in flight, the close
        // must not settle the pane — the resume finds no events inside the
        // gap to revive a settled indicator (#9487).
        const streamEnded = createDeferred<void>();
        const releaseStreamEnd = createDeferred<void>();
        const releaseResumedChunk = createDeferred<void>();
        const events = vi.fn(async function* observedTurnThenStreamEnd(
          opts: { signal?: AbortSignal } = {},
        ) {
          if (events.mock.calls.length === 1) {
            yield {
              id: 9,
              v: 1,
              type: 'session_update',
              originatorClientId: 'client-other',
              data: {
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'starting' },
                },
              },
            };
            // Hold the close until the test has published the daemon's live
            // prompt state, so the settle check runs with authority known.
            await new Promise<void>((resolve) => {
              if (opts.signal?.aborted) {
                resolve();
                return;
              }
              opts.signal?.addEventListener('abort', () => resolve(), {
                once: true,
              });
              void releaseStreamEnd.promise.then(() => resolve());
            });
            if (opts.signal?.aborted) return;
            streamEnded.resolve();
            return;
          }
          await releaseResumedChunk.promise;
          if (opts.signal?.aborted) return;
          yield {
            id: 10,
            v: 1,
            type: 'session_update',
            originatorClientId: 'client-other',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: ' resumed' },
              },
            },
          };
          await new Promise<void>((resolve) => {
            if (opts.signal?.aborted) {
              resolve();
              return;
            }
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
        });
        sdkMocks.sessions.push(createMockSession({ events }));

        await renderWithProvider(<Harness />, {
          autoConnect: true,
          reconnectDelayMs: 1000,
          maxReconnectDelayMs: 1000,
        });
        await act(async () => {
          await flushPromises();
          await vi.advanceTimersByTimeAsync(20);
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');

        await act(async () => {
          actions?.setDaemonActivePrompt(true);
          await flushPromises();
        });

        await act(async () => {
          releaseStreamEnd.resolve();
          await streamEnded.promise;
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');

        // The passive settle window passes while the stream is down.
        await act(async () => {
          vi.advanceTimersByTime(10_000);
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');

        await act(async () => {
          releaseResumedChunk.resolve();
          await flushPromises();
          await vi.advanceTimersByTimeAsync(20);
          await flushPromises();
        });
        expect(
          blocks.filter((block) => block.kind === 'assistant'),
        ).toMatchObject([{ text: 'starting resumed', streaming: true }]);

        // Coverage loss is not completion. A fresh inactive load releases the
        // observer without depending on a terminal event from the old stream.
        const reloaded = createDeferred<void>();
        sdkMocks.sessions.push(
          createMockSession({
            hasActivePrompt: false,
            events: createPendingEvents(reloaded),
          }),
        );
        await act(async () => {
          actions?.setDaemonActivePrompt(undefined);
          await flushPromises();
        });
        await act(async () => {
          await reloaded.promise;
          await flushPromises();
        });
        expect(promptStatus).toBe('idle');
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps an observed turn loading across a retriable connect error', async () => {
      vi.useFakeTimers();
      try {
        // A retriable transport failure inside a silent gap is not a prompt
        // terminal either: while the daemon reports the turn in flight, the
        // pane must stay loading until the reconnect catches up (#9487).
        const releaseTransportError = createDeferred<void>();
        const releaseResumedChunk = createDeferred<void>();
        const events = vi.fn(async function* observedTurnThenTransportError(
          opts: { signal?: AbortSignal } = {},
        ) {
          if (events.mock.calls.length === 1) {
            yield {
              id: 9,
              v: 1,
              type: 'session_update',
              originatorClientId: 'client-other',
              data: {
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'starting' },
                },
              },
            };
            // Hold the failure until the test has published the daemon's live
            // prompt state, so the settle check runs with authority known.
            await new Promise<void>((resolve) => {
              if (opts.signal?.aborted) {
                resolve();
                return;
              }
              opts.signal?.addEventListener('abort', () => resolve(), {
                once: true,
              });
              void releaseTransportError.promise.then(() => resolve());
            });
            if (opts.signal?.aborted) return;
            throw new Error('network blip');
          }
          await releaseResumedChunk.promise;
          if (opts.signal?.aborted) return;
          yield {
            id: 10,
            v: 1,
            type: 'session_update',
            originatorClientId: 'client-other',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: ' resumed' },
              },
            },
          };
          await new Promise<void>((resolve) => {
            if (opts.signal?.aborted) {
              resolve();
              return;
            }
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
        });
        sdkMocks.sessions.push(createMockSession({ events }));

        await renderWithProvider(<Harness />, {
          autoConnect: true,
          reconnectDelayMs: 1000,
          maxReconnectDelayMs: 1000,
        });
        await act(async () => {
          await flushPromises();
          await vi.advanceTimersByTimeAsync(20);
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');

        await act(async () => {
          actions?.setDaemonActivePrompt(true);
          await flushPromises();
        });

        // Let the thrown transport error propagate through the settle check.
        await act(async () => {
          releaseTransportError.resolve();
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');

        // The passive settle window passes while reconnecting.
        await act(async () => {
          await vi.advanceTimersByTimeAsync(10_000);
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');

        await act(async () => {
          releaseResumedChunk.resolve();
          await flushPromises();
          await vi.advanceTimersByTimeAsync(20);
          await flushPromises();
        });
        expect(
          blocks.filter((block) => block.kind === 'assistant'),
        ).toMatchObject([{ text: 'starting resumed', streaming: true }]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('finishes replayed assistant streaming when replay completes', async () => {
    vi.useFakeTimers();
    try {
      const session = createMockSession({
        events: async function* replayEvents(
          opts: { signal?: AbortSignal } = {},
        ) {
          yield {
            id: 9,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'replayed' },
              },
            },
          };
          yield {
            v: 1,
            type: 'replay_complete',
            data: { lastEventId: 9, replayedCount: 1 },
          };
          await new Promise<void>((resolve) => {
            if (opts.signal?.aborted) {
              resolve();
              return;
            }
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
        },
      });
      sdkMocks.sessions.push(session);
      let blocks: readonly DaemonTranscriptBlock[] = [];
      let streamingState: ReturnType<typeof useDaemonStreamingState> = 'idle';

      function Harness() {
        blocks = useDaemonTranscriptBlocks();
        streamingState = useDaemonStreamingState();
        return null;
      }

      await renderWithProvider(<Harness />, { autoConnect: true });
      await act(async () => {
        await flushPromises();
      });

      expect(streamingState).toBe('idle');
      expect(blocks).toMatchObject([
        { kind: 'assistant', text: 'replayed', streaming: false },
      ]);

      await act(async () => {
        vi.advanceTimersByTime(3000);
        await flushPromises();
      });

      expect(streamingState).toBe('idle');
    } finally {
      vi.useRealTimers();
    }
  });

  it('creates a fresh thread session without cancelling the previous session', async () => {
    const firstSession = createMockSession({ sessionId: 'session-a' });
    const secondSession = createMockSession({ sessionId: 'session-b' });
    sdkMocks.sessions.push(firstSession, secondSession);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });
    expect(connection).toMatchObject({ sessionId: 'session-a' });

    await act(async () => {
      await actions?.newSession();
      await wait(5);
      await flushPromises();
    });

    expect(connection).toMatchObject({ sessionId: 'session-b' });
    expect(firstSession.cancel).not.toHaveBeenCalled();
    expect(firstSession.close).not.toHaveBeenCalled();
    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).toHaveBeenCalledTimes(1);
    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach.mock.calls[0]?.[1],
    ).toMatchObject({
      workspaceCwd: '/mock-workspace',
      sessionScope: 'thread',
    });
  });

  it('creates a session from the active session client when already attached', async () => {
    const firstSession = createMockSession({ sessionId: 'session-a' });
    const secondSession = createMockSession({ sessionId: 'session-b' });
    sdkMocks.sessions.push(firstSession, secondSession);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });
    expect(connection).toMatchObject({ sessionId: 'session-a' });
    const activeClient = firstSession.client;
    if (!activeClient) throw new Error('session client was not attached');
    sdkMocks.MockDaemonSessionClient.createOrAttach.mockClear();

    await act(async () => {
      await actions?.createSession();
      await flushPromises();
    });

    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).toHaveBeenCalledTimes(1);
    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach.mock.calls[0]?.[0],
    ).toBe(activeClient);
    expect(connection).toMatchObject({ sessionId: 'session-a' });
  });

  it('clears the current session without creating a replacement session', async () => {
    const firstSession = createMockSession({ sessionId: 'session-a' });
    sdkMocks.sessions.push(firstSession);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });
    await act(async () => {
      await flushPromises();
    });
    expect(connection).toMatchObject({ sessionId: 'session-a' });
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).not.toHaveBeenCalled();

    await act(async () => {
      await actions?.clearSession();
    });

    for (let i = 0; i < 10 && connection?.status !== 'connected'; i++) {
      await act(async () => {
        await wait(5);
        await flushPromises();
      });
    }

    expect(connection).toMatchObject({ status: 'connected' });
    expect(connection).not.toHaveProperty('sessionId');
    expect(blocks).toEqual([]);
    expect(firstSession.detach).toHaveBeenCalledTimes(1);
    expect(firstSession.close).not.toHaveBeenCalled();
    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).not.toHaveBeenCalled();
  });

  it('keeps workspace skill slash commands after clearing so /review still autocompletes', async () => {
    const firstSession = createMockSession({
      sessionId: 'session-a',
      supportedCommands: vi.fn(async () => ({
        v: 1 as const,
        sessionId: 'session-a',
        availableCommands: [],
        availableSkills: ['review'],
      })),
    });
    sdkMocks.sessions.push(firstSession);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });
    await act(async () => {
      await flushPromises();
    });
    expect(connection?.commands?.map((command) => command.name)).toContain(
      'review',
    );
    expect(connection?.skills).toContain('review');

    await act(async () => {
      await actions?.clearSession();
    });
    for (let i = 0; i < 10 && connection?.sessionId !== undefined; i++) {
      await act(async () => {
        await wait(5);
        await flushPromises();
      });
    }

    // Clearing returns to the deferred pre-first-prompt state (no sessionId),
    // but the workspace-scoped skill command must survive so '/rev' + Tab keeps
    // completing '/review' in the new session before its first prompt creates a
    // session (matches the initial deferred-connect guarantee from #6153).
    expect(connection).not.toHaveProperty('sessionId');
    expect(connection?.commands?.map((command) => command.name)).toContain(
      'review',
    );
    expect(connection?.skills).toContain('review');
    // The session-scoped raw snapshots are still dropped so the next session
    // refetches instead of reusing stale metadata.
    expect(connection).not.toHaveProperty('supportedCommands');
    expect(connection).not.toHaveProperty('context');
  });

  it('drops preserved commands when the next session reports an empty list', async () => {
    const firstSession = createMockSession({
      sessionId: 'session-a',
      supportedCommands: vi.fn(async () => ({
        v: 1 as const,
        sessionId: 'session-a',
        availableCommands: [
          { name: 'cmd-a', description: 'Command A', input: null },
        ],
        availableSkills: ['review'],
      })),
    });
    const emptySession = createMockSession({
      sessionId: 'session-b',
      supportedCommands: vi.fn(async () => ({
        v: 1 as const,
        sessionId: 'session-b',
        availableCommands: [],
        availableSkills: [],
      })),
    });
    // session-a loads on mount; the detached session created after the clear
    // pops session-b next.
    sdkMocks.sessions.push(firstSession, emptySession);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });
    await act(async () => {
      await flushPromises();
    });
    expect(connection?.commands?.map((command) => command.name)).toContain(
      'cmd-a',
    );

    await act(async () => {
      await actions?.clearSession();
    });
    // The preserved list keeps autocompleting through the clear (commands is
    // still present here)...
    expect(connection?.commands?.map((command) => command.name)).toContain(
      'cmd-a',
    );

    // ...but once the next session's supported-commands fetch comes back empty,
    // that fulfilled snapshot is authoritative — the stale commands must not
    // survive it.
    const providerActions = requireActions(actions);
    await act(async () => {
      await providerActions.createSession();
    });
    let attach: Promise<void> | undefined;
    act(() => {
      attach = providerActions.attachSession();
    });
    await act(async () => {
      await flushPromises();
    });
    await attach;

    expect(connection).toMatchObject({ sessionId: 'session-b' });
    expect(connection?.commands).toEqual([]);
    expect(connection?.skills).toEqual([]);
  });

  it('keeps preserved commands when the next supported-commands fetch fails', async () => {
    const firstSession = createMockSession({
      sessionId: 'session-a',
      supportedCommands: vi.fn(async () => ({
        v: 1 as const,
        sessionId: 'session-a',
        availableCommands: [
          { name: 'cmd-a', description: 'Command A', input: null },
        ],
        availableSkills: ['review'],
      })),
    });
    const failingSession = createMockSession({
      sessionId: 'session-b',
      supportedCommands: vi.fn(async () => {
        throw new Error('supported-commands unavailable');
      }),
    });
    sdkMocks.sessions.push(firstSession, failingSession);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });
    await act(async () => {
      await flushPromises();
    });
    expect(connection?.commands?.map((command) => command.name)).toContain(
      'cmd-a',
    );

    await act(async () => {
      await actions?.clearSession();
    });

    // A skipped or failed fetch is not authoritative — unlike a fulfilled empty
    // snapshot it must not clobber the preserved list. supportedCommands()
    // rejecting here leaves supportedCommands === undefined, so the commands
    // survive rather than being wiped.
    const providerActions = requireActions(actions);
    await act(async () => {
      await providerActions.createSession();
    });
    let attach: Promise<void> | undefined;
    act(() => {
      attach = providerActions.attachSession();
    });
    await act(async () => {
      await flushPromises();
    });
    await attach;

    expect(connection).toMatchObject({ sessionId: 'session-b' });
    expect(connection?.commands?.map((command) => command.name)).toContain(
      'cmd-a',
    );
    expect(connection?.skills).toContain('review');
  });

  it('ignores streamed events from a session after it is cleared', async () => {
    const streamStarted = createDeferred<void>();
    const releaseOldEvent = createDeferred<void>();
    const firstSession = createMockSession({
      sessionId: 'session-a',
      events: async function* staleEvents() {
        streamStarted.resolve();
        await releaseOldEvent.promise;
        yield {
          id: 1,
          v: 1,
          type: 'session_update',
          sessionId: 'session-a',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'stale output' },
            },
          },
        };
      },
    });
    sdkMocks.sessions.push(firstSession);
    let actions: DaemonSessionActions | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      actions = useDaemonActions();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });
    await act(async () => {
      await streamStarted.promise;
      await flushPromises();
    });

    await act(async () => {
      await actions?.clearSession();
    });
    releaseOldEvent.resolve();
    await act(async () => {
      await flushPromises();
    });

    expect(blocks).toEqual([]);
  });

  it('ignores streamed events from a replaced same-id attachment', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    const streamStarted = createDeferred<void>();
    const releaseOldEvent = createDeferred<void>();
    const source = createMockSession({
      sessionId: 'session-a',
      clientId: 'client-a',
      events: async function* staleEvents() {
        streamStarted.resolve();
        await releaseOldEvent.promise;
        yield {
          id: 1,
          v: 1,
          type: 'session_update',
          sessionId: 'session-a',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'stale output' },
            },
          },
        };
      },
    });
    const target = createMockSession({
      sessionId: 'session-a',
      clientId: 'client-b',
      replaySnapshot: createTextReplaySnapshot('replacement transcript'),
      events: createIdleEvents(),
    });
    sdkMocks.sessions.push(source, target);
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
      clientId: 'client-a',
    });
    await act(async () => {
      await streamStarted.promise;
      await flushPromises();
    });

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect={true}
          sessionId="session-a"
          clientId="client-b"
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });
    expect(connection).toMatchObject({
      sessionId: 'session-a',
      clientId: 'client-b',
    });
    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'replacement transcript' },
    ]);

    releaseOldEvent.resolve();
    await act(async () => {
      await flushPromises();
      await flushTranscriptDispatch();
    });

    expect(JSON.stringify(blocks)).not.toContain('stale output');
    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'replacement transcript' },
    ]);
  });

  it('ignores session_closed from a replaced same-id attachment', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    const streamStarted = createDeferred<void>();
    const releaseOldEvent = createDeferred<void>();
    const source = createMockSession({
      sessionId: 'session-a',
      clientId: 'client-a',
      events: async function* staleEvents() {
        streamStarted.resolve();
        await releaseOldEvent.promise;
        yield {
          id: 1,
          v: 1,
          type: 'session_closed',
          sessionId: 'session-a',
          data: { reason: 'client_close' },
        };
      },
    });
    const target = createMockSession({
      sessionId: 'session-a',
      clientId: 'client-b',
      replaySnapshot: createTextReplaySnapshot('replacement transcript'),
      events: createIdleEvents(),
    });
    sdkMocks.sessions.push(source, target);
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
      clientId: 'client-a',
    });
    await act(async () => {
      await streamStarted.promise;
      await flushPromises();
    });

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect={true}
          sessionId="session-a"
          clientId="client-b"
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });

    releaseOldEvent.resolve();
    await act(async () => {
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'session-a',
      clientId: 'client-b',
    });
    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'replacement transcript' },
    ]);
  });

  it.each([
    ['effect', 'none'],
    ['effect', 'failure'],
    ['effect', 'success'],
    ['heartbeat', 'none'],
    ['heartbeat', 'failure'],
    ['heartbeat404', 'success'],
    ['heartbeat404', 'failure'],
    ['heartbeat410', 'success'],
    ['heartbeat410', 'failure'],
  ] as const)(
    'keeps recovery usable after %s interrupts strict detach (%s)',
    async (path, detachOutcome) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 204 })),
      );
      sdkMocks.capabilities.mockResolvedValue({
        workspaceCwd: '/primary',
        features: ['standalone_sessions_v1', 'client_heartbeat'],
      });
      const detach = createDeferred<void>();
      const heartbeat = createDeferred<{ ok: boolean }>();
      const closeRecovered = createDeferred<void>();
      const metadata = {
        sessionId: 'ownership-session',
        workspaceCwd: '/private/ownership-session',
        sourceType: 'standalone',
        context: { kind: 'standalone' },
        workingDirectory: { state: 'ready' },
      };
      const original = createMockSession({
        sessionId: 'ownership-session',
        clientId: 'ownership-client',
        session: metadata,
        events: createIdleEvents(),
        replaySnapshot: createTextReplaySnapshot('current transcript'),
        heartbeat: vi.fn(() => heartbeat.promise),
        detach: vi.fn(() => detach.promise),
      });
      const recoveredEvents = vi.fn(async function* (
        opts: { signal?: AbortSignal } = {},
      ) {
        if (recoveredEvents.mock.calls.length === 1) {
          await Promise.race([
            closeRecovered.promise,
            new Promise<void>((resolve) => {
              if (opts.signal?.aborted) resolve();
              else
                opts.signal?.addEventListener('abort', () => resolve(), {
                  once: true,
                });
            }),
          ]);
          return;
        }
        yield* createIdleEvents()(opts);
      });
      const submitPrompt = vi.fn(async () => ({
        promptId: 'ownership-prompt',
        lastEventId: 9,
      }));
      const recovered = createMockSession({
        sessionId: 'ownership-session',
        clientId: 'ownership-client',
        session: metadata,
        events: recoveredEvents,
        submitPrompt,
      });
      sdkMocks.sessions.push(original, recovered);
      let actions: DaemonSessionActions | undefined;
      let connection: DaemonConnectionState | undefined;
      let blocks: readonly DaemonTranscriptBlock[] = [];
      function Harness() {
        actions = useDaemonActions();
        connection = useDaemonConnection();
        blocks = useDaemonTranscriptBlocks();
        return null;
      }
      const baseProps = {
        autoConnect: true,
        sessionId: 'ownership-session',
        sessionContext: { kind: 'standalone' } as const,
        maxQueued: 10,
        heartbeatIntervalMs: 20,
        heartbeatFailureThreshold: 1,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      };
      await renderWithProvider(<Harness />, baseProps);
      expect(connection?.status).toBe('connected');
      let clearing: Promise<{ error?: unknown }> | undefined;
      if (detachOutcome !== 'none') {
        act(() => {
          clearing = requireActions(actions)
            .clearSession({ requireDetachSessionId: 'ownership-session' })
            .then(
              () => ({}),
              (error: unknown) => ({ error }),
            );
        });
        await act(async () => {
          await flushPromises();
        });
        expect(original.detach).toHaveBeenCalledOnce();
      }
      const rerender = async () => {
        act(() =>
          root?.render(
            <DaemonSessionProvider
              baseUrl="http://127.0.0.1:4170"
              {...baseProps}
              maxQueued={11}
              token="recovered-token"
            >
              <Harness />
            </DaemonSessionProvider>,
          ),
        );
        await act(async () => {
          await flushPromises();
        });
      };
      if (path.startsWith('heartbeat')) {
        await act(async () => {
          await vi.waitFor(
            () => expect(original.heartbeat).toHaveBeenCalled(),
            { timeout: 1000 },
          );
        });
        await act(async () => {
          heartbeat.reject(
            Object.assign(new Error('Heartbeat failed'), {
              status:
                path === 'heartbeat404'
                  ? 404
                  : path === 'heartbeat410'
                    ? 410
                    : 401,
            }),
          );
          await flushPromises();
        });
        expect(connection?.sessionId).toBeUndefined();
        expect(connection?.errorStatus).toBe(
          path === 'heartbeat404' ? 404 : path === 'heartbeat410' ? 410 : 401,
        );
      } else {
        await rerender();
      }
      let clearResult: { error?: unknown } = {};
      if (detachOutcome !== 'none') {
        await act(async () => {
          if (detachOutcome === 'failure')
            detach.reject(new Error('detach failed'));
          else detach.resolve();
          clearResult = await clearing!;
          await flushPromises();
        });
      }
      if (path.startsWith('heartbeat')) await rerender();
      if (detachOutcome === 'success') {
        expect(clearResult.error).toBeUndefined();
        expect(blocks).toEqual([]);
        expect(connection?.missingSession).toBe(false);
        expect(connection?.error).toBeUndefined();
        expect(connection?.status).toBe('connected');
        expect(recoveredEvents).not.toHaveBeenCalled();
        expect(
          sdkMocks.MockDaemonSessionClient.loadStandalone,
        ).toHaveBeenCalledOnce();
        expect(connection?.sessionId).toBeUndefined();
        expect(connection?.clientId).toBeUndefined();
        return;
      }
      if (detachOutcome === 'failure') {
        expect(clearResult.error).toEqual(new Error('detach failed'));
      }
      await act(async () => {
        await vi.waitFor(() => expect(recoveredEvents).toHaveBeenCalledOnce());
        closeRecovered.resolve();
        await flushPromises();
      });
      await act(async () => {
        await vi.waitFor(() =>
          expect(recoveredEvents).toHaveBeenCalledTimes(2),
        );
        await flushPromises();
      });
      let promptError: unknown;
      await act(async () => {
        void requireActions(actions)
          .sendPrompt('continue after delete failure')
          .catch((error: unknown) => {
            promptError = error;
          });
        await flushPromises();
      });
      expect(connection?.status).toBe('connected');
      expect(submitPrompt).toHaveBeenCalledOnce();
      expect(promptError).toBeUndefined();
    },
  );

  it.each([
    [401, 'success'],
    [403, 'success'],
    [401, 'failure'],
    [403, 'failure'],
  ] as const)(
    'handles a pending reload error %s during strict detach %s',
    async (status, detachOutcome) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 204 })),
      );
      sdkMocks.capabilities.mockResolvedValue({
        workspaceCwd: '/primary',
        features: ['standalone_sessions_v1'],
      });
      const replacement = createDeferred<MockSession>();
      const detached = createDeferred<void>();
      const session = createMockSession({
        sessionId: 'reload-delete',
        session: {
          sessionId: 'reload-delete',
          workspaceCwd: '/private/reload-delete',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          workingDirectory: { state: 'ready' },
        },
        replaySnapshot: createTextReplaySnapshot('current transcript'),
        events: createIdleEvents(),
        detach: vi.fn(() => detached.promise),
      });
      sdkMocks.sessions.push(session);
      let actions: DaemonSessionActions | undefined;
      let connection: DaemonConnectionState | undefined;
      let blocks: readonly DaemonTranscriptBlock[] = [];
      function Harness() {
        actions = useDaemonActions();
        connection = useDaemonConnection();
        blocks = useDaemonTranscriptBlocks();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        sessionId: session.sessionId,
        sessionContext: { kind: 'standalone' },
      });
      sdkMocks.MockDaemonSessionClient.loadStandalone.mockImplementationOnce(
        () => replacement.promise,
      );
      let reloadSettled = false;
      let reloadError: unknown;
      act(() => {
        void requireActions(actions)
          .reloadSession(new AbortController().signal)
          .then(
            () => {
              reloadSettled = true;
            },
            (error: unknown) => {
              reloadSettled = true;
              reloadError = error;
            },
          );
      });
      await act(async () => {
        await flushPromises();
      });
      expect(
        sdkMocks.MockDaemonSessionClient.loadStandalone,
      ).toHaveBeenCalledTimes(2);
      expect(connection?.sessionId).toBe(session.sessionId);
      let clearing!: Promise<unknown>;
      act(() => {
        clearing = requireActions(actions)
          .clearSession({
            requireDetachSessionId: session.sessionId,
          })
          .catch((error: unknown) => error);
      });
      await act(async () => {
        await flushPromises();
      });
      expect(session.detach).toHaveBeenCalledOnce();
      const failure = Object.assign(new Error('Reload denied'), { status });
      await act(async () => {
        replacement.reject(failure);
        await flushPromises();
      });
      expect(reloadSettled).toBe(false);
      const detachFailure = new Error('Detach failed');
      let clearResult: unknown;
      await act(async () => {
        if (detachOutcome === 'success') detached.resolve();
        else detached.reject(detachFailure);
        clearResult = await clearing;
        await flushPromises();
      });
      expect(reloadSettled).toBe(true);
      if (detachOutcome === 'failure') {
        expect(clearResult).toBe(detachFailure);
        expect(reloadError).toBe(failure);
        expect(connection?.error).toBe('Reload denied');
        expect(connection?.errorStatus).toBe(status);
        expect(connection?.status).toBe('error');
        return;
      }
      expect(clearResult).toBeUndefined();
      expect(reloadError).toMatchObject({ message: 'Session cleared' });
      expect(connection?.error).toBeUndefined();
      expect(connection?.sessionId).toBeUndefined();
      expect(connection?.status).not.toBe('error');
      expect(blocks).toEqual([]);
    },
  );

  it.each([
    ['ring_evicted', 'failure'],
    ['epoch_reset', 'failure'],
    ['ring_evicted', 'success'],
    ['epoch_reset', 'success'],
  ] as const)('handles %s during strict detach %s', async (reason, outcome) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });
    const releaseResync = createDeferred<void>();
    const detach = createDeferred<void>();
    const events = vi.fn(async function* resyncEvents() {
      await releaseResync.promise;
      yield {
        v: 1,
        type: 'state_resync_required',
        data: { reason },
      } satisfies DaemonEvent;
    });
    const sessionMetadata = {
      sessionId: 'standalone-detach-resync',
      workspaceCwd: '/private/standalone-detach-resync',
      sourceType: 'standalone',
      context: { kind: 'standalone' },
      workingDirectory: { state: 'ready' },
    };
    const firstSession = createMockSession({
      sessionId: 'standalone-detach-resync',
      clientId: 'client-detach-resync',
      session: sessionMetadata,
      replaySnapshot: createTextReplaySnapshot('old transcript'),
      events,
      detach: vi.fn(() => detach.promise),
    });
    const responseReleased = createDeferred<void>();
    const reloadedEvents = vi.fn(async function* (
      opts: { signal?: AbortSignal } = {},
    ) {
      await responseReleased.promise;
      yield {
        v: 1,
        id: 10,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'continued response' },
          },
        },
      } satisfies DaemonEvent;
      yield {
        v: 1,
        id: 11,
        type: 'turn_complete',
        data: { promptId: 'prompt-1', stopReason: 'end_turn' },
      } satisfies DaemonEvent;
      yield* createIdleEvents()(opts);
    });
    const reloadedSession = createMockSession({
      sessionId: 'standalone-detach-resync',
      clientId: 'client-detach-resync',
      session: sessionMetadata,
      replaySnapshot: createTextReplaySnapshot('reloaded transcript'),
      events: reloadedEvents,
    });
    sdkMocks.sessions.push(firstSession, reloadedSession);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];
    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }
    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: firstSession.sessionId,
      sessionContext: { kind: 'standalone' },
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    expect(events).toHaveBeenCalledOnce();
    let clear!: Promise<{ error?: unknown }>;
    act(() => {
      clear = requireActions(actions)
        .clearSession({ requireDetachSessionId: firstSession.sessionId })
        .then(
          () => ({}),
          (error: unknown) => ({ error }),
        );
    });
    expect(firstSession.detach).toHaveBeenCalledOnce();
    await act(async () => {
      releaseResync.resolve();
      await flushPromises();
    });
    expect(reloadedEvents).not.toHaveBeenCalled();
    let clearResult: { error?: unknown } = {};
    await act(async () => {
      if (outcome === 'failure') detach.reject(new Error('detach failed'));
      else detach.resolve();
      clearResult = await clear;
      await flushPromises();
    });
    if (outcome === 'success') {
      expect(clearResult.error).toBeUndefined();
      expect(connection?.sessionId).toBeUndefined();
      expect(connection?.clientId).toBeUndefined();
      expect(blocks).toEqual([]);
      expect(reloadedEvents).not.toHaveBeenCalled();
      return;
    }
    await act(async () => {
      await vi.waitFor(() => expect(reloadedEvents).toHaveBeenCalledOnce());
      await flushPromises();
    });
    expect(clearResult.error).toEqual(new Error('detach failed'));
    expect(connection?.status).toBe('connected');
    expect(blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'assistant',
          text: 'reloaded transcript',
        }),
      ]),
    );
    let prompt!: Promise<void>;
    act(() => {
      prompt = requireActions(actions).sendPrompt(
        'continue after failed delete',
      );
    });
    await act(async () => {
      await flushPromises();
      expect(reloadedSession.submitPrompt).toHaveBeenCalledOnce();
      responseReleased.resolve();
      await prompt;
    });
    expect(blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'assistant',
          text: 'continued response',
        }),
      ]),
    );
  });

  it.each(['success', 'failure'] as const)(
    'handles stream completion before strict detach %s',
    async (outcome) => {
      sdkMocks.capabilities.mockResolvedValue({
        workspaceCwd: '/primary',
        features: ['standalone_sessions_v1'],
      });
      const stream = createClosableEvents();
      const detach = createDeferred<void>();
      const detachMock = vi
        .fn()
        .mockReturnValueOnce(detach.promise)
        .mockResolvedValue(undefined);
      const events = vi.fn(stream.events);
      const session = createMockSession({
        sessionId: 'standalone-detach-race',
        clientId: 'client-detach-race',
        session: {
          sessionId: 'standalone-detach-race',
          workspaceCwd: '/private/standalone-detach-race',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          workingDirectory: { state: 'ready' },
        },
        replaySnapshot: createTextReplaySnapshot('old session transcript'),
        events,
        detach: detachMock,
      });
      sdkMocks.sessions.push(session);
      let actions: DaemonSessionActions | undefined;
      let connection: DaemonConnectionState | undefined;
      let blocks: readonly DaemonTranscriptBlock[] = [];
      function Harness() {
        actions = useDaemonActions();
        connection = useDaemonConnection();
        blocks = useDaemonTranscriptBlocks();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        sessionId: session.sessionId,
        sessionContext: { kind: 'standalone' },
      });
      await act(async () => {
        await vi.waitFor(() => {
          expect(events).toHaveBeenCalled();
          expect(connection?.sessionId).toBe(session.sessionId);
          expect(connection?.clientId).toBe(session.clientId);
          expect(blocks.length).toBeGreaterThan(0);
        });
      });
      let pending!: Promise<{ error?: unknown }>;
      act(() => {
        pending = requireActions(actions)
          .clearSession({ requireDetachSessionId: session.sessionId })
          .then(
            () => ({}),
            (error: unknown) => ({ error }),
          );
      });
      await act(async () => {
        await vi.waitFor(() => expect(detachMock).toHaveBeenCalledOnce());
        stream.close();
        await flushPromises();
      });
      let result: { error?: unknown } = {};
      await act(async () => {
        if (outcome === 'failure') detach.reject(new Error('detach failed'));
        else detach.resolve();
        result = await pending;
      });
      if (outcome === 'failure') {
        expect(result.error).toEqual(new Error('detach failed'));
        expect(connection?.sessionId).toBe(session.sessionId);
        expect(connection?.clientId).toBe(session.clientId);
        await act(async () => {
          await expect(
            requireActions(actions).clearSession({
              requireDetachSessionId: session.sessionId,
            }),
          ).resolves.toBeUndefined();
        });
        expect(detachMock).toHaveBeenCalledTimes(2);
      } else {
        expect(result.error).toBeUndefined();
      }
      expect(connection?.sessionId).toBeUndefined();
      expect(connection?.clientId).toBeUndefined();
      expect(blocks).toEqual([]);
    },
  );

  it.each([
    ['success', false, false],
    ['failure', false, false],
    ['success', true, false],
    ['success', false, true],
    ['failure', false, true],
  ] as const)(
    'does not resubscribe during strict detach in reconnect backoff (%s, early: %s, offline: %s)',
    async (outcome, detachBeforeBackoff, offline) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 204 })),
      );
      sdkMocks.capabilities.mockResolvedValue({
        workspaceCwd: '/primary',
        features: ['standalone_sessions_v1'],
      });
      const interruptStream = createDeferred<void>();
      const detach = createDeferred<void>();
      const events = vi.fn(async function* reconnectEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        if (events.mock.calls.length === 1) {
          await interruptStream.promise;
          throw new TypeError('fetch failed');
        }
        yield* createIdleEvents()(opts);
      });
      const session = createMockSession({
        sessionId: 'standalone-backoff-detach',
        clientId: 'client-backoff-detach',
        session: {
          sessionId: 'standalone-backoff-detach',
          workspaceCwd: '/private/standalone-backoff-detach',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          workingDirectory: { state: 'ready' },
        },
        events,
        detach: vi.fn().mockReturnValueOnce(detach.promise).mockResolvedValue(),
      });
      sdkMocks.sessions.push(session);
      let actions: DaemonSessionActions | undefined;
      let connection: DaemonConnectionState | undefined;
      function Harness() {
        actions = useDaemonActions();
        connection = useDaemonConnection();
        return null;
      }
      const recovered = createDeferred<void>();
      const availability = offline
        ? new DaemonAvailability(
            'https://offline.example',
            undefined,
            vi.fn(async () => Response.json({ features: [] })),
          )
        : undefined;
      let parked = false;
      if (availability) {
        vi.spyOn(availability, 'waitUntilAvailable').mockImplementation(() =>
          parked ? recovered.promise : Promise.resolve(),
        );
      }
      await renderWithProvider(
        <Harness />,
        {
          autoConnect: true,
          sessionId: session.sessionId,
          sessionContext: { kind: 'standalone' },
          reconnectDelayMs: 1000,
          maxReconnectDelayMs: 1000,
        },
        undefined,
        availability,
      );
      expect(events).toHaveBeenCalledOnce();
      vi.useFakeTimers();
      try {
        await act(async () => {
          interruptStream.resolve();
          await flushPromises();
        });
        expect(connection?.status).toBe('disconnected');
        parked = offline;
        if (availability) {
          await act(async () => {
            await vi.advanceTimersByTimeAsync(1000);
            await flushPromises();
          });
          expect(availability.waitUntilAvailable).toHaveBeenCalledTimes(2);
        }

        let clear!: Promise<{ error?: unknown }>;
        act(() => {
          clear = requireActions(actions)
            .clearSession({ requireDetachSessionId: session.sessionId })
            .then(
              () => ({}),
              (error: unknown) => ({ error }),
            );
        });
        await act(async () => {
          await flushPromises();
        });
        expect(session.detach).toHaveBeenCalledOnce();

        let result: { error?: unknown } = {};
        if (detachBeforeBackoff) {
          await act(async () => {
            detach.resolve();
            result = await clear;
            await vi.advanceTimersByTimeAsync(1000);
            await flushPromises();
          });
          expect(result.error).toBeUndefined();
          expect(connection?.sessionId).toBeUndefined();
          expect(events).toHaveBeenCalledOnce();
          return;
        }
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1000);
          await flushPromises();
        });
        expect(events).toHaveBeenCalledOnce();
        expect(connection?.status).toBe('disconnected');

        await act(async () => {
          if (outcome === 'failure') detach.reject(new Error('detach failed'));
          else detach.resolve();
          result = await clear;
          await flushPromises();
        });
        if (outcome === 'failure') {
          expect(result.error).toEqual(new Error('detach failed'));
          expect(connection?.sessionId).toBe(session.sessionId);
          if (offline) {
            expect(events).toHaveBeenCalledOnce();
            await act(async () => {
              recovered.resolve();
              await flushPromises();
            });
          }
          expect(events).toHaveBeenCalledTimes(2);
        } else {
          expect(result.error).toBeUndefined();
          expect(connection?.sessionId).toBeUndefined();
          expect(events).toHaveBeenCalledOnce();
          if (offline) {
            await act(async () => {
              recovered.resolve();
              await flushPromises();
            });
            expect(events).toHaveBeenCalledOnce();
            expect(connection?.sessionId).toBeUndefined();
          }
        }
      } finally {
        interruptStream.resolve();
        detach.resolve();
        recovered.resolve();
        availability?.dispose();
        vi.useRealTimers();
      }
    },
  );

  it.each(['end', 'error'] as const)(
    'receives responses after failed strict detach when the stream exits with %s',
    async (streamExit) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 204 })),
      );
      sdkMocks.capabilities.mockResolvedValue({
        workspaceCwd: '/primary',
        features: ['standalone_sessions_v1'],
      });
      const streamEnded = createDeferred<void>();
      const promptAccepted = createDeferred<void>();
      const responseReleased = createDeferred<void>();
      const detach = createDeferred<void>();
      const events = vi.fn(async function* continuationEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        const subscription = events.mock.calls.length;
        const abort = new Promise<void>((resolve) => {
          if (opts.signal?.aborted) resolve();
          else
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
        });
        if (subscription === 1) {
          await Promise.race([streamEnded.promise, abort]);
          if (streamExit === 'error' && !opts.signal?.aborted) {
            throw new Error('stream interrupted');
          }
          return;
        }
        await Promise.race([responseReleased.promise, abort]);
        if (opts.signal?.aborted) return;
        yield {
          v: 1,
          id: 10,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'response after failed delete' },
            },
          },
        } satisfies DaemonEvent;
        yield {
          v: 1,
          id: 11,
          type: 'turn_complete',
          data: { promptId: 'continuation-prompt', stopReason: 'end_turn' },
        } satisfies DaemonEvent;
        await abort;
      });
      const submitPrompt = vi.fn(async () => {
        promptAccepted.resolve();
        return { promptId: 'continuation-prompt', lastEventId: 9 };
      });
      const session = createMockSession({
        sessionId: 'standalone-continue',
        clientId: 'client-continue',
        session: {
          sessionId: 'standalone-continue',
          workspaceCwd: '/private/standalone-continue',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          workingDirectory: { state: 'ready' },
        },
        replaySnapshot: createTextReplaySnapshot('old session transcript'),
        events,
        detach: vi.fn(() => detach.promise),
        submitPrompt,
      });
      sdkMocks.sessions.push(session);
      let actions: DaemonSessionActions | undefined;
      let connection: DaemonConnectionState | undefined;
      let blocks: readonly DaemonTranscriptBlock[] = [];
      let streamingState: ReturnType<typeof useDaemonStreamingState> = 'idle';
      function Harness() {
        actions = useDaemonActions();
        connection = useDaemonConnection();
        blocks = useDaemonTranscriptBlocks();
        streamingState = useDaemonStreamingState();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        sessionId: session.sessionId,
        sessionContext: { kind: 'standalone' },
      });
      expect(events).toHaveBeenCalledOnce();
      let clear!: Promise<{ error?: unknown }>;
      act(() => {
        clear = requireActions(actions)
          .clearSession({ requireDetachSessionId: session.sessionId })
          .then(
            () => ({}),
            (error: unknown) => ({ error }),
          );
      });
      await act(async () => {
        await vi.waitFor(() => expect(session.detach).toHaveBeenCalledOnce());
        streamEnded.resolve();
        await flushPromises();
      });
      await act(async () => {
        detach.reject(new Error('detach failed'));
        expect((await clear).error).toEqual(new Error('detach failed'));
      });
      expect(connection?.sessionId).toBe(session.sessionId);
      expect(connection?.clientId).toBe(session.clientId);
      let promptSettled = false;
      let promptError: unknown;
      await act(async () => {
        void requireActions(actions)
          .sendPrompt('continue after cancelling delete')
          .then(
            () => {
              promptSettled = true;
            },
            (error: unknown) => {
              promptSettled = true;
              promptError = error;
            },
          );
        await promptAccepted.promise;
        await flushPromises();
      });
      expect(submitPrompt).toHaveBeenCalledOnce();
      await act(async () => {
        responseReleased.resolve();
        await flushPromises();
      });
      await act(async () => {
        await expect
          .poll(
            () => ({
              eventSubscriptions: events.mock.calls.length,
              promptSettled,
              streamingState,
              receivedAnswer: blocks.some(
                (block) =>
                  block.kind === 'assistant' &&
                  block.text.includes('response after failed delete'),
              ),
            }),
            { timeout: 1000 },
          )
          .toMatchObject({
            eventSubscriptions: 2,
            promptSettled: true,
            streamingState: 'idle',
            receivedAnswer: true,
          });
      });
      expect(promptError).toBeUndefined();
    },
  );

  it('clears connection state before detach resolves', async () => {
    const detached = createDeferred<void>();
    const firstSession = createMockSession({
      sessionId: 'session-a',
      detach: vi.fn(() => detached.promise),
    });
    sdkMocks.sessions.push(firstSession);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });
    await act(async () => {
      await flushPromises();
    });
    expect(connection).toMatchObject({ sessionId: 'session-a' });

    let clearPromise: Promise<void> | undefined;
    act(() => {
      clearPromise = actions?.clearSession();
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection).toMatchObject({ status: 'connected' });
    expect(connection).not.toHaveProperty('sessionId');
    detached.resolve();
    await act(async () => {
      await clearPromise;
      await flushPromises();
    });
    expect(firstSession.detach).toHaveBeenCalledTimes(1);
  });

  it.each(['load', 'replay', 'iterator'] as const)(
    'does not close a healthy daemon gate for a local %s TypeError',
    async (mode) => {
      let releaseHealth!: (response: Response) => void;
      const native = vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<Response>((resolve) => {
              releaseHealth = resolve;
            }),
        )
        .mockResolvedValueOnce(Response.json({ features: [] }));
      const availability = new DaemonAvailability(
        'https://healthy.example',
        undefined,
        native,
      );
      const session = createMockSession();
      if (mode === 'load') {
        sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
          new TypeError('Local metadata decode failed'),
        );
      } else {
        if (mode === 'replay')
          session.replaySnapshot.compactedReplay =
            null as unknown as DaemonEvent[];
        if (mode === 'iterator')
          session.events = async function* () {
            throw new TypeError('Local event decode failed');
            yield* [];
          };
        sdkMocks.sessions.push(session);
      }
      let connection: DaemonConnectionState | undefined;
      function Harness() {
        connection = useDaemonConnection();
        return null;
      }
      try {
        await renderWithProvider(
          <Harness />,
          { autoConnect: true, autoReconnect: false, sessionId: 'session-1' },
          undefined,
          availability,
        );
        await act(async () => {
          for (let i = 0; i < 10; i++) await flushPromises();
        });
        expect(connection?.error).toBeDefined();
        expect(native).toHaveBeenCalledOnce();
        expect(availability.getSnapshot()).toBe('available');
        expect(availability.getGeneration()).toBe(0);
        releaseHealth(Response.json({ status: 'ok' }));
        await act(async () => availability.check());
        expect(availability.getSnapshot()).toBe('available');
        expect(availability.getGeneration()).toBe(0);
        expect(native).toHaveBeenCalledTimes(2);
      } finally {
        act(() => availability.dispose());
      }
    },
  );

  it('warns about cleanup detach failure without a workspace availability controller', async () => {
    const detachFetch = vi.fn(async () => new Response(null, { status: 500 }));
    vi.stubGlobal('fetch', detachFetch);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    sdkMocks.sessions.push(
      createMockSession({
        clientId: 'cleanup-client',
        events: createIdleEvents(),
      }),
    );
    await renderWithProvider(null, {
      autoConnect: true,
      sessionId: 'session-1',
    });
    await act(async () => {
      root?.unmount();
      root = undefined;
      await flushPromises();
    });
    expect(detachFetch).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      '[DaemonSessionProvider] detach failed:',
      expect.any(Error),
    );
  });

  it('clears connection state when detaching the current session fails', async () => {
    const detachError = new Error('detach failed');
    const firstSession = createMockSession({
      sessionId: 'session-a',
      detach: vi.fn(async () => {
        throw detachError;
      }),
    });
    sdkMocks.sessions.push(firstSession);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });
    await act(async () => {
      await flushPromises();
    });
    expect(connection).toMatchObject({ sessionId: 'session-a' });

    await act(async () => {
      await expect(actions?.clearSession()).resolves.toBeUndefined();
    });

    expect(connection).toMatchObject({ status: 'connected' });
    expect(connection).not.toHaveProperty('sessionId');
    expect(blocks).toEqual([]);
    expect(firstSession.detach).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(
      '[DaemonSessionActions] detach on clear failed:',
      detachError,
    );
  });

  it.each([false, true])(
    'keeps a same-session replacement reconnecting after detach (strict clear: %s)',
    async (strictClear) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 204 })),
      );
      const detach = createDeferred<void>();
      const loaded = createDeferred<MockSession>();
      const close = createDeferred<void>();
      const first = createMockSession({
        sessionId: 'session-a',
        clientId: 'client-a',
        detach: vi.fn(() => detach.promise),
      });
      const events = vi.fn(async function* (
        opts: { signal?: AbortSignal } = {},
      ) {
        const aborted = new Promise<void>((resolve) => {
          if (opts.signal?.aborted) resolve();
          else
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
        });
        if (events.mock.calls.length === 1)
          await Promise.race([close.promise, aborted]);
        else await aborted;
        yield* [];
      });
      const replacement = createMockSession({
        sessionId: 'session-a',
        clientId: 'client-a',
        events,
      });
      sdkMocks.sessions.push(first);
      let actions: DaemonSessionActions | undefined;
      let connection: DaemonConnectionState | undefined;
      function Harness() {
        actions = useDaemonActions();
        connection = useDaemonConnection();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        sessionId: 'session-a',
      });
      await act(async () => flushPromises());
      expect(connection?.sessionId).toBe('session-a');
      sdkMocks.MockDaemonSessionClient.load.mockReturnValueOnce(loaded.promise);
      let loading!: Promise<void>;
      act(() => {
        loading = requireActions(actions).loadSession('session-a');
      });
      await act(async () => {
        await vi.waitFor(() =>
          expect(
            sdkMocks.MockDaemonSessionClient.load.mock.calls.at(-1)?.[1],
          ).toBe('session-a'),
        );
      });
      const rejected = vi.fn();
      let clearing: Promise<void> | undefined;
      if (strictClear) {
        act(() => {
          clearing = requireActions(actions)
            .clearSession({ requireDetachSessionId: 'session-a' })
            .catch(rejected);
        });
      }
      await act(async () => {
        loaded.resolve(replacement);
        await loading;
        await flushPromises();
      });
      if (strictClear) expect(events).not.toHaveBeenCalled();
      await act(async () => {
        detach.resolve();
        await clearing;
        await flushPromises();
      });
      if (strictClear) {
        expect(rejected).toHaveBeenCalledWith(
          new Error('Current session changed during detach'),
        );
      } else {
        expect(rejected).not.toHaveBeenCalled();
      }
      expect(events).toHaveBeenCalledOnce();
      expect(connection?.sessionId).toBe('session-a');
      await act(async () => {
        close.resolve();
        await expect
          .poll(() => events.mock.calls.length, { timeout: 2000 })
          .toBeGreaterThan(1);
      });
      expect(connection?.sessionId).toBe('session-a');
      expect(replacement.detach).not.toHaveBeenCalled();
    },
  );

  it('consumes a hydrated worktree restore without another load or registration', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    let registrations = 0;
    const restored = createMockSession({
      sessionId: 'session-b',
      workspaceCwd: '/secondary',
      clientId: 'legacy-host',
      state: { displayName: 'Restored worktree', mode: 'replay-ready' },
      lastEventId: 27,
      eventEpoch: 'epoch-restore',
      replaySnapshot: createTextReplaySnapshot('restored replay'),
      replayDegraded: true,
      replayPartial: true,
      historyHasMore: true,
      historyAnchorRecordId: 'anchor-restore-1',
      replayProjectionWatermark: 17,
      restoredArtifacts: [
        {
          id: 'a1',
          kind: 'link',
          storage: 'external_url',
          source: 'client',
          status: 'available',
          title: 'Restored artifact',
          url: 'https://example.com/restored',
          retention: 'restorable',
          clientRetained: true,
          createdAt: '2026-09-07T00:00:00.000Z',
          updatedAt: '2026-09-07T00:00:00.000Z',
        },
      ],
      detach: vi.fn(async () => {
        registrations -= 1;
      }),
    });
    sdkMocks.MockDaemonSessionClient.restoreWorktree.mockImplementationOnce(
      async (client: unknown) => {
        registrations += 1;
        restored.client = client as MockClient;
        return restored;
      },
    );
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    let trajectory: ReturnType<typeof useTrajectoryLiveSnapshot> | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let artifactHintSeen = false;
    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      history = useDaemonTranscriptHistory();
      trajectory = useTrajectoryLiveSnapshot();
      blocks = useDaemonTranscriptBlocks();
      artifactHintSeen ||=
        connection.artifactCountHint === 6 &&
        connection.artifactCountHintSessionId === 'session-b';
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      clientId: 'legacy-host',
      sessionSourceType: 'fixture-source',
      historyPageSize: 50,
      subagentTranscriptMode: 'summary',
    });

    await act(async () => {
      const restoredSession = await requireActions(
        actions,
      ).restoreWorktreeSession('session-b', { workspaceCwd: '/secondary' });
      expect(registrations).toBe(1);
      await requireActions(actions).loadSession('session-b', {
        workspaceCwd: '/secondary',
        sessionContext: { kind: 'workspace', cwd: '/secondary' },
        artifactCountHint: 6,
        restoredSession,
      });
      await flushPromises();
    });

    expect(
      sdkMocks.MockDaemonSessionClient.restoreWorktree,
    ).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      'session-b',
      {
        workspaceCwd: '/secondary',
        timeoutMs: 70_000,
        sourceType: 'fixture-source',
        liveReplayMode: 'summary',
        compactedReplayMode: 'summary',
        historyPageSize: 50,
      },
      'legacy-host',
    );
    expect(sdkMocks.MockDaemonSessionClient.load).not.toHaveBeenCalled();
    expect(registrations).toBe(1);
    expect(restored.detach).not.toHaveBeenCalled();
    expect(artifactHintSeen).toBe(true);
    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'restored replay' },
    ]);
    expect(connection).toMatchObject({
      sessionId: 'session-b',
      clientId: 'legacy-host',
      workspaceCwd: '/secondary',
      displayName: 'Restored worktree',
      restoredArtifacts: restored.restoredArtifacts,
      restoredArtifactsSessionId: 'session-b',
    });
    expect(connection?.artifactCountHint).toBeUndefined();
    expect(history?.hasMore).toBe(true);
    expect(trajectory).toMatchObject({
      epoch: 'epoch-restore',
      lastEventId: 27,
      incomplete: true,
    });
    expect(restored.historyAnchorRecordId).toBe('anchor-restore-1');
    expect(restored.replayProjectionWatermark).toBe(17);

    await act(async () => requireActions(actions).clearSession());
    expect(restored.detach).toHaveBeenCalledOnce();
    expect(registrations).toBe(0);
    expect(sdkMocks.MockDaemonSessionClient.load).not.toHaveBeenCalled();
  });

  it('releases a restored client when the provider unmounts before accepting it', async () => {
    const restored = createMockSession({ sessionId: 'session-b' });
    sdkMocks.MockDaemonSessionClient.restoreWorktree.mockResolvedValueOnce(
      restored,
    );
    let actions: DaemonSessionActions | undefined;
    function Harness() {
      actions = useDaemonActions();
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: false });

    let loading!: Promise<void>;
    await act(async () => {
      const restoredSession = await requireActions(
        actions,
      ).restoreWorktreeSession('session-b', {
        workspaceCwd: '/mock-workspace',
      });
      loading = requireActions(actions).loadSession('session-b', {
        workspaceCwd: '/mock-workspace',
        sessionContext: { kind: 'workspace', cwd: '/mock-workspace' },
        restoredSession,
      });
      root?.unmount();
      await expect(loading).rejects.toMatchObject({ name: 'AbortError' });
    });
    root = null;

    expect(restored.detach).toHaveBeenCalledOnce();
    expect(sdkMocks.MockDaemonSessionClient.load).not.toHaveBeenCalled();
  });

  it('uses session-scoped client IDs when switching between loaded sessions', async () => {
    const firstSession = createMockSession({
      sessionId: 'session-a',
      clientId: 'client-a',
    });
    const secondSession = createMockSession({
      sessionId: 'session-b',
      clientId: 'client-b',
    });
    const firstSessionReloaded = createMockSession({
      sessionId: 'session-a',
      clientId: 'client-a',
    });
    sdkMocks.sessions.push(firstSession, secondSession, firstSessionReloaded);
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });
    sdkMocks.MockDaemonSessionClient.load.mockClear();

    const loadB = requireActions(actions)
      .loadSession('session-b')
      .catch(() => undefined);
    await act(async () => {
      await wait(5);
      await flushPromises();
    });
    await loadB;

    const loadA = requireActions(actions)
      .loadSession('session-a')
      .catch(() => undefined);
    await act(async () => {
      await wait(5);
      await flushPromises();
    });
    await loadA;

    const loadCalls = sdkMocks.MockDaemonSessionClient.load.mock.calls;
    expect(loadCalls[0]?.[1]).toBe('session-b');
    expect(loadCalls[0]?.[3]).not.toBe('client-a');
    expect(loadCalls[1]?.[1]).toBe('session-a');
    expect(loadCalls[1]?.[3]).toBe('client-a');
  });

  it('hydrates Goal state without waiting for session metadata after a switch', async () => {
    sdkMocks.sessions.push(createMockSession({ sessionId: 'session-a' }));
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });

    const providers = createDeferred<unknown>();
    const commands =
      createDeferred<Awaited<ReturnType<MockSession['supportedCommands']>>>();
    const context =
      createDeferred<Awaited<ReturnType<MockSession['context']>>>();
    sdkMocks.workspaceProviders.mockReturnValueOnce(providers.promise);
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'session-b',
        supportedCommands: vi.fn(() => commands.promise),
        context: vi.fn(() => context.promise),
      }),
    );

    let loadSession: Promise<void> | undefined;
    act(() => {
      loadSession = requireActions(actions).loadSession('session-b');
    });
    await act(async () => {
      await wait(5);
      await loadSession;
      await flushPromises();
    });
    const goalStateBeforeMetadata = connection?.goalState;

    providers.resolve({
      v: 1,
      workspaceCwd: '/mock-workspace',
      initialized: true,
      providers: [],
    });
    commands.resolve({
      v: 1,
      sessionId: 'session-b',
      availableCommands: [],
      availableSkills: [],
    });
    context.resolve({
      v: 1,
      sessionId: 'session-b',
      workspaceCwd: '/mock-workspace',
      state: {},
    });
    await act(async () => {
      await flushPromises();
    });

    expect(goalStateBeforeMetadata).toEqual({
      v: 2,
      goal: null,
      activity: 'idle',
    });
    expect(connection?.goalState).toEqual({
      v: 2,
      goal: null,
      activity: 'idle',
    });
  });

  it('preserves hydrated Goal state when the event stream starts', async () => {
    sdkMocks.sessions.push(createMockSession({ sessionId: 'session-a' }));
    const goal = createDeferred<GoalStateResponse>();
    const eventApplied = createDeferred<void>();
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'session-b',
        goal: vi.fn(() => goal.promise),
        events: async function* events(opts = {}) {
          yield {
            v: 1,
            type: 'git_branch_changed',
            data: { branch: 'feature' },
          };
          eventApplied.resolve();
          await new Promise<void>((resolve) => {
            if (opts.signal?.aborted) {
              resolve();
              return;
            }
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
        },
      }),
    );
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });

    act(() => {
      void requireActions(actions).loadSession('session-b');
    });
    await act(async () => {
      await flushPromises();
    });
    expect(connection?.goalState).toBeUndefined();

    await act(async () => {
      goal.resolve({
        snapshot: { v: 2, goal: null, activity: 'idle' },
      });
      await eventApplied.promise;
      await flushPromises();
    });

    expect(connection).toMatchObject({
      sessionId: 'session-b',
      gitBranch: 'feature',
      goalState: { v: 2, goal: null, activity: 'idle' },
    });
  });

  it('retries a session switch while the target session is closing', async () => {
    const firstSession = createMockSession({ sessionId: 'session-a' });
    const secondSession = createMockSession({ sessionId: 'session-b' });
    sdkMocks.sessions.push(firstSession);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;
    let notices: readonly DaemonSessionNotice[] = [];

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      notices = useDaemonSessionNotices().notices;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
      historyPageSize: 100,
      reconnectDelayMs: 10,
      maxReconnectDelayMs: 100,
    });
    await act(async () => {
      await flushPromises();
    });
    sdkMocks.MockDaemonSessionClient.load.mockClear();
    const closingError = new DaemonHttpError(
      404,
      {
        code: 'session_closing',
        error:
          'No session with id "session-b". The session is closing; retry after close completes',
        sessionId: 'session-b',
      },
      'POST /session/:id/load: No session with id "session-b". The session is closing; retry after close completes',
    );
    sdkMocks.MockDaemonSessionClient.load
      .mockRejectedValueOnce(closingError)
      .mockRejectedValueOnce(closingError);
    sdkMocks.sessions.push(secondSession);

    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    vi.useFakeTimers();
    try {
      let switched: Promise<void> | undefined;
      act(() => {
        switched = requireActions(actions).loadSession('session-b');
      });
      if (!switched) throw new Error('Session switch was not started');
      await act(async () => {
        await flushPromises();
      });
      expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
        await flushPromises();
      });
      expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(2);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(20);
        await flushPromises();
      });
      expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(3);

      await act(async () => {
        await expect(switched).resolves.toBeUndefined();
        await flushPromises();
      });
      expect(connection).toMatchObject({
        status: 'connected',
        sessionId: 'session-b',
        missingSession: false,
      });
      expect(notices).toEqual([]);
    } finally {
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each([
    { code: 'acp_child_capacity_exhausted' },
    { data: { errorKind: 'acp_child_capacity_exhausted', httpStatus: 503 } },
  ])('stops automatic load retries on capacity rejection %j', async (body) => {
    sdkMocks.sessions.push(createMockSession({ sessionId: 'session-a' }));
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;
    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }
    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });
    await act(async () => flushPromises());
    sdkMocks.MockDaemonSessionClient.load.mockClear();
    sdkMocks.MockDaemonSessionClient.load.mockRejectedValue(
      new DaemonHttpError(503, body, 'capacity reached'),
    );
    vi.useFakeTimers();
    try {
      const switched = requireActions(actions)
        .loadSession('session-b')
        .catch(() => undefined);
      await act(async () => {
        await flushPromises();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
        await flushPromises();
      });
      await switched;
      expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledOnce();
      expect(connection).toMatchObject({
        status: 'error',
        sessionId: 'session-b',
        missingSession: false,
        error: 'capacity reached',
        capacityRecovery: { sessionId: 'session-b', mode: 'load' },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows a readable capacity reason on automatic load without an i18n provider', async () => {
    let connection: DaemonConnectionState | undefined;
    function Harness() {
      connection = useDaemonConnection();
      return null;
    }
    sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
      new DaemonHttpError(
        503,
        { code: 'acp_child_capacity_exhausted' },
        'capacity reached',
      ),
    );
    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'cold-session',
    });
    await act(async () => flushPromises());
    expect(connection).toMatchObject({
      status: 'error',
      missingSession: false,
      error:
        'The service has reached its concurrent capacity limit and cannot start this session. Try again later or cancel this operation.',
    });
  });

  it('retries restore_in_progress loads after the advertised delay', async () => {
    sdkMocks.sessions.push(createMockSession({ sessionId: 'session-a' }));
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });
    await act(async () => flushPromises());
    sdkMocks.MockDaemonSessionClient.load.mockClear();
    sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        {
          code: 'restore_in_progress',
          reason: 'restore_in_progress',
          retryable: true,
          retryAfterSeconds: 2,
          sessionId: 'session-b',
        },
        'Session restore is already in progress',
      ),
    );
    sdkMocks.sessions.push(createMockSession({ sessionId: 'session-b' }));

    vi.useFakeTimers();
    try {
      const switched = requireActions(actions).loadSession('session-b');
      await act(async () => flushPromises());
      expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledOnce();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_999);
        await flushPromises();
      });
      expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledOnce();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
        await switched;
        await flushPromises();
      });
      expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps an oversized restore_in_progress retry delay', async () => {
    sdkMocks.sessions.push(createMockSession({ sessionId: 'session-a' }));
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });
    await act(async () => flushPromises());
    sdkMocks.MockDaemonSessionClient.load.mockClear();
    sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        {
          code: 'restore_in_progress',
          reason: 'restore_in_progress',
          retryable: true,
          retryAfterSeconds: 100_000,
          sessionId: 'session-b',
        },
        'Session restore is already in progress',
      ),
    );
    sdkMocks.sessions.push(createMockSession({ sessionId: 'session-b' }));

    vi.useFakeTimers();
    try {
      const switched = requireActions(actions).loadSession('session-b');
      await act(async () => flushPromises());
      expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledOnce();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(59_999);
        await flushPromises();
      });
      expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledOnce();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
        await switched;
        await flushPromises();
      });
      expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not retry a closing session when auto-reconnect is disabled', async () => {
    sdkMocks.sessions.push(createMockSession({ sessionId: 'session-a' }));
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });
    sdkMocks.MockDaemonSessionClient.load.mockClear();
    sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
      new DaemonHttpError(
        404,
        {
          code: 'session_closing',
          error:
            'No session with id "session-b". The session is closing; retry after close completes',
          sessionId: 'session-b',
        },
        'POST /session/:id/load: No session with id "session-b". The session is closing; retry after close completes',
      ),
    );

    await expect(
      requireActions(actions).loadSession('session-b'),
    ).rejects.toThrow();
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
  });

  it('does not retry a missing session', async () => {
    sdkMocks.sessions.push(createMockSession({ sessionId: 'session-a' }));
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });
    await act(async () => {
      await flushPromises();
    });
    sdkMocks.MockDaemonSessionClient.load.mockClear();
    sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
      new DaemonHttpError(
        404,
        {
          code: 'session_not_found',
          error: 'No session with id "session-b"',
          sessionId: 'session-b',
        },
        'POST /session/:id/load: No session with id "session-b"',
      ),
    );

    await expect(
      requireActions(actions).loadSession('session-b'),
    ).rejects.toThrow();
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
  });

  it('does not retry a closing session after a newer switch', async () => {
    sdkMocks.sessions.push(createMockSession({ sessionId: 'session-a' }));
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
      reconnectDelayMs: 50,
      maxReconnectDelayMs: 50,
    });
    await act(async () => {
      await flushPromises();
    });
    sdkMocks.MockDaemonSessionClient.load.mockClear();
    sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
      new DaemonHttpError(
        404,
        {
          code: 'session_closing',
          error:
            'No session with id "session-b". The session is closing; retry after close completes',
          sessionId: 'session-b',
        },
        'POST /session/:id/load: No session with id "session-b". The session is closing; retry after close completes',
      ),
    );
    sdkMocks.sessions.push(createMockSession({ sessionId: 'session-c' }));

    vi.useFakeTimers();
    try {
      const loadB = requireActions(actions)
        .loadSession('session-b')
        .catch(() => undefined);
      await act(async () => {
        await flushPromises();
      });
      const loadC = requireActions(actions).loadSession('session-c');
      await act(async () => {
        await flushPromises();
      });
      await expect(loadC).resolves.toBeUndefined();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
        await flushPromises();
      });
      await loadB;

      expect(
        sdkMocks.MockDaemonSessionClient.load.mock.calls.map((call) => call[1]),
      ).toEqual(['session-b', 'session-c']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('forwards the checkpoint and loads the persisted branch separately', async () => {
    window.sessionStorage.clear();
    const sourceSession = createMockSession({
      sessionId: 'session-a',
      clientId: 'client-a',
    });
    const branchedSession = createMockSession({
      sessionId: 'session-b',
      clientId: 'client-b',
    });
    sdkMocks.branchSession.mockResolvedValue({
      sessionId: 'session-b',
      displayName: 'Branch 1',
    });
    sdkMocks.sessions.push(sourceSession, branchedSession);
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });
    sdkMocks.MockDaemonSessionClient.load.mockClear();

    const branch = requireActions(actions).branchSession({
      name: 'Branch 1',
      atRecordId: 'checkpoint-1',
    });
    await act(async () => {
      await wait(5);
      await flushPromises();
    });
    await expect(branch).resolves.toEqual({
      sessionId: 'session-b',
      displayName: 'Branch 1',
      switchStarted: true,
      switchCompleted: expect.any(Promise),
    });
    await expect((await branch).switchCompleted).resolves.toBe(true);
    expect(sdkMocks.branchSession).toHaveBeenCalledWith(
      'session-a',
      { name: 'Branch 1', atRecordId: 'checkpoint-1' },
      'client-a',
    );
    const loadCalls = sdkMocks.MockDaemonSessionClient.load.mock.calls;
    expect(loadCalls[0]?.[1]).toBe('session-b');
    expect(loadCalls[0]?.[3]).toMatch(/^webui_/);
  });

  it('rejects a concurrent branch and opens the first branch', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      workspaceCwd: '/mock-workspace',
      features: ['client_identity'],
      modelServices: [],
    });
    const sourceSession = createMockSession({
      sessionId: 'session-a',
      clientId: 'client-a',
    });
    const branchedSession = createMockSession({
      sessionId: 'session-b',
      clientId: 'client-b',
    });
    const firstBranch = createDeferred<{
      sessionId: string;
      displayName: string;
      clientId: string;
    }>();
    sdkMocks.branchSession.mockReturnValueOnce(firstBranch.promise);
    sdkMocks.sessions.push(sourceSession, branchedSession);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });
    sdkMocks.MockDaemonSessionClient.load.mockClear();

    let first!: Promise<{
      sessionId: string;
      displayName: string;
      switchStarted: boolean;
    }>;
    let second!: Promise<unknown>;
    await act(async () => {
      first = requireActions(actions).branchSession({ name: 'First' });
      second = requireActions(actions)
        .branchSession({ name: 'Second' })
        .catch((error: unknown) => error);
      await flushPromises();
    });
    await expect(second).resolves.toMatchObject({ name: 'InvalidStateError' });
    expect(sdkMocks.branchSession).toHaveBeenCalledOnce();
    let firstResult:
      | {
          sessionId: string;
          displayName: string;
          switchStarted: boolean;
          switchCompleted?: Promise<boolean>;
        }
      | undefined;
    await act(async () => {
      firstBranch.resolve({
        sessionId: 'session-b',
        displayName: 'First',
        clientId: 'client-b',
      });
      firstResult = await first;
      await flushPromises();
    });
    expect(firstResult).toEqual({
      sessionId: 'session-b',
      displayName: 'First',
      switchStarted: true,
      switchCompleted: expect.any(Promise),
    });
    await expect(firstResult!.switchCompleted).resolves.toBe(true);
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledOnce();
    expect(sdkMocks.MockDaemonSessionClient.load.mock.calls[0]?.[1]).toBe(
      'session-b',
    );
    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'session-b',
      clientId: 'client-b',
    });
  });
  it('exposes daemon capabilities on the connection state', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: ['client_heartbeat', 'workspace_memory'],
      modelServices: ['qwen'],
      workspaceCwd: '/mock-workspace',
    });
    sdkMocks.sessions.push(createMockSession());
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });

    expect(connection?.capabilities).toMatchObject({
      features: ['client_heartbeat', 'workspace_memory'],
      workspaceCwd: '/mock-workspace',
    });
  });

  it('exposes the restored session display name on the connection state', async () => {
    sdkMocks.sessions.push(
      createMockSession({ state: { displayName: 'Named session' } }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });

    expect(connection).toMatchObject({
      sessionId: 'session-1',
      displayName: 'Named session',
    });
  });

  it('updates the connection display name from metadata events', async () => {
    sdkMocks.sessions.push(
      createMockSession({
        events: async function* metadataEvents(
          opts: { signal?: AbortSignal } = {},
        ) {
          yield {
            id: 9,
            v: 1,
            type: 'session_metadata_updated',
            data: {
              sessionId: 'session-1',
              displayName: 'Updated session',
            },
          };
          await new Promise<void>((resolve) => {
            if (opts.signal?.aborted) {
              resolve();
              return;
            }
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
        },
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });

    expect(connection).toMatchObject({
      sessionId: 'session-1',
      displayName: 'Updated session',
      goalState: { v: 2, goal: null, activity: 'idle' },
    });
  });

  it('recovers internally when the daemon requests a state resync', async () => {
    const firstSession = createMockSession({
      sessionId: 'session-resync',
      events: async function* resyncEvents() {
        yield {
          id: 11,
          v: 1,
          type: 'state_resync_required',
          data: {
            reason: 'slow_client',
            lastDeliveredId: 10,
            earliestAvailableId: 15,
          },
        };
      },
    });
    const reloadedSession = createMockSession({
      sessionId: 'session-resync',
      events: createIdleEvents(),
    });
    sdkMocks.sessions.push(firstSession, reloadedSession);
    let connection: DaemonConnectionState | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      connection = useDaemonConnection();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await wait(20);
      await flushPromises();
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledWith(
      expect.anything(),
      'session-resync',
      { workspaceCwd: '/mock-workspace', timeoutMs: 70_000 },
      expect.any(String),
    );
    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'session-resync',
    });
    expect(blocks).toEqual([]);
  });

  it('marks the connection unhealthy after repeated heartbeat failures', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: ['client_heartbeat'],
      modelServices: [],
      workspaceCwd: '/mock-workspace',
    });
    const heartbeat = vi.fn(async () => {
      throw new Error('heartbeat lost');
    });
    sdkMocks.sessions.push(
      createMockSession({
        heartbeat,
        events: createIdleEvents(),
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      heartbeatIntervalMs: 1,
      heartbeatFailureThreshold: 2,
    });

    await act(async () => {
      await wait(50);
      await flushPromises();
    });

    expect(heartbeat.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(connection).toMatchObject({
      status: 'disconnected',
      error: 'heartbeat lost',
    });
  });

  it('retains standalone identity after transient heartbeat failures', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: ['client_heartbeat', 'standalone_sessions_v1'],
      modelServices: [],
      workspaceCwd: '/primary',
    });
    const heartbeat = vi.fn(async () => {
      throw new Error('heartbeat lost');
    });
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'standalone-heartbeat',
        workspaceCwd: '/private/standalone-heartbeat',
        session: {
          sessionId: 'standalone-heartbeat',
          workspaceCwd: '/private/standalone-heartbeat',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          projectlessOutputDirectory: '/output/standalone-heartbeat',
          workingDirectory: { state: 'ready' },
        },
        heartbeat,
        events: createIdleEvents(),
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'standalone-heartbeat',
      sessionContext: { kind: 'standalone' },
      heartbeatIntervalMs: 1,
      heartbeatFailureThreshold: 1,
    });
    await act(async () => {
      await wait(50);
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'disconnected',
      sessionId: 'standalone-heartbeat',
      sessionContext: { kind: 'standalone' },
      standaloneSession: { workingDirectory: { state: 'ready' } },
      error: 'heartbeat lost',
    });
  });

  it('clears standalone identity after a terminal heartbeat failure', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: ['client_heartbeat', 'standalone_sessions_v1'],
      modelServices: [],
      workspaceCwd: '/primary',
    });
    const heartbeat = vi.fn(async () => {
      throw Object.assign(new Error('session gone'), { status: 410 });
    });
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'standalone-gone',
        workspaceCwd: '/private/standalone-gone',
        session: {
          sessionId: 'standalone-gone',
          workspaceCwd: '/private/standalone-gone',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          projectlessOutputDirectory: '/output/standalone-gone',
          workingDirectory: { state: 'ready' },
        },
        heartbeat,
        events: createIdleEvents(),
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'standalone-gone',
      sessionContext: { kind: 'standalone' },
      heartbeatIntervalMs: 1,
      heartbeatFailureThreshold: 1,
    });
    await act(async () => {
      await wait(50);
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'disconnected',
      missingSession: true,
    });
    expect(connection?.sessionId).toBeUndefined();
    expect(connection?.sessionContext).toEqual({ kind: 'standalone' });
    expect(connection?.workspaceCwd).toBeUndefined();
    expect(connection?.standaloneSession).toBeUndefined();
  });

  it('ignores a late heartbeat failure from a replaced same-id attachment', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: ['client_heartbeat'],
      modelServices: [],
      workspaceCwd: '/mock-workspace',
    });
    const releaseHeartbeat = createDeferred<void>();
    const sourceHeartbeat = vi.fn(async () => {
      await releaseHeartbeat.promise;
      throw Object.assign(new Error('source session gone'), { status: 410 });
    });
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'session-a',
        clientId: 'client-a',
        heartbeat: sourceHeartbeat,
        events: createIdleEvents(),
      }),
      createMockSession({
        sessionId: 'session-a',
        clientId: 'client-b',
        events: createIdleEvents(),
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
      clientId: 'client-a',
      heartbeatIntervalMs: 20,
      heartbeatFailureThreshold: 1,
    });
    await vi.waitFor(() => expect(sourceHeartbeat).toHaveBeenCalled());

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect={true}
          sessionId="session-a"
          clientId="client-b"
          heartbeatIntervalMs={20}
          heartbeatFailureThreshold={1}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });
    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'session-a',
      clientId: 'client-b',
    });

    releaseHeartbeat.resolve();
    await act(async () => {
      await wait(30);
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'session-a',
      clientId: 'client-b',
      missingSession: false,
    });
    expect(connection?.error).toBeUndefined();
  });

  it('clears stale sessions on terminal HTTP heartbeat errors', async () => {
    sdkMocks.workspaceProviders.mockResolvedValue(
      workspaceProvidersWithReasoningPreview(),
    );
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: ['client_heartbeat'],
      modelServices: [],
      workspaceCwd: '/mock-workspace',
    });
    const heartbeat = vi.fn(async () => {
      throw Object.assign(new Error('session gone'), { status: 410 });
    });
    sdkMocks.sessions.push(
      createMockSession({
        heartbeat,
        context: vi.fn(async () => sessionContextWithModels('session-1')),
        events: createIdleEvents(),
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      heartbeatIntervalMs: 20,
      heartbeatFailureThreshold: 1,
    });

    await act(async () => {
      await wait(50);
      await flushPromises();
    });

    expect(heartbeat).toHaveBeenCalled();
    expect(connection).toMatchObject({
      status: 'disconnected',
      error: 'session gone',
      errorStatus: 410,
      missingSession: true,
      capabilities: {
        workspaceCwd: '/mock-workspace',
        features: ['client_heartbeat'],
      },
    });
    expect(connection?.sessionId).toBeUndefined();
    expect(connection?.context).toBeUndefined();
    expect(connection?.reasoning).toBeUndefined();
    expect(connection?.models?.[0]?.reasoningPreview).toEqual({
      enabled: true,
      effort: 'xhigh',
      efforts: ['low', 'medium', 'xhigh'],
      defaultEffort: 'xhigh',
    });
  });

  it('uses recent HTTP status when heartbeat threshold ends with transport failure', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: ['client_heartbeat'],
      modelServices: [],
      workspaceCwd: '/mock-workspace',
    });
    const heartbeat = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('session gone'), { status: 410 }),
      )
      .mockRejectedValue(new Error('heartbeat lost'));
    sdkMocks.sessions.push(
      createMockSession({
        heartbeat,
        events: createIdleEvents(),
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      heartbeatIntervalMs: 1,
      heartbeatFailureThreshold: 2,
    });

    await vi.waitFor(() =>
      expect(heartbeat.mock.calls.length).toBeGreaterThanOrEqual(2),
    );
    await act(async () => {
      await flushPromises();
    });
    expect(connection).toMatchObject({
      status: 'disconnected',
      error: 'session gone',
      errorStatus: 410,
      missingSession: true,
    });
    expect(connection?.sessionId).toBeUndefined();
  });

  it('preserves missing-session heartbeat status across later HTTP failures', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: ['client_heartbeat'],
      modelServices: [],
      workspaceCwd: '/mock-workspace',
    });
    const heartbeat = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('session gone'), { status: 410 }),
      )
      .mockRejectedValue(
        Object.assign(new Error('server error'), { status: 500 }),
      );
    sdkMocks.sessions.push(
      createMockSession({
        heartbeat,
        events: createIdleEvents(),
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      heartbeatIntervalMs: 1,
      heartbeatFailureThreshold: 2,
    });

    await vi.waitFor(() =>
      expect(heartbeat.mock.calls.length).toBeGreaterThanOrEqual(2),
    );
    await act(async () => {
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'disconnected',
      error: 'session gone',
      errorStatus: 410,
      missingSession: true,
    });
    expect(connection?.sessionId).toBeUndefined();
  });

  it('clears prompt state on terminal HTTP heartbeat errors', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: ['client_heartbeat'],
      modelServices: [],
      workspaceCwd: '/mock-workspace',
    });
    const releaseHeartbeatFailure = createDeferred<void>();
    const heartbeat = vi.fn(async () => {
      await releaseHeartbeatFailure.promise;
      throw Object.assign(new Error('session gone'), { status: 410 });
    });
    const submitStarted = createDeferred<void>();
    const session = createMockSession({
      heartbeat,
      submitPrompt: vi.fn((_req: unknown, signal?: AbortSignal) => {
        submitStarted.resolve();
        return new Promise<NonBlockingPromptAccepted>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(createAbortError()), {
            once: true,
          });
        });
      }),
      events: createIdleEvents(),
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonUiSessionActions | undefined;
    let streamingState: ReturnType<typeof useDaemonStreamingState> = 'idle';

    function Harness() {
      actions = useDaemonActions();
      streamingState = useDaemonStreamingState();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      heartbeatIntervalMs: 1,
      heartbeatFailureThreshold: 1,
    });
    const providerActions = requireActions(actions);

    let promptResult: Promise<unknown> | undefined;
    await act(async () => {
      promptResult = providerActions.sendPrompt('still running');
      await submitStarted.promise;
      await flushPromises();
    });

    await act(async () => {
      releaseHeartbeatFailure.resolve();
      await wait(50);
      await flushPromises();
    });

    expect(streamingState).toBe('idle');
    const runningPrompt = promptResult;
    if (!runningPrompt) throw new Error('prompt was not started');
    await expect(runningPrompt).resolves.toEqual({
      stopReason: 'cancelled',
    });
  });

  it.each([401, 403])(
    'enters auth-error state on %d heartbeat auth failures',
    async (status) => {
      sdkMocks.capabilities.mockResolvedValue({
        v: 1,
        mode: 'http-bridge',
        features: ['client_heartbeat'],
        modelServices: [],
        workspaceCwd: '/mock-workspace',
      });
      const heartbeat = vi.fn(async () => {
        throw Object.assign(new Error('Unauthorized'), { status });
      });
      sdkMocks.sessions.push(
        createMockSession({
          heartbeat,
          async *events(opts = {}) {
            yield replayComplete;
            yield lifecycleFrame(1, 'started');
            await untilAborted(opts.signal);
          },
        }),
      );
      let connection: DaemonConnectionState | undefined;
      let trajectory: ReturnType<typeof useTrajectoryLiveSnapshot> | undefined;

      function Harness() {
        connection = useDaemonConnection();
        trajectory = useTrajectoryLiveSnapshot();
        return null;
      }

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        autoReconnect: true,
        heartbeatIntervalMs: 1,
        heartbeatFailureThreshold: 1,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      });

      await act(async () => {
        await wait(20);
        await flushPromises();
      });

      expect(heartbeat).toHaveBeenCalled();
      expect(trajectory).toMatchObject({
        status: 'stale',
        reason: 'auth_failure',
      });
      expect([...trajectory!.tools.entries.values()][0]?.status).toBe(
        'unknown',
      );
      expect(connection).toMatchObject({
        status: 'error',
        error: 'Unauthorized',
        errorStatus: status,
      });
      expect(connection?.sessionId).toBeUndefined();
      expect(connection?.context).toBeUndefined();
      expect(connection?.reasoning).toBeUndefined();
    },
  );

  it('ignores stale connect attempts after provider props change', async () => {
    const staleLoad = createDeferred<MockSession>();
    const staleSession = createMockSession({ sessionId: 'session-a' });
    const activeSession = createMockSession({ sessionId: 'session-b' });
    sdkMocks.MockDaemonSessionClient.load
      .mockImplementationOnce(async () => staleLoad.promise)
      .mockImplementationOnce(async () => activeSession);
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect={true}
          sessionId="session-a"
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4171"
          autoConnect={true}
          sessionId="session-b"
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });
    expect(connection).toMatchObject({ sessionId: 'session-b' });

    staleLoad.resolve(staleSession);
    await act(async () => {
      await flushPromises();
    });
    expect(connection).toMatchObject({ sessionId: 'session-b' });
  });

  it('rejects interrupted session loads as AbortError during cleanup', async () => {
    const session = createMockSession({ events: createIdleEvents() });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      actions = useDaemonActions();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });
    sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(async () => {
      throw createAbortError();
    });

    await act(async () => {
      const loadPromise = requireActions(actions).loadSession('session-b');
      await expect(loadPromise).rejects.toMatchObject({
        name: 'AbortError',
      });
      await flushPromises();
    });
    expect(blocks).toEqual([]);
  });

  it('does not attach a session after its load watchdog expires', async () => {
    const firstSession = createMockSession({ sessionId: 'session-a' });
    const lateSession = createMockSession({ sessionId: 'session-b' });
    const lateLoad = createDeferred<MockSession>();
    sdkMocks.sessions.push(firstSession);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });
    await act(async () => {
      await flushPromises();
    });
    sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
      async () => lateLoad.promise,
    );

    vi.useFakeTimers();
    try {
      const loadPromise = requireActions(actions).loadSession('session-b');
      const rejection = loadPromise.catch((error: unknown) => error);
      await act(async () => {
        await flushPromises();
        await vi.advanceTimersByTimeAsync(75_000);
      });
      const loadError = await rejection;
      expect(loadError).toBeInstanceOf(Error);
      expect((loadError as Error).message).toContain('Session load timed out');
      expect(connection).toMatchObject({ sessionId: undefined });

      lateLoad.resolve(lateSession);
      await act(async () => {
        await flushPromises();
      });
      expect(connection).toMatchObject({ sessionId: undefined });
    } finally {
      vi.useRealTimers();
    }
  });

  it('surfaces a restore 504 without treating the session as missing', async () => {
    sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
      new DaemonHttpError(
        504,
        {
          code: 'session_restore_timeout',
          errorKind: 'restore_timeout',
          retryable: true,
        },
        'AcpSessionBridge session/load timed out after 60000ms',
      ),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
      sessionId: 'large-session',
    });

    expect(connection).toMatchObject({
      status: 'error',
      error: 'AcpSessionBridge session/load timed out after 60000ms',
      errorStatus: 504,
      missingSession: false,
    });
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledWith(
      expect.anything(),
      'large-session',
      { workspaceCwd: '/mock-workspace', timeoutMs: 70_000 },
      expect.any(String),
    );
  });

  it.each(['', 'bailian', 'qwen3.8-max', 'standalone'])(
    'synchronizes an observer model after logout without a provider reload (model: %s)',
    async (testCase) => {
      const standalone = testCase === 'standalone';
      const modelId = standalone ? 'qwen3.8-max' : testCase;
      if (standalone)
        sdkMocks.capabilities.mockResolvedValue({
          workspaceCwd: '/primary',
          features: ['standalone_sessions_v1'],
        });
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 204 })),
      );
      const changed = createDeferred<void>();
      let signedOut = false;
      const context = vi.fn(
        async (): Promise<DaemonSessionContextStatus> => ({
          v: 1,
          sessionId: 'observer',
          workspaceCwd: '/mock-workspace',
          state: {
            models: {
              currentModelId: signedOut ? modelId : 'qwen3.8-max',
              availableModels: (signedOut
                ? modelId && modelId !== 'qwen3.8-max'
                  ? [modelId]
                  : []
                : ['qwen3.8-max']
              ).map((id) => ({ modelId: id })),
            },
          },
        }),
      );
      const session = createMockSession({
        sessionId: 'observer',
        ...(standalone
          ? {
              session: {
                sessionId: 'observer',
                workspaceCwd: '/mock-workspace',
                sourceType: 'standalone',
                context: { kind: 'standalone' },
                projectlessOutputDirectory: '/output/observer',
                workingDirectory: { state: 'ready' },
              },
            }
          : {}),
        context,
        async *events(opts) {
          await changed.promise;
          yield {
            v: 1,
            id: 1,
            type: 'model_switched',
            data: {
              sessionId: 'observer',
              modelId,
              subscriptionSignedOut: true,
            },
          } as DaemonEvent;
          yield* createIdleEvents()(opts);
        },
      });
      sdkMocks.sessions.push(session);
      const originalWorkspace =
        sdkMocks.workspaceByCwd.getMockImplementation()!;
      const reload = vi.fn();
      sdkMocks.workspaceByCwd.mockImplementation((cwd) => ({
        ...originalWorkspace(cwd),
        reloadModelProviders: reload,
        workspaceProviders: sdkMocks.workspaceProviders,
      }));
      let connection: DaemonConnectionState | undefined;
      let transcript: readonly DaemonTranscriptBlock[] = [];
      function Harness() {
        connection = useDaemonConnection();
        transcript = useDaemonTranscriptBlocks();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        ...(standalone
          ? {
              sessionId: 'observer',
              sessionContext: { kind: 'standalone' as const },
            }
          : {}),
      });
      expect(connection?.currentModel).toBe('qwen3.8-max');
      sdkMocks.workspaceByCwd.mockClear();
      sdkMocks.workspaceProviders.mockResolvedValue({
        v: 1,
        initialized: true,
        workspaceCwd: '/mock-workspace',
        providers: [],
      });
      await act(async () => {
        signedOut = true;
        changed.resolve();
        await flushPromises();
      });
      expect(connection?.currentModel).toBe(modelId || undefined);
      expect(connection?.models?.map((model) => model.id)).toEqual(
        modelId && modelId !== 'qwen3.8-max' ? [modelId] : [],
      );
      expect(connection?.providers?.current?.authType).toBeUndefined();
      expect(connection?.sessionId).toBe('observer');
      expect(reload).not.toHaveBeenCalled();
      if (standalone) expect(sdkMocks.workspaceByCwd).not.toHaveBeenCalled();
      expect(
        transcript.some(
          (block) =>
            block.kind === 'status' && block.source === 'model_switched',
        ),
      ).toBe(false);
    },
  );

  it.each([false, true])(
    'keeps a refreshed model catalog when an older same-session load settles (read only: %s)',
    async (readOnly) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 204 })),
      );
      const catalog = (modelId: string): DaemonSessionContextStatus => ({
        v: 1,
        sessionId: 'session-a',
        workspaceCwd: '/mock-workspace',
        state: {
          models: {
            currentModelId: readOnly ? modelId : 'catalog-a0',
            availableModels: [{ modelId }],
          },
        },
      });
      const initial = createMockSession({
        sessionId: 'session-a',
        context: vi.fn(async () => catalog('catalog-a0')),
      });
      sdkMocks.sessions.push(initial);
      let actions: DaemonSessionActions | undefined;
      let connection: DaemonConnectionState | undefined;
      function Harness() {
        actions = useDaemonActions();
        connection = useDaemonConnection();
        return null;
      }
      await renderWithProvider(<Harness />, { autoConnect: true });
      expect(connection?.models?.map((m) => m.id)).toEqual(['catalog-a0']);
      const goal = createDeferred<GoalStateResponse>();
      const subscribed = createDeferred<void>();
      const context = vi
        .fn()
        .mockResolvedValueOnce(catalog('catalog-a'))
        .mockResolvedValue(catalog('catalog-b'));
      const replacement = createMockSession({
        sessionId: 'session-a',
        context,
        goal: vi.fn(() => goal.promise),
        events: createPendingEvents(subscribed),
      });
      replacement.client = initial.client;
      sdkMocks.MockDaemonSessionClient.load.mockResolvedValueOnce(replacement);
      const originalWorkspace =
        sdkMocks.workspaceByCwd.getMockImplementation()!;
      const reloadModelProviders = vi.fn(async () => ({
        status: 'applied' as const,
      }));
      sdkMocks.workspaceByCwd.mockImplementation((cwd) => ({
        ...originalWorkspace(cwd),
        reloadModelProviders,
        workspaceProviders: sdkMocks.workspaceProviders,
      }));
      let reload: Promise<void> | undefined;
      act(() => {
        reload = requireActions(actions).reloadSession(
          new AbortController().signal,
        );
      });
      await act(async () => {
        await flushPromises();
      });
      expect(context).toHaveBeenCalledOnce();
      await act(async () => {
        await requireActions(actions).refreshModels(
          undefined,
          readOnly ? { reloadProviders: false } : undefined,
        );
      });
      expect(connection?.models?.map((m) => m.id)).toEqual(['catalog-b']);
      await act(async () => {
        goal.resolve({ snapshot: { v: 2, goal: null, activity: 'idle' } });
        await reload;
        await subscribed.promise;
        await flushPromises();
      });
      expect(connection?.models?.map((m) => m.id)).toEqual(['catalog-b']);
      expect(connection?.currentModel).toBe(
        readOnly ? 'catalog-b' : 'catalog-a0',
      );
      expect(reloadModelProviders).toHaveBeenCalledTimes(readOnly ? 0 : 1);
    },
  );

  it('keeps the current transcript when a same-session reload is aborted', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    const replacement = createDeferred<MockSession>();
    const currentSession = createMockSession({
      sessionId: 'session-a',
      replaySnapshot: createTextReplaySnapshot('current transcript'),
    });
    sdkMocks.sessions.push(currentSession);
    let actions: DaemonSessionActions | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      actions = useDaemonActions();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });
    sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
      async () => replacement.promise,
    );
    const controller = new AbortController();
    let reloadOutcome: Promise<unknown> | undefined;
    act(() => {
      reloadOutcome = requireActions(actions)
        .reloadSession(controller.signal)
        .then(
          () => undefined,
          (error: unknown) => error,
        );
    });
    await act(async () => {
      await flushPromises();
    });

    const refreshedSession = createMockSession({
      sessionId: 'session-a',
      replaySnapshot: createTextReplaySnapshot('replacement transcript'),
    });
    let outcome: unknown;
    await act(async () => {
      controller.abort();
      replacement.resolve(refreshedSession);
      outcome = await reloadOutcome;
      await flushPromises();
    });
    expect(outcome).toMatchObject({ name: 'AbortError' });

    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'current transcript' },
    ]);
    expect(currentSession.detach).not.toHaveBeenCalled();
    expect(refreshedSession.detach).toHaveBeenCalledOnce();

    await act(async () => {
      root?.unmount();
      root = null;
      await flushPromises();
    });
  });

  it('detaches the source attachment once after a same-session reload', async () => {
    const detachFetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(null, { status: 204 }),
    );
    vi.stubGlobal('fetch', detachFetch);
    const currentSession = createMockSession({
      sessionId: 'session-a',
      clientId: 'client-a',
      events: createIdleEvents(),
    });
    const replacementSession = createMockSession({
      sessionId: 'session-a',
      clientId: 'client-b',
      events: createIdleEvents(),
    });
    sdkMocks.sessions.push(currentSession);
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });
    sdkMocks.MockDaemonSessionClient.load.mockResolvedValueOnce(
      replacementSession,
    );

    let reload: Promise<void> | undefined;
    act(() => {
      reload = requireActions(actions).reloadSession(
        new AbortController().signal,
      );
    });
    await act(async () => {
      await flushPromises();
    });
    await expect(reload).resolves.toBeUndefined();

    await act(async () => {
      root?.unmount();
      root = null;
      await flushPromises();
    });

    expect(currentSession.detach).toHaveBeenCalledOnce();
    expect(detachFetch).toHaveBeenCalledOnce();
    expect(
      new Headers(detachFetch.mock.calls[0][1]?.headers).get(
        'X-Qwen-Client-Id',
      ),
    ).toBe('client-b');
  });

  it('retires both attachments when unmounted during a same-session reload', async () => {
    const detachFetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(null, { status: 204 }),
    );
    vi.stubGlobal('fetch', detachFetch);
    const replacement = createDeferred<MockSession>();
    const source = createMockSession({
      sessionId: 'session-a',
      clientId: 'client-a',
      events: createIdleEvents(),
    });
    const target = createMockSession({
      sessionId: 'session-a',
      clientId: 'client-b',
      events: createIdleEvents(),
    });
    sdkMocks.sessions.push(source);
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    sdkMocks.MockDaemonSessionClient.load.mockClear();
    sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
      async () => replacement.promise,
    );
    let reloadOutcome: Promise<unknown> | undefined;
    act(() => {
      reloadOutcome = requireActions(actions)
        .reloadSession(new AbortController().signal)
        .then(
          () => undefined,
          (error: unknown) => error,
        );
    });
    await act(async () => {
      await flushPromises();
    });
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledOnce();

    await act(async () => {
      root?.unmount();
      root = null;
    });
    await expect(reloadOutcome).resolves.toMatchObject({ name: 'AbortError' });

    replacement.resolve(target);
    await act(async () => {
      await flushPromises();
    });

    const detachedClientIds = detachFetch.mock.calls.map(([, init]) =>
      new Headers(init?.headers).get('X-Qwen-Client-Id'),
    );
    expect(detachedClientIds).toEqual(
      expect.arrayContaining(['client-a', 'client-b']),
    );
  });

  it('clears transcript immediately for default session switches', async () => {
    const nextSession = createDeferred<MockSession>();
    const currentSession = createMockSession({
      replaySnapshot: createTextReplaySnapshot('old transcript'),
    });
    sdkMocks.sessions.push(currentSession);
    let actions: DaemonSessionActions | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      actions = useDaemonActions();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });
    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'old transcript' },
    ]);
    sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
      async () => nextSession.promise,
    );

    const loadPromise = requireActions(actions)
      .loadSession('session-b')
      .catch(() => undefined);
    await act(async () => {
      await flushPromises();
    });

    expect(blocks).toEqual([]);
    nextSession.resolve(
      createMockSession({
        sessionId: 'session-b',
        replaySnapshot: createTextReplaySnapshot('new transcript'),
      }),
    );
    await act(async () => {
      await loadPromise;
      await flushPromises();
    });
    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'new transcript' },
    ]);
  });

  it('keeps the cleared target and exposes the error when load fails', async () => {
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'session-a',
        workspaceCwd: '/work/a',
        replaySnapshot: createTextReplaySnapshot('old transcript'),
      }),
    );
    let actions: DaemonSessionActions | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      blocks = useDaemonTranscriptBlocks();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => flushPromises());
    sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
      new Error('load failed'),
    );

    await act(async () => {
      await expect(
        requireActions(actions).loadSession('session-b', {
          workspaceCwd: '/work/b',
        }),
      ).rejects.toThrow('load failed');
      await flushPromises();
    });

    expect(blocks).toEqual([]);
    expect(connection).toMatchObject({
      sessionId: 'session-b',
      workspaceCwd: '/work/b',
      error: 'load failed',
    });
  });

  it('loads controlled sessionId changes', async () => {
    const nextSession = createDeferred<MockSession>();
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'session-a',
        replaySnapshot: createTextReplaySnapshot('old transcript'),
      }),
    );
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });
    expect(connection).toMatchObject({ sessionId: 'session-a' });
    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'old transcript' },
    ]);
    sdkMocks.MockDaemonSessionClient.load.mockClear();
    sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
      async () => nextSession.promise,
    );

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect={true}
          sessionId="session-b"
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection).toMatchObject({
      sessionId: 'session-b',
      loadingTranscript: true,
    });
    expect(blocks).toEqual([]);
    nextSession.resolve(
      createMockSession({
        sessionId: 'session-b',
        replaySnapshot: createTextReplaySnapshot('new transcript'),
      }),
    );
    await act(async () => {
      await wait(5);
      await flushPromises();
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledWith(
      expect.anything(),
      'session-b',
      { workspaceCwd: '/mock-workspace', timeoutMs: 70_000 },
      expect.any(String),
    );
    expect(connection).toMatchObject({ sessionId: 'session-b' });
    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'new transcript' },
    ]);
  });

  it('keeps an imperatively loaded session when controlled workspace props catch up', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(undefined, { status: 204 })),
    );
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'session-a',
        workspaceCwd: '/work/a',
      }),
    );
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
      workspaceCwd: '/work/a',
    });
    sdkMocks.MockDaemonSessionClient.load.mockClear();
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'session-b',
        workspaceCwd: '/work/b',
      }),
    );

    let loadSession: Promise<void> | undefined;
    act(() => {
      loadSession = requireActions(actions).loadSession('session-b', {
        workspaceCwd: '/work/b',
      });
    });
    await act(async () => {
      await wait(5);
      await flushPromises();
    });
    await act(async () => {
      await loadSession;
      await flushPromises();
    });
    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'session-b',
      workspaceCwd: '/work/b',
    });

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect={true}
          sessionId="session-b"
          workspaceCwd="/work/b"
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledOnce();
    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'session-b',
      workspaceCwd: '/work/b',
      missingSession: false,
    });
  });

  it('clears transcript loading after replay before metadata finishes', async () => {
    const providers = createDeferred<unknown>();
    const commands =
      createDeferred<Awaited<ReturnType<MockSession['supportedCommands']>>>();
    const context =
      createDeferred<Awaited<ReturnType<MockSession['context']>>>();
    sdkMocks.workspaceProviders.mockReturnValueOnce(providers.promise);
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'session-a',
        replaySnapshot: createTextReplaySnapshot('restored transcript'),
        supportedCommands: vi.fn(() => commands.promise),
        context: vi.fn(() => context.promise),
      }),
    );
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });
    await act(async () => {
      await flushPromises();
    });

    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'restored transcript' },
    ]);
    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'session-a',
      loadingTranscript: undefined,
    });

    providers.resolve({
      v: 1,
      workspaceCwd: '/mock-workspace',
      initialized: true,
      providers: [],
    });
    commands.resolve({
      v: 1,
      sessionId: 'session-a',
      availableCommands: [],
      availableSkills: [],
    });
    context.resolve({
      v: 1,
      sessionId: 'session-a',
      workspaceCwd: '/mock-workspace',
      state: {},
    });
    await act(async () => {
      await flushPromises();
    });
  });

  it('ignores stale metadata from a replaced same-id attachment', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    const providersA = createDeferred<unknown>();
    const commandsA =
      createDeferred<Awaited<ReturnType<MockSession['supportedCommands']>>>();
    const contextA =
      createDeferred<Awaited<ReturnType<MockSession['context']>>>();
    sdkMocks.workspaceProviders.mockReturnValueOnce(providersA.promise);
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'session-a',
        clientId: 'client-a',
        replaySnapshot: createTextReplaySnapshot('session a transcript'),
        supportedCommands: vi.fn(() => commandsA.promise),
        context: vi.fn(() => contextA.promise),
      }),
      createMockSession({
        sessionId: 'session-a',
        clientId: 'client-b',
        replaySnapshot: createTextReplaySnapshot('replacement transcript'),
      }),
    );
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
      clientId: 'client-a',
    });
    await act(async () => {
      await flushPromises();
    });
    expect(connection).toMatchObject({ sessionId: 'session-a' });
    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'session a transcript' },
    ]);

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect={true}
          sessionId="session-a"
          clientId="client-b"
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });
    expect(connection).toMatchObject({
      sessionId: 'session-a',
      clientId: 'client-b',
      loadingTranscript: undefined,
    });
    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'replacement transcript' },
    ]);

    providersA.resolve({
      v: 1,
      workspaceCwd: '/mock-workspace',
      initialized: true,
      providers: [],
    });
    commandsA.resolve({
      v: 1,
      sessionId: 'session-a',
      availableCommands: [],
      availableSkills: [],
    });
    contextA.resolve({
      v: 1,
      sessionId: 'session-a',
      workspaceCwd: '/mock-workspace',
      state: { models: { currentModel: 'stale-model' } },
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection).toMatchObject({
      sessionId: 'session-a',
      clientId: 'client-b',
    });
    expect(connection?.currentModel).not.toBe('stale-model');
    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'replacement transcript' },
    ]);
  });

  it('loads controlled sessionId on mount without creating a session', async () => {
    sdkMocks.sessions.push(createMockSession({ sessionId: 'session-a' }));
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledWith(
      expect.anything(),
      'session-a',
      { workspaceCwd: '/mock-workspace', timeoutMs: 70_000 },
      expect.any(String),
    );
    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).not.toHaveBeenCalled();
    expect(connection).toMatchObject({ sessionId: 'session-a' });
  });

  it('publishes the loaded workspace instead of the primary fallback', async () => {
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'session-a',
        workspaceCwd: '/secondary-workspace',
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });

    expect(connection).toMatchObject({
      sessionId: 'session-a',
      sessionContext: {
        kind: 'workspace',
        cwd: '/secondary-workspace',
      },
      workspaceCwd: '/secondary-workspace',
    });
  });

  it('does not duplicate the initial controlled load when workspace is set', async () => {
    sdkMocks.sessions.push(
      createMockSession({ sessionId: 'session-a', clientId: 'client-a' }),
    );

    await renderWithProvider(null, {
      autoConnect: true,
      sessionId: 'session-a',
      workspaceCwd: '/mock-workspace',
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledOnce();
  });

  it('marks controlled sessionId load as loading transcript before load returns', async () => {
    const pendingSession = createDeferred<MockSession>();
    sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
      async () => pendingSession.promise,
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });

    expect(connection).toMatchObject({
      status: 'connecting',
      sessionId: 'session-a',
      loadingTranscript: true,
    });

    pendingSession.resolve(createMockSession({ sessionId: 'session-a' }));
    await act(async () => {
      await flushPromises();
    });
  });

  it.each(['turn_complete', 'turn_error'] as const)(
    'refreshes recovery after an observed %s without submitting a prompt',
    async (terminalType) => {
      const start = createDeferred<void>();
      const finish = createDeferred<void>();
      const initial = {
        v: 1 as const,
        sessionId: 'session-1',
        workspaceCwd: '/mock-workspace',
        state: {},
        recovery: { kind: 'interrupted_prompt' as const, canContinue: true },
      };
      const recovery =
        terminalType === 'turn_complete'
          ? { kind: 'clean' as const, canContinue: false }
          : initial.recovery;
      const context = vi
        .fn()
        .mockResolvedValueOnce(initial)
        .mockResolvedValue({ ...initial, recovery });
      const session = createMockSession({
        context,
        lastEventId: 10,
        async *events(opts) {
          yield {
            v: 1,
            id: 9,
            type: 'turn_complete',
            data: { promptId: 'old', stopReason: 'end_turn' },
          };
          await start.promise;
          yield {
            v: 1,
            id: 11,
            type: 'pending_prompt_started',
            data: { promptId: 'observed' },
          };
          await finish.promise;
          yield {
            v: 1,
            id: 12,
            type: terminalType,
            data: {
              promptId: 'observed',
              stopReason: 'end_turn',
              message: 'interrupted',
            },
          };
          yield* createIdleEvents()(opts);
        },
      });
      sdkMocks.sessions.push(session);
      let connection: DaemonConnectionState | undefined;
      function Harness() {
        connection = useDaemonConnection();
        return null;
      }
      await renderWithProvider(<Harness />, { autoConnect: true });
      expect(connection?.context?.recovery).toEqual(initial.recovery);
      expect(context).toHaveBeenCalledOnce();
      await act(async () => {
        start.resolve();
        await flushPromises();
      });
      expect(connection?.context?.recovery?.canContinue).toBe(false);
      await act(async () => {
        finish.resolve();
        await flushPromises();
      });
      expect(context).toHaveBeenCalledTimes(2);
      expect(connection?.context?.recovery).toEqual(recovery);
      expect(session.submitPrompt).not.toHaveBeenCalled();
    },
  );

  it('refreshes recovery after a rewind drops the interrupted turn', async () => {
    const rewind = createDeferred<void>();
    const initial = {
      v: 1 as const,
      sessionId: 'session-1',
      workspaceCwd: '/mock-workspace',
      state: {},
      recovery: { kind: 'interrupted_prompt' as const, canContinue: true },
    };
    const clean = { kind: 'clean' as const, canContinue: false };
    const context = vi
      .fn()
      .mockResolvedValueOnce(initial)
      .mockResolvedValue({ ...initial, recovery: clean });
    const session = createMockSession({
      context,
      lastEventId: 10,
      async *events(opts) {
        await rewind.promise;
        yield {
          v: 1,
          id: 11,
          type: 'session_rewound',
          data: {
            sessionId: 'session-1',
            promptId: 'session-1########2',
            targetTurnIndex: 1,
          },
        };
        yield* createIdleEvents()(opts);
      },
    });
    sdkMocks.sessions.push(session);
    let connection: DaemonConnectionState | undefined;
    function Harness() {
      connection = useDaemonConnection();
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: true });
    expect(connection?.context?.recovery).toEqual(initial.recovery);
    expect(context).toHaveBeenCalledOnce();
    await act(async () => {
      rewind.resolve();
      await flushPromises();
    });
    expect(context).toHaveBeenCalledTimes(2);
    expect(connection?.context?.recovery).toEqual(clean);
  });

  it.each(['stream_end', 'transport_error'] as const)(
    'ignores recovery reads from a previous subscription after %s',
    async (ending) => {
      const finish = createDeferred<void>();
      const close = createDeferred<void>();
      const resubscribed = createDeferred<void>();
      const delayed =
        createDeferred<Awaited<ReturnType<MockSession['context']>>>();
      const sessionId = `recovery-${ending}`;
      const current = {
        v: 1 as const,
        sessionId,
        workspaceCwd: '/mock-workspace',
        state: {},
        recovery: { kind: 'interrupted_prompt' as const, canContinue: true },
      };
      const stale = {
        ...current,
        recovery: { kind: 'clean' as const, canContinue: false },
      };
      const context = vi
        .fn()
        .mockResolvedValueOnce(current)
        .mockReturnValueOnce(delayed.promise)
        .mockResolvedValue(current);
      const events = vi.fn(async function* reconnectEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        if (events.mock.calls.length === 1) {
          await finish.promise;
          yield {
            v: 1 as const,
            id: 11,
            type: 'turn_complete' as const,
            data: { promptId: 'finished', stopReason: 'end_turn' },
          };
          await close.promise;
          if (ending === 'transport_error') throw new TypeError('fetch failed');
          return;
        }
        resubscribed.resolve();
        yield* createIdleEvents()(opts);
      });
      const session = createMockSession({ sessionId, context, events });
      sdkMocks.sessions.push(session);
      let connection: DaemonConnectionState | undefined;
      function Harness() {
        connection = useDaemonConnection();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      });
      await act(async () => {
        finish.resolve();
        await flushPromises();
      });
      expect(context).toHaveBeenCalledTimes(3);
      await act(async () => {
        close.resolve();
        await resubscribed.promise;
        await flushPromises();
      });
      expect(events).toHaveBeenCalledTimes(2);
      expect(context).toHaveBeenCalledTimes(4);
      expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledOnce();
      expect(connection?.context?.recovery).toEqual(current.recovery);
      await act(async () => {
        delayed.resolve(stale);
        await flushPromises();
      });
      expect(connection?.context?.recovery).toEqual(current.recovery);
    },
  );

  it('does not restore stale recovery when another turn starts during the status read', async () => {
    const finish = createDeferred<void>();
    const startAgain = createDeferred<void>();
    const delayed =
      createDeferred<Awaited<ReturnType<MockSession['context']>>>();
    const initial = {
      v: 1 as const,
      sessionId: 'session-1',
      workspaceCwd: '/mock-workspace',
      state: {},
      recovery: { kind: 'interrupted_prompt' as const, canContinue: true },
    };
    const context = vi
      .fn()
      .mockResolvedValueOnce(initial)
      .mockReturnValueOnce(delayed.promise)
      .mockResolvedValue(initial);
    sdkMocks.sessions.push(
      createMockSession({
        context,
        async *events(opts) {
          await finish.promise;
          yield {
            v: 1,
            id: 11,
            type: 'turn_error',
            data: { promptId: 'old', message: 'interrupted' },
          };
          await startAgain.promise;
          yield {
            v: 1,
            id: 12,
            type: 'pending_prompt_started',
            data: { promptId: 'new' },
          };
          yield* createIdleEvents()(opts);
        },
      }),
    );
    let connection: DaemonConnectionState | undefined;
    function Harness() {
      connection = useDaemonConnection();
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      finish.resolve();
      await flushPromises();
      startAgain.resolve();
      await flushPromises();
    });
    expect(context).toHaveBeenCalledTimes(3);
    await act(async () => {
      delayed.resolve(initial);
      await flushPromises();
    });
    expect(connection?.context?.recovery?.canContinue).toBe(false);
  });

  it('does not apply session metadata captured before a model update', async () => {
    const staleContext =
      createDeferred<Awaited<ReturnType<MockSession['context']>>>();
    const session = createMockSession({
      sessionId: 'session-a',
      context: vi
        .fn()
        .mockReturnValueOnce(staleContext.promise)
        .mockResolvedValueOnce({
          v: 1,
          sessionId: 'session-a',
          workspaceCwd: '/mock-workspace',
          state: { models: { currentModelId: 'model-b' } },
        }),
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });
    await vi.waitFor(() => expect(session.context).toHaveBeenCalledOnce());

    await act(async () => {
      await requireActions(actions).setModel('model-b');
      await flushPromises();
    });
    expect(connection?.currentModel).toBe('model-b');

    await act(async () => {
      staleContext.resolve({
        v: 1,
        sessionId: 'session-a',
        workspaceCwd: '/mock-workspace',
        state: { models: { currentModelId: 'model-a' } },
      });
      await flushPromises();
    });

    expect(connection?.currentModel).toBe('model-b');
    expect(connection?.context?.state).toEqual({
      models: { currentModelId: 'model-b' },
    });
  });

  it.each([undefined, 'session-a'])(
    'skips Git prefetch when the UI owns loading (session: %s)',
    async (sessionId) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 204 })),
      );
      if (sessionId) {
        sdkMocks.sessions.push(
          createMockSession({
            sessionId,
            events: async function* events(opts) {
              yield {
                v: 1,
                type: 'git_branch_changed',
                data: { branch: 'feature' },
              };
              yield* createIdleEvents()(opts);
            },
          }),
        );
      }
      let connection: DaemonConnectionState | undefined;
      function Harness() {
        connection = useDaemonConnection();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        sessionId,
        prefetchGitBranch: false,
      });
      expect(connection?.status).toBe('connected');
      expect(sdkMocks.workspaceGit).not.toHaveBeenCalled();
      if (sessionId) expect(connection?.gitBranch).toBe('feature');
    },
  );

  it('does not create a session when sessionId is undefined', async () => {
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });

    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).not.toHaveBeenCalled();
    expect(connection).toMatchObject({
      status: 'connected',
      workspaceCwd: '/mock-workspace',
    });
    expect(connection).not.toHaveProperty('sessionId');
  });

  it.each([true, false])(
    'retains same-workspace custom commands after clearing (prefetch: %s)',
    async (prefetchSkills) => {
      const session = createMockSession({
        sessionId: 'session-a',
        supportedCommands: vi.fn(async () => ({
          v: 1 as const,
          sessionId: 'session-a',
          availableCommands: [
            {
              name: 'custom-review',
              description: 'Custom command',
              input: null,
              _meta: { source: 'custom-command' },
            },
          ],
          availableSkills: [],
        })),
      });
      sdkMocks.sessions.push(session);
      sdkMocks.workspaceSkills.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        skills: [],
      });
      let connection: DaemonConnectionState | undefined;
      let actions: DaemonSessionActions | undefined;
      function Harness() {
        connection = useDaemonConnection();
        actions = useDaemonActions();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        sessionId: 'session-a',
        prefetchSkills,
      });
      expect(connection?.commands?.map((c) => c.name)).toContain(
        'custom-review',
      );
      await act(async () => {
        await actions?.clearSession();
        await flushPromises();
      });
      expect(connection?.commands?.map((c) => c.name)).toEqual([
        'custom-review',
      ]);
      act(() => {
        root?.render(
          <DaemonSessionProvider
            baseUrl="http://127.0.0.1:4170"
            autoConnect={true}
            sessionId={undefined}
            prefetchSkills={prefetchSkills}
          >
            <Harness />
          </DaemonSessionProvider>,
        );
      });
      await act(async () => {
        await flushPromises();
        await flushPromises();
      });
      expect(connection?.sessionId).toBeUndefined();
      expect(connection?.status).toBe('connected');
      expect(connection?.commands?.map((c) => c.name)).toEqual([
        'custom-review',
      ]);
      await act(async () => {
        root?.render(
          <DaemonSessionProvider
            baseUrl="http://127.0.0.1:4170"
            autoConnect={true}
            sessionId={undefined}
            workspaceCwd="/other-workspace"
            prefetchSkills={prefetchSkills}
          >
            <Harness />
          </DaemonSessionProvider>,
        );
        await flushPromises();
        await flushPromises();
      });
      expect(connection?.commands?.map((c) => c.name) ?? []).not.toContain(
        'custom-review',
      );
    },
  );

  it('clears the current session when sessionId becomes undefined', async () => {
    const session = createMockSession({ sessionId: 'session-a' });
    sdkMocks.sessions.push(session);
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });
    expect(connection).toMatchObject({ sessionId: 'session-a' });

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect={true}
          sessionId={undefined}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });

    expect(session.detach).toHaveBeenCalledOnce();
    expect(connection).not.toHaveProperty('sessionId');
  });

  it('does not clear a deferred session created after an empty controlled render', async () => {
    sdkMocks.sessions.push(
      createMockSession({ sessionId: 'created-session' }),
      createMockSession({ sessionId: 'created-session' }),
    );
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });

    await act(async () => {
      await actions?.createSession();
      await flushPromises();
    });

    expect(connection).toMatchObject({ sessionId: 'created-session' });
    expect(sdkMocks.MockDaemonSessionClient.createOrAttach).toHaveBeenCalled();
  });

  it('does not retry a failed controlled session load until the host changes it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    sdkMocks.sessions.push(createMockSession({ sessionId: 'session-a' }));
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
      sessionId: 'session-a',
    });
    expect(connection).toMatchObject({ sessionId: 'session-a' });
    sdkMocks.MockDaemonSessionClient.load.mockClear();
    sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
      new Error('not found'),
    );

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect={true}
          autoReconnect={false}
          sessionId="missing-session"
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect={true}
          autoReconnect={false}
          sessionId="missing-session"
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
  });

  it('does not reconnect when event processing options change', async () => {
    const session = createMockSession({ events: createIdleEvents() });
    sdkMocks.sessions.push(session);

    function Harness() {
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect={true}
          sessionId="session-1"
          includeRawEvent={false}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect={true}
          sessionId="session-1"
          includeRawEvent={true}
          suppressOwnUserEcho={false}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).not.toHaveBeenCalled();
  });

  it('clears the session when reconnect is disabled after SSE stream end', async () => {
    const session = createMockSession({ events: createClosedEvents() });
    sdkMocks.sessions.push(session);
    let actions: DaemonUiSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    const providerActions = requireActions(actions);

    await act(async () => {
      await flushPromises();
    });

    expect(connection).toMatchObject({ status: 'disconnected' });
    expect(blocks).toEqual([]);
    await act(async () => {
      await expect(providerActions.cancel()).rejects.toThrow(
        'Daemon session is not connected',
      );
    });
  });

  it('clears stale sessions on terminal HTTP stream errors', async () => {
    sdkMocks.workspaceProviders.mockResolvedValue(
      workspaceProvidersWithReasoningPreview(),
    );
    const session = createMockSession({
      context: vi.fn(async () => sessionContextWithModels('session-1')),
      events: async function* terminalErrorEvents() {
        await Promise.resolve();
        yield* [];
        throw Object.assign(new Error('session gone'), { status: 410 });
      },
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonUiSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    const providerActions = requireActions(actions);

    await act(async () => {
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'disconnected',
      error: 'session gone',
    });
    expect(connection?.missingSession).not.toBe(true);
    expect(connection?.sessionId).toBeUndefined();
    expect(connection?.context).toBeUndefined();
    expect(connection?.reasoning).toBeUndefined();
    expect(connection?.models?.[0]?.reasoningPreview).toEqual({
      enabled: true,
      effort: 'xhigh',
      efforts: ['low', 'medium', 'xhigh'],
      defaultEffort: 'xhigh',
    });
    await act(async () => {
      await expect(providerActions.cancel()).rejects.toThrow(
        'Daemon session is not connected',
      );
    });
  });

  it('parks an archived session on its 409 session_archived error instead of retrying', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: [],
      modelServices: [],
      workspaceCwd: '/mock-workspace',
    });
    let eventsCalls = 0;
    const archived = new DaemonHttpError(
      409,
      {
        error: 'Session "archived-1" is archived. Unarchive it before loading.',
        code: 'session_archived',
        sessionId: 'archived-1',
      },
      'Session "archived-1" is archived. Unarchive it before loading.',
    );
    sdkMocks.sessions.push(
      createMockSession({
        events: async function* archivedEvents() {
          eventsCalls += 1;
          await Promise.resolve();
          yield* [];
          throw archived;
        },
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await wait(50);
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'disconnected',
      error: 'Session "archived-1" is archived. Unarchive it before loading.',
      errorStatus: 409,
    });
    // 409 is not a missing-session status: the pane must not render the
    // session-deleted empty state, it shows the archived error.
    expect(connection?.missingSession).not.toBe(true);
    expect(connection?.sessionId).toBeUndefined();
    // The structured signal a Split View pane reports from: `error` is a
    // display string, so the archived park must be readable without it.
    expect(connection?.sessionArchived).toBe(true);
    // Terminal: the reconnect loop stops instead of hammering the daemon
    // with 409s forever.
    expect(eventsCalls).toBe(1);
  });

  it('stops reconnecting once the workspace generation it expects is gone', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: [],
      modelServices: [],
      workspaceCwd: '/mock-workspace',
    });
    let eventsCalls = 0;
    const message =
      'This workspace was registered again since the session started.';
    const changed = new DaemonHttpError(
      409,
      { error: message, code: 'workspace_changed' },
      message,
    );
    sdkMocks.sessions.push(
      createMockSession({
        events: async function* changedEvents() {
          eventsCalls += 1;
          await Promise.resolve();
          yield* [];
          throw changed;
        },
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
      workspaceGeneration: 'generation-b',
    });
    await act(async () => {
      await wait(50);
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'disconnected',
      error: message,
      errorStatus: 409,
    });
    expect(eventsCalls).toBe(1);
  });

  it('stops reconnecting and surfaces the error on 413 transcript_too_large', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: [],
      modelServices: [],
      workspaceCwd: '/mock-workspace',
    });
    let eventsCalls = 0;
    const tooLarge = new DaemonHttpError(
      413,
      {
        error:
          'Transcript snapshot for session big-1 is too large to index (1073741825 bytes, max 1073741824 bytes)',
        code: 'transcript_too_large',
        sessionId: 'big-1',
        snapshotSize: 1073741825,
        maxBytes: 1073741824,
      },
      'Transcript snapshot for session big-1 is too large to index (1073741825 bytes, max 1073741824 bytes)',
    );
    sdkMocks.sessions.push(
      createMockSession({
        events: async function* tooLargeEvents() {
          eventsCalls += 1;
          await Promise.resolve();
          yield* [];
          throw tooLarge;
        },
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await wait(50);
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'disconnected',
      error:
        'Transcript snapshot for session big-1 is too large to index (1073741825 bytes, max 1073741824 bytes)',
      errorStatus: 413,
    });
    expect(connection?.missingSession).not.toBe(true);
    expect(connection?.sessionId).toBeUndefined();
    expect(eventsCalls).toBe(1);
  });

  it('retries a memory-pressure 413 rather than dropping the session', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: [],
      modelServices: [],
      workspaceCwd: '/mock-workspace',
    });
    let eventsCalls = 0;
    const memoryPressure = new DaemonHttpError(
      413,
      {
        error: 'Insufficient daemon heap to index the snapshot',
        code: 'transcript_too_large',
        sessionId: 'large-session',
        dimension: 'index',
        measuredBytes: 128 * 1024 * 1024,
        retryable: true,
      },
      'Insufficient daemon heap to index the snapshot',
    );
    sdkMocks.sessions.push(
      createMockSession({
        events: async function* memoryPressureEvents() {
          eventsCalls += 1;
          if (eventsCalls === 1) throw memoryPressure;
          yield* [];
        },
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }
    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await wait(50);
      await flushPromises();
    });

    expect(eventsCalls).toBeGreaterThan(1);
    expect(connection?.missingSession).not.toBe(true);
  });

  it('caps retries on persistent retryable 413 responses instead of looping forever', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: [],
      modelServices: [],
      workspaceCwd: '/mock-workspace',
    });
    let eventsCalls = 0;
    const persistentPressure = new DaemonHttpError(
      413,
      {
        error: 'Insufficient daemon heap to index the snapshot',
        code: 'transcript_too_large',
        sessionId: 'dense-543m',
        dimension: 'index',
        measuredBytes: 326_447_504,
        maxBytes: 326_446_972,
        retryable: true,
      },
      'Insufficient daemon heap to index the snapshot',
    );
    sdkMocks.sessions.push(
      createMockSession({
        events: async function* persistentPressureEvents() {
          eventsCalls += 1;
          await Promise.resolve();
          yield* [];
          throw persistentPressure;
        },
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await wait(120);
      await flushPromises();
    });

    expect(eventsCalls).toBe(4);
    expect(connection).toMatchObject({
      status: 'disconnected',
      error: 'Insufficient daemon heap to index the snapshot',
      errorStatus: 413,
    });
    expect(connection?.missingSession).not.toBe(true);
  });

  it('resets the retryable 413 attempt counter after receiving a stream event', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: [],
      modelServices: [],
      workspaceCwd: '/mock-workspace',
    });
    let eventsCalls = 0;
    const pressure = new DaemonHttpError(
      413,
      {
        error: 'Insufficient daemon heap to index the snapshot',
        code: 'transcript_too_large',
        sessionId: 'dense-reset-event',
        dimension: 'index',
        measuredBytes: 326_447_504,
        maxBytes: 326_446_972,
        retryable: true,
      },
      'Insufficient daemon heap to index the snapshot',
    );
    sdkMocks.sessions.push(
      createMockSession({
        events: async function* resetAfterEvent() {
          eventsCalls += 1;
          await Promise.resolve();
          if (eventsCalls === 3) {
            yield {
              id: 1,
              v: 1,
              type: 'session_update',
              data: {
                update: {
                  sessionUpdate: 'agent_thought_chunk',
                  content: { type: 'text', text: 'ok' },
                },
              },
            };
          }
          throw pressure;
        },
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await wait(160);
      await flushPromises();
    });

    expect(eventsCalls).toBe(6);
    expect(connection).toMatchObject({
      status: 'disconnected',
      errorStatus: 413,
    });
  });

  it('resets the retryable 413 attempt counter after a clean stream close', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: [],
      modelServices: [],
      workspaceCwd: '/mock-workspace',
    });
    let eventsCalls = 0;
    const pressure = new DaemonHttpError(
      413,
      {
        error: 'Insufficient daemon heap to index the snapshot',
        code: 'transcript_too_large',
        sessionId: 'dense-reset-close',
        dimension: 'index',
        measuredBytes: 326_447_504,
        maxBytes: 326_446_972,
        retryable: true,
      },
      'Insufficient daemon heap to index the snapshot',
    );
    sdkMocks.sessions.push(
      createMockSession({
        events: async function* resetAfterCleanClose() {
          eventsCalls += 1;
          await Promise.resolve();
          if (eventsCalls === 3) {
            yield* [];
            return;
          }
          throw pressure;
        },
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await wait(160);
      await flushPromises();
    });

    expect(eventsCalls).toBe(7);
    expect(connection).toMatchObject({
      status: 'disconnected',
      errorStatus: 413,
    });
  });

  it('does not reset the retryable 413 counter on intervening non-413 transport errors', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: [],
      modelServices: [],
      workspaceCwd: '/mock-workspace',
    });
    let eventsCalls = 0;
    const pressure = new DaemonHttpError(
      413,
      {
        error: 'Insufficient daemon heap to index the snapshot',
        code: 'transcript_too_large',
        sessionId: 'dense-alternating-502',
        dimension: 'index',
        measuredBytes: 326_447_504,
        maxBytes: 326_446_972,
        retryable: true,
      },
      'Insufficient daemon heap to index the snapshot',
    );
    const badGateway = new DaemonHttpError(
      502,
      { error: 'Bad Gateway' },
      'Bad Gateway',
    );
    sdkMocks.sessions.push(
      createMockSession({
        events: async function* alternatingErrors() {
          eventsCalls += 1;
          await Promise.resolve();
          yield* [];
          // Odd calls return retryable 413, even calls return 502. The 4th 413
          // (call 7) must still terminate instead of resetting on each 502.
          throw eventsCalls % 2 === 1 ? pressure : badGateway;
        },
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await wait(160);
      await flushPromises();
    });

    expect(eventsCalls).toBe(7);
    expect(connection).toMatchObject({
      status: 'disconnected',
      errorStatus: 413,
    });
  });

  it('keeps a plain 409 conflict error retriable (not terminal)', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: [],
      modelServices: [],
      workspaceCwd: '/mock-workspace',
    });
    const retryStarted = createDeferred<void>();
    let eventsCalls = 0;
    const conflict = new DaemonHttpError(
      409,
      {
        error: 'Session "conflict-1" is open in another Qwen process.',
        code: 'session_conflict',
        sessionId: 'conflict-1',
      },
      'Session "conflict-1" is open in another Qwen process.',
    );
    sdkMocks.sessions.push(
      createMockSession({
        events: async function* conflictEvents(
          opts: { signal?: AbortSignal } = {},
        ) {
          if (++eventsCalls > 1) {
            retryStarted.resolve();
            await untilAborted(opts.signal);
            return;
          }
          await Promise.resolve();
          yield* [];
          throw conflict;
        },
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await retryStarted.promise;
      await flushPromises();
    });

    // A generic 409 can clear on its own, so the provider keeps retrying.
    expect(eventsCalls).toBeGreaterThanOrEqual(2);
    expect(connection?.errorStatus).toBe(409);
    expect(connection?.sessionArchived).not.toBe(true);
  });

  it('restores the workspace reasoning preview after an auth failure clears the stream', async () => {
    sdkMocks.workspaceProviders.mockResolvedValue(
      workspaceProvidersWithReasoningPreview(),
    );
    const session = createMockSession({
      context: vi.fn(async () => sessionContextWithModels('session-1')),
      events: async function* authErrorEvents() {
        await Promise.resolve();
        yield* [];
        throw Object.assign(new Error('Unauthorized'), { status: 401 });
      },
    });
    sdkMocks.sessions.push(session);
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });

    await act(async () => {
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'error',
      error: 'Unauthorized',
      errorStatus: 401,
    });
    expect(connection?.sessionId).toBeUndefined();
    expect(connection?.context).toBeUndefined();
    expect(connection?.reasoning).toBeUndefined();
    expect(connection?.models?.[0]?.reasoningPreview).toEqual({
      enabled: true,
      effort: 'xhigh',
      efforts: ['low', 'medium', 'xhigh'],
      defaultEffort: 'xhigh',
    });
  });

  it.each([401, 403])(
    'breaks out of the reconnect loop on %d auth failures even when autoReconnect is true (wenshao CRIT #1)',
    async (status) => {
      let loadAttempts = 0;
      sdkMocks.MockDaemonSessionClient.load.mockImplementation(async () => {
        loadAttempts += 1;
        throw Object.assign(new Error('Unauthorized'), { status });
      });

      let connection: DaemonConnectionState | undefined;
      function Harness() {
        connection = useDaemonConnection();
        return null;
      }

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        autoReconnect: true, // ← critical: must NOT loop
        sessionId: 'session-auth',
        reconnectDelayMs: 1, // keep timing tight in case it does loop
        maxReconnectDelayMs: 1,
      });

      await act(async () => {
        await flushPromises();
      });
      // Give any potential reconnect timer a window to fire.
      await act(async () => {
        await wait(20);
        await flushPromises();
      });

      expect(connection).toMatchObject({
        status: 'error',
        error: 'Unauthorized',
      });
      // No sessionId on auth-failure terminal state.
      expect(connection?.sessionId).toBeUndefined();
      expect(loadAttempts).toBe(1);
      expect(
        sdkMocks.MockDaemonSessionClient.createOrAttach,
      ).not.toHaveBeenCalled();
    },
  );

  it.each([404, 410])(
    'does not create a replacement session when requested sessionId returns %d',
    async (status) => {
      sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
        Object.assign(new Error('session gone'), { status }),
      );

      let connection: DaemonConnectionState | undefined;
      function Harness() {
        connection = useDaemonConnection();
        return null;
      }

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        autoReconnect: true,
        sessionId: 'missing-session',
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      });

      await act(async () => {
        await wait(30);
        await flushPromises();
      });

      expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledOnce();
      expect(
        sdkMocks.MockDaemonSessionClient.createOrAttach,
      ).not.toHaveBeenCalled();
      expect(connection).toMatchObject({
        status: 'disconnected',
        error: 'session gone',
        errorStatus: status,
        missingSession: true,
        capabilities: {
          workspaceCwd: '/mock-workspace',
          features: [],
        },
      });
      expect(connection?.sessionId).toBeUndefined();
    },
  );

  it('clears missing-session state when starting a new session', async () => {
    sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
      Object.assign(new Error('session gone'), { status: 410 }),
    );
    sdkMocks.sessions.push(createMockSession({ sessionId: 'new-session' }));

    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;
    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
      sessionId: 'missing-session',
    });

    await act(async () => {
      await flushPromises();
    });
    expect(connection).toMatchObject({
      status: 'disconnected',
      error: 'session gone',
      errorStatus: 410,
      missingSession: true,
    });

    await act(async () => {
      await actions?.newSession();
      await wait(5);
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'new-session',
    });
    expect(connection?.error).toBeUndefined();
    expect(connection?.errorStatus).toBeUndefined();
    expect(connection?.missingSession).not.toBe(true);
  });

  it.each([401, 403])(
    'preserves transcript and clears prompt state on %d auth failures from the SSE stream',
    async (status) => {
      const streamFailure = createDeferred<void>();
      const session = createMockSession({
        submitPrompt: vi.fn(
          (_req: unknown, signal?: AbortSignal) =>
            new Promise<NonBlockingPromptAccepted>((_resolve, reject) => {
              signal?.addEventListener(
                'abort',
                () => reject(createAbortError()),
                { once: true },
              );
            }),
        ),
        events: async function* authFailureEvents() {
          await streamFailure.promise;
          yield* [];
          throw Object.assign(new Error('Unauthorized'), { status });
        },
      });
      sdkMocks.sessions.push(session);
      let actions: DaemonUiSessionActions | undefined;
      let connection: DaemonConnectionState | undefined;
      let blocks: readonly DaemonTranscriptBlock[] = [];

      function Harness() {
        actions = useDaemonActions();
        connection = useDaemonConnection();
        blocks = useDaemonTranscriptBlocks();
        return null;
      }

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        autoReconnect: true,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      });
      const providerActions = requireActions(actions);

      let promptResult: Promise<unknown> | undefined;
      await act(async () => {
        promptResult = providerActions.sendPrompt('keep transcript');
        await flushPromises();
      });
      expect(blocks).toMatchObject([{ kind: 'user', text: 'keep transcript' }]);

      streamFailure.resolve();
      await act(async () => {
        await wait(20);
        await flushPromises();
      });

      const runningPrompt = promptResult;
      if (!runningPrompt) throw new Error('prompt was not started');
      await expect(runningPrompt).resolves.toEqual({
        stopReason: 'cancelled',
      });
      expect(connection).toMatchObject({
        status: 'error',
        error: 'Unauthorized',
        errorStatus: status,
        missingSession: false,
        capabilities: {
          workspaceCwd: '/mock-workspace',
          features: [],
        },
      });
      expect(connection?.sessionId).toBeUndefined();
      expect(connection?.context).toBeUndefined();
      expect(connection?.reasoning).toBeUndefined();
      expect(blocks[0]).toMatchObject({
        kind: 'user',
        text: 'keep transcript',
      });
      expect(blocks).not.toContainEqual(
        expect.objectContaining({
          kind: 'error',
          text: 'Unauthorized',
        }) as DaemonTranscriptBlock,
      );
      expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
      await act(async () => {
        await expect(providerActions.sendPrompt('after auth')).rejects.toThrow(
          'Daemon session is not connected',
        );
      });
    },
  );

  it('clears standalone session metadata after an auth failure', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });
    const streamFailure = createDeferred<void>();
    const streamStarted = createDeferred<void>();
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'standalone-auth',
        workspaceCwd: '/private/standalone-auth',
        session: {
          sessionId: 'standalone-auth',
          workspaceCwd: '/private/standalone-auth',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          projectlessOutputDirectory: '/output/standalone-auth',
          workingDirectory: { state: 'ready' },
        },
        context: vi.fn(async () => sessionContextWithModels('standalone-auth')),
        supportedCommands: vi.fn(async () => ({
          v: 1 as const,
          sessionId: 'standalone-auth',
          availableCommands: [
            { name: '/context', description: 'Show context', input: null },
          ],
          availableSkills: ['review'],
        })),
        events: async function* authFailureEvents() {
          streamStarted.resolve();
          await streamFailure.promise;
          yield* [];
          throw new DaemonHttpError(401, {}, 'Unauthorized');
        },
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: true,
      sessionId: 'standalone-auth',
      sessionContext: { kind: 'standalone' },
    });
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('connected'));
      await streamStarted.promise;
    });
    expect(connection?.commands?.length).toBeGreaterThan(0);
    expect(connection?.models).toHaveLength(1);

    streamFailure.resolve();
    await act(async () => {
      await wait(20);
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'error',
      sessionContext: { kind: 'standalone' },
      error: 'Unauthorized',
      errorStatus: 401,
    });
    expect(connection?.sessionId).toBeUndefined();
    expect(connection?.commands).toBeUndefined();
    expect(connection?.skills).toBeUndefined();
    expect(connection?.models).toBeUndefined();
    expect(connection?.supportedCommands).toBeUndefined();
    expect(connection?.context).toBeUndefined();
    expect(connection?.standaloneSession).toBeUndefined();
  });

  it.each([
    [
      'cancel',
      (actions: DaemonUiSessionActions) => actions.cancel(),
      'Cancel failed: Cancel timed out after 30000ms',
    ],
    [
      'setModel',
      (actions: DaemonUiSessionActions) => actions.setModel('qwen-plus'),
      'Set model failed: Set model timed out after 30000ms',
    ],
    [
      'respondToPermission',
      (actions: DaemonUiSessionActions) =>
        actions.respondToPermission('perm-1', {
          outcome: { outcome: 'selected', optionId: 'allow' },
        }),
      'Permission response failed: Permission response timed out after 30000ms',
    ],
  ])('times out hung %s actions', async (_name, invoke, expectedError) => {
    vi.useFakeTimers();
    try {
      const session = createMockSession({
        cancel: vi.fn(() => new Promise<void>(() => {})),
        setModel: vi.fn(() => new Promise<{ modelId: string }>(() => {})),
        respondToSessionPermission: vi.fn(() => new Promise<boolean>(() => {})),
        events: createIdleEvents(),
      });
      sdkMocks.sessions.push(session);
      let actions: DaemonUiSessionActions | undefined;
      let blocks: readonly DaemonTranscriptBlock[] = [];
      let notices: readonly DaemonSessionNotice[] = [];

      function Harness() {
        actions = useDaemonActions();
        blocks = useDaemonTranscriptBlocks();
        notices = useDaemonSessionNotices().notices;
        return null;
      }

      await renderWithProvider(<Harness />, { autoConnect: true });
      const providerActions = requireActions(actions);

      let actionResult: Promise<unknown> | undefined;
      let actionError: Promise<unknown> | undefined;
      await act(async () => {
        actionResult = invoke(providerActions);
        actionError = actionResult.catch((error: unknown) => error);
        await flushPromises();
      });
      await act(async () => {
        vi.advanceTimersByTime(30_000);
        await flushPromises();
      });

      const pendingAction = actionResult;
      if (!pendingAction) throw new Error('action was not started');
      const observedError = await actionError;
      expect(observedError).toBeInstanceOf(Error);
      expect((observedError as Error).message).toBe(
        expectedError.replace(/^.*?: /, ''),
      );
      expect(blocks.some((block) => block.kind === 'error')).toBe(false);
      expect(notices.at(-1)).toMatchObject({ message: expectedError });
    } finally {
      vi.useRealTimers();
    }
  });

  describe('Generated UI retained owner lifecycle', () => {
    describe('restore failures', () => {
      const providerProps = {
        baseUrl: 'http://127.0.0.1:4170',
        token: 'token-a',
        workspaceCwd: '/mock-workspace',
        sessionId: 'session-a',
        autoConnect: true,
        autoReconnect: false,
      };
      const display: McpAppDisplay = {
        type: 'mcp_app',
        requiredFeature: 'generated-ui',
        serverName: 'qwen-code-generated-ui',
        resourceUri: 'ui://qwen-code-generated-ui/view-v1.html',
        html: '<main>Retained parameters</main>',
        toolResult: { content: [{ type: 'text', text: 'Ready' }] },
        fallbackText: 'Retained parameters',
      };
      let retained: GeneratedUiInstanceStore;
      let parking: HTMLDivElement;
      let slotElement: HTMLDivElement;
      let probes: Record<
        string,
        {
          owner: ContextType<typeof McpAppGeneratedUiOwnerContext>;
          actions: DaemonSessionActions;
          connection: DaemonConnectionState;
          receipt: ContextType<typeof McpAppGeneratedUiContext>;
        }
      >;

      beforeEach(() => {
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => new Response(null, { status: 204 })),
        );
        retained = new GeneratedUiInstanceStore();
        parking = document.createElement('div');
        parking.hidden = true;
        slotElement = document.createElement('div');
        document.body.append(parking, slotElement);
        retained.parking = parking;
        probes = {};
        const load = async (
          client: unknown,
          sessionId: string,
          request?: unknown,
        ) => {
          const session = createMockSession({
            sessionId,
            workspaceCwd: (request as { workspaceCwd?: string } | undefined)
              ?.workspaceCwd,
            session: { generatedUi: { version: 1, enabled: true } },
          });
          session.client = client as MockClient;
          return session;
        };
        sdkMocks.MockDaemonSessionClient.load.mockImplementation(load);
        sdkMocks.MockDaemonSessionClient.resume.mockImplementation(load);
      });

      afterEach(() => {
        retained.clear();
        parking.remove();
        slotElement.remove();
      });

      function Probe({
        name,
        children,
      }: {
        name: string;
        children?: ReactNode;
      }) {
        const owner = useContext(McpAppGeneratedUiOwnerContext);
        probes[name] = {
          owner,
          actions: useDaemonActions(),
          connection: useDaemonConnection(),
          receipt: useContext(McpAppGeneratedUiContext),
        };
        const subscribe = owner?.subscribeInvalidation;
        useLayoutEffect(
          () =>
            name === 'main' ? subscribe?.(retained.invalidate) : undefined,
          [name, subscribe],
        );
        return children ?? null;
      }

      function retainedSlot(name: string): InstanceSlot {
        const source = requireActions(probes[name]?.owner?.source);
        return {
          key: instanceKey(source, 'call-a', display),
          resourceKey: resourceKey(display, source.eventEpoch),
          display,
          source,
          receipt: requireActions(probes[name].receipt),
          baseUrl: providerProps.baseUrl,
          token: {},
          element: slotElement,
          visible: true,
          reset: vi.fn(),
        };
      }

      function park(name: string) {
        const slot = retainedSlot(name);
        const entry = requireActions(retained.attach(slot));
        entry.container.dataset.dirtyInput = '9';
        retained.release(slot.key, slot.token);
        expect(entry.container.parentElement).toBe(parking);
        return entry;
      }

      async function switchSession(
        name: string,
        sessionId: string,
        mode: 'load' | 'resume' = 'load',
        options?: Parameters<DaemonSessionActions['loadSession']>[1],
      ) {
        let pending!: Promise<unknown>;
        act(() => {
          const actions = requireActions(probes[name]).actions;
          pending = (
            mode === 'resume'
              ? actions.resumeSession(sessionId, options)
              : actions.loadSession(sessionId, options)
          ).catch((error: unknown) => error);
        });
        let result: unknown;
        await act(async () => {
          result = await pending;
          await flushPromises();
        });
        return result;
      }

      async function useSdkContextReader(
        sessionContext: MockSession['context'],
        enabled = true,
      ) {
        const sdk = await vi.importActual<
          typeof import('@qwen-code/sdk/daemon')
        >('@qwen-code/sdk/daemon');
        sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
          async (client, sessionId) => {
            Object.assign(client as MockClient, { sessionContext });
            const reader = new sdk.DaemonSessionClient({
              client: client as InstanceType<typeof sdk.DaemonClient>,
              session: {
                sessionId,
                workspaceCwd: providerProps.workspaceCwd,
                clientId: 'client-1',
                generatedUi: { version: 1, enabled },
              },
            });
            const session = createMockSession({
              sessionId,
              workspaceCwd: providerProps.workspaceCwd,
              session: reader.session as unknown as Record<string, unknown>,
              context: vi.fn(() => reader.context()),
              subscribeGeneratedUiRevocation:
                reader.subscribeGeneratedUiRevocation?.bind(reader),
            });
            session.client = client as MockClient;
            return session;
          },
        );
      }

      it.each(['action', 'controlled'] as const)(
        'retains a card across %s empty-session navigation',
        async (mode) => {
          await renderWithProvider(<Probe name="main" />, providerProps);
          const slot = retainedSlot('main');
          const entry = requireActions(retained.attach(slot));
          entry.container.dataset.dirtyInput = '9';
          const signal = entry.runtime.getSignal();
          if (mode === 'action') {
            const detached = createDeferred<void>();
            const session =
              await sdkMocks.MockDaemonSessionClient.load.mock.results[0].value;
            session.detach = vi.fn(() => detached.promise);
            let clearing!: Promise<void>;
            act(() => {
              clearing = probes.main.actions.clearSession();
            });
            expect(signal.aborted).toBe(true);
            expect(entry.container.parentElement).toBe(parking);
            detached.resolve();
            await act(async () => {
              await clearing;
              await flushPromises();
            });
          } else {
            await act(async () => {
              root!.render(
                <DaemonSessionProvider {...providerProps} sessionId={undefined}>
                  <Probe name="main" />
                </DaemonSessionProvider>,
              );
              await flushPromises();
            });
          }
          expect(signal.aborted).toBe(true);
          expect(probes.main.owner?.source).toBeUndefined();
          expect(retained.getEntries()).toEqual([entry]);
          expect(
            await entry.messages.requestMessage({
              serverName: display.serverName,
              resourceUri: display.resourceUri,
              text: 'Hidden request',
              signal: new AbortController().signal,
            }),
          ).toEqual({ isError: true });
          if (mode === 'controlled') {
            await act(async () => {
              root!.render(
                <DaemonSessionProvider {...providerProps}>
                  <Probe name="main" />
                </DaemonSessionProvider>,
              );
              await flushPromises();
            });
          } else {
            expect(await switchSession('main', 'session-a')).toBeUndefined();
          }
          expect(retained.attach(retainedSlot('main'))).toBe(entry);
          expect(entry.container.dataset.dirtyInput).toBe('9');
          expect(entry.runtime.getSignal().aborted).toBe(false);
        },
      );

      it('releases a parked card on a disabled load receipt and requires reopening after re-enable', async () => {
        await renderWithProvider(<Probe name="main" />, providerProps);
        const entry = park('main');
        await switchSession('main', 'session-b');
        sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
          async (client) => {
            const session = createMockSession({
              sessionId: 'session-a',
              session: { generatedUi: { version: 1, enabled: false } },
            });
            session.client = client as MockClient;
            return session;
          },
        );
        await switchSession('main', 'session-a');
        expect(retained.getEntries()).toEqual([]);
        expect(entry.container.isConnected).toBe(false);
        expect(retained.getRecord(entry.key)?.reason).toBe('policy');
        await switchSession('main', 'session-b');
        await switchSession('main', 'session-a');
        const returned = retainedSlot('main');
        expect(retained.attach(returned)).toBeUndefined();
        expect(retained.attach(returned, true)?.runtime.reopened).toBe(true);
      });

      it('cannot regrant authority while clearing waits for persisted reasoning', async () => {
        await renderWithProvider(<Probe name="main" />, providerProps);
        const session: MockSession =
          await sdkMocks.MockDaemonSessionClient.load.mock.results[0].value;
        const persisted = createDeferred<{
          configOptions: ReturnType<typeof reasoningConfigOptions>;
          persisted: boolean;
        }>();
        session.setConfigOption = vi.fn(() => persisted.promise);
        const slot = retainedSlot('main');
        const entry = requireActions(retained.attach(slot));
        const signal = entry.runtime.getSignal();
        const captured = slot.source.captureOwner();
        let reasoning!: Promise<void>;
        let clearing!: Promise<void>;
        act(() => {
          reasoning = probes.main.actions.setReasoningEffort('medium', {
            persist: true,
          });
          clearing = probes.main.actions.clearSession();
        });
        expect(signal.aborted).toBe(true);
        expect(entry.container.parentElement).toBe(parking);
        expect(captured.isCurrent()).toBe(false);
        expect(slot.source.captureOwner().isCurrent()).toBe(false);
        await act(async () => {
          persisted.resolve({
            configOptions: reasoningConfigOptions('medium'),
            persisted: true,
          });
          await reasoning;
          await clearing;
          await flushPromises();
        });
        expect(retained.getEntries()).toEqual([entry]);
        await switchSession('main', 'session-a');
        expect(retained.attach(retainedSlot('main'))).toBe(entry);
      });

      it.each(['separate commits', 'one commit'])(
        'observes disabled SDK receipts followed by enabled receipts in %s',
        async (commits) => {
          let enabled: boolean | undefined = true;
          const sessionContext = vi.fn(async () => ({
            v: 1 as const,
            sessionId: 'session-a',
            workspaceCwd: providerProps.workspaceCwd,
            state: {
              _meta:
                enabled === undefined
                  ? {}
                  : { generatedUi: { version: 1, enabled } },
            },
          }));
          await useSdkContextReader(sessionContext);
          await renderWithProvider(<Probe name="main" />, providerProps);
          const entry = park('main');
          const scopeId = probes.main.owner!.scopeId;
          const session: MockSession =
            await sdkMocks.MockDaemonSessionClient.load.mock.results[0].value;
          enabled = undefined;
          await act(async () => {
            await probes.main.actions.getContext();
          });
          expect(retained.getEntries()).toEqual([entry]);
          sessionContext.mockRejectedValueOnce(
            new DaemonHttpError(503, undefined, 'Context unavailable'),
          );
          await act(async () => {
            await expect(probes.main.actions.getContext()).rejects.toThrow(
              'Context unavailable',
            );
          });
          expect(retained.getEntries()).toEqual([entry]);
          enabled = false;
          await act(async () => {
            await probes.main.actions.getContext();
            expect(session.session!['generatedUi']).toMatchObject({
              enabled: false,
            });
            if (commits === 'one commit') {
              expect(retained.getEntries()).toEqual([]);
              enabled = true;
              await probes.main.actions.getContext();
            }
          });
          expect(sessionContext).toHaveBeenCalled();
          expect(session.session!['generatedUi']).toMatchObject({
            enabled: commits === 'one commit',
          });
          expect(retained.getEntries()).toEqual([]);
          expect(entry.container.isConnected).toBe(false);
          expect(retained.getRecord(entry.key)?.reason).toBe('policy');
          if (commits === 'separate commits') {
            enabled = true;
            await act(async () => {
              await probes.main.actions.getContext();
            });
          }
          expect(probes.main.owner!.scopeId).toBe(scopeId);
          const returned = retainedSlot('main');
          expect(retained.attach(returned)).toBeUndefined();
          const reopened = retained.attach(returned, true);
          expect(reopened?.runtime.reopened).toBe(true);
          expect(reopened).not.toBe(entry);
        },
      );

      it('observes a disabled SDK load receipt before an enabled metadata read', async () => {
        await renderWithProvider(<Probe name="main" />, providerProps);
        const entry = park('main');
        const scopeId = probes.main.owner!.scopeId;
        await switchSession('main', 'session-b');
        await useSdkContextReader(
          async () => ({
            v: 1,
            sessionId: 'session-a',
            workspaceCwd: providerProps.workspaceCwd,
            state: { _meta: { generatedUi: { version: 1, enabled: true } } },
          }),
          false,
        );
        await switchSession('main', 'session-a');
        expect(probes.main.receipt?.status.enabled).toBe(true);
        expect(probes.main.owner!.scopeId).toBe(scopeId);
        expect(retained.getEntries()).toEqual([]);
        expect(entry.container.isConnected).toBe(false);
        expect(retained.getRecord(entry.key)?.reason).toBe('policy');
        const returned = retainedSlot('main');
        expect(retained.attach(returned)).toBeUndefined();
        expect(retained.attach(returned, true)?.runtime.reopened).toBe(true);
      });

      it.each(['/tmp', '/private/tmp'])(
        'keeps a canonical owner after action creation commits before attachment from %s',
        async (requested) => {
          const session = createMockSession({
            sessionId: 'created-session',
            workspaceCwd: '/private/tmp',
            session: { generatedUi: { version: 1, enabled: true } },
          });
          sdkMocks.MockDaemonSessionClient.createOrAttach.mockImplementationOnce(
            async (client) => {
              session.client = client as MockClient;
              return session;
            },
          );
          await renderWithProvider(<Probe name="main" />, {
            ...providerProps,
            sessionId: undefined,
            workspaceCwd: requested,
          });
          await act(async () => {
            await probes.main.actions.createSession({
              workspaceCwd: requested,
            });
            await flushPromises();
          });
          expect(probes.main.connection).toMatchObject({
            status: 'connected',
            sessionId: session.sessionId,
            workspaceCwd: '/private/tmp',
          });

          let attaching!: Promise<void>;
          act(() => {
            attaching = probes.main.actions.attachSession();
          });
          await act(async () => {
            await attaching;
            await flushPromises();
          });
          expect(probes.main.owner?.source).toBeDefined();
          expect(probes.main.owner?.workspaceCwd).toBe('/private/tmp');
          const entry = park('main');
          const scopeId = probes.main.owner!.scopeId;
          await act(async () => {
            await probes.main.actions.submitPrompt('first prompt');
            await flushPromises();
          });
          expect(session.submitPrompt).toHaveBeenCalledTimes(1);
          expect(probes.main.owner?.scopeId).toBe(scopeId);
          expect(probes.main.owner?.source?.captureOwner().isCurrent()).toBe(
            true,
          );
          expect(retained.attach(retainedSlot('main'))).toBe(entry);
          expect(entry.container.dataset.dirtyInput).toBe('9');
          expect(entry.runtime.reopened).toBe(false);
          expect(
            sdkMocks.MockDaemonSessionClient.createOrAttach,
          ).toHaveBeenCalledTimes(1);
          expect(sdkMocks.MockDaemonSessionClient.load).not.toHaveBeenCalled();
        },
      );

      it.each(['/tmp', '/private/tmp'])(
        'keeps canonical scope through reconnect and detachment when requesting %s',
        async (requested) => {
          const disconnected = createDeferred<void>();
          let subscriptions = 0;
          sdkMocks.MockDaemonSessionClient.load.mockImplementation(
            async (client) => {
              const session = createMockSession({
                sessionId: 'session-a',
                workspaceCwd: '/private/tmp',
                session: { generatedUi: { version: 1, enabled: true } },
                async *events(opts) {
                  subscriptions++;
                  if (subscriptions === 1) {
                    await disconnected.promise;
                    throw new Error('Transient SSE disconnect');
                  }
                  yield* createIdleEvents()(opts);
                },
              });
              session.client = client as MockClient;
              return session;
            },
          );
          await renderWithProvider(<Probe name="main" />, {
            ...providerProps,
            workspaceCwd: requested,
            autoReconnect: true,
            reconnectDelayMs: 10,
            maxReconnectDelayMs: 10,
          });
          const entry = park('main');
          const scope = probes.main.owner!.scopeId;
          await act(async () => {
            disconnected.resolve();
            await flushPromises();
          });
          expect(probes.main.owner!.scopeId).toBe(scope);
          await act(async () => {
            await wait(30);
            await flushPromises();
          });
          expect(subscriptions).toBe(2);
          expect(probes.main.connection.status).toBe('connected');
          expect(probes.main.owner!.scopeId).toBe(scope);
          expect(retained.attach(retainedSlot('main'))).toBe(entry);
          await act(async () => {
            await probes.main.actions.clearSession();
            await flushPromises();
          });
          expect(probes.main.owner!.scopeId).toBe(scope);
          expect(await switchSession('main', 'session-a')).toBeUndefined();
          expect(retained.attach(retainedSlot('main'))).toBe(entry);
          expect(entry.container.dataset.dirtyInput).toBe('9');
        },
      );

      it('targets the canonical scope after a second requested alias is confirmed', async () => {
        sdkMocks.MockDaemonSessionClient.load.mockImplementation(
          async (client, sessionId) => {
            const session = createMockSession({
              sessionId,
              workspaceCwd: '/private/tmp',
              session: { generatedUi: { version: 1, enabled: true } },
            });
            session.client = client as MockClient;
            return session;
          },
        );
        await renderWithProvider(<Probe name="main" />, {
          ...providerProps,
          workspaceCwd: '/tmp',
        });
        const first = park('main');
        await switchSession('main', 'session-b', 'load', {
          workspaceCwd: '/tmp/.',
        });
        const second = park('main');
        expect(second.scopeId).toBe(first.scopeId);
        const error = new DaemonHttpError(401, undefined, 'Unauthorized');
        sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(error);
        expect(
          await switchSession('main', 'session-a', 'load', {
            workspaceCwd: '/tmp/.',
          }),
        ).toBe(error);
        expect(retained.getEntries()).toEqual([]);
        for (const entry of [first, second]) {
          expect(entry.container.isConnected).toBe(false);
          expect(retained.getRecord(entry.key)?.reason).toBe('auth-failed');
        }
      });

      it('preserves a canonical scope when controlled props catch up to a confirmed alias', async () => {
        sdkMocks.MockDaemonSessionClient.load.mockImplementation(
          async (client, sessionId) => {
            const session = createMockSession({
              sessionId,
              workspaceCwd: '/private/tmp',
              session: { generatedUi: { version: 1, enabled: true } },
            });
            session.client = client as MockClient;
            return session;
          },
        );
        await renderWithProvider(<Probe name="main" />, {
          ...providerProps,
          workspaceCwd: '/tmp',
        });
        await switchSession('main', 'session-b', 'load', {
          workspaceCwd: '/tmp/.',
        });
        const entry = park('main');
        await act(async () => {
          root!.render(
            <DaemonSessionProvider
              {...providerProps}
              workspaceCwd="/tmp/."
              sessionId="session-b"
            >
              <Probe name="main" />
            </DaemonSessionProvider>,
          );
          await flushPromises();
        });
        expect(probes.main.owner!.scopeId).toBe(entry.scopeId);
        expect(retained.attach(retainedSlot('main'))).toBe(entry);
        expect(entry.container.dataset.dirtyInput).toBe('9');
      });

      it.each([
        { boundary: 'workspace', props: { workspaceCwd: '/workspace-b' } },
        { boundary: 'host', props: { baseUrl: 'http://127.0.0.1:4171' } },
        { boundary: 'credentials', props: { token: 'token-b' } },
      ])(
        'retires a canonical scope before an unconfirmed $boundary change can reuse it',
        async ({ props }) => {
          sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
            async (client) => {
              const session = createMockSession({
                sessionId: 'session-a',
                workspaceCwd: '/private/tmp',
                session: { generatedUi: { version: 1, enabled: true } },
              });
              session.client = client as MockClient;
              return session;
            },
          );
          await renderWithProvider(<Probe name="main" />, {
            ...providerProps,
            workspaceCwd: '/tmp',
          });
          const entry = park('main');
          const pending = createDeferred<MockSession>();
          sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
            () => pending.promise,
          );
          await act(async () => {
            root!.render(
              <DaemonSessionProvider
                {...providerProps}
                workspaceCwd="/tmp"
                {...props}
                sessionId="session-b"
              >
                <Probe name="main" />
              </DaemonSessionProvider>,
            );
            await flushPromises();
          });
          expect(probes.main.owner!.scopeId).not.toBe(entry.scopeId);
          expect(entry.container.isConnected).toBe(false);
          await act(async () => {
            pending.reject(new DaemonHttpError(401, undefined, 'Unauthorized'));
            await flushPromises();
          });
          expect(probes.main.connection.errorStatus).toBe(401);
          expect(retained.getRecord(entry.key)).toBeUndefined();
        },
      );

      it.each([
        { path: 'stream', status: 401 },
        { path: 'stream', status: 403 },
        { path: 'stream', status: 404 },
        { path: 'heartbeat', status: 401 },
        { path: 'heartbeat', status: 403 },
        { path: 'heartbeat', status: 404 },
      ] as const)(
        'releases attached workspace instances after $path returns $status',
        async ({ path, status }) => {
          const failure = createDeferred<void>();
          const heartbeat = vi.fn(async () => {
            await failure.promise;
            throw new DaemonHttpError(status, undefined, 'Access failed');
          });
          sdkMocks.capabilities.mockResolvedValue({
            workspaceCwd: '/mock-workspace',
            features: ['client_heartbeat'],
          });
          const children = (
            <Probe name="main">
              <DaemonSessionProvider {...providerProps} workspaceCwd="/foreign">
                <Probe name="foreign" />
              </DaemonSessionProvider>
            </Probe>
          );
          await renderWithProvider(children, providerProps);
          const sibling = park('main');
          const foreign = park('foreign');
          sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
            async (client) => {
              const session = createMockSession({
                sessionId: 'session-b',
                session: { generatedUi: { version: 1, enabled: true } },
                heartbeat: path === 'heartbeat' ? heartbeat : undefined,
                async *events(opts) {
                  if (path === 'stream') {
                    await failure.promise;
                    throw new DaemonHttpError(
                      status,
                      undefined,
                      'Access failed',
                    );
                  }
                  yield* createIdleEvents()(opts);
                },
              });
              session.client = client as MockClient;
              return session;
            },
          );
          await switchSession('main', 'session-b');
          const target = park('main');
          const slot = retainedSlot('main');
          if (path === 'heartbeat') {
            await act(async () => {
              root!.render(
                <DaemonSessionProvider
                  {...providerProps}
                  sessionId="session-b"
                  heartbeatIntervalMs={1}
                  heartbeatFailureThreshold={1}
                >
                  {children}
                </DaemonSessionProvider>,
              );
              await flushPromises();
            });
            await act(async () => {
              await vi.waitFor(() => expect(heartbeat).toHaveBeenCalled());
            });
          }
          await act(async () => {
            failure.resolve();
            await flushPromises();
            await wait(5);
          });
          const auth = status !== 404;
          expect(target.container.isConnected).toBe(false);
          expect(retained.getRecord(target.key)?.reason).toBe(
            auth ? 'auth-failed' : 'deleted',
          );
          expect(retained.getEntries().includes(sibling)).toBe(!auth);
          expect(sibling.container.isConnected).toBe(!auth);
          if (auth)
            expect(retained.getRecord(sibling.key)?.reason).toBe('auth-failed');
          expect(retained.getEntries()).toContain(foreign);
          expect(foreign.container.isConnected).toBe(true);
          expect(await switchSession('main', 'session-b')).toBeUndefined();
          const returned = retainedSlot('main');
          expect(returned.key).toBe(slot.key);
          expect(retained.attach(returned)).toBeUndefined();
          expect(retained.attach(returned, true)?.runtime.reopened).toBe(true);
        },
      );

      it.each([
        { mode: 'load', status: 404 },
        { mode: 'load', status: 410 },
        { mode: 'load', status: 401 },
        { mode: 'load', status: 403 },
        { mode: 'load', status: 503 },
        { mode: 'resume', status: 404 },
        { mode: 'resume', status: 401 },
      ] as const)(
        'releases the correct retained instances after $mode returns $status',
        async ({ mode, status }) => {
          await renderWithProvider(
            <Probe name="main">
              <DaemonSessionProvider {...providerProps} workspaceCwd="/foreign">
                <Probe name="foreign" />
              </DaemonSessionProvider>
            </Probe>,
            providerProps,
          );
          const target = park('main');
          const foreign = park('foreign');
          expect(target.sessionId).toBe(foreign.sessionId);
          expect(target.scopeId).not.toBe(foreign.scopeId);
          expect(await switchSession('main', 'session-c')).toBeUndefined();
          const sibling = park('main');
          expect(sibling.scopeId).toBe(target.scopeId);
          expect(await switchSession('main', 'session-b')).toBeUndefined();
          expect(retained.getEntries()).toHaveLength(3);

          const error = new DaemonHttpError(
            status,
            undefined,
            'Restore failed',
          );
          sdkMocks.MockDaemonSessionClient[mode].mockRejectedValueOnce(error);
          expect(await switchSession('main', 'session-a', mode)).toBe(error);
          expect(probes.main?.connection.errorStatus).toBe(status);
          expect(probes.main?.owner?.scopeId).toBe(target.scopeId);
          const authFailure = status === 401 || status === 403;
          const temporaryFailure = status === 503;
          expect(retained.getEntries().includes(target)).toBe(temporaryFailure);
          expect(target.container.isConnected).toBe(temporaryFailure);
          expect(retained.getEntries().includes(sibling)).toBe(!authFailure);
          expect(sibling.container.isConnected).toBe(!authFailure);
          expect(retained.getEntries()).toContain(foreign);
          expect(foreign.container.isConnected).toBe(true);
          expect(foreign.container.dataset.dirtyInput).toBe('9');
          if (!temporaryFailure) {
            expect(retained.getRecord(target.key)?.reason).toBe(
              authFailure ? 'auth-failed' : 'deleted',
            );
            expect(await switchSession('main', 'session-a')).toBeUndefined();
            const returned = retainedSlot('main');
            expect(returned.key).toBe(target.key);
            expect(retained.attach(returned)).toBeUndefined();
            expect(retained.attach(returned, true)?.runtime.reopened).toBe(
              true,
            );
          }
        },
      );

      it.each([
        {
          boundary: 'matching ancestor',
          baseUrl: providerProps.baseUrl,
          token: 'token-a',
          workspaceCwd: '/ancestor',
          releases: true,
        },
        {
          boundary: 'different workspace',
          baseUrl: providerProps.baseUrl,
          token: 'token-a',
          workspaceCwd: '/other',
          releases: false,
        },
        {
          boundary: 'different daemon',
          baseUrl: 'http://127.0.0.1:4171',
          token: 'token-a',
          workspaceCwd: '/ancestor',
          releases: false,
        },
        {
          boundary: 'different credentials',
          baseUrl: providerProps.baseUrl,
          token: 'token-b',
          workspaceCwd: '/ancestor',
          releases: false,
        },
      ])(
        'isolates retained ancestor instances on failed restore: $boundary',
        async ({ baseUrl, token, workspaceCwd, releases }) => {
          await renderWithProvider(
            <Probe name="main">
              <DaemonSessionProvider
                {...providerProps}
                baseUrl={baseUrl}
                token={token}
                workspaceCwd="/child"
                sessionId="child-a"
              >
                <Probe name="child" />
              </DaemonSessionProvider>
            </Probe>,
            { ...providerProps, workspaceCwd: '/ancestor' },
          );
          const ancestor = park('main');
          const child = park('child');
          expect(child.scopeId).not.toBe(ancestor.scopeId);
          const error = new DaemonHttpError(401, undefined, 'Unauthorized');
          sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(error);
          expect(
            await switchSession('child', 'session-a', 'load', { workspaceCwd }),
          ).toBe(error);
          expect(probes.child?.connection.errorStatus).toBe(401);
          expect(retained.getEntries().includes(ancestor)).toBe(!releases);
          expect(ancestor.container.isConnected).toBe(!releases);
          expect(retained.getEntries()).toContain(child);
          expect(child.container.isConnected).toBe(true);
        },
      );

      it.each(['standalone', 'live'] as const)(
        'keeps workspace instances when a %s restore fails authentication',
        async (kind) => {
          sdkMocks.capabilities.mockResolvedValue({
            workspaceCwd: '/primary',
            features: ['standalone_sessions_v1', 'multi_workspace_sessions'],
            workspaces: [
              {
                id: 'primary',
                cwd: '/primary',
                primary: true,
                trusted: true,
              },
              {
                id: 'live',
                cwd: '/mock-workspace',
                kind: 'live',
                primary: false,
                trusted: true,
              },
            ],
          });
          sdkMocks.MockDaemonSessionClient.loadStandalone.mockImplementation(
            async (client, sessionId) => {
              const session = createMockSession({
                sessionId,
                session: {
                  generatedUi: { version: 1, enabled: true },
                  sourceType: 'standalone',
                  context: { kind: 'standalone' },
                  projectlessOutputDirectory: '/output/non-workspace',
                  workingDirectory: { state: 'ready' },
                },
              });
              session.client = client as MockClient;
              return session;
            },
          );
          await renderWithProvider(
            <Probe name="main">
              <DaemonSessionProvider
                baseUrl={providerProps.baseUrl}
                token={providerProps.token}
                sessionId="non-workspace"
                sessionContext={{ kind }}
                autoConnect
                autoReconnect={false}
              >
                <Probe name="child" />
              </DaemonSessionProvider>
            </Probe>,
            providerProps,
          );
          const workspace = park('main');
          expect(probes.child?.connection).toMatchObject({
            status: 'connected',
            sessionContext: { kind },
            workspaceCwd: undefined,
          });
          expect(probes.child?.owner?.source).toBeUndefined();
          const error = new DaemonHttpError(401, undefined, 'Unauthorized');
          (kind === 'standalone'
            ? sdkMocks.MockDaemonSessionClient.loadStandalone
            : sdkMocks.MockDaemonSessionClient.load
          ).mockRejectedValueOnce(error);
          expect(
            await switchSession('child', 'non-workspace-next', 'load', {
              sessionContext: { kind },
            }),
          ).toBe(error);
          expect(probes.child?.connection.errorStatus).toBe(401);
          expect(retained.getEntries()).toContain(workspace);
          expect(workspace.container.isConnected).toBe(true);
        },
      );

      it('ignores a late auth failure after another restore owns the effect', async () => {
        await renderWithProvider(<Probe name="main" />, providerProps);
        const old = park('main');
        expect(await switchSession('main', 'session-b')).toBeUndefined();
        const delayed = createDeferred<MockSession>();
        sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
          () => delayed.promise,
        );
        let replaced!: Promise<unknown>;
        await act(async () => {
          replaced = requireActions(probes.main)
            .actions.loadSession('session-a')
            .catch((error: unknown) => error);
          await flushPromises();
        });
        expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenLastCalledWith(
          expect.anything(),
          'session-a',
          expect.anything(),
          expect.any(String),
        );
        expect(await switchSession('main', 'session-c')).toBeUndefined();
        expect(await replaced).toMatchObject({ name: 'AbortError' });
        const current = park('main');
        expect(current.scopeId).toBe(old.scopeId);
        await act(async () => {
          delayed.reject(
            new DaemonHttpError(401, undefined, 'Late auth failure'),
          );
          await flushPromises();
        });
        expect(probes.main?.connection).toMatchObject({
          status: 'connected',
          sessionId: 'session-c',
        });
        expect(retained.getEntries()).toEqual(
          expect.arrayContaining([old, current]),
        );
        expect(old.container.isConnected).toBe(true);
        expect(current.container.isConnected).toBe(true);
      });
    });

    it.each(['immediate', 'after-render'] as const)(
      'disposes a parked activation when the next session receives a policy event %s',
      async (timing) => {
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => new Response(null, { status: 204 })),
        );
        const retained = new GeneratedUiInstanceStore();
        const parking = document.createElement('div');
        parking.hidden = true;
        document.body.appendChild(parking);
        retained.parking = parking;
        const slotElement = document.createElement('div');
        document.body.appendChild(slotElement);
        const delayedPolicy = createDeferred<DaemonEvent>();
        const invalidations: McpAppGeneratedUiInvalidation[] = [];
        let owner: ContextType<typeof McpAppGeneratedUiOwnerContext>;
        let actions: DaemonSessionActions | undefined;
        function Harness() {
          owner = useContext(McpAppGeneratedUiOwnerContext);
          actions = useDaemonActions();
          const subscribe = owner?.subscribeInvalidation;
          useLayoutEffect(
            () =>
              subscribe?.((event) => {
                invalidations.push(event);
                retained.invalidate(event);
              }),
            [subscribe],
          );
          return null;
        }
        try {
          sdkMocks.sessions.push(
            createMockSession({
              sessionId: 'session-a',
              session: { generatedUi: { version: 1, enabled: true } },
            }),
          );
          await renderWithProvider(<Harness />, {
            autoConnect: true,
            workspaceCwd: '/mock-workspace',
          });
          const initialOwner = requireActions(owner?.source);
          const display: McpAppDisplay = {
            type: 'mcp_app',
            requiredFeature: 'generated-ui',
            serverName: 'qwen-code-generated-ui',
            resourceUri: 'ui://qwen-code-generated-ui/view-v1.html',
            html: '<main>retained parameters</main>',
            toolResult: { content: [{ type: 'text', text: 'Ready' }] },
            toolArguments: { rate: 7 },
            fallbackText: 'Retained parameters',
          };
          const initialSlot: InstanceSlot = {
            key: instanceKey(initialOwner, 'call-a', display),
            resourceKey: resourceKey(display, initialOwner.eventEpoch),
            display,
            source: initialOwner,
            receipt: {
              sessionId: 'session-a',
              status: { version: 1, enabled: true },
            },
            baseUrl: 'http://127.0.0.1:4170',
            token: {},
            element: slotElement,
            visible: true,
            reset: vi.fn(),
          };
          const activation = requireActions(retained.attach(initialSlot));
          activation.container.dataset.dirtyInput = '9';
          retained.release(initialSlot.key, initialSlot.token);
          expect(activation.container.parentElement).toBe(parking);
          invalidations.length = 0;

          const policy: DaemonEvent = {
            v: 1,
            type: 'settings_reloaded',
            data: {},
          };
          sdkMocks.sessions.push(
            createMockSession({
              sessionId: 'session-b',
              session: { generatedUi: { version: 1, enabled: true } },
              async *events(opts) {
                yield timing === 'immediate'
                  ? policy
                  : await delayedPolicy.promise;
                yield* createIdleEvents()(opts);
              },
            }),
          );
          let switchToB!: Promise<void>;
          act(() => {
            switchToB = requireActions(actions).loadSession('session-b');
          });
          await act(async () => {
            await switchToB;
            await flushPromises();
          });
          if (timing === 'after-render') {
            expect(retained.getEntries()).toContain(activation);
            await act(async () => {
              delayedPolicy.resolve(policy);
              await flushPromises();
            });
          }
          expect(invalidations).toContainEqual({
            scopeId: initialOwner.scopeId,
            reason: 'policy',
          });
          expect(retained.getEntries()).not.toContain(activation);
          expect(activation.container.isConnected).toBe(false);

          sdkMocks.sessions.push(
            createMockSession({
              sessionId: 'session-a',
              session: { generatedUi: { version: 1, enabled: true } },
            }),
          );
          let switchToA!: Promise<void>;
          act(() => {
            switchToA = requireActions(actions).loadSession('session-a');
          });
          await act(async () => {
            await switchToA;
            await flushPromises();
          });
          const returnedOwner = requireActions(owner?.source);
          expect(returnedOwner.scopeId).toBe(initialOwner.scopeId);
          const returnedSlot: InstanceSlot = {
            ...initialSlot,
            source: returnedOwner,
            token: {},
            key: instanceKey(returnedOwner, 'call-a', display),
            resourceKey: resourceKey(display, returnedOwner.eventEpoch),
          };
          expect(retained.attach(returnedSlot)).toBeUndefined();
          const reopened = requireActions(retained.attach(returnedSlot, true));
          expect(reopened).not.toBe(activation);
          expect(reopened.runtime.reopened).toBe(true);
          expect(reopened.container.dataset.dirtyInput).toBeUndefined();
        } finally {
          retained.clear();
          parking.remove();
          slotElement.remove();
        }
      },
    );

    it.each([
      {
        boundary: 'matching ancestor',
        baseUrl: 'http://127.0.0.1:4170',
        token: 'token-a',
        workspaceCwd: '/ancestor',
        inherits: true,
      },
      {
        boundary: 'different workspace',
        baseUrl: 'http://127.0.0.1:4170',
        token: 'token-a',
        workspaceCwd: '/other',
        inherits: false,
      },
      {
        boundary: 'different daemon',
        baseUrl: 'http://127.0.0.1:4171',
        token: 'token-a',
        workspaceCwd: '/ancestor',
        inherits: false,
      },
      {
        boundary: 'different credentials',
        baseUrl: 'http://127.0.0.1:4170',
        token: 'token-b',
        workspaceCwd: '/ancestor',
        inherits: false,
      },
    ])(
      'binds the first policy event across a nested workspace switch: $boundary',
      async ({ baseUrl, token, workspaceCwd, inherits }) => {
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => new Response(null, { status: 204 })),
        );
        let outer: ContextType<typeof McpAppGeneratedUiOwnerContext>;
        let inner: ContextType<typeof McpAppGeneratedUiOwnerContext>;
        let actions: DaemonSessionActions | undefined;
        let connection: DaemonConnectionState | undefined;
        const invalidations: McpAppGeneratedUiInvalidation[] = [];
        function Inner() {
          inner = useContext(McpAppGeneratedUiOwnerContext);
          actions = useDaemonActions();
          connection = useDaemonConnection();
          return null;
        }
        function Outer() {
          outer = useContext(McpAppGeneratedUiOwnerContext);
          const subscribe = outer?.subscribeInvalidation;
          useLayoutEffect(
            () => subscribe?.((event) => invalidations.push(event)),
            [subscribe],
          );
          return (
            <DaemonSessionProvider
              baseUrl={baseUrl}
              token={token}
              workspaceCwd="/child"
              sessionId="child-a"
              autoConnect={true}
            >
              <Inner />
            </DaemonSessionProvider>
          );
        }
        sdkMocks.sessions.push(
          createMockSession({
            sessionId: 'child-a',
            workspaceCwd: '/child',
            session: { generatedUi: { version: 1, enabled: true } },
          }),
        );
        await renderWithProvider(<Outer />, {
          workspaceCwd: '/ancestor',
          token: 'token-a',
        });
        const ancestorScopeId = requireActions(outer).scopeId;
        const childScopeId = requireActions(inner?.source).scopeId;
        expect(childScopeId).not.toBe(ancestorScopeId);
        invalidations.length = 0;
        let receivedPolicy = false;
        sdkMocks.sessions.push(
          createMockSession({
            sessionId: 'child-b',
            workspaceCwd,
            session: { generatedUi: { version: 1, enabled: true } },
            async *events(opts) {
              receivedPolicy = true;
              yield { v: 1, type: 'settings_reloaded', data: {} };
              yield* createIdleEvents()(opts);
            },
          }),
        );
        let switched!: Promise<void>;
        act(() => {
          switched = requireActions(actions).loadSession('child-b', {
            workspaceCwd,
          });
        });
        await act(async () => {
          await switched;
          await flushPromises();
        });
        expect(receivedPolicy).toBe(true);
        expect(connection).toMatchObject({
          status: 'connected',
          sessionId: 'child-b',
          workspaceCwd,
        });
        const connectedSource = requireActions(inner?.source);
        expect(connectedSource.scopeId === ancestorScopeId).toBe(inherits);
        expect(connectedSource.scopeId).not.toBe(childScopeId);
        expect(
          invalidations.filter(
            (event) =>
              event.reason === 'policy' && event.scopeId === ancestorScopeId,
          ),
        ).toEqual(
          inherits ? [{ scopeId: ancestorScopeId, reason: 'policy' }] : [],
        );
      },
    );

    it.each(['standalone', 'live'] as const)(
      'does not bind a first policy event in %s to an ancestor with the same SDK cwd',
      async (kind) => {
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => new Response(null, { status: 204 })),
        );
        sdkMocks.capabilities.mockResolvedValue({
          workspaceCwd: '/primary',
          features: ['standalone_sessions_v1', 'multi_workspace_sessions'],
          workspaces: [
            { id: 'primary', cwd: '/primary', primary: true, trusted: true },
            {
              id: 'live',
              cwd: '/ancestor',
              kind: 'live',
              primary: false,
              trusted: true,
            },
          ],
        });
        let inner: ContextType<typeof McpAppGeneratedUiOwnerContext>;
        let connection: DaemonConnectionState | undefined;
        let receivedPolicy = false;
        const invalidations: McpAppGeneratedUiInvalidation[] = [];
        function Inner() {
          inner = useContext(McpAppGeneratedUiOwnerContext);
          connection = useDaemonConnection();
          return null;
        }
        function Outer() {
          const owner = useContext(McpAppGeneratedUiOwnerContext);
          const subscribe = owner?.subscribeInvalidation;
          useLayoutEffect(
            () => subscribe?.((event) => invalidations.push(event)),
            [subscribe],
          );
          return (
            <DaemonSessionProvider
              baseUrl="http://127.0.0.1:4170"
              token="token-a"
              sessionContext={{ kind }}
              sessionId="non-workspace"
              autoConnect={true}
            >
              <Inner />
            </DaemonSessionProvider>
          );
        }
        sdkMocks.sessions.push(
          createMockSession({
            sessionId: 'non-workspace',
            workspaceCwd: '/ancestor',
            session: {
              generatedUi: { version: 1, enabled: true },
              ...(kind === 'standalone'
                ? {
                    sourceType: 'standalone',
                    context: { kind: 'standalone' },
                    projectlessOutputDirectory: '/output/non-workspace',
                    workingDirectory: { state: 'ready' },
                  }
                : {}),
            },
            async *events(opts) {
              receivedPolicy = true;
              yield { v: 1, type: 'settings_reloaded', data: {} };
              yield* createIdleEvents()(opts);
            },
          }),
        );
        await renderWithProvider(<Outer />, {
          workspaceCwd: '/ancestor',
          token: 'token-a',
        });
        expect(receivedPolicy).toBe(true);
        expect(connection).toMatchObject({
          status: 'connected',
          sessionId: 'non-workspace',
          sessionContext: { kind },
          workspaceCwd: undefined,
        });
        expect(inner?.source).toBeUndefined();
        expect(
          invalidations.filter((event) => event.reason === 'policy'),
        ).toEqual([]);
      },
    );

    it('captures deletion scopes by workspace, daemon and credentials before the response', async () => {
      const owners: Record<
        string,
        ContextType<typeof McpAppGeneratedUiOwnerContext>
      > = {};
      const invalidations: McpAppGeneratedUiInvalidation[] = [];
      let targetKey = 'initial';
      let showInherited = true;
      function Probe({ name }: { name: string }) {
        owners[name] = useContext(McpAppGeneratedUiOwnerContext);
        return null;
      }
      function Outer() {
        owners.outer = useContext(McpAppGeneratedUiOwnerContext);
        const subscribe = owners.outer?.subscribeInvalidation;
        useLayoutEffect(
          () => subscribe?.((event) => invalidations.push(event)),
          [subscribe],
        );
        return [
          ['target', '/target', 'http://127.0.0.1:4170', 'token-a'],
          ['same-primary', '/primary', 'http://127.0.0.1:4170', 'token-a'],
          ['other-workspace', '/other', 'http://127.0.0.1:4170', 'token-a'],
          ['other-daemon', '/target', 'http://127.0.0.1:4171', 'token-a'],
          ['other-credentials', '/target', 'http://127.0.0.1:4170', 'token-b'],
        ]
          .filter(([name]) => showInherited || name !== 'same-primary')
          .map(([name, workspaceCwd, baseUrl, token]) => (
            <DaemonSessionProvider
              key={name === 'target' ? targetKey : name}
              baseUrl={baseUrl}
              token={token}
              workspaceCwd={workspaceCwd}
              autoConnect={false}
            >
              <Probe name={name!} />
            </DaemonSessionProvider>
          ));
      }
      await renderWithProvider(<Outer />, {
        workspaceCwd: '/primary',
        token: 'token-a',
      });
      const rerender = async () => {
        await act(async () => {
          root?.render(
            <DaemonSessionProvider
              baseUrl="http://127.0.0.1:4170"
              token="token-a"
              workspaceCwd="/primary"
              autoConnect={false}
            >
              <Outer />
            </DaemonSessionProvider>,
          );
          await flushPromises();
        });
      };
      const outer = requireActions(owners.outer);
      const originalTarget = requireActions(owners.target).scopeId;
      expect(owners['same-primary']?.scopeId).toBe(outer.scopeId);
      const deleted = outer.captureSessionDeletion('/target');
      deleted(['removed', 'not-found']);
      expect(invalidations).toEqual(
        ['removed', 'not-found'].map((sessionId) => ({
          scopeId: originalTarget,
          sessionId,
          reason: 'deleted',
        })),
      );
      invalidations.length = 0;
      outer.captureSessionDeletion('/primary')(['same-session-id']);
      expect(invalidations).toEqual([
        {
          scopeId: outer.scopeId,
          sessionId: 'same-session-id',
          reason: 'deleted',
        },
      ]);
      invalidations.length = 0;
      outer.captureSessionDeletion(undefined)(['same-session-id']);
      outer.captureSessionDeletion('/unknown')(['same-session-id']);
      expect(invalidations).toEqual([]);

      targetKey = 'replacement';
      showInherited = false;
      await rerender();
      const replacement = requireActions(owners.target).scopeId;
      expect(replacement).not.toBe(originalTarget);
      invalidations.length = 0;
      deleted(['late-result']);
      expect(invalidations).toEqual([
        {
          scopeId: originalTarget,
          sessionId: 'late-result',
          reason: 'deleted',
        },
      ]);
      invalidations.length = 0;
      requireActions(owners.outer).captureSessionDeletion('/target')(['fresh']);
      expect(invalidations).toEqual([
        { scopeId: replacement, sessionId: 'fresh', reason: 'deleted' },
      ]);
      invalidations.length = 0;
      outer.captureSessionDeletion('/primary')(['after-inherited-unmount']);
      expect(invalidations).toEqual([
        {
          scopeId: outer.scopeId,
          sessionId: 'after-inherited-unmount',
          reason: 'deleted',
        },
      ]);
    });

    it.each(['randomUUID', 'crypto'])(
      'creates distinct scopes without %s while Generated UI is disabled',
      async (missing) => {
        vi.stubGlobal(
          'crypto',
          missing === 'crypto'
            ? undefined
            : { getRandomValues: webcrypto.getRandomValues.bind(webcrypto) },
        );
        let owner: ContextType<typeof McpAppGeneratedUiOwnerContext>;
        let connection: DaemonConnectionState | undefined;
        function Harness() {
          owner = useContext(McpAppGeneratedUiOwnerContext);
          connection = useDaemonConnection();
          return null;
        }
        await renderWithProvider(<Harness />, {
          clientId: 'http-client',
          workspaceCwd: '/workspace-a',
        });
        expect(connection?.status).toBe('idle');
        expect(owner?.source).toBeUndefined();
        const firstScope = requireActions(owner).scopeId;
        for (const workspaceCwd of ['/workspace-a', '/workspace-b']) {
          await act(async () => {
            root?.render(
              <DaemonSessionProvider
                baseUrl="http://127.0.0.1:4170"
                clientId="http-client"
                workspaceCwd={workspaceCwd}
                autoConnect={false}
              >
                <Harness />
              </DaemonSessionProvider>,
            );
          });
          expect(requireActions(owner).scopeId === firstScope).toBe(
            workspaceCwd === '/workspace-a',
          );
        }
      },
    );

    it.each(['/workspace-a', '/workspace-b'])(
      'releases only an owned scope when a nested provider closes: %s',
      async (workspaceCwd) => {
        let outer: ContextType<typeof McpAppGeneratedUiOwnerContext>;
        let inner: ContextType<typeof McpAppGeneratedUiOwnerContext>;
        let show = true;
        const invalidations: McpAppGeneratedUiInvalidation[] = [];
        const makeSession = () =>
          createMockSession({
            sessionId: 'nested-session',
            workspaceCwd,
            session: { generatedUi: { version: 1, enabled: true } },
          });
        sdkMocks.sessions.push(makeSession());
        function Inner() {
          inner = useContext(McpAppGeneratedUiOwnerContext);
          return null;
        }
        function Outer() {
          outer = useContext(McpAppGeneratedUiOwnerContext);
          const subscribe = outer?.subscribeInvalidation;
          useLayoutEffect(
            () => subscribe?.((event) => invalidations.push(event)),
            [subscribe],
          );
          return show ? (
            <DaemonSessionProvider
              baseUrl="http://127.0.0.1:4170"
              workspaceCwd={workspaceCwd}
              sessionId="nested-session"
              autoConnect
            >
              <Inner />
            </DaemonSessionProvider>
          ) : null;
        }
        const tree = () => (
          <DaemonSessionProvider
            baseUrl="http://127.0.0.1:4170"
            workspaceCwd="/workspace-a"
            autoConnect={false}
          >
            <Outer />
          </DaemonSessionProvider>
        );
        await renderWithProvider(<Outer />, { workspaceCwd: '/workspace-a' });
        const first = requireActions(inner?.source);
        expect(first.captureOwner().isCurrent()).toBe(true);
        const shared = first.scopeId === requireActions(outer).scopeId;
        expect(shared).toBe(workspaceCwd === '/workspace-a');
        invalidations.length = 0;
        show = false;
        await act(async () => {
          root?.render(tree());
          await flushPromises();
        });
        expect(first.captureOwner().isCurrent()).toBe(false);
        expect(invalidations).toEqual(
          shared ? [] : [{ scopeId: first.scopeId, reason: 'scope-changed' }],
        );
        show = true;
        sdkMocks.sessions.push(makeSession());
        await act(async () => {
          root?.render(tree());
          await flushPromises();
        });
        const reopened = requireActions(inner?.source);
        expect(reopened.scopeId === first.scopeId).toBe(shared);
        expect(reopened.captureOwner().isCurrent()).toBe(true);
      },
    );

    it('shares a same-workspace nested scope and its invalidation channel', async () => {
      let outer: ContextType<typeof McpAppGeneratedUiOwnerContext>;
      let inner: ContextType<typeof McpAppGeneratedUiOwnerContext>;
      const invalidations: McpAppGeneratedUiInvalidation[] = [];
      function Inner() {
        inner = useContext(McpAppGeneratedUiOwnerContext);
        return null;
      }
      function Outer() {
        outer = useContext(McpAppGeneratedUiOwnerContext);
        const subscribe = outer?.subscribeInvalidation;
        useLayoutEffect(
          () => subscribe?.((event) => invalidations.push(event)),
          [subscribe],
        );
        return (
          <DaemonSessionProvider
            baseUrl="http://127.0.0.1:4170"
            workspaceCwd="/same-workspace"
            autoConnect={false}
          >
            <Inner />
          </DaemonSessionProvider>
        );
      }
      await renderWithProvider(<Outer />, { workspaceCwd: '/same-workspace' });
      expect(inner?.scopeId).toBe(outer?.scopeId);
      const event = {
        scopeId: requireActions(inner).scopeId,
        sessionId: 'nested-session',
        reason: 'deleted' as const,
      };
      inner?.invalidate(event);
      expect(invalidations).toContainEqual(event);
    });

    it('keeps the scope across session switches and revokes the previous owner', async () => {
      sdkMocks.sessions.push(
        createMockSession({
          session: { generatedUi: { version: 1, enabled: true } },
        }),
      );
      let owner: ContextType<typeof McpAppGeneratedUiOwnerContext>;
      let actions: DaemonSessionActions | undefined;
      const invalidations: McpAppGeneratedUiInvalidation[] = [];
      function Harness() {
        owner = useContext(McpAppGeneratedUiOwnerContext);
        actions = useDaemonActions();
        const subscribe = owner?.subscribeInvalidation;
        useLayoutEffect(
          () => subscribe?.((event) => invalidations.push(event)),
          [subscribe],
        );
        return null;
      }
      await renderWithProvider(<Harness />, { autoConnect: true });
      const first = requireActions(owner?.source);
      const captured = first.captureOwner();
      expect(first).toMatchObject({
        sessionId: 'session-1',
        clientId: 'client-1',
        workspaceCwd: '/mock-workspace',
        eventEpoch: 'epoch-1',
      });
      expect(captured.isCurrent()).toBe(true);
      invalidations.length = 0;
      sdkMocks.sessions.push(
        createMockSession({
          sessionId: 'session-2',
          session: { generatedUi: { version: 1, enabled: true } },
        }),
      );
      let switched!: Promise<void>;
      act(() => {
        switched = requireActions(actions).loadSession('session-2');
      });
      await act(async () => {
        await switched;
        await flushPromises();
      });
      expect(owner?.source?.scopeId).toBe(first.scopeId);
      expect(owner?.source?.sessionId).toBe('session-2');
      expect(captured.isCurrent()).toBe(false);
      expect(invalidations).toEqual([]);
      await act(async () => {
        await requireActions(actions).clearSession();
      });
      expect(owner?.source).toBeUndefined();
      expect(invalidations).toEqual([
        { scopeId: first.scopeId, sessionId: 'session-2', reason: 'cleared' },
      ]);
    });

    it.each(['client', 'epoch', 'receipt'] as const)(
      'rejects a captured retained owner immediately after in-place %s changes',
      async (change) => {
        const session = createMockSession({
          session: { generatedUi: { version: 1, enabled: true } },
        });
        sdkMocks.sessions.push(session);
        let owner: ContextType<typeof McpAppGeneratedUiOwnerContext>;
        function Harness() {
          owner = useContext(McpAppGeneratedUiOwnerContext);
          return null;
        }
        await renderWithProvider(<Harness />, { autoConnect: true });
        const captured = requireActions(owner?.source).captureOwner();
        expect(captured.isCurrent()).toBe(true);
        if (change === 'client') session.clientId = 'reattached-client';
        if (change === 'epoch') session.eventEpoch = 'epoch-2';
        if (change === 'receipt') session.session!['generatedUi'] = undefined;
        expect(captured.isCurrent()).toBe(false);
      },
    );

    it.each([
      ['policy', { v: 1, type: 'settings_reloaded', data: {} }, false],
      [
        'deleted',
        {
          v: 1,
          type: 'session_messages_deleted',
          originatorClientId: 'client-1',
          data: {
            deletedGroupIds: ['group-1'],
            deletedPromptIds: ['prompt-1'],
          },
        },
        true,
      ],
      ['rewound', { v: 1, type: 'session_rewound', data: {} }, true],
      [
        'epoch',
        {
          v: 1,
          type: 'state_resync_required',
          data: { reason: 'epoch_reset' },
        },
        false,
      ],
      [
        'deleted',
        { v: 1, type: 'session_closed', data: { reason: 'client_close' } },
        true,
      ],
      [
        'runtime-stopped',
        {
          v: 1,
          type: 'session_closed',
          data: { reason: 'client_close', cause: 'workspace_runtime_stop' },
        },
        false,
      ],
    ] satisfies Array<
      [McpAppGeneratedUiInvalidation['reason'], DaemonEvent, boolean]
    >)(
      'publishes %s invalidation from the actual session event: %j',
      async (reason, event, sessionOnly) => {
        const change = createDeferred<DaemonEvent>();
        sdkMocks.sessions.push(
          createMockSession({
            session: { generatedUi: { version: 1, enabled: true } },
            async *events(opts) {
              yield await change.promise;
              yield* createIdleEvents()(opts);
            },
          }),
        );
        let owner: ContextType<typeof McpAppGeneratedUiOwnerContext>;
        const invalidations: McpAppGeneratedUiInvalidation[] = [];
        function Harness() {
          owner = useContext(McpAppGeneratedUiOwnerContext);
          const subscribe = owner?.subscribeInvalidation;
          useLayoutEffect(
            () =>
              subscribe?.((invalidation) => invalidations.push(invalidation)),
            [subscribe],
          );
          return null;
        }
        await renderWithProvider(<Harness />, { autoConnect: true });
        const scopeId = requireActions(owner?.source).scopeId;
        invalidations.length = 0;
        await act(async () => {
          change.resolve(event);
          await flushPromises();
        });
        expect(invalidations).toContainEqual({
          scopeId,
          ...(sessionOnly ? { sessionId: 'session-1' } : {}),
          reason,
        });
      },
    );

    it.each(['baseUrl', 'token', 'workspaceCwd'] as const)(
      'invalidates the original scope when the confirmed %s changes',
      async (field) => {
        let owner: ContextType<typeof McpAppGeneratedUiOwnerContext>;
        const invalidations: McpAppGeneratedUiInvalidation[] = [];
        function Harness() {
          owner = useContext(McpAppGeneratedUiOwnerContext);
          const subscribe = owner?.subscribeInvalidation;
          useLayoutEffect(
            () => subscribe?.((event) => invalidations.push(event)),
            [subscribe],
          );
          return null;
        }
        const props = {
          baseUrl: 'http://127.0.0.1:4170',
          token: 'first-token',
          workspaceCwd: '/first-workspace',
          autoConnect: false,
        };
        await renderWithProvider(<Harness />, props);
        const scopeId = requireActions(owner).scopeId;
        act(() => {
          root?.render(
            <DaemonSessionProvider {...props} {...{ [field]: 'changed' }}>
              <Harness />
            </DaemonSessionProvider>,
          );
        });
        expect(owner?.scopeId).not.toBe(scopeId);
        expect(invalidations).toContainEqual({
          scopeId,
          reason: 'scope-changed',
        });
      },
    );
  });

  it('exposes Generated UI only from the attached session and clears it with the owner', async () => {
    const session = createMockSession({
      session: { generatedUi: { version: 1, enabled: true } },
    });
    sdkMocks.sessions.push(session);
    let capability: ContextType<typeof McpAppGeneratedUiContext>;
    let actions: DaemonSessionActions | undefined;
    function Harness() {
      capability = useContext(McpAppGeneratedUiContext);
      actions = useDaemonActions();
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: true });
    expect(capability).toEqual({
      sessionId: session.sessionId,
      status: { version: 1, enabled: true },
    });
    await act(async () => {
      await requireActions(actions).clearSession();
    });
    expect(capability).toBeUndefined();
  });

  it.each(['success', 'failure', 'wrong owner'] as const)(
    'clears Generated UI after a %s context refresh loses its receipt',
    async (outcome) => {
      const start = createDeferred<void>();
      const refresh = createDeferred<DaemonSessionContextStatus>();
      const initial = {
        v: 1 as const,
        sessionId: 'session-1',
        workspaceCwd: '/mock-workspace',
        state: {},
        recovery: { kind: 'clean' as const, canContinue: false },
      };
      const context = vi
        .fn()
        .mockResolvedValueOnce(initial)
        .mockImplementation(async () => {
          try {
            return await refresh.promise;
          } finally {
            // Match DaemonSessionClient.context()'s receipt invalidation.
            session.session!['generatedUi'] = undefined;
          }
        });
      const session = createMockSession({
        session: { generatedUi: { version: 1, enabled: true } },
        context,
        lastEventId: 10,
        async *events(opts) {
          await start.promise;
          yield {
            v: 1,
            id: 11,
            type: 'turn_complete',
            data: { promptId: 'observed', stopReason: 'end_turn' },
          };
          yield* createIdleEvents()(opts);
        },
      });
      sdkMocks.sessions.push(session);
      let capability: ContextType<typeof McpAppGeneratedUiContext>;
      function Harness() {
        capability = useContext(McpAppGeneratedUiContext);
        return null;
      }
      await renderWithProvider(<Harness />, { autoConnect: true });
      expect(capability?.status.enabled).toBe(true);
      await act(async () => {
        start.resolve();
        await flushPromises();
      });
      expect(context).toHaveBeenCalledTimes(2);
      expect(capability?.status.enabled).toBe(true);
      await act(async () => {
        if (outcome === 'failure') refresh.reject(new Error('context failed'));
        else
          refresh.resolve({
            ...initial,
            sessionId:
              outcome === 'wrong owner' ? 'other-session' : initial.sessionId,
          });
        await flushPromises();
      });
      expect(capability).toBeUndefined();
    },
  );

  describe('idle Generated UI policy refresh', () => {
    const reply = (enabled: boolean, sessionId = 'session-1') =>
      new Response(
        JSON.stringify({
          v: 1,
          sessionId,
          workspaceCwd: '/mock-workspace',
          state: { _meta: { generatedUi: { version: 1, enabled } } },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );

    const policyEvent = {
      v: 1,
      type: 'settings_changed',
      data: { key: 'mcp.allowed', scope: 'workspace', value: [] },
    } satisfies DaemonEvent;

    async function setupPolicySession(eventCount = 1) {
      const sdk = await vi.importActual<typeof import('@qwen-code/sdk/daemon')>(
        '@qwen-code/sdk/daemon',
      );
      const responses = Array.from({ length: eventCount }, () =>
        createDeferred<Response>(),
      );
      const changes = Array.from({ length: eventCount }, () =>
        createDeferred<DaemonEvent>(),
      );
      let reads = 0;
      const owner = new sdk.DaemonSessionClient({
        client: new sdk.DaemonClient({
          baseUrl: 'http://daemon',
          fetch: async () =>
            reads++ < 2 ? reply(true) : responses[reads - 3]!.promise,
        }),
        session: {
          sessionId: 'session-1',
          workspaceCwd: '/mock-workspace',
          attached: false,
          clientId: 'client-1',
          generatedUi: { version: 1, enabled: true },
        },
      });
      const context = vi.fn(() => owner.context());
      sdkMocks.sessions.push(
        createMockSession({
          session: owner.session as unknown as Record<string, unknown>,
          context,
          async *events(opts) {
            opts?.onEpoch?.('epoch-1');
            for (const change of changes) {
              const event = await change.promise;
              if (opts?.signal?.aborted) return;
              yield event;
            }
            yield* createIdleEvents()(opts);
          },
        }),
      );
      let capability: ContextType<typeof McpAppGeneratedUiContext>;
      let actions: DaemonSessionActions | undefined;
      let generatedUiOwner: ContextType<typeof McpAppGeneratedUiOwnerContext>;
      const invalidations: McpAppGeneratedUiInvalidation[] = [];
      function Harness() {
        capability = useContext(McpAppGeneratedUiContext);
        actions = useDaemonActions();
        generatedUiOwner = useContext(McpAppGeneratedUiOwnerContext);
        const subscribe = generatedUiOwner?.subscribeInvalidation;
        useLayoutEffect(
          () => subscribe?.((event) => invalidations.push(event)),
          [subscribe],
        );
        return null;
      }
      await renderWithProvider(<Harness />, { autoConnect: true });
      expect(capability?.status.enabled).toBe(true);
      expect(context).toHaveBeenCalledTimes(2);
      invalidations.length = 0;
      return {
        context,
        responses,
        changes,
        capability: () => capability,
        actions: () => requireActions(actions),
        owner: () => requireActions(generatedUiOwner?.source),
        invalidations,
      };
    }

    it.each([
      policyEvent,
      {
        ...policyEvent,
        data: {
          key: 'tools.disabled',
          scope: 'workspace',
          value: ['generated_ui_show'],
        },
      },
      { v: 1, type: 'settings_reloaded', data: {} },
      {
        v: 1,
        type: 'mcp_server_changed',
        data: { serverName: 'generated-ui', action: 'disable' },
      },
      {
        v: 1,
        type: 'mcp_server_restarted',
        data: { serverName: 'generated-ui', durationMs: 1 },
      },
      {
        v: 1,
        type: 'tool_toggled',
        data: { toolName: 'generated_ui_show', enabled: false },
      },
      { v: 1, type: 'extensions_changed', data: { refreshed: 1, failed: 0 } },
    ] satisfies DaemonEvent[])(
      'withholds the cached capability until the idle owner confirms a policy event: %j',
      async (event) => {
        const fixture = await setupPolicySession();
        await act(async () => {
          fixture.changes[0]!.resolve(event);
          await flushPromises();
        });
        expect(fixture.context).toHaveBeenCalledTimes(3);
        expect(fixture.capability()).toBeUndefined();
        await act(async () => {
          fixture.responses[0]!.resolve(reply(false));
          await flushPromises();
        });
        expect(fixture.capability()?.status.enabled).toBe(false);
      },
    );

    it.each([
      'ui.theme',
      'experimental.sessionWorkflow',
      // Session-scoped: a sibling's persisted approval-mode change must not
      // tear down this session's generated UI or pay a context round trip.
      'tools.approvalMode',
    ])(
      'does not invalidate the live owner for a non-policy setting: %s',
      async (key) => {
        const fixture = await setupPolicySession();
        await act(async () => {
          fixture.changes[0]!.resolve({
            ...policyEvent,
            data: { key, scope: 'workspace', value: false },
          });
          await flushPromises();
        });
        expect(fixture.context).toHaveBeenCalledTimes(2);
        expect(fixture.capability()?.status.enabled).toBe(true);
      },
    );

    it('keeps Generated UI cards after an overridden user setting and revokes them on a session policy update', async () => {
      const fixture = await setupPolicySession(2);
      const owner = fixture.owner();
      const captured = owner.captureOwner();
      expect(captured.isCurrent()).toBe(true);
      await act(async () => {
        fixture.changes[0]!.resolve({
          ...policyEvent,
          data: {
            key: 'experimental.generatedUi',
            scope: 'user',
            value: false,
          },
        });
        await flushPromises();
      });
      expect(fixture.capability()?.status.enabled).toBe(true);
      expect(fixture.invalidations).toEqual([]);
      expect(captured.isCurrent()).toBe(true);

      await act(async () => {
        fixture.changes[1]!.resolve({ ...policyEvent, data: { key: 'mcp' } });
        await flushPromises();
      });
      expect(fixture.invalidations).toEqual([
        { scopeId: owner.scopeId, reason: 'policy' },
      ]);
      expect(fixture.capability()).toBeUndefined();
      expect(captured.isCurrent()).toBe(false);

      await act(async () => {
        fixture.responses[0]!.resolve(reply(false));
        await flushPromises();
      });
      expect(fixture.capability()?.status.enabled).toBe(false);
    });

    it('ignores an older enabled read after a newer policy disables the idle owner', async () => {
      const fixture = await setupPolicySession(2);
      await act(async () => {
        fixture.changes[0]!.resolve(policyEvent);
        await flushPromises();
        fixture.changes[1]!.resolve(policyEvent);
        await flushPromises();
      });
      expect(fixture.context).toHaveBeenCalledTimes(4);
      expect(fixture.capability()).toBeUndefined();
      await act(async () => {
        fixture.responses[1]!.resolve(reply(false));
        await flushPromises();
      });
      expect(fixture.capability()?.status.enabled).toBe(false);
      await act(async () => {
        fixture.responses[0]!.resolve(reply(true));
        await flushPromises();
      });
      expect(fixture.capability()?.status.enabled).toBe(false);
    });

    it('does not publish an idle policy read after switching to a different owner', async () => {
      const fixture = await setupPolicySession();
      await act(async () => {
        fixture.changes[0]!.resolve(policyEvent);
        await flushPromises();
      });
      sdkMocks.sessions.push(
        createMockSession({
          sessionId: 'next-owner',
          session: { generatedUi: { version: 1, enabled: false } },
        }),
      );
      let switched!: Promise<void>;
      act(() => {
        switched = fixture.actions().loadSession('next-owner');
      });
      await act(async () => {
        await switched;
        await flushPromises();
      });
      expect(fixture.capability()).toMatchObject({
        sessionId: 'next-owner',
        status: { enabled: false },
      });
      await act(async () => {
        fixture.responses[0]!.resolve(reply(true));
        await flushPromises();
      });
      expect(fixture.capability()).toMatchObject({
        sessionId: 'next-owner',
        status: { enabled: false },
      });
    });
  });

  it('uses the current client id after an in-place session reattach', async () => {
    const session = createMockSession({});
    sdkMocks.sessions.push(session);
    let tools: ContextType<typeof McpAppToolsContext>;
    function Harness() {
      tools = useContext(McpAppToolsContext);
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: true });
    const callback = requireActions(tools).callTool;
    const request = {
      serverName: 'tableau',
      resourceUri: 'ui://tableau/app',
      name: 'get-embed-token',
      arguments: {},
    };
    const signal = new AbortController().signal;
    const callMcpAppTool = vi.fn().mockResolvedValue({ content: [] });
    Object.assign(session.client!, { callMcpAppTool });
    Object.assign(session, { clientId: 'reattached-client' });
    await callback(request, signal);
    expect(callMcpAppTool).toHaveBeenCalledWith(
      session.sessionId,
      request,
      'reattached-client',
      signal,
    );
    Object.assign(session, { clientId: undefined });
    await expect(callback(request, signal)).rejects.toThrow('not attached');
    expect(callMcpAppTool).toHaveBeenCalledOnce();
  });

  it('rebinds MCP App tools after replacing an attachment with the same session and client ids', async () => {
    const fixture = createResyncReplayFixture({
      sessionId: 'session-app-reload',
      reason: 'ring_evicted',
      terminalStopReason: 'end_turn',
    });
    const [firstSession, nextSession] = fixture.sessions;
    sdkMocks.sessions.push(...fixture.sessions);
    let tools: ContextType<typeof McpAppToolsContext>;
    function Harness() {
      tools = useContext(McpAppToolsContext);
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: true });
    const originalTools = requireActions(tools);
    const request = {
      serverName: 'tableau',
      resourceUri: 'ui://tableau/app',
      name: 'get-embed-token',
      arguments: {},
    };
    const signal = new AbortController().signal;
    const raw = { content: [{ type: 'text', text: 'app result' }] };
    const callMcpAppTool = vi.fn().mockResolvedValue(raw);
    Object.assign(firstSession!.client!, { callMcpAppTool });
    await expect(originalTools.callTool(request, signal)).resolves.toEqual(raw);
    await act(async () => {
      fixture.resyncGate.resolve();
      await fixture.reloaded.promise;
      await flushPromises();
    });
    expect(nextSession!.sessionId).toBe(firstSession!.sessionId);
    expect(nextSession!.clientId).toBe(firstSession!.clientId);
    expect(tools).not.toBe(originalTools);
    await expect(originalTools.callTool(request, signal)).rejects.toThrow(
      'session changed',
    );
    Object.assign(nextSession!.client!, { callMcpAppTool });
    await expect(
      requireActions(tools).callTool(request, signal),
    ).resolves.toEqual(raw);
    expect(callMcpAppTool).toHaveBeenLastCalledWith(
      'session-app-reload',
      request,
      'client-1',
      signal,
    );
    expect(callMcpAppTool).toHaveBeenCalledTimes(2);
  });

  it('reloads stale transcript after epoch-reset resync', async () => {
    const startEpochReset = createDeferred<void>();
    const epochResetDelivered = createDeferred<void>();
    const reloaded = createDeferred<void>();
    const sessionRef: { current?: MockSession } = {};
    const setLastEventId = vi.fn((lastEventId: number | undefined) => {
      if (sessionRef.current) {
        sessionRef.current.lastEventId = lastEventId;
      }
    });

    const session = createMockSession({
      lastEventId: 50,
      setLastEventId,
      events: async function* epochResetThenReplay(
        opts: { signal?: AbortSignal } = {},
      ) {
        await startEpochReset.promise;
        if (opts.signal?.aborted) return;
        epochResetDelivered.resolve();
        yield {
          v: 1,
          type: 'state_resync_required',
          data: {
            reason: 'epoch_reset',
            lastDeliveredId: 50,
            earliestAvailableId: 1,
          },
        };
      },
    });
    const reloadedSession = createMockSession({
      sessionId: session.sessionId,
      replaySnapshot: {
        compactedReplay: [
          {
            id: 1,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'fresh replayed' },
              },
            },
          },
          {
            id: 2,
            v: 1,
            type: 'turn_complete',
            data: { promptId: 'prompt-1', stopReason: 'end_turn' },
          },
        ],
        liveJournal: [],
      },
      events: createPendingEvents(reloaded),
    });
    sessionRef.current = session;
    sdkMocks.sessions.push(session, reloadedSession);

    let actions: DaemonUiSessionActions | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let awaitingResync = false;
    function Harness() {
      actions = useDaemonActions();
      blocks = useDaemonTranscriptBlocks();
      awaitingResync = useDaemonTranscriptState().awaitingResync;
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    const providerActions = requireActions(actions);
    let promptResult: Promise<unknown> | undefined;
    await act(async () => {
      promptResult = providerActions.sendPrompt('stale local');
      await flushPromises();
    });
    expect(blocks).toMatchObject([{ kind: 'user', text: 'stale local' }]);

    await act(async () => {
      startEpochReset.resolve();
      await epochResetDelivered.promise;
      await flushPromises();
    });

    expect(setLastEventId).toHaveBeenCalledWith(0);

    await act(async () => {
      await reloaded.promise;
      await flushPromises();
    });

    expect(awaitingResync).toBe(false);
    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'fresh replayed' },
    ]);
    const pendingPrompt = promptResult;
    if (!pendingPrompt) throw new Error('prompt was not started');
    await expect(pendingPrompt).resolves.toEqual({
      stopReason: 'cancelled',
    });
  });

  it('reloads the session snapshot after ring-evicted resync', async () => {
    const reloaded = createDeferred<void>();
    const firstSession = createMockSession({
      sessionId: 'session-ring-evicted',
      lastEventId: 10,
      events: async function* ringEvictedEvents() {
        yield {
          v: 1,
          type: 'state_resync_required',
          data: {
            reason: 'ring_evicted',
            lastDeliveredId: 10,
            earliestAvailableId: 12,
          },
        };
      },
    });
    const reloadedSession = createMockSession({
      sessionId: 'session-ring-evicted',
      replaySnapshot: {
        compactedReplay: [
          {
            id: 12,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'loaded history' },
              },
            },
          },
        ],
        liveJournal: [],
      },
      events: async function* reloadedIdleEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        reloaded.resolve();
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
        yield* [];
      },
    });
    sdkMocks.sessions.push(firstSession, reloadedSession);

    let blocks: readonly DaemonTranscriptBlock[] = [];
    let awaitingResync = false;
    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      awaitingResync = useDaemonTranscriptState().awaitingResync;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await reloaded.promise;
      await flushPromises();
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledWith(
      expect.anything(),
      'session-ring-evicted',
      { workspaceCwd: '/mock-workspace', timeoutMs: 70_000 },
      expect.any(String),
    );
    expect(awaitingResync).toBe(false);
    expect(blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'assistant',
          text: 'loaded history',
        }),
      ]),
    );
    expect(blocks).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'error',
          text: expect.stringContaining('State resync required'),
        }),
      ]),
    );
  });

  it('settles active prompts from replay snapshot after ring eviction', async () => {
    const ringEvicted = createDeferred<void>();
    const reloaded = createDeferred<void>();
    const firstSession = createMockSession({
      sessionId: 'session-ring-active-prompt',
      lastEventId: 10,
      submitPrompt: vi.fn(async () => ({
        promptId: 'prompt-1',
        lastEventId: 10,
      })),
      events: async function* ringEvictedEvents() {
        await ringEvicted.promise;
        yield {
          v: 1,
          type: 'state_resync_required',
          data: {
            reason: 'ring_evicted',
            lastDeliveredId: 10,
            earliestAvailableId: 12,
          },
        };
      },
    });
    const reloadedSession = createMockSession({
      sessionId: 'session-ring-active-prompt',
      replaySnapshot: {
        compactedReplay: [
          {
            id: 12,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'replayed answer' },
              },
            },
          },
          {
            id: 13,
            v: 1,
            type: 'turn_complete',
            data: { promptId: 'prompt-1', stopReason: 'end_turn' },
          },
        ],
        liveJournal: [],
      },
      events: async function* reloadedIdleEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        reloaded.resolve();
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
        yield* [];
      },
    });
    sdkMocks.sessions.push(firstSession, reloadedSession);

    let actions: DaemonUiSessionActions | undefined;
    let streamingState: ReturnType<typeof useDaemonStreamingState> = 'idle';
    let blocks: readonly DaemonTranscriptBlock[] = [];
    function Harness() {
      actions = useDaemonActions();
      streamingState = useDaemonStreamingState();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    const providerActions = requireActions(actions);

    let promptResult: Promise<unknown> | undefined;
    await act(async () => {
      promptResult = providerActions.sendPrompt('ring prompt');
      await flushPromises();
    });
    expect(streamingState).toBe('waiting');

    await act(async () => {
      ringEvicted.resolve();
      await reloaded.promise;
      await flushPromises();
    });

    const pendingPrompt = promptResult;
    if (!pendingPrompt) throw new Error('prompt was not started');
    await act(async () => {
      await expect(pendingPrompt).resolves.toEqual({
        stopReason: 'end_turn',
      });
    });
    expect(streamingState).toBe('idle');
    expect(blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'assistant',
          text: 'replayed answer',
          streaming: false,
        }),
      ]),
    );
  });

  it('rejects active prompts from replay turn_error after ring eviction', async () => {
    const ringEvicted = createDeferred<void>();
    const reloaded = createDeferred<void>();
    const firstSession = createMockSession({
      sessionId: 'session-ring-active-error',
      lastEventId: 10,
      submitPrompt: vi.fn(async () => ({
        promptId: 'prompt-1',
        lastEventId: 10,
      })),
      events: async function* ringEvictedEvents() {
        await ringEvicted.promise;
        yield {
          v: 1,
          type: 'state_resync_required',
          data: {
            reason: 'ring_evicted',
            lastDeliveredId: 10,
            earliestAvailableId: 12,
          },
        };
      },
    });
    const reloadedSession = createMockSession({
      sessionId: 'session-ring-active-error',
      replaySnapshot: {
        compactedReplay: [
          {
            id: 12,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'partial error replay' },
              },
            },
          },
          {
            id: 13,
            v: 1,
            type: 'turn_error',
            data: {
              promptId: 'prompt-1',
              message: 'model overloaded',
              code: 'overloaded',
            },
          },
        ],
        liveJournal: [],
      },
      events: async function* reloadedIdleEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        reloaded.resolve();
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
        yield* [];
      },
    });
    sdkMocks.sessions.push(firstSession, reloadedSession);

    let actions: DaemonUiSessionActions | undefined;
    let streamingState: ReturnType<typeof useDaemonStreamingState> = 'idle';
    let blocks: readonly DaemonTranscriptBlock[] = [];
    function Harness() {
      actions = useDaemonActions();
      streamingState = useDaemonStreamingState();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    const providerActions = requireActions(actions);

    let promptResult: Promise<unknown> | undefined;
    let promptError: Promise<unknown> | undefined;
    await act(async () => {
      promptResult = providerActions.sendPrompt('ring prompt');
      promptError = promptResult.catch((error: unknown) => error);
      await flushPromises();
    });
    expect(streamingState).toBe('waiting');

    await act(async () => {
      ringEvicted.resolve();
      await reloaded.promise;
      await flushPromises();
    });

    const pendingPrompt = promptResult;
    const observedPromptError = promptError;
    if (!pendingPrompt) throw new Error('prompt was not started');
    if (!observedPromptError) throw new Error('prompt was not observed');
    await act(async () => {
      await expect(observedPromptError).resolves.toMatchObject({
        message: 'model overloaded',
      });
    });
    expect(streamingState).toBe('idle');
    expect(blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'assistant',
          text: 'partial error replay',
          streaming: false,
        }),
        expect.objectContaining({
          kind: 'error',
          text: 'model overloaded',
          code: 'overloaded',
          promptId: 'prompt-1',
          source: 'turn_error',
        }),
      ]),
    );
  });

  it('does not settle unaccepted prompts from historical replay turns', async () => {
    const accepted = createDeferred<NonBlockingPromptAccepted>();
    const ringEvicted = createDeferred<void>();
    const reloaded = createDeferred<void>();
    const realTurnComplete = createDeferred<void>();
    const firstSession = createMockSession({
      sessionId: 'session-ring-unaccepted-prompt',
      lastEventId: 10,
      submitPrompt: vi.fn(() => accepted.promise),
      events: async function* ringEvictedEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        await ringEvicted.promise;
        yield {
          v: 1,
          type: 'state_resync_required',
          data: {
            reason: 'ring_evicted',
            lastDeliveredId: 10,
            earliestAvailableId: 12,
          },
        };
        await untilAborted(opts.signal);
      },
    });
    const reloadedSession = createMockSession({
      sessionId: 'session-ring-unaccepted-prompt',
      replaySnapshot: {
        compactedReplay: [
          {
            id: 12,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'old replay answer' },
              },
            },
          },
          {
            id: 13,
            v: 1,
            type: 'turn_complete',
            data: { promptId: 'prompt-old', stopReason: 'end_turn' },
          },
        ],
        liveJournal: [],
      },
      events: async function* reloadedEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        reloaded.resolve();
        await Promise.race([
          realTurnComplete.promise,
          new Promise<void>((resolve) =>
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          ),
        ]);
        if (opts.signal?.aborted) return;
        yield {
          id: 14,
          v: 1,
          type: 'turn_complete',
          data: { promptId: 'prompt-new', stopReason: 'end_turn' },
        };
        await untilAborted(opts.signal);
      },
    });
    sdkMocks.sessions.push(firstSession, reloadedSession);

    let actions: DaemonUiSessionActions | undefined;
    let streamingState: ReturnType<typeof useDaemonStreamingState> = 'idle';
    function Harness() {
      actions = useDaemonActions();
      streamingState = useDaemonStreamingState();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    const providerActions = requireActions(actions);

    let promptResult: Promise<unknown> | undefined;
    await act(async () => {
      promptResult = providerActions.sendPrompt('ring prompt');
      await flushPromises();
    });
    expect(streamingState).toBe('waiting');

    await act(async () => {
      ringEvicted.resolve();
      await reloaded.promise;
      await flushPromises();
    });
    expect(streamingState).toBe('responding');

    const pendingPrompt = promptResult;
    if (!pendingPrompt) throw new Error('prompt was not started');
    await act(async () => {
      accepted.resolve({ promptId: 'prompt-new', lastEventId: 10 });
      await flushPromises();
      realTurnComplete.resolve();
      await expect(pendingPrompt).resolves.toEqual({
        stopReason: 'end_turn',
      });
    });
    expect(streamingState).toBe('idle');
  });

  it.each(['ring_evicted', 'epoch_reset'])(
    'keeps visible messages during %s recovery and rebuilds from replay',
    async (reason) => {
      const gap = createDeferred<void>();
      const loadStarted = createDeferred<void>();
      const allowLoad = createDeferred<void>();
      const reloaded = createDeferred<void>();
      const firstSession = createMockSession({
        sessionId: 'session-own-user-replay',
        lastEventId: 10,
        replaySnapshot: {
          compactedReplay: [
            {
              id: 9,
              v: 1,
              type: 'session_update',
              data: {
                update: {
                  sessionUpdate: 'user_message_chunk',
                  content: { type: 'text', text: 'message before recovery' },
                },
              },
            },
          ],
          liveJournal: [],
        },
        events: async function* resyncEvents() {
          await gap.promise;
          yield {
            v: 1,
            type: 'state_resync_required',
            data: {
              reason,
              lastDeliveredId: 10,
              earliestAvailableId: 12,
            },
          };
        },
      });
      const reloadedSession = createMockSession({
        sessionId: 'session-own-user-replay',
        clientId: 'client-1',
        replaySnapshot: {
          compactedReplay: [
            {
              id: 12,
              v: 1,
              type: 'session_update',
              originatorClientId: 'client-1',
              data: {
                update: {
                  sessionUpdate: 'user_message_chunk',
                  content: { type: 'text', text: 'own replayed prompt' },
                },
              },
            },
          ],
          liveJournal: [],
        },
        events: async function* reloadedIdleEvents(
          opts: { signal?: AbortSignal } = {},
        ) {
          reloaded.resolve();
          await new Promise<void>((resolve) => {
            if (opts.signal?.aborted) {
              resolve();
              return;
            }
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
          yield* [];
        },
      });
      sdkMocks.sessions.push(firstSession);

      let blocks: readonly DaemonTranscriptBlock[] = [];
      function Harness() {
        blocks = useDaemonTranscriptBlocks();
        return null;
      }

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        suppressOwnUserEcho: true,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      });
      sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(async () => {
        loadStarted.resolve();
        await allowLoad.promise;
        return reloadedSession;
      });
      await act(async () => {
        gap.resolve();
        await loadStarted.promise;
      });
      try {
        expect(blocks).toEqual([
          expect.objectContaining({
            kind: 'user',
            text: 'message before recovery',
          }),
        ]);
      } finally {
        allowLoad.resolve();
      }
      await act(async () => {
        await reloaded.promise;
        await flushPromises();
      });

      expect(blocks).toEqual([
        expect.objectContaining({
          kind: 'user',
          text: 'own replayed prompt',
        }),
      ]);
    },
  );

  it('skips malformed replay events without dropping later replay history', async () => {
    const reloaded = createDeferred<void>();
    const malformedReplayEvent = {
      id: 12,
      v: 1,
      type: 'session_update',
    } as DaemonEvent;
    Object.defineProperty(malformedReplayEvent, 'data', {
      get() {
        throw new Error('bad replay payload');
      },
    });

    const firstSession = createMockSession({
      sessionId: 'session-bad-replay',
      lastEventId: 10,
      events: async function* ringEvictedEvents() {
        yield {
          v: 1,
          type: 'state_resync_required',
          data: {
            reason: 'ring_evicted',
            lastDeliveredId: 10,
            earliestAvailableId: 12,
          },
        };
      },
    });
    const reloadedSession = createMockSession({
      sessionId: 'session-bad-replay',
      replaySnapshot: {
        compactedReplay: [
          malformedReplayEvent,
          {
            id: 13,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'after malformed replay' },
              },
            },
          },
        ],
        liveJournal: [],
      },
      events: async function* reloadedIdleEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        reloaded.resolve();
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
        yield* [];
      },
    });
    sdkMocks.sessions.push(firstSession, reloadedSession);

    let blocks: readonly DaemonTranscriptBlock[] = [];
    let notices: readonly DaemonSessionNotice[] = [];
    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      notices = useDaemonSessionNotices().notices;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await reloaded.promise;
      await flushPromises();
    });

    expect(blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'assistant',
          text: 'after malformed replay',
        }),
      ]),
    );
    expect(blocks.some((block) => block.kind === 'error')).toBe(false);
    expect(notices).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          category: 'protocol',
          operation: 'normalize_event',
          code: 'daemon.replay_event_malformed',
          message: 'Skipped malformed replay event',
        }),
      ]),
    );
  });

  it('retries when ring-evicted reload fails once', async () => {
    const reloaded = createDeferred<void>();
    const firstSession = createMockSession({
      sessionId: 'session-ring-retry',
      lastEventId: 10,
      events: async function* ringEvictedEvents() {
        yield {
          v: 1,
          type: 'state_resync_required',
          data: {
            reason: 'ring_evicted',
            lastDeliveredId: 10,
            earliestAvailableId: 12,
          },
        };
      },
    });
    const reloadedSession = createMockSession({
      sessionId: 'session-ring-retry',
      replaySnapshot: {
        compactedReplay: [
          {
            id: 12,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'history after retry' },
              },
            },
          },
        ],
        liveJournal: [],
      },
      events: async function* reloadedIdleEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        reloaded.resolve();
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
        yield* [];
      },
    });
    sdkMocks.sessions.push(firstSession, reloadedSession);
    sdkMocks.MockDaemonSessionClient.load
      .mockRejectedValueOnce(new Error('temporary load failure'))
      .mockImplementation(
        async (client: unknown, _sessionId: string): Promise<MockSession> => {
          const session = sdkMocks.sessions.shift();
          if (!session) throw new Error('No mock daemon session queued');
          session.client = client as MockClient;
          return session;
        },
      );

    let blocks: readonly DaemonTranscriptBlock[] = [];
    let awaitingResync = false;
    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      awaitingResync = useDaemonTranscriptState().awaitingResync;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await reloaded.promise;
      await flushPromises();
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(3);
    expect(awaitingResync).toBe(false);
    expect(blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'assistant',
          text: 'history after retry',
        }),
      ]),
    );
  });

  it('accepts live events after ring-evicted reload reconnects', async () => {
    const reattachDelivered = createDeferred<void>();
    const firstSession = createMockSession({
      sessionId: 'session-reattach',
      lastEventId: 10,
      events: async function* ringEvictedThenReload() {
        yield {
          v: 1,
          type: 'state_resync_required',
          data: {
            reason: 'ring_evicted',
            lastDeliveredId: 10,
            earliestAvailableId: 12,
          },
        };
      },
    });
    const secondSession = createMockSession({
      sessionId: 'session-reattach',
      lastEventId: 10,
      events: async function* reattachedLive(
        opts: { signal?: AbortSignal } = {},
      ) {
        yield {
          id: 12,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'after reattach' },
            },
          },
        };
        reattachDelivered.resolve();
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
      },
    });
    sdkMocks.sessions.push(firstSession, secondSession);

    let blocks: readonly DaemonTranscriptBlock[] = [];
    let awaitingResync = false;
    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      awaitingResync = useDaemonTranscriptState().awaitingResync;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await reattachDelivered.promise;
      await flushPromises();
      await flushTranscriptDispatch();
    });
    expect(blocks).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'error',
          text: expect.stringContaining('State resync required'),
        }),
      ]),
    );

    expect(awaitingResync).toBe(false);
    expect(blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'assistant',
          text: 'after reattach',
        }),
      ]),
    );
  });

  it('preserves session and uses delta resume after a retriable SSE error', async () => {
    const resumeDelivered = createDeferred<void>();
    let callCount = 0;
    const events = vi.fn(async function* retriableEvents(
      opts: { signal?: AbortSignal } = {},
    ) {
      callCount += 1;
      if (callCount === 1) {
        yield {
          id: 5,
          v: 1 as const,
          type: 'session_update' as const,
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'before error' },
            },
          },
        } satisfies DaemonEvent;
        throw new Error('network timeout');
      }
      // Second call: delta resume succeeds with new content
      yield {
        id: 6,
        v: 1 as const,
        type: 'session_update' as const,
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: ' after resume' },
          },
        },
      } satisfies DaemonEvent;
      resumeDelivered.resolve();
      await new Promise<void>((resolve) => {
        if (opts.signal?.aborted) {
          resolve();
          return;
        }
        opts.signal?.addEventListener('abort', () => resolve(), {
          once: true,
        });
      });
    });
    const session = createMockSession({ events });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await resumeDelivered.promise;
      await flushPromises();
      await flushTranscriptDispatch();
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
    // events() was called twice: first threw, second succeeded
    expect(events).toHaveBeenCalledTimes(2);
    // Transcript preserved content from before the error and appended delta
    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'before error after resume' },
    ]);
  });

  it('clears an existing error during autoReconnect backoff', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: ['client_heartbeat'],
      modelServices: [],
      workspaceCwd: '/mock-workspace',
    });
    let callCount = 0;
    const firstAttempt = createDeferred<void>();
    const secondAttempt = createDeferred<void>();
    const events = vi.fn(async function* retriableEvents(
      opts: { signal?: AbortSignal } = {},
    ) {
      callCount += 1;
      if (callCount === 1) {
        await firstAttempt.promise;
        throw new Error('network timeout');
      }
      await secondAttempt.promise;
      if (opts.signal?.aborted) return;
      yield* [];
    });
    const laterHeartbeat = createDeferred<void>();
    const heartbeat = vi
      .fn()
      .mockRejectedValueOnce(new Error('heartbeat lost'))
      .mockImplementation(async () => {
        await laterHeartbeat.promise;
        return { ok: true };
      });
    const session = createMockSession({ events, heartbeat });
    sdkMocks.sessions.push(session);
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
      heartbeatIntervalMs: 1,
      heartbeatFailureThreshold: 1,
    });
    await vi.waitFor(() => expect(connection?.error).toBe('heartbeat lost'));

    firstAttempt.resolve();
    await vi.waitFor(() => expect(events).toHaveBeenCalledTimes(2));

    expect(connection?.error).toBeUndefined();

    secondAttempt.resolve();
    laterHeartbeat.resolve();
  });

  it('routes session_died errors to notices, not transcript', async () => {
    const session = createMockSession({
      events: async function* sessionDiedEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        yield {
          id: 11,
          v: 1,
          type: 'session_died',
          data: {
            message: 'Session terminated unexpectedly',
          },
        };
        if (opts.signal?.aborted) return;
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let notices: readonly DaemonSessionNotice[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      notices = useDaemonSessionNotices().notices;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    // session_died should be a notice, not a transcript error block
    expect(blocks.some((b) => b.kind === 'error')).toBe(false);
    expect(notices).toMatchObject([
      {
        category: 'connection',
        code: 'daemon.session_died',
      },
    ]);
  });

  it('deduplicates live and snapshot recording degradation notices', async () => {
    const session = createMockSession({
      events: async function* recordingDegradedEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        yield {
          id: 12,
          v: 1,
          type: 'session_recording_degraded',
          data: { sessionId: 'recording-session', reason: 'write_failed' },
        };
        yield {
          id: 13,
          v: 1,
          type: 'session_snapshot',
          data: {
            sessionId: 'recording-session',
            recordingDegraded: true,
          },
        };
        if (opts.signal?.aborted) return;
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let notices: readonly DaemonSessionNotice[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      notices = useDaemonSessionNotices().notices;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(blocks.some((block) => block.kind === 'error')).toBe(false);
    expect(notices).toEqual([
      expect.objectContaining({
        id: 'daemon.session_recording_degraded:recording-session',
        severity: 'warning',
        category: 'system',
        operation: 'record_session',
        code: 'daemon.session_recording_degraded',
        recoverable: true,
      }),
    ]);
  });

  it('clears a degraded notice after an authoritative healthy snapshot', async () => {
    const session = createMockSession({
      events: async function* recordingRecoveredEvents() {
        yield {
          id: 14,
          v: 1,
          type: 'session_recording_degraded',
          data: { sessionId: 'recording-session', reason: 'write_failed' },
        };
        yield {
          id: 15,
          v: 1,
          type: 'session_snapshot',
          data: {
            sessionId: 'recording-session',
            recordingDegraded: false,
          },
        };
      },
    });
    sdkMocks.sessions.push(session);
    let notices: readonly DaemonSessionNotice[] = [];

    function Harness() {
      notices = useDaemonSessionNotices().notices;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(notices).toEqual([]);
  });

  it('allows a later degraded snapshot to restore a dismissed notice', async () => {
    const releaseSnapshot = createDeferred<void>();
    const session = createMockSession({
      events: async function* recordingDegradedThenSnapshot() {
        yield {
          id: 14,
          v: 1,
          type: 'session_recording_degraded',
          data: { sessionId: 'recording-session', reason: 'write_failed' },
        };
        await releaseSnapshot.promise;
        yield {
          id: 15,
          v: 1,
          type: 'session_snapshot',
          data: {
            sessionId: 'recording-session',
            recordingDegraded: true,
          },
        };
      },
    });
    sdkMocks.sessions.push(session);
    let notices: readonly DaemonSessionNotice[] = [];
    let dismissNotice: ((id: string) => void) | undefined;

    function Harness() {
      const noticeState = useDaemonSessionNotices();
      notices = noticeState.notices;
      dismissNotice = noticeState.dismissNotice;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await vi.waitFor(() => expect(notices).toHaveLength(1));

    act(() => {
      dismissNotice?.('daemon.session_recording_degraded:recording-session');
    });
    expect(notices).toHaveLength(0);

    await act(async () => {
      releaseSnapshot.resolve();
      await flushPromises();
    });
    await vi.waitFor(() => expect(notices).toHaveLength(1));
    expect(notices[0]).toMatchObject({
      id: 'daemon.session_recording_degraded:recording-session',
      code: 'daemon.session_recording_degraded',
    });
  });

  it('keeps a stopped workspace session selected until an explicit resume', async () => {
    sdkMocks.sessions.push(
      createMockSession({
        async *events() {
          yield {
            id: 1,
            v: 1,
            type: 'session_closed',
            data: {
              reason: 'client_close',
              cause: 'workspace_runtime_stop',
              persistenceUnconfirmed: true,
            },
          };
        },
      }),
    );
    let connection: DaemonConnectionState | undefined;
    let actions: DaemonSessionActions | undefined;
    function Harness() {
      connection = useDaemonConnection();
      actions = useDaemonActions();
      return null;
    }
    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: true,
      reconnectDelayMs: 1,
    });
    await act(async () => {
      await flushPromises();
      await wait(50);
    });
    expect(connection).toMatchObject({
      status: 'disconnected',
      sessionId: 'session-1',
      runtimeStopped: true,
      runtimeStopPersistenceUnconfirmed: true,
    });
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
    await act(async () => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          sessionId="session-1"
          autoConnect
          autoReconnect
          token="refreshed-token"
        >
          <Harness />
        </DaemonSessionProvider>,
      );
      await flushPromises();
    });
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
    expect(connection?.runtimeStopped).toBe(true);
    sdkMocks.sessions.push(createMockSession());
    let loading!: Promise<void>;
    await act(async () => {
      loading = requireActions(actions).loadSession('session-1');
      await flushPromises();
    });
    await loading;
    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'session-1',
      runtimeStopped: false,
    });
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(2);
  });

  it('stops reconnect loop on session_closed (user deleted session) even when autoReconnect is true', async () => {
    // When the user deletes a running session, the server publishes
    // session_closed on SSE. The provider must NOT auto-reconnect and
    // create a new session — that would undo the user's delete action.
    sdkMocks.workspaceProviders.mockResolvedValue(
      workspaceProvidersWithReasoningPreview(),
    );
    const session = createMockSession({
      context: vi.fn(async () => sessionContextWithModels('session-1')),
      events: async function* sessionClosedEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        yield {
          id: 1,
          v: 1,
          type: 'session_closed',
          data: { reason: 'client_close' },
        };
        if (opts.signal?.aborted) return;
      },
    });
    sdkMocks.sessions.push(session);

    let connection: DaemonConnectionState | undefined;
    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });

    await act(async () => {
      await flushPromises();
    });
    // Give any potential reconnect timer a window to fire and
    // React state updates to flush.
    await act(async () => {
      await wait(100);
      await flushPromises();
    });
    await act(async () => {
      await flushPromises();
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
    // Connection should be disconnected with no sessionId.
    expect(connection?.status).toBe('disconnected');
    expect(connection?.sessionId).toBeUndefined();
    expect(connection?.context).toBeUndefined();
    expect(connection?.reasoning).toBeUndefined();
    // The close must re-project models from the retained provider snapshot:
    // the attached context's models carry no reasoningPreview, so keeping
    // them would drop the welcome preview.
    expect(connection?.models?.[0]?.reasoningPreview).toEqual({
      enabled: true,
      effort: 'xhigh',
      efforts: ['low', 'medium', 'xhigh'],
      defaultEffort: 'xhigh',
    });
  });

  it('aborts in-flight prompt when session_closed arrives mid-stream', async () => {
    // Exercises the most complex new code path: session_closed with
    // reason 'client_close' arriving while a prompt is actively streaming.
    // Verifies the abort path fires, the prompt rejects, and no
    // auto-recreate happens.
    const promptBlocked = createDeferred<void>();
    const session = createMockSession({
      submitPrompt: vi.fn(
        (_req: unknown, signal?: AbortSignal) =>
          new Promise<NonBlockingPromptAccepted>((_resolve, reject) => {
            signal?.addEventListener(
              'abort',
              () => reject(createAbortError()),
              {
                once: true,
              },
            );
            promptBlocked.resolve();
          }),
      ),
      events: async function* midStreamCloseEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        // Wait for the prompt to start, then yield session_closed
        await promptBlocked.promise;
        yield {
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              _meta: {
                goalState: {
                  v: 2,
                  activity: 'running',
                  goal: {
                    goalId: 'goal-before-close',
                    revision: 1,
                    objective: 'must disappear',
                    status: 'active',
                    evidenceCursor: { recordId: 'goal-record' },
                    turnCount: 0,
                    activeTimeMs: 0,
                    createdAt: 1,
                    updatedAt: 1,
                  },
                },
              },
            },
          },
        };
        yield {
          id: 2,
          v: 1,
          type: 'session_closed',
          data: { reason: 'client_close' },
        };
        if (opts.signal?.aborted) return;
      },
    });
    sdkMocks.sessions.push(session);

    let actions: DaemonUiSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;
    let promptStatus: string | undefined;
    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      promptStatus = useDaemonPromptStatus();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    const providerActions = requireActions(actions);

    // Fire a prompt — it will block until abort
    let promptResult: Promise<unknown> | undefined;
    await act(async () => {
      promptResult = providerActions.sendPrompt('long task');
      await flushPromises();
    });

    // Wait for the session_closed event to arrive and be processed
    await act(async () => {
      await flushPromises();
    });
    await act(async () => {
      await wait(100);
      await flushPromises();
    });

    // The prompt should have been aborted
    await expect(promptResult).resolves.toEqual({ stopReason: 'cancelled' });
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
    expect(connection?.status).toBe('disconnected');
    expect(connection?.sessionId).toBeUndefined();
    expect(connection?.goalState).toBeUndefined();
    // Teardown set promptStatus to 'idle' — without the explicit
    // setPromptStatus('idle') in the userDeletedSession block, this
    // would remain 'waiting' (sendPrompt's own handler is blocked
    // because sessionRef.current was cleared before the catch runs).
    expect(promptStatus).toBe('idle');
  });

  it('reloads after epoch reset instead of consuming same-stream session_closed', async () => {
    const epochResetDelivered = createDeferred<void>();
    const reloaded = createDeferred<void>();
    const session = createMockSession({
      sessionId: 'session-epoch-closed-tail',
      events: async function* epochResetThenClose() {
        epochResetDelivered.resolve();
        yield {
          v: 1,
          type: 'state_resync_required',
          data: {
            reason: 'epoch_reset',
            lastDeliveredId: 50,
            earliestAvailableId: 1,
          },
        };
        yield {
          id: 1,
          v: 1,
          type: 'session_closed',
          data: { reason: 'client_close' },
        };
      },
    });
    const reloadedSession = createMockSession({
      sessionId: 'session-epoch-closed-tail',
      events: createPendingEvents(reloaded),
    });
    sdkMocks.sessions.push(session, reloadedSession);

    let connection: DaemonConnectionState | undefined;
    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: true,
      subagentTranscriptMode: 'summary',
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });

    await act(async () => {
      await epochResetDelivered.promise;
      await reloaded.promise;
      await flushPromises();
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(2);
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledWith(
      expect.anything(),
      'session-epoch-closed-tail',
      {
        workspaceCwd: '/mock-workspace',
        timeoutMs: 70_000,
        liveReplayMode: 'summary',
        compactedReplayMode: 'summary',
      },
      expect.any(String),
    );
    expect(connection?.status).toBe('connected');
    expect(connection?.sessionId).toBe('session-epoch-closed-tail');
  });

  it.each(['idle_timeout', 'last_client_detached'] as const)(
    'does NOT stop reconnect on session_closed with reason "%s"',
    async (reason) => {
      let subscriptions = 0;
      // session_closed with idle_timeout or last_client_detached should
      // NOT prevent reconnection — these are server-initiated closes,
      // not user deletions. The provider should preserve the session
      // handle and attempt to resume on the next iteration.
      const session = createMockSession({
        events: async function* nonClientCloseEvents(
          opts: { signal?: AbortSignal } = {},
        ) {
          if (subscriptions++ > 0) {
            await untilAborted(opts.signal);
            return;
          }
          yield {
            id: 1,
            v: 1,
            type: 'session_closed',
            data: { reason },
          };
        },
      });
      sdkMocks.sessions.push(session);

      let connection: DaemonConnectionState | undefined;
      function Harness() {
        connection = useDaemonConnection();
        return null;
      }

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        autoReconnect: true,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      });

      await act(async () => {
        await flushPromises();
      });
      await act(async () => {
        // A failed reconnect must reject inside act, before the test runner
        // times out and leaves an open act scope for the remaining cases.
        await vi.waitFor(() => expect(subscriptions).toBeGreaterThan(1), {
          timeout: 5_000,
        });
        await flushPromises();
      });

      // Connection should still have the original sessionId — the
      // provider did NOT exit the loop, it preserved the session
      // for delta resume.
      expect(connection?.sessionId).toBe('session-1');
    },
  );

  it('does NOT stop reconnect on session_closed without reason field', async () => {
    // Defensive: if the server sends session_closed without a reason
    // field (older daemon versions), treat it as non-client_close and
    // let the normal reconnect path handle it.
    let subscriptions = 0;
    const session = createMockSession({
      events: async function* noReasonEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        if (subscriptions++ > 0) {
          await untilAborted(opts.signal);
          return;
        }
        yield {
          id: 1,
          v: 1,
          type: 'session_closed',
          data: {},
        };
      },
    });
    sdkMocks.sessions.push(session);

    let connection: DaemonConnectionState | undefined;
    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });

    await act(async () => {
      await flushPromises();
    });
    await act(async () => {
      await vi.waitFor(() => expect(subscriptions).toBeGreaterThan(1), {
        timeout: 5_000,
      });
      await flushPromises();
    });

    // Session preserved — not treated as user deletion.
    expect(connection?.sessionId).toBe('session-1');
  });

  it('routes stream_error to notices with connection category', async () => {
    const session = createMockSession({
      events: async function* streamErrorEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        yield {
          id: 11,
          v: 1,
          type: 'stream_error',
          data: {
            message: 'Upstream provider disconnected',
          },
        };
        if (opts.signal?.aborted) return;
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let notices: readonly DaemonSessionNotice[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      notices = useDaemonSessionNotices().notices;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(blocks.some((b) => b.kind === 'error')).toBe(false);
    expect(notices).toMatchObject([
      {
        category: 'connection',
        code: 'daemon.stream_error',
      },
    ]);
  });

  it('routes model_switch_failed to notices with user_action category', async () => {
    const session = createMockSession({
      events: async function* modelSwitchFailedEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        yield {
          id: 11,
          v: 1,
          type: 'model_switch_failed',
          data: {
            message: 'Model not found',
          },
        };
        if (opts.signal?.aborted) return;
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let notices: readonly DaemonSessionNotice[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      notices = useDaemonSessionNotices().notices;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(blocks.some((b) => b.kind === 'error')).toBe(false);
    expect(notices).toMatchObject([
      {
        category: 'user_action',
        operation: 'switch_model',
        code: 'daemon.switch_model.failed',
      },
    ]);
  });

  it('keeps turn_error in transcript instead of routing to notices', async () => {
    const session = createMockSession({
      events: async function* turnErrorEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        yield {
          id: 11,
          v: 1,
          type: 'turn_error',
          data: {
            promptId: 'prompt-1',
            message: 'API rate limit exceeded',
          },
        };
        if (opts.signal?.aborted) return;
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let notices: readonly DaemonSessionNotice[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      notices = useDaemonSessionNotices().notices;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    // turn_error should stay in transcript as an error block
    expect(blocks).toMatchObject([
      {
        kind: 'error',
        text: 'API rate limit exceeded',
        source: 'turn_error',
      },
    ]);
    // Should not create a notice
    expect(notices).toEqual([]);
  });

  it('routes client_evicted to notices with connection category', async () => {
    const session = createMockSession({
      events: async function* clientEvictedEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        yield {
          id: 11,
          v: 1,
          type: 'client_evicted',
          data: {
            reason: 'Another client connected',
          },
        };
        if (opts.signal?.aborted) return;
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let notices: readonly DaemonSessionNotice[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      notices = useDaemonSessionNotices().notices;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(blocks.some((b) => b.kind === 'error')).toBe(false);
    expect(notices).toMatchObject([
      {
        category: 'connection',
        code: 'daemon.client_evicted',
      },
    ]);
  });

  it('keeps history pagination disabled when the server does not advertise it', async () => {
    const session = createMockSession({
      sessionId: 'session-history-unsupported',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [
          {
            id: 1,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'complete history' },
                _meta: { 'qwen.session.recordId': 'record-1' },
              },
            },
          },
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;

    function Harness() {
      history = useDaemonTranscriptHistory();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledWith(
      expect.anything(),
      session.sessionId,
      { workspaceCwd: '/mock-workspace', timeoutMs: 70_000 },
      expect.any(String),
    );
    expect(history?.hasMore).toBe(false);
    await act(async () => history?.loadMore());
    expect(sdkMocks.getSessionTranscriptPage).not.toHaveBeenCalled();
  });

  it('prepends an older transcript page from the first replay record', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const replayEvent = (
      id: number,
      text: string,
      recordId?: string,
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text },
          ...(recordId ? { _meta: { 'qwen.session.recordId': recordId } } : {}),
        },
      },
    });
    const session = createMockSession({
      sessionId: 'session-history-page',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [replayEvent(2, 'recent prompt', 'record-2')],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: [replayEvent(1, 'older prompt')],
      hasMore: false,
    });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      history = useDaemonTranscriptHistory();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
    });
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledWith(
      expect.anything(),
      session.sessionId,
      {
        workspaceCwd: '/mock-workspace',
        historyPageSize: 25,
        timeoutMs: 70_000,
      },
      expect.any(String),
    );
    expect(history?.hasMore).toBe(true);
    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });

    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledWith(
      session.sessionId,
      {
        beforeRecordId: 'record-2',
        limit: 25,
        clientId: session.clientId,
      },
    );
    expect(
      blocks.map((block) => ('text' in block ? block.text : undefined)),
    ).toEqual(['older prompt', 'recent prompt']);
    expect(history?.hasMore).toBe(false);
  });

  it('counts prepended history pages against the retention byte estimate', async () => {
    // Pagination prepends blocks carrying raw tool payloads; the running
    // retained-bytes estimate must grow with them or later live growth trims
    // against an undercounted counter and exceeds the retention budget.
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const replayEvent = (
      id: number,
      text: string,
      recordId: string,
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text },
          _meta: { 'qwen.session.recordId': recordId },
        },
      },
    });
    const toolEvent = (
      id: number,
      toolCallId: string,
      recordId: string,
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId,
          title: `Tool ${toolCallId}`,
          status: 'completed',
          rawInput: { payload: 'P'.repeat(100_000) },
          _meta: {
            'qwen.session.recordId': recordId,
            qwenTranscript: { sourceRecordIds: [recordId] },
          },
        },
      },
    });
    const session = createMockSession({
      sessionId: 'session-history-bytes',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [replayEvent(2, 'recent prompt', 'record-2')],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: [
        toolEvent(0, 'tool-older-0', 'record-0'),
        toolEvent(1, 'tool-older-1', 'record-1'),
      ],
      hasMore: false,
    });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let retainedBytes = 0;

    function Harness() {
      history = useDaemonTranscriptHistory();
      blocks = useDaemonTranscriptBlocks();
      retainedBytes = useDaemonTranscriptState().retainedBytes;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
    });
    const retainedBefore = retainedBytes;
    expect(retainedBefore).toBeGreaterThan(0);

    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });

    expect(blocks).toHaveLength(3);
    const expected = blocks.reduce(
      (total, block) => total + estimateDaemonTranscriptBlockBytes(block),
      0,
    );
    expect(retainedBytes).toBeGreaterThan(retainedBefore);
    expect(retainedBytes).toBe(expected);
  });

  it('rejects a history page that would overflow the retention byte budget', async () => {
    // Pagination admission must be byte-budget-aware, not just block-count
    // aware: merging a page that pushes the retained estimate over the
    // budget leaves it over budget while the session is idle, and the next
    // live trim evicts the freshly prepended oldest records, which the
    // exclusive pagination anchor can never re-fetch — a permanent silent
    // gap. The whole page is rejected atomically instead, mirroring the
    // block-cap rejection.
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const replayEvent = (
      id: number,
      text: string,
      recordId: string,
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text },
          _meta: { 'qwen.session.recordId': recordId },
        },
      },
    });
    // ~10 MB estimated per block; 14 of them cross the default 128 MiB
    // retention budget, so admitting the page would overflow it.
    const heavyToolEvent = (id: number, index: number): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: `tool-${index}`,
          title: `Tool ${index}`,
          status: 'completed',
          rawInput: { payload: `page-${index}-` + 'A'.repeat(5_000_000) },
          _meta: {
            'qwen.session.recordId': `record-${index}`,
            qwenTranscript: { sourceRecordIds: [`record-${index}`] },
          },
        },
      },
    });
    const session = createMockSession({
      sessionId: 'session-history-heavy-page',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [replayEvent(20, 'recent prompt', 'record-recent')],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: Array.from({ length: 14 }, (_, index) =>
        heavyToolEvent(index + 1, index),
      ),
      hasMore: true,
    });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let retainedBytes = 0;

    function Harness() {
      history = useDaemonTranscriptHistory();
      blocks = useDaemonTranscriptBlocks();
      retainedBytes = useDaemonTranscriptState().retainedBytes;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
    });
    const retainedBefore = retainedBytes;
    expect(retainedBefore).toBeGreaterThan(0);
    // The page alone (~140 MB estimated) exceeds the whole 128 MiB byte
    // budget, so it can never be admitted in any occupancy state — a
    // terminal pagination failure rather than a re-openable capacity latch
    // (which would re-offer the same doomed page on every trim and hide
    // everything older than it).
    await act(async () => {
      await expect(history?.loadMore()).rejects.toThrow(
        'Earlier history page exceeds the transcript retention window',
      );
      await flushPromises();
    });

    // Nothing from the page merges, the byte counter is untouched, and the
    // failure latches as a terminal pagination error.
    expect(blocks.filter((block) => block.kind === 'tool')).toHaveLength(0);
    expect(blocks).toHaveLength(1);
    expect(retainedBytes).toBe(retainedBefore);
    expect(history).toMatchObject({
      hasMore: false,
      loading: false,
      capacityReached: false,
      paginationError: true,
    });
  });

  it.each([true, false])(
    'merges cancellation markers in overlapping history pages (timed: %s)',
    async (timed) => {
      sdkMocks.capabilities.mockResolvedValue({
        workspaceCwd: '/mock-workspace',
        features: ['session_transcript_pagination'],
      });
      const cancelled = (promptId: string, recordId: string): DaemonEvent => ({
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '' },
            _meta: {
              'qwen.session.recordId': recordId,
              qwenTranscript: { sourceRecordIds: [recordId] },
              promptCancelled: {
                promptId,
                cancelledAt: 12000,
                elapsedMs: 11000,
              },
            },
          },
        },
      });
      const session = createMockSession({
        sessionId: 'session-cancellation-history-dedup',
        historyHasMore: true,
        replaySnapshot: {
          compactedReplay: [
            {
              v: 1,
              type: 'history_truncated',
              data: { recordId: 'newer-anchor', fullTranscriptAvailable: true },
            },
          ],
          liveJournal: [
            {
              v: 1,
              type: timed ? 'turn_complete' : 'prompt_cancelled',
              promptId: 'current-cancel',
              data: {
                promptId: 'current-cancel',
                stopReason: 'cancelled',
                ...(timed
                  ? {
                      promptCancelled: { cancelledAt: 12000, elapsedMs: 11000 },
                    }
                  : {}),
              },
            },
          ],
        },
      });
      sdkMocks.sessions.push(session);
      sdkMocks.getSessionTranscriptPage.mockResolvedValue({
        v: 1,
        sessionId: session.sessionId,
        events: [
          cancelled('older-cancel', 'older-record'),
          cancelled('current-cancel', 'current-record'),
        ],
        hasMore: false,
      });
      let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
      let blocks: readonly DaemonTranscriptBlock[] = [];
      let retainedBytes = 0;
      function Harness() {
        history = useDaemonTranscriptHistory();
        blocks = useDaemonTranscriptBlocks();
        retainedBytes = useDaemonTranscriptState().retainedBytes;
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        historyPageSize: 25,
      });
      const live = blocks.find((block) => block.kind === 'prompt_cancelled');
      expect(live).toMatchObject({
        promptId: 'current-cancel',
        ...(timed ? { elapsedMs: 11000 } : {}),
      });
      if (!timed) expect(live).not.toHaveProperty('elapsedMs');
      await act(async () => {
        await history?.loadMore();
        await flushPromises();
      });
      const cancellations = blocks.filter(
        (block) => block.kind === 'prompt_cancelled',
      );
      expect(cancellations.map((block) => block.promptId)).toEqual([
        'older-cancel',
        'current-cancel',
      ]);
      expect(cancellations[1]).toMatchObject({
        id: live?.id,
        elapsedMs: 11000,
        serverTimestamp: 12000,
        sourceRecordIds: ['current-record'],
      });
      expect(retainedBytes).toBe(
        blocks.reduce(
          (total, block) => total + estimateDaemonTranscriptBlockBytes(block),
          0,
        ),
      );
    },
  );

  it('drops fetched transcript events whose records are already displayed', async () => {
    // The pagination anchor can sit inside the retained window (e.g. the
    // daemon's transcript backfill for a live-journal overflow returns the
    // latest recordId), so a fetched page may include records the client
    // already shows. prepend must dedup by sourceRecordId or those records
    // render twice.
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const replayEvent = (
      id: number,
      text: string,
      recordId: string,
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text },
          _meta: {
            'qwen.session.recordId': recordId,
            qwenTranscript: { sourceRecordIds: [recordId] },
          },
        },
      },
    });
    const session = createMockSession({
      sessionId: 'session-history-dedup',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [replayEvent(3, 'displayed prompt', 'record-2')],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    // The page overlaps the retained window: 'record-2' is already
    // displayed; only 'record-1' is genuinely older.
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: [
        replayEvent(1, 'older prompt', 'record-1'),
        replayEvent(2, 'displayed prompt', 'record-2'),
      ],
      hasMore: false,
    });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      history = useDaemonTranscriptHistory();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
    });
    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });

    // 'record-2' is NOT duplicated; only the genuinely older 'record-1'
    // is prepended.
    expect(
      blocks.map((block) => ('text' in block ? block.text : undefined)),
    ).toEqual(['older prompt', 'displayed prompt']);
  });

  it.each([
    new Error('temporary network failure'),
    new DaemonHttpError(504, undefined, 'Gateway timeout'),
  ])('latches a failed page until Retry (%s)', async (error) => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const replayEvent = (id: number, text: string): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text },
          _meta: { 'qwen.session.recordId': `record-${id}` },
        },
      },
    });
    const session = createMockSession({
      sessionId: 'session-retry-history-page',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [replayEvent(2, 'recent prompt')],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce({
        v: 1,
        sessionId: session.sessionId,
        events: [replayEvent(1, 'older prompt')],
        hasMore: false,
      });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      history = useDaemonTranscriptHistory();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
    });
    await act(async () => {
      await expect(history?.loadMore()).rejects.toThrow(error.message);
      await flushPromises();
    });
    expect(history).toMatchObject({ hasMore: true, paginationError: true });
    expect(
      blocks.map((block) => ('text' in block ? block.text : undefined)),
    ).toEqual(['recent prompt']);

    await act(async () => {
      await history?.loadMore();
      await history?.loadMore({ force: true });
      await flushPromises();
    });

    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledTimes(2);
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenNthCalledWith(
      1,
      session.sessionId,
      {
        beforeRecordId: 'record-2',
        limit: 25,
        clientId: session.clientId,
      },
    );
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenNthCalledWith(
      2,
      session.sessionId,
      {
        beforeRecordId: 'record-2',
        limit: 25,
        clientId: session.clientId,
      },
    );
    expect(
      blocks.map((block) => ('text' in block ? block.text : undefined)),
    ).toEqual(['older prompt', 'recent prompt']);
    expect(history?.hasMore).toBe(false);
    expect(history?.paginationError).toBe(false);
  });

  it('retries the latest persisted page when a partial restore has no replay or anchor', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination', 'session_turn_navigation'],
    });
    const sessionId = 'session-empty-replay';
    const getTurnIndexPage = vi.fn(async () => ({
      v: 1 as const,
      sessionId,
      snapshot: 'snapshot-1',
      totalTurns: 1,
      start: 0,
      turns: [
        {
          ordinal: 0,
          turnId: 'persisted-record',
          kind: 'prompt' as const,
          label: 'Persisted prompt',
        },
      ],
    }));
    const initialPage = createDeferred<never>();
    const session = createMockSession({
      sessionId,
      historyHasMore: true,
      lastEventId: 50,
      replayPartial: true,
      getTurnIndexPage,
      replaySnapshot: { compactedReplay: [], liveJournal: [] },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage
      .mockImplementationOnce(() => initialPage.promise)
      .mockResolvedValueOnce({
        v: 1,
        sessionId: session.sessionId,
        hasMore: false,
        events: [
          {
            id: 50,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'persisted prompt' },
                _meta: { 'qwen.session.recordId': 'persisted-record' },
              },
            },
          },
        ],
      });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    let navigation: ReturnType<typeof useDaemonTurnNavigationStore> | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      history = useDaemonTranscriptHistory();
      navigation = useDaemonTurnNavigationStore();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
    });
    expect(history?.loading).toBe(true);
    await act(async () => {
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      });
    });
    expect(getTurnIndexPage).not.toHaveBeenCalled();

    await act(async () => {
      initialPage.reject(new DaemonHttpError(422, undefined, 'Read timed out'));
    });
    await vi.waitFor(() =>
      expect(navigation?.getSnapshot()).toMatchObject({
        mode: 'ready',
        totalTurns: 1,
      }),
    );
    expect(history).toMatchObject({ loading: false, paginationError: true });
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledOnce();
    expect(blocks).toEqual([]);
    await act(async () => {
      await history?.loadMore({ force: true });
    });

    const request = {
      direction: 'backward',
      limit: 25,
      clientId: session.clientId,
    };
    expect(sdkMocks.getSessionTranscriptPage.mock.calls).toEqual([
      [session.sessionId, request],
      [session.sessionId, request],
    ]);
    expect(history).toMatchObject({ hasMore: false, paginationError: false });
    expect(getTurnIndexPage).toHaveBeenCalledOnce();
    expect(navigation?.getSnapshot().mode).toBe('ready');
    expect(
      blocks.map((block) => ('text' in block ? block.text : undefined)),
    ).toEqual(['persisted prompt']);
  });

  it('latches a non-retryable transcript page failure', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const replayEvent = (id: number, text: string): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text },
          _meta: { 'qwen.session.recordId': `record-${id}` },
        },
      },
    });
    const session = createMockSession({
      sessionId: 'session-forbidden-history-page',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [replayEvent(2, 'recent prompt')],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage.mockRejectedValue(
      new DaemonHttpError(403, undefined, 'Forbidden'),
    );
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    function Harness() {
      history = useDaemonTranscriptHistory();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
    });
    await act(async () => {
      await expect(history?.loadMore()).rejects.toThrow('Forbidden');
      await flushPromises();
    });

    expect(history?.paginationError).toBe(true);
    expect(history?.hasMore).toBe(false);

    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledTimes(1);
  });

  it('retries a latched pagination failure when loadMore is forced', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const replayEvent = (id: number, text: string): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text },
          _meta: { 'qwen.session.recordId': `record-${id}` },
        },
      },
    });
    const session = createMockSession({
      sessionId: 'session-retried-history-page',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [replayEvent(2, 'recent prompt')],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage
      .mockRejectedValueOnce(new DaemonHttpError(403, undefined, 'Forbidden'))
      .mockResolvedValueOnce({
        v: 1,
        sessionId: session.sessionId,
        events: [replayEvent(1, 'older prompt')],
        hasMore: false,
      });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    function Harness() {
      history = useDaemonTranscriptHistory();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
    });
    await act(async () => {
      await expect(history?.loadMore()).rejects.toThrow('Forbidden');
      await flushPromises();
    });
    expect(history?.paginationError).toBe(true);
    expect(history?.hasMore).toBe(false);

    await act(async () => {
      await history?.loadMore({ force: true });
      await flushPromises();
    });

    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledTimes(2);
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenNthCalledWith(
      2,
      session.sessionId,
      {
        beforeRecordId: 'record-2',
        limit: 25,
        clientId: session.clientId,
      },
    );
    expect(history?.paginationError).toBe(false);
    expect(history?.hasMore).toBe(false);
  });

  it('skips malformed older-page events and advances by record boundary', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const replayEvent = (id: number, text: string): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text },
          _meta: { 'qwen.session.recordId': `record-${id}` },
        },
      },
    });
    const malformedEvent = {
      id: 1,
      v: 1,
      type: 'session_update',
    } as DaemonEvent;
    Object.defineProperty(malformedEvent, 'data', {
      get() {
        throw new Error('malformed history event');
      },
    });
    const session = createMockSession({
      sessionId: 'session-malformed-history-page',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [replayEvent(3, 'recent prompt')],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage
      .mockResolvedValueOnce({
        v: 1,
        sessionId: session.sessionId,
        events: [malformedEvent, replayEvent(2, 'older prompt')],
        nextCursor: 'next-page',
        hasMore: true,
      })
      .mockResolvedValueOnce({
        v: 1,
        sessionId: session.sessionId,
        events: [replayEvent(1, 'oldest prompt')],
        hasMore: false,
      });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let notices: readonly DaemonSessionNotice[] = [];

    function Harness() {
      history = useDaemonTranscriptHistory();
      blocks = useDaemonTranscriptBlocks();
      notices = useDaemonSessionNotices().notices;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
    });
    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });

    expect(history?.hasMore).toBe(true);
    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });

    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledTimes(2);
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenNthCalledWith(
      2,
      session.sessionId,
      {
        beforeRecordId: 'record-2',
        limit: 25,
        clientId: session.clientId,
      },
    );
    expect(
      blocks.map((block) => ('text' in block ? block.text : undefined)),
    ).toEqual(['oldest prompt', 'older prompt', 'recent prompt']);
    expect(history?.hasMore).toBe(false);
    expect(notices).toContainEqual(
      expect.objectContaining({
        code: 'daemon.replay_event_malformed',
        message: 'Skipped malformed history event',
        debugMessage: 'malformed history event',
      }),
    );
  });

  it('falls back to the server cursor when a page has no record boundary', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const replayEvent = (
      id: number,
      text: string,
      recordId?: string,
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text },
          ...(recordId ? { _meta: { 'qwen.session.recordId': recordId } } : {}),
        },
      },
    });
    const session = createMockSession({
      sessionId: 'session-history-cursor-fallback',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [replayEvent(3, 'recent prompt', 'recent-record')],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage
      .mockResolvedValueOnce({
        v: 1,
        sessionId: session.sessionId,
        events: [replayEvent(2, 'older prompt')],
        nextCursor: 'next-page',
        hasMore: true,
      })
      .mockResolvedValueOnce({
        v: 1,
        sessionId: session.sessionId,
        events: [replayEvent(1, 'oldest prompt')],
        hasMore: false,
      });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;

    function Harness() {
      history = useDaemonTranscriptHistory();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
    });
    await act(async () => {
      await history?.loadMore();
      await history?.loadMore();
      await flushPromises();
    });

    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenNthCalledWith(
      2,
      session.sessionId,
      {
        cursor: 'next-page',
        limit: 25,
        clientId: session.clientId,
      },
    );
  });

  it('reports a partial older page without changing the transcript', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const replayEvent = (
      id: number,
      text: string,
      recordId?: string,
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text },
          ...(recordId ? { _meta: { 'qwen.session.recordId': recordId } } : {}),
        },
      },
    });
    const session = createMockSession({
      sessionId: 'session-partial-history-page',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [replayEvent(2, 'recent prompt', 'record-2')],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: [replayEvent(1, 'partial older prompt')],
      hasMore: false,
      partial: true,
      replayError: 'Replay conversion failed for this page',
    });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let notices: readonly DaemonSessionNotice[] = [];

    function Harness() {
      history = useDaemonTranscriptHistory();
      blocks = useDaemonTranscriptBlocks();
      notices = useDaemonSessionNotices().notices;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
    });
    await act(async () => {
      await expect(history?.loadMore()).rejects.toThrow(
        'Replay conversion failed for this page',
      );
      await flushPromises();
    });

    expect(
      blocks.map((block) => ('text' in block ? block.text : undefined)),
    ).toEqual(['recent prompt']);
    expect(history?.hasMore).toBe(false);
    expect(history?.paginationError).toBe(true);
    expect(notices.at(-1)).toBeUndefined();
  });

  it.each(['count', 'bytes'])(
    'keeps loading older records by reclaiming replayed Mod log %s capacity',
    async (limit) => {
      sdkMocks.capabilities.mockResolvedValue({
        workspaceCwd: '/mock-workspace',
        features: ['session_transcript_pagination'],
      });
      const sessionId = 'session-paged-with-mod-logs';
      const modLogText = (id: number) => `log ${id} while generating an answer`;
      const compactedReplay: DaemonEvent[] = [
        {
          v: 1,
          type: 'session_update',
          data: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Recent answer' },
            _meta: {
              'qwen.session.recordId': 'record-1',
              qwenTranscript: { sourceRecordIds: ['record-1'] },
            },
          },
        },
        ...[1, 2, 3].map(
          (id): DaemonEvent => ({
            v: 1,
            id,
            type: 'mod_log',
            data: { sessionId, plugin: 'mod', text: modLogText(id) },
          }),
        ),
      ];
      const replayStore = createDaemonTranscriptStore();
      replayStore.dispatch(
        compactedReplay.flatMap((event) => normalizeDaemonEvent(event)),
      );
      const replay = replayStore.getSnapshot();
      const byteCap =
        replay.retainedBytes -
        estimateDaemonTranscriptBlockBytes(replay.blocks[1]!);
      const session = createMockSession({
        sessionId,
        historyHasMore: true,
        lastEventId: 3,
        replaySnapshot: { compactedReplay, liveJournal: [] },
      });
      sdkMocks.sessions.push(session);
      const page = (recordId: string, content: string, hasMore: boolean) => ({
        v: 1,
        sessionId,
        events: [
          {
            v: 1,
            type: 'session_update',
            data: {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: content },
              _meta: {
                'qwen.session.recordId': recordId,
                qwenTranscript: { sourceRecordIds: [recordId] },
              },
            },
          },
        ],
        hasMore,
      });
      sdkMocks.getSessionTranscriptPage
        .mockResolvedValueOnce(page('record-0', 'Older prompt', true))
        .mockResolvedValueOnce(page('record-before', 'Oldest prompt', false));
      let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
      let state: ReturnType<typeof useDaemonTranscriptState> | undefined;

      function Harness() {
        history = useDaemonTranscriptHistory();
        state = useDaemonTranscriptState();
        return null;
      }

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        historyPageSize: 25,
        maxBlocks: limit === 'count' ? 3 : 8,
        maxRetainedBytes: limit === 'bytes' ? byteCap : undefined,
      });

      expect(state?.blocks).toMatchObject([
        { kind: 'assistant', text: 'Recent answer' },
        { kind: 'status', text: `[Mod mod] ${modLogText(2)}` },
        { kind: 'status', text: `[Mod mod] ${modLogText(3)}` },
      ]);
      if (limit === 'bytes') expect(state?.retainedBytes).toBe(byteCap);
      expect(history).toMatchObject({ hasMore: true, capacityReached: false });

      await act(async () => {
        await history?.loadMore();
        await flushPromises();
      });
      expect(sdkMocks.getSessionTranscriptPage).toHaveBeenNthCalledWith(
        1,
        sessionId,
        { beforeRecordId: 'record-1', limit: 25, clientId: session.clientId },
      );
      expect(state?.blocks).toMatchObject([
        { kind: 'user', text: 'Older prompt' },
        { kind: 'assistant', text: 'Recent answer' },
        { kind: 'status', text: `[Mod mod] ${modLogText(3)}` },
      ]);
      expect(history).toMatchObject({ hasMore: true, capacityReached: false });

      await act(async () => {
        await history?.loadMore();
        await flushPromises();
      });
      expect(sdkMocks.getSessionTranscriptPage).toHaveBeenNthCalledWith(
        2,
        sessionId,
        { beforeRecordId: 'record-0', limit: 25, clientId: session.clientId },
      );
      expect(state?.blocks).toMatchObject([
        { kind: 'user', text: 'Oldest prompt' },
        { kind: 'user', text: 'Older prompt' },
        { kind: 'assistant', text: 'Recent answer' },
      ]);
      expect(state!.blockIndexById).toEqual(
        Object.fromEntries(
          state!.blocks.map((block, index) => [block.id, index]),
        ),
      );
      expect(state!.retainedBytes).toBe(
        state!.blocks.reduce(
          (total, block) => total + estimateDaemonTranscriptBlockBytes(block),
          0,
        ),
      );
      expect(state?.lastEventId).toBe(3);
      expect(history?.hasMore).toBe(false);
    },
  );

  it('trims an oversized initial replay to the block cap and re-anchors older pagination', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const event = (
      id: number,
      kind: 'user_message_chunk' | 'agent_message_chunk',
      text: string,
      recordId: string,
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: kind,
          content: { type: 'text', text },
          _meta: {
            'qwen.session.recordId': recordId,
            qwenTranscript: { sourceRecordIds: [recordId] },
          },
        },
      },
    });
    const session = createMockSession({
      sessionId: 'session-oversized-initial-page',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [
          event(1, 'user_message_chunk', 'recent prompt', 'record-1'),
          event(2, 'agent_message_chunk', 'recent answer', 'record-2'),
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: [],
      hasMore: false,
    });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      history = useDaemonTranscriptHistory();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
      maxBlocks: 1,
    });

    // The rebuild keeps the most recent blocks within the cap instead of
    // ratcheting the cap up to the replay size (which retained unbounded
    // history and exhausted renderer memory on busy sessions). The trim is
    // surfaced via capacityReached, and the anchor re-bases to the oldest
    // RETAINED record: the pre-trim anchor (record-1) was evicted, and an
    // exclusive anchor pointing at it could never re-fetch the trimmed
    // stretch.
    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'recent answer' },
    ]);
    expect(history).toMatchObject({
      hasMore: true,
      loading: false,
      capacityReached: true,
    });
    expect(sdkMocks.getSessionTranscriptPage).not.toHaveBeenCalled();

    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledWith(
      session.sessionId,
      {
        beforeRecordId: 'record-2',
        limit: 25,
        clientId: session.clientId,
      },
    );
  });

  it('surfaces capacity and re-anchors pagination when the rebuild count-trims a live session', async () => {
    // Count corner: live (non-restored) sessions report historyHasMore=false,
    // so the capacity latch must not be gated on it — the trimmed stretch is
    // persisted daemon-side and fetchable through pagination. Pre-fix the
    // trim stayed silent (no indicator, no load-older affordance) and the
    // anchor pointed inside the trimmed span.
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const event = (
      id: number,
      kind: 'user_message_chunk' | 'agent_message_chunk',
      text: string,
      recordId: string,
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: kind,
          content: { type: 'text', text },
          _meta: {
            'qwen.session.recordId': recordId,
            qwenTranscript: { sourceRecordIds: [recordId] },
          },
        },
      },
    });
    const session = createMockSession({
      sessionId: 'session-rebuild-count-trim',
      // historyHasMore stays at its false default: live session shape.
      replaySnapshot: {
        compactedReplay: [
          event(1, 'user_message_chunk', 'turn one prompt', 'record-1'),
          event(2, 'agent_message_chunk', 'turn one answer', 'record-2'),
          event(3, 'user_message_chunk', 'turn two prompt', 'record-3'),
          event(4, 'agent_message_chunk', 'turn two answer', 'record-4'),
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: [event(0, 'user_message_chunk', 'older prompt', 'record-0')],
      hasMore: false,
    });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      history = useDaemonTranscriptHistory();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
      maxBlocks: 2,
    });

    expect(blocks).toMatchObject([
      { kind: 'user', text: 'turn two prompt' },
      { kind: 'assistant', text: 'turn two answer' },
    ]);
    expect(history).toMatchObject({
      hasMore: true,
      loading: false,
      capacityReached: true,
    });

    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });
    // Anchored at the oldest RETAINED record, not the evicted pre-trim one
    // (record-1): pagination is exclusive of the anchor. The page does not
    // fit the saturated window, so the atomic rejection re-latches.
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledWith(
      session.sessionId,
      {
        beforeRecordId: 'record-3',
        limit: 25,
        clientId: session.clientId,
      },
    );
    expect(history).toMatchObject({
      hasMore: false,
      loading: false,
      capacityReached: true,
    });
  });

  it('surfaces capacity and re-anchors when the rebuild trims on the byte budget', async () => {
    // Byte corner: the rebuild store runs under the default 128 MiB budget.
    // Two heavy replay blocks cross it INSIDE the block cap, so a
    // count-only saturation check never fires; the eviction is observable
    // only through the truncation listener.
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    // ~90 MB estimated per block; the second crosses the 128 MiB budget.
    const heavyToolEvent = (id: number, recordId: string): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: recordId,
          title: `Heavy ${recordId}`,
          status: 'completed',
          rawInput: { payload: 'A'.repeat(45_000_000) },
          _meta: {
            'qwen.session.recordId': recordId,
            qwenTranscript: { sourceRecordIds: [recordId] },
          },
        },
      },
    });
    const session = createMockSession({
      sessionId: 'session-rebuild-byte-trim',
      replaySnapshot: {
        compactedReplay: [
          heavyToolEvent(1, 'record-heavy-0'),
          heavyToolEvent(2, 'record-heavy-1'),
          {
            id: 3,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'recent prompt' },
                _meta: { 'qwen.session.recordId': 'record-recent' },
              },
            },
          },
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: [],
      hasMore: false,
    });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      history = useDaemonTranscriptHistory();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
    });

    // The oldest heavy block was evicted mid-rebuild while the block count
    // stayed far below the cap...
    expect(blocks.filter((block) => block.kind === 'tool')).toHaveLength(1);
    expect(blocks).toMatchObject([
      { kind: 'tool' },
      { kind: 'user', text: 'recent prompt' },
    ]);
    // ...and the trim surfaced with the anchor re-based to the oldest
    // retained record.
    expect(history).toMatchObject({
      hasMore: true,
      loading: false,
      capacityReached: true,
    });

    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledWith(
      session.sessionId,
      {
        beforeRecordId: 'record-heavy-1',
        limit: 25,
        clientId: session.clientId,
      },
    );
  });

  it.each([
    'same anchor',
    'older prefix',
    'same anchor with Mod logs',
  ] as const)(
    'reopens a rejected history page after authoritative rewind with %s',
    async (replacement) => {
      sdkMocks.capabilities.mockResolvedValue({
        workspaceCwd: '/mock-workspace',
        features: ['session_transcript_pagination'],
      });
      const chunk = (
        id: number,
        kind: 'user_message_chunk' | 'agent_message_chunk',
        recordId: string,
      ): DaemonEvent => ({
        v: 1,
        id,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: kind,
            content: { type: 'text', text: recordId },
            _meta: {
              'qwen.session.recordId': recordId,
              qwenTranscript: { sourceRecordIds: [recordId] },
            },
          },
        },
      });
      const turn = (id: number, name: string) => [
        chunk(id, 'user_message_chunk', `${name}-user`),
        chunk(id + 1, 'agent_message_chunk', `${name}-answer`),
      ];
      const sessionId = 'rewind-capacity';
      const withModLogs = replacement === 'same anchor with Mod logs';
      const modLogs = (firstId: number): DaemonEvent[] =>
        withModLogs
          ? ['first', 'second'].map((text, index) => ({
              v: 1,
              id: firstId + index,
              type: 'mod_log',
              data: { sessionId, plugin: 'mod', text },
            }))
          : [];
      const rewind = createDeferred<void>();
      const prefixName = replacement === 'older prefix' ? 'earlier' : 'root';
      const prefix = [...turn(50, prefixName), ...modLogs(52)];
      const session = createMockSession({
        sessionId,
        historyHasMore: true,
        replaySnapshot: {
          compactedReplay: [
            ...turn(1, 'root'),
            ...modLogs(3),
            ...turn(5, 'target'),
          ],
          liveJournal: [],
        },
        async *events(opts) {
          await rewind.promise;
          yield {
            v: 1,
            id: 100,
            type: 'session_rewound',
            data: {
              sessionId,
              promptId: 'native-target',
              targetTurnIndex: 1,
              filesChanged: [],
              filesFailed: [],
              replay: prefix,
            },
          };
          yield* createIdleEvents()(opts);
        },
      });
      sdkMocks.sessions.push(session);
      sdkMocks.getSessionTranscriptPage.mockResolvedValue({
        v: 1,
        sessionId: session.sessionId,
        events: turn(10, 'older-page'),
        hasMore: false,
      });
      let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
      let blocks: readonly DaemonTranscriptBlock[] = [];
      function Harness() {
        history = useDaemonTranscriptHistory();
        blocks = useDaemonTranscriptBlocks();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        historyPageSize: 2,
        maxBlocks: 5,
      });
      await act(async () => {
        await history?.loadMore();
        await flushPromises();
      });
      expect(history).toMatchObject({ capacityReached: true, hasMore: false });
      expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledTimes(1);
      await act(async () => {
        rewind.resolve();
        await flushTranscriptDispatch();
      });
      expect(blocks.map((block) => block.sourceRecordIds?.[0])).toEqual([
        `${prefixName}-user`,
        `${prefixName}-answer`,
        ...(withModLogs ? [undefined, undefined] : []),
      ]);
      expect(history).toMatchObject({ capacityReached: false, hasMore: true });
      await act(async () => {
        await history?.loadMore();
        await flushPromises();
      });
      expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledTimes(2);
      expect(sdkMocks.getSessionTranscriptPage.mock.calls[1]).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ beforeRecordId: `${prefixName}-user` }),
        ]),
      );
      expect(blocks.map((block) => block.sourceRecordIds?.[0])).toEqual([
        'older-page-user',
        'older-page-answer',
        `${prefixName}-user`,
        `${prefixName}-answer`,
        ...(withModLogs ? [undefined] : []),
      ]);
    },
  );

  it('re-opens the capacity latch after a rewind rebuild frees the window', async () => {
    // A rewind rebuild frees retention capacity, which must re-open the
    // capacity latch so the surviving prefix stays pageable. The latch's ref
    // fields (`capacityReached` / `hasMore` / `rejectedPage`) flip
    // synchronously and the React state publish follows on the same drain; a
    // regression that keeps the latch closed across a rewind — e.g. dropping
    // the truncation reconciliation on the rebuild's `store.reset()` — turns
    // this red even though the pre-rewind latch assertions stay green.
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const chunk = (
      id: number,
      kind: 'user_message_chunk' | 'agent_message_chunk',
      recordId: string,
    ): DaemonEvent => ({
      v: 1,
      id,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: kind,
          content: { type: 'text', text: recordId },
          _meta: {
            'qwen.session.recordId': recordId,
            qwenTranscript: { sourceRecordIds: [recordId] },
          },
        },
      },
    });
    const turn = (id: number, name: string) => [
      chunk(id, 'user_message_chunk', `${name}-user`),
      chunk(id + 1, 'agent_message_chunk', `${name}-answer`),
    ];
    const rewind = createDeferred<void>();
    const session = createMockSession({
      sessionId: 'rewind-deferral',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [...turn(1, 'root'), ...turn(3, 'target')],
        liveJournal: [],
      },
      async *events(opts) {
        await rewind.promise;
        yield {
          v: 1,
          id: 100,
          type: 'session_rewound',
          data: {
            sessionId: 'rewind-deferral',
            promptId: 'native-target',
            targetTurnIndex: 1,
            filesChanged: [],
            filesFailed: [],
            replay: turn(50, 'root'),
          },
        };
        yield* createIdleEvents()(opts);
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: turn(10, 'older-page'),
      hasMore: false,
    });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];
    function Harness() {
      history = useDaemonTranscriptHistory();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }
    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 2,
      maxBlocks: 5,
    });
    // Saturate the window and latch the capacity rejection, as in the
    // rewind-reopen matrix above.
    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });
    expect(history).toMatchObject({ capacityReached: true, hasMore: false });

    // Commit the rewind and drain the batched dispatch. The rewind rebuild
    // frees retention capacity, which must re-open the capacity latch — a
    // regression that keeps the latch closed across a rewind (e.g. clearing
    // the reconciliation callback on the rebuild's `store.reset()`) turns this
    // red even though the pre-rewind latch assertions above stay green.
    await act(async () => {
      rewind.resolve();
      await flushTranscriptDispatch();
    });
    expect(blocks.map((block) => block.sourceRecordIds?.[0])).toEqual([
      'root-user',
      'root-answer',
    ]);
    expect(history).toMatchObject({ capacityReached: false, hasMore: true });
  });

  it('grows the latched rejected-page footprint by a re-anchoring trim’s evicted band and keeps the latch closed', async () => {
    // A byte-budget rejection stores the rejected page's footprint. A later
    // re-anchoring eviction trim re-serves the evicted band on the next fetch,
    // so the latched footprint must grow by that band; when the grown page no
    // longer fits, the latch stays closed (no fetch/reject churn, no spurious
    // terminal failure).
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const replayEvent = (
      id: number,
      kind: 'user_message_chunk' | 'agent_message_chunk',
      text: string,
      recordId: string,
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: kind,
          content: { type: 'text', text },
          _meta: {
            'qwen.session.recordId': recordId,
            qwenTranscript: { sourceRecordIds: [recordId] },
          },
        },
      },
    });
    const liveGate = createDeferred<void>();
    const session = createMockSession({
      sessionId: 'session-live-trim-anchor',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [
          replayEvent(1, 'user_message_chunk', 'a'.repeat(1100), 'record-1'),
          replayEvent(2, 'agent_message_chunk', 'b'.repeat(100), 'record-2'),
        ],
        liveJournal: [],
      },
      events: async function* liveEventsAfterGate(
        opts: { signal?: AbortSignal } = {},
      ) {
        await Promise.race([
          liveGate.promise,
          new Promise<void>((resolve) => {
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          }),
        ]);
        if (opts.signal?.aborted) return;
        yield replayEvent(
          3,
          'user_message_chunk',
          'z'.repeat(450),
          'record-live-1',
        );
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
        yield* [];
      },
    });
    sdkMocks.sessions.push(session);
    const olderPage = {
      v: 1 as const,
      sessionId: session.sessionId,
      events: [
        replayEvent(10, 'user_message_chunk', 'p'.repeat(400), 'record-a'),
      ],
      hasMore: false,
    };
    sdkMocks.getSessionTranscriptPage.mockResolvedValue(olderPage);
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      history = useDaemonTranscriptHistory();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
      maxBlocks: 8,
      maxRetainedBytes: 3600,
    });

    // The page alone fits the budget, but not on top of the current window:
    // rejected, with its footprint recorded.
    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });
    expect(blocks.map((block) => block.sourceRecordIds?.[0])).toEqual([
      'record-1',
      'record-2',
    ]);
    expect(history).toMatchObject({
      hasMore: false,
      loading: false,
      capacityReached: true,
    });
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledTimes(1);

    // Live growth crosses the budget; the trim evicts record-1 and re-anchors
    // to record-2. A faithful daemon re-serves the evicted record-1 on the next
    // exclusive-before fetch (it is persisted and now before the anchor), so
    // the re-anchored page is record-1 + record-a — larger than the latched
    // footprint. The fix grows the latched footprint by the evicted band, so the
    // re-open gate sees that grown page no longer fits and keeps the latch
    // closed instead of re-opening into a fetch/reject churn (or misclassifying
    // the now-larger page as a terminal failure).
    await act(async () => {
      liveGate.resolve();
      await flushTranscriptDispatch();
    });
    expect(history).toMatchObject({
      hasMore: false,
      loading: false,
      capacityReached: true,
      paginationError: false,
    });
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledTimes(1);
  });

  it('keeps the capacity latch closed on live trims when pagination is unavailable', async () => {
    // The eviction re-open of the load-older affordance must apply the same
    // gates as the sibling paths: without the pagination feature (or without
    // an anchor) a re-opened affordance would call a route the daemon does
    // not serve and latch a pagination error instead of the terminal
    // capacity state.
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: [],
    });
    const chunk = (
      id: number,
      kind: 'user_message_chunk' | 'agent_message_chunk',
      text: string,
      recordId: string,
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: kind,
          content: { type: 'text', text },
          _meta: {
            'qwen.session.recordId': recordId,
            qwenTranscript: { sourceRecordIds: [recordId] },
          },
        },
      },
    });
    const liveGate = createDeferred<void>();
    const session = createMockSession({
      sessionId: 'session-latch-no-pagination',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [
          chunk(1, 'user_message_chunk', 'replay prompt', 'record-1'),
          chunk(2, 'agent_message_chunk', 'replay answer', 'record-2'),
        ],
        liveJournal: [],
      },
      events: async function* liveEventAfterGate(
        opts: { signal?: AbortSignal } = {},
      ) {
        await Promise.race([
          liveGate.promise,
          new Promise<void>((resolve) => {
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          }),
        ]);
        if (opts.signal?.aborted) return;
        yield chunk(3, 'user_message_chunk', 'live one', 'record-live-1');
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
        yield* [];
      },
    });
    sdkMocks.sessions.push(session);
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;

    function Harness() {
      history = useDaemonTranscriptHistory();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
      maxBlocks: 2,
    });

    // Saturated replay on a non-pagination daemon latches the capacity
    // state with the affordance closed.
    expect(history).toMatchObject({
      hasMore: false,
      loading: false,
      capacityReached: true,
    });

    // Live growth count-trims; the re-open must stay gated.
    await act(async () => {
      liveGate.resolve();
      await flushTranscriptDispatch();
    });
    expect(history).toMatchObject({
      hasMore: false,
      loading: false,
      capacityReached: true,
    });
    expect(sdkMocks.getSessionTranscriptPage).not.toHaveBeenCalled();
  });

  it('drops an in-flight history page when a trim re-anchors pagination mid-fetch', async () => {
    // A byte/count trim firing while a load-older page is in flight
    // re-anchors the exclusive `beforeRecordId`; merging the stale page
    // afterwards would advance the anchor below the evicted band and make
    // evicted-but-persisted records unreachable. The page must be dropped
    // losslessly instead.
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const chunk = (
      id: number,
      kind: 'user_message_chunk' | 'agent_message_chunk',
      text: string,
      recordId: string,
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: kind,
          content: { type: 'text', text },
          _meta: {
            'qwen.session.recordId': recordId,
            qwenTranscript: { sourceRecordIds: [recordId] },
          },
        },
      },
    });
    const firstLiveGate = createDeferred<void>();
    const secondLiveGate = createDeferred<void>();
    const session = createMockSession({
      sessionId: 'session-inflight-page-trim',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [
          chunk(1, 'user_message_chunk', 'replay prompt', 'record-1'),
          chunk(2, 'agent_message_chunk', 'replay answer', 'record-2'),
        ],
        liveJournal: [],
      },
      events: async function* liveEventsAfterGates(
        opts: { signal?: AbortSignal } = {},
      ) {
        await Promise.race([
          firstLiveGate.promise,
          new Promise<void>((resolve) => {
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          }),
        ]);
        if (opts.signal?.aborted) return;
        yield chunk(3, 'user_message_chunk', 'live one', 'record-live-1');
        await Promise.race([
          secondLiveGate.promise,
          new Promise<void>((resolve) => {
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          }),
        ]);
        if (opts.signal?.aborted) return;
        yield chunk(4, 'agent_message_chunk', 'live two', 'record-live-2');
        yield chunk(5, 'user_message_chunk', 'live three', 'record-live-3');
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
        yield* [];
      },
    });
    sdkMocks.sessions.push(session);
    // Page 1 merges (window 3 of 4, still paging room); page 2 resolves
    // only when the test triggers it — after the mid-fetch trim.
    const stalePage = createDeferred<{
      v: 1;
      sessionId: string;
      events: DaemonEvent[];
      hasMore: boolean;
    }>();
    sdkMocks.getSessionTranscriptPage
      .mockResolvedValueOnce({
        v: 1,
        sessionId: session.sessionId,
        events: [chunk(10, 'user_message_chunk', 'older prompt', 'record-a')],
        hasMore: true,
      })
      .mockReturnValueOnce(stalePage.promise)
      .mockResolvedValueOnce({
        v: 1,
        sessionId: session.sessionId,
        events: [],
        hasMore: false,
      });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      history = useDaemonTranscriptHistory();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
      maxBlocks: 4,
    });

    // Admit the older page; the window is 3 of 4, paging stays available.
    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });
    expect(blocks.map((block) => block.sourceRecordIds?.[0])).toEqual([
      'record-a',
      'record-1',
      'record-2',
    ]);
    expect(history).toMatchObject({
      hasMore: true,
      loading: false,
      capacityReached: false,
    });

    // One live block fills the window (4 of 4)...
    await act(async () => {
      firstLiveGate.resolve();
      await flushTranscriptDispatch();
    });

    // ...then the next fetch (against record-a, the merged page's oldest
    // record) starts, still in flight...
    let pendingLoad: Promise<void> | undefined;
    await act(async () => {
      pendingLoad = history?.loadMore();
      await flushPromises();
    });
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenNthCalledWith(
      2,
      session.sessionId,
      {
        beforeRecordId: 'record-a',
        limit: 25,
        clientId: session.clientId,
      },
    );

    // ...while two more live blocks overflow the window; the trim evicts
    // record-a AND record-1, re-anchoring to record-2.
    await act(async () => {
      secondLiveGate.resolve();
      await flushTranscriptDispatch();
    });

    // The stale page (fetched against the evicted record-a anchor) now
    // resolves; it must be dropped, not merged.
    await act(async () => {
      stalePage.resolve({
        v: 1,
        sessionId: session.sessionId,
        events: [chunk(11, 'agent_message_chunk', 'older answer', 'record-b')],
        hasMore: true,
      });
      await pendingLoad;
      await flushPromises();
    });
    expect(blocks.map((block) => block.sourceRecordIds?.[0])).toEqual([
      'record-2',
      'record-live-1',
      'record-live-2',
      'record-live-3',
    ]);
    expect(history).toMatchObject({
      hasMore: true,
      loading: false,
    });

    // A retry fetches against the re-anchored anchor; nothing was lost.
    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenNthCalledWith(
      3,
      session.sessionId,
      {
        beforeRecordId: 'record-2',
        limit: 25,
        clientId: session.clientId,
      },
    );
  });

  it('does not churn fetch/reject while count-saturated trims leave zero headroom', async () => {
    // A count trim restores the window to exactly maxBlocks, so a rejected
    // page still cannot fit afterwards; the eviction re-open must stay gated
    // on admission headroom instead of re-offering the doomed page on every
    // live block.
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const chunk = (
      id: number,
      kind: 'user_message_chunk' | 'agent_message_chunk',
      text: string,
      recordId: string,
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: kind,
          content: { type: 'text', text },
          _meta: {
            'qwen.session.recordId': recordId,
            qwenTranscript: { sourceRecordIds: [recordId] },
          },
        },
      },
    });
    const liveGate = createDeferred<void>();
    const session = createMockSession({
      sessionId: 'session-churn-guard',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [
          chunk(1, 'user_message_chunk', 'replay prompt', 'record-1'),
          chunk(2, 'agent_message_chunk', 'replay answer', 'record-2'),
        ],
        liveJournal: [],
      },
      events: async function* liveEventAfterGate(
        opts: { signal?: AbortSignal } = {},
      ) {
        await Promise.race([
          liveGate.promise,
          new Promise<void>((resolve) => {
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          }),
        ]);
        if (opts.signal?.aborted) return;
        yield chunk(3, 'user_message_chunk', 'live one', 'record-live-1');
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
        yield* [];
      },
    });
    sdkMocks.sessions.push(session);
    // A single-block page cannot join the saturated 2/2 window (count), but a
    // lone block is below the block cap, so it routes to the re-openable
    // latch rather than the terminal branch; the latch records its footprint.
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: [chunk(10, 'user_message_chunk', 'older prompt', 'record-a')],
      hasMore: true,
    });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;

    function Harness() {
      history = useDaemonTranscriptHistory();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
      maxBlocks: 2,
    });

    // The two-block page cannot join the saturated 2/2 window; the latch
    // records its footprint.
    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });
    expect(history).toMatchObject({
      hasMore: false,
      loading: false,
      capacityReached: true,
    });
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledTimes(1);

    // Live growth count-trims back to exactly maxBlocks — zero headroom —
    // so the latch must NOT re-open into another doomed fetch.
    await act(async () => {
      liveGate.resolve();
      await flushTranscriptDispatch();
    });
    expect(history).toMatchObject({
      hasMore: false,
      loading: false,
      capacityReached: true,
    });
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledTimes(1);
  });

  it('keeps the capacity latch while the freed hole is smaller than the rejected page', async () => {
    // A byte-budget rejection must not be re-offered on every later trim:
    // trimming stops as soon as the estimate is back under budget, so the
    // freed hole is typically smaller than the rejected page. The re-open
    // gate checks the rejected footprint against the post-trim occupancy.
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const chunk = (
      id: number,
      kind: 'user_message_chunk' | 'agent_message_chunk',
      text: string,
      recordId: string,
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: kind,
          content: { type: 'text', text },
          _meta: {
            'qwen.session.recordId': recordId,
            qwenTranscript: { sourceRecordIds: [recordId] },
          },
        },
      },
    });
    const liveGate = createDeferred<void>();
    const session = createMockSession({
      sessionId: 'session-byte-hole-guard',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [
          chunk(1, 'user_message_chunk', 'replay prompt', 'record-1'),
        ],
        liveJournal: [],
      },
      events: async function* liveEventAfterGate(
        opts: { signal?: AbortSignal } = {},
      ) {
        await Promise.race([
          liveGate.promise,
          new Promise<void>((resolve) => {
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          }),
        ]);
        if (opts.signal?.aborted) return;
        yield chunk(3, 'user_message_chunk', 'z'.repeat(1800), 'record-live-1');
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
        yield* [];
      },
    });
    sdkMocks.sessions.push(session);
    // Page estimate lands between "current + page over budget" and "page
    // alone over budget": rejectable, but not terminally impossible.
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: [chunk(10, 'user_message_chunk', 'y'.repeat(1700), 'record-a')],
      hasMore: true,
    });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;

    function Harness() {
      history = useDaemonTranscriptHistory();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
      maxBlocks: 8,
      maxRetainedBytes: 3900,
    });

    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });
    expect(history).toMatchObject({
      hasMore: false,
      loading: false,
      capacityReached: true,
      paginationError: false,
    });
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledTimes(1);

    // Live growth crosses the budget; the trim evicts the small replay
    // block, freeing far less than the rejected page's footprint, so the
    // latch must stay closed.
    await act(async () => {
      liveGate.resolve();
      await flushTranscriptDispatch();
    });
    expect(history).toMatchObject({
      hasMore: false,
      loading: false,
      capacityReached: true,
      paginationError: false,
    });
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledTimes(1);
  });

  it('fails terminally when a single history page exceeds the retention budget', async () => {
    // A page that alone exceeds the whole byte budget can never be admitted
    // in any window state; re-offering it forever would hide everything
    // older than it. Surface a terminal pagination failure instead.
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const chunk = (
      id: number,
      kind: 'user_message_chunk' | 'agent_message_chunk',
      text: string,
      recordId: string,
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: kind,
          content: { type: 'text', text },
          _meta: {
            'qwen.session.recordId': recordId,
            qwenTranscript: { sourceRecordIds: [recordId] },
          },
        },
      },
    });
    const session = createMockSession({
      sessionId: 'session-oversized-page',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [
          chunk(1, 'user_message_chunk', 'replay prompt', 'record-1'),
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: [chunk(10, 'user_message_chunk', 'y'.repeat(600), 'record-a')],
      hasMore: true,
    });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;

    function Harness() {
      history = useDaemonTranscriptHistory();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
      maxBlocks: 8,
      maxRetainedBytes: 1000,
    });

    await act(async () => {
      await expect(history?.loadMore()).rejects.toThrow(
        'Earlier history page exceeds the transcript retention window',
      );
      await flushPromises();
    });
    expect(history).toMatchObject({
      hasMore: false,
      loading: false,
      capacityReached: false,
      paginationError: true,
    });
  });

  it('releases the replay snapshot after injection and never raises the block cap', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: [],
    });
    const chunk = (
      id: number,
      kind: 'user_message_chunk' | 'agent_message_chunk',
      text: string,
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: kind,
          content: { type: 'text', text },
        },
      },
    });
    const session = createMockSession({
      sessionId: 'session-consume-replay',
      lastEventId: 3,
      replaySnapshot: {
        compactedReplay: [
          chunk(1, 'user_message_chunk', 'replayed prompt'),
          chunk(2, 'agent_message_chunk', 'replayed answer'),
          {
            id: 3,
            v: 1,
            type: 'turn_complete',
            data: { stopReason: 'end_turn' },
          },
        ],
        liveJournal: [],
      },
      events: async function* oneLiveEventThenIdle(
        opts: { signal?: AbortSignal } = {},
      ) {
        yield chunk(4, 'user_message_chunk', 'live follow-up');
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
        yield* [];
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      maxBlocks: 1,
    });
    await act(async () => {
      await vi.waitFor(() =>
        expect(blocks).toMatchObject([
          { kind: 'user', text: 'live follow-up' },
        ]),
      );
    });

    // The oversized replay was trimmed to the cap on injection...
    expect(blocks).toHaveLength(1);
    // ...the raw snapshot was released from the session client...
    expect(session.consumeReplaySnapshot).toHaveBeenCalledTimes(1);
    expect(session.replaySnapshot.compactedReplay).toHaveLength(0);
    expect(session.replaySnapshot.liveJournal).toHaveLength(0);
    // ...and later live growth still trims at the configured cap, i.e. the
    // replay did not ratchet maxBlocks up to its own size.
  });

  it('rejects a terminal older page that does not fit atomically', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const replayEvent = (
      id: number,
      text: string,
      recordId?: string,
      kind: 'user_message_chunk' | 'agent_message_chunk' = 'user_message_chunk',
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: kind,
          content: { type: 'text', text },
          ...(recordId ? { _meta: { 'qwen.session.recordId': recordId } } : {}),
        },
      },
    });
    const session = createMockSession({
      sessionId: 'session-history-capacity',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [
          replayEvent(1, 'replay prompt', 'record-1'),
          replayEvent(2, 'replay answer', 'record-2', 'agent_message_chunk'),
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    // Three older blocks (alternating kinds so they do not merge): with the
    // two retained blocks they overflow the cap (2 + 3 > 4), but the page
    // alone is below the cap, so it is rejected atomically into the
    // re-openable latch rather than partially prepended.
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: [
        replayEvent(10, 'older prompt'),
        replayEvent(11, 'older answer', undefined, 'agent_message_chunk'),
        replayEvent(12, 'older follow-up'),
      ],
      hasMore: false,
    });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      history = useDaemonTranscriptHistory();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    // maxBlocks 4 keeps the 3-block page below the cap (so the rejection is
    // count-based, not the terminal impossible branch) while the merged total
    // still overflows the cap.
    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
      maxBlocks: 4,
    });
    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });

    expect(history).toMatchObject({
      hasMore: false,
      loading: false,
      capacityReached: true,
    });
    expect(blocks).toMatchObject([
      { kind: 'user', text: 'replay prompt' },
      { kind: 'assistant', text: 'replay answer' },
    ]);
  });

  it('uses a full load for a legacy controlled clientId rebind', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: [],
    });
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'session-a',
        clientId: 'client-a',
        replaySnapshot: createTextReplaySnapshot('A transcript'),
      }),
    );
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
      clientId: 'client-a',
      subagentTranscriptMode: 'summary',
    });
    sdkMocks.MockDaemonSessionClient.resume.mockResolvedValueOnce(
      createMockSession({
        sessionId: 'session-a',
        clientId: 'client-a',
        lastEventId: 2,
      }),
    );
    let resume!: Promise<void>;
    act(() => {
      resume = requireActions(actions).resumeSession('session-a');
    });
    await act(async () => flushPromises());
    await expect(resume).resolves.toBeUndefined();
    expect(
      sdkMocks.MockDaemonSessionClient.resume.mock.calls[0]?.[2],
    ).not.toHaveProperty('liveReplayMode');
    sdkMocks.MockDaemonSessionClient.load.mockClear();
    sdkMocks.MockDaemonSessionClient.resume.mockClear();
    sdkMocks.MockDaemonSessionClient.load.mockResolvedValueOnce(
      createMockSession({
        sessionId: 'session-a',
        clientId: 'client-b',
        replaySnapshot: createTextReplaySnapshot('reloaded transcript'),
      }),
    );

    await act(async () => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect
          sessionId="session-a"
          clientId="client-b"
        >
          <Harness />
        </DaemonSessionProvider>,
      );
      await flushPromises();
    });

    expect(sdkMocks.MockDaemonSessionClient.resume).not.toHaveBeenCalled();
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledOnce();
    expect(sdkMocks.MockDaemonSessionClient.load.mock.calls[0]?.[3]).toBe(
      'client-b',
    );
  });

  it.each([
    {
      displayName: 'Renamed session',
      sessionContext: { kind: 'workspace' as const, cwd: '/mock-workspace' },
    },
    {
      displayName: '',
      sessionContext: { kind: 'workspace' as const, cwd: '/mock-workspace' },
    },
    {
      displayName: 'Standalone title',
      sessionContext: { kind: 'standalone' as const },
    },
    { displayName: 'Live title', sessionContext: { kind: 'live' as const } },
  ])(
    'captures $sessionContext.kind target and current metadata ($displayName) after a live terminal',
    async ({ displayName, sessionContext }) => {
      if (sessionContext.kind === 'live') {
        sdkMocks.capabilities.mockResolvedValue({
          workspaceCwd: '/primary',
          features: ['multi_workspace_sessions'],
          workspaces: [
            { id: 'primary', cwd: '/primary', primary: true, trusted: true },
            {
              id: 'live',
              cwd: '/mock-workspace',
              kind: 'live',
              primary: false,
              trusted: true,
            },
          ],
        });
      }
      const terminal: DaemonEvent = {
        id: 2,
        v: 1,
        type: 'turn_complete',
        data: {
          sessionId: 'session-1',
          promptId: 'live',
          stopReason: 'end_turn',
        },
      };
      const go = createDeferred<void>();
      let store: DaemonTranscriptStore | undefined;
      let actions: DaemonUiSessionActions | undefined;
      let snapshotAtNotification: unknown;
      const notify = vi.fn(() => {
        snapshotAtNotification = store?.getSnapshot();
      });
      const observer = createTurnNotificationObserver(notify);
      sdkMocks.sessions.push(
        createMockSession({
          state: { displayName: 'Original title' },
          submitPrompt: vi.fn(async () => ({
            promptId: 'live',
            lastEventId: 2,
          })),
          replaySnapshot: {
            compactedReplay: [
              {
                ...terminal,
                data: { ...(terminal.data as object), promptId: 'history' },
              },
            ],
            liveJournal: [],
          },
          async *events(opts) {
            await go.promise;
            yield {
              id: 3,
              v: 1,
              type: 'session_update',
              promptId: 'live',
              data: {
                sessionId: 'session-1',
                promptId: 'live',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'final answer' },
                },
              },
            };
            yield {
              id: 4,
              v: 1,
              type: 'session_metadata_updated',
              data: { sessionId: 'session-1', displayName },
            };
            yield { ...terminal, id: 5 };
            yield { ...terminal, id: 6 };
            yield* createIdleEvents()(opts);
          },
        }),
      );
      function Harness() {
        store = useDaemonTranscriptStore();
        actions = useDaemonActions();
        return null;
      }
      await renderWithProvider(
        <Harness />,
        { autoConnect: true, suppressOwnUserEcho: true, sessionContext },
        observer,
      );
      expect(notify).not.toHaveBeenCalled();
      let submitted: Promise<unknown> | undefined;
      await act(async () => {
        submitted = requireActions(actions).sendPrompt(
          'Local request\nExtra context',
        );
        await flushPromises();
      });
      expect(
        store?.getSnapshot().blocks.find((block) => block.kind === 'user')
          ?.promptId,
      ).toBe('live');
      await act(async () => {
        go.resolve();
        await flushPromises();
      });
      await submitted;
      expect(notify).toHaveBeenCalledOnce();
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({
          outcome: 'completed',
          sessionTitle: displayName || 'Local request',
          promptText: 'Local request\nExtra context',
          responseText: 'final answer',
          target: {
            sessionId: 'session-1',
            sessionContext,
          },
        }),
      );
      expect(JSON.stringify(snapshotAtNotification)).toContain('final answer');
    },
  );

  it('retains a live admitted prompt across epoch reset and settles it from replay', async () => {
    const reloaded = createDeferred<void>();
    const notify = vi.fn();
    const observer = createTurnNotificationObserver(notify);
    sdkMocks.sessions.push(
      createMockSession({
        state: { displayName: 'Previous title' },
        hasActivePrompt: true,
        async *events() {
          yield {
            id: 1,
            v: 1,
            type: 'pending_prompt_started',
            data: {
              sessionId: 'session-1',
              promptId: 'known',
              text: 'request',
            },
          };
          yield {
            id: 2,
            v: 1,
            type: 'state_resync_required',
            data: { reason: 'epoch_reset' },
          };
        },
      }),
      createMockSession({
        state: { displayName: 'Restored title' },
        replaySnapshot: {
          compactedReplay: [
            {
              id: 2,
              v: 1,
              type: 'session_update',
              promptId: 'known',
              data: {
                sessionId: 'session-1',
                promptId: 'known',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'Recovered answer' },
                },
              },
            },
            {
              id: 3,
              v: 1,
              type: 'turn_complete',
              data: {
                sessionId: 'session-1',
                promptId: 'unknown',
                stopReason: 'end_turn',
              },
            },
            {
              id: 4,
              v: 1,
              type: 'turn_complete',
              data: {
                sessionId: 'session-1',
                promptId: 'known',
                stopReason: 'end_turn',
              },
            },
          ],
          liveJournal: [],
        },
        events: createPendingEvents(reloaded),
      }),
    );
    await renderWithProvider(
      null,
      { autoConnect: true, reconnectDelayMs: 1, maxReconnectDelayMs: 1 },
      observer,
    );
    await act(async () => {
      await reloaded.promise;
      await flushPromises();
    });
    expect(notify).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'completed',
        sessionTitle: 'Restored title',
        promptText: 'request',
        responseText: 'Recovered answer',
      }),
    );
    expect(notify.mock.calls[0]?.[0].key).toContain('known');
    expect(notify.mock.calls[0]?.[0].key).not.toContain('unknown');
  });

  describe('continuation recovery and notifications', () => {
    beforeEach(() => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 204 })),
      );
    });

    it.each(['setModel', 'getContext'] as const)(
      'preserves terminal recovery after delayed %s context',
      async (action) => {
        const sessionId = `recovery-context-${action}`;
        const finish = createDeferred<void>();
        const delayed =
          createDeferred<Awaited<ReturnType<MockSession['context']>>>();
        const initial = {
          v: 1 as const,
          sessionId,
          workspaceCwd: '/mock-workspace',
          state: { models: { currentModelId: 'model-a' }, configOptions: [] },
          recovery: { kind: 'clean' as const, canContinue: false },
        };
        const latest = {
          kind: 'interrupted_prompt' as const,
          canContinue: true,
        };
        const context = vi
          .fn()
          .mockResolvedValueOnce(initial)
          .mockReturnValueOnce(delayed.promise)
          .mockResolvedValue({
            ...initial,
            state: { models: { currentModelId: 'model-b' }, configOptions: [] },
            recovery: latest,
          });
        sdkMocks.sessions.push(
          createMockSession({
            sessionId,
            context,
            async *events(opts) {
              await finish.promise;
              yield {
                v: 1,
                id: 11,
                type: 'pending_prompt_started',
                data: { sessionId, promptId: 'new-turn' },
              };
              yield {
                v: 1,
                id: 12,
                type: 'turn_error',
                data: {
                  sessionId,
                  promptId: 'new-turn',
                  message: 'interrupted',
                },
              };
              yield* createIdleEvents()(opts);
            },
          }),
        );
        let actions: DaemonSessionActions | undefined;
        let connection: DaemonConnectionState | undefined;
        function Harness() {
          actions = useDaemonActions();
          connection = useDaemonConnection();
          return null;
        }
        await renderWithProvider(<Harness />, { autoConnect: true });
        let pending!: Promise<unknown>;
        await act(async () => {
          pending =
            action === 'setModel'
              ? requireActions(actions).setModel('model-b')
              : requireActions(actions).getContext();
          await flushPromises();
        });
        expect(context).toHaveBeenCalledTimes(2);
        await act(async () => {
          finish.resolve();
          await flushPromises();
        });
        expect(context).toHaveBeenCalledTimes(4);
        expect(connection?.context?.recovery).toEqual(latest);
        await act(async () => {
          delayed.resolve({
            ...initial,
            state: { models: { currentModelId: 'model-b' }, configOptions: [] },
          });
          await pending;
          await flushPromises();
        });
        expect(connection?.currentModel).toBe('model-b');
        expect(connection?.context?.state).toEqual({
          models: { currentModelId: 'model-b' },
          configOptions: [],
        });
        expect(connection?.context?.recovery).toEqual(latest);
      },
    );

    it.each(
      (
        [
          'before-resync',
          'before-resync-newer-turn',
          'during-reconnect',
          'during-reconnect-newer-turn',
          'after-snapshot',
          'after-history',
          'after-newer-turn',
          'after-newer-terminal',
          'after-live-terminal',
        ] as const
      ).flatMap((timing) =>
        (['turn_complete', 'turn_error'] as const).map((terminalType) => ({
          timing,
          terminalType,
        })),
      ),
    )(
      'settles and notifies continuation with $timing admission and $terminalType',
      async ({ timing, terminalType }) => {
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => new Response(null, { status: 204 })),
        );
        const newerTerminal = timing === 'after-newer-terminal';
        const earlyAck =
          timing === 'before-resync' || timing === 'before-resync-newer-turn';
        const reconnectAck =
          timing === 'during-reconnect' ||
          timing === 'during-reconnect-newer-turn';
        const newerTurn =
          timing === 'after-newer-turn' ||
          timing === 'before-resync-newer-turn' ||
          timing === 'during-reconnect-newer-turn' ||
          newerTerminal;
        const sessionId = `notification-probe-${timing}-${terminalType}`;
        const accepted = {
          accepted: true as const,
          interruption: 'interrupted_prompt' as const,
          promptId: 'continued',
          lastEventId: 10,
          eventEpoch: 'epoch-1',
        };
        const admission = createDeferred<typeof accepted>();
        const resync = createDeferred<void>();
        const reloadStarted = createDeferred<void>();
        const allowReload = createDeferred<void>();
        const reloaded = createDeferred<void>();
        const liveTerminal = createDeferred<void>();
        const notify = vi.fn();
        const observer = createTurnNotificationObserver(notify);
        const admitted = vi.spyOn(observer, 'admit');
        const context: DaemonSessionContextStatus = {
          v: 1,
          sessionId,
          workspaceCwd: '/mock-workspace',
          state: {},
          recovery: { kind: 'interrupted_prompt', canContinue: true },
        };
        const continued = vi.fn(() => admission.promise);
        const terminal = (promptId: string, id: number): DaemonEvent => ({
          v: 1,
          id,
          type: terminalType,
          data: {
            sessionId,
            promptId,
            stopReason: 'end_turn',
            message: 'interrupted',
          },
        });
        const firstSession = Object.assign(
          createMockSession({
            sessionId,
            lastEventId: 10,
            context: vi.fn(async () => ({ ...context })),
            async *events(opts) {
              yield {
                v: 1,
                type: 'replay_complete',
                data: { sessionId, lastEventId: 10 },
              };
              await resync.promise;
              if (opts?.signal?.aborted) return;
              yield {
                v: 1,
                type: 'state_resync_required',
                data: {
                  reason: 'ring_evicted',
                  lastDeliveredId: 10,
                  earliestAvailableId: 12,
                },
              };
            },
          }),
          { continueSession: continued },
        );
        const secondSession = createMockSession({
          sessionId,
          lastEventId: newerTurn ? 16 : 14,
          hasActivePrompt: newerTurn,
          context: vi.fn(async () => ({
            ...context,
            recovery:
              terminalType === 'turn_complete'
                ? { kind: 'clean' as const, canContinue: false }
                : { kind: 'interrupted_prompt' as const, canContinue: true },
          })),
          replaySnapshot: {
            compactedReplay: [
              terminal('history', 12),
              ...(timing === 'after-history' || timing === 'after-live-terminal'
                ? []
                : [terminal('continued', 13), terminal('continued', 14)]),
            ],
            liveJournal: newerTurn
              ? [
                  {
                    v: 1,
                    id: 15,
                    type: 'pending_prompt_started',
                    data: { sessionId, promptId: 'queued-Q' },
                  },
                  {
                    v: 1,
                    id: 16,
                    type: 'session_update',
                    data: {
                      sessionId,
                      promptId: 'queued-Q',
                      update: {
                        sessionUpdate: 'agent_message_chunk',
                        content: { type: 'text', text: 'Q still streaming' },
                      },
                    },
                  },
                ]
              : [],
          },
          async *events(opts) {
            reloaded.resolve();
            await liveTerminal.promise;
            if (opts?.signal?.aborted) return;
            yield terminal(newerTurn ? 'queued-Q' : 'continued', 17);
            yield terminal(newerTurn ? 'queued-Q' : 'continued', 18);
            yield* createIdleEvents()(opts);
          },
        });
        sdkMocks.capabilities.mockResolvedValue({
          workspaceCwd: '/mock-workspace',
          features: ['session_turn_navigation'],
        });
        sdkMocks.sessions.push(firstSession);
        let actions: DaemonSessionActions | undefined;
        let connection: DaemonConnectionState | undefined;
        let streaming: ReturnType<typeof useDaemonStreamingState> | undefined;
        let store: DaemonTranscriptStore | undefined;
        let navigation: DaemonTurnNavigationSnapshot | undefined;
        let result: 'pending' | 'resolved' | 'rejected' = 'pending';
        let errorMessage: string | undefined;
        let pending: Promise<void> | undefined;
        function Harness() {
          actions = useDaemonActions();
          connection = useDaemonConnection();
          streaming = useDaemonStreamingState();
          store = useDaemonTranscriptStore();
          navigation = useDaemonTurnNavigationState();
          return (
            <I18nProvider language="en">
              <SessionRecoveryBanner />
            </I18nProvider>
          );
        }
        try {
          await renderWithProvider(
            <Harness />,
            { autoConnect: true, reconnectDelayMs: 1, maxReconnectDelayMs: 1 },
            observer,
          );
          expect(container!.querySelector('button')?.textContent).toBe(
            'Continue execution',
          );
          const appendUser = vi.spyOn(store!, 'appendLocalUserMessage');
          sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
            async () => {
              reloadStarted.resolve();
              await allowReload.promise;
              secondSession.client = firstSession.client;
              return secondSession;
            },
          );
          await act(async () => {
            pending = requireActions(actions)
              .continueSession()
              .then(
                () => {
                  result = 'resolved';
                },
                (error: unknown) => {
                  result = 'rejected';
                  errorMessage =
                    error instanceof Error ? error.message : String(error);
                },
              );
            await flushPromises();
            if (earlyAck) {
              admission.resolve(accepted);
              await flushPromises();
            }
          });
          expect(continued).toHaveBeenCalledOnce();
          await act(async () => {
            resync.resolve();
            await reloadStarted.promise;
            await flushPromises();
          });
          expect(connection?.status).toBe('connecting');
          if (reconnectAck) {
            await act(async () => {
              admission.resolve(accepted);
              await flushPromises();
            });
          }
          await act(async () => {
            allowReload.resolve();
            await reloaded.promise;
            await flushPromises();
          });
          expect(secondSession.consumeReplaySnapshot).toHaveBeenCalledOnce();
          if (newerTerminal || timing === 'after-live-terminal') {
            await act(async () => {
              liveTerminal.resolve();
              await flushPromises();
            });
            expect(result).toBe('pending');
          }
          const activeBeforeAck = store!.getSnapshot().activeAssistantBlockId;
          if (newerTurn && !newerTerminal) {
            expect(activeBeforeAck).toBeDefined();
            expect(streaming).toBe('responding');
          }
          if (
            timing === 'after-snapshot' ||
            timing === 'after-history' ||
            timing === 'after-live-terminal' ||
            (newerTurn && !earlyAck && !reconnectAck)
          ) {
            await act(async () => {
              admission.resolve(accepted);
              await flushPromises();
            });
          }
          if (timing === 'after-history') {
            expect(result).toBe('pending');
            expect(streaming).toBe('responding');
            expect(notify).not.toHaveBeenCalled();
            await act(async () => {
              liveTerminal.resolve();
              await flushPromises();
            });
          }
          expect(appendUser).not.toHaveBeenCalled();
          expect(firstSession.submitPrompt).not.toHaveBeenCalled();
          expect(secondSession.submitPrompt).not.toHaveBeenCalled();
          expect(navigation?.provisionalTurns).toEqual([]);
          expect(continued).toHaveBeenCalledOnce();
          expect(admitted).toHaveBeenCalledOnce();
          expect(errorMessage).toBe(
            terminalType === 'turn_error' ? 'interrupted' : undefined,
          );
          expect(result).toBe(
            terminalType === 'turn_complete' ? 'resolved' : 'rejected',
          );
          expect(streaming).toBe(
            newerTurn && !newerTerminal ? 'responding' : 'idle',
          );
          if (newerTurn && !newerTerminal) {
            expect(store!.getSnapshot().activeAssistantBlockId).toBe(
              activeBeforeAck,
            );
            expect(
              store!
                .getSnapshot()
                .blocks.find((block) => block.id === activeBeforeAck),
            ).toMatchObject({ streaming: true });
          }
          const ownNotifications = notify.mock.calls
            .map(([notification]) => notification)
            .filter(
              (notification) => JSON.parse(notification.key)[1] === 'continued',
            );
          expect(ownNotifications).toHaveLength(1);
          expect(ownNotifications[0]).toMatchObject({
            outcome: terminalType === 'turn_complete' ? 'completed' : 'failed',
          });
          if (!newerTerminal) expect(notify).toHaveBeenCalledOnce();
          if (newerTurn) {
            await act(async () => {
              liveTerminal.resolve();
              await flushPromises();
            });
            expect(streaming).toBe('idle');
            expect(store!.getSnapshot().activeAssistantBlockId).toBeUndefined();
          }
        } finally {
          await act(async () => {
            if (result === 'pending') await requireActions(actions).cancel();
            root?.unmount();
            root = null;
            resync.resolve();
            allowReload.resolve();
            liveTerminal.resolve();
            admission.resolve(accepted);
            await flushPromises();
          });
          await pending;
        }
      },
    );
  });

  it.each(['no-resync', 'after-reattach', 'during-reconnect'] as const)(
    'settles a continuation failure at %s without a phantom active turn',
    async (timing) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 204 })),
      );
      const sessionId = `reconnect-probe-${timing}`;
      const admission = createDeferred<never>();
      const resync = createDeferred<void>();
      const reloadStarted = createDeferred<void>();
      const allowReload = createDeferred<void>();
      const reloaded = createDeferred<void>();
      const initial: DaemonSessionContextStatus = {
        v: 1,
        sessionId,
        workspaceCwd: '/mock-workspace',
        state: {},
        recovery: { kind: 'interrupted_prompt', canContinue: true },
      };
      const firstContext = vi.fn(async () => ({ ...initial }));
      const nextContext = vi.fn(async () => ({ ...initial }));
      const continued = vi.fn(() => admission.promise);
      const firstSession = Object.assign(
        createMockSession({
          sessionId,
          lastEventId: 10,
          context: firstContext,
          async *events(opts) {
            yield {
              v: 1,
              type: 'replay_complete',
              data: { sessionId, lastEventId: 10 },
            };
            await resync.promise;
            if (opts?.signal?.aborted) return;
            yield {
              v: 1,
              type: 'state_resync_required',
              data: {
                reason: 'ring_evicted',
                lastDeliveredId: 10,
                earliestAvailableId: 12,
              },
            };
          },
        }),
        { continueSession: continued },
      );
      const secondSession = createMockSession({
        sessionId,
        lastEventId: 12,
        hasActivePrompt: false,
        context: nextContext,
        async *events(opts) {
          yield {
            v: 1,
            type: 'replay_complete',
            data: { sessionId, lastEventId: 12 },
          };
          reloaded.resolve();
          yield* createIdleEvents()(opts);
        },
      });
      sdkMocks.sessions.push(firstSession);
      let connection: DaemonConnectionState | undefined;
      let notices: ReturnType<typeof useDaemonSessionNotices> | undefined;
      let streaming: ReturnType<typeof useDaemonStreamingState> | undefined;
      function Harness() {
        connection = useDaemonConnection();
        notices = useDaemonSessionNotices();
        streaming = useDaemonStreamingState();
        return (
          <I18nProvider language="en">
            <SessionRecoveryBanner />
          </I18nProvider>
        );
      }
      try {
        await renderWithProvider(<Harness />, {
          autoConnect: true,
          reconnectDelayMs: 1,
          maxReconnectDelayMs: 1,
        });
        expect(container!.querySelector('button')?.textContent).toBe(
          'Continue execution',
        );
        sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
          async () => {
            reloadStarted.resolve();
            await allowReload.promise;
            secondSession.client = firstSession.client;
            return secondSession;
          },
        );
        await act(async () => {
          container!.querySelector('button')!.click();
          await flushPromises();
        });
        expect(continued).toHaveBeenCalledOnce();
        if (timing !== 'no-resync') {
          await act(async () => {
            resync.resolve();
            await reloadStarted.promise;
            if (timing === 'after-reattach') {
              allowReload.resolve();
              await reloaded.promise;
            }
            await flushPromises();
          });
        }
        await act(async () => {
          admission.reject(new TypeError('Admission response lost'));
          await flushPromises();
        });
        if (timing === 'during-reconnect') {
          await act(async () => {
            allowReload.resolve();
            await reloaded.promise;
            await flushPromises();
          });
        }
        expect(streaming).toBe('idle');
        expect(notices?.notices).toEqual([
          expect.objectContaining({
            operation: 'continue_session',
            severity: 'error',
          }),
        ]);
        expect(connection?.status).toBe('connected');
        expect(continued).toHaveBeenCalledOnce();
        expect(firstSession.submitPrompt).not.toHaveBeenCalled();
        expect(secondSession.submitPrompt).not.toHaveBeenCalled();
        if (timing !== 'no-resync') {
          expect(container!.querySelector('button')?.textContent).toBe(
            'Continue execution',
          );
        } else {
          expect(container!.querySelector('[role="alert"]')).not.toBeNull();
        }
      } finally {
        // Nothing observes the continuation promise once the banner unmounts,
        // so the cleanup rejection needs its own handler.
        admission.promise.catch(() => undefined);
        await act(async () => {
          root?.unmount();
          root = null;
          resync.resolve();
          allowReload.resolve();
          admission.reject(new TypeError('probe cleanup'));
          await flushPromises();
        });
      }
    },
  );

  describe('continuation recovery ordering', () => {
    beforeEach(() => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 204 })),
      );
    });

    it.each([true, false])(
      'does not copy recovery from another session when a terminal races metadata (%s)',
      async (immediateTerminal) => {
        const first: DaemonSessionContextStatus = {
          v: 1,
          sessionId: 'recoverable-session',
          workspaceCwd: '/mock-workspace',
          state: {},
          recovery: { kind: 'interrupted_prompt', canContinue: true },
        };
        const second: DaemonSessionContextStatus = {
          ...first,
          sessionId: 'completed-session',
          recovery: { kind: 'clean', canContinue: false },
        };
        const terminalRead = createDeferred<DaemonSessionContextStatus>();
        const context = vi
          .fn()
          .mockResolvedValueOnce(second)
          .mockImplementation(() => terminalRead.promise);
        const continued = vi.fn();
        sdkMocks.sessions.push(
          createMockSession({
            sessionId: first.sessionId,
            context: vi.fn(async () => first),
          }),
          Object.assign(
            createMockSession({
              sessionId: second.sessionId,
              lastEventId: 10,
              context,
              async *events(opts) {
                if (immediateTerminal) {
                  yield {
                    v: 1,
                    id: 11,
                    type: 'turn_complete',
                    data: {
                      sessionId: second.sessionId,
                      promptId: 'completed',
                      stopReason: 'end_turn',
                    },
                  };
                }
                yield {
                  v: 1,
                  type: 'replay_complete',
                  data: { sessionId: second.sessionId },
                };
                yield* createIdleEvents()(opts);
              },
            }),
            { continueSession: continued },
          ),
        );
        let actions: DaemonSessionActions | undefined;
        let connection: DaemonConnectionState | undefined;
        function Harness() {
          actions = useDaemonActions();
          connection = useDaemonConnection();
          return (
            <I18nProvider language="en">
              <SessionRecoveryBanner />
            </I18nProvider>
          );
        }
        try {
          await renderWithProvider(<Harness />, { autoConnect: true });
          expect(container!.querySelector('button')?.textContent).toBe(
            'Continue execution',
          );
          let switched!: Promise<void>;
          await act(async () => {
            switched = requireActions(actions).loadSession(second.sessionId);
            await flushPromises();
          });
          await switched;
          expect(context).toHaveBeenCalledTimes(immediateTerminal ? 3 : 2);
          expect(connection?.context?.sessionId).toBe(second.sessionId);
          expect(connection?.context?.recovery).toEqual(second.recovery);
          expect(
            container!.querySelector('[data-testid="session-recovery-banner"]'),
          ).toBeNull();
          expect(continued).not.toHaveBeenCalled();
        } finally {
          await act(async () => {
            terminalRead.resolve(second);
            await flushPromises();
          });
        }
      },
    );

    it('retains reconnect recovery while approval configuration is pending', async () => {
      const sessionId = 'recovery-reconnect-config';
      const finish = createDeferred<void>();
      const close = createDeferred<void>();
      const resubscribed = createDeferred<void>();
      const replay = createDeferred<void>();
      const oldRead =
        createDeferred<Awaited<ReturnType<MockSession['context']>>>();
      const config = createDeferred<{ mode: string }>();
      const initial = {
        v: 1 as const,
        sessionId,
        workspaceCwd: '/mock-workspace',
        state: { modes: { currentModeId: 'default' } },
        recovery: { kind: 'clean' as const, canContinue: false },
      };
      const latest = {
        ...initial,
        recovery: { kind: 'interrupted_prompt' as const, canContinue: true },
      };
      const context = vi
        .fn()
        .mockResolvedValueOnce(initial)
        .mockReturnValueOnce(oldRead.promise)
        .mockResolvedValue(latest);
      const events = vi.fn(async function* (
        opts: { signal?: AbortSignal } = {},
      ) {
        if (events.mock.calls.length === 1) {
          await finish.promise;
          yield {
            v: 1 as const,
            id: 11,
            type: 'turn_error' as const,
            data: { sessionId, promptId: 'failed', message: 'interrupted' },
          };
          await close.promise;
          return;
        }
        resubscribed.resolve();
        await replay.promise;
        yield {
          v: 1 as const,
          type: 'replay_complete' as const,
          data: { sessionId },
        };
        yield* createIdleEvents()(opts);
      });
      const session = createMockSession({ sessionId, context, events });
      sdkMocks.sessions.push(session);
      let actions: DaemonSessionActions | undefined;
      let connection: DaemonConnectionState | undefined;
      function Harness() {
        actions = useDaemonActions();
        connection = useDaemonConnection();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      });
      vi.mocked(session.client!.setSessionApprovalMode).mockReturnValueOnce(
        config.promise,
      );
      let changing!: Promise<unknown>;
      await act(async () => {
        changing = requireActions(actions).setApprovalMode('auto-edit');
        finish.resolve();
        await flushPromises();
      });
      expect(context).toHaveBeenCalledTimes(2);
      await act(async () => {
        close.resolve();
        await resubscribed.promise;
        await flushPromises();
      });
      expect(context).toHaveBeenCalledTimes(3);
      expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledOnce();
      await act(async () => {
        config.resolve({ mode: 'auto-edit' });
        await changing;
        oldRead.resolve(latest);
        await flushPromises();
      });
      expect(connection?.currentMode).toBe('default');
      expect(connection?.context?.recovery).toEqual(latest.recovery);
      context.mockResolvedValue({
        ...latest,
        state: { modes: { currentModeId: 'auto-edit' } },
      });
      await act(async () => {
        replay.resolve();
        await flushPromises();
      });
      expect(context).toHaveBeenCalledTimes(4);
      expect(connection?.currentMode).toBe('auto-edit');
      expect(connection?.context?.recovery).toEqual(latest.recovery);
    });

    it('keeps unknown admission disabled after an older terminal read resolves', async () => {
      const sessionId = 'recovery-old-terminal';
      const finish = createDeferred<void>();
      const oldRead =
        createDeferred<Awaited<ReturnType<MockSession['context']>>>();
      const initial = {
        v: 1 as const,
        sessionId,
        workspaceCwd: '/mock-workspace',
        state: { models: { currentModelId: 'model-a' } },
        recovery: { kind: 'interrupted_prompt' as const, canContinue: true },
      };
      const latest = {
        ...initial,
        state: { models: { currentModelId: 'model-b' } },
        recovery: { kind: 'interrupted_prompt' as const, canContinue: true },
      };
      const context = vi
        .fn()
        .mockResolvedValueOnce(initial)
        .mockReturnValueOnce(oldRead.promise)
        .mockResolvedValue(latest);
      const continued = vi
        .fn()
        .mockRejectedValue(new TypeError('fetch failed'));
      sdkMocks.sessions.push(
        Object.assign(
          createMockSession({
            sessionId,
            context,
            async *events(opts) {
              await finish.promise;
              yield {
                v: 1,
                id: 11,
                type: 'turn_error',
                data: { sessionId, promptId: 'failed', message: 'interrupted' },
              };
              yield* createIdleEvents()(opts);
            },
          }),
          { continueSession: continued },
        ),
      );
      let actions: DaemonSessionActions | undefined;
      let connection: DaemonConnectionState | undefined;
      function Harness() {
        actions = useDaemonActions();
        connection = useDaemonConnection();
        return null;
      }
      await renderWithProvider(<Harness />, { autoConnect: true });
      await act(async () => {
        finish.resolve();
        await flushPromises();
      });
      expect(context).toHaveBeenCalledTimes(3);
      await act(async () => {
        await requireActions(actions).setModel('model-b');
      });
      expect(connection?.context?.recovery?.canContinue).toBe(true);
      await act(async () => {
        await expect(requireActions(actions).continueSession()).rejects.toThrow(
          'fetch failed',
        );
      });
      expect(connection?.context?.recovery?.canContinue).toBe(false);
      await act(async () => {
        oldRead.resolve(latest);
        await flushPromises();
      });
      const recoveryAfterOldRead = connection?.context?.recovery;
      let second: unknown;
      await act(async () => {
        second = await requireActions(actions)
          .continueSession()
          .catch((error: unknown) => error);
      });
      expect(recoveryAfterOldRead?.canContinue).toBe(false);
      expect(continued).toHaveBeenCalledOnce();
      expect(second).toMatchObject({
        message: expect.stringContaining('no resumable interrupted turn'),
      });
    });
    it.each(['rejection-first', 'terminal-first'] as const)(
      'keeps the later terminal recovery when %s completes',
      async (order) => {
        const sessionId = 'recovery-rejection-order';
        const finish = createDeferred<void>();
        const rejectedRead =
          createDeferred<Awaited<ReturnType<MockSession['context']>>>();
        const terminalRead =
          createDeferred<Awaited<ReturnType<MockSession['context']>>>();
        const initial = {
          v: 1 as const,
          sessionId,
          workspaceCwd: '/mock-workspace',
          state: {},
          recovery: { kind: 'interrupted_prompt' as const, canContinue: true },
        };
        const context = vi
          .fn()
          .mockResolvedValueOnce(initial)
          .mockReturnValueOnce(rejectedRead.promise)
          .mockReturnValueOnce(terminalRead.promise)
          .mockResolvedValue(initial);
        const continued = vi.fn(async () => ({
          accepted: false,
          interruption: 'none',
        }));
        sdkMocks.sessions.push(
          Object.assign(
            createMockSession({
              sessionId,
              context,
              async *events(opts) {
                await finish.promise;
                yield {
                  v: 1,
                  id: 11,
                  type: 'turn_error',
                  data: {
                    sessionId,
                    promptId: 'failed',
                    message: 'interrupted',
                  },
                };
                yield* createIdleEvents()(opts);
              },
            }),
            { continueSession: continued },
          ),
        );
        let actions: DaemonSessionActions | undefined;
        let connection: DaemonConnectionState | undefined;
        function Harness() {
          actions = useDaemonActions();
          connection = useDaemonConnection();
          return null;
        }
        await renderWithProvider(<Harness />, { autoConnect: true });
        let pending!: Promise<unknown>;
        await act(async () => {
          pending = requireActions(actions).continueSession();
          await flushPromises();
        });
        expect(context).toHaveBeenCalledTimes(2);
        await act(async () => {
          finish.resolve();
          await flushPromises();
        });
        expect(context).toHaveBeenCalledTimes(4);
        if (order === 'terminal-first') {
          await act(async () => {
            terminalRead.resolve(initial);
            await flushPromises();
          });
          expect(connection?.context?.recovery).toEqual(initial.recovery);
        }
        await act(async () => {
          rejectedRead.resolve({
            ...initial,
            recovery: { kind: 'clean', canContinue: false },
          });
          await pending;
          await flushPromises();
        });
        if (order === 'rejection-first') {
          expect(connection?.context?.recovery?.canContinue).toBe(false);
          await act(async () => {
            terminalRead.resolve(initial);
            await flushPromises();
          });
        }
        expect(connection?.context?.recovery).toEqual(initial.recovery);
        expect(continued).toHaveBeenCalledOnce();
      },
    );
  });

  describe('initial subscription recovery', () => {
    beforeEach(() => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 204 })),
      );
    });

    it.each([
      { terminalType: 'turn_error', history: false, approvalPending: false },
      { terminalType: 'turn_complete', history: false, approvalPending: false },
      { terminalType: 'turn_error', history: true, approvalPending: false },
      { terminalType: 'turn_error', history: false, approvalPending: true },
    ] as const)(
      'handles immediate $terminalType history=$history approvalPending=$approvalPending',
      async ({ terminalType, history, approvalPending }) => {
        const sessionId = `initial-recovery-${terminalType}-${history}-${approvalPending}`;
        const initial = {
          v: 1 as const,
          sessionId,
          workspaceCwd: '/mock-workspace',
          state: { modes: { currentModeId: 'default' } },
          recovery:
            terminalType === 'turn_error'
              ? { kind: 'clean' as const, canContinue: false }
              : { kind: 'interrupted_prompt' as const, canContinue: true },
        };
        const latest = {
          ...initial,
          recovery:
            terminalType === 'turn_error'
              ? { kind: 'interrupted_prompt' as const, canContinue: true }
              : { kind: 'clean' as const, canContinue: false },
        };
        const metadata = createDeferred<typeof initial>();
        const approval = createDeferred<{ mode: string }>();
        const replay = createDeferred<void>();
        // A daemon that confirmed an approval-mode write reports that mode on
        // every later context read. Reading this at call time (rather than
        // re-mocking after the write settles) keeps the post-write
        // reconciliation honest: it must not republish the pre-write mode.
        let confirmedMode = 'default';
        const context = vi
          .fn()
          .mockImplementationOnce(() =>
            approvalPending ? metadata.promise : Promise.resolve(initial),
          )
          .mockImplementation(async () => ({
            ...latest,
            state: { modes: { currentModeId: confirmedMode } },
          }));
        let actions: DaemonSessionActions | undefined;
        let connection: DaemonConnectionState | undefined;
        let firstEventSeen = false;
        const session = createMockSession({
          sessionId,
          lastEventId: 10,
          context,
          async *events(opts) {
            firstEventSeen = true;
            yield {
              v: 1,
              id: history ? 10 : 11,
              type: terminalType,
              data: {
                sessionId,
                promptId: 'first-terminal',
                stopReason: 'end_turn',
                message: 'interrupted',
              },
            };
            if (approvalPending) {
              await replay.promise;
              yield {
                v: 1,
                type: 'replay_complete',
                data: { sessionId },
              };
            }
            yield* createIdleEvents()(opts);
          },
        });
        sdkMocks.sessions.push(session);
        function Harness() {
          actions = useDaemonActions();
          connection = useDaemonConnection();
          return null;
        }
        await renderWithProvider(<Harness />, { autoConnect: true });
        if (approvalPending) {
          expect(context).toHaveBeenCalledOnce();
          expect(firstEventSeen).toBe(false);
          vi.mocked(session.client!.setSessionApprovalMode).mockReturnValueOnce(
            approval.promise,
          );
          let changing!: Promise<unknown>;
          await act(async () => {
            changing = requireActions(actions).setApprovalMode('auto-edit');
            metadata.resolve(initial);
            await flushPromises();
          });
          await act(async () => {
            confirmedMode = 'auto-edit';
            approval.resolve({ mode: 'auto-edit' });
            await changing;
            await flushPromises();
          });
          // The confirmed write must survive the load's late metadata: neither
          // the stale snapshot nor the post-write reconciliation may republish
          // the pre-write mode (#16065).
          expect(connection?.currentMode).toBe('auto-edit');
          expect(connection?.context?.recovery).toEqual(latest.recovery);
          await act(async () => {
            replay.resolve();
            await flushPromises();
          });
          expect(connection?.currentMode).toBe('auto-edit');
        }
        expect(firstEventSeen).toBe(true);
        // The confirmed approval write now also gets its post-write
        // reconciliation read: the config-sync domain survives the load's late
        // metadata instead of being recreated underneath it (#16065).
        expect(context).toHaveBeenCalledTimes(
          (history ? 1 : 2) + (approvalPending ? 2 : 0),
        );
        expect(connection?.context?.recovery).toEqual(
          history ? initial.recovery : latest.recovery,
        );
      },
    );
    it('keeps recovery support after an immediate start and later reconnect terminal', async () => {
      const sessionId = 'initial-recovery-start-reconnect';
      const close = createDeferred<void>();
      const resubscribed = createDeferred<void>();
      const initial = {
        v: 1 as const,
        sessionId,
        workspaceCwd: '/mock-workspace',
        state: {},
        recovery: { kind: 'interrupted_prompt' as const, canContinue: true },
      };
      const active = {
        ...initial,
        recovery: { ...initial.recovery, canContinue: false },
      };
      const context = vi
        .fn()
        .mockResolvedValueOnce(initial)
        .mockResolvedValueOnce(active)
        .mockResolvedValue(initial);
      const events = vi.fn(async function* (
        opts: { signal?: AbortSignal } = {},
      ) {
        if (events.mock.calls.length === 1) {
          yield {
            v: 1 as const,
            id: 11,
            type: 'pending_prompt_started' as const,
            data: { sessionId, promptId: 'first-turn' },
          };
          await close.promise;
          return;
        }
        resubscribed.resolve();
        yield {
          v: 1 as const,
          id: 12,
          type: 'turn_error' as const,
          data: { sessionId, promptId: 'first-turn', message: 'interrupted' },
        };
        yield* createIdleEvents()(opts);
      });
      sdkMocks.sessions.push(
        createMockSession({ sessionId, lastEventId: 10, context, events }),
      );
      let connection: DaemonConnectionState | undefined;
      function Harness() {
        connection = useDaemonConnection();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      });
      const recoveryAfterStart = connection?.context?.recovery;
      expect(context).toHaveBeenCalledOnce();
      await act(async () => {
        close.resolve();
        await resubscribed.promise;
        await flushPromises();
      });
      expect(recoveryAfterStart).toEqual(active.recovery);
      expect(context).toHaveBeenCalledTimes(3);
      expect(connection?.context?.recovery).toEqual(initial.recovery);
    });
  });

  it.each([
    'batched',
    'split',
    'no-new-work',
    'definite-rejection',
    'coalesced-failure',
  ] as const)(
    'reconciles continuation failure feedback after %s events',
    async (mode) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 204 })),
      );
      const sessionId = `banner-${mode}`;
      const start = createDeferred<void>();
      const finish = createDeferred<void>();
      const drained = createDeferred<void>();
      const admission = createDeferred<never>();
      const initial: DaemonSessionContextStatus = {
        v: 1,
        sessionId,
        workspaceCwd: '/mock-workspace',
        state: {},
        recovery: { kind: 'interrupted_prompt', canContinue: true },
      };
      const clean: DaemonSessionContextStatus = {
        ...initial,
        recovery: { kind: 'clean', canContinue: false },
      };
      const context = vi
        .fn()
        .mockResolvedValueOnce(initial)
        .mockResolvedValue(
          mode === 'definite-rejection'
            ? { ...initial, recovery: { ...initial.recovery! } }
            : clean,
        );
      const continued = vi.fn(() => admission.promise);
      const session = Object.assign(
        createMockSession({
          sessionId,
          lastEventId: 10,
          context,
          async *events(opts) {
            yield {
              v: 1,
              type: 'replay_complete',
              data: { sessionId, lastEventId: 10 },
            };
            await start.promise;
            yield {
              v: 1,
              id: 11,
              type: 'pending_prompt_started',
              originatorClientId: 'other-client',
              data: { sessionId, promptId: 'next-turn' },
            };
            if (mode === 'split') await finish.promise;
            yield {
              v: 1,
              id: 12,
              type: 'session_update',
              originatorClientId: 'other-client',
              data: {
                sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'Reconciled result' },
                },
              },
            };
            yield {
              v: 1,
              id: 13,
              type: 'turn_complete',
              originatorClientId: 'other-client',
              data: {
                sessionId,
                promptId: 'next-turn',
                stopReason: 'end_turn',
              },
            };
            drained.resolve();
            yield* createIdleEvents()(opts);
          },
        }),
        { continueSession: continued },
      );
      sdkMocks.sessions.push(session);
      let ownerGuard: ReturnType<typeof useDaemonSessionOwnerGuard> | undefined;
      let captureSpy: { mockRestore(): void } | undefined;
      let catchObserved = false;
      let connection: DaemonConnectionState | undefined;
      let streaming: ReturnType<typeof useDaemonStreamingState> | undefined;
      const committedStreaming: Array<typeof streaming> = [];
      function Harness() {
        ownerGuard = useDaemonSessionOwnerGuard();
        connection = useDaemonConnection();
        streaming = useDaemonStreamingState();
        const blocks = useDaemonTranscriptBlocks();
        useLayoutEffect(() => {
          committedStreaming.push(streaming);
        });
        return (
          <I18nProvider language="en">
            <SessionRecoveryBanner />
            <pre data-testid="reconciled-result">{JSON.stringify(blocks)}</pre>
          </I18nProvider>
        );
      }
      try {
        await renderWithProvider(<Harness />, { autoConnect: true });
        expect(continued).not.toHaveBeenCalled();
        if (mode === 'coalesced-failure') {
          const capture = ownerGuard!.capture.bind(ownerGuard);
          captureSpy = vi
            .spyOn(ownerGuard!, 'capture')
            .mockImplementation((...args) => {
              const owner = capture(...args);
              return {
                isCurrent: () => {
                  const current = owner.isCurrent();
                  if (!catchObserved) {
                    catchObserved = true;
                    queueMicrotask(() => start.resolve());
                  }
                  return current;
                },
              };
            });
          await act(async () => {
            container!.querySelector('button')!.click();
            await flushPromises();
          });
          expect(catchObserved).toBe(false);
        }
        const commitsBeforeFailure = committedStreaming.length;
        await act(async () => {
          if (mode !== 'coalesced-failure')
            container!.querySelector('button')!.click();
          admission.reject(
            mode === 'definite-rejection'
              ? new DaemonHttpError(403, undefined, 'Continuation rejected')
              : new TypeError('Admission response lost'),
          );
          if (mode === 'coalesced-failure') await drained.promise;
          await flushPromises();
        });
        if (mode !== 'coalesced-failure') {
          expect(container!.querySelector('[role="alert"]')?.textContent).toBe(
            'Could not continue the conversation.',
          );
        } else {
          expect(catchObserved).toBe(true);
          expect(
            new Set(committedStreaming.slice(commitsBeforeFailure)),
          ).toEqual(new Set(['idle']));
        }
        expect(connection?.context?.recovery?.canContinue).toBe(
          mode === 'definite-rejection',
        );
        expect(streaming).toBe('idle');
        const commitsBeforeWork = committedStreaming.length;
        if (
          mode === 'batched' ||
          mode === 'split' ||
          mode === 'coalesced-failure'
        ) {
          await act(async () => {
            start.resolve();
            if (mode === 'batched') await drained.promise;
            await flushTranscriptDispatch();
          });
          if (mode === 'split') {
            expect(streaming).toBe('waiting');
            await act(async () => {
              finish.resolve();
              await drained.promise;
              await flushTranscriptDispatch();
            });
          }
          expect(streaming).toBe('idle');
          expect(connection?.context?.recovery).toEqual(clean.recovery);
          expect(
            container!.querySelector('[data-testid="reconciled-result"]')
              ?.textContent,
          ).toContain('Reconciled result');
          expect(container!.querySelector('[role="alert"]')).toBeNull();
          if (mode === 'batched') {
            expect(
              new Set(committedStreaming.slice(commitsBeforeWork)),
            ).toEqual(new Set(['idle']));
          }
        } else {
          await act(async () => {
            await flushTranscriptDispatch();
          });
          expect(container!.querySelector('[role="alert"]')).not.toBeNull();
        }
        expect(continued).toHaveBeenCalledOnce();
        expect(context).toHaveBeenCalledTimes(mode === 'no-new-work' ? 2 : 3);
        expect(container!.querySelector('button') !== null).toBe(
          mode === 'definite-rejection',
        );
      } finally {
        await act(async () => {
          root?.unmount();
          root = null;
          start.resolve();
          finish.resolve();
          await flushPromises();
        });
        captureSpy?.mockRestore();
      }
    },
  );

  it.each(['observed-dedup', 'fresh-event-control'] as const)(
    'restores the button after two pre-admission cancellations (%s)',
    async (mode) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 204 })),
      );
      const sessionId = `cancel-${mode}`;
      const cancelled = [createDeferred<void>(), createDeferred<void>()];
      const delivered = [createDeferred<void>(), createDeferred<void>()];
      const initial = {
        v: 1 as const,
        sessionId,
        workspaceCwd: '/mock-workspace',
        state: {},
        recovery: { kind: 'interrupted_prompt' as const, canContinue: true },
      };
      const context = vi.fn(async () => ({
        ...initial,
        recovery: { ...initial.recovery },
      }));
      const continued = vi.fn(
        (signal?: AbortSignal) =>
          new Promise<never>((_resolve, reject) => {
            if (signal?.aborted) reject(signal.reason);
            else
              signal?.addEventListener('abort', () => reject(signal.reason), {
                once: true,
              });
          }),
      );
      let cancellations = 0;
      const session = Object.assign(
        createMockSession({
          sessionId,
          lastEventId: 10,
          context,
          cancel: vi.fn(async () => {
            const index = cancellations++;
            if (index === 0 || mode === 'fresh-event-control')
              cancelled[index]!.resolve();
          }),
          async *events(opts) {
            yield {
              v: 1,
              type: 'replay_complete',
              data: { sessionId, lastEventId: 10 },
            };
            for (let i = 0; i < cancelled.length; i++) {
              await cancelled[i]!.promise;
              yield {
                v: 1,
                id: 11 + i,
                type: 'prompt_cancelled',
                data: { sessionId },
                originatorClientId: 'client-1',
              };
              delivered[i]!.resolve();
            }
            yield* createIdleEvents()(opts);
          },
        }),
        { continueSession: continued },
      );
      sdkMocks.sessions.push(session);
      let actions: DaemonSessionActions | undefined;
      let connection: DaemonConnectionState | undefined;
      let streaming: ReturnType<typeof useDaemonStreamingState> | undefined;
      function Harness() {
        actions = useDaemonActions();
        connection = useDaemonConnection();
        streaming = useDaemonStreamingState();
        return (
          <I18nProvider language="en">
            <SessionRecoveryBanner />
          </I18nProvider>
        );
      }
      try {
        await renderWithProvider(<Harness />, { autoConnect: true });
        expect(context).toHaveBeenCalledTimes(2);
        expect(continued).not.toHaveBeenCalled();
        for (let i = 0; i < 2; i++) {
          expect(container!.querySelector('button')?.textContent).toBe(
            'Continue execution',
          );
          await act(async () => {
            container!.querySelector('button')!.click();
            await flushPromises();
          });
          expect(continued).toHaveBeenCalledTimes(i + 1);
          expect(connection?.context?.recovery?.canContinue).toBe(false);
          await act(async () => {
            await requireActions(actions).cancel();
            if (i === 0 || mode === 'fresh-event-control')
              await delivered[i]!.promise;
            await flushPromises();
          });
          expect(session.submitPrompt).not.toHaveBeenCalled();
          expect(streaming).toBe('idle');
          expect(connection?.context?.recovery?.canContinue).toBe(true);
          expect(container!.querySelector('button')?.textContent).toBe(
            'Continue execution',
          );
        }
      } finally {
        await act(async () => {
          root?.unmount();
          root = null;
          for (const event of cancelled) event.resolve();
          await flushPromises();
        });
      }
    },
  );

  it.each(['approval', 'question', 'no observer'] as const)(
    'flushes pending action projections only for a notification observer (%s)',
    async (kind) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 204 })),
      );
      const gate = createDeferred<void>();
      const consumed = createDeferred<void>();
      const notify = vi.fn();
      const session = createMockSession({
        sessionId: 'action-projection',
        async *events(opts) {
          yield {
            v: 1,
            type: 'replay_complete',
            data: { sessionId: 'action-projection' },
          };
          await gate.promise;
          yield {
            v: 1,
            type: 'permission_request',
            data: {
              sessionId: 'action-projection',
              requestId: 'pending-action',
              toolCall:
                kind === 'question'
                  ? {
                      _meta: { toolName: 'ask_user_question' },
                      rawInput: { questions: [{ question: 'Choose?' }] },
                    }
                  : { name: 'Bash', input: { command: 'echo hello' } },
              options: [
                { optionId: 'allow_once', label: 'Allow', kind: 'allow_once' },
              ],
            },
          };
          consumed.resolve();
          yield* createIdleEvents()(opts);
        },
      });
      sdkMocks.sessions.push(session);
      let store: DaemonTranscriptStore | undefined;
      function Harness() {
        store = useDaemonTranscriptStore();
        return null;
      }
      await renderWithProvider(
        <Harness />,
        { autoConnect: true },
        kind === 'no observer'
          ? undefined
          : createTurnNotificationObserver(notify),
      );
      vi.useFakeTimers();
      try {
        await act(async () => {
          gate.resolve();
          await consumed.promise;
          await flushPromises();
        });
        if (kind === 'no observer') {
          expect(
            store!
              .getSnapshot()
              .blocks.some((block) => block.kind === 'permission'),
          ).toBe(false);
          act(() => vi.advanceTimersByTime(16));
          expect(
            store!
              .getSnapshot()
              .blocks.some((block) => block.kind === 'permission'),
          ).toBe(true);
        } else {
          expect(notify).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ outcome: kind }),
          );
          expect(
            store!
              .getSnapshot()
              .blocks.some((block) => block.kind === 'permission'),
          ).toBe(true);
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('toggles browser notifications without restarting the session stream', async () => {
    vi.stubGlobal('isSecureContext', true);
    vi.stubGlobal('crypto', webcrypto);
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    const notifications = vi.fn();
    vi.stubGlobal(
      'Notification',
      Object.assign(notifications, { permission: 'granted' }),
    );
    localStorage.setItem('qwen-code-web-shell-browser-notifications', 'true');
    const offGate = createDeferred<void>(),
      onGate = createDeferred<void>();
    const events = vi.fn(async function* (opts: { signal?: AbortSignal } = {}) {
      yield {
        type: 'replay_complete',
        data: { sessionId: 'active-toggle' },
      } as DaemonEvent;
      await offGate.promise;
      yield {
        type: 'turn_complete',
        data: {
          sessionId: 'active-toggle',
          promptId: 'off',
          stopReason: 'end_turn',
        },
      } as DaemonEvent;
      await onGate.promise;
      yield {
        type: 'turn_complete',
        data: {
          sessionId: 'active-toggle',
          promptId: 'on',
          stopReason: 'end_turn',
        },
      } as DaemonEvent;
      yield* createIdleEvents()(opts);
    });
    const session = createMockSession({ sessionId: 'active-toggle', events });
    sdkMocks.sessions.push(session);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const show = async (enabled: boolean) => {
      await act(async () => {
        root!.render(
          <BrowserTurnNotifications active={enabled} language="en">
            <DaemonSessionProvider
              baseUrl="http://127.0.0.1:4170"
              autoConnect
              sessionId="active-toggle"
            >
              <span>child</span>
            </DaemonSessionProvider>
          </BrowserTurnNotifications>,
        );
        await flushPromises();
      });
    };
    await show(true);
    await show(false);
    await act(async () => {
      offGate.resolve();
      await flushPromises();
    });
    expect(notifications).not.toHaveBeenCalled();
    await show(true);
    await act(async () => {
      onGate.resolve();
      await vi.waitFor(() => expect(notifications).toHaveBeenCalledOnce());
    });
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
    expect(events).toHaveBeenCalledTimes(1);
    expect(session.detach).not.toHaveBeenCalled();
    localStorage.removeItem('qwen-code-web-shell-browser-notifications');
  });
  it('preserves an event branch after same-workspace deferred clear', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/workspace-a',
      features: ['multi_workspace_sessions'],
      workspaces: [
        { id: 'a', cwd: '/workspace-a', primary: true, trusted: true },
        { id: 'b', cwd: '/workspace-b', primary: false, trusted: true },
      ],
    });
    const session = createMockSession({
      sessionId: 'session-a',
      workspaceCwd: '/workspace-a',
      events: async function* events(opts) {
        yield {
          v: 1,
          type: 'git_branch_changed',
          data: { workspaceCwd: '/workspace-a', branch: 'feature/x' },
        };
        yield* createIdleEvents()(opts);
      },
    });
    sdkMocks.sessions.push(session);
    let connection: DaemonConnectionState | undefined;
    let actions: DaemonSessionActions | undefined;
    function Harness() {
      connection = useDaemonConnection();
      actions = useDaemonActions();
      return null;
    }
    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
      workspaceCwd: '/workspace-a',
      autoReconnect: false,
      prefetchGitBranch: false,
    });
    await act(async () => {
      await flushPromises();
    });
    expect(connection).toMatchObject({
      status: 'connected',
      workspaceCwd: '/workspace-a',
    });
    await vi.waitFor(() => expect(connection?.gitBranch).toBe('feature/x'));
    await act(async () => {
      await actions?.clearSession();
      await flushPromises();
    });
    expect(connection?.sessionId).toBeUndefined();
    expect(connection?.workspaceCwd).toBe('/workspace-a');
    expect(connection?.gitBranch).toBe('feature/x');
    expect(sdkMocks.workspaceGit).not.toHaveBeenCalled();
  });
  it.each(['action', 'workspaceCwd', 'sessionContext'] as const)(
    'clears another workspace event branch during %s session switch',
    async (switchPath) => {
      sdkMocks.capabilities.mockResolvedValue({
        workspaceCwd: '/workspace-a',
        features: ['multi_workspace_sessions'],
        workspaces: [
          { id: 'a', cwd: '/workspace-a', primary: true, trusted: true },
          { id: 'b', cwd: '/workspace-b', primary: false, trusted: true },
        ],
      });
      const first = createMockSession({
        sessionId: 'session-a',
        workspaceCwd: '/workspace-a',
        events: async function* events(opts) {
          yield {
            v: 1,
            type: 'git_branch_changed',
            data: { workspaceCwd: '/workspace-a', branch: 'feature/x' },
          };
          yield* createIdleEvents()(opts);
        },
      });
      const second = createMockSession({
        sessionId: 'session-b',
        workspaceCwd: '/workspace-b',
      });
      sdkMocks.sessions.push(first, second);
      let connection: DaemonConnectionState | undefined;
      let actions: DaemonSessionActions | undefined;
      function Harness() {
        connection = useDaemonConnection();
        actions = useDaemonActions();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        sessionId: 'session-a',
        workspaceCwd: '/workspace-a',
        autoReconnect: false,
        prefetchGitBranch: false,
      });
      await act(async () => {
        await flushPromises();
      });
      expect(connection).toMatchObject({
        status: 'connected',
        workspaceCwd: '/workspace-a',
      });
      await vi.waitFor(() => expect(connection?.gitBranch).toBe('feature/x'));
      if (switchPath === 'action') {
        let loaded: Promise<void> | undefined;
        act(() => {
          loaded = actions!.loadSession('session-b', {
            workspaceCwd: '/workspace-b',
          });
        });
        await act(async () => {
          await flushPromises();
        });
        await loaded;
      } else {
        await act(async () => {
          root!.render(
            <DaemonSessionProvider
              baseUrl="http://127.0.0.1:4170"
              autoConnect
              autoReconnect={false}
              prefetchGitBranch={false}
              sessionId="session-b"
              {...(switchPath === 'workspaceCwd'
                ? { workspaceCwd: '/workspace-b' }
                : {
                    sessionContext: {
                      kind: 'workspace' as const,
                      cwd: '/workspace-b',
                    },
                  })}
            >
              <Harness />
            </DaemonSessionProvider>,
          );
          await flushPromises();
        });
      }
      await act(async () => {
        await flushPromises();
      });
      expect(connection?.sessionId).toBe('session-b');
      expect(connection?.workspaceCwd).toBe('/workspace-b');
      expect(connection?.gitBranch).not.toBe('feature/x');
      expect(sdkMocks.workspaceGit).not.toHaveBeenCalled();
    },
  );

  describe('Workflow mode synchronization', () => {
    function modeOptions(requested: boolean) {
      return [
        {
          id: 'workflow_mode',
          type: 'select',
          currentValue: requested ? 'on' : 'off',
          options: [{ value: 'off' }, { value: 'on' }],
          _meta: {
            'qwen.workflowMode': { available: true, effective: requested },
          },
        },
      ];
    }

    function modeContext(requested: boolean): DaemonSessionContextStatus {
      return {
        v: 1,
        sessionId: 'session-1',
        workspaceCwd: '/mock-workspace',
        state: { configOptions: modeOptions(requested) },
      };
    }

    async function mountWorkflow(session: MockSession) {
      sdkMocks.sessions.push(session);
      let connection: DaemonConnectionState | undefined;
      let actions: DaemonSessionActions | undefined;
      const observed: Array<boolean | undefined> = [];
      function Harness() {
        connection = useDaemonConnection();
        actions = useDaemonActions();
        observed.push(connection.workflowMode?.requested);
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        autoReconnect: false,
      });
      await act(async () => {
        await flushPromises();
      });
      return {
        getConnection: () => connection,
        getActions: () => requireActions(actions),
        observed,
      };
    }

    it('makes a cursorless stream ready from its epoch header without replay_complete', async () => {
      const context = vi.fn(async () => modeContext(true));
      const session = createMockSession({
        context,
        async *events(opts = {}) {
          opts.onEpoch?.('epoch-1');
          yield* createIdleEvents()(opts);
        },
      });
      const h = await mountWorkflow(session);
      expect(h.getConnection()).toMatchObject({
        workflowModeStatus: 'ready',
        workflowMode: { requested: true, available: true, effective: true },
      });
      expect(context).toHaveBeenCalledTimes(2);
    });

    it('uses a headerless first frame, accepts own config echoes, and rejects a pre-push context', async () => {
      const push = createDeferred<void>();
      const snapshot = createDeferred<void>();
      const omission = createDeferred<void>();
      const context = vi.fn(async () => modeContext(false));
      const session = createMockSession({
        context,
        async *events(opts = {}) {
          yield {
            v: 1,
            id: 1,
            type: 'session_snapshot',
            data: { sessionId: 'session-1' },
          };
          await push.promise;
          yield {
            v: 1,
            id: 2,
            type: 'session_update',
            originatorClientId: 'client-1',
            data: {
              update: {
                sessionUpdate: 'config_option_update',
                configOptions: modeOptions(true),
              },
            },
          };
          await snapshot.promise;
          yield {
            v: 1,
            id: 3,
            type: 'session_snapshot',
            data: { sessionId: 'session-1' },
          };
          await omission.promise;
          yield {
            v: 1,
            id: 4,
            type: 'session_update',
            data: { sessionUpdate: 'config_option_update', configOptions: [] },
          };
          yield* createIdleEvents()(opts);
        },
      });
      const h = await mountWorkflow(session);
      expect(h.getConnection()?.workflowModeStatus).toBe('ready');
      const old = createDeferred<DaemonSessionContextStatus>();
      context.mockReturnValueOnce(old.promise);
      let read: Promise<unknown> | undefined;
      await act(async () => {
        read = h.getActions().getContext();
        push.resolve();
        await flushPromises();
      });
      expect(h.getConnection()?.workflowMode?.requested).toBe(true);
      await act(async () => {
        old.resolve(modeContext(false));
        await read;
        snapshot.resolve();
        await flushPromises();
      });
      expect(h.getConnection()).toMatchObject({
        workflowModeStatus: 'ready',
        workflowMode: { requested: true },
      });
      await act(async () => {
        omission.resolve();
        await flushPromises();
      });
      expect(h.getConnection()?.workflowModeStatus).toBe('unsupported');
      expect(h.getConnection()?.workflowMode).toBeUndefined();
      expect(h.getConnection()?.context?.state.configOptions).toEqual([]);
      expect(context).toHaveBeenCalledTimes(3);
    });

    it('keeps the projected mode and raw config array aligned after a policy refresh', async () => {
      const reload = createDeferred<void>();
      const context = vi.fn(async () => modeContext(false));
      const session = createMockSession({
        context,
        async *events(opts = {}) {
          opts.onEpoch?.('epoch-1');
          await reload.promise;
          yield { v: 1, id: 1, type: 'settings_reloaded', data: {} };
          yield* createIdleEvents()(opts);
        },
      });
      const h = await mountWorkflow(session);
      expect(h.getConnection()?.workflowMode?.requested).toBe(false);
      expect(context).toHaveBeenCalledTimes(2);
      context.mockResolvedValue(modeContext(true));
      await act(async () => {
        reload.resolve();
        await flushPromises();
      });
      expect(h.getConnection()).toMatchObject({
        workflowModeStatus: 'ready',
        workflowMode: { requested: true, effective: true },
      });
      expect(h.getConnection()?.context?.state.configOptions).toEqual(
        modeOptions(true),
      );
      expect(context).toHaveBeenCalledTimes(3);
    });

    it.each(['success', 'rejected', 'wrong owner'] as const)(
      'settles a policy config read after newer recovery on %s',
      async (outcome) => {
        const reload = createDeferred<void>();
        const terminal = createDeferred<void>();
        const initial = {
          ...modeContext(false),
          recovery: { kind: 'clean' as const, canContinue: false },
        };
        const context = vi.fn(async () => initial);
        const session = createMockSession({
          context,
          async *events(opts = {}) {
            opts.onEpoch?.('epoch-1');
            await reload.promise;
            yield { v: 1, id: 1, type: 'settings_reloaded', data: {} };
            await terminal.promise;
            yield {
              v: 1,
              id: 2,
              type: 'turn_complete',
              data: {
                sessionId: 'session-1',
                promptId: 'turn-1',
                stopReason: 'end_turn',
              },
            };
            yield* createIdleEvents()(opts);
          },
        });
        const h = await mountWorkflow(session);
        await act(async () => {
          await vi.waitFor(() => expect(context).toHaveBeenCalledTimes(2));
        });
        const older = createDeferred<DaemonSessionContextStatus>();
        const policy = createDeferred<DaemonSessionContextStatus>();
        context
          .mockReturnValueOnce(older.promise as Promise<typeof initial>)
          .mockReturnValueOnce(policy.promise as Promise<typeof initial>);
        let pending: Promise<unknown>;
        await act(async () => {
          pending = h.getActions().getContext();
          reload.resolve();
          await vi.waitFor(() => expect(context).toHaveBeenCalledTimes(4));
        });
        await act(async () => {
          terminal.resolve();
          await vi.waitFor(() => expect(context).toHaveBeenCalledTimes(5));
        });
        await act(async () => {
          if (outcome === 'rejected') policy.reject(new Error('read failed'));
          else
            policy.resolve({
              ...modeContext(true),
              ...(outcome === 'wrong owner'
                ? { sessionId: 'another-owner' }
                : {}),
            });
          older.resolve(modeContext(false));
          await pending;
          await flushPromises();
        });
        expect(h.getConnection()?.workflowModeStatus).toBe(
          outcome === 'success' ? 'ready' : 'unknown',
        );
        expect(h.getConnection()?.workflowMode?.requested).toBe(
          outcome === 'success',
        );
        expect(h.getConnection()?.context?.recovery).toEqual(initial.recovery);
      },
    );

    it('ignores resumed config replay until the marker and reads the current value once', async () => {
      const marker = createDeferred<void>();
      const context = vi.fn(async () => modeContext(true));
      const session = createMockSession({
        lastEventId: 10,
        context,
        async *events(opts = {}) {
          opts.onEpoch?.('epoch-1');
          yield {
            v: 1,
            id: 11,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'config_option_update',
                configOptions: modeOptions(false),
              },
            },
          };
          await marker.promise;
          yield {
            v: 1,
            id: 12,
            type: 'replay_complete',
            data: { sessionId: 'session-1' },
          };
          yield* createIdleEvents()(opts);
        },
      });
      const h = await mountWorkflow(session);
      expect(h.getConnection()?.workflowModeStatus).toBe('syncing');
      expect(h.observed).not.toContain(false);
      expect(context).toHaveBeenCalledTimes(1);
      await act(async () => {
        marker.resolve();
        await flushPromises();
      });
      expect(h.getConnection()).toMatchObject({
        workflowModeStatus: 'ready',
        workflowMode: { requested: true },
      });
      expect(h.observed).not.toContain(false);
      expect(context).toHaveBeenCalledTimes(2);
    });
  });

  async function renderWithProvider(
    children: ReactNode,
    props: Partial<DaemonSessionProviderProps> = {},
    notifications?: TurnNotificationObserver,
    availability?: DaemonAvailability,
  ) {
    const defaultSessionId =
      props.autoConnect === true &&
      !Object.prototype.hasOwnProperty.call(props, 'sessionId') &&
      sdkMocks.sessions.length > 0
        ? sdkMocks.sessions[0]?.sessionId
        : undefined;

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const sessionProvider = (
      <DaemonSessionProvider
        baseUrl="http://127.0.0.1:4170"
        autoConnect={false}
        {...(defaultSessionId ? { sessionId: defaultSessionId } : {})}
        {...props}
      >
        {children}
      </DaemonSessionProvider>
    );
    const provider = availability ? (
      <DaemonAvailabilityContext.Provider value={availability}>
        {sessionProvider}
      </DaemonAvailabilityContext.Provider>
    ) : (
      sessionProvider
    );
    act(() => {
      root?.render(
        notifications ? (
          <TurnNotificationContext.Provider value={notifications}>
            {provider}
          </TurnNotificationContext.Provider>
        ) : (
          provider
        ),
      );
    });
    await act(async () => {
      await flushPromises();
    });
  }
});

function requireActions<T>(actions: T | undefined): T {
  if (!actions) throw new Error('actions were not initialized');
  return actions;
}

function createTextReplaySnapshot(text: string): MockSession['replaySnapshot'] {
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

function reasoningConfigOptions(currentValue: string): unknown[] {
  return [
    {
      id: 'reasoning_effort',
      currentValue,
      options: [
        { value: 'none' },
        { value: 'low' },
        { value: 'medium' },
        { value: 'xhigh' },
      ],
      _meta: {
        'qwenCode/reasoning': { defaultEffort: 'xhigh' },
      },
    },
  ];
}

function workspaceProvidersWithReasoningPreview() {
  return {
    v: 1,
    workspaceCwd: '/mock-workspace',
    initialized: true,
    current: { modelId: 'qwen3.8-max' },
    providers: [
      {
        kind: 'model_provider',
        status: 'ok',
        authType: 'qwen-oauth',
        current: true,
        models: [
          {
            modelId: 'qwen3.8-max',
            baseModelId: 'qwen3.8-max',
            name: 'Qwen 3.8 Max',
            isCurrent: true,
            isRuntime: false,
            configOptions: reasoningConfigOptions('xhigh'),
          },
        ],
      },
    ],
  };
}

function sessionContextWithModels(sessionId: string) {
  return {
    v: 1 as const,
    sessionId,
    workspaceCwd: '/mock-workspace',
    state: {
      models: {
        currentModelId: 'qwen3.8-max',
        availableModels: [
          {
            modelId: 'qwen3.8-max',
            baseModelId: 'qwen3.8-max',
            name: 'Qwen 3.8 Max',
            contextLimit: 131_072,
          },
        ],
      },
    },
  };
}

function createMockSession(opts: Partial<MockSession> = {}): MockSession {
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

function createIdleEvents(): MockSession['events'] {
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
function untilAborted(signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    signal?.addEventListener('abort', () => resolve(), { once: true });
  });
}

function createPendingEvents(
  started: ReturnType<typeof createDeferred<void>>,
): MockSession['events'] {
  return async function* pendingEvents(opts: { signal?: AbortSignal } = {}) {
    started.resolve();
    await untilAborted(opts.signal);
    yield* [];
  };
}

// Shared fixture for the resync-then-replay settlement tests: one submit
// bound to `prompt-1`, a live stream that reports `state_resync_required`
// once `resyncGate` resolves, and a reload whose snapshot carries the replayed
// terminal. Returning the sessions and gates together keeps the two settlement
// tests from re-inlining the snapshot literal; the submitter promise stays in
// the caller where it must be awaited.
function createResyncReplayFixture(opts: {
  sessionId: string;
  reason: string;
  terminalStopReason: 'end_turn' | 'cancelled';
}): {
  sessions: MockSession[];
  resyncGate: ReturnType<typeof createDeferred<void>>;
  reloaded: ReturnType<typeof createDeferred<void>>;
} {
  const resyncGate = createDeferred<void>();
  const reloaded = createDeferred<void>();
  const firstSession = createMockSession({
    sessionId: opts.sessionId,
    submitPrompt: vi.fn(async () => ({
      promptId: 'prompt-1',
      lastEventId: 9,
    })),
    events: async function* resyncRequiredAfterGate(
      eventOpts: { signal?: AbortSignal } = {},
    ) {
      await Promise.race([
        resyncGate.promise,
        new Promise<void>((resolve) =>
          eventOpts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        ),
      ]);
      if (eventOpts.signal?.aborted) return;
      yield {
        id: 10,
        v: 1,
        type: 'state_resync_required',
        data: { reason: opts.reason },
      } satisfies DaemonEvent;
    },
  });
  const compactedReplay: DaemonEvent[] = [
    {
      id: 11,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'replayed answer' },
        },
      },
    },
  ];
  compactedReplay.push({
    id: 12,
    v: 1,
    type: 'turn_complete',
    data: { promptId: 'prompt-1', stopReason: opts.terminalStopReason },
  });
  const reloadedSession = createMockSession({
    sessionId: opts.sessionId,
    events: createPendingEvents(reloaded),
    replaySnapshot: { compactedReplay, liveJournal: [] },
  });
  return { sessions: [firstSession, reloadedSession], resyncGate, reloaded };
}

function createTurnCompleteEvents(
  turnComplete: ReturnType<typeof createDeferred<void>>,
  promptId = 'prompt-1',
): MockSession['events'] {
  return async function* turnCompleteEvents(
    opts: { signal?: AbortSignal } = {},
  ) {
    await Promise.race([
      turnComplete.promise,
      new Promise<void>((resolve) =>
        opts.signal?.addEventListener('abort', () => resolve(), {
          once: true,
        }),
      ),
    ]);
    if (opts.signal?.aborted) return;
    yield {
      v: 1,
      id: 11,
      type: 'turn_complete',
      timestamp: '2025-01-01T00:00:00.000Z',
      sessionId: 'session-1',
      data: { promptId, stopReason: 'end_turn' },
    };
    await untilAborted(opts.signal);
  };
}

function createClosedEvents(): MockSession['events'] {
  return async function* closedEvents() {
    await Promise.resolve();
    yield* [];
  };
}

function createClosableEvents(): {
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

function createDeferred<T>(): {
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

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

// Transcript dispatch is batched onto a short timer so a burst of
// SSE events coalesces into one reducer pass. Stay-alive mock generators never
// end the consumer loop (which would flush synchronously), so tests that assert
// transcript state mid-stream drain the batched dispatch here.
// Two hops are required because the dispatch timer and the first timer can be
// registered from concurrently draining microtask chains in either order.
async function flushTranscriptDispatch(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 20));
  await new Promise((resolve) => setTimeout(resolve, 0));
  await Promise.resolve();
  await Promise.resolve();
}

async function wait(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function createAbortError(): Error {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}
