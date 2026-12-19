/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSideConnection } from '@agentclientprotocol/sdk';
import type { Part } from '@google/genai';
import {
  ApprovalMode,
  AuthType,
  CompressionStatus,
  GoalPersistenceUnavailableError,
  Storage,
  type Config,
  type LlmChat,
} from '@qwen-code/qwen-code-core';
import { createUserPromptSubmitContextPart } from '@qwen-code/qwen-code-core/hooks/user-prompt-submit-context.js';
import type { LoadedSettings } from '../../config/settings.js';
import { Session } from './Session.js';

vi.mock('../../nonInteractiveCliCommands.js', () => ({
  ALLOWED_BUILTIN_COMMANDS_NON_INTERACTIVE: [],
  getAvailableCommands: vi.fn().mockResolvedValue([]),
  handleSlashCommand: vi.fn(),
}));

vi.mock('../../services/review-worktree-lease.js', () => ({
  cleanupReviewWorktreeLeases: vi.fn(),
}));

function createEmptyStream() {
  return (async function* () {})();
}

function sentTextParts(mockChat: LlmChat): string[] {
  const firstCall = vi.mocked(mockChat.sendMessageStream).mock.calls[0];
  const message = (firstCall?.[1] as { message?: Part[] } | undefined)?.message;
  return (message ?? []).flatMap((part) =>
    typeof part.text === 'string' ? [part.text] : [],
  );
}

