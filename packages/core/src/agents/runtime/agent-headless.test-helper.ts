/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi } from 'vitest';
import { Config } from '../../config/config.js';
import { LlmChat } from '../../core/llm-chat.js';
import { AgentHeadless } from './agent-headless.js';

export async function createHeadlessWithChat() {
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
  const headless = await AgentHeadless.create(
    'test-agent',
    config,
    { systemPrompt: 'You are a test agent.' },
    { model: 'qwen3.8-flash' },
    { max_turns: 4 },
    { tools: [] },
  );
  const chat = new LlmChat(config);
  const send = vi
    .spyOn(chat, 'sendMessageStream')
    .mockRejectedValue(new Error('Unexpected model request'));
  vi.spyOn(headless.getCore(), 'createChat').mockResolvedValue(chat);
  return { headless, config, send };
}
