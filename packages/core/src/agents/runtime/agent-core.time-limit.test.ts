/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { AgentCore, type ReasoningLoopOptions } from './agent-core.js';
import {
  AgentEventEmitter,
  AgentEventType,
  type AgentApprovalRequestEvent,
  type AgentStreamTextEvent,
  type AgentUsageEvent,
} from './agent-events.js';
import { AgentTerminateMode } from './agent-types.js';
import { ApprovalMode } from '../../config/config.js';
import type { LlmChat } from '../../core/llm-chat.js';
import { Kind, ToolConfirmationOutcome } from '../../tools/tools.js';
import { makeFakeConfig } from '../../test-utils/config.js';
import {
  MockTool,
  MOCK_TOOL_GET_CONFIRMATION_DETAILS,
  MOCK_TOOL_GET_DEFAULT_PERMISSION,
} from '../../test-utils/mock-tool.js';
import { modelChunk } from '../../test-utils/model-fixtures.js';
import { beginRetryWait } from '../../utils/retry-wait.js';
import { ToolRegistry } from '../../tools/tool-registry.js';

const USAGE = {
  promptTokenCount: 100,
  candidatesTokenCount: 50,
  totalTokenCount: 150,
};

/**
 * A final answer whose text arrives `textMs` after the request and whose
 * usage `usageMs` after the request: one chunk when both land together,
 * the usage in a chunk of its own otherwise.
 */
function chatAnswering(textMs: number, usageMs: number) {
  return {
    sendMessageStream: async () =>
      (async function* () {
        await new Promise((resolve) => setTimeout(resolve, textMs));
        yield {
          type: 'chunk',
          value: modelChunk(
            [{ text: 'Done.' }],
            'STOP',
            usageMs === textMs ? USAGE : undefined,
          ),
        };
        if (usageMs !== textMs) {
          await new Promise((resolve) => setTimeout(resolve, usageMs - textMs));
          yield { type: 'chunk', value: modelChunk([], undefined, USAGE) };
        }
      })(),
    getHistoryToolCallFingerprints: () => [],
    addHistory: vi.fn(),
  } as unknown as LlmChat;
}

/**
 * A round whose first attempt is given up after one chunk `firstMs` after the
 * request, and whose retry waits as long as a retry layer's backoff — which
 * it announces — before answering with the usage `finalMs` after it.
 */
function chatRetrying(firstMs: number, finalMs: number) {
  return {
    sendMessageStream: async () =>
      (async function* () {
        await new Promise((resolve) => setTimeout(resolve, firstMs));
        yield {
          type: 'chunk',
          value: modelChunk([{ text: 'Lost.' }], 'STOP'),
        };
        yield { type: 'retry' };
        const delayMs = finalMs - firstMs;
        const endWait = beginRetryWait(delayMs);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        endWait();
        yield {
          type: 'chunk',
          value: modelChunk([{ text: 'Done.' }], 'STOP', USAGE),
        };
      })(),
    getHistoryToolCallFingerprints: () => [],
    addHistory: vi.fn(),
  } as unknown as LlmChat;
}

/**
 * A final answer in two text chunks, the second `gapMs` behind the first,
 * with the usage in a chunk of its own right after it.
 */
function chatAnsweringInParts(firstMs: number, gapMs: number) {
  return {
    sendMessageStream: async () =>
      (async function* () {
        await new Promise((resolve) => setTimeout(resolve, firstMs));
        yield {
          type: 'chunk',
          value: modelChunk([{ text: 'First.' }], undefined),
        };
        await new Promise((resolve) => setTimeout(resolve, gapMs));
        yield {
          type: 'chunk',
          value: modelChunk([{ text: 'Done.' }], 'STOP'),
        };
        await new Promise((resolve) => setTimeout(resolve, 0));
        yield { type: 'chunk', value: modelChunk([], undefined, USAGE) };
      })(),
    getHistoryToolCallFingerprints: () => [],
    addHistory: vi.fn(),
  } as unknown as LlmChat;
}

/**
 * A run of two rounds: the first asks for a tool call `firstMs` after its
 * request, the second answers with the usage `secondMs` after its own.
 */
