/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ChatRecord,
  Config,
  GoalJournal,
  GoalRuntime,
  GoalStateRecordPayloadV2,
  ToolRegistry,
  ServerLlmStreamEvent,
  SessionMetrics,
} from '@qwen-code/qwen-code-core';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { createGoalRuntime } from '@qwen-code/qwen-code-core/goals/goal-runtime.js';
import type { Turn } from '@qwen-code/qwen-code-core/core/turn.js';
import { BackgroundShellRegistry } from '@qwen-code/qwen-code-core/services/backgroundShellRegistry.js';
import { vi, type Mock, type MockInstance } from 'vitest';
import type { LoadedSettings } from './config/settings.js';
import { ModSession } from './services/mod-session.js';
import { type ExecutionMode } from './ui/commands/types.js';
import { filterCommandsForMode } from './services/commandUtils.js';
import { _resetCleanupFunctionsForTest } from './utils/cleanup.js';
import { _resetExitLatchForTest } from './utils/errors.js';

// Mock core modules
const runVisionBridgeSpy = vi.hoisted(() => vi.fn());
const endInteractionSpanSpy = vi.hoisted(() => vi.fn());
const getActiveInteractionSpanSpy = vi.hoisted(() => vi.fn());
const addAgentOutputMessageAttributesSpy = vi.hoisted(() => vi.fn());
const interactionSpan = vi.hoisted(() => ({}));
const coreMocks = vi.hoisted(() => ({
  executeToolCall: vi.fn(),
  shutdownTelemetry: vi.fn(),
  isTelemetrySdkInitialized: vi.fn().mockReturnValue(true),
  uiTelemetryService: {
    getMetrics: vi.fn(),
    getMetricsForSession: vi.fn(),
  },
}));
vi.mock('./ui/hooks/atCommandProcessor.js');
vi.mock('./services/review-worktree-lease.js', () => ({
  cleanupReviewWorktreeLeases: vi.fn(),
}));
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();

  class MockChatRecordingService {
    initialize = vi.fn();
    recordMessage = vi.fn();
    recordMessageTokens = vi.fn();
    recordToolCalls = vi.fn();
  }

  return {
    ...original,
    ...coreMocks,
    runVisionBridge: runVisionBridgeSpy,
    addAgentOutputMessageAttributes: addAgentOutputMessageAttributesSpy,
    endInteractionSpan: endInteractionSpanSpy,
    getActiveInteractionSpan: getActiveInteractionSpanSpy,
    ChatRecordingService: MockChatRecordingService,
  };
});

const mockGetCommands = vi.hoisted(() => vi.fn());
const mockGetCommandsForMode = vi.hoisted(() => vi.fn());
const mockCommandServiceCreate = vi.hoisted(() => vi.fn());
vi.mock('./services/CommandService.js', () => ({
  CommandService: {
    create: mockCommandServiceCreate,
  },
}));

function createGoalJournal(): GoalJournal {
  return {
    getTranscriptCursor: () => ({ recordId: null }),
    async recordGoalState(
      recordUuid: string,
      payload: GoalStateRecordPayloadV2,
    ): Promise<ChatRecord> {
      return {
        uuid: recordUuid,
        parentUuid: null,
        sessionId: 'test-session-id',
        timestamp: new Date(0).toISOString(),
        type: 'system',
        subtype: 'goal_state',
        provenance: 'goal_control',
        cwd: '/test/project',
        version: 'test',
        systemPayload: structuredClone(payload),
      };
    },
  };
}

