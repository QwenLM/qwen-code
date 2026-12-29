/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part } from '@google/genai';
import { LlmEventType } from '@qwen-code/qwen-code-core/core/turn.js';
import { TurnBudget } from '@qwen-code/qwen-code-core/core/turn-budget.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import type { ManagedHookDescriptor } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HostedModelApiError,
  runHostedHarnessTextTurn,
} from './hosted-harness-model.js';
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
  // The real accessors rebuild every entry, so a double that hands back the
  // live entries would hide any comparison the production code makes by
  // identity.
  const getHistory = vi.fn<() => Content[]>(() => structuredClone(history));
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
      getHistoryTail: (count: number) => structuredClone(history.slice(-count)),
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

function makeHooks(descriptors: Array<Partial<ManagedHookDescriptor>>) {
  const fire = vi.fn<HostedHookSession['fire']>().mockResolvedValue(undefined);
  const session = {
    ensureReady: vi.fn().mockResolvedValue(undefined),
    getCatalog: () => ({ hooks: descriptors }),
    hasCompletedOccurrence: vi.fn().mockReturnValue(false),
    getStopContinuationOccurrences: vi.fn(async () => new Set<string>()),
    setMessagesProvider: vi.fn(),
    fire,
  } as unknown as HostedHookSession;
  return { session, fire };
}

