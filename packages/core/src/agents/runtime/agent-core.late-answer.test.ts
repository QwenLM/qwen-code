/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { AgentCore } from './agent-core.js';
import { AgentTerminateMode } from './agent-types.js';
import { ApprovalMode } from '../../config/config.js';
import type { LlmChat } from '../../core/llm-chat.js';
import { Kind } from '../../tools/tools.js';
import { ToolRegistry } from '../../tools/tool-registry.js';
import { makeFakeConfig } from '../../test-utils/config.js';
import { MockTool } from '../../test-utils/mock-tool.js';
import { modelChunk } from '../../test-utils/model-fixtures.js';

// A round that ends after the agent's time limit still hands its answer back
// with the stop — unless it was still asking for tool calls: their batch
// never runs, and text beside calls is a preface, not an answer.
describe('AgentCore text of a round that outlived the time limit', () => {
  /** Runs one round that answers `chunk` two minutes in, past a one-minute limit. */
  async function runPastTheLimit(chunk: object) {
    const execute = vi.fn(async () => ({
      llmContent: 'noted',
      returnDisplay: 'noted',
    }));
    const chat = {
      sendMessageStream: async () =>
        (async function* () {
          await new Promise((resolve) => setTimeout(resolve, 2 * 60_000));
          yield { type: 'chunk', value: chunk };
        })(),
      getHistoryToolCallFingerprints: () => [],
      addHistory: vi.fn(),
    } as unknown as LlmChat;
    const config = makeFakeConfig({ approvalMode: ApprovalMode.YOLO });
    const registry = new ToolRegistry(config);
    vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
    registry.registerTool(
      new MockTool({ name: 'note', kind: Kind.Read, execute }),
    );
    const core = new AgentCore(
      'probe',
      config,
      { systemPrompt: 'test' },
      { model: 'test-model' },
      {},
      { tools: ['note'] },
    );
    const run = core.runReasoningLoop(
      chat,
      [{ role: 'user', parts: [{ text: 'Summarize.' }] }],
      await core.prepareTools(),
      new AbortController(),
      { maxTurns: 5, maxTimeMinutes: 1 },
    );
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    return { result: await run, execute };
  }

  it('returns the answer of a round that was not asking for tool calls', async () => {
    vi.useFakeTimers();
    try {
      const { result, execute } = await runPastTheLimit(
        modelChunk([{ text: 'Done.' }], 'STOP'),
      );

      expect(result.terminateMode).toBe(AgentTerminateMode.TIMEOUT);
      expect(result.text).toBe('Done.');
      expect(execute).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns no text of a round that was still asking for tool calls', async () => {
    vi.useFakeTimers();
    try {
      const call = { id: 'call-1', name: 'note', args: {} };
      const { result, execute } = await runPastTheLimit({
        ...modelChunk([{ text: 'Checking.', functionCall: call }], 'STOP'),
        functionCalls: [call],
      });

      // The batch never runs, so the text beside the calls is a preface.
      expect(result.terminateMode).toBe(AgentTerminateMode.TIMEOUT);
      expect(result.text).toBe('');
      expect(execute).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
