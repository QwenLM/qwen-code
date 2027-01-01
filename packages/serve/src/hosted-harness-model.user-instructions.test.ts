/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import { LlmEventType } from '@qwen-code/qwen-code-core/core/turn.js';
import { TurnBudget } from '@qwen-code/qwen-code-core/core/turn-budget.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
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

function config(events: Array<{ type: LlmEventType; value?: unknown }>) {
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
  const initializeLlm = vi.fn(async () => undefined);
  const refreshAuth = vi.fn(async () => undefined);
  const getHistory = vi.fn<() => Content[]>(() => [
    { role: 'model', parts: [{ text: 'answer' }] },
  ]);
  const budget = new TurnBudget();
  const sendMessageStream = vi.fn(async function* () {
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
    setUserMemory,
    refreshSystemInstruction,
  };
}

describe('Hosted Harness model boundary (user instructions)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('injects the user, Workspace and host layers in this order, before the first request', async () => {
    const order: string[] = [];
    const hooks = config([
      { type: LlmEventType.Content, value: 'answer' },
      { type: LlmEventType.Finished },
    ]);
    hooks.setUserMemory.mockImplementation(() => {
      order.push('inject');
    });
    hooks.refreshSystemInstruction.mockImplementation(async () => {
      order.push('refresh');
    });
    const client = state.config.getLlmClient();
    const stream = client.sendMessageStream.bind(client);
    state.config.getLlmClient = () => ({
      ...client,
      async *sendMessageStream() {
        order.push('request');
        yield* stream();
      },
    });
    await expect(
      runHostedHarnessTextTurn({
        ...input,
        userInstructions: 'Answer briefly.',
        workspaceContext: { read: () => 'project rules' },
        hostInstructions: 'Page: Alpha.',
      }),
    ).resolves.toMatchObject({ text: 'answer' });
    expect(hooks.setUserMemory).toHaveBeenCalledWith(
      '# User instructions\n\nAnswer briefly.\n\nproject rules\n\n# Additional instructions\n\nPage: Alpha.',
    );
    expect(order).toEqual(['inject', 'refresh', 'request']);
  });
});