export async function createNonInteractiveCliTestFixture() {
  // Reset module-level state from any prior test in this file. Without
  // these resets the once-set exit latch parks subsequent JSON-mode
  // handleError tests in the never-resolving promise (5s vitest timeout).
  _resetCleanupFunctionsForTest();
  _resetExitLatchForTest();

  const mockCoreExecuteToolCall: Mock = coreMocks.executeToolCall;
  runVisionBridgeSpy.mockReset();
  endInteractionSpanSpy.mockReset();
  addAgentOutputMessageAttributesSpy.mockReset();
  getActiveInteractionSpanSpy.mockReset();
  const spans = new Map<string, object | undefined>();
  getActiveInteractionSpanSpy.mockImplementation((promptId: string) => {
    if (!spans.has(promptId)) spans.set(promptId, { promptId });
    return spans.get(promptId);
  });
  endInteractionSpanSpy.mockImplementation((_status, { promptId }) => {
    spans.set(promptId, undefined);
  });
  const mockShutdownTelemetry: Mock = coreMocks.shutdownTelemetry;
  coreMocks.isTelemetrySdkInitialized.mockReturnValue(true);
  const mockGetDebugResponses: Mock = vi.fn().mockReturnValue([]);
  const goalRuntime: GoalRuntime = createGoalRuntime({
    journal: createGoalJournal(),
  });
  mockGetCommandsForMode.mockImplementation((mode: ExecutionMode) =>
    filterCommandsForMode(mockGetCommands(), mode),
  );
  mockCommandServiceCreate.mockResolvedValue({
    getCommands: mockGetCommands,
    getCommandsForMode: mockGetCommandsForMode,
  });

  const processStdoutSpy: MockInstance = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation(() => true);
  const processStderrSpy: MockInstance = vi
    .spyOn(process.stderr, 'write')
    .mockImplementation(() => true);
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`process.exit(${code}) called`);
  });

  const mockToolRegistry: ToolRegistry = {
    getTool: vi.fn(),
    getFunctionDeclarations: vi.fn().mockReturnValue([]),
    getAllToolNames: vi.fn().mockReturnValue([]),
    isDeferredAndHidden: vi.fn().mockReturnValue(false),
  } as unknown as ToolRegistry;

  const mockBackgroundTaskRegistry: {
    setNotificationCallback: ReturnType<typeof vi.fn>;
    setRegisterCallback: ReturnType<typeof vi.fn>;
    onInlineApproval: ReturnType<typeof vi.fn>;
    getAll: ReturnType<typeof vi.fn>;
    hasUnfinalizedTasks: ReturnType<typeof vi.fn>;
    abortAll: ReturnType<typeof vi.fn>;
  } = {
    setNotificationCallback: vi.fn(),
    setRegisterCallback: vi.fn(),
    onInlineApproval: vi.fn().mockReturnValue(vi.fn()),
    getAll: vi.fn().mockReturnValue([]),
    hasUnfinalizedTasks: vi.fn().mockReturnValue(false),
    abortAll: vi.fn(),
  };

  const backgroundShellRegistry = new BackgroundShellRegistry();

  const mockWorkflowRunRegistry: {
    setCompletionCallback: ReturnType<typeof vi.fn>;
    setApprovalRequestCallback: ReturnType<typeof vi.fn>;
    hasRunningEntries: ReturnType<typeof vi.fn>;
    list: ReturnType<typeof vi.fn>;
    getHandle: ReturnType<typeof vi.fn>;
    abortAll: ReturnType<typeof vi.fn>;
  } = {
    setCompletionCallback: vi.fn(),
    setApprovalRequestCallback: vi.fn(),
    hasRunningEntries: vi.fn().mockReturnValue(false),
    list: vi.fn().mockReturnValue([]),
    getHandle: vi.fn(),
    abortAll: vi.fn(),
  };

  const mockMonitorRegistry: {
    setNotificationCallback: ReturnType<typeof vi.fn>;
    setRegisterCallback: ReturnType<typeof vi.fn>;
    setStatusChangeCallback: ReturnType<typeof vi.fn>;
    getRunning: ReturnType<typeof vi.fn>;
    get: ReturnType<typeof vi.fn>;
    abortAll: ReturnType<typeof vi.fn>;
  } = {
    setNotificationCallback: vi.fn(),
    setRegisterCallback: vi.fn(),
    setStatusChangeCallback: vi.fn(),
    getRunning: vi.fn().mockReturnValue([]),
    get: vi.fn().mockReturnValue({ status: 'running' }),
    abortAll: vi.fn(),
  };

  const mockLlmClient: {
    sendMessageStream: Mock;
    admitUserPrompt: Mock;
    getChatRecordingService: Mock;
    getChat: Mock;
    stripOrphanedUserEntriesFromHistory: Mock;
    getHistoryToolCallFingerprints: Mock;
    consumePendingMemoryTaskPromises: Mock;
    getPendingMemoryTaskPromises: Mock;
    removePendingMemoryTaskPromises: Mock;
    recordCompletedToolCall: Mock;
    addHistory: Mock;
  } = {
    sendMessageStream: vi.fn(),
    admitUserPrompt: vi.fn(),
    consumePendingMemoryTaskPromises: vi.fn().mockReturnValue([]),
    getPendingMemoryTaskPromises: vi.fn().mockReturnValue([]),
    removePendingMemoryTaskPromises: vi.fn(),
    recordCompletedToolCall: vi.fn(),
    addHistory: vi.fn(),
    stripOrphanedUserEntriesFromHistory: vi.fn(),
    getChatRecordingService: vi.fn(() => ({
      initialize: vi.fn(),
      recordMessage: vi.fn(),
      recordMessageTokens: vi.fn(),
      recordToolCalls: vi.fn(),
    })),
    getChat: vi.fn(() => ({})),
    getHistoryToolCallFingerprints: vi.fn(() => new Map<string, string>()),
  };

  let currentModel = 'test-model';

  const mockConfig: Config = {
    initialize: vi.fn().mockResolvedValue(undefined),
    getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
    getLlmClient: vi.fn().mockReturnValue(mockLlmClient),
    getChatRecordingService: vi.fn().mockReturnValue({
      readActiveTranscriptChain: vi.fn().mockResolvedValue([]),
      flush: vi.fn().mockResolvedValue(undefined),
      finalize: vi.fn().mockResolvedValue(undefined),
    }),
    getToolRegistry: vi.fn().mockReturnValue(mockToolRegistry),
    getMaxSessionTurns: vi.fn().mockReturnValue(-1),
    getMaxWallTimeSeconds: vi.fn().mockReturnValue(-1),
    getMaxToolCalls: vi.fn().mockReturnValue(-1),
    getProjectRoot: vi.fn().mockReturnValue('/test/project'),
    getTargetDir: vi.fn().mockReturnValue('/test/project'),
    getMcpServers: vi.fn().mockReturnValue(undefined),
    getCliVersion: vi.fn().mockReturnValue('test-version'),
    storage: {
      getProjectTempDir: vi.fn().mockReturnValue('/test/project/.gemini/tmp'),
    },
    getIdeMode: vi.fn().mockReturnValue(false),
    getFullContext: vi.fn().mockReturnValue(false),
    getContentGeneratorConfig: vi.fn().mockReturnValue({}),
    getDebugMode: vi.fn().mockReturnValue(false),
    getOutputFormat: vi.fn().mockReturnValue('text'),
    getJsonSchema: vi.fn().mockReturnValue(undefined),
    getFolderTrustFeature: vi.fn().mockReturnValue(false),
    getFolderTrust: vi.fn().mockReturnValue(false),
    isTrustedFolder: vi.fn().mockReturnValue(true),
    getIncludePartialMessages: vi.fn().mockReturnValue(false),
    getSessionId: vi.fn().mockReturnValue('test-session-id'),
    getModel: vi.fn(() => currentModel),
    setModel: vi.fn(async (model: string) => {
      currentModel = model;
    }),
    getExperimentalZedIntegration: vi.fn().mockReturnValue(false),
    isInteractive: vi.fn().mockReturnValue(false),
    getHookSystem: vi.fn().mockReturnValue(undefined),
    isCronEnabled: vi.fn().mockReturnValue(false),
    getCronScheduler: vi.fn().mockReturnValue(null),
    getTeamManager: vi.fn().mockReturnValue(null),
    onTeamManagerChange: vi.fn(),
    setModelInvocableCommandsProvider: vi.fn(),
    setModelInvocableCommandsExecutor: vi.fn(),
    getAutoSkillEnabled: vi.fn().mockReturnValue(false),
    getDisabledSlashCommands: vi.fn().mockReturnValue([]),
    getGoalRuntime: vi.fn(() => goalRuntime),
    getGoalRuntimeReady: vi.fn(async () => goalRuntime),
    bindGoalTurnHost: vi.fn((host) => goalRuntime.bindHost(host)),
    getBackgroundTaskRegistry: vi
      .fn()
      .mockReturnValue(mockBackgroundTaskRegistry),
    getMonitorRegistry: vi.fn().mockReturnValue(mockMonitorRegistry),
    getBackgroundShellRegistry: vi
      .fn()
      .mockReturnValue(backgroundShellRegistry),
    getWorkflowRunRegistry: vi.fn().mockReturnValue(mockWorkflowRunRegistry),
    // Phase C: headless --resume reads the resumed session + sidecar to
    // restore worktree context. These tests don't exercise resume, so
    // return undefined to short-circuit the helper.
    getResumedSessionData: vi.fn().mockReturnValue(undefined),
    // Phase D-1: nonInteractiveCli calls this on every prompt to pick
    // up the one-shot startup-worktree notice (set by llm.tsx
    // when --worktree was passed). These tests don't exercise the
    // --worktree flag, so return null to short-circuit injection
    // and let the resume-restore branch run.
    consumePendingStartupWorktreeNotice: vi.fn().mockReturnValue(null),
    loadPausedBackgroundAgents: vi.fn().mockResolvedValue([]),
    consumePendingRecoveredAgentsNotice: vi.fn().mockReturnValue(null),
  } as unknown as Config;

  const mockSettings: LoadedSettings = {
    system: { path: '', settings: {} },
    systemDefaults: { path: '', settings: {} },
    user: { path: '', settings: {} },
    workspace: { path: '', settings: {} },
    errors: [],
    setValue: vi.fn(),
    merged: {
      security: {
        auth: {
          enforcedType: undefined,
        },
      },
    },
    isTrusted: true,
    migratedInMemoryScopes: new Set(),
    forScope: vi.fn(),
    computeMergedSettings: vi.fn(),
  } as unknown as LoadedSettings;

  const { handleAtCommand } = await import('./ui/hooks/atCommandProcessor.js');
  vi.mocked(handleAtCommand).mockImplementation(async ({ query }) => ({
    processedQuery: [{ text: query }],
    shouldProceed: true,
  }));

  return {
    mockConfig,
    mockSettings,
    mockToolRegistry,
    mockBackgroundTaskRegistry,
    mockWorkflowRunRegistry,
    mockMonitorRegistry,
    backgroundShellRegistry,
    mockCoreExecuteToolCall,
    mockShutdownTelemetry,
    processStdoutSpy,
    processStderrSpy,
    mockLlmClient,
    mockGetDebugResponses,
    goalRuntime,
  };
}

