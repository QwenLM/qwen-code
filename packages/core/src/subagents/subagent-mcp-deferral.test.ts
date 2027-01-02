/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  FinishReason,
  GenerateContentResponse,
  type FunctionCall,
} from '@google/genai';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { AgentCore } from '../agents/runtime/agent-core.js';
import { AgentEventType } from '../agents/runtime/agent-events.js';
import { ContextState } from '../agents/runtime/agent-headless.js';
import { ApprovalMode } from '../config/approval-mode.js';
import type { ConfigParameters } from '../config/config.js';
import { StreamEventType } from '../core/llm-chat.js';
import { HookSystem } from '../hooks/hookSystem.js';
import { InputFormat } from '../output/types.js';
import { PermissionManager } from '../permissions/permission-manager.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { streamOf } from '../test-utils/model-fixtures.js';
import { stampBackgroundPromptPolicy } from '../tools/agent/agent.js';
import { DiscoveredMCPTool } from '../tools/mcp-tool.js';
import { ToolNames } from '../tools/tool-names.js';
import { BuiltinAgentRegistry } from './builtin-agents.js';
import { SubagentManager } from './subagent-manager.js';

const mockIsDirectToolBridgeAvailable = vi.hoisted(() => vi.fn());
const actualIsDirectToolBridgeAvailable = vi.hoisted(() => ({
  fn: undefined as
    | typeof import('../tools/tool-search.js').isDirectToolBridgeAvailable
    | undefined,
}));

vi.mock('../tools/tool-search.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../tools/tool-search.js')>();
  actualIsDirectToolBridgeAvailable.fn = actual.isDirectToolBridgeAvailable;
  mockIsDirectToolBridgeAvailable.mockImplementation(
    actual.isDirectToolBridgeAvailable,
  );
  return {
    ...actual,
    isDirectToolBridgeAvailable: (
      ...args: Parameters<typeof actual.isDirectToolBridgeAvailable>
    ) => mockIsDirectToolBridgeAvailable(...args),
  };
});

const worker = BuiltinAgentRegistry.getBuiltinAgent('general-purpose')!;
const callTool = vi.fn(async () => [
  {
    functionResponse: {
      name: 'lookup',
      response: { content: [{ type: 'text', text: 'fixture record' }] },
    },
  },
]);
const mcp = new DiscoveredMCPTool(
  { callTool, tool: async () => ({ functionDeclarations: [] }) },
  'fixture',
  'lookup',
  'Look up a record',
  { type: 'object', properties: { id: { type: 'string' } } },
);

async function launch(
  agent = worker,
  {
    background,
    ...options
  }: Partial<ConfigParameters> & { background?: boolean } = {},
  overrides?: Parameters<SubagentManager['createAgentHeadless']>[2],
  registeredTool = mcp,
) {
  const parent = makeFakeConfig({ skipStartupContext: true, ...options });
  parent['permissionManager'] = new PermissionManager(parent);
  parent['permissionManager'].initialize();
  if (options.userHooks) {
    const hooks = new HookSystem(parent);
    await hooks.initialize({ skipFileWatching: true });
    onTestFinished(() => hooks.close());
    vi.spyOn(parent, 'getHookSystem').mockReturnValue(hooks);
  }
  const registry = await parent.createToolRegistry(undefined, {
    skipDiscovery: true,
  });
  parent['toolRegistry'] = registry;
  onTestFinished(() => registry.stop());
  registry.registerTool(registeredTool);
  if (options.toolSearchThreshold !== undefined) {
    await parent.getLlmClient().startChat();
  }
  if (background) stampBackgroundPromptPolicy(parent, false);
  const manager = new SubagentManager(parent);
  const { subagent, dispose } = await manager.createAgentHeadless(
    agent,
    parent,
    overrides,
  );
  onTestFinished(dispose);
  const core = subagent.getCore() as AgentCore;
  const chat = await core.createChat(new ContextState());
  if (!chat) throw new Error('Expected a worker chat');
  const debug = vi.spyOn(parent.getDebugLogger(), 'debug');
  const tools = await core.prepareTools();
  return {
    deferredLogs: debug.mock.calls
      .map(([message]) => String(message))
      .filter((message) => message.includes('[prepareTools] Deferred MCP')),
    parent,
    core,
    chat,
    tools,
    names: tools.map((tool) => tool.name),
    history: chat
      .getHistory()
      .flatMap(({ parts }) => parts?.map(({ text }) => text ?? '') ?? [])
      .join('\n'),
  };
}

