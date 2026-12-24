/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { FinishReason } from '@google/genai';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Config } from '../../config/config.js';
import { StreamEventType, type LlmChat } from '../../core/llm-chat.js';
import { AgentHeadless, ContextState } from './agent-headless.js';
import { AgentTerminateMode } from './agent-types.js';

describe('AgentHeadless finishReason tracking', () => {
  let config: Config;

  beforeEach(async () => {
    vi.clearAllMocks();
    config = new Config({
      cwd: '/tmp',
      targetDir: '/tmp',
      debugMode: false,
      model: 'qwen3.8-flash',
      usageStatisticsEnabled: false,
      bareMode: true,
    });
    const registry = await config.createToolRegistry(undefined, {
      skipDiscovery: true,
    });
    vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
  });

  it('captures the last provider FinishReason and resets it across runs', async () => {
    const sendMessageStream = vi
      .fn()
      .mockImplementationOnce(async function* () {
        yield {
          type: StreamEventType.CHUNK,
          value: {
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [{ text: 'Blocked by safety filter.' }],
                },
                finishReason: FinishReason.SAFETY,
              },
            ],
          },
        };
      })
      .mockImplementationOnce(async function* () {
        yield {
          type: StreamEventType.CHUNK,
          value: {
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [{ text: 'Plain reply.' }],
                },
              },
            ],
          },
        };
      });

    const headless = await AgentHeadless.create(
      'finish-reason-test',
      config,
      { systemPrompt: 'You are a test agent.' },
      { model: 'qwen3.8-flash' },
      { max_turns: 4 },
      { tools: [] },
    );
    const mockChat = {
      addHistory: vi.fn(),
      getHistory: vi.fn().mockReturnValue([]),
      getHistoryToolCallFingerprints: vi.fn().mockReturnValue(new Map()),
      sendMessageStream,
    } as unknown as LlmChat;
    vi.spyOn(headless.getCore(), 'createChat').mockResolvedValue(mockChat);

    const ctx1 = new ContextState();
    ctx1.set('task_prompt', 'First turn');
    await headless.execute(ctx1);
    expect(headless.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
    expect(headless.getFinalText()).toBe('Blocked by safety filter.');
    expect(headless.getLastFinishReason()).toBe(FinishReason.SAFETY);

    const ctx2 = new ContextState();
    ctx2.set('task_prompt', 'Second turn');
    await headless.execute(ctx2);
    expect(headless.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
    expect(headless.getFinalText()).toBe('Plain reply.');
    expect(headless.getLastFinishReason()).toBeUndefined();
  });
});
