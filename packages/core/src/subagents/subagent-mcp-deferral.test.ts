/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CallableTool } from '@google/genai';
import { describe, expect, it, onTestFinished } from 'vitest';
import type { AgentCore } from '../agents/runtime/agent-core.js';
import { ContextState } from '../agents/runtime/agent-headless.js';
import type { ConfigParameters } from '../config/config.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { DiscoveredMCPTool } from '../tools/mcp-tool.js';
import { ToolNames } from '../tools/tool-names.js';
import { BuiltinAgentRegistry } from './builtin-agents.js';
import { SubagentManager } from './subagent-manager.js';

const worker = BuiltinAgentRegistry.getBuiltinAgent('general-purpose')!;
const mcp = new DiscoveredMCPTool(
  {} as CallableTool,
  'fixture',
  'lookup',
  'Look up a record',
  { type: 'object', properties: { id: { type: 'string' } } },
);

async function launch(
  agent = worker,
  options: Partial<ConfigParameters> = {},
  overrides?: Parameters<SubagentManager['createAgentHeadless']>[2],
) {
  const parent = makeFakeConfig({ skipStartupContext: true, ...options });
  const registry = await parent.createToolRegistry(undefined, {
    skipDiscovery: true,
  });
  parent['toolRegistry'] = registry;
  onTestFinished(() => registry.stop());
  registry.registerTool(mcp);
  const manager = new SubagentManager(parent);
  const { subagent, dispose } = await manager.createAgentHeadless(
    agent,
    parent,
    overrides,
  );
  onTestFinished(dispose);
  const core = subagent.getCore() as AgentCore;
  const chat = await core.createChat(new ContextState());
  expect(chat).toBeDefined();
  const tools = await core.prepareTools();
  return {
    names: tools.map((tool) => tool.name),
    history: JSON.stringify(chat?.getHistory()),
  };
}

describe('general-purpose MCP declarations', () => {
  it('lists deferred MCP tools by name and keeps the discovery and call tools', async () => {
    const { names, history } = await launch();
    expect(names).toEqual(
      expect.arrayContaining([
        ToolNames.TOOL_SEARCH,
        ToolNames.TOOL_CALL,
        ToolNames.READ_FILE,
      ]),
    );
    expect(names).not.toContain(mcp.name);
    expect(history).toContain(mcp.name);
    expect(history).not.toContain(mcp.description);
    expect(history).not.toContain('### Bundled');
  });

  it.each([ToolNames.TOOL_SEARCH, ToolNames.TOOL_CALL])(
    'keeps MCP declarations without %s',
    async (excluded) => {
      const { names, history } = await launch(worker, {
        disabledTools: [excluded],
      });
      expect(names).not.toContain(excluded);
      expect(names).toContain(mcp.name);
      expect(history).not.toContain(mcp.name);
    },
  );

  it('keeps explicitly visible MCP tools declared', async () => {
    const { names, history } = await launch(worker, {
      visibleTools: [mcp.name],
    });
    expect(names).toContain(mcp.name);
    expect(history).not.toContain(mcp.name);
  });

  it.each([
    { toolConfigOverride: { tools: ['*'] } },
    { promptConfigOverrides: { initialMessages: [] } },
  ])('preserves overrides and restored histories (%j)', async (overrides) => {
    const { names, history } = await launch(worker, {}, overrides);
    expect(names).toContain(mcp.name);
    expect(history).not.toContain(mcp.name);
  });

  it('keeps inheritance for a custom agent shadowing the builtin', async () => {
    const { names, history } = await launch({
      ...worker,
      level: 'project',
      isBuiltin: false,
    });
    expect(names).toContain(mcp.name);
    expect(history).not.toContain(mcp.name);
  });
});