function chatCallingThenAnswering(firstMs: number, secondMs: number) {
  let round = 0;
  return {
    sendMessageStream: async () =>
      (async function* () {
        round += 1;
        if (round === 1) {
          await new Promise((resolve) => setTimeout(resolve, firstMs));
          const call = { id: 'call-1', name: 'note', args: {} };
          // The usage rides with the call, so the round's text event fires.
          yield {
            type: 'chunk',
            value: {
              ...modelChunk([{ functionCall: call }], 'STOP', USAGE),
              functionCalls: [call],
            },
          };
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, secondMs));
        yield {
          type: 'chunk',
          value: modelChunk([{ text: 'Done.' }], 'STOP', USAGE),
        };
      })(),
    getHistoryToolCallFingerprints: () => [],
    addHistory: vi.fn(),
  } as unknown as LlmChat;
}

/**
 * A run of two rounds: the first is given up after one chunk `firstMs` after
 * its request, waits as long as a retry layer's backoff — which it announces —
 * and then asks for a tool call `callMs` after the request, with the usage;
 * the second answers `secondMs` after its own.
 */
function chatRetryingCallThenAnswering(
  firstMs: number,
  callMs: number,
  secondMs: number,
) {
  let round = 0;
  return {
    sendMessageStream: async () =>
      (async function* () {
        round += 1;
        if (round === 1) {
          await new Promise((resolve) => setTimeout(resolve, firstMs));
          yield {
            type: 'chunk',
            value: modelChunk([{ text: 'Lost.' }], 'STOP'),
          };
          yield { type: 'retry' };
          const delayMs = callMs - firstMs;
          const endWait = beginRetryWait(delayMs);
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          endWait();
          const call = { id: 'call-1', name: 'note', args: {} };
          yield {
            type: 'chunk',
            value: {
              ...modelChunk([{ functionCall: call }], 'STOP', USAGE),
              functionCalls: [call],
            },
          };
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, secondMs));
        yield {
          type: 'chunk',
          value: modelChunk([{ text: 'Done.' }], 'STOP', USAGE),
        };
      })(),
    getHistoryToolCallFingerprints: () => [],
    addHistory: vi.fn(),
  } as unknown as LlmChat;
}

/** Synchronous listeners on the run's events, its tools, and its options. */
interface RoundHooks {
  onUsage?: (event: AgentUsageEvent) => void;
  onRoundText?: () => void;
  onStreamText?: (event: AgentStreamTextEvent) => void;
  onRoundStart?: () => void;
  onRetryWait?: () => void;
  onRoundEnd?: () => void;
  onToolCall?: () => void;
  onToolResult?: () => void;
  onExternalMessage?: () => void;
  onWaitingApproval?: (event: AgentApprovalRequestEvent) => void;
  tools?: MockTool[];
  approvalMode?: ApprovalMode;
  interactive?: boolean;
  loopOptions?: Partial<ReasoningLoopOptions>;
}

async function runWithTimeLimit(
  chat: LlmChat,
  maxTimeMinutes: number,
  {
    onUsage,
    onRoundText,
    onStreamText,
    onRoundStart,
    onRetryWait,
    onRoundEnd,
    onToolCall,
    onToolResult,
    onExternalMessage,
    onWaitingApproval,
    tools = [],
    approvalMode = ApprovalMode.YOLO,
    interactive = false,
    loopOptions = {},
  }: RoundHooks = {},
) {
  const config = makeFakeConfig({ approvalMode });
  // Only an interactive run is asked to confirm a tool that needs it.
  if (interactive) vi.spyOn(config, 'isInteractive').mockReturnValue(true);
  const registry = new ToolRegistry(config);
  vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
  for (const tool of tools) registry.registerTool(tool);
  const emitter = new AgentEventEmitter();
  const core = new AgentCore(
    'probe',
    config,
    { systemPrompt: 'test' },
    { model: 'test-model' },
    {},
    { tools: tools.map((tool) => tool.name) },
    emitter,
  );
  const usageEvents: AgentUsageEvent[] = [];
  emitter.on(AgentEventType.USAGE_METADATA, (event) => {
    usageEvents.push(event);
    onUsage?.(event);
  });
  emitter.on(AgentEventType.ROUND_TEXT, () => {
    onRoundText?.();
  });
  emitter.on(AgentEventType.STREAM_TEXT, (event) => {
    onStreamText?.(event);
  });
  emitter.on(AgentEventType.ROUND_START, () => {
    onRoundStart?.();
  });
  emitter.on(AgentEventType.RETRY_WAIT, () => {
    onRetryWait?.();
  });
  emitter.on(AgentEventType.ROUND_END, () => {
    onRoundEnd?.();
  });
  emitter.on(AgentEventType.TOOL_CALL, () => {
    onToolCall?.();
  });
  emitter.on(AgentEventType.TOOL_RESULT, () => {
    onToolResult?.();
  });
  emitter.on(AgentEventType.EXTERNAL_MESSAGE, () => {
    onExternalMessage?.();
  });
  emitter.on(AgentEventType.TOOL_WAITING_APPROVAL, (event) => {
    onWaitingApproval?.(event);
  });

  const run = core.runReasoningLoop(
    chat,
    [{ role: 'user', parts: [{ text: 'Summarize.' }] }],
    tools.length > 0 ? await core.prepareTools() : [],
    new AbortController(),
    { maxTurns: 5, maxTimeMinutes, ...loopOptions },
  );
  await vi.advanceTimersByTimeAsync(2 * 60_000);
  const result = await run;
  return { core, usageEvents, result };
}

