/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import { LlmEventType } from '@qwen-code/qwen-code-core/core/turn.js';
import { TurnBudget } from '@qwen-code/qwen-code-core/core/turn-budget.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runHostedHarnessTextTurn } from './hosted-harness-model.js';
import type { HostedHookSession } from './hosted-hook-session.js';

const state = vi.hoisted(() => ({
  config: undefined as unknown as Record<string, unknown>,
}));

vi.mock('@qwen-code/settings/config/settings.js', () => ({
  loadSettings: () => ({
    merged: {},
    getSystemHooks: () => undefined,
    getUserHooks: () => undefined,
    getProjectHooks: () => undefined,
  }),
}));

vi.mock('../config/config.js', () => ({
  loadCliConfig: vi.fn(async () => state.config),
}));

const input = {
  sessionId: '22222222-2222-4222-8222-222222222222',
  cwd: '/workspace',
  history: [],
  prompt: 'hello',
  promptId: '33333333-3333-4333-8333-333333333333',
  signal: new AbortController().signal,
};

function setupConfig(
  events: Array<Record<string, unknown>>,
  options: { unifiedAgentLoop?: boolean } = {},
) {
  const tools = new Set(['run_shell_command']);
  const getHistory = vi.fn<() => Content[]>(() => [
    {
      role: 'model',
      parts: [{ text: 'thinking', thought: true }, { text: 'answer' }],
    },
  ]);
  const sendMessageStream = vi.fn(async function* (..._args: unknown[]) {
    for (const event of events) yield event;
  });
  const budget = new TurnBudget();
  state.config = {
    initialize: vi.fn(async () => undefined),
    getModelsConfig: () => ({ getCurrentAuthType: () => 'test-auth' }),
    refreshAuth: vi.fn(async () => undefined),
    getToolRegistry: () => ({
      warmAll: vi.fn(async () => undefined),
      getAllTools: () => [...tools].map((name) => ({ name })),
      unregisterTool: vi.fn((name: string) => tools.delete(name)),
      getFunctionDeclarations: () => [...tools],
    }),
    getLlmClient: () => ({
      initialize: vi.fn(async () => undefined),
      setTools: vi.fn(async () => undefined),
      refreshSystemInstruction: vi.fn(async () => undefined),
      getChat: () => ({ setHistory: vi.fn(), setTools: vi.fn() }),
      getHistory,
      sendMessageStream,
      sendRound: (
        round: { parts: unknown; promptId: string; options: unknown },
        signal: AbortSignal,
      ) =>
        sendMessageStream(
          round.parts as never,
          signal as never,
          round.promptId as never,
          round.options as never,
        ),
    }),
    getModel: () => 'test-model',
    getMaxSessionTurns: () => -1,
    isUnifiedAgentLoopEnabled: () => options.unifiedAgentLoop ?? false,
    getContentGeneratorConfig: () => undefined,
    getEffectiveInputModalities: () => ({ image: false }),
    setUserMemory: vi.fn(),
    setPromptToolSnapshot: vi.fn(),
    setPromptAgentReachable: vi.fn(),
    getTurnBudget: () => budget,
    shutdown: vi.fn(async () => undefined),
  };
  return { getHistory, sendMessageStream };
}

