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

// A round that is still streaming when the agent's time limit passes ends the
// run with TIMEOUT. The provider answers that round and reports its usage:
// the request was made, so it is counted like any other.
describe('AgentCore usage of a round that outlived the time limit', () => {
  /**
   * A final answer whose text arrives `textMs` after the request and whose
   * usage `usageMs` after the request, in a chunk of its own.
   */
  function chatAnswering(textMs: number, usageMs: number) {
    return {
      sendMessageStream: async () =>
        (async function* () {
          await new Promise((resolve) => setTimeout(resolve, textMs));
          yield {
            type: 'chunk',
            value: modelChunk([{ text: 'Done.' }], 'STOP'),
          };
          await new Promise((resolve) => setTimeout(resolve, usageMs - textMs));
          yield { type: 'chunk', value: modelChunk([], undefined, USAGE) };
        })(),
      getHistoryToolCallFingerprints: () => [],
      addHistory: vi.fn(),
    } as unknown as LlmChat;
  }

  async function runWithTimeLimit(
    chat: LlmChat,
    maxTimeMinutes: number,
    onUsage: (event: AgentUsageEvent) => void = () => {},
    onRoundText: () => void = () => {},
  ) {
    const config = makeFakeConfig({ approvalMode: ApprovalMode.YOLO });
    const registry = new ToolRegistry(config);
    vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
    const emitter = new AgentEventEmitter();
    const core = new AgentCore(
      'probe',
      config,
      { systemPrompt: 'test' },
      { model: 'test-model' },
      {},
      { tools: [] },
      emitter,
    );
    const usageEvents: AgentUsageEvent[] = [];
    emitter.on(AgentEventType.USAGE_METADATA, (event) => {
      usageEvents.push(event);
      onUsage(event);
    });
    emitter.on(AgentEventType.ROUND_TEXT, () => {
      onRoundText();
    });

    const run = core.runReasoningLoop(
      chat,
      [{ role: 'user', parts: [{ text: 'Summarize.' }] }],
      [],
      new AbortController(),
      { maxTurns: 5, maxTimeMinutes },
    );
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    const result = await run;
    return { core, usageEvents, result };
  }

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
        () => vi.setSystemTime(Date.now() + 2),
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
        () => {},
        () => vi.setSystemTime(Date.now() + 2),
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
});

// A tool-calling round that arrived in time is accepted like any other: its
// tool batch runs, and the check before the next round is what ends the run.
describe('AgentCore time limit of a tool-calling round', () => {
  it('runs the tool batch of a round that arrived in time, then ends with TIMEOUT', async () => {
    vi.useFakeTimers();
    try {
      const config = makeFakeConfig({ approvalMode: ApprovalMode.YOLO });
      const registry = new ToolRegistry(config);
      vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
      const order: string[] = [];
      registry.registerTool(
        new MockTool({
          name: 'note',
          kind: Kind.Read,
          execute: async () => {
            order.push('tool');
            return { llmContent: 'noted', returnDisplay: 'noted' };
          },
        }),
      );
      const emitter = new AgentEventEmitter();
      const core = new AgentCore(
        'probe',
        config,
        { systemPrompt: 'test' },
        { model: 'test-model' },
        {},
        { tools: ['note'] },
        emitter,
      );
      // The call arrives 10 ms before the limit; a listener on the round's
      // text event moves the clock 11 ms further.
      emitter.on(AgentEventType.ROUND_TEXT, () =>
        vi.setSystemTime(Date.now() + 11),
      );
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

      const run = core.runReasoningLoop(
        chat,
        [{ role: 'user', parts: [{ text: 'Take a note.' }] }],
        await core.prepareTools(),
        new AbortController(),
        { maxTurns: 5, maxTimeMinutes: 1 },
      );
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      const result = await run;

      expect(order).toEqual(['model', 'tool']);
      expect(result.terminateMode).toBe(AgentTerminateMode.TIMEOUT);
    } finally {
      vi.useRealTimers();
    }
  });
});