describe('Session UserPromptSubmit context deduplication', () => {
  const SESSION_ID = 'test-session-id';
  let mockChat: LlmChat;
  let mockLlmClient: {
    getChat: ReturnType<typeof vi.fn>;
    tryCompressChat: ReturnType<typeof vi.fn>;
    activatePreparedMemoryRecallTransition: ReturnType<typeof vi.fn>;
    beginManagedAutoMemoryRecall: ReturnType<typeof vi.fn>;
    consumeManagedAutoMemoryRecall: ReturnType<typeof vi.fn>;
    commitManagedAutoMemoryRecallDelivery: ReturnType<typeof vi.fn>;
    discardManagedAutoMemoryRecallDelivery: ReturnType<typeof vi.fn>;
    finishManagedAutoMemoryRecall: ReturnType<typeof vi.fn>;
    captureCacheSafeParams: ReturnType<typeof vi.fn>;
    recordCompletedToolCall: ReturnType<typeof vi.fn>;
  };
  let mockConfig: Config;
  let messageBus: { request: ReturnType<typeof vi.fn> };
  let mockClient: AgentSideConnection;
  let mockSettings: LoadedSettings;

  beforeEach(() => {
    mockChat = {
      sendMessageStream: vi.fn().mockResolvedValue(createEmptyStream()),
      addHistory: vi.fn(),
      getHistory: vi.fn().mockReturnValue([]),
      getHistoryShallow: vi.fn().mockReturnValue([]),
      findLastHistoryEntry: vi.fn((predicate: (entry: unknown) => boolean) => {
        const items = mockChat.getHistory();
        for (let i = items.length - 1; i >= 0; i--) {
          if (predicate(items[i])) return items[i];
        }
        return undefined;
      }),
      setHistory: vi.fn(),
      truncateHistory: vi.fn(),
      stripThoughtsFromHistory: vi.fn(),
    } as unknown as LlmChat;

    mockLlmClient = {
      getChat: vi.fn().mockReturnValue(mockChat),
      tryCompressChat: vi.fn().mockResolvedValue({
        originalTokenCount: 0,
        newTokenCount: 0,
        compressionStatus: CompressionStatus.NOOP,
      }),
      activatePreparedMemoryRecallTransition: vi
        .fn()
        .mockResolvedValue(undefined),
      beginManagedAutoMemoryRecall: vi.fn(),
      consumeManagedAutoMemoryRecall: vi.fn().mockResolvedValue(null),
      commitManagedAutoMemoryRecallDelivery: vi.fn(),
      discardManagedAutoMemoryRecallDelivery: vi.fn(),
      finishManagedAutoMemoryRecall: vi.fn(),
      captureCacheSafeParams: vi.fn(),
      recordCompletedToolCall: vi.fn(),
    };

    messageBus = {
      request: vi.fn().mockResolvedValue({
        success: true,
        output: {
          hookSpecificOutput: {
            hookEventName: 'UserPromptSubmit',
            additionalContext: 'extra hook context',
          },
        },
      }),
    };

    mockConfig = {
      storage: {
        getRuntimeBaseDir: vi.fn(() => Storage.getRuntimeBaseDir()),
      },
      setApprovalMode: vi.fn(),
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      switchModel: vi.fn(),
      getModel: vi.fn().mockReturnValue('qwen3'),
      getSessionId: vi.fn().mockReturnValue(SESSION_ID),
      takeActiveTodoReminder: vi.fn().mockReturnValue(undefined),
      getActiveTodoReminder: vi.fn().mockReturnValue(undefined),
      getActiveTodoWorkChainOwner: vi.fn((promptId: string) => promptId),
      getActiveTodoPlanWriterOwner: vi.fn().mockReturnValue(undefined),
      setActiveTodoReminder: vi.fn(),
      startActiveTodoWorkChain: vi.fn(),
      startAutomaticActiveTodoWorkChain: vi.fn(),
      endAutomaticActiveTodoWorkChain: vi.fn(),
      assertCanStartTurn: vi.fn().mockResolvedValue(undefined),
      getWorkingDir: vi.fn().mockReturnValue('/tmp'),
      getTelemetryLogPromptsEnabled: vi.fn().mockReturnValue(false),
      getUsageStatisticsEnabled: vi.fn().mockReturnValue(false),
      getContentGeneratorConfig: vi.fn().mockReturnValue(undefined),
      getChatRecordingService: vi.fn().mockReturnValue({
        getBranchCheckpointCursor: vi.fn().mockReturnValue({
          recordId: null,
          activeRecordCount: 0,
          pendingToolCalls: [],
        }),
        recordBranchCheckpointTransaction: vi.fn().mockResolvedValue(undefined),
        recordUserMessage: vi.fn(),
        recordUiTelemetryEvent: vi.fn(),
        recordToolResult: vi.fn(),
        recordSlashCommand: vi.fn(),
        rewindRecording: vi.fn(),
        setTitleRecordedCallback: vi.fn(),
      }),
      getSessionService: vi.fn().mockReturnValue({
        setSessionPrBoundCallback: vi.fn(),
        setSessionGoalChangedCallback: vi.fn(),
      }),
      setCurrentSessionScheduledTaskCreator: vi.fn(),
      getCurrentSessionScheduledTaskCreator: vi.fn(),
      getToolRegistry: vi.fn().mockReturnValue({
        getTool: vi.fn(),
        ensureTool: vi.fn().mockResolvedValue(true),
      }),
      getFileService: vi.fn().mockReturnValue({
        shouldGitIgnoreFile: vi.fn().mockReturnValue(false),
      }),
      getFileFilteringRespectGitIgnore: vi.fn().mockReturnValue(true),
      getEnableRecursiveFileSearch: vi.fn().mockReturnValue(false),
      getTargetDir: vi.fn().mockReturnValue('/tmp'),
      getProjectRoot: vi.fn().mockReturnValue('/repo'),
      getDebugMode: vi.fn().mockReturnValue(false),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      isCronEnabled: vi.fn().mockReturnValue(false),
      getSessionTokenLimit: vi.fn().mockReturnValue(0),
      getLlmClient: vi.fn().mockReturnValue(mockLlmClient),
      getManagedAutoMemoryEnabled: vi.fn().mockReturnValue(false),
      getMemoryManager: vi.fn().mockReturnValue({
        resetExhaustedBodyRefsForCurrentTurn: vi.fn(),
      }),
      getDisableAllHooks: vi.fn().mockReturnValue(false),
      hasHooksForEvent: vi.fn().mockReturnValue(true),
      getMessageBus: vi.fn().mockReturnValue(messageBus),
      getStopHookBlockingCap: vi.fn().mockReturnValue(0),
      getBackgroundTaskRegistry: vi.fn().mockReturnValue({
        setNotificationCallback: vi.fn(),
        setStatusChangeCallback: vi.fn(),
        clearStatusChangeCallback: vi.fn(),
        listUnfinalizedBackgroundAgentIds: vi.fn().mockReturnValue([]),
      }),
      getMonitorRegistry: vi.fn().mockReturnValue({
        setNotificationCallback: vi.fn(),
      }),
      getBackgroundShellRegistry: vi.fn().mockReturnValue({
        setNotificationCallback: vi.fn(),
        setStatusChangeCallback: vi.fn(),
        clearStatusChangeCallback: vi.fn(),
        hasRunningEntries: vi.fn().mockReturnValue(false),
      }),
      getWorkflowRunRegistry: vi.fn().mockReturnValue({
        setStatusChangeCallback: vi.fn(),
        clearStatusChangeCallback: vi.fn(),
        setCompletionCallback: vi.fn(),
        setSnapshotPersistedCallback: vi.fn(),
        setApprovalRequestCallback: vi.fn(),
      }),
      setSubSessionSpawner: vi.fn(),
      getSubSessionSpawner: vi.fn(),
      getGoalProposalHostSupported: vi.fn().mockReturnValue(false),
      getGoalRuntime: vi.fn(() => {
        throw new GoalPersistenceUnavailableError();
      }),
      getGoalRuntimeReady: vi
        .fn()
        .mockRejectedValue(new GoalPersistenceUnavailableError()),
    } as unknown as Config;

    mockClient = {
      sessionUpdate: vi.fn().mockResolvedValue(undefined),
      requestPermission: vi.fn().mockResolvedValue({
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
      }),
      extNotification: vi.fn().mockResolvedValue(undefined),
    } as unknown as AgentSideConnection;

    mockSettings = {
      merged: {},
      isTrusted: false,
      user: { settings: {} },
      workspace: { settings: {} },
      setValue: vi.fn(),
    } as unknown as LoadedSettings;
  });

  afterEach(() => {
    Storage.setRuntimeBaseDir(null);
    vi.restoreAllMocks();
    vi.clearAllTimers();
  });

  it.each([
    { position: 'trailing', suffix: [] },
    { position: 'before a suffix', suffix: [{ text: 'later context' }] },
  ])(
    'does not re-append an unchanged UserPromptSubmit context block ($position)',
    async ({ suffix }) => {
      vi.mocked(mockChat.getHistory).mockReturnValue([
        {
          role: 'user',
          parts: [
            { text: 'an earlier prompt' },
            createUserPromptSubmitContextPart('extra hook context'),
            ...suffix,
          ],
        },
      ]);

      const session = new Session(
        SESSION_ID,
        mockConfig,
        mockClient,
        mockSettings,
      );

      await session.prompt({
        sessionId: SESSION_ID,
        prompt: [{ type: 'text', text: 'hello' }],
      });

      expect(messageBus.request).toHaveBeenCalledOnce();
      expect(sentTextParts(mockChat)).toEqual(['hello']);
    },
  );
});
