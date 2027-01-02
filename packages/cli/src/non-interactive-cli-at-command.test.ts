/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ChatRecord,
  Config,
  GoalJournal,
  GoalStateRecordPayloadV2,
  ServerLlmStreamEvent,
  SessionMetrics,
  ToolRegistry,
} from '@qwen-code/qwen-code-core';
import {
  ApprovalMode,
  createGoalRuntime,
  FatalInputError,
  LlmEventType,
  uiTelemetryService,
} from '@qwen-code/qwen-code-core';
import { BackgroundShellRegistry } from '@qwen-code/qwen-code-core/services/backgroundShellRegistry.js';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import type { LoadedSettings } from './config/settings.js';
import { runNonInteractive } from './nonInteractiveCli.js';
import { _resetCleanupFunctionsForTest } from './utils/cleanup.js';
import { _resetExitLatchForTest } from './utils/errors.js';

const atCommandModuleEvaluations = vi.hoisted(() => ({ count: 0 }));

vi.mock('./ui/hooks/atCommandProcessor.js', () => {
  atCommandModuleEvaluations.count += 1;
  return { handleAtCommand: vi.fn() };
});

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
    executeToolCall: vi.fn(),
    shutdownTelemetry: vi.fn(),
    isTelemetrySdkInitialized: vi.fn().mockReturnValue(true),
    ChatRecordingService: MockChatRecordingService,
    uiTelemetryService: {
      getMetrics: vi.fn(),
      getMetricsForSession: vi.fn(),
    },
  };
});

async function* createStreamFromEvents(
  events: ServerLlmStreamEvent[],
): AsyncGenerator<ServerLlmStreamEvent> {
  for (const event of events) {
    yield event;
  }
}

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

function createMockMetrics(): SessionMetrics {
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
  };
}

describe('runNonInteractive @-command lazy loading', () => {
  let mockConfig: Config;
  let mockSettings: LoadedSettings;
  let mockLlmClient: {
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
  };

  beforeEach(() => {
    _resetCleanupFunctionsForTest();
    _resetExitLatchForTest();

    const mockMetrics = createMockMetrics();
    vi.mocked(uiTelemetryService.getMetrics).mockReturnValue(mockMetrics);
    vi.mocked(uiTelemetryService.getMetricsForSession).mockReturnValue(
      mockMetrics,
    );

    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code}) called`);
    });

    const mockToolRegistry = {
      getTool: vi.fn(),
      getFunctionDeclarations: vi.fn().mockReturnValue([]),
      getAllToolNames: vi.fn().mockReturnValue([]),
      isDeferredAndHidden: vi.fn().mockReturnValue(false),
    } as unknown as ToolRegistry;

    mockLlmClient = {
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

    const goalRuntime = createGoalRuntime({ journal: createGoalJournal() });

    mockConfig = {
      initialize: vi.fn().mockResolvedValue(undefined),
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getLlmClient: vi.fn().mockReturnValue(mockLlmClient),
      getChatRecordingService: vi.fn().mockReturnValue({
        readActiveTranscriptChain: vi.fn().mockResolvedValue([]),
        flush: vi.fn().mockResolvedValue(undefined),
        finalize: vi.fn().mockResolvedValue(undefined),
      }),
      getToolRegistry: vi.fn().mockReturnValue(mockToolRegistry),
      getMaxSessionTurns: vi.fn().mockReturnValue(10),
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
      getModel: vi.fn(() => 'test-model'),
      setModel: vi.fn(async () => {}),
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
      getBackgroundTaskRegistry: vi.fn().mockReturnValue({
        setNotificationCallback: vi.fn(),
        setRegisterCallback: vi.fn(),
        getAll: vi.fn().mockReturnValue([]),
        hasUnfinalizedTasks: vi.fn().mockReturnValue(false),
        abortAll: vi.fn(),
      }),
      getMonitorRegistry: vi.fn().mockReturnValue({
        setNotificationCallback: vi.fn(),
        setRegisterCallback: vi.fn(),
        setStatusChangeCallback: vi.fn(),
        getRunning: vi.fn().mockReturnValue([]),
        get: vi.fn().mockReturnValue({ status: 'running' }),
        abortAll: vi.fn(),
      }),
      getBackgroundShellRegistry: vi
        .fn()
        .mockReturnValue(new BackgroundShellRegistry()),
      getWorkflowRunRegistry: vi.fn().mockReturnValue({
        setCompletionCallback: vi.fn(),
        setApprovalRequestCallback: vi.fn(),
        hasRunningEntries: vi.fn().mockReturnValue(false),
        list: vi.fn().mockReturnValue([]),
        getHandle: vi.fn(),
        abortAll: vi.fn(),
      }),
      getResumedSessionData: vi.fn().mockReturnValue(undefined),
      consumePendingStartupWorktreeNotice: vi.fn().mockReturnValue(null),
      loadPausedBackgroundAgents: vi.fn().mockResolvedValue([]),
      consumePendingRecoveredAgentsNotice: vi.fn().mockReturnValue(null),
    } as unknown as Config;

    mockSettings = {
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
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('skips handleAtCommand when the prompt contains no @ mention', async () => {
    // The no-@ path must not evaluate atCommandProcessor at all, so the lazy
    // import stays lazy even if the mock is never invoked.
    expect(atCommandModuleEvaluations.count).toBe(0);
    const { handleAtCommand } = await import(
      './ui/hooks/atCommandProcessor.js'
    );
    const mockHandleAtCommand = vi.mocked(handleAtCommand);
    mockHandleAtCommand.mockClear();

    const events: ServerLlmStreamEvent[] = [
      { type: LlmEventType.Content, value: 'Done.' },
      {
        type: LlmEventType.Finished,
        value: { reason: undefined, usageMetadata: { totalTokenCount: 5 } },
      },
    ];
    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents(events),
    );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'Summarize the repository',
      'prompt-id-no-at',
    );

    expect(mockHandleAtCommand).not.toHaveBeenCalled();
    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledWith(
      [{ text: 'Summarize the repository' }],
      expect.any(AbortSignal),
      'prompt-id-no-at',
      expect.any(Object),
    );
  });

  it('throws FatalInputError and does not call the model when handleAtCommand fails', async () => {
    const { handleAtCommand } = await import(
      './ui/hooks/atCommandProcessor.js'
    );
    const mockHandleAtCommand = vi.mocked(handleAtCommand);
    mockHandleAtCommand.mockReset();
    mockHandleAtCommand.mockResolvedValue({
      processedQuery: null,
      shouldProceed: false,
    });

    await expect(
      runNonInteractive(
        mockConfig,
        mockSettings,
        'Summarize @missing.txt',
        'prompt-id-at-fail',
      ),
    ).rejects.toThrow(
      new FatalInputError('Exiting due to an error processing the @ command.'),
    );

    expect(mockHandleAtCommand).toHaveBeenCalledTimes(1);
    expect(mockHandleAtCommand).toHaveBeenCalledWith(
      expect.objectContaining({ query: 'Summarize @missing.txt' }),
    );
    expect(mockLlmClient.sendMessageStream).not.toHaveBeenCalled();
  });
});
