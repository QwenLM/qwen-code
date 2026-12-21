/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { BuiltinAgentRegistry } from '../subagents/builtin-agents.js';
import { ToolNames } from '../tools/tool-names.js';
import { LlmClient } from './client.js';

type AgentEntry = { name: string; description: string };
type Harness = {
  config: Config;
  chat: { addHistory: ReturnType<typeof vi.fn> };
  announcedAgents: Map<string, string>;
  drainAgentReminders(): Promise<void>;
  visibleAgents(reachable?: boolean): Promise<AgentEntry[] | undefined>;
};

function makeHarness(overrides: {
  listSubagents?: () => Promise<AgentEntry[]>;
  reachable?: boolean;
}) {
  const registry = {
    getTool: vi.fn((name: string) =>
      name === ToolNames.AGENT ? {} : undefined,
    ),
    getFunctionDeclarations: vi.fn(() => [{ name: ToolNames.AGENT }]),
    getDeferredToolSummary: vi.fn(() => []),
  };
  const config = {
    getExecutionEnvironment: vi.fn(),
    getToolRegistry: () => registry,
    getPromptAgentReachable: vi.fn(() => overrides.reachable),
    getToolMode: vi.fn(() => 'direct'),
    getSubagentManager: () => ({
      listSubagents: overrides.listSubagents ?? vi.fn().mockResolvedValue([]),
    }),
  } as unknown as Config;
  const client = Object.create(LlmClient.prototype) as Harness;
  client.config = config;
  client.chat = { addHistory: vi.fn() };
  client.announcedAgents = new Map([['old-agent', 'Old agent']]);
  return { client, registry, chat: client.chat };
}

const builtinEntries = () =>
  BuiltinAgentRegistry.getBuiltinAgents().map(({ name, description }) => ({
    name,
    description,
  }));

describe('LlmClient agent reminder fallback', () => {
  it('announces the builtin roster when listing subagents fails', async () => {
    const { client, chat } = makeHarness({
      reachable: true,
      listSubagents: () => Promise.reject(new Error('agent list failed')),
    });

    await client.drainAgentReminders();

    expect([...client.announcedAgents.keys()].sort()).toEqual(
      builtinEntries()
        .map(({ name }) => name)
        .sort(),
    );
    expect(chat.addHistory).toHaveBeenCalledWith({
      role: 'user',
      parts: [{ text: expect.stringContaining('old-agent') }],
    });
  });

  it('uses cached reachability without rebuilding declarations', async () => {
    const listSubagents = vi
      .fn()
      .mockResolvedValue([{ name: 'old-agent', description: 'Old agent' }]);
    const { client, registry, chat } = makeHarness({
      reachable: true,
      listSubagents,
    });

    await client.drainAgentReminders();

    expect(listSubagents).toHaveBeenCalledOnce();
    expect(registry.getFunctionDeclarations).not.toHaveBeenCalled();
    expect(chat.addHistory).not.toHaveBeenCalled();
  });

  it('falls back to builtin agents through visibleAgents when listing fails', async () => {
    const { client } = makeHarness({
      listSubagents: () => Promise.reject(new Error('agent list failed')),
    });

    await expect(client.visibleAgents(true)).resolves.toEqual(builtinEntries());
  });
});
