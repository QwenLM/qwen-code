/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockHistoryV2GoalBootstrap,
  mockRenderPreparedGoalUpdate,
  mockExtractDaemonTraceContext,
  mockConnectionState,
} from './acp-agent-mocks.js';
import { expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { runAcpAgent, selectVisibleHistoryRecords } from '../acpAgent.js';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';
import type { CliArgs } from '../../config/config.js';
import {
  SessionService,
  Storage,
  findBoundaryAtOrBefore,
  isReplayTurnStartType,
  ApprovalMode,
  type Config,
} from '@qwen-code/qwen-code-core';
import { AgentSideConnection } from '@agentclientprotocol/sdk';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import { loadCliConfig } from '../../config/config.js';
import { Session } from '../session/Session.js';

let capturedAgentFactory:
  | ((conn: { closed: Promise<void> }) => {
      initialize: (args: Record<string, unknown>) => Promise<unknown>;
      newSession: (args: Record<string, unknown>) => Promise<unknown>;
      loadSession: (args: Record<string, unknown>) => Promise<unknown>;
      resumeSession: (args: Record<string, unknown>) => Promise<unknown>;
      beginManagedShutdown: () => {
        configs: Config[];
        writerShutdown: Promise<void>;
      };
      cancel: (args: Record<string, unknown>) => Promise<unknown>;
    })
  | undefined;

let mockConfig: Config;
let lastSessionMock:
  | {
      getId: ReturnType<typeof vi.fn>;
      getConfig: ReturnType<typeof vi.fn>;
      sendAvailableCommandsUpdate: ReturnType<typeof vi.fn>;
      replayHistory: ReturnType<typeof vi.fn>;
      primeTurnFromHistory: ReturnType<typeof vi.fn>;
      publishRecoveredGoalState: ReturnType<typeof vi.fn>;
      renderLegacyGoalSupersession: ReturnType<typeof vi.fn>;
      primeRecoveredGoalPublication: ReturnType<typeof vi.fn>;
      primeTurnState: ReturnType<typeof vi.fn>;
      cumulativeUsage: {
        promptTokens: number;
        cachedTokens: number;
        candidateTokens: number;
        apiTimeMs: number;
      };
      installMods: ReturnType<typeof vi.fn>;
      installManagedConversationActivation: ReturnType<typeof vi.fn>;
      startCronScheduler: ReturnType<typeof vi.fn>;
      deferAutomaticWorkUntilCwdRestore: ReturnType<typeof vi.fn>;
      releaseAutomaticWorkAfterCwdRestore: ReturnType<typeof vi.fn>;
      enableLiveScreenContext: ReturnType<typeof vi.fn>;
      recoverMessageDeletionContext: ReturnType<typeof vi.fn>;
      assertCanStartTurn: ReturnType<typeof vi.fn>;
      beginClose: ReturnType<typeof vi.fn>;
      beginCloseIfAvailable: ReturnType<typeof vi.fn>;
      waitForCloseGateToRelease: ReturnType<typeof vi.fn>;
      waitForActiveTurnsToSettle: ReturnType<typeof vi.fn>;
      cancelMcpAppCalls: ReturnType<typeof vi.fn>;
      cancelPendingPrompt: ReturnType<typeof vi.fn>;
      cancelPromptAdmission: ReturnType<typeof vi.fn>;
      sendUpdate: ReturnType<typeof vi.fn>;
      dispose: ReturnType<typeof vi.fn>;
      shouldHintAskUserQuestionRestore?: ReturnType<typeof vi.fn>;
    }
  | undefined;
let processExitSpy: MockInstance<typeof process.exit>;
let stdinDestroySpy: MockInstance<typeof process.stdin.destroy>;
let stdoutDestroySpy: MockInstance<typeof process.stdout.destroy>;
let lastManagedConversationActivation: (() => Promise<void>) | undefined;

const mockArgv = {} as CliArgs;

beforeEach(() => {
  vi.clearAllMocks();
  mockArgv.restoreAskUserQuestion = undefined;
  mockHistoryV2GoalBootstrap.mockImplementation(
    (goalState: unknown, goalCause: unknown) =>
      goalState && goalCause
        ? {
            goalStatus: {
              kind: 'set',
              condition: 'restored goal',
            },
            goalState,
          }
        : undefined,
  );
  mockRenderPreparedGoalUpdate.mockResolvedValue({ updates: [] });
  mockExtractDaemonTraceContext.mockReturnValue(undefined);
  vi.mocked(Storage.getRuntimeBaseDir).mockReturnValue(
    '/tmp/qwen-runtime-test',
  );
  mockConnectionState.reset();
  lastSessionMock = undefined;
  lastManagedConversationActivation = undefined;
  capturedAgentFactory = undefined;

  vi.mocked(AgentSideConnection).mockImplementation((factory: unknown) => {
    capturedAgentFactory = factory as typeof capturedAgentFactory;
    return {
      get closed() {
        return mockConnectionState.promise;
      },
    } as unknown as InstanceType<typeof AgentSideConnection>;
  });

  mockConfig = {
    storage: {
      getProjectRoot: vi.fn().mockReturnValue('/tmp'),
      getProjectDir: vi.fn().mockReturnValue('/tmp'),
    },
    getTargetDir: vi.fn().mockReturnValue('/tmp'),
    initialize: vi.fn().mockResolvedValue(undefined),
    shutdown: vi.fn().mockResolvedValue(undefined),
    waitForMcpReady: vi.fn().mockResolvedValue(undefined),
    getHookSystem: vi.fn().mockReturnValue(undefined),
    getDisableAllHooks: vi.fn().mockReturnValue(false),
    hasHooksForEvent: vi.fn().mockReturnValue(false),
    getModel: vi.fn().mockReturnValue('test-model'),
    getModelsConfig: vi.fn().mockReturnValue({
      getCurrentAuthType: vi.fn().mockReturnValue('api-key'),
    }),
    refreshAuth: vi.fn().mockResolvedValue(undefined),
    closeSessionWriter: vi.fn().mockResolvedValue(undefined),
    getWorkspaceContext: vi.fn().mockReturnValue({}),
    getDebugMode: vi.fn().mockReturnValue(false),
  } as unknown as Config;

  processExitSpy = vi
    .spyOn(process, 'exit')
    .mockImplementation((() => undefined) as unknown as typeof process.exit);
  stdinDestroySpy = vi
    .spyOn(process.stdin, 'destroy')
    .mockImplementation(() => process.stdin);
  stdoutDestroySpy = vi
    .spyOn(process.stdout, 'destroy')
    .mockImplementation(() => process.stdout);
});

afterEach(() => {
  processExitSpy.mockRestore();
  stdinDestroySpy.mockRestore();
  stdoutDestroySpy.mockRestore();
});

function restoreModelHistoryFromMessages(messages: unknown[] = []): Array<{
  modelId: string;
  authType: string;
  baseUrl?: string;
  isRuntime?: boolean;
  at?: string;
}> {
  const history: Array<{
    modelId: string;
    authType: string;
    baseUrl?: string;
    isRuntime?: boolean;
    at?: string;
  }> = [];
  const add = (payload: unknown, at?: string) => {
    if (!payload || typeof payload !== 'object') return;
    const value = payload as Record<string, unknown>;
    if (typeof value['modelId'] !== 'string' || !value['modelId'].trim())
      return;
    if (typeof value['authType'] !== 'string' || !value['authType'].trim())
      return;
    if (value['baseUrl'] !== undefined && typeof value['baseUrl'] !== 'string')
      return;
    if (
      value['isRuntime'] !== undefined &&
      typeof value['isRuntime'] !== 'boolean'
    )
      return;
    const entry = {
      modelId: value['modelId'],
      authType: value['authType'],
      ...(typeof value['baseUrl'] === 'string'
        ? { baseUrl: value['baseUrl'] }
        : {}),
      ...(value['isRuntime'] === true ? { isRuntime: true } : {}),
      ...(at ? { at } : {}),
    };
    const last = history[history.length - 1];
    if (
      last &&
      last.modelId === entry.modelId &&
      last.authType === entry.authType &&
      (last.baseUrl ?? '') === (entry.baseUrl ?? '') &&
      Boolean(last.isRuntime) === Boolean(entry.isRuntime)
    ) {
      return;
    }
    history.push(entry);
    if (history.length > 20) history.shift();
  };
  for (const raw of messages) {
    if (!raw || typeof raw !== 'object') continue;
    const message = raw as Record<string, unknown>;
    if (message['subtype'] !== 'session_model') continue;
    const at =
      typeof message['timestamp'] === 'string'
        ? message['timestamp']
        : undefined;
    add(message['previousSessionModel'], at);
    add(message['systemPayload'], at);
  }
  return history;
}

function makeRestoreInnerConfig(
  opts: {
    resumedConversation?: { messages: unknown[] };
  } = {},
) {
  // Same registry seams `makeInnerConfig` carries: teardown removes a
  // hosted session's record before its Config shuts down, and a Config
  // that cannot answer would turn a clean shutdown into a failure.
  const registrySeams = {
    getCliVersion: vi.fn().mockReturnValue('9.9.9'),
    trackSessionRegistration: vi.fn(),
    updateSessionRegistryIpcPath: vi.fn().mockResolvedValue(undefined),
    unregisterSessionRegistry: vi.fn().mockResolvedValue(undefined),
    reassertSessionRegistryRecord: vi.fn().mockResolvedValue(undefined),
  };
  let approvalMode = ApprovalMode.DEFAULT;
  let prePlanMode: ApprovalMode | undefined;
  const modelHistory = restoreModelHistoryFromMessages(
    opts.resumedConversation?.messages,
  );
  const recording = {
    rebuildTurnBoundaries: vi.fn(),
    flush: vi.fn().mockResolvedValue(undefined),
    finalize: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
    hasWriteOwnership: vi.fn().mockReturnValue(false),
    recordSessionModel: vi.fn().mockResolvedValue(true),
    getModelHistory: vi.fn().mockReturnValue(modelHistory),
    recordSessionApprovalMode: vi.fn().mockResolvedValue(true),
    runWithWriteBarrier: vi.fn(
      async <T>(operation: () => Promise<T>): Promise<T> => operation(),
    ),
  };
  return {
    getModelProvidersConfig: vi.fn(),
    getProviderProtocolConfig: vi.fn().mockReturnValue({}),
    setImageModel: vi.fn(),
    ...registrySeams,
    initialize: vi.fn().mockResolvedValue(undefined),
    shutdown: vi.fn().mockResolvedValue(undefined),
    closeSessionWriter: vi.fn().mockResolvedValue(undefined),
    setSessionWriterReclaimPolicy: vi.fn(),
    setSessionWriterTakeoverPolicy: vi.fn(),
    setSessionSource: vi.fn(),
    setArtifactSnapshotsEnabled: vi.fn(),
    setGoalProposalHostSupported: vi.fn(),
    setAsyncUserQuestionHostSupported: vi.fn(),
    setMcpAppHostSupported: vi.fn(),
    setSessionSourceServiceFactory: vi.fn(),
    setGeneratedUiStateServiceFactory: vi.fn(),
    registerSessionSourceTool: vi.fn().mockResolvedValue(undefined),
    getSessionSourceService: vi.fn(),
    waitForMcpReady: vi.fn().mockResolvedValue(undefined),
    getModelsConfig: vi.fn().mockReturnValue({
      getCurrentAuthType: vi.fn().mockReturnValue('api-key'),
    }),
    refreshAuth: vi.fn().mockResolvedValue(undefined),
    switchModel: vi.fn().mockResolvedValue(undefined),
    getModel: vi.fn().mockReturnValue('m'),
    storage: {
      getProjectRoot: vi.fn().mockReturnValue('/tmp'),
    },
    getTargetDir: vi.fn().mockReturnValue('/tmp'),
    getContentGeneratorConfig: vi.fn().mockReturnValue({}),
    getAvailableModels: vi.fn().mockReturnValue([]),
    getModes: vi.fn().mockReturnValue([]),
    getApprovalMode: vi.fn(() => approvalMode),
    getPrePlanMode: vi.fn(() => prePlanMode),
    getBareMode: vi.fn().mockReturnValue(false),
    isSafeMode: vi.fn().mockReturnValue(false),
    setApprovalMode: vi.fn((mode: ApprovalMode) => {
      if (mode === ApprovalMode.PLAN && approvalMode !== ApprovalMode.PLAN) {
        prePlanMode = approvalMode;
      } else if (
        mode !== ApprovalMode.PLAN &&
        approvalMode === ApprovalMode.PLAN
      ) {
        prePlanMode = undefined;
      }
      approvalMode = mode;
    }),
    getSessionId: vi.fn().mockReturnValue('persisted-1'),
    getAuthType: vi.fn().mockReturnValue('api-key'),
    getAllConfiguredModels: vi.fn().mockReturnValue([]),
    getLlmClient: vi.fn().mockReturnValue({
      setTools: vi.fn().mockResolvedValue(undefined),
      refreshStartupContextReminder: vi.fn().mockResolvedValue(undefined),
      isInitialized: vi.fn().mockReturnValue(true),
      initialize: vi.fn().mockResolvedValue(undefined),
      waitForMcpReady: vi.fn().mockResolvedValue(undefined),
    }),
    getFileSystemService: vi.fn().mockReturnValue(undefined),
    setFileSystemService: vi.fn(),
    isTrustedFolder: vi.fn().mockReturnValue(true),
    hasHooksForEvent: vi.fn().mockReturnValue(false),
    getChatRecordingService: vi.fn().mockReturnValue(recording),
    hasSessionWriteOwnership: vi
      .fn()
      .mockImplementation(() => recording.hasWriteOwnership()),
    getSessionRuntimeBaseDir: vi.fn().mockReturnValue('/tmp/qwen-runtime-test'),
    hydrateSessionRestoreFileHistory: vi.fn(),
    finalizeSessionRestore: vi.fn(),
    activateProvisionalWorkspace: vi.fn().mockResolvedValue(undefined),
    loadPausedBackgroundAgents: vi.fn().mockResolvedValue([]),
    consumePendingRecoveredAgentsNotice: vi.fn().mockReturnValue(null),
    assertCanStartTurn: vi.fn().mockResolvedValue(undefined),
    getSessionService: vi.fn(),
    consumeSessionRestoreProjection: vi.fn(),
    suppressRestorableAskUserQuestionPreservation: vi.fn(),
    // load path reads back the persisted conversation here and feeds
    // it to `session.replayHistory`. resume path doesn't read this.
    getResumedSessionData: vi
      .fn()
      .mockReturnValue(
        opts.resumedConversation
          ? { conversation: opts.resumedConversation }
          : undefined,
      ),
  };
}

function makeRestoreSettings() {
  return {
    merged: { mcpServers: {} },
    getSystemHooks: vi.fn().mockReturnValue(undefined),
    getUserHooks: vi.fn().mockReturnValue({}),
    getProjectHooks: vi.fn().mockReturnValue({}),
  } as unknown as LoadedSettings;
}

function selectRestoreReplay(
  messages: Array<Record<string, unknown>>,
  restoreOptions: {
    replay:
      | { kind: 'none' }
      | { kind: 'all'; hideInheritedHistory: boolean }
      | { kind: 'recent'; limit: number; hideInheritedHistory: boolean };
  },
) {
  if (restoreOptions.replay.kind === 'none') return undefined;
  const visible = selectVisibleHistoryRecords(
    messages as never[],
    restoreOptions.replay.hideInheritedHistory,
  ) as unknown as Array<Record<string, unknown>>;
  if (
    restoreOptions.replay.kind === 'all' ||
    visible.length <= restoreOptions.replay.limit
  ) {
    return { records: visible, gaps: [], hasMore: false };
  }
  const limit = restoreOptions.replay.limit;
  const isTurnStart = (record: Record<string, unknown>) =>
    isReplayTurnStartType(record['type'] as never, record['subtype'] as never);
  const isPageStart = (record: Record<string, unknown>) =>
    record['subtype'] !== 'realtime_message' &&
    (record['type'] === 'assistant' || isTurnStart(record));
  let start = visible.length - limit;
  for (let i = start; i < visible.length; i++) {
    if (isTurnStart(visible[i]!)) {
      start = i;
      break;
    }
  }
  const aligned = findBoundaryAtOrBefore(
    visible,
    start,
    Math.max(0, visible.length - 2 * limit),
    isTurnStart,
  );
  if (isTurnStart(visible[aligned]!)) start = aligned;
  const startsOnOrphan = (() => {
    for (let i = start; i < visible.length; i++) {
      if (visible[i]?.['type'] !== 'tool_result') continue;
      for (let owner = i - 1; owner >= start; owner--) {
        if (isPageStart(visible[owner]!)) return false;
      }
      return true;
    }
    return false;
  })();
  if (start > 0 && startsOnOrphan) {
    const owner = findBoundaryAtOrBefore(
      visible,
      start,
      Math.max(0, start - limit),
      isPageStart,
    );
    if (isPageStart(visible[owner]!)) start = owner;
  }
  return {
    records: visible.slice(start),
    gaps: [],
    hasMore: start > 0,
  };
}

function bindRestoreMocks(opts: {
  sessionExists: boolean;
  persistedSpelling?: string;
  resolverError?: Error;
  resumedConversation?: { messages: unknown[] };
  replayHistoryImpl?: (...args: unknown[]) => Promise<void>;
  primeTurnFromHistoryImpl?: (...args: unknown[]) => unknown;
  recoveredGoalUpdates?: unknown[];
  recoveredGoalError?: Error;
  recoveredGoalSendError?: Error;
  primeTurnStateImpl?: (...args: unknown[]) => unknown;
  hintAskUserQuestionRestore?: boolean;
}) {
  const innerConfig = makeRestoreInnerConfig({
    resumedConversation: opts.resumedConversation,
  });
  const modelHistory = restoreModelHistoryFromMessages(
    opts.resumedConversation?.messages,
  );
  mockRenderPreparedGoalUpdate.mockImplementation(async () => {
    if (opts.recoveredGoalError) throw opts.recoveredGoalError;
    return {
      updates: opts.recoveredGoalUpdates ?? [],
      suppressedGoalId: 'hidden-goal',
    };
  });
  const loadSession = vi
    .fn()
    .mockImplementation(() => innerConfig.getResumedSessionData());
  const readRestoreProjection = vi.fn(
    async (
      sessionId: string,
      restoreOptions: Parameters<typeof selectRestoreReplay>[1],
    ) => {
      const data = innerConfig.getResumedSessionData();
      if (!data?.conversation) return undefined;
      const messages = data.conversation.messages as Array<
        Record<string, unknown>
      >;
      const lastSessionModel = [...messages]
        .reverse()
        .find((message) => message['subtype'] === 'session_model');
      const lastSessionApprovalMode = [...messages]
        .reverse()
        .find((message) => message['subtype'] === 'session_approval_mode');
      return {
        sessionId,
        filePath: '/tmp/session.jsonl',
        startTime: '2026-07-16T00:00:00.000Z',
        lastUpdated: '2026-07-16T00:00:00.000Z',
        runtime: {
          apiHistory: [],
          uiTelemetryEvents: [],
          recording: {
            lastCompletedUuid:
              (messages.at(-1)?.['uuid'] as string | undefined) ?? '',
            turnParentUuids: [],
            ...(lastSessionModel?.['systemPayload']
              ? { sessionModel: lastSessionModel['systemPayload'] }
              : {}),
            ...(modelHistory.length ? { modelHistory } : {}),
            ...(lastSessionApprovalMode?.['systemPayload']
              ? {
                  sessionApprovalMode: lastSessionApprovalMode['systemPayload'],
                }
              : {}),
          },
          artifactSnapshot: data.artifactSnapshot,
          goalRecords: messages,
          initialTurn: 0,
          backgroundNotificationTaskIds: [],
        },
        replay: selectRestoreReplay(messages, restoreOptions),
      };
    },
  );
  const readLiveRestoreProjection = vi.fn(
    async (
      sessionId: string,
      restoreOptions: Parameters<typeof selectRestoreReplay>[1],
    ) => {
      const data = innerConfig.getResumedSessionData();
      if (!data?.conversation) return undefined;
      const messages = data.conversation.messages as Array<
        Record<string, unknown>
      >;
      return {
        sessionId,
        startTime: '2026-07-16T00:00:00.000Z',
        lastUpdated: '2026-07-16T00:00:00.000Z',
        replay: selectRestoreReplay(messages, restoreOptions),
        artifactSnapshot: data.artifactSnapshot,
      };
    },
  );
  innerConfig.getSessionService.mockReturnValue({
    loadSession,
    readRestoreProjection,
    readLiveRestoreProjection,
  });
  vi.mocked(loadSettings).mockReturnValue(makeRestoreSettings());
  vi.mocked(loadCliConfig).mockImplementation(async (...args: unknown[]) => {
    const hostPolicy = args[9] as
      | {
          sessionRestore?: {
            projectionSource: (sessionId: string) => Promise<unknown>;
          };
        }
      | undefined;
    const argv = args[1] as CliArgs;
    const projection = argv.resume
      ? await hostPolicy?.sessionRestore?.projectionSource(argv.resume)
      : undefined;
    innerConfig.consumeSessionRestoreProjection.mockReturnValue(projection);
    return innerConfig as unknown as Config;
  });
  vi.mocked(SessionService).mockImplementation(
    () =>
      ({
        findSessionIdIgnoringCase: opts.resolverError
          ? vi.fn().mockRejectedValue(opts.resolverError)
          : vi
              .fn()
              .mockImplementation(async (sessionId: string) =>
                opts.sessionExists
                  ? (opts.persistedSpelling ?? sessionId)
                  : undefined,
              ),
        loadSession,
        readRestoreProjection,
        readLiveRestoreProjection,
      }) as unknown as InstanceType<typeof SessionService>,
  );
  vi.mocked(Session).mockImplementation(() => {
    const releaseCloseGate = vi.fn();
    const sessionMock = {
      getDefaultReasoningConfig: vi.fn(),
      getId: vi.fn().mockReturnValue('persisted-1'),
      shouldHintAskUserQuestionRestore: vi
        .fn()
        .mockReturnValue(opts.hintAskUserQuestionRestore === true),
      getConfig: vi.fn().mockReturnValue(innerConfig),
      sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
      replayHistory: vi
        .fn()
        .mockImplementation(opts.replayHistoryImpl ?? (async () => undefined)),
      primeTurnFromHistory: vi.fn(opts.primeTurnFromHistoryImpl),
      publishRecoveredGoalState: vi.fn().mockResolvedValue(undefined),
      renderLegacyGoalSupersession: vi.fn().mockReturnValue([]),
      primeRecoveredGoalPublication: vi.fn(),
      primeTurnState: vi.fn(opts.primeTurnStateImpl),
      cumulativeUsage: {
        promptTokens: 7,
        cachedTokens: 3,
        candidateTokens: 5,
        apiTimeMs: 11,
      },
      installMods: vi.fn(),
      installManagedConversationActivation: vi.fn(
        (activate: () => Promise<void>) => {
          lastManagedConversationActivation = activate;
        },
      ),
      startCronScheduler: vi.fn(),
      enableLiveScreenContext: vi.fn().mockResolvedValue(undefined),
      deferAutomaticWorkUntilCwdRestore: vi.fn(),
      releaseAutomaticWorkAfterCwdRestore: vi.fn(),
      beginClose: vi.fn().mockReturnValue(releaseCloseGate),
      beginCloseIfAvailable: vi.fn().mockReturnValue(releaseCloseGate),
      waitForCloseGateToRelease: vi.fn().mockResolvedValue(undefined),
      waitForActiveTurnsToSettle: vi.fn().mockResolvedValue(undefined),
      cancelMcpAppCalls: vi.fn(),
      cancelPendingPrompt: vi.fn().mockResolvedValue(undefined),
      cancelPromptAdmission: vi.fn(
        (controller: AbortController, reason: string) =>
          controller.abort(reason),
      ),
      recoverMessageDeletionContext: vi.fn().mockResolvedValue(undefined),
      assertCanStartTurn: vi.fn().mockResolvedValue(undefined),
      isTurnIdle: vi.fn().mockReturnValue(true),
      sendUpdate: opts.recoveredGoalSendError
        ? vi.fn().mockRejectedValue(opts.recoveredGoalSendError)
        : vi.fn().mockResolvedValue(undefined),
      clearActiveTodoPlanRevision: vi.fn(),
      dispose: vi.fn(),
      takeQueuedPeerDeliveries: vi.fn().mockReturnValue([]),
    };
    lastSessionMock = sessionMock;
    return sessionMock as unknown as InstanceType<typeof Session>;
  });
  return innerConfig;
}

async function spawnAgent(privateParentCapability?: string) {
  const agentPromise = runAcpAgent(
    mockConfig,
    makeRestoreSettings(),
    mockArgv,
    privateParentCapability ? { privateParentCapability } : undefined,
  );
  await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined(), {
    interval: 5,
  });
  const connection = {
    extMethod: vi.fn(),
    get closed() {
      return mockConnectionState.promise;
    },
  };
  const agent = capturedAgentFactory!(connection);
  if (privateParentCapability) {
    await agent.initialize({
      clientCapabilities: {},
      _meta: {
        'qwen-code/private-parent-capability': privateParentCapability,
      },
    });
  }
  return { agent, agentPromise, extMethod: connection.extMethod };
}
export {
  bindRestoreMocks,
  spawnAgent,
  makeRestoreSettings,
  lastSessionMock,
  lastManagedConversationActivation,
  mockConfig,
  mockArgv,
  makeRestoreInnerConfig,
};
