/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { AgentCore } from './agent-core.js';
import {
  AgentEventEmitter,
  AgentEventType,
  type AgentUsageEvent,
} from './agent-events.js';
import { AgentTerminateMode } from './agent-types.js';
import { ApprovalMode } from '../../config/config.js';
import type { LlmChat } from '../../core/llm-chat.js';
import { Kind } from '../../tools/tools.js';
import { makeFakeConfig } from '../../test-utils/config.js';
import { MockTool } from '../../test-utils/mock-tool.js';
import { modelChunk } from '../../test-utils/model-fixtures.js';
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

/** Synchronous listeners on the round's events, and the tools it may call. */
interface RoundHooks {
  onUsage?: (event: AgentUsageEvent) => void;
  onRoundText?: () => void;
  onStreamText?: () => void;
  onRoundStart?: () => void;
  tools?: MockTool[];
}

async function runWithTimeLimit(
  chat: LlmChat,
  maxTimeMinutes: number,
  {
    onUsage,
    onRoundText,
    onStreamText,
    onRoundStart,
    tools = [],
  }: RoundHooks = {},
) {
  const config = makeFakeConfig({ approvalMode: ApprovalMode.YOLO });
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
  emitter.on(AgentEventType.STREAM_TEXT, () => {
    onStreamText?.();
  });
  emitter.on(AgentEventType.ROUND_START, () => {
    onRoundStart?.();
  });

  const run = core.runReasoningLoop(
    chat,
    [{ role: 'user', parts: [{ text: 'Summarize.' }] }],
    tools.length > 0 ? await core.prepareTools() : [],
    new AbortController(),
    { maxTurns: 5, maxTimeMinutes },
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
      // The call arrives 10 ms before the limit; a listener on the round's
      // text event moves the clock 11 ms further.
      const { result } = await runWithTimeLimit(chat, 1, {
        onRoundText: () => vi.setSystemTime(Date.now() + 11),
        tools: [
          new MockTool({
            name: 'note',
            kind: Kind.Read,
            execute: async () => {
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
});