describe('general-purpose MCP declarations', () => {
  it('lists deferred MCP tools by name and keeps the discovery and call tools', async () => {
    const { names, history, deferredLogs } = await launch();
    expect(deferredLogs).toEqual([expect.stringContaining(mcp.name)]);
    expect(names).toEqual(
      expect.arrayContaining([
        ToolNames.TOOL_SEARCH,
        ToolNames.TOOL_CALL,
        ToolNames.READ_FILE,
        ToolNames.NOTEBOOK_EDIT,
      ]),
    );
    expect(names).not.toContain(mcp.name);
    expect(history).toContain(mcp.name);
    expect(history).not.toContain(mcp.description);
    expect(history).toContain('### MCP servers');
    expect(history).not.toContain(`- "${ToolNames.NOTEBOOK_EDIT}"`);
  });

  it('defers MCP schemas when a workflow adds a deny list', async () => {
    const { names, history } = await launch({
      ...worker,
      disallowedTools: [ToolNames.READ_FILE],
    });
    expect(names).not.toContain(ToolNames.READ_FILE);
    expect(names).not.toContain(mcp.name);
    expect(history).toContain(mcp.name);
  });

  it('keeps explicit wildcard definitions on full schemas', async () => {
    const { names, history, deferredLogs } = await launch({
      ...worker,
      tools: ['*'],
    });
    expect(deferredLogs).toEqual([]);
    expect(names).toContain(mcp.name);
    expect(history).not.toContain(mcp.name);
  });

  it.each([ToolNames.TOOL_SEARCH, ToolNames.TOOL_CALL])(
    'keeps MCP schemas when the worker disallows %s',
    async (excluded) => {
      const { names, history } = await launch({
        ...worker,
        disallowedTools: [excluded],
      });
      expect(names).not.toContain(excluded);
      expect(names).toContain(mcp.name);
      expect(history).not.toContain(mcp.name);
    },
  );

  it('leaves disallowed MCP servers out of declarations and reminders', async () => {
    const { names, history, deferredLogs } = await launch({
      ...worker,
      disallowedTools: ['mcp__fixture'],
    });
    expect(deferredLogs).toEqual([]);
    expect(names).not.toContain(mcp.name);
    expect(history).not.toContain(mcp.name);
  });

  async function runCalls(
    { parent, core, chat, tools }: Awaited<ReturnType<typeof launch>>,
    calls: FunctionCall[],
  ) {
    callTool.mockClear();
    await parent.getLlmClient().startChat();
    const results = new Map<string, unknown>();
    core
      .getEventEmitter()
      .on(AgentEventType.TOOL_RESPONSES_FINALIZED, ({ responses }) => {
        for (const { callId, responseParts } of responses) {
          results.set(callId, responseParts);
        }
      });
    vi.spyOn(chat, 'sendMessageStream').mockImplementation(
      async (_, params) => {
        const message = Array.isArray(params.message)
          ? params.message
          : [params.message];
        chat.addHistory({
          role: 'user',
          parts: message.map((part) =>
            typeof part === 'string' ? { text: part } : part,
          ),
        });
        const functionCall = calls.shift();
        const parts = functionCall ? [{ functionCall }] : [{ text: 'Done.' }];
        chat.addHistory({ role: 'model', parts });
        return streamOf({
          type: StreamEventType.CHUNK,
          value: Object.assign(new GenerateContentResponse(), {
            candidates: [
              { content: { parts }, finishReason: FinishReason.STOP },
            ],
          }),
        });
      },
    );

    await core.runReasoningLoop(
      chat,
      [{ role: 'user', parts: [{ text: 'Look up the fixture record.' }] }],
      tools,
      new AbortController(),
      { maxTurns: 5 },
    );

    return results;
  }

  it('discovers and invokes a deferred MCP tool through the worker scheduler', async () => {
    const agent = await launch(worker, {
      permissions: { allow: [mcp.name] },
    });
    const args = { id: 'fixture-id' };
    const invoke = (id: string): FunctionCall => ({
      id,
      name: ToolNames.TOOL_CALL,
      args: { name: mcp.name, arguments: args },
    });
    const results = await runCalls(agent, [
      invoke('without-schema'),
      {
        id: 'discover-schema',
        name: ToolNames.TOOL_SEARCH,
        args: { query: `select:${mcp.name}` },
      },
      invoke('with-schema'),
    ]);
    expect(JSON.stringify(results.get('without-schema'))).toContain(
      'no verified schema review',
    );
    expect(JSON.stringify(results.get('discover-schema'))).toContain(mcp.name);
    expect(JSON.stringify(results.get('with-schema'))).toContain(
      'fixture record',
    );
    expect(callTool).toHaveBeenCalledExactlyOnceWith([
      { name: 'lookup', args },
    ]);
  });

  it.each([
    { interactive: false, rule: ToolNames.TOOL_SEARCH },
    { interactive: true, background: true, rule: 'tool_search(query:*)' },
    { interactive: true, background: true, rule: ToolNames.TOOL_SEARCH },
    {
      interactive: true,
      background: true,
      rule: ToolNames.TOOL_SEARCH,
      askTarget: true,
    },
    {
      interactive: false,
      inputFormat: InputFormat.STREAM_JSON,
      rule: ToolNames.TOOL_SEARCH,
    },
  ])(
    'preserves direct MCP permissions when discovery cannot be confirmed (%j)',
    async ({ rule, askTarget, ...options }) => {
      const agent = await launch(worker, {
        ...options,
        approvalMode: ApprovalMode.AUTO_EDIT,
        permissions: {
          ask: askTarget ? [rule, mcp.name] : [rule],
          allow: [mcp.name],
        },
      });
      expect(agent.names).toContain(mcp.name);
      expect(agent.history).not.toContain(mcp.name);
      expect(agent.deferredLogs).toEqual([]);

      const args = { id: 'fixture-id' };
      const results = await runCalls(agent, [
        { id: 'direct', name: mcp.name, args },
      ]);
      const response = JSON.stringify(results.get('direct'));
      if (askTarget) {
        expect(response).toContain('background agents cannot prompt');
        expect(callTool).not.toHaveBeenCalled();
      } else {
        expect(response).toContain('fixture record');
        expect(callTool).toHaveBeenCalledExactlyOnceWith([
          { name: 'lookup', args },
        ]);
      }
    },
  );

  it('rechecks scoped session rules when rebuilding declarations', async () => {
    const { core, parent, names } = await launch(worker, { background: true });
    expect(names).not.toContain(mcp.name);
    parent
      .getPermissionManager()!
      .addSessionAskRule(`tool_search(query:select:${mcp.name})`);
    expect((await core.prepareTools()).map((tool) => tool.name)).toContain(
      mcp.name,
    );
  });

  it('keeps schemas when a matching hook could require confirmation even in YOLO', async () => {
    const { names, history } = await launch(worker, {
      interactive: false,
      approvalMode: ApprovalMode.YOLO,
      userHooks: {
        PreToolUse: [
          {
            matcher: ToolNames.TOOL_SEARCH,
            hooks: [{ type: 'command', command: 'echo ok' }],
          },
        ],
      },
    });
    expect(names).toContain(mcp.name);
    expect(history).not.toContain(mcp.name);
  });

  it.each([
    { background: true, approvalMode: ApprovalMode.AUTO_EDIT, ask: [] },
    {
      interactive: true,
      approvalMode: ApprovalMode.AUTO_EDIT,
      ask: [ToolNames.TOOL_SEARCH],
    },
    {
      interactive: false,
      experimentalZedIntegration: true,
      ask: [ToolNames.TOOL_SEARCH],
    },
    {
      interactive: false,
      inputFormat: InputFormat.STREAM_JSON,
      sdkMode: true,
      ask: [ToolNames.TOOL_SEARCH],
    },
    {
      background: true,
      approvalMode: ApprovalMode.YOLO,
      ask: [ToolNames.TOOL_SEARCH],
    },
  ])(
    'keeps deferring when discovery is usable (%j)',
    async ({ ask, ...options }) => {
      const { names, history } = await launch(worker, {
        ...options,
        permissions: { ask },
      });
      expect(names).not.toContain(mcp.name);
      expect(history).toContain(mcp.name);
    },
  );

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

  it('defers an MCP tool in the worker after the parent preloads it', async () => {
    const { parent, names, history } = await launch(worker, {
      toolSearchThreshold: 50,
    });

    expect(parent.getToolRegistry().isDeferredToolRevealed(mcp.name)).toBe(
      true,
    );
    expect(names).not.toContain(mcp.name);
    expect(history).toContain(mcp.name);
  });

  it('keeps always-loaded MCP tools declared', async () => {
    const alwaysLoadedTool = mcp.withSessionConfig(mcp.trust, true);
    const { names, history } = await launch(
      worker,
      {},
      undefined,
      alwaysLoadedTool,
    );

    expect(names).toContain(alwaysLoadedTool.name);
    expect(history).not.toContain(alwaysLoadedTool.name);
  });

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

  it('keeps reminder and declarations aligned when the direct bridge check rejects deferral', async () => {
    mockIsDirectToolBridgeAvailable.mockReturnValue(false);
    onTestFinished(() => {
      mockIsDirectToolBridgeAvailable.mockImplementation(
        actualIsDirectToolBridgeAvailable.fn!,
      );
    });

    const { names, history, deferredLogs } = await launch();
    expect(names).toContain(mcp.name);
    expect(history).not.toContain(mcp.name);
    expect(deferredLogs).toEqual([]);
  });
});
