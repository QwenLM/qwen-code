/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Part } from '@google/genai';
import {
  runAgentLoop,
  type AgentLoopOptions,
  type AgentLoopToolExecutor,
  type AgentLoopHost,
  type ModelRoundSource,
} from '../core/agent-loop.js';
import * as agentLoop from '../core/agent-loop.js';
import { SendMessageType } from '../core/client.js';
import { LoopEventBus } from './bus.js';
import { CANCEL_SETTLEMENT_CAP_MS } from './conversation.js';
import {
  LlmEventType,
  type ServerLlmStreamEvent,
  type ToolCallRequestInfo,
  type ToolCallResponseInfo,
  type Turn,
} from '../core/turn.js';
import type { Config } from '../config/config.js';
import type { LlmClient } from '../core/client.js';
import type { RuntimeContentGeneratorView } from '../agents/runtime/agent-context.js';

// Stubbing the finalizer keeps its telemetry/config surface out of these tests.
vi.mock('../tools/tool-response-finalizer.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    finalizeToolResponses: async (
      _config: unknown,
      entries: Array<{
        responseParts: Part[];
        persistedOutputFiles?: string[];
        artifacts?: unknown[];
      }>,
    ) =>
      entries.map((entry) => ({
        responseParts: entry.responseParts,
        persistedOutputFiles: entry.persistedOutputFiles,
        artifacts: entry.artifacts,
      })),
  };
});

function call(id: string): ToolCallRequestInfo {
  return {
    callId: id,
    name: 'read_file',
    args: {},
    isClientInitiated: false,
    prompt_id: 'p0',
  };
}

function response(
  request: ToolCallRequestInfo,
  terminateTurn?: boolean,
): ToolCallResponseInfo {
  return {
    callId: request.callId,
    responseParts: [
      {
        functionResponse: {
          id: request.callId,
          name: request.name,
          response: { output: 'ok' },
        },
      },
    ],
    resultDisplay: 'ok',
    error: undefined,
    errorType: undefined,
    executionStatus: 'success',
    ...(terminateTurn ? { terminateTurn } : {}),
  };
}

function makeClient(
  rounds: ServerLlmStreamEvent[][],
  sink?: unknown[],
): LlmClient {
  let index = 0;
  return {
    async *sendMessageStream(parts: unknown) {
      if (sink) sink.push(parts);
      const events = rounds[index++] ?? [];
      for (const event of events) yield event;
      return {} as Turn;
    },
    getHistoryToolCallFingerprints: () => [],
    recordCompletedToolCall: () => {},
  } as unknown as LlmClient;
}

function makeExecutor(terminateTurn?: boolean): AgentLoopToolExecutor {
  return {
    run: async (requests, _signal, hooks) =>
      requests.map((request) => {
        hooks.beforeLaunch(request, []);
        return {
          request,
          response: response(request, terminateTurn),
          status: 'success' as const,
          recorded: true,
        };
      }),
  };
}

interface HostFixture {
  host: AgentLoopHost;
  log: string[];
}

function makeHost(
  endOnResult = false,
  nextRound?: AgentLoopHost['nextRound'],
): HostFixture {
  const log: string[] = [];
  const host: AgentLoopHost = {
    onRoundStart: (round, promptId) => log.push(`start:${round}:${promptId}`),
    onModelEvent: (event, discarded) => {
      log.push(`model:${event.type}:${discarded.length}`);
    },
    onRoundEnd: (round) => {
      log.push(`end:${round}`);
    },
    onToolResult: (result) => {
      log.push(`tool:${result.request.callId}:${result.origin}`);
      return endOnResult;
    },
    ...(nextRound ? { nextRound } : {}),
  };
  return { host, log };
}

const config = {
  getChatRecordingService: () => undefined,
} as unknown as Config;
const signal = new AbortController().signal;

function options(
  rounds: ServerLlmStreamEvent[][],
  host: AgentLoopHost,
  extra: Partial<AgentLoopOptions> = {},
): AgentLoopOptions {
  return {
    client: makeClient(rounds),
    config,
    signal,
    first: {
      parts: 'hi',
      promptId: 'p0',
      options: { type: SendMessageType.UserQuery },
    },
    host,
    executor: makeExecutor(),
    ...extra,
  };
}

