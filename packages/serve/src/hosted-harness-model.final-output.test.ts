/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part } from '@google/genai';
import type { ManagedMainModelAttempt } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-activation.js';
import { LlmEventType } from '@qwen-code/qwen-code-core/core/turn.js';
import { TurnBudget } from '@qwen-code/qwen-code-core/core/turn-budget.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostedHookSession } from './hosted-hook-session.js';
import { runHostedHarnessTextTurn } from './hosted-harness-model.js';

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

function config(rounds: Part[][]) {
  let output: Content = { role: 'model', parts: [] };
  let round = 0;
  const budget = new TurnBudget();
  state.config = {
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
      getHistory: () => [output],
      getHistoryTail: () => [output],
      async *sendMessageStream() {
        const parts = rounds[round++];
        output = { role: 'model', parts };
        const call = parts.find((part) => part.functionCall)?.functionCall;
        yield call
          ? {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: `call-${round}`,
                name: call.name,
                args: {},
                isClientInitiated: false,
                prompt_id: input.promptId,
              },
            }
          : { type: LlmEventType.Content, value: parts.at(-1)?.text };
        yield { type: LlmEventType.Finished };
      },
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

function attempt(attemptId: string) {
  return Object.assign(vi.fn().mockResolvedValue(undefined), { attemptId });
}

function scope(...attempts: Array<ReturnType<typeof attempt>>) {
  const beginMainAttempt = vi.fn();
  for (const next of attempts) beginMainAttempt.mockResolvedValueOnce(next);
  return {
    bindBudget: vi.fn(),
    evaluate: vi.fn(),
    diagnosticsEnabled: false,
    beginMainAttempt,
  };
}

function toolTurn() {
  return {
    declarations: vi.fn(async () => []),
    execute: vi.fn(async () => [
      {
        functionResponse: { id: 'call-2', name: 'read_file', response: {} },
      },
    ]),
    consumeResults: vi.fn(async () => undefined),
  };
}

describe('Hosted Harness model boundary (atomic final output)', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([false, true])(
    'hands a no-tool final output to one atomic write (tool turn %s)',
    async (withToolTurn) => {
      const parts = [{ text: 'reason', thought: true }, { text: 'answer' }];
      config([parts]);
      const only = attempt('only');
      const completeFinalOutput = vi.fn(async () => undefined);
      const result = await runHostedHarnessTextTurn({
        ...input,
        ...(withToolTurn ? { toolTurn: toolTurn() } : {}),
        completeFinalOutput,
        modelScope: scope(only),
      });
      expect(completeFinalOutput).toHaveBeenCalledExactlyOnceWith(
        only,
        expect.any(Array),
        parts,
        'test-model',
      );
      expect(only).not.toHaveBeenCalled();
      expect(result).toMatchObject({ parts, outputCommitted: true });
    },
  );

  it('keeps the usage-only marker when Hooks can still change the output', async () => {
    config([[{ text: 'answer' }]]);
    const only = attempt('only');
    const completeFinalOutput = vi.fn();
    const hooks = {
      ensureReady: vi.fn().mockResolvedValue(undefined),
      getCatalog: () => ({ hooks: [] }),
      hasCompletedOccurrence: vi.fn().mockReturnValue(false),
      getStopContinuationOccurrences: vi.fn(async () => new Set<string>()),
      setMessagesProvider: vi.fn(),
      fire: vi.fn().mockResolvedValue(undefined),
    } as unknown as HostedHookSession;
    const result = await runHostedHarnessTextTurn({
      ...input,
      hooks,
      completeFinalOutput,
      modelScope: scope(only),
    });
    expect(completeFinalOutput).not.toHaveBeenCalled();
    expect(only).toHaveBeenCalledExactlyOnceWith(true, expect.any(Array));
    expect(result.outputCommitted).toBeUndefined();
  });

  it('does not write a second marker when the atomic write fails', async () => {
    config([[{ text: 'answer' }]]);
    const only = attempt('only');
    const failure = new Error('store unavailable');
    await expect(
      runHostedHarnessTextTurn({
        ...input,
        completeFinalOutput: vi.fn().mockRejectedValue(failure),
        modelScope: scope(only),
      }),
    ).rejects.toBe(failure);
    expect(only).not.toHaveBeenCalled();
  });

  it('keeps a committed output ahead of guidance claimed after it', async () => {
    config([[{ text: 'first' }], [{ text: 'second' }]]);
    const order: string[] = [];
    const userMessages = {
      claim: vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          { id: 'guidance', text: 'more', parts: [{ text: 'more' }] },
        ])
        .mockResolvedValue([]),
      commit: vi.fn(async (id: string) => {
        order.push(`user:${id}`);
      }),
      commitAssistant: vi.fn(),
    };
    const result = await runHostedHarnessTextTurn({
      ...input,
      userMessages,
      completeFinalOutput: vi.fn(
        async (
          done: ManagedMainModelAttempt,
          _usage: unknown[],
          parts: Part[],
        ) => {
          order.push(`output:${done.attemptId}:${parts[0].text}`);
        },
      ),
      modelScope: scope(attempt('a1'), attempt('a2')),
    });
    expect(order).toEqual([
      'output:a1:first',
      'user:guidance',
      'output:a2:second',
    ]);
    expect(userMessages.commitAssistant).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      parts: [{ text: 'second' }],
      outputCommitted: true,
    });
  });

  it('lets guidance queued after a drain join at the next round end', async () => {
    config([[{ text: 'first' }], [{ text: 'second' }], [{ text: 'third' }]]);
    const order: string[] = [];
    const claim = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: 'early', text: 'early', parts: [{ text: 'early' }] },
      ])
      .mockResolvedValueOnce([
        { id: 'late', text: 'late', parts: [{ text: 'late' }] },
      ])
      .mockResolvedValue([]);
    await runHostedHarnessTextTurn({
      ...input,
      userMessages: {
        claim,
        commit: vi.fn(async (id: string) => {
          order.push(`user:${id}`);
        }),
        commitAssistant: vi.fn(),
      },
      completeFinalOutput: vi.fn(
        async (done: ManagedMainModelAttempt, _usage: unknown[]) => {
          order.push(`output:${done.attemptId}`);
        },
      ),
      modelScope: scope(attempt('a1'), attempt('a2'), attempt('a3')),
    });
    expect(order).toEqual([
      'output:a1',
      'user:early',
      'output:a2',
      'user:late',
      'output:a3',
    ]);
  });

  it('asks at the step boundary only before a request that carries tool results', async () => {
    const call = [{ functionCall: { name: 'read_file', args: {} } }];
    config([call, call, [{ text: 'last' }]]);
    const order: string[] = [];
    const tools = toolTurn();
    tools.execute.mockImplementation(async () => {
      order.push('tools');
      return [];
    });
    const stream = (
      state.config['getLlmClient'] as () => {
        sendMessageStream: () => AsyncGenerator<unknown>;
      }
    )();
    const send = stream.sendMessageStream;
    state.config['getLlmClient'] = () => ({
      ...stream,
      sendMessageStream: () => {
        order.push('model');
        return send();
      },
    });
    const aborted = new AbortController();
    await expect(
      runHostedHarnessTextTurn({
        ...input,
        signal: aborted.signal,
        toolTurn: tools,
        stepBoundary: async () => {
          order.push('boundary');
          if (order.length > 4) aborted.abort(new Error('stopped here'));
        },
      }),
    ).rejects.toThrow('stopped here');
    expect(order).toEqual([
      'model',
      'tools',
      'boundary',
      'model',
      'tools',
      'boundary',
    ]);
  });

  it('reports only the returned round as committed', async () => {
    config([
      [{ text: 'first' }],
      [{ functionCall: { name: 'read_file', args: {} } }],
      [{ text: 'last' }],
    ]);
    const completeFinalOutput = vi.fn(async () => undefined);
    const [a1, a2, a3] = [attempt('a1'), attempt('a2'), attempt('a3')];
    const tools = toolTurn();
    const result = await runHostedHarnessTextTurn({
      ...input,
      toolTurn: tools,
      userMessages: {
        claim: vi
          .fn()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([
            { id: 'guidance', text: 'more', parts: [{ text: 'more' }] },
          ])
          .mockResolvedValue([]),
        commit: vi.fn(async () => undefined),
        commitAssistant: vi.fn(),
      },
      completeFinalOutput,
      modelScope: scope(a1, a2, a3),
    });
    expect(completeFinalOutput).toHaveBeenCalledExactlyOnceWith(
      a1,
      expect.any(Array),
      [{ text: 'first' }],
      'test-model',
    );
    expect(a2).toHaveBeenCalledExactlyOnceWith(true, expect.any(Array));
    expect(a3).toHaveBeenCalledExactlyOnceWith(true, expect.any(Array));
    expect(tools.consumeResults).toHaveBeenCalledOnce();
    expect(result.parts).toEqual([{ text: 'last' }]);
    expect(result.outputCommitted).toBeUndefined();
  });
});
