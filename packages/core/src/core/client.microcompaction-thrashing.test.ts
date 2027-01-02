/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Content, Part, PartListUnion } from '@google/genai';
import type { Config, ClearContextOnIdleSettings } from '../config/config.js';
import { ApprovalMode } from '../config/config.js';
import { DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD } from '../config/clearContextDefaults.js';
import type { LlmChat } from './llm-chat.js';
import { CommitAttributionService } from '../services/commitAttribution.js';
import { FileReadCache } from '../services/fileReadCache.js';

const turnMocks = vi.hoisted(() => ({
  run: vi.fn(),
  nextPendingToolCalls: [] as unknown[],
}));

vi.mock('./turn.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./turn.js')>();
  class MockTurn {
    pendingToolCalls: unknown[] = [];
    finishReason: undefined;

    run(...args: unknown[]) {
      this.pendingToolCalls = [...turnMocks.nextPendingToolCalls];
      return turnMocks.run(...args);
    }
  }
  return { ...actual, Turn: MockTurn };
});

vi.mock('../utils/nextSpeakerChecker.js', () => ({
  checkNextSpeaker: vi.fn().mockResolvedValue(null),
}));

import { LlmClient, SendMessageType } from './client.js';
import { LlmEventType } from './turn.js';

interface HarnessOptions {
  model?: string;
  contextWindowSize?: number;
  autoCompactTokenLimit?: number;
  clearContextOnIdle?: ClearContextOnIdleSettings;
  hasExplicitThreshold?: boolean;
  initialHistory?: Content[];
}

function createClientHarness(opts: HarnessOptions = {}) {
  let history: Content[] = [...(opts.initialHistory ?? [])];
  const fileReadCache = new FileReadCache();
  const setHistory = vi.fn((next: Content[]) => {
    history = [...next];
  });

  const config = {
    assertCanStartTurn: vi.fn(async () => undefined),
    getUsageStatisticsEnabled: vi.fn(() => false),
    getDisableAllHooks: vi.fn(() => true),
    getMessageBus: vi.fn(() => undefined),
    hasHooksForEvent: vi.fn(() => false),
    getStopHookBlockingCap: vi.fn(() => 8),
    getIdeMode: vi.fn(() => false),
    getArenaAgentClient: vi.fn(() => null),
    getSkipNextSpeakerCheck: vi.fn(() => true),
    getMaxToolCallsPerTurn: vi.fn(() => Number.POSITIVE_INFINITY),
    getToolRegistry: vi.fn(() => ({
      getAllToolNames: () => [],
      getTool: () => undefined,
      clearRevealedDeferredTools: vi.fn(),
      clearReviewedDeclarations: vi.fn(),
    })),
    startActiveTodoWorkChain: vi.fn(),
    startAutomaticActiveTodoWorkChain: vi.fn(),
    endAutomaticActiveTodoWorkChain: vi.fn(),
    takeActiveTodoReminder: vi.fn(() => undefined),
    getActiveTodoReminder: vi.fn(() => undefined),
    isManagedMemoryAvailable: vi.fn(() => false),
    getContentGeneratorConfig: vi.fn(() => ({
      model: opts.model ?? 'test-model',
      ...(opts.contextWindowSize !== undefined
        ? { contextWindowSize: opts.contextWindowSize }
        : {}),
    })),
    getModel: vi.fn(() => opts.model ?? 'test-model'),
    autoCompactTokenLimit: opts.autoCompactTokenLimit,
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
      markAllMemoryBodiesEvictedFromHistory: vi.fn(),
      markMemoryBodiesEvictedFromHistory: vi.fn(),
      resetMemoryBodyStateForSession: vi.fn(),
      invalidatePendingExtract: vi.fn(),
    })),
    getAutoSkillEnabled: vi.fn(() => false),
    getSessionId: vi.fn(() => 'mc-thrash-session'),
    getProjectRoot: vi.fn(() => '/tmp'),
    getTargetDir: vi.fn(() => '/tmp'),
    getClearContextOnIdle: vi.fn(
      () =>
        opts.clearContextOnIdle ?? {
          toolResultsThresholdMinutes: 60,
          toolResultsNumToKeep: 1,
          toolResultsTotalCharsThreshold:
            DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD,
        },
    ),
    hasExplicitToolResultsTotalCharsThreshold: vi.fn(
      () => opts.hasExplicitThreshold ?? false,
    ),
    getFileReadCache: vi.fn(() => fileReadCache),
    getExecutionEnvironment: vi.fn(() => undefined),
    getApprovalMode: vi.fn(() => ApprovalMode.DEFAULT),
    getGoalProposalHostSupported: vi.fn(() => false),
    getSystemPrompt: vi.fn(() => undefined),
    getOutputStyle: vi.fn(() => undefined),
    getExperimentalZedIntegration: vi.fn(() => false),
    isInteractive: vi.fn(() => false),
    getSdkMode: vi.fn(() => false),
    getArenaManager: vi.fn(() => null),
    getFileHistoryService: vi.fn(() => ({
      makeSnapshot: vi.fn(async () => undefined),
      getSnapshots: vi.fn(() => []),
    })),
    getCommitAttributionService: vi.fn(() => new CommitAttributionService()),
    getHookSystem: vi.fn(() => undefined),
    getBaseLlmClient: vi.fn(() => ({
      clearPerModelGeneratorCache: vi.fn(),
    })),
    resetWorkflowModeContext: vi.fn(),
    prepareWorkflowMode: vi.fn(() => ({})),
  } as unknown as Config;

  const client = new LlmClient(config);
  client['chat'] = {
    getUserContentPushCount: vi.fn(() => 0),
    getHistory: vi.fn(() => [...history]),
    getHistoryShallow: vi.fn(() => history),
    getHistoryLength: vi.fn(() => history.length),
    getCompletedToolCallIds: vi.fn(() => []),
    setHistory,
    stripOrphanedUserEntriesFromHistory: vi.fn(() => []),
    peekLastPromptTokenCount: vi.fn(() => 0),
  } as unknown as LlmChat;
  client['drainPendingAddedMcpToolsReminder'] = vi.fn();
  client['drainSkillAndCommandReminders'] = vi.fn(async () => undefined);
  client['drainAgentReminders'] = vi.fn(async () => undefined);

  return {
    client,
    config,
    setHistory,
    getHistory: () => history,
    pushHistory: (...entries: Content[]) => {
      history.push(...entries);
    },
  };
}

