/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Which Hosted Harness prompts reach the model marked as what the person
 * typed (#9455). These cases live beside hosted-harness-model.test.ts with a
 * copy of the setup they use, so that file does not keep growing.
 */

import type { Content, Part } from '@google/genai';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import { LlmEventType } from '@qwen-code/qwen-code-core/core/turn.js';
import { TurnBudget } from '@qwen-code/qwen-code-core/core/turn-budget.js';
import {
  isTypedPrompt,
  markTypedPrompt,
} from '@qwen-code/qwen-code-core/utils/typed-prompt.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostedHookSession } from './hosted-hook-session.js';
import { runHostedHarnessTextTurn } from './hosted-harness-model.js';

const state = vi.hoisted(() => ({
  config: undefined as unknown as {
    [key: string]: unknown;
    setUserMemory: ReturnType<typeof vi.fn>;
    getLlmClient(): {
      [key: string]: unknown;
      sendMessageStream(...args: never[]): AsyncGenerator<unknown, void>;
    };
  },
}));

vi.mock('@qwen-code/settings/config/settings.js', () => ({
  loadSettings: () => ({
    merged: {},
    getSystemHooks: () => undefined,
    getUserHooks: () => undefined,
    getProjectHooks: () => undefined,
  }),
}));
vi.mock('./support/config/config.js', () => ({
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

function config(
  events: Array<{
    type: LlmEventType;
    value?: unknown;
    isContinuation?: boolean;
    toModel?: string;
  }>,
) {
  const tools = new Set(['run_shell_command']);
  const unregisterTool = vi.fn((name: string) => tools.delete(name));
  const setTools = vi.fn(async () => undefined);
  const shutdown = vi.fn(async () => undefined);
  const setHistory = vi.fn();
  const setUserMemory = vi.fn();
  const setPromptToolSnapshot = vi.fn();
  const setPromptAgentReachable = vi.fn();
  const refreshSystemInstruction = vi.fn(async () => undefined);
  const initialize = vi.fn(async () => undefined);
  const initializeLlm = vi.fn().mockResolvedValue(undefined);
  const refreshAuth = vi.fn(async () => undefined);
  const requests: Part[][] = [];
  const sendOptions: unknown[] = [];
  const getHistory = vi.fn<() => Content[]>(() => [
    { role: 'model', parts: [{ text: 'answer' }] },
  ]);
  const budget = new TurnBudget();
  const sendMessageStream = vi.fn(async function* (
    request: Part[],
    _signal?: unknown,
    _promptId?: unknown,
    options?: unknown,
  ) {
    requests.push(request);
    sendOptions.push(options);
    for (const event of events) yield event;
  });
  state.config = {
    initialize,
    getModelsConfig: () => ({ getCurrentAuthType: () => 'test-auth' }),
    refreshAuth,
    getToolRegistry: () => ({
      warmAll: vi.fn(async () => undefined),
      getAllTools: () => [...tools].map((name) => ({ name })),
      unregisterTool,
      getFunctionDeclarations: () => [...tools],
    }),
    getLlmClient: () => ({
      initialize: initializeLlm,
      setTools,
      refreshSystemInstruction,
      getChat: () => ({ setHistory, setTools: vi.fn() }),
      getHistory,
      getHistoryTail: (count: number) => getHistory().slice(-count),
      sendMessageStream,
    }),
    getModel: () => 'test-model',
    getMaxSessionTurns: () => -1,
    getContentGeneratorConfig: () => undefined,
    getEffectiveInputModalities: () => ({ image: false }),
    setUserMemory,
    setPromptToolSnapshot,
    setPromptAgentReachable,
    getTurnBudget: () => budget,
    shutdown,
  };
  return {
    unregisterTool,
    setTools,
    shutdown,
    setHistory,
    setUserMemory,
    setPromptToolSnapshot,
    setPromptAgentReachable,
    refreshSystemInstruction,
    initialize,
    initializeLlm,
    refreshAuth,
    sendMessageStream,
    requests,
    sendOptions,
    budget,
    getHistory,
  };
}

function hostedHooks(events: HookEventName[] = []) {
  const fire = vi.fn<HostedHookSession['fire']>().mockResolvedValue(undefined);
  const hasCompletedOccurrence = vi.fn().mockReturnValue(false);
  const session = {
    ensureReady: vi.fn().mockResolvedValue(undefined),
    getCatalog: () => ({ hooks: events.map((eventName) => ({ eventName })) }),
    hasCompletedOccurrence,
    getStopContinuationOccurrences: vi.fn(async () => new Set<string>()),
    setMessagesProvider: vi.fn(),
    fire,
  } as unknown as HostedHookSession;
  return { session, fire, hasCompletedOccurrence };
}

describe('Hosted Harness model boundary', () => {
  beforeEach(() => vi.clearAllMocks());

  describe('typed-prompt mark (#9455)', () => {
    it('marks a user prompt that reaches the model as written', async () => {
      const model = config([{ type: LlmEventType.Finished }]);
      await runHostedHarnessTextTurn({ ...input, userPrompt: true });
      expect(model.requests[0][0]).toEqual(markTypedPrompt({ text: 'hello' }));
    });

    it('leaves a prompt that is not new user input unmarked', async () => {
      const model = config([{ type: LlmEventType.Finished }]);
      await runHostedHarnessTextTurn({ ...input, userPrompt: false });
      expect(model.requests[0][0]).toEqual({ text: 'hello' });
    });

    it.each([
      ['a hook rewrote', { updatedPrompt: 'rewritten prompt' }],
      ['a hook added context to', { additionalContext: 'hook context' }],
    ])('leaves a prompt %s unmarked', async (_label, output) => {
      const model = config([{ type: LlmEventType.Finished }]);
      const hooks = hostedHooks([HookEventName.UserPromptSubmit]);
      hooks.fire.mockImplementation(async (event) =>
        event === HookEventName.UserPromptSubmit
          ? { hookSpecificOutput: { hookEventName: event, ...output } }
          : undefined,
      );
      await runHostedHarnessTextTurn({
        ...input,
        userPrompt: true,
        hooks: hooks.session,
      });
      expect(model.requests[0][0].text).not.toBe('hello');
      expect(isTypedPrompt(model.requests[0][0])).toBe(false);
    });

    it('leaves a prompt that recalled memory was joined to unmarked', async () => {
      const model = config([{ type: LlmEventType.Finished }]);
      await runHostedHarnessTextTurn({
        ...input,
        userPrompt: true,
        memory: { recall: vi.fn().mockResolvedValue('recalled memory') },
      });
      expect(model.requests[0][0].text).toContain('recalled memory');
      expect(isTypedPrompt(model.requests[0][0])).toBe(false);
    });
  });
});
