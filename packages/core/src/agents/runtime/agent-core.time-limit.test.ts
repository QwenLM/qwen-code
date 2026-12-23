/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { AgentCore } from './agent-core.js';
import { AgentEventEmitter, AgentEventType } from './agent-events.js';
import { AgentTerminateMode } from './agent-types.js';
import { ApprovalMode } from '../../config/config.js';
import type { LlmChat } from '../../core/llm-chat.js';
import { ToolRegistry } from '../../tools/tool-registry.js';
import { makeFakeConfig } from '../../test-utils/config.js';
import { streamOf } from '../../test-utils/model-fixtures.js';

// A round that is still streaming when the agent's time limit passes ends the
// run with TIMEOUT. The provider answers that round and reports its usage:
// the request was made, so it is counted like any other.
describe('AgentCore usage of a round that outlived the time limit', () => {
  /** A final answer with its usage, delivered `afterMs` after the request. */
  function chatAnswering(afterMs: number) {
    return {
      sendMessageStream: async () => {
        await new Promise((resolve) => setTimeout(resolve, afterMs));
        return streamOf({
          type: 'chunk',
          value: {
            candidates: [
              {
                content: { parts: [{ text: 'Done.' }] },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: {
              promptTokenCount: 100,
              candidatesTokenCount: 50,
              totalTokenCount: 150,
            },
          },
        });
      },
      getHistoryToolCallFingerprints: () => [],
      addHistory: vi.fn(),
    } as unknown as LlmChat;
  }

  async function runWithTimeLimit(chat: LlmChat, maxTimeMinutes: number) {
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
    const usageRounds: number[] = [];
    emitter.on(AgentEventType.USAGE_METADATA, (event) => {
      usageRounds.push(event.round);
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
    return { core, usageRounds, result };
  }

  it('records the usage of the round that crossed the limit', async () => {
    vi.useFakeTimers();
    try {
      // The model answers after the agent's time limit has passed.
      const { core, usageRounds, result } = await runWithTimeLimit(
        chatAnswering(2 * 60_000),
        1,
      );

      expect(result.terminateMode).toBe(AgentTerminateMode.TIMEOUT);
      expect(core.getExecutionSummary()).toMatchObject({
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
      });
      expect(usageRounds).toEqual([1]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('records the same usage once when the round ends inside the limit', async () => {
    vi.useFakeTimers();
    try {
      const { core, usageRounds, result } = await runWithTimeLimit(
        chatAnswering(0),
        60,
      );

      expect(result.terminateMode).toBeNull();
      expect(core.getExecutionSummary()).toMatchObject({
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
      });
      expect(usageRounds).toEqual([1]);
    } finally {
      vi.useRealTimers();
    }
  });
});