async function runLoop(
  rounds: ServerLlmStreamEvent[][],
  extra: Partial<AgentLoopOptions> = {},
  endOnResult = false,
) {
  const { host, log } = makeHost(endOnResult);
  const result = await runAgentLoop(options(rounds, host, extra));
  return { result, log };
}

/** The `read_file` result part `makeExecutor` answers a call with. */
function ok(id: string): Part {
  return {
    functionResponse: { id, name: 'read_file', response: { output: 'ok' } },
  };
}

/** A round whose one call `c1` ran. */
const ONE_TOOL_ROUND = [
  'start:0:p0',
  'model:tool_call_request:0',
  'end:0',
  'tool:c1:executed',
];

/** The results of a batch that ran `c1`. */
const C1_RESULTS = {
  parts: [ok('c1')],
  responses: [{ callId: 'c1', parts: [ok('c1')] }],
};

const content: ServerLlmStreamEvent = {
  type: LlmEventType.Content,
  value: 'hello',
} as ServerLlmStreamEvent;

describe('runAgentLoop', () => {
  it('completes a round with no tools', async () => {
    const { result, log } = await runLoop([[content]]);
    expect(result).toEqual({ reason: 'completed', rounds: 1, turn: {} });
    expect(log).toEqual(['start:0:p0', 'model:content:0', 'end:0']);
  });

  it('stops on a terminal stop event', async () => {
    const stop = {
      type: LlmEventType.MaxSessionTurns,
    } as ServerLlmStreamEvent;
    const { result, log } = await runLoop([[stop]]);
    expect(result).toEqual({
      reason: 'max_session_turns',
      rounds: 1,
      turn: {},
    });
    expect(log).toEqual(['start:0:p0', 'model:max_session_turns:0', 'end:0']);
  });

  it('runs a tool loop that then completes', async () => {
    const toolCall = {
      type: LlmEventType.ToolCallRequest,
      value: call('c1'),
    } as ServerLlmStreamEvent;
    const { result, log } = await runLoop([[toolCall], [content]]);
    expect(result).toEqual({ reason: 'completed', rounds: 2, turn: {} });
    // onRoundEnd of round 0 precedes the tool result.
    expect(log).toEqual([
      ...ONE_TOOL_ROUND,
      'start:1:p0',
      'model:content:0',
      'end:1',
    ]);
  });

  it('returns the batch results when maxRounds stops after a tool batch', async () => {
    const toolCall = {
      type: LlmEventType.ToolCallRequest,
      value: call('c1'),
    } as ServerLlmStreamEvent;
    const { result, log } = await runLoop([[toolCall]], { maxRounds: 1 });
    expect(result).toEqual({
      reason: 'next_round',
      rounds: 1,
      turn: {},
      ...C1_RESULTS,
    });
    expect(log).toEqual(ONE_TOOL_ROUND);
  });

  it('ends the turn when a tool result does', async () => {
    const toolCall = {
      type: LlmEventType.ToolCallRequest,
      value: call('c1'),
    } as ServerLlmStreamEvent;
    const { result, log } = await runLoop([[toolCall]], {
      executor: makeExecutor(true),
    });
    expect(result).toEqual({
      reason: 'tool_ended_turn',
      rounds: 1,
      turn: {},
      ...C1_RESULTS,
    });
    expect(log).toEqual(ONE_TOOL_ROUND);
  });

  it('ends the turn when a tool hook does', async () => {
    const toolCall = {
      type: LlmEventType.ToolCallRequest,
      value: call('c1'),
    } as ServerLlmStreamEvent;
    const executor: AgentLoopToolExecutor = {
      run: async (requests, _signal, hooks) =>
        requests.map((request) => {
          hooks.beforeLaunch(request, []);
          return {
            request,
            response: { ...response(request), hookStopReason: 'halt' },
            status: 'success' as const,
            recorded: true,
          };
        }),
    };
    const { result, log } = await runLoop([[toolCall]], { executor });
    expect(result).toEqual({
      reason: 'hook_stopped',
      rounds: 1,
      turn: {},
      ...C1_RESULTS,
      hookStopReason: 'halt',
    });
    expect(log).toEqual(ONE_TOOL_ROUND);
  });

  it('ends the loop when a surface callback does', async () => {
    const toolCall = {
      type: LlmEventType.ToolCallRequest,
      value: call('c1'),
    } as ServerLlmStreamEvent;
    const { result, log } = await runLoop([[toolCall]], {}, true);
    expect(result).toEqual({
      reason: 'surface_ended',
      rounds: 1,
      turn: {},
      ...C1_RESULTS,
    });
    expect(log).toEqual(ONE_TOOL_ROUND);
  });

  it('cancels when the signal is already aborted', async () => {
    const toolCall = {
      type: LlmEventType.ToolCallRequest,
      value: call('c1'),
    } as ServerLlmStreamEvent;
    const aborted = new AbortController();
    aborted.abort();
    const { result, log } = await runLoop([[toolCall]], {
      signal: aborted.signal,
    });
    expect(result).toEqual({
      reason: 'cancelled',
      rounds: 1,
      turn: {},
      parts: [],
    });
    expect(log).toEqual(ONE_TOOL_ROUND);
  });

  it('rejects when a host callback throws', async () => {
    const throwingHost: AgentLoopHost = {
      onModelEvent: () => {
        throw new Error('boom');
      },
    };
    await expect(
      runAgentLoop(options([[content]], throwingHost)),
    ).rejects.toThrow('boom');
  });

  async function expectRejection(value: unknown): Promise<void> {
    const throwingHost: AgentLoopHost = {
      onModelEvent: () => {
        throw value;
      },
    };
    await expect(runAgentLoop(options([[content]], throwingHost))).rejects.toBe(
      value,
    );
  }

  it('rejects with the original structured error value', async () => {
    await expectRejection({ code: 'E_LIMIT', message: 'quota' });
  });

  it('rejects with a null-prototype value without hanging', async () => {
    await expectRejection(Object.create(null));
  });

  it('sends the round the host supplies next', async () => {
    const toolCall = {
      type: LlmEventType.ToolCallRequest,
      value: call('c1'),
    } as ServerLlmStreamEvent;
    const rounds = [[toolCall], [content]];
    const nextRound: AgentLoopHost['nextRound'] = () => ({
      parts: 'custom',
      promptId: 'custom-prompt',
      options: { type: SendMessageType.ToolResult },
    });
    const { host, log } = makeHost(false, nextRound);
    const result = await runAgentLoop(options(rounds, host));
    expect(result).toEqual({ reason: 'completed', rounds: 2, turn: {} });
    expect(log).toEqual([
      ...ONE_TOOL_ROUND,
      'start:1:custom-prompt',
      'model:content:0',
      'end:1',
    ]);
  });

  it('runs a batch with multiple tool calls', async () => {
    const tc1 = {
      type: LlmEventType.ToolCallRequest,
      value: call('c1'),
    } as ServerLlmStreamEvent;
    const tc2 = {
      type: LlmEventType.ToolCallRequest,
      value: call('c2'),
    } as ServerLlmStreamEvent;
    const { result, log } = await runLoop([[tc1, tc2], [content]]);
    expect(result).toEqual({ reason: 'completed', rounds: 2, turn: {} });
    expect(log).toEqual([
      'start:0:p0',
      'model:tool_call_request:0',
      'model:tool_call_request:0',
      'end:0',
      'tool:c1:executed',
      'tool:c2:executed',
      'start:1:p0',
      'model:content:0',
      'end:1',
    ]);
  });

  it('completes with the default executor and duplicates when no tools run', async () => {
    const { host, log } = makeHost();
    const defaults = options([[content]], host);
    delete defaults.executor;
    const result = await runAgentLoop(defaults);
    expect(result).toEqual({ reason: 'completed', rounds: 1, turn: {} });
    expect(log).toEqual(['start:0:p0', 'model:content:0', 'end:0']);
  });

  it('lets a terminal stop win over the tool calls of its round', async () => {
    const round = [
      { type: LlmEventType.ToolCallRequest, value: call('c1') },
      { type: LlmEventType.MaxSessionTurns },
    ] as ServerLlmStreamEvent[];
    const { result, log } = await runLoop([round]);
    expect(result).toEqual({
      reason: 'max_session_turns',
      rounds: 1,
      turn: {},
    });
    expect(log).toEqual([
      'start:0:p0',
      'model:tool_call_request:0',
      'model:max_session_turns:0',
      'end:0',
    ]);
  });

  it('passes a distinct toolSignal through to the executor', async () => {
    const toolCall = {
      type: LlmEventType.ToolCallRequest,
      value: call('c1'),
    } as ServerLlmStreamEvent;
    const toolAbort = new AbortController();
    toolAbort.abort();
    const seen: AbortSignal[] = [];
    const executor: AgentLoopToolExecutor = {
      run: async (requests, signal, hooks) => {
        seen.push(signal);
        return requests.map((request) => {
          hooks.beforeLaunch(request, []);
          return {
            request,
            response: response(request),
            status: 'success' as const,
            recorded: true,
          };
        });
      },
    };
    await runAgentLoop(
      options([[toolCall], [content]], makeHost().host, {
        toolSignal: toolAbort.signal,
        executor,
      }),
    );
    expect(seen[0]).toBe(toolAbort.signal);
  });

  it('records into the caller-supplied duplicates bookkeeping', async () => {
    const toolCall = {
      type: LlmEventType.ToolCallRequest,
      value: call('c1'),
    } as ServerLlmStreamEvent;
    const duplicates = {
      handled: new Map<string, string>(),
      responded: new Set<string>(),
    };
    await runAgentLoop(
      options([[toolCall], [content]], makeHost().host, { duplicates }),
    );
    expect(duplicates.handled.has('c1')).toBe(true);
  });

  it('sends the tool-result parts, not the original prompt, on the continuation round', async () => {
    const toolCall = {
      type: LlmEventType.ToolCallRequest,
      value: call('c1'),
    } as ServerLlmStreamEvent;
    const rounds = [[toolCall], [content]];
    const sink: unknown[] = [];
    await runAgentLoop(
      options(rounds, makeHost().host, { client: makeClient(rounds, sink) }),
    );
    expect(sink).toHaveLength(2);
    expect(sink[0]).toBe('hi');
    expect(sink[1]).not.toBe('hi');
    expect(JSON.stringify(sink[1])).toContain('functionResponse');
  });

  it('rejects, not pending, when a host onToolResult callback throws', async () => {
    const toolCall = {
      type: LlmEventType.ToolCallRequest,
      value: call('c1'),
    } as ServerLlmStreamEvent;
    const throwingHost = (): AgentLoopHost => ({
      onToolResult: () => {
        throw new Error('toolboom');
      },
    });
    await expect(
      runAgentLoop(options([[toolCall], [content]], throwingHost())),
    ).rejects.toThrow('toolboom');
  });

  it('stops before the tool batch when onRoundEnd does', async () => {
    const toolCall = {
      type: LlmEventType.ToolCallRequest,
      value: call('c1'),
    } as ServerLlmStreamEvent;
    const stopping = (): HostFixture => {
      const fixture = makeHost();
      fixture.host.onRoundEnd = (round) => {
        fixture.log.push(`end:${round}`);
        return 'surface_ended';
      };
      return fixture;
    };
    const { host, log } = stopping();
    const result = await runAgentLoop(options([[toolCall]], host));
    expect(result).toEqual({ reason: 'surface_ended', rounds: 1, turn: {} });
    expect(log).toEqual(['start:0:p0', 'model:tool_call_request:0', 'end:0']);
  });

  it("gives onRoundEnd the round's calls and stop", async () => {
    const rounds = [
      [{ type: LlmEventType.ToolCallRequest, value: call('c1') }],
      [
        { type: LlmEventType.ToolCallRequest, value: call('c2') },
        { type: LlmEventType.MaxSessionTurns },
      ],
    ] as ServerLlmStreamEvent[][];
    const seen: unknown[] = [];
    const result = await runAgentLoop(
      options(rounds, {
        onRoundEnd: (round, model) => {
          seen.push({
            round,
            calls: model.calls.map(({ callId }) => callId),
            stop: model.stop,
          });
        },
      }),
    );
    expect({ seen, reason: result.reason }).toEqual({
      seen: [
        { round: 0, calls: ['c1'], stop: undefined },
        { round: 1, calls: ['c2'], stop: 'max_session_turns' },
      ],
      reason: 'max_session_turns',
    });
  });

  it('applies the batch options and returns each call result', async () => {
    const calls = [call('c1'), call('c2')];
    const round = calls.map((value) => ({
      type: LlmEventType.ToolCallRequest,
      value,
    })) as ServerLlmStreamEvent[];
    const recorded: string[] = [];
    const abort = new AbortController();
    const isolated = {
      handled: new Map<string, string>(),
      responded: new Set<string>(),
    };
    const shared = {
      handled: new Map<string, string>(),
      responded: new Set<string>(),
    };
    const { host, log } = makeHost();
    const result = await runAgentLoop(
      options([round, [content]], host, {
        config: {
          getChatRecordingService: () => ({
            recordToolResult: (
              _parts: Part[],
              { callId }: { callId: string },
            ) => recorded.push(callId),
          }),
        } as unknown as Config,
        signal: abort.signal,
        duplicates: shared,
        duplicateStateForCall: (request) =>
          request.callId === 'c2' ? isolated : shared,
        executor: {
          run: async (requests, _signal, hooks) => {
            abort.abort();
            return requests.map((request) => {
              hooks.beforeLaunch(request, []);
              return {
                request,
                response: response(request),
                status: 'success' as const,
              };
            });
          },
        },
        keepCancelledResults: true,
        deferRecording: true,
      }),
    );
    const recordedBefore = [...recorded];
    for (const entry of result.responses ?? []) entry.record?.();
    const outcome = {
      reason: result.reason,
      parts: result.parts,
      responses: result.responses?.map(({ callId, parts }) => ({
        callId,
        parts,
      })),
      recordedBefore,
      recorded,
      handled: [...shared.handled.keys(), ...isolated.handled.keys()],
      isolated: [...isolated.handled.keys()],
      log,
    };
    // The aborted batch keeps its results, unrecorded until the caller records them.
    expect(outcome).toEqual({
      reason: 'cancelled',
      parts: [ok('c1'), ok('c2')],
      responses: [
        { callId: 'c1', parts: [ok('c1')] },
        { callId: 'c2', parts: [ok('c2')] },
      ],
      recordedBefore: [],
      recorded: ['c1', 'c2'],
      handled: ['c1', 'c2'],
      isolated: ['c2'],
      log: [
        'start:0:p0',
        'model:tool_call_request:0',
        'model:tool_call_request:0',
        'end:0',
        'tool:c1:executed',
        'tool:c2:executed',
      ],
    });
  });

  it('exposes deferred recordings before the next round', async () => {
    const recorded: string[] = [];
    const nextRound: AgentLoopHost['nextRound'] = (round, parts, responses) => {
      expect(recorded).toHaveLength(round - 1);
      expect(responses).toHaveLength(1);
      responses?.[0]?.record?.();
      return {
        parts,
        promptId: 'p0',
        options: { type: SendMessageType.ToolResult },
      };
    };
    const result = await runAgentLoop(
      options(
        [
          [{ type: LlmEventType.ToolCallRequest, value: call('c1') }],
          [{ type: LlmEventType.ToolCallRequest, value: call('c2') }],
          [content],
        ],
        { nextRound },
        {
          config: {
            getChatRecordingService: () => ({
              recordToolResult: (
                _parts: Part[],
                { callId }: { callId: string },
              ) => recorded.push(callId),
            }),
          } as unknown as Config,
          deferRecording: true,
        },
      ),
    );
    expect(result).toMatchObject({ reason: 'completed', rounds: 3 });
    expect(recorded).toEqual(['c1', 'c2']);
  });

  it('runs on a round source and counts no calls toward a client', async () => {
    const toolCall = {
      type: LlmEventType.ToolCallRequest,
      value: call('c1'),
    } as ServerLlmStreamEvent;
    const rounds = [[toolCall], [content]];
    let index = 0;
    const sent: unknown[] = [];
    const client: ModelRoundSource = {
      async *sendRound(round) {
        sent.push(round.parts);
        for (const event of rounds[index++] ?? []) yield event;
        return undefined;
      },
    };
    const { host, log } = makeHost();
    const result = await runAgentLoop(
      options([], host, {
        client,
        executor: {
          run: async (requests, _signal, hooks) =>
            requests.map((request) => {
              hooks.beforeLaunch(request, []);
              return {
                request,
                response: response(request),
                status: 'success' as const,
              };
            }),
        },
      }),
    );
    expect(result).toEqual({ reason: 'completed', rounds: 2 });
    expect(log).toEqual([
      ...ONE_TOOL_ROUND,
      'start:1:p0',
      'model:content:0',
      'end:1',
    ]);
    expect(sent).toEqual(['hi', [ok('c1')]]);
  });

  it('publishes the declared event sequence for a no-tool round', async () => {
    const spy = vi.spyOn(LoopEventBus.prototype, 'publish');
    try {
      await runAgentLoop(options([[content]], makeHost().host));
      expect(spy.mock.calls.map((call) => call[0].type)).toEqual([
        'loop.started',
        'llm.request',
        'llm.settled',
        'loop.finished',
      ]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('runAgentLoop default executor wiring', () => {
  it('forwards scheduler options and runtimeView to the default executor', async () => {
    const scheduler = { onAllToolCallsComplete: vi.fn() };
    const runtimeView = {
      contentGenerator: {},
      contentGeneratorConfig: {},
    } as unknown as RuntimeContentGeneratorView;
    const spy = vi
      .spyOn(agentLoop, 'createSchedulerExecutor')
      .mockReturnValue(makeExecutor());
    try {
      await runAgentLoop({
        ...options([[content]], makeHost().host),
        executor: undefined,
        scheduler,
        runtimeView,
      });
      expect(spy).toHaveBeenCalledWith(config, scheduler, runtimeView);
    } finally {
      spy.mockRestore();
    }
  });

  it('does not create a default executor when one is injected', async () => {
    const spy = vi.spyOn(agentLoop, 'createSchedulerExecutor');
    try {
      await runAgentLoop(options([[content]], makeHost().host));
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('runAgentLoop on the event bus when its signal aborts', () => {
  const toolCall = {
    type: LlmEventType.ToolCallRequest,
    value: call('c1'),
  } as ServerLlmStreamEvent;

  /** An executor whose batch settles only when `settle` is called. */
  function heldExecutor() {
    let settle!: () => void;
    let start!: () => void;
    const started = new Promise<void>((resolve) => (start = resolve));
    const executor: AgentLoopToolExecutor = {
      run: (requests, _signal, hooks) => {
        start();
        return new Promise((done) => {
          settle = () =>
            done(
              requests.map((request) => {
                hooks.beforeLaunch(request, []);
                return {
                  request,
                  response: response(request),
                  status: 'success' as const,
                };
              }),
            );
        });
      },
    };
    return { executor, started, settle: () => settle() };
  }

  it('publishes loop.cancelled and keeps the results of the batch it cut off', async () => {
    const publish = vi.spyOn(LoopEventBus.prototype, 'publish');
    try {
      const abort = new AbortController();
      const held = heldExecutor();
      const { host, log } = makeHost();
      const running = runAgentLoop(
        options([[toolCall], [content]], host, {
          signal: abort.signal,
          executor: held.executor,
          keepCancelledResults: true,
        }),
      );
      await held.started;
      abort.abort();
      held.settle();
      expect(await running).toEqual({
        reason: 'cancelled',
        rounds: 1,
        turn: {},
        ...C1_RESULTS,
      });
      expect(log).toEqual(ONE_TOOL_ROUND);
      expect(
        publish.mock.calls.filter(([event]) => event.type === 'loop.cancelled'),
      ).toHaveLength(1);
    } finally {
      publish.mockRestore();
    }
  });

  it('removes its abort listener and clears its cap when the run settles', async () => {
    vi.useFakeTimers();
    try {
      const abort = new AbortController();
      const added = vi.spyOn(abort.signal, 'addEventListener');
      const removed = vi.spyOn(abort.signal, 'removeEventListener');
      const held = heldExecutor();
      const running = runAgentLoop(
        options([[toolCall], [content]], makeHost().host, {
          signal: abort.signal,
          executor: held.executor,
          keepCancelledResults: true,
        }),
      );
      await held.started;
      abort.abort();
      // The cancellation reaches Conversation before the batch settles.
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
      held.settle();
      expect((await running).reason).toBe('cancelled');
      const listener = added.mock.calls.find(([type]) => type === 'abort')?.[1];
      expect(listener).toBeDefined();
      expect(removed).toHaveBeenCalledWith('abort', listener);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears its cap when a host callback rejects the cancelled run', async () => {
    vi.useFakeTimers();
    try {
      const abort = new AbortController();
      const held = heldExecutor();
      const running = runAgentLoop(
        options(
          [[toolCall], [content]],
          {
            onToolResult: () => {
              throw new Error('host failed');
            },
          },
          {
            signal: abort.signal,
            executor: held.executor,
            keepCancelledResults: true,
          },
        ),
      );
      await held.started;
      abort.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
      held.settle();
      await expect(running).rejects.toThrow('host failed');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])(
    'bounds host cleanup once required tool settlement is done (pending at cap: %s)',
    async (pendingAtCap) => {
      vi.useFakeTimers();
      const held = heldExecutor();
      let toolSettled!: () => void;
      const pending = new Promise<void>((resolve) => (toolSettled = resolve));
      const abort = new AbortController();
      const running = runAgentLoop({
        ...options([[toolCall]], makeHost().host, {
          signal: abort.signal,
          executor: held.executor,
          keepCancelledResults: true,
        }),
        getPendingToolSettlement: () => (pendingAtCap ? pending : undefined),
      });
      try {
        const settled = vi.fn();
        void running.then(settled);
        await held.started;
        abort.abort();
        await vi.advanceTimersByTimeAsync(CANCEL_SETTLEMENT_CAP_MS + 1);
        if (pendingAtCap) {
          expect(settled).not.toHaveBeenCalled();
          toolSettled();
        }
        await vi.advanceTimersByTimeAsync(0);
        expect(settled).toHaveBeenCalledWith(
          expect.objectContaining({ reason: 'cancelled' }),
        );
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        held.settle();
        await running;
        vi.useRealTimers();
      }
    },
  );

  it.each([
    ['default', {}],
    ['runtime settlement', { getPendingToolSettlement: () => undefined }],
    ['tool batch settlement', { waitForCancelledToolBatch: true }],
  ] as const)(
    'bounds cancellation while onRoundEnd is waiting (%s)',
    async (_mode, settlementOptions) => {
      vi.useFakeTimers();
      try {
        const abort = new AbortController();
        let enterRoundEnd!: () => void;
        const roundEnded = new Promise<void>(
          (resolve) => (enterRoundEnd = resolve),
        );
        let release!: () => void;
        const waiting = new Promise<void>((resolve) => (release = resolve));
        const executor = { run: vi.fn(makeExecutor().run) };
        const running = runAgentLoop({
          ...options(
            [[toolCall]],
            {
              onRoundEnd: () => {
                enterRoundEnd();
                return waiting;
              },
            },
            { signal: abort.signal, executor },
          ),
          ...settlementOptions,
        });
        await roundEnded;
        abort.abort();
        const settled = vi.fn();
        void running.then(settled);
        await vi.advanceTimersByTimeAsync(CANCEL_SETTLEMENT_CAP_MS - 1);
        expect(settled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toHaveBeenCalledWith({
          reason: 'cancelled',
          rounds: 1,
          turn: {},
        });
        release();
        await vi.advanceTimersByTimeAsync(0);
        expect(executor.run).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('ends a run whose batch does not settle within the cap, and its host hears nothing after', async () => {
    vi.useFakeTimers();
    try {
      const abort = new AbortController();
      const held = heldExecutor();
      const { host, log } = makeHost();
      let settled: unknown;
      const running = runAgentLoop(
        options([[toolCall], [content]], host, {
          signal: abort.signal,
          executor: held.executor,
          keepCancelledResults: true,
        }),
      ).then((result) => (settled = result));
      await held.started;
      abort.abort();
      await vi.advanceTimersByTimeAsync(CANCEL_SETTLEMENT_CAP_MS - 1);
      expect(settled).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await running;
      // The round's turn, and no results: the batch never settled.
      expect(settled).toEqual({ reason: 'cancelled', rounds: 1, turn: {} });
      const heard = [...log];
      held.settle();
      await vi.advanceTimersByTimeAsync(0);
      expect(log).toEqual(heard);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([true, false])(
    'closes the late model stream (with host: %s)',
    async (withHost) => {
      vi.useFakeTimers();
      try {
        const abort = new AbortController();
        let release!: () => void;
        const progress = { closed: false, pulled: 0 };
        const client = {
          async *sendMessageStream() {
            try {
              yield content;
              await new Promise<void>((resolve) => (release = resolve));
              // A stream that keeps going for as long as it is read.
              for (let i = 0; i < 50; i++) {
                progress.pulled++;
                yield content;
              }
            } finally {
              progress.closed = true;
            }
          },
          getHistoryToolCallFingerprints: () => [],
          recordCompletedToolCall: () => {},
        } as unknown as LlmClient;
        const { host, log } = makeHost();
        const running = runAgentLoop(
          options([], host, {
            client,
            host: withHost ? host : undefined,
            signal: abort.signal,
          }),
        );
        await vi.advanceTimersByTimeAsync(0);
        abort.abort();
        await vi.advanceTimersByTimeAsync(CANCEL_SETTLEMENT_CAP_MS);
        expect(await running).toEqual({ reason: 'cancelled', rounds: 1 });
        const heard = [...log];
        release();
        await vi.advanceTimersByTimeAsync(0);
        expect(log).toEqual(heard);
        // The first event after the close stops the round.
        expect(progress.pulled).toBe(1);
        expect(progress.closed).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('drops late progress and results of tools already launched', async () => {
    vi.useFakeTimers();
    try {
      const abort = new AbortController();
      let start!: () => void;
      const started = new Promise<void>((resolve) => (start = resolve));
      let release!: () => void;
      const waiting = new Promise<void>((resolve) => (release = resolve));
      const onProgress = vi.fn();
      const recordToolResult = vi.fn();
      const client = makeClient([[toolCall]]);
      client.recordCompletedToolCall = vi.fn();
      const nextLaunch = vi.fn();
      const running = runAgentLoop(
        options(
          [],
          { outputHandler: () => onProgress },
          {
            client,
            config: {
              getChatRecordingService: () => ({ recordToolResult }),
            } as unknown as Config,
            signal: abort.signal,
            keepCancelledResults: true,
            executor: {
              run: async ([request], _signal, hooks) => {
                expect(hooks.beforeLaunch(request, [])).toBe(true);
                hooks.output(request.callId, 'live');
                start();
                await waiting;
                nextLaunch(hooks.beforeLaunch(request, []));
                hooks.output(request.callId, 'late');
                return [
                  { request, response: response(request), status: 'success' },
                ];
              },
            },
          },
        ),
      );
      await started;
      abort.abort();
      await vi.advanceTimersByTimeAsync(CANCEL_SETTLEMENT_CAP_MS);
      expect((await running).reason).toBe('cancelled');
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(nextLaunch).toHaveBeenCalledWith(false);
      expect(onProgress.mock.calls).toEqual([['c1', 'live']]);
      expect(client.recordCompletedToolCall).not.toHaveBeenCalled();
      expect(recordToolResult).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('accepts a frozen host and preserves its receiver', async () => {
    const onModelEvent = vi.fn(function (this: AgentLoopHost) {
      expect(this).toBe(host);
    });
    const host = Object.freeze({ onModelEvent });
    const result = await runAgentLoop(options([[content]], host));
    expect(result.reason).toBe('completed');
    expect(onModelEvent).toHaveBeenCalledOnce();
  });
});