function abortOnce(signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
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
    let steeringRequest: Part[] | undefined;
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
      steeringRequest = parts;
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
    expect(steeringRequest).toContainEqual({ text: 'after tool guidance' });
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

  it('does not re-commit the previous round answer when the interrupt lands before the request is recorded', async () => {
    let triggerSendNow: (() => boolean) | undefined;
    let queued = 0;
    let claimed = 0;
    const { requests } = setupStreamingConfig(
      async function* (parts, signal, round, pushHistory) {
        if (round === 1) {
          // The second interrupt lands while round 1 is still preparing, so
          // the client never records this round's request.
          queued += 1;
          expect(triggerSendNow?.()).toBe(true);
          await abortOnce(signal);
          yield { type: LlmEventType.UserCancelled };
          return;
        }
        pushHistory({ role: 'user', parts });
        const answer = round === 0 ? 'partial answer' : 'steered reply';
        yield { type: LlmEventType.Content, value: answer };
        if (round === 0) {
          queued += 1;
          expect(triggerSendNow?.()).toBe(true);
          await abortOnce(signal);
          pushHistory({ role: 'model', parts: [{ text: answer }] });
          yield { type: LlmEventType.UserCancelled };
          return;
        }
        pushHistory({ role: 'model', parts: [{ text: answer }] });
        yield { type: LlmEventType.Finished, value: {} };
      },
    );

    const claim = vi.fn(async () => {
      if (queued === 0) return [];
      queued -= 1;
      claimed += 1;
      return [
        {
          id: `umsg_5:${claimed}`,
          text: `guidance ${claimed}`,
          parts: [{ text: `guidance ${claimed}` }],
        },
      ];
    });
    const commitAssistant = vi.fn(async () => undefined);

    const result = await runHostedHarnessTextTurn({
      ...baseInput,
      userMessages: {
        claim,
        commit: vi.fn(async () => undefined),
        commitAssistant,
      },
      registerSendNow: (fn) => {
        triggerSendNow = fn;
      },
    });

    expect(result.text).toBe('steered reply');
    expect(commitAssistant).toHaveBeenCalledTimes(1);
    expect(commitAssistant).toHaveBeenCalledWith(
      [{ text: 'partial answer' }],
      'test-model',
    );
    expect(requests).toEqual([
      [{ text: 'initial prompt' }],
      [{ text: 'guidance 1' }],
      [{ text: 'guidance 2' }],
    ]);
  });

  it('rethrows a provider error that races the send-now abort instead of reporting a steered turn', async () => {
    let triggerSendNow: (() => boolean) | undefined;
    let queued = false;
    setupStreamingConfig(async function* (parts, signal, round, pushHistory) {
      pushHistory({ role: 'user', parts });
      if (round === 0) {
        yield { type: LlmEventType.Content, value: 'partial answer' };
        queued = true;
        expect(triggerSendNow?.()).toBe(true);
        await abortOnce(signal);
        yield {
          type: LlmEventType.Error,
          value: { error: { message: 'provider exploded' } },
        };
        return;
      }
      yield { type: LlmEventType.Content, value: 'steered reply' };
      pushHistory({ role: 'model', parts: [{ text: 'steered reply' }] });
      yield { type: LlmEventType.Finished, value: {} };
    });

    const claim = vi.fn(async () => {
      if (!queued) return [];
      queued = false;
      return [
        {
          id: 'umsg_6:1',
          text: 'change course now',
          parts: [{ text: 'change course now' }],
        },
      ];
    });

    const commitAssistant = vi.fn(async () => undefined);
    const hooks = makeHooks([]);

    await expect(
      runHostedHarnessTextTurn({
        ...baseInput,
        hooks: hooks.session,
        userMessages: {
          claim,
          commit: vi.fn(async () => undefined),
          commitAssistant,
        },
        registerSendNow: (fn) => {
          triggerSendNow = fn;
        },
      }),
    ).rejects.toBeInstanceOf(HostedModelApiError);
    expect(commitAssistant).not.toHaveBeenCalled();
    expect(
      hooks.fire.mock.calls.some(
        ([event]) => event === HookEventName.StopFailure,
      ),
    ).toBe(true);
  });

  it('applies the MessageDisplay suppression gate to the interrupted partial reply', async () => {
    let triggerSendNow: (() => boolean) | undefined;
    let queued = false;
    setupStreamingConfig(async function* (parts, signal, round, pushHistory) {
      pushHistory({ role: 'user', parts });
      if (round === 0) {
        yield { type: LlmEventType.Content, value: 'private partial' };
        queued = true;
        expect(triggerSendNow?.()).toBe(true);
        await abortOnce(signal);
        pushHistory({ role: 'model', parts: [{ text: 'private partial' }] });
        yield { type: LlmEventType.UserCancelled };
        return;
      }
      yield { type: LlmEventType.Content, value: 'steered reply' };
      pushHistory({ role: 'model', parts: [{ text: 'steered reply' }] });
      yield { type: LlmEventType.Finished, value: {} };
    });

    const hooks = makeHooks([{ eventName: HookEventName.MessageDisplay }]);
    hooks.fire.mockImplementation(async (event, _occurrence, fields) =>
      event === HookEventName.MessageDisplay &&
      (fields as Record<string, unknown>)?.['displayed_text'] ===
        'private partial'
        ? { suppressOutput: true }
        : undefined,
    );

    const claim = vi.fn(async () => {
      if (!queued) return [];
      queued = false;
      return [
        {
          id: 'umsg_7:1',
          text: 'change course now',
          parts: [{ text: 'change course now' }],
        },
      ];
    });
    const commitAssistant = vi.fn(async () => undefined);

    const result = await runHostedHarnessTextTurn({
      ...baseInput,
      hooks: hooks.session,
      userMessages: {
        claim,
        commit: vi.fn(async () => undefined),
        commitAssistant,
      },
      registerSendNow: (fn) => {
        triggerSendNow = fn;
      },
    });

    expect(result.text).toBe('steered reply');
    expect(commitAssistant).toHaveBeenCalledWith([], 'test-model');
    expect(commitAssistant).toHaveBeenCalledTimes(1);
  });

  it('records the streamed partial in history when the provider never recorded it', async () => {
    let triggerSendNow: (() => boolean) | undefined;
    let queued = false;
    const { getHistory } = setupStreamingConfig(
      async function* (parts, signal, round, pushHistory) {
        pushHistory({ role: 'user', parts });
        if (round === 0) {
          yield { type: LlmEventType.Content, value: 'partial answer' };
          queued = true;
          expect(triggerSendNow?.()).toBe(true);
          await abortOnce(signal);
          // The provider aborts without recording the partial it streamed.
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
          id: 'umsg_8:1',
          text: 'change course now',
          parts: [{ text: 'change course now' }],
        },
      ];
    });
    const commitAssistant = vi.fn(async () => undefined);

    const result = await runHostedHarnessTextTurn({
      ...baseInput,
      userMessages: {
        claim,
        commit: vi.fn(async () => undefined),
        commitAssistant,
      },
      registerSendNow: (fn) => {
        triggerSendNow = fn;
      },
    });

    expect(result.text).toBe('steered reply');
    expect(commitAssistant).toHaveBeenCalledWith(
      [{ text: 'partial answer' }],
      'test-model',
    );
    expect(getHistory()).toEqual([
      { role: 'user', parts: [{ text: 'initial prompt' }] },
      { role: 'model', parts: [{ text: 'partial answer' }] },
      { role: 'user', parts: [{ text: 'change course now' }] },
      { role: 'model', parts: [{ text: 'steered reply' }] },
    ]);
  });

  it('keeps the stream running when a send-now claim fails and delivers on the next trigger', async () => {
    let triggerSendNow: (() => boolean) | undefined;
    let firstRoundAborted = false;
    const { requests } = setupStreamingConfig(
      async function* (parts, signal, round, pushHistory) {
        pushHistory({ role: 'user', parts });
        if (round === 0) {
          yield { type: LlmEventType.Content, value: 'part 1 ' };
          expect(triggerSendNow?.()).toBe(true);
          // The rejected claim settles on a macrotask; the stream must survive.
          await new Promise((resolve) => setTimeout(resolve, 0));
          expect(signal.aborted).toBe(false);
          yield { type: LlmEventType.Content, value: 'part 2' };
          expect(triggerSendNow?.()).toBe(true);
          await abortOnce(signal);
          firstRoundAborted = signal.aborted;
          pushHistory({ role: 'model', parts: [{ text: 'part 1 part 2' }] });
          yield { type: LlmEventType.UserCancelled };
          return;
        }
        yield { type: LlmEventType.Content, value: 'steered reply' };
        pushHistory({ role: 'model', parts: [{ text: 'steered reply' }] });
        yield { type: LlmEventType.Finished, value: {} };
      },
    );

    let claimCalls = 0;
    const claim = vi.fn(async () => {
      claimCalls += 1;
      if (claimCalls === 2) throw new Error('queue unavailable');
      if (claimCalls === 3)
        return [
          {
            id: 'umsg_9:1',
            text: 'retry guidance',
            parts: [{ text: 'retry guidance' }],
          },
        ];
      return [];
    });
    const commitAssistant = vi.fn(async () => undefined);

    const result = await runHostedHarnessTextTurn({
      ...baseInput,
      userMessages: {
        claim,
        commit: vi.fn(async () => undefined),
        commitAssistant,
      },
      registerSendNow: (fn) => {
        triggerSendNow = fn;
      },
    });

    expect(firstRoundAborted).toBe(true);
    expect(result.text).toBe('steered reply');
    expect(commitAssistant).toHaveBeenCalledWith(
      [{ text: 'part 1 part 2' }],
      'test-model',
    );
    expect(requests).toEqual([
      [{ text: 'initial prompt' }],
      [{ text: 'retry guidance' }],
    ]);
  });

  it('aborts the model stream when the caller cancels the turn', async () => {
    const controller = new AbortController();
    let streamAborted = false;
    setupStreamingConfig(async function* (parts, signal, _round, pushHistory) {
      pushHistory({ role: 'user', parts });
      yield { type: LlmEventType.Content, value: 'partial answer' };
      controller.abort();
      // Bounded so a stream that never sees the caller's abort fails on the
      // assertion below instead of hanging until the test timeout.
      streamAborted = await Promise.race([
        abortOnce(signal).then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 50)),
      ]);
      yield { type: LlmEventType.UserCancelled };
    });

    await expect(
      runHostedHarnessTextTurn({
        ...baseInput,
        signal: controller.signal,
        userMessages: {
          claim: vi.fn(async () => []),
          commit: vi.fn(async () => undefined),
          commitAssistant: vi.fn(async () => undefined),
        },
      }),
    ).rejects.toThrow();
    expect(streamAborted).toBe(true);
  });
});