// A round that is still streaming when the agent's time limit passes ends the
// run with TIMEOUT. The provider answers that round and reports its usage:
// the request was made, so it is counted like any other.
describe('AgentCore usage of a round that outlived the time limit', () => {
  it('records the usage of the round that crossed the limit', async () => {
    vi.useFakeTimers();
    try {
      // The text arrives inside the limit; its usage only after it has
      // passed.
      const { core, usageEvents, result } = await runWithTimeLimit(
        chatAnswering(30_000, 90_000),
        1,
      );

      expect(result.terminateMode).toBe(AgentTerminateMode.TIMEOUT);
      expect(core.getExecutionSummary()).toMatchObject({
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
      });
      expect(core.lastPromptTokenCount).toBe(100);
      expect(usageEvents).toHaveLength(1);
      expect(usageEvents[0]).toMatchObject({ round: 1, usage: USAGE });
    } finally {
      vi.useRealTimers();
    }
  });

  it('records the same usage once when the round ends inside the limit', async () => {
    vi.useFakeTimers();
    try {
      const { core, usageEvents, result } = await runWithTimeLimit(
        chatAnswering(0, 1_000),
        60,
      );

      expect(result.terminateMode).toBeNull();
      expect(core.getExecutionSummary()).toMatchObject({
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
      });
      expect(core.lastPromptTokenCount).toBe(100);
      expect(usageEvents).toHaveLength(1);
      expect(usageEvents[0]).toMatchObject({ round: 1, usage: USAGE });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps an answer that arrived in time accepted when a usage listener moves the clock past the limit', async () => {
    vi.useFakeTimers();
    try {
      // The answer's text arrives 10 ms before the limit and its usage 1 ms
      // before it; a usage listener — they run synchronously — moves the
      // clock 2 ms further.
      const { core, usageEvents, result } = await runWithTimeLimit(
        chatAnswering(59_990, 59_999),
        1,
        { onUsage: () => vi.setSystemTime(Date.now() + 2) },
      );

      expect(result.terminateMode).toBeNull();
      expect(result.text).toBe('Done.');
      expect(core.getExecutionSummary()).toMatchObject({
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
      });
      expect(usageEvents).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps an answer that arrived in time accepted when a round-text listener moves the clock past the limit', async () => {
    vi.useFakeTimers();
    try {
      // Same timing; this time a listener on the round's text, which is
      // emitted before the usage and also runs synchronously, moves the
      // clock.
      const { core, usageEvents, result } = await runWithTimeLimit(
        chatAnswering(59_990, 59_999),
        1,
        { onRoundText: () => vi.setSystemTime(Date.now() + 2) },
      );

      expect(result.terminateMode).toBeNull();
      expect(result.text).toBe('Done.');
      expect(core.getExecutionSummary()).toMatchObject({
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
      });
      expect(usageEvents).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps an answer that arrived in time accepted when a stream listener moves the clock past the limit', async () => {
    vi.useFakeTimers();
    try {
      // One chunk carries the answer and its usage 1 ms before the limit; a
      // listener on the stream's text, which runs before the round is
      // finished, moves the clock 2 ms further.
      const { core, usageEvents, result } = await runWithTimeLimit(
        chatAnswering(59_999, 59_999),
        1,
        { onStreamText: () => vi.setSystemTime(Date.now() + 2) },
      );

      expect(result.terminateMode).toBeNull();
      expect(result.text).toBe('Done.');
      expect(core.getExecutionSummary()).toMatchObject({
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
      });
      expect(usageEvents).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps an answer that arrived in time accepted when a stream listener delays a later chunk', async () => {
    vi.useFakeTimers();
    try {
      // The text arrives 10 ms before the limit and its usage in a chunk of
      // its own 9 ms later. The stream listener takes 2 ms of the clock, so
      // the second chunk is read 1 ms past the limit: that is the listener's
      // doing, not the provider's.
      const { core, usageEvents, result } = await runWithTimeLimit(
        chatAnswering(59_990, 59_999),
        1,
        { onStreamText: () => vi.setSystemTime(Date.now() + 2) },
      );

      expect(result.terminateMode).toBeNull();
      expect(result.text).toBe('Done.');
      expect(core.getExecutionSummary()).toMatchObject({
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
      });
      expect(usageEvents).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps an answer that arrived in time accepted when a round-start listener delays its chunk', async () => {
    vi.useFakeTimers();
    try {
      // The round-start listener takes 2 ms of the clock before the single
      // chunk, which lands 1 ms before the limit, is read.
      const { result } = await runWithTimeLimit(
        chatAnswering(59_999, 59_999),
        1,
        {
          onRoundStart: () => vi.setSystemTime(Date.now() + 2),
        },
      );

      expect(result.terminateMode).toBeNull();
      expect(result.text).toBe('Done.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('still ends with TIMEOUT when a later chunk lands past the limit behind a stream listener', async () => {
    vi.useFakeTimers();
    try {
      // The same listener, but the usage truly arrives 10 s past the limit:
      // taking the listener's time off does not reach that far.
      const { result } = await runWithTimeLimit(
        chatAnswering(59_990, 70_000),
        1,
        { onStreamText: () => vi.setSystemTime(Date.now() + 2) },
      );

      expect(result.terminateMode).toBe(AgentTerminateMode.TIMEOUT);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends with TIMEOUT for a round that lands exactly on the limit', async () => {
    vi.useFakeTimers();
    try {
      // The limit is inclusive: a round whose last chunk lands on it has used
      // all of its time.
      const { result } = await runWithTimeLimit(
        chatAnswering(60_000, 60_000),
        1,
      );

      expect(result.terminateMode).toBe(AgentTerminateMode.TIMEOUT);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the listener time a given-up attempt spent off the retried attempt's arrival", async () => {
    vi.useFakeTimers();
    try {
      // The first attempt's chunk lands 30 s in and its stream listener takes
      // 2 ms of the clock; the attempt is then retried. The retry's answer
      // lands 1 ms before the limit in the provider's time and is read 1 ms
      // past it: the clock the listener used did not come back.
      const { result, usageEvents } = await runWithTimeLimit(
        chatRetrying(30_000, 59_999),
        1,
        { onStreamText: () => vi.setSystemTime(Date.now() + 2) },
      );

      expect(result.terminateMode).toBeNull();
      expect(result.text).toBe('Done.');
      expect(usageEvents).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the time a retry-wait listener took off the retried attempt's arrival", async () => {
    vi.useFakeTimers();
    try {
      // The first attempt's chunk lands 30 s in and is given up. The retry
      // wait it announces has a listener that takes 2 ms of the clock when
      // the wait starts and 2 ms more when it ends, and the retry's answer,
      // 1 ms before the limit in the provider's time, is read 3 ms past it:
      // the wait's listener was no more the model's than a stream one is.
      const { result, usageEvents } = await runWithTimeLimit(
        chatRetrying(30_000, 59_999),
        1,
        { onRetryWait: () => vi.setSystemTime(Date.now() + 2) },
      );

      expect(result.terminateMode).toBeNull();
      expect(result.text).toBe('Done.');
      expect(usageEvents).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('still ends with TIMEOUT for a retried answer that lands on the limit behind a retry-wait listener', async () => {
    vi.useFakeTimers();
    try {
      // The same listener, but the wait is 1 ms longer: the retry's answer
      // truly lands on the limit. Only the listener's time comes off — the
      // backoff sleep is the model's time as much as the request is.
      const { result } = await runWithTimeLimit(
        chatRetrying(30_000, 60_000),
        1,
        {
          onRetryWait: () => vi.setSystemTime(Date.now() + 2),
        },
      );

      expect(result.terminateMode).toBe(AgentTerminateMode.TIMEOUT);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the listener time of every earlier chunk, not only the last one', async () => {
    vi.useFakeTimers();
    try {
      // Two text chunks, each with a listener that takes some of the clock:
      // 2 ms after the first, 3 ms after the second, which is read on the
      // limit. The usage chunk behind them is read 3 ms past it; with only
      // the second listener's time taken off it sits on the limit, which
      // ends the run, so the first listener's time has to come off too.
      const { result } = await runWithTimeLimit(
        chatAnsweringInParts(59_990, 8),
        1,
        {
          onStreamText: (event) => {
            if (event.text === 'First.') vi.setSystemTime(Date.now() + 2);
            if (event.text === 'Done.') vi.setSystemTime(Date.now() + 3);
          },
        },
      );

      expect(result.terminateMode).toBeNull();
      expect(result.text).toBe('First.Done.');
    } finally {
      vi.useRealTimers();
    }
  });
});

// A tool-calling round that arrived in time is accepted like any other: its
// tool batch runs, and the check before the next round is what ends the run.
describe('AgentCore time limit of a tool-calling round', () => {
  it('runs the tool batch of a round that arrived in time, then ends with TIMEOUT', async () => {
    vi.useFakeTimers();
    try {
      const order: string[] = [];
      const chat = {
        sendMessageStream: async () =>
          (async function* () {
            await new Promise((resolve) => setTimeout(resolve, 59_990));
            order.push('model');
            const call = { id: 'call-1', name: 'note', args: {} };
            yield {
              type: 'chunk',
              value: {
                ...modelChunk([{ functionCall: call }], 'STOP', USAGE),
                functionCalls: [call],
              },
            };
          })(),
        getHistoryToolCallFingerprints: () => [],
        addHistory: vi.fn(),
      } as unknown as LlmChat;
      // The call arrives 10 ms before the limit, and the tool itself runs
      // 20 ms past it: the batch's time is the run's, so the check before
      // the next round ends the run there.
      const { result } = await runWithTimeLimit(chat, 1, {
        tools: [
          new MockTool({
            name: 'note',
            kind: Kind.Read,
            execute: async () => {
              vi.setSystemTime(Date.now() + 20);
              order.push('tool');
              return { llmContent: 'noted', returnDisplay: 'noted' };
            },
          }),
        ],
      });

      expect(order).toEqual(['model', 'tool']);
      expect(result.terminateMode).toBe(AgentTerminateMode.TIMEOUT);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the listener time an earlier round spent off a later round's arrival", async () => {
    vi.useFakeTimers();
    try {
      // The first round's call lands 30 s in and is accepted; its round-text
      // listener then takes 2 ms of the clock. The second round's answer
      // lands 1 ms before the limit in the provider's time and is read 1 ms
      // past it: the clock an earlier round's listener used is gone for good
      // too, and the count belongs to the run, not to the round.
      const { result } = await runWithTimeLimit(
        chatCallingThenAnswering(30_000, 29_999),
        1,
        {
          onRoundText: () => vi.setSystemTime(Date.now() + 2),
          tools: [
            new MockTool({
              name: 'note',
              kind: Kind.Read,
              execute: async () => ({
                llmContent: 'noted',
                returnDisplay: 'noted',
              }),
            }),
          ],
        },
      );

      expect(result.terminateMode).toBeNull();
      expect(result.text).toBe('Done.');
    } finally {
      vi.useRealTimers();
    }
  });

  // The same two rounds with the listener on another event the first
  // round fires after its arrival: each is timed into the run's clock.
  it.each([
    ['a usage listener', 'onUsage'],
    ['a round-end listener', 'onRoundEnd'],
  ] as const)(
    "keeps the listener time an earlier round spent off a later round's arrival with %s",
    async (_name, hook) => {
      vi.useFakeTimers();
      try {
        const { result } = await runWithTimeLimit(
          chatCallingThenAnswering(30_000, 29_999),
          1,
          {
            [hook]: () => vi.setSystemTime(Date.now() + 2),
            tools: [
              new MockTool({
                name: 'note',
                kind: Kind.Read,
                execute: async () => ({
                  llmContent: 'noted',
                  returnDisplay: 'noted',
                }),
              }),
            ],
          },
        );

        expect(result.terminateMode).toBeNull();
        expect(result.text).toBe('Done.');
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

// The count of listener time belongs to the whole run. A listener on any
// event the run emits between two arrivals — a retry wait, a tool call, its
// result, an external message, an approval request — has used the clock no
// less than a stream listener, and every read of the run's time, the check
// before a round and the ones made during a wait included, is taken less all
// of it.
describe('AgentCore listener time of the whole run', () => {
  const noteTool = () =>
    new MockTool({
      name: 'note',
      kind: Kind.Read,
      execute: async () => ({ llmContent: 'noted', returnDisplay: 'noted' }),
    });

  it("keeps the time a retry-wait listener took off a later round's arrival", async () => {
    vi.useFakeTimers();
    try {
      // The first round is given up 10 s in; the retry wait it announces has
      // a listener that takes 2 ms of the clock when the wait starts and 2 ms
      // more when it ends, and the round then asks for a tool call 30 s in.
      // The second round's answer lands 1 ms before the limit in the
      // provider's time and is read 3 ms past it: the wait's listener was an
      // earlier round's.
      const { result } = await runWithTimeLimit(
        chatRetryingCallThenAnswering(10_000, 30_000, 29_999),
        1,
        {
          onRetryWait: () => vi.setSystemTime(Date.now() + 2),
          tools: [noteTool()],
        },
      );

      expect(result.terminateMode).toBeNull();
      expect(result.text).toBe('Done.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not end a retry wait behind its listener when the limit is enforced during waits', async () => {
    vi.useFakeTimers();
    try {
      // The first attempt's chunk lands 10 ms before the limit and is given
      // up; the wait's listener takes 12 ms of the clock as the wait starts.
      // The wait ends and the retry's answer lands 5 ms before the limit in
      // the provider's time: the limit is read during the wait off the same
      // clock the arrival is.
      const { result } = await runWithTimeLimit(
        chatRetrying(59_990, 59_995),
        1,
        {
          onRetryWait: () => vi.setSystemTime(Date.now() + 12),
          loopOptions: { enforceTimeLimitDuringRetryWait: true },
        },
      );

      expect(result.terminateMode).toBeNull();
      expect(result.text).toBe('Done.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('still ends with TIMEOUT when the limit passes during a retry wait behind its listener', async () => {
    vi.useFakeTimers();
    try {
      // The same wait 15 ms longer: the limit passes during it in the
      // provider's time, and the wait is cut there.
      const { result } = await runWithTimeLimit(
        chatRetrying(59_990, 60_010),
        1,
        {
          onRetryWait: () => vi.setSystemTime(Date.now() + 12),
          loopOptions: { enforceTimeLimitDuringRetryWait: true },
        },
      );

      expect(result.terminateMode).toBe(AgentTerminateMode.TIMEOUT);
    } finally {
      vi.useRealTimers();
    }
  });

  // The same two rounds with the listener on another event the first round
  // fires after its arrival, in its batch or right behind it.
  it.each([
    ['a tool-call listener', 'onToolCall'],
    ['a tool-result listener', 'onToolResult'],
    ['an external-message listener', 'onExternalMessage'],
  ] as const)(
    "keeps the listener time an earlier round's batch spent off a later round's arrival with %s",
    async (_name, hook) => {
      vi.useFakeTimers();
      try {
        // The first round's call lands 30 s in and is accepted; a listener
        // takes 2 ms of the clock on the batch's event or on the external
        // message delivered after the batch. The second round's answer lands
        // 1 ms before the limit in the provider's time.
        let delivered = false;
        const { result } = await runWithTimeLimit(
          chatCallingThenAnswering(30_000, 29_999),
          1,
          {
            [hook]: () => vi.setSystemTime(Date.now() + 2),
            tools: [noteTool()],
            loopOptions: {
              getExternalMessages: () => {
                if (delivered) return [];
                delivered = true;
                return ['next'];
              },
            },
          },
        );

        expect(result.terminateMode).toBeNull();
        expect(result.text).toBe('Done.');
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("keeps the time an approval request's listener took off a later round's arrival", async () => {
    vi.useFakeTimers();
    try {
      // The first round's call needs an approval; the request's listener takes
      // 2 ms of the clock and grants it. The second round's answer lands 1 ms
      // before the limit in the provider's time.
      const approvals: string[] = [];
      const { result } = await runWithTimeLimit(
        chatCallingThenAnswering(30_000, 29_999),
        1,
        {
          approvalMode: ApprovalMode.DEFAULT,
          interactive: true,
          onWaitingApproval: (event) => {
            approvals.push(event.callId);
            vi.setSystemTime(Date.now() + 2);
            void event.respond(ToolConfirmationOutcome.ProceedOnce);
          },
          tools: [
            new MockTool({
              name: 'note',
              getDefaultPermission: MOCK_TOOL_GET_DEFAULT_PERMISSION,
              getConfirmationDetails: MOCK_TOOL_GET_CONFIRMATION_DETAILS,
            }),
          ],
        },
      );

      expect(approvals).toHaveLength(1);
      expect(result.terminateMode).toBeNull();
      expect(result.text).toBe('Done.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('still ends with TIMEOUT for a later round that lands past the limit behind an earlier round', async () => {
    vi.useFakeTimers();
    try {
      // The first round's call lands 10 ms before the limit and is accepted;
      // its round-text listener takes 11 ms of the clock. The next round
      // starts all the same, the listener's time not being the run's, and its
      // answer, 20 ms on in the provider's time, lands past the limit.
      const { result } = await runWithTimeLimit(
        chatCallingThenAnswering(59_990, 20),
        1,
        {
          onRoundText: () => vi.setSystemTime(Date.now() + 11),
          tools: [noteTool()],
        },
      );

      expect(result.terminateMode).toBe(AgentTerminateMode.TIMEOUT);
      expect(result.turnsUsed).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not end the run before a round on listener time an earlier round's batch spent", async () => {
    vi.useFakeTimers();
    try {
      // The first round's call lands 1 s before the limit and is accepted;
      // its batch runs, and the result's listener takes 2 s of the clock. The
      // check before the next round asks the same clock the arrival did, so
      // the round starts, and its answer, half a second on in the provider's
      // time, ends the run normally.
      const { result } = await runWithTimeLimit(
        chatCallingThenAnswering(59_000, 500),
        1,
        {
          onToolResult: () => vi.setSystemTime(Date.now() + 2_000),
          tools: [noteTool()],
        },
      );

      expect(result.terminateMode).toBeNull();
      expect(result.text).toBe('Done.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the time a round-end listener took off the wait for an external message', async () => {
    vi.useFakeTimers();
    try {
      // The first round answers 1 s before the limit and the agent waits for
      // an external message; the round-end event before the wait has a
      // listener that takes 2 s of the clock. The message arrives half a
      // second on, in the provider's time, and the next round's answer is
      // the run's: the agent waits once.
      let round = 0;
      let waits = 0;
      const chat = {
        sendMessageStream: async () =>
          (async function* () {
            round += 1;
            await new Promise((resolve) =>
              setTimeout(resolve, round === 1 ? 59_000 : 400),
            );
            yield {
              type: 'chunk',
              value: modelChunk([{ text: 'Done.' }], 'STOP', USAGE),
            };
          })(),
        getHistoryToolCallFingerprints: () => [],
        addHistory: vi.fn(),
      } as unknown as LlmChat;
      const { result } = await runWithTimeLimit(chat, 1, {
        onRoundEnd: () => vi.setSystemTime(Date.now() + 2_000),
        loopOptions: {
          shouldWaitForExternalMessages: () => waits === 0,
          waitForExternalMessages: async () => {
            waits += 1;
            await new Promise((resolve) => setTimeout(resolve, 500));
            return ['next'];
          },
        },
      });

      expect(result.terminateMode).toBeNull();
      expect(result.text).toBe('Done.');
    } finally {
      vi.useRealTimers();
    }
  });
});
