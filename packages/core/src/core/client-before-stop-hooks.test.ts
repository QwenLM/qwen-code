/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/config.js';
import type { LlmChat } from './llm-chat.js';
import { CommitAttributionService } from '../services/commitAttribution.js';
import { MessageBusType } from '../confirmation-bus/types.js';

const turnMocks = vi.hoisted(() => ({
  run: vi.fn(),
}));

vi.mock('./turn.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./turn.js')>();
  class MockTurn {
    pendingToolCalls: unknown[] = [];
    finishReason: undefined;

    run(...args: unknown[]) {
      return turnMocks.run(...args);
    }
  }
  return { ...actual, Turn: MockTurn };
});

vi.mock('../utils/nextSpeakerChecker.js', () => ({
  checkNextSpeaker: vi.fn().mockResolvedValue(null),
}));

import { LlmClient, SendMessageType } from './client.js';
import { LlmEventType, type ServerLlmStreamEvent } from './turn.js';

function createDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('LlmClient.sendMessageStream beforeStopHooks barrier', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('awaits options.beforeStopHooks after the model turn ends and strictly before dispatching Stop hooks', async () => {
    const events: string[] = [];
    const barrier = createDeferred();
    const barrierStarted = createDeferred();

    const messageBus = {
      request: vi.fn(async (req: { type?: string; eventName?: string }) => {
        if (
          req.type === MessageBusType.HOOK_EXECUTION_REQUEST &&
          req.eventName === 'Stop'
        ) {
          events.push('stopHook:request');
        }
        return { output: {} };
      }),
    };

    const config = {
      assertCanStartTurn: vi.fn(async () => undefined),
      getUsageStatisticsEnabled: vi.fn(() => false),
      getDisableAllHooks: vi.fn(() => false),
      getMessageBus: vi.fn(() => messageBus),
      hasHooksForEvent: vi.fn((name: string) => name === 'Stop'),
      getStopHookBlockingCap: vi.fn(() => 8),
      getIdeMode: vi.fn(() => false),
      getArenaAgentClient: vi.fn(() => null),
      getSkipNextSpeakerCheck: vi.fn(() => false),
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

    turnMocks.run.mockImplementation(async function* () {
      events.push('model:start');
      yield {
        type: LlmEventType.Content,
        value: 'All done.',
      } as ServerLlmStreamEvent;
      events.push('model:done');
    });

    const controller = new AbortController();
    const drainPromise = (async () => {
      const stream = client.sendMessageStream(
        [{ text: 'hello' }],
        controller.signal,
        'prompt-stop-barrier',
        {
          type: SendMessageType.UserQuery,
          beforeStopHooks: async () => {
            events.push('beforeStopHooks:start');
            barrierStarted.resolve();
            await barrier.promise;
            events.push('beforeStopHooks:done');
          },
        },
      );
      for await (const _event of stream) {
        // drain
      }
    })();

    await barrierStarted.promise;
    await new Promise((r) => setTimeout(r, 25));

    // Model already ran while barrier was pending; Stop hook must NOT have fired yet.
    expect(events).toEqual([
      'model:start',
      'model:done',
      'beforeStopHooks:start',
    ]);
    expect(messageBus.request).not.toHaveBeenCalled();

    barrier.resolve();
    await drainPromise;

    expect(messageBus.request).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      'model:start',
      'model:done',
      'beforeStopHooks:start',
      'beforeStopHooks:done',
      'stopHook:request',
    ]);
  });
});