// With Mod tool hooks the shared loop runs each call through
// `executeToolCall`, which these tests mock.
export function useSharedLoopWithModToolHooks(
  flushOutput: ModSession['flushOutput'] = vi.fn().mockResolvedValue(undefined),
  hearsTool: (name: string) => boolean = () => true,
) {
  const complete = vi.fn().mockResolvedValue(undefined);
  vi.spyOn(ModSession, 'create').mockReturnValue({
    initialize: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    flushOutput,
    flushLogs: vi.fn(),
    syncSession: vi.fn().mockResolvedValue(undefined),
    startTurn: () => ({ saw: vi.fn(), complete }),
    hasToolHooks: true,
    hearsTool,
    toolCall: () => undefined,
    submitPrompt: vi.fn(async (text: string) => ({ text })),
    takeSubmittedPrompt: () => undefined,
    discardSubmittedPrompts: () => {},
    notePersonPrompt: vi.fn(),
  } as unknown as ModSession);
  return complete;
}

/**
 * Creates a default mock SessionMetrics object.
 * Can be overridden in individual tests if needed.
 */
function createMockMetrics(
  overrides?: Partial<SessionMetrics>,
): SessionMetrics {
  return {
    models: {},
    tools: {
      totalCalls: 0,
      totalSuccess: 0,
      totalFail: 0,
      totalDurationMs: 0,
      totalDecisions: {
        accept: 0,
        reject: 0,
        modify: 0,
        auto_accept: 0,
      },
      byName: {},
    },
    files: {
      totalLinesAdded: 0,
      totalLinesRemoved: 0,
    },
    skills: {
      totalCalls: 0,
      totalSuccess: 0,
      totalFail: 0,
      byName: {},
    },
    ...overrides,
  };
}

/**
 * Sets up the default mock for uiTelemetryService.getMetrics().
 * Should be called in beforeEach or at the start of tests that need metrics.
 */
export function setupMetricsMock(overrides?: Partial<SessionMetrics>): void {
  const mockMetrics = createMockMetrics(overrides);
  coreMocks.uiTelemetryService.getMetrics.mockReturnValue(mockMetrics);
  coreMocks.uiTelemetryService.getMetricsForSession.mockReturnValue(
    mockMetrics,
  );
}

export async function* createStreamFromEvents(
  events: ServerLlmStreamEvent[],
  turn?: Turn,
): AsyncGenerator<ServerLlmStreamEvent, Turn | undefined> {
  for (const event of events) {
    yield event;
  }
  return turn;
}

export {
  runVisionBridgeSpy,
  endInteractionSpanSpy,
  getActiveInteractionSpanSpy,
  addAgentOutputMessageAttributesSpy,
  interactionSpan,
  mockGetCommands,
  mockCommandServiceCreate,
};
