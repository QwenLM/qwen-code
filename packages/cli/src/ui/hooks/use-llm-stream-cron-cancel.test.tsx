/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { FinishReason } from '@google/genai';
import type { Config, LlmClient } from '@qwen-code/qwen-code-core';
import {
  ApprovalMode,
  AuthType,
  LlmEventType as ServerLlmEventType,
  MAX_BACKGROUND_NOTIFICATION_QUEUE,
  SendMessageType,
} from '@qwen-code/qwen-code-core';
import { CronScheduler } from '@qwen-code/qwen-code-core/services/cronScheduler.js';
import type { LoadedSettings } from '../../config/settings.js';
import { StreamingState, type HistoryItem } from '../types.js';
import type { UseHistoryManagerReturn } from './useHistoryManager.js';
import { useLlmStream } from './use-llm-stream.js';

const mockSendMessageStream = vi.hoisted(() => vi.fn());
const mockSetShellNotificationCallback = vi.hoisted(() => vi.fn());
const mockSetAgentNotificationCallback = vi.hoisted(() => vi.fn());
const mockSetMonitorNotificationCallback = vi.hoisted(() => vi.fn());
const mockSetWorkflowCompletionCallback = vi.hoisted(() => vi.fn());

vi.mock('./useReactToolScheduler.js', () => ({
  useReactToolScheduler: vi.fn(() => [[], vi.fn(), vi.fn(), vi.fn()]),
  mapToDisplay: vi.fn(),
}));

vi.mock('./useKeypress.js', () => ({
  useKeypress: vi.fn(),
}));

vi.mock('./shellCommandProcessor.js', () => ({
  useShellCommandProcessor: vi.fn(() => ({
    handleShellCommand: vi.fn(),
  })),
}));

vi.mock('./atCommandProcessor.js', () => ({
  handleAtCommand: vi.fn(async ({ query }: { query: string }) => ({
    processedQuery: [{ text: query }],
    shouldProceed: true,
  })),
}));

vi.mock('../contexts/SessionContext.js', () => ({
  useSessionStats: vi.fn(() => ({
    stats: { sessionId: 'test-session-id' },
    startNewPrompt: vi.fn(),
    recordUserPrompt: vi.fn(),
    addUsage: vi.fn(),
    getPromptCount: vi.fn(() => 1),
  })),
}));

vi.mock('../contexts/UIStateContext.js', () => ({
  useUIState: vi.fn(() => ({
    sessionStates: { sessionId: 'test-session-id' },
  })),
}));

vi.mock('../../dualOutput/DualOutputContext.js', () => ({
  useDualOutput: vi.fn(() => null),
}));

vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    logUserPrompt: vi.fn(),
    UserPromptEvent: vi.fn(),
    logConversationFinishedEvent: vi.fn(),
    runVisionBridge: vi.fn(),
  };
});

