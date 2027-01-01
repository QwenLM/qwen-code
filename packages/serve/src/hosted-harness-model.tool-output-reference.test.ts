/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { LlmEventType } from '@qwen-code/qwen-code-core/core/turn.js';
import { TurnBudget } from '@qwen-code/qwen-code-core/core/turn-budget.js';
import type { Content } from '@google/genai';
import type { ToolOutputReferenceResolver } from '@qwen-code/qwen-code-core/config/config.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadCliConfig } from './support/config/config.js';
import { runHostedHarnessTextTurn } from './hosted-harness-model.js';

const state = vi.hoisted(() => ({
  hostPolicy: undefined as
    | { toolOutputReferenceResolver?: ToolOutputReferenceResolver }
    | undefined,
  config: undefined as unknown,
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
  loadCliConfig: vi.fn(
    async (
      _settings: unknown,
      _argv: unknown,
      _cwd: unknown,
      _ext: unknown,
      _hooks: unknown,
      _p1: unknown,
      _p2: unknown,
      _p3: unknown,
      _p4: unknown,
      hostPolicy?: {
        toolOutputReferenceResolver?: ToolOutputReferenceResolver;
      },
    ) => {
      state.hostPolicy = hostPolicy;
      return state.config;
    },
  ),
}));

function makeStubConfig() {
  const getHistory = vi.fn<() => Content[]>(() => [
    { role: 'model', parts: [{ text: 'done' }] },
  ]);
  const budget = new TurnBudget();
  return {
    initialize: vi.fn(async () => undefined),
    getModelsConfig: () => ({ getCurrentAuthType: () => 'test-auth' }),
    refreshAuth: vi.fn(async () => undefined),
    getToolRegistry: () => ({
      warmAll: vi.fn(async () => undefined),
      getAllTools: () => [],
      unregisterTool: vi.fn(),
      getFunctionDeclarations: () => [],
    }),
    getLlmClient: () => ({
      initialize: vi.fn(async () => undefined),
      setTools: vi.fn(async () => undefined),
      refreshSystemInstruction: vi.fn(async () => undefined),
      getChat: () => ({ setHistory: vi.fn(), setTools: vi.fn() }),
      getHistory,
      getHistoryTail: (count: number) => getHistory().slice(-count),
      sendMessageStream: vi.fn(async function* () {
        yield { type: LlmEventType.Content, value: 'done' };
        yield { type: LlmEventType.Finished, value: {} };
      }),
    }),
    getModel: () => 'test-model',
    getMaxSessionTurns: () => -1,
    getContentGeneratorConfig: () => undefined,
    getEffectiveInputModalities: () => ({ image: false }),
    setUserMemory: vi.fn(),
    setPromptToolSnapshot: vi.fn(),
    setPromptAgentReachable: vi.fn(),
    getTurnBudget: () => budget,
    shutdown: vi.fn(async () => undefined),
  };
}

describe('runHostedHarnessTextTurn toolOutputReferenceResolver wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.hostPolicy = undefined;
    state.config = makeStubConfig();
  });

  it('delegates toolOutputReferenceResolver to toolTurn.toolResultReference', async () => {
    const toolResultReference = vi.fn(
      async () => 'tool-result://c1/0123456789abcdef0123456789abcdef',
    );
    await runHostedHarnessTextTurn({
      sessionId: '22222222-2222-4222-8222-222222222222',
      cwd: '/workspace',
      history: [],
      prompt: 'hi',
      promptId: '33333333-3333-4333-8333-333333333333',
      signal: new AbortController().signal,
      toolTurn: {
        declarations: vi.fn(async () => []),
        execute: vi.fn(async () => []),
        consumeResults: vi.fn(async () => undefined),
        toolResultReference,
      },
    });

    expect(loadCliConfig).toHaveBeenCalledOnce();
    expect(state.hostPolicy?.toolOutputReferenceResolver).toBeTypeOf(
      'function',
    );
    const resolved = await state.hostPolicy!.toolOutputReferenceResolver!({
      functionCallId: 'c1',
      toolName: 'run_shell_command',
      content: 'payload',
    });
    expect(toolResultReference).toHaveBeenCalledWith({
      functionCallId: 'c1',
      toolName: 'run_shell_command',
      content: 'payload',
    });
    expect(resolved).toBe('tool-result://c1/0123456789abcdef0123456789abcdef');
  });

  it('still installs a fail-closed resolver returning undefined when there is no toolTurn', async () => {
    await runHostedHarnessTextTurn({
      sessionId: '22222222-2222-4222-8222-222222222222',
      cwd: '/workspace',
      history: [],
      prompt: 'hi',
      promptId: '33333333-3333-4333-8333-333333333333',
      signal: new AbortController().signal,
    });

    expect(state.hostPolicy?.toolOutputReferenceResolver).toBeTypeOf(
      'function',
    );
    await expect(
      state.hostPolicy!.toolOutputReferenceResolver!({
        functionCallId: 'c1',
        toolName: 'run_shell_command',
        content: 'payload',
      }),
    ).resolves.toBeUndefined();
  });
});
