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

function makeConfig(service: unknown, enabled = true): Config {
  return {
    assertCanStartTurn: vi.fn(async () => undefined),
    getUsageStatisticsEnabled: vi.fn(() => false),
    getDisableAllHooks: vi.fn(() => true),
    getMessageBus: vi.fn(() => undefined),
    hasHooksForEvent: vi.fn(() => false),
    getStopHookBlockingCap: vi.fn(() => 8),
    getIdeMode: vi.fn(() => false),
    getArenaAgentClient: vi.fn(() => null),
    getSkipNextSpeakerCheck: vi.fn(() => false),
    getMaxToolCallsPerTurn: vi.fn(() => Number.POSITIVE_INFINITY),
    getToolRegistry: vi.fn(() => ({
      getAllToolNames: () => [],
      getTool: () => undefined,
      getFunctionDeclarations: () => [],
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
    getSessionId: vi.fn(() => 'diff-remember-session'),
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
    getDiffRememberEnabled: vi.fn(() => enabled),
    getDiffRememberService: vi.fn(() => service),
    getFileReadCache: vi.fn(() => ({})),
  } as unknown as Config;
}

function makeClient(service: unknown, enabled = true) {
  const config = makeConfig(service, enabled);
  const client = new LlmClient(config);
  const chat = {
    getUserContentPushCount: vi.fn(() => 0),
    getHistory: vi.fn(() => []),
    getHistoryLength: vi.fn(() => 0),
    stripOrphanedUserEntriesFromHistory: vi.fn(() => []),
    peekLastPromptTokenCount: vi.fn(() => 0),
    addHistory: vi.fn(),
  };
  client['chat'] = chat as unknown as LlmChat;
  client['drainPendingAddedMcpToolsReminder'] = vi.fn();
  client['drainSkillAndCommandReminders'] = vi.fn(async () => undefined);
  client['drainAgentReminders'] = vi.fn(async () => undefined);
  return { client, chat };
}

async function drainStream(stream: AsyncIterable<ServerLlmStreamEvent>) {
  for await (const _event of stream) {
    // drain
  }
}

describe('LlmClient.sendMessageStream diff-remember integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    turnMocks.run.mockImplementation(async function* () {
      yield {
        type: LlmEventType.Content,
        value: 'All done.',
      } as ServerLlmStreamEvent;
    });
  });

  it('injects a tail reminder for UserQuery and commits after addHistory', async () => {
    const events: string[] = [];
    const commit = vi.fn(() => events.push('commit'));
    const reminder = '<system-reminder>\nNote: changed\n</system-reminder>';
    const service = {
      preparePromptReminder: vi.fn(async () => ({ reminder, commit })),
    };
    const { client, chat } = makeClient(service);
    chat.addHistory.mockImplementation(() => events.push('addHistory'));
    const ac = new AbortController();

    await drainStream(
      client.sendMessageStream([{ text: 'status?' }], ac.signal, 'p1', {
        type: SendMessageType.UserQuery,
      }),
    );

    expect(service.preparePromptReminder).toHaveBeenCalledWith(
      expect.anything(),
    );
    expect(chat.addHistory).toHaveBeenCalledWith({
      role: 'user',
      parts: [{ text: reminder }],
    });
    expect(events).toEqual(['addHistory', 'commit']);
  });

  it('does not inject for Cron or concurrent side queries', async () => {
    const service = {
      preparePromptReminder: vi.fn(async () => undefined),
    };
    const { client, chat } = makeClient(service);

    await drainStream(
      client.sendMessageStream(
        [{ text: 'cron' }],
        new AbortController().signal,
        'p2',
        { type: SendMessageType.Cron },
      ),
    );
    await drainStream(
      client.sendMessageStream(
        [{ text: 'side' }],
        new AbortController().signal,
        'p3',
        { type: SendMessageType.UserQuery, isConcurrentSideQuery: true },
      ),
    );

    expect(service.preparePromptReminder).not.toHaveBeenCalled();
    expect(chat.addHistory).not.toHaveBeenCalled();
  });
  it('does not inject when opt-in is disabled', async () => {
    const service = {
      preparePromptReminder: vi.fn(async () => undefined),
    };
    const { client, chat } = makeClient(service, false);

    await drainStream(
      client.sendMessageStream(
        [{ text: 'status?' }],
        new AbortController().signal,
        'p-disabled',
        { type: SendMessageType.UserQuery },
      ),
    );

    expect(service.preparePromptReminder).not.toHaveBeenCalled();
    expect(chat.addHistory).not.toHaveBeenCalled();
  });
});
