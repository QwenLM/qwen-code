/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part } from '@google/genai';
import { LlmEventType } from '@qwen-code/qwen-code-core/core/turn.js';
import { TurnBudget } from '@qwen-code/qwen-code-core/core/turn-budget.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

const SESSION_ID = '22222222-2222-4222-8222-222222222222';
const PROMPT_ID = '33333333-3333-4333-8333-333333333333';

const baseInput = {
  sessionId: SESSION_ID,
  cwd: '/workspace',
  history: [],
  prompt: 'initial prompt',
  promptId: PROMPT_ID,
  signal: new AbortController().signal,
};

type StreamFactory = (
  parts: Part[],
  signal: AbortSignal,
  roundIndex: number,
  pushHistory: (entry: Content) => void,
) => AsyncGenerator<{ type: LlmEventType; value?: unknown }>;

function setupStreamingConfig(streamFactory: StreamFactory) {
  let history: Content[] = [];
  const requests: Part[][] = [];
  let roundIndex = 0;
  const setHistory = vi.fn((next: Content[]) => {
    history = [...next];
  });
  const getHistory = vi.fn<() => Content[]>(() => [...history]);
  const sendMessageStream = vi.fn((parts: Part[], signal: AbortSignal) =>
    streamFactory(parts, signal, roundIndex++, (entry) => {
      history.push(entry);
    }),
  );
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
      getChat: () => ({ setHistory, setTools: vi.fn() }),
      getHistory,
      getHistoryTail: (count: number) => history.slice(-count),
      sendMessageStream,
      sendRound: (round: { parts: Part[] }, signal: AbortSignal) => {
        requests.push(round.parts);
        return sendMessageStream(round.parts, signal);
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
  return { requests, getHistory, setHistory, sendMessageStream };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('runHostedHarnessTextTurn mid-turn send now', () => {
  it('interrupts an in-flight model stream, commits partial text, and consumes queued messages immediately', async () => {
    let triggerSendNow: (() => boolean) | undefined;
    let queued = false;
    const { requests } = setupStreamingConfig(
      async function* (parts, signal, round, pushHistory) {
        pushHistory({ role: 'user', parts });
        if (round === 0) {
          yield { type: LlmEventType.Content, value: 'partial answer' };
          queued = true;
          expect(triggerSendNow?.()).toBe(true);
          await new Promise<void>((resolve) => {
            if (signal.aborted) {
              resolve();
              return;
            }
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          pushHistory({ role: 'model', parts: [{ text: 'partial answer' }] });
          yield { type: LlmEventType.UserCancelled };
          return;
        }
        yield { type: LlmEventType.Content, value: 'steered reply' };
        pushHistory({ role: 'model', parts: [{ text: 'steered reply' }] });
        yield { type: LlmEventType.Finished, value: {} };
      },
    );

    const claim = vi.fn(async () => {
      if (!queued) return [];
      queued = false;
      return [
        {
          id: 'umsg_1:1',
          text: 'change course now',
          parts: [{ text: 'change course now' }],
        },
      ];
    });
    const commit = vi.fn(async () => undefined);
    const commitAssistant = vi.fn(async () => undefined);

    const result = await runHostedHarnessTextTurn({
      ...baseInput,
      userMessages: { claim, commit, commitAssistant },
      registerSendNow: (fn) => {
        triggerSendNow = fn;
      },
    });

    expect(result.text).toBe('steered reply');
    expect(commitAssistant).toHaveBeenCalledWith(
      [{ text: 'partial answer' }],
      'test-model',
    );
    expect(commit).toHaveBeenCalledWith('umsg_1:1', [
      { text: 'change course now' },
    ]);
    expect(requests).toEqual([
      [{ text: 'initial prompt' }],
      [{ text: 'change course now' }],
    ]);
    expect(triggerSendNow).toBeUndefined();
  });

  it('keeps the model stream running when send now finds no queued messages', async () => {
    let triggerSendNow: (() => boolean) | undefined;
    let firstSignalAborted = false;
    setupStreamingConfig(async function* (parts, signal, _round, pushHistory) {
      pushHistory({ role: 'user', parts });
      yield { type: LlmEventType.Content, value: 'part 1 ' };
      expect(triggerSendNow?.()).toBe(true);
      await Promise.resolve();
      await Promise.resolve();
      firstSignalAborted = signal.aborted;
      yield { type: LlmEventType.Content, value: 'part 2' };
      pushHistory({ role: 'model', parts: [{ text: 'part 1 part 2' }] });
      yield { type: LlmEventType.Finished, value: {} };
    });

    const claim = vi.fn(async () => []);
    const commit = vi.fn(async () => undefined);
    const commitAssistant = vi.fn(async () => undefined);

    const result = await runHostedHarnessTextTurn({
      ...baseInput,
      userMessages: { claim, commit, commitAssistant },
      registerSendNow: (fn) => {
        triggerSendNow = fn;
      },
    });

    expect(firstSignalAborted).toBe(false);
    expect(result.text).toBe('part 1 part 2');
    expect(commit).not.toHaveBeenCalled();
    expect(commitAssistant).not.toHaveBeenCalled();
  });

  it('retracts deltas without committing an empty assistant message when interrupted before text streams', async () => {
    let triggerSendNow: (() => boolean) | undefined;
    let queued = false;
    const { requests, getHistory } = setupStreamingConfig(
      async function* (parts, signal, round, pushHistory) {
        if (round === 0) {
          queued = true;
          expect(triggerSendNow?.()).toBe(true);
          await new Promise<void>((resolve) => {
            if (signal.aborted) {
              resolve();
              return;
            }
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          yield { type: LlmEventType.UserCancelled };
          return;
        }
        pushHistory({ role: 'user', parts });
        yield { type: LlmEventType.Content, value: 'immediate answer' };
        pushHistory({ role: 'model', parts: [{ text: 'immediate answer' }] });
        yield { type: LlmEventType.Finished, value: {} };
      },
    );

    const claim = vi.fn(async () => {
      if (!queued) return [];
      queued = false;
      return [
        {
          id: 'umsg_2:1',
          text: 'urgent update',
          parts: [{ text: 'urgent update' }],
        },
      ];
    });
    const commit = vi.fn(async () => undefined);
    const commitAssistant = vi.fn(async () => undefined);
    const retract = vi.fn(async () => undefined);

    const result = await runHostedHarnessTextTurn({
      ...baseInput,
      userMessages: { claim, commit, commitAssistant },
      textDeltas: {
        delta: vi.fn(async () => undefined),
        retract,
        flush: vi.fn(async () => undefined),
      } as never,
      registerSendNow: (fn) => {
        triggerSendNow = fn;
      },
    });

    expect(result.text).toBe('immediate answer');
    expect(commitAssistant).not.toHaveBeenCalled();
    expect(retract).toHaveBeenCalledTimes(1);
    expect(commit).toHaveBeenCalledWith('umsg_2:1', [
      { text: 'urgent update' },
    ]);
    expect(requests).toEqual([
      [{ text: 'initial prompt' }],
      [{ text: 'urgent update' }],
    ]);
    expect(getHistory()).toEqual([
      { role: 'user', parts: [{ text: 'initial prompt' }] },
      { role: 'user', parts: [{ text: 'urgent update' }] },
      { role: 'model', parts: [{ text: 'immediate answer' }] },
    ]);
  });

  it('does not interrupt a model stream after a tool call has been announced', async () => {
    let triggerSendNow: (() => boolean) | undefined;
    let queued = false;
    let firstRoundAborted = false;
    const execute = vi.fn(async () => [
      {
        functionResponse: {
          id: 'call_1',
          name: 'read_file',
          response: { output: 'file contents' },
        },
      },
    ]);
    setupStreamingConfig(async function* (parts, signal, round, pushHistory) {
      pushHistory({ role: 'user', parts });
      if (round === 0) {
        const call = {
          callId: 'call_1',
          name: 'read_file',
          args: { path: 'a.txt' },
          isClientInitiated: false,
          prompt_id: PROMPT_ID,
        };
        yield { type: LlmEventType.ToolCallRequest, value: call };
        queued = true;
        expect(triggerSendNow?.()).toBe(true);
        await Promise.resolve();
        await Promise.resolve();
        firstRoundAborted = signal.aborted;
        pushHistory({
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call_1',
                name: 'read_file',
                args: { path: 'a.txt' },
              },
            },
          ],
        });
        yield { type: LlmEventType.Finished, value: {} };
        return;
      }
      yield { type: LlmEventType.Content, value: 'after tool and steering' };
      pushHistory({
        role: 'model',
        parts: [{ text: 'after tool and steering' }],
      });
      yield { type: LlmEventType.Finished, value: {} };
    });

    const claim = vi.fn(async () => {
      if (!queued) return [];
      queued = false;
      return [
        {
          id: 'umsg_3:1',
          text: 'after tool guidance',
          parts: [{ text: 'after tool guidance' }],
        },
      ];
    });
    const commit = vi.fn(async () => undefined);
    const commitAssistant = vi.fn(async () => undefined);

    const result = await runHostedHarnessTextTurn({
      ...baseInput,
      userMessages: { claim, commit, commitAssistant },
      toolTurn: {
        declarations: async () => [{ name: 'read_file' }],
        execute,
        consumeResults: vi.fn(async () => undefined),
      } as never,
      registerSendNow: (fn) => {
        triggerSendNow = fn;
      },
    });

    expect(firstRoundAborted).toBe(false);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(commit).toHaveBeenCalledWith('umsg_3:1', [
      { text: 'after tool guidance' },
    ]);
    expect(result.text).toBe('after tool and steering');
  });

  it('does not interrupt the final allowed round when maxRounds leaves no follow-up round', async () => {
    let triggerSendNow: (() => boolean) | undefined;
    let firstRoundAborted = false;
    setupStreamingConfig(async function* (parts, signal, _round, pushHistory) {
      pushHistory({ role: 'user', parts });
      yield { type: LlmEventType.Content, value: 'final round' };
      expect(triggerSendNow?.()).toBe(true);
      await Promise.resolve();
      await Promise.resolve();
      firstRoundAborted = signal.aborted;
      pushHistory({ role: 'model', parts: [{ text: 'final round' }] });
      yield { type: LlmEventType.Finished, value: {} };
    });

    const claim = vi.fn(async () => [
      {
        id: 'umsg_4:1',
        text: 'cannot fit in maxRounds=1',
        parts: [{ text: 'cannot fit in maxRounds=1' }],
      },
    ]);

    const result = await runHostedHarnessTextTurn({
      ...baseInput,
      maxRounds: 1,
      userMessages: {
        claim,
        commit: vi.fn(async () => undefined),
        commitAssistant: vi.fn(async () => undefined),
      },
      registerSendNow: (fn) => {
        triggerSendNow = fn;
      },
    });

    expect(firstRoundAborted).toBe(false);
    expect(result.text).toBe('final round');
  });
});