describe('useLlmStream queued cron cancellation', () => {
  let scheduler: CronScheduler;
  let mockAddItem: ReturnType<typeof vi.fn>;
  let mockConfig: Config;
  let mockClient: LlmClient;
  let mockSettings: LoadedSettings;

  beforeEach(() => {
    vi.clearAllMocks();
    scheduler = new CronScheduler(null);
    vi.spyOn(scheduler, 'enableDurable').mockResolvedValue(undefined);
    mockAddItem = vi.fn();

    mockSendMessageStream.mockImplementation(async function* () {
      await new Promise((resolve) => setTimeout(resolve, 0));
      yield {
        type: ServerLlmEventType.Finished,
        value: { reason: FinishReason.STOP, usageMetadata: undefined },
      };
    });

    mockClient = {
      sendMessageStream: mockSendMessageStream,
      addHistory: vi.fn(),
      getChat: vi.fn().mockReturnValue({ addHistory: vi.fn() }),
      consumePendingMemoryTaskPromises: vi.fn().mockReturnValue([]),
      recordCompletedToolCall: vi.fn(),
      getHistoryFunctionResponseIds: vi.fn().mockReturnValue(new Set<string>()),
      getSynthesizedRepairCallIds: vi.fn().mockReturnValue(new Set<string>()),
      replaceSynthesizedToolResponse: vi.fn().mockReturnValue(false),
      getHistoryToolCallFingerprints: vi
        .fn()
        .mockReturnValue(new Map<string, string>()),
      getChatRecordingService: vi.fn().mockReturnValue({
        recordThought: vi.fn(),
        initialize: vi.fn(),
        recordMessage: vi.fn(),
        recordMessageTokens: vi.fn(),
        recordToolCalls: vi.fn(),
        getConversationFile: vi.fn(),
      }),
    } as unknown as LlmClient;

    mockConfig = {
      sessionId: 'test-session-id',
      getSessionId: vi.fn(() => 'test-session-id'),
      getDebugMode: vi.fn(() => false),
      getCheckpointingEnabled: vi.fn(() => false),
      getFileCheckpointingEnabled: vi.fn(() => false),
      getUsageStatisticsEnabled: vi.fn(() => false),
      addHistory: vi.fn(),
      getTargetDir: vi.fn(() => '/workspace'),
      getWorkingDir: vi.fn(() => '/workspace'),
      getProjectRoot: vi.fn(() => '/workspace'),
      getApprovalMode: vi.fn(() => ApprovalMode.DEFAULT),
      getLlmClient: vi.fn(() => mockClient),
      getToolRegistry: vi.fn(() => ({
        getTool: vi.fn(),
        getAllTools: vi.fn(() => []),
        getToolSchemaList: vi.fn(() => []),
        getAllToolNames: vi.fn(() => []),
      })),
      getModel: vi.fn(() => 'qwen3-coder-plus'),
      getContentGeneratorConfig: vi.fn(() => ({
        model: 'qwen3-coder-plus',
        authType: AuthType.USE_OPENAI,
      })),
      getMaxSessionTurns: vi.fn(() => 50),
      getArenaAgentClient: vi.fn(() => null),
      isCronEnabled: vi.fn(() => true),
      getCronScheduler: vi.fn(() => scheduler),
      getEmitToolUseSummaries: vi.fn(() => false),
      getFastModel: vi.fn(() => undefined),
      getQuotaErrorOccurred: vi.fn(() => false),
      setQuotaErrorOccurred: vi.fn(),
      getDisableAllHooks: vi.fn(() => true),
      hasHooksForEvent: vi.fn(() => false),
      getMessageBus: vi.fn(() => null),
      getTeamManager: vi.fn(() => null),
      onTeamManagerChange: vi.fn(),
      getSwarmManager: vi.fn(() => null),
      onSwarmManagerChange: vi.fn(),
      getChatRecordingService: vi.fn(() => undefined),
      getBackgroundTaskRegistry: vi.fn(() => ({
        setNotificationCallback: mockSetAgentNotificationCallback,
        list: vi.fn(() => []),
      })),
      getBackgroundShellRegistry: vi.fn(() => ({
        setNotificationCallback: mockSetShellNotificationCallback,
        get: vi.fn(() => undefined),
        list: vi.fn(() => []),
      })),
      getMonitorRegistry: vi.fn(() => ({
        setNotificationCallback: mockSetMonitorNotificationCallback,
        get: vi.fn(() => undefined),
        list: vi.fn(() => []),
      })),
      getWorkflowRunRegistry: vi.fn(() => ({
        setCompletionCallback: mockSetWorkflowCompletionCallback,
        list: vi.fn(() => []),
      })),
      getGoalRuntime: vi.fn(() => ({
        getSnapshot: vi.fn(() => ({ goal: null, activity: 'idle' })),
        subscribe: vi.fn(() => vi.fn()),
      })),
      getContextFileName: vi.fn(() => undefined),
      getInteractiveModSession: vi.fn(() => undefined),
    } as unknown as Config;

    mockSettings = {
      merged: { preferredEditor: 'vscode' },
      user: { path: '/user/settings.json', settings: {} },
      workspace: { path: '/workspace/.qwen/settings.json', settings: {} },
      errors: [],
      forScope: vi.fn(),
      setValue: vi.fn(),
    } as unknown as LoadedSettings;
  });

  afterEach(() => {
    scheduler.destroy();
  });

  function createBlockedDrain() {
    let blocked = true;
    const goalQueueRef = {
      current: {
        peekNextUserBatchKey: () => undefined,
        hasQueuedUserMessages: vi.fn(() => blocked),
        getPendingSubmissionCount: vi.fn(() => (blocked ? 1 : 0)),
        claimGoalTurn: vi.fn(() => undefined),
        waitForReservationSettlement: vi.fn().mockResolvedValue(undefined),
      },
    } as unknown as Parameters<typeof useLlmStream>[24];
    return {
      goalQueueRef,
      release: () => {
        blocked = false;
      },
    };
  }

  function renderStream(goalQueueRef: Parameters<typeof useLlmStream>[24]) {
    const props = {
      client: mockClient,
      history: [] as HistoryItem[],
      addItem: mockAddItem as unknown as UseHistoryManagerReturn['addItem'],
      config: mockConfig,
      onDebugMessage: vi.fn(),
      handleSlashCommand: vi
        .fn()
        .mockResolvedValue(false) as unknown as Parameters<
        typeof useLlmStream
      >[7],
      shellModeActive: false,
      loadedSettings: mockSettings,
    };

    const hook = renderHook(
      (p: typeof props) =>
        useLlmStream(
          p.client,
          p.history,
          p.addItem,
          p.config,
          true,
          p.loadedSettings,
          p.onDebugMessage,
          p.handleSlashCommand,
          p.shellModeActive,
          () => 'vscode',
          () => {},
          () => Promise.resolve(),
          false,
          () => {},
          () => {},
          () => {},
          () => {},
          80,
          24,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          goalQueueRef,
        ),
      { initialProps: props },
    );

    return {
      rerender: () => hook.rerender({ ...props, history: [] }),
      streamingState: () => hook.result.current.streamingState,
    };
  }

  const notificationTexts = () =>
    mockAddItem.mock.calls
      .filter(([item]) => (item as { type?: string }).type === 'notification')
      .map(([item]) => (item as { text: string }).text);

  it('drops queued recurring cron prompts after delete during overflow and frees slots without reporting them as overflow', async () => {
    const { goalQueueRef, release } = createBlockedDrain();
    const { rerender } = renderStream(goalQueueRef);
    await waitFor(() => expect(scheduler.running).toBe(true));

    const shellCallback = mockSetShellNotificationCallback.mock
      .calls[0]![0] as (
      displayText: string,
      modelText: string,
      meta: { shellId: string; status: string },
    ) => void;

    const recurring = scheduler.create(
      '*/2 * * * *',
      'CHECK_STATUS_PROMPT_21825',
      true,
    );
    recurring.jitterMs = 0;

    const baseMs = Math.floor(Date.now() / 60_000) * 60_000 + 2 * 60_000;
    act(() => {
      scheduler.tick(new Date(baseMs + 1_000));
      scheduler.tick(new Date(baseMs + 2 * 60_000 + 1_000));
      scheduler.tick(new Date(baseMs + 4 * 60_000 + 1_000));
      for (let i = 0; i < MAX_BACKGROUND_NOTIFICATION_QUEUE; i++) {
        shellCallback(`shell ${i}`, `<shell-${i} />`, {
          shellId: `sh_${i}`,
          status: 'completed',
        });
      }
    });

    await act(async () => {
      await scheduler.delete(recurring.id);
    });

    act(() => {
      for (let i = 0; i < 3; i++) {
        shellCallback(`after-delete ${i}`, `<shell-after-${i} />`, {
          shellId: `sh_after_${i}`,
          status: 'completed',
        });
      }
    });

    release();
    rerender();

    await waitFor(() => expect(mockSendMessageStream).toHaveBeenCalledTimes(1));
    const submitted = JSON.stringify(mockSendMessageStream.mock.calls[0]![0]);
    expect(submitted).toContain('<kind>queue</kind>');
    expect(submitted).toContain('3 shell results');
    expect(submitted).toContain('<shell-after-2 />');
    expect(submitted).not.toContain('CHECK_STATUS_PROMPT_21825');
    expect(notificationTexts()).not.toContainEqual(
      expect.stringContaining('CHECK_STATUS_PROMPT_21825'),
    );
    expect(notificationTexts()).not.toContainEqual(
      expect.stringContaining('cron'),
    );
  });

  it('drops only the cancelled recurring job while delivering one-shot and expired final fires with identical prompts', async () => {
    // Each turn stays open until the hook has committed it. The zero-latency
    // stream from beforeEach can finish inside the very commit that started the
    // turn, so the hook never sees a transition to re-arm its drain from and
    // the next queued prompt waits forever. A real stream stays in flight.
    let finishTurn: (() => void) | undefined;
    mockSendMessageStream.mockImplementation(async function* () {
      await new Promise<void>((resolve) => {
        finishTurn = resolve;
      });
      yield {
        type: ServerLlmEventType.Finished,
        value: { reason: FinishReason.STOP, usageMetadata: undefined },
      };
    });

    const { goalQueueRef, release } = createBlockedDrain();
    const { rerender, streamingState } = renderStream(goalQueueRef);
    await waitFor(() => expect(scheduler.running).toBe(true));

    const sharedPrompt = 'IDENTICAL_CRON_PROMPT_21825';
    const recurring = scheduler.create('* * * * *', sharedPrompt, true);
    const oneShot = scheduler.create('* * * * *', sharedPrompt, false);
    const expiring = scheduler.create('* * * * *', sharedPrompt, true);
    recurring.jitterMs = 0;
    oneShot.jitterMs = 0;
    expiring.jitterMs = 0;

    const fireAtMs = Math.floor(Date.now() / 60_000) * 60_000 + 2 * 60_000;
    expiring.expiresAt = fireAtMs;

    act(() => {
      scheduler.tick(new Date(fireAtMs + 1_000));
    });

    await act(async () => {
      expect(await scheduler.delete(recurring.id)).toBe(true);
    });

    release();
    rerender();

    // Run the queue dry, one turn at a time, so a prompt that should have
    // been dropped starts a turn of its own and shows up in the counts below.
    for (;;) {
      const started = await waitFor(
        () => {
          expect(finishTurn).toBeDefined();
          expect(streamingState()).toBe(StreamingState.Responding);
        },
        { timeout: 1000 },
      ).then(
        () => true,
        () => false,
      );
      if (!started) break;
      await act(async () => {
        const finish = finishTurn;
        finishTurn = undefined;
        finish?.();
      });
    }

    expect(mockSendMessageStream).toHaveBeenCalledTimes(2);
    const cronCalls = mockSendMessageStream.mock.calls.filter(
      (call) =>
        (call[3] as { type?: SendMessageType } | undefined)?.type ===
          SendMessageType.Cron &&
        JSON.stringify(call[0]).includes(sharedPrompt),
    );
    expect(cronCalls).toHaveLength(2);
    expect(
      notificationTexts().filter((text) => text.includes(sharedPrompt)),
    ).toHaveLength(2);
  });
});
