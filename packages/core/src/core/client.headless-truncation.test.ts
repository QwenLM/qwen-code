/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/config.js';
import type { LlmChat } from './llm-chat.js';
import { CommitAttributionService } from '../services/commitAttribution.js';

import { trace } from '@opentelemetry/api';
import { drain } from '../test-utils/model-fixtures.js';
import { LlmClient, SendMessageType } from './client.js';
import { FinishReason } from './genai-compat.js';
import { finishTurnTiming } from './turn-timing-tracker.js';
import { Turn, LlmEventType } from './turn.js';

const tel = vi.hoisted(() => ({
  endInteractionSpan: vi.fn(),
  getActiveInteractionSpan: vi.fn(),
  startInteractionSpan: vi.fn(),
}));
vi.mock('../telemetry/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../telemetry/index.js')>()),
  ...tel,
}));
vi.mock('../utils/nextSpeakerChecker.js', () => ({
  checkNextSpeaker: vi.fn().mockResolvedValue(null),
}));

it.each([false, true])(
  'leaves the truncated interaction open for the headless terminal result (skip next speaker=%s)',
  async (skipNextSpeaker) => {
    vi.clearAllMocks();
    const owner = trace.wrapSpanContext({
      traceId: '12345678901234567890123456789012',
      spanId: '1234567890123456',
      traceFlags: 0,
    });
    tel.getActiveInteractionSpan.mockReturnValue(owner);
    const config = {
      assertCanStartTurn: vi.fn(async () => undefined),
      getUsageStatisticsEnabled: vi.fn(() => false),
      getDisableAllHooks: vi.fn(() => false),
      getMessageBus: () => undefined,
      hasHooksForEvent: () => false,
      getStopHookBlockingCap: vi.fn(() => 8),
      getIdeMode: vi.fn(() => false),
      getArenaAgentClient: vi.fn(() => null),
      getSkipNextSpeakerCheck: () => skipNextSpeaker,
      getJsonSchema: () => ({ type: 'object' }),
      getMaxToolCallsPerTurn: vi.fn(() => Number.POSITIVE_INFINITY),
      getToolRegistry: vi.fn(() => ({
        getAllToolNames: () => [],
        getTool: () => undefined,
      })),
      startActiveTodoWorkChain: vi.fn(),
      startAutomaticActiveTodoWorkChain: vi.fn(),
      endAutomaticActiveTodoWorkChain: vi.fn(),
      takeActiveTodoReminder: vi.fn(() => undefined),
      getActiveTodoReminder: vi.fn(() => undefined),
      isManagedMemoryAvailable: vi.fn(() => false),
      getContentGeneratorConfig: vi.fn(() => ({
        model: 'test-model',
        contextWindowSize: 128_000,
      })),
      getModel: vi.fn(() => 'test-model'),
      getDebugMode: vi.fn(() => false),
      getMaxSessionTurns: vi.fn(() => -1),
      getChatCompression: vi.fn(() => ({})),
      getSessionTokenLimit: vi.fn(() => undefined),
      getChatRecordingService: vi.fn(() => undefined),
      getLoopDetectionService: vi.fn(() => ({
        reset: vi.fn(),
        turnStarted: vi.fn(),
        addAndCheck: vi.fn(() => false),
        checkForLoop: vi.fn(async () => false),
      })),
      getManagedAutoMemoryEnabled: vi.fn(() => false),
      getMemoryManager: vi.fn(() => ({
        resetExhaustedBodyRefsForCurrentTurn: vi.fn(),
        reconcileMemoryBodiesPresentInHistory: vi.fn(),
        restoreMemoryBodiesPresentInHistory: vi.fn(),
      })),
      getAutoSkillEnabled: vi.fn(() => false),
      getSessionId: vi.fn(() => 'stop-barrier-session'),
      getProjectRoot: vi.fn(() => '/tmp'),
      getTargetDir: vi.fn(() => '/tmp'),
      getClearContextOnIdle: vi.fn(() => ({
        toolResultsThresholdMinutes: 60,
        toolResultsNumToKeep: 5,
      })),
      getApprovalMode: vi.fn(() => ApprovalMode.DEFAULT),
      getGoalProposalHostSupported: vi.fn(() => false),
      getSystemPrompt: vi.fn(() => undefined),
      getOutputStyle: vi.fn(() => undefined),
      getExperimentalZedIntegration: vi.fn(() => false),
      isInteractive: vi.fn(() => true),
      getSdkMode: vi.fn(() => false),
      getArenaManager: vi.fn(() => null),
      getFileHistoryService: vi.fn(() => ({
        makeSnapshot: vi.fn(async () => undefined),
        getSnapshots: vi.fn(() => []),
      })),
      getCommitAttributionService: vi.fn(() => new CommitAttributionService()),
    } as unknown as Config;

    const client = new LlmClient(config);
    client['chat'] = {
      getUserContentPushCount: vi.fn(() => 0),
      getHistory: vi.fn(() => []),
      getHistoryLength: vi.fn(() => 0),
      stripOrphanedUserEntriesFromHistory: vi.fn(() => []),
      peekLastPromptTokenCount: vi.fn(() => 0),
    } as unknown as LlmChat;
    client['drainPendingAddedMcpToolsReminder'] = vi.fn();
    client['drainSkillAndCommandReminders'] = vi.fn(async () => undefined);
    client['drainAgentReminders'] = vi.fn(async () => undefined);

    const run = vi
      .spyOn(Turn.prototype, 'run')
      .mockImplementationOnce(async function* (this: Turn) {
        this.finishReason = FinishReason.MAX_TOKENS;
        yield { type: LlmEventType.Content as const, value: 'partial answer' };
      });
    try {
      await drain(
        client.sendMessageStream(
          [{ text: 'return structured output' }],
          new AbortController().signal,
          'headless-truncated',
          {
            type: SendMessageType.UserQuery,
            deferTruncatedInteractionEnd: true,
          },
        ),
      );
      expect(run).toHaveBeenCalledOnce();
      expect(tel.endInteractionSpan).not.toHaveBeenCalled();
    } finally {
      run.mockRestore();
      finishTurnTiming('headless-truncated', 'error');
    }
  },
);