function makeReadHistory(
  count: number,
  charsEach: number,
  filePath = '/repo/src/autofix-pr.ts',
): Content[] {
  const entries: Content[] = [];
  for (let i = 0; i < count; i++) {
    const id = `init-${i}`;
    entries.push(
      {
        role: 'model',
        parts: [
          {
            functionCall: {
              id,
              name: 'read_file',
              args: { file_path: filePath },
            },
          },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id,
              name: 'read_file',
              response: { output: 'A'.repeat(charsEach) },
            },
          },
        ],
      },
    );
  }
  return entries;
}

describe('LlmClient window-scaled microcompaction and reread thrashing guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    turnMocks.nextPendingToolCalls = [];
    turnMocks.run.mockImplementation(async function* () {
      yield { type: LlmEventType.Content, value: 'ok' };
    });
  });

  async function drain(
    client: LlmClient,
    request: PartListUnion,
    promptId: string,
    options: Parameters<LlmClient['sendMessageStream']>[3],
  ): Promise<PartListUnion> {
    let sentRequest: PartListUnion = [];
    turnMocks.run.mockImplementationOnce(async function* (
      _model: string,
      req: PartListUnion,
    ) {
      sentRequest = req;
      for (const call of turnMocks.nextPendingToolCalls) {
        yield { type: LlmEventType.ToolCallRequest, value: call };
      }
      if (turnMocks.nextPendingToolCalls.length === 0) {
        yield { type: LlmEventType.Content, value: 'ok' };
      }
    });
    for await (const _ of client.sendMessageStream(
      request,
      new AbortController().signal,
      promptId,
      options,
    )) {
      // drain
    }
    return sentRequest;
  }

  it('scales the default size threshold for 1M context models when unconfigured', async () => {
    // 6 * 120K = 720K chars (> 500K baseline, < ~1.91M scaled 1M threshold).
    const harness = createClientHarness({
      contextWindowSize: 1_000_000,
      hasExplicitThreshold: false,
      initialHistory: makeReadHistory(6, 120_000),
    });

    await drain(
      harness.client,
      [
        {
          functionResponse: {
            id: 'pending-1',
            name: 'run_shell_command',
            response: { output: 'B'.repeat(50_000) },
          },
        },
      ],
      'p-1m',
      { type: SendMessageType.ToolResult },
    );

    expect(harness.setHistory).not.toHaveBeenCalled();

    // Crossing the scaled 1M threshold (~1.91M) triggers microcompaction.
    harness.pushHistory(...makeReadHistory(10, 140_000));
    await drain(
      harness.client,
      [
        {
          functionResponse: {
            id: 'pending-2',
            name: 'run_shell_command',
            response: { output: 'C'.repeat(50_000) },
          },
        },
      ],
      'p-1m',
      { type: SendMessageType.ToolResult },
    );

    expect(harness.setHistory).toHaveBeenCalledTimes(1);
  });

  it('keeps explicit toolResultsTotalCharsThreshold unscaled on 1M models', async () => {
    const harness = createClientHarness({
      contextWindowSize: 1_000_000,
      hasExplicitThreshold: true,
      clearContextOnIdle: {
        toolResultsThresholdMinutes: 60,
        toolResultsNumToKeep: 1,
        toolResultsTotalCharsThreshold: 500_000,
      },
      initialHistory: makeReadHistory(5, 120_000), // 600K > explicit 500K
    });

    await drain(
      harness.client,
      [
        {
          functionResponse: {
            id: 'pending-1',
            name: 'run_shell_command',
            response: { output: 'small' },
          },
        },
      ],
      'p-explicit',
      { type: SendMessageType.ToolResult },
    );

    expect(harness.setHistory).toHaveBeenCalledTimes(1);
  });

  it('caps the effective context window by autoCompactTokenLimit so microcompaction stays ahead of full compression', async () => {
    const harness = createClientHarness({
      contextWindowSize: 1_000_000,
      autoCompactTokenLimit: 200_000,
      hasExplicitThreshold: false,
      initialHistory: makeReadHistory(5, 120_000), // 600K > 500K baseline for 200K cap
    });

    await drain(
      harness.client,
      [
        {
          functionResponse: {
            id: 'pending-cap',
            name: 'run_shell_command',
            response: { output: 'small' },
          },
        },
      ],
      'p-capped',
      { type: SendMessageType.ToolResult },
    );

    expect(harness.setHistory).toHaveBeenCalledTimes(1);
  });

  it('uses modelOverride window when an override switches away from a 1M primary model', async () => {
    const harness = createClientHarness({
      model: 'qwen3-coder-plus',
      contextWindowSize: 1_000_000,
      hasExplicitThreshold: false,
      initialHistory: makeReadHistory(5, 120_000), // 600K > 500K baseline for unknown/200K override
    });

    await drain(
      harness.client,
      [
        {
          functionResponse: {
            id: 'pending-override',
            name: 'run_shell_command',
            response: { output: 'small' },
          },
        },
      ],
      'p-override',
      {
        type: SendMessageType.ToolResult,
        modelOverride: 'claude-sonnet-4-5',
      },
    );

    expect(harness.setHistory).toHaveBeenCalledTimes(1);
  });

  it('injects a trailing <system-reminder> after functionResponse parts on compaction-reread thrashing and resets on a new UserQuery turn', async () => {
    const targetFile = '/repo/src/autofix-pr.ts';
    const harness = createClientHarness({
      contextWindowSize: 200_000,
      hasExplicitThreshold: true,
      clearContextOnIdle: {
        toolResultsThresholdMinutes: 60,
        toolResultsNumToKeep: 1,
        toolResultsTotalCharsThreshold: 1_000,
      },
    });

    // Keep the logical turn open across ToolResult continuations.
    turnMocks.nextPendingToolCalls = [{ callId: 'next' }];

    // Start user turn.
    await drain(harness.client, 'analyze autofix-pr.ts', 'turn-1', {
      type: SendMessageType.UserQuery,
    });

    // Seed two committed results (targetFile + one kept shell result) so
    // ToolResult #1 can evict seed-1 while keepRecent=1 retains keep-1.
    harness.pushHistory(
      {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'seed-1',
              name: 'read_file',
              args: { file_path: targetFile },
            },
          },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'seed-1',
              name: 'read_file',
              response: { output: 'X'.repeat(700) },
            },
          },
        ],
      },
      {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'keep-1',
              name: 'run_shell_command',
              args: { command: 'git status' },
            },
          },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'keep-1',
              name: 'run_shell_command',
              response: { output: 'K'.repeat(200) },
            },
          },
        ],
      },
      {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'seed-2',
              name: 'read_file',
              args: { file_path: targetFile },
            },
          },
        ],
      },
    );

    // ToolResult #1 triggers size MC #1 (evicting seed-1 of targetFile) and counts seed-2 as re-read #1.
    const sent1 = (await drain(
      harness.client,
      [
        {
          functionResponse: {
            id: 'seed-2',
            name: 'read_file',
            response: { output: 'Y'.repeat(400) },
          },
        },
      ],
      'turn-1',
      { type: SendMessageType.ToolResult },
    )) as Part[];
    expect(harness.setHistory).toHaveBeenCalledTimes(1);
    expect(sent1).toHaveLength(1);

    // Commit seed-2 response into history and perform re-reads #2 and #3 (keeping total <= 1000).
    harness.pushHistory({
      role: 'user',
      parts: [
        {
          functionResponse: {
            id: 'seed-2',
            name: 'read_file',
            response: { output: 'Y'.repeat(400) },
          },
        },
      ],
    });
    for (const id of ['reread-2', 'reread-3']) {
      harness.pushHistory({
        role: 'model',
        parts: [
          {
            functionCall: {
              id,
              name: 'read_file',
              args: { file_path: targetFile },
            },
          },
        ],
      });
      const sent = (await drain(
        harness.client,
        [
          {
            functionResponse: {
              id,
              name: 'read_file',
              response: { output: 'Z'.repeat(100) },
            },
          },
        ],
        'turn-1',
        { type: SendMessageType.ToolResult },
      )) as Part[];
      expect(sent).toHaveLength(1);
      harness.pushHistory({
        role: 'user',
        parts: [
          {
            functionResponse: {
              id,
              name: 'read_file',
              response: { output: 'Z'.repeat(100) },
            },
          },
        ],
      });
    }

    // Re-read #4 pushes total over 1,000 again -> triggers size MC #2 and crosses re-read threshold (4).
    harness.pushHistory({
      role: 'model',
      parts: [
        {
          functionCall: {
            id: 'reread-4',
            name: 'read_file',
            args: { file_path: targetFile },
          },
        },
      ],
    });
    const sent4 = (await drain(
      harness.client,
      [
        {
          functionResponse: {
            id: 'reread-4',
            name: 'read_file',
            response: { output: 'W'.repeat(900) },
          },
        },
      ],
      'turn-1',
      { type: SendMessageType.ToolResult },
    )) as Part[];

    expect(harness.setHistory).toHaveBeenCalledTimes(2);
    expect(sent4).toHaveLength(2);
    // FunctionResponse MUST stay first to preserve call/response pairing.
    expect(sent4[0]?.functionResponse?.id).toBe('reread-4');
    expect(sent4[1]?.text).toContain('<system-reminder>');
    expect(sent4[1]?.text).toContain('autofix-pr.ts');
    expect(sent4[1]?.text).toContain('re-read 4 times since eviction');
    expect(sent4[1]?.text).toContain('</system-reminder>');

    // Starting a fresh UserQuery turn resets the guard (no carry-over reminder).
    turnMocks.nextPendingToolCalls = [{ callId: 'next-2' }];
    await drain(harness.client, 'new question', 'turn-2', {
      type: SendMessageType.UserQuery,
    });
    harness.pushHistory({
      role: 'model',
      parts: [
        {
          functionCall: {
            id: 'fresh-read',
            name: 'read_file',
            args: { file_path: targetFile },
          },
        },
      ],
    });
    const sentFresh = (await drain(
      harness.client,
      [
        {
          functionResponse: {
            id: 'fresh-read',
            name: 'read_file',
            response: { output: 'small' },
          },
        },
      ],
      'turn-2',
      { type: SendMessageType.ToolResult },
    )) as Part[];
    expect(sentFresh).toHaveLength(1);
    expect(sentFresh[0]?.functionResponse?.id).toBe('fresh-read');
  });

  it('records a size microcompaction triggered on the interaction-start UserQuery send and counts subsequent rereads toward the thrash threshold', async () => {
    const targetFile = '/repo/src/autofix-pr.ts';
    const harness = createClientHarness({
      contextWindowSize: 200_000,
      hasExplicitThreshold: true,
      clearContextOnIdle: {
        toolResultsThresholdMinutes: 60,
        toolResultsNumToKeep: 1,
        toolResultsTotalCharsThreshold: 1_000,
      },
      // 20 * 60 = 1,200 chars > 1,000; clearing down to 500 leaves multiple
      // committed results so the first ToolResult can trigger a second pass.
      initialHistory: makeReadHistory(20, 60, targetFile),
    });

    turnMocks.nextPendingToolCalls = [{ callId: 'next' }];

    // Interaction-start UserQuery runs size microcompaction #1 and records the eviction.
    await drain(harness.client, 'start turn', 'turn-start', {
      type: SendMessageType.UserQuery,
    });
    expect(harness.setHistory).toHaveBeenCalledTimes(1);

    // First ToolResult triggers size microcompaction #2 and counts as re-read #1.
    harness.pushHistory({
      role: 'model',
      parts: [
        {
          functionCall: {
            id: 'reread-1',
            name: 'read_file',
            args: { file_path: targetFile },
          },
        },
      ],
    });
    const sent1 = (await drain(
      harness.client,
      [
        {
          functionResponse: {
            id: 'reread-1',
            name: 'read_file',
            response: { output: 'A'.repeat(600) },
          },
        },
      ],
      'turn-start',
      { type: SendMessageType.ToolResult },
    )) as Part[];
    expect(harness.setHistory).toHaveBeenCalledTimes(2);
    expect(sent1).toHaveLength(1);

    harness.pushHistory({
      role: 'user',
      parts: [
        {
          functionResponse: {
            id: 'reread-1',
            name: 'read_file',
            response: { output: 'A'.repeat(600) },
          },
        },
      ],
    });

    // Re-reads #2 and #3 stay below threshold.
    for (const id of ['reread-2', 'reread-3']) {
      harness.pushHistory({
        role: 'model',
        parts: [
          {
            functionCall: {
              id,
              name: 'read_file',
              args: { file_path: targetFile },
            },
          },
        ],
      });
      const sent = (await drain(
        harness.client,
        [
          {
            functionResponse: {
              id,
              name: 'read_file',
              response: { output: 'B'.repeat(100) },
            },
          },
        ],
        'turn-start',
        { type: SendMessageType.ToolResult },
      )) as Part[];
      expect(sent).toHaveLength(1);
      harness.pushHistory({
        role: 'user',
        parts: [
          {
            functionResponse: {
              id,
              name: 'read_file',
              response: { output: 'B'.repeat(100) },
            },
          },
        ],
      });
    }

    // Re-read #4 triggers the reminder even without a third size microcompaction.
    harness.pushHistory({
      role: 'model',
      parts: [
        {
          functionCall: {
            id: 'reread-4',
            name: 'read_file',
            args: { file_path: targetFile },
          },
        },
      ],
    });
    const sent4 = (await drain(
      harness.client,
      [
        {
          functionResponse: {
            id: 'reread-4',
            name: 'read_file',
            response: { output: 'C'.repeat(100) },
          },
        },
      ],
      'turn-start',
      { type: SendMessageType.ToolResult },
    )) as Part[];

    expect(sent4).toHaveLength(2);
    expect(sent4[0]?.functionResponse?.id).toBe('reread-4');
    expect(sent4[1]?.text).toContain('<system-reminder>');
    expect(sent4[1]?.text).toContain('autofix-pr.ts');
    expect(sent4[1]?.text).toContain('re-read 4 times since eviction');
    expect(sent4[1]?.text).toContain('</system-reminder>');
  });
});
