/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { Config } from '../../config/config.js';
import type { LlmChat } from '../../core/llm-chat.js';
import { AgentHeadless, ContextState } from './agent-headless.js';
import { AgentTerminateMode } from './agent-types.js';

it.each(['request', 'chunk'])(
  'ends as CANCELLED when a parent cancels a pending %s',
  async (phase) => {
    const config = new Config({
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

    const parent = new AbortController();
    // Trigger cancellation only after the provider is listening for it.
    const pending = (signal: AbortSignal) =>
      new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        });
        parent.abort();
      });
    const sendMessageStream = vi.fn(
      async (
        _message: unknown,
        params: { config: { abortSignal: AbortSignal } },
      ) => {
        const signal = params.config.abortSignal;
        if (phase === 'request') return pending(signal);
        return (async function* () {
          yield await pending(signal);
        })();
      },
    );

    const headless = await AgentHeadless.create(
      'cancellation-test',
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

    const ctx = new ContextState();
    ctx.set('task_prompt', 'Wait for the model');
    await expect(headless.execute(ctx, parent.signal)).resolves.toBeUndefined();
    expect(headless.getTerminateMode()).toBe(AgentTerminateMode.CANCELLED);
    expect(headless.getLastError()).toBeUndefined();
    expect(sendMessageStream).toHaveBeenCalledTimes(1);
  },
);