describe('Hosted Harness model boundary (Thought streaming)', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([false, true])(
    'streams LlmEventType.Thought chunks ahead of answer text (unified=%s)',
    async (unifiedAgentLoop) => {
      setupConfig(
        [
          {
            type: LlmEventType.Thought,
            value: { subject: 'Plan', description: 'step 1' },
            text: '**Plan** step 1',
          },
          {
            type: LlmEventType.Thought,
            value: { subject: '', description: '' },
            text: '',
          },
          {
            type: LlmEventType.Thought,
            value: { subject: 'No raw text', description: '' },
          },
          {
            type: LlmEventType.Thought,
            value: { subject: '', description: ' step 2' },
            text: ' step 2',
          },
          { type: LlmEventType.Content, value: 'final answer' },
          { type: LlmEventType.Finished },
        ],
        { unifiedAgentLoop },
      );
      const textDeltas = {
        delta: vi.fn(async () => undefined),
        thought: vi.fn(async () => undefined),
        flush: vi.fn(async () => undefined),
        retract: vi.fn(async () => undefined),
      };

      await expect(
        runHostedHarnessTextTurn({ ...input, textDeltas }),
      ).resolves.toMatchObject({ text: 'final answer' });

      expect(textDeltas.thought.mock.calls).toEqual([
        ['**Plan** step 1'],
        [' step 2'],
      ]);
      expect(textDeltas.delta.mock.calls).toEqual([['final answer']]);
      expect(textDeltas.thought.mock.invocationCallOrder[1]).toBeLessThan(
        textDeltas.delta.mock.invocationCallOrder[0],
      );
      expect(textDeltas.retract).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    'retracts thought chunks on non-continuation retry and model fallback (unified=%s)',
    async (unifiedAgentLoop) => {
      setupConfig(
        [
          {
            type: LlmEventType.Thought,
            value: { subject: '', description: 'stale thought' },
            text: 'stale thought',
          },
          { type: LlmEventType.Retry, isContinuation: false },
          {
            type: LlmEventType.Thought,
            value: { subject: '', description: 'fallback thought' },
            text: 'fallback thought',
          },
          {
            type: LlmEventType.ModelFallback,
            fromModel: 'a',
            toModel: 'b',
          },
          {
            type: LlmEventType.Thought,
            value: { subject: '', description: 'fresh thought' },
            text: 'fresh thought',
          },
          { type: LlmEventType.Content, value: 'fresh answer' },
          { type: LlmEventType.Finished },
        ],
        { unifiedAgentLoop },
      );
      const textDeltas = {
        delta: vi.fn(async () => undefined),
        thought: vi.fn(async () => undefined),
        flush: vi.fn(async () => undefined),
        retract: vi.fn(async () => undefined),
      };

      await expect(
        runHostedHarnessTextTurn({ ...input, textDeltas }),
      ).resolves.toMatchObject({ text: 'fresh answer' });

      expect(textDeltas.thought.mock.calls).toEqual([
        ['stale thought'],
        ['fallback thought'],
        ['fresh thought'],
      ]);
      expect(textDeltas.retract).toHaveBeenCalledTimes(2);
      expect(textDeltas.retract.mock.invocationCallOrder[0]).toBeGreaterThan(
        textDeltas.thought.mock.invocationCallOrder[0],
      );
      expect(textDeltas.retract.mock.invocationCallOrder[0]).toBeLessThan(
        textDeltas.thought.mock.invocationCallOrder[1],
      );
      expect(textDeltas.retract.mock.invocationCallOrder[1]).toBeGreaterThan(
        textDeltas.thought.mock.invocationCallOrder[1],
      );
      expect(textDeltas.retract.mock.invocationCallOrder[1]).toBeLessThan(
        textDeltas.thought.mock.invocationCallOrder[2],
      );
      expect(textDeltas.delta).toHaveBeenCalledExactlyOnceWith('fresh answer');
    },
  );

  it('buffers thought chunks alongside text when MessageDisplay gates streaming', async () => {
    setupConfig([
      {
        type: LlmEventType.Thought,
        value: { subject: '', description: 'private thought' },
        text: 'private thought',
      },
      { type: LlmEventType.Content, value: 'secret' },
      { type: LlmEventType.Finished },
    ]);
    const hooks = {
      ensureReady: vi.fn().mockResolvedValue(undefined),
      getCatalog: () => ({
        hooks: [{ eventName: HookEventName.MessageDisplay }],
      }),
      hasCompletedOccurrence: vi.fn().mockReturnValue(false),
      getStopContinuationOccurrences: vi.fn(async () => new Set<string>()),
      setMessagesProvider: vi.fn(),
      fire: vi.fn(async (event: HookEventName) =>
        event === HookEventName.MessageDisplay
          ? { suppressOutput: true }
          : undefined,
      ),
    } as unknown as HostedHookSession;
    const textDeltas = {
      delta: vi.fn(async () => undefined),
      thought: vi.fn(async () => undefined),
      flush: vi.fn(async () => undefined),
      retract: vi.fn(async () => undefined),
    };

    await expect(
      runHostedHarnessTextTurn({ ...input, hooks, textDeltas }),
    ).resolves.toMatchObject({ text: '', parts: [] });

    expect(textDeltas.thought).not.toHaveBeenCalled();
    expect(textDeltas.delta).not.toHaveBeenCalled();
  });
});
