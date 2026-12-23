/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ProtocolError } from '@modelcontextprotocol/client';
import * as GenAiLib from '@google/genai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config, MCPServerConfig } from '../config/config.js';
import { PromptRegistry } from '../prompts/prompt-registry.js';
import { ResourceRegistry } from '../resources/resource-registry.js';
import { makeFakeConfig } from '../test-utils/config.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import { removeMCPServerStatus } from './mcp-status.js';
import type { DiscoveredMCPTool } from './mcp-tool.js';
import { McpTransportPool } from './mcp-transport-pool.js';
import { ToolRegistry } from './tool-registry.js';

/** The server processes, oldest first. A call to a dead one fails. */
const processes: Array<{ alive: boolean }> = [];
const callTool = vi.fn();
const connect = vi.fn();
let notifyToolsChanged: () => void;

vi.mock('@modelcontextprotocol/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@modelcontextprotocol/client')>()),
  Client: vi.fn(() => {
    let server: { alive: boolean } | undefined;
    return {
      connect: vi.fn(async () => {
        await connect();
        server = { alive: true };
        processes.push(server);
      }),
      close: vi.fn(async () => {
        if (server) server.alive = false;
      }),
      registerCapabilities: vi.fn(),
      setRequestHandler: vi.fn(),
      setNotificationHandler: (method: string, handler: () => void) => {
        if (method === 'notifications/tools/list_changed') {
          notifyToolsChanged = handler;
        }
      },
      getServerCapabilities: () => ({ tools: {}, prompts: {} }),
      getInstructions: vi.fn(),
      listTools: async () => ({
        tools: [{ name: 'ping', annotations: { readOnlyHint: true } }],
      }),
      request: async ({ method }: { method: string }) =>
        method === 'resources/list'
          ? { resources: [{ uri: 'doc://1', name: 'doc' }] }
          : { prompts: [{ name: 'hello' }] },
      callTool: async (...args: unknown[]) => {
        if (!server?.alive) throw new Error('Not connected');
        return callTool(...args);
      },
    };
  }),
}));
vi.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: vi.fn(() => ({ close: async () => {} })),
}));
vi.mock('@google/genai', async (importOriginal) => ({
  ...(await importOriginal<typeof GenAiLib>()),
  mcpToTool: vi.fn(),
}));

const notReplayed =
  'MCP tool execution may have completed before the connection failed';
const daemonConfig = {
  getToolRegistry: vi.fn(() => {
    throw new Error("the daemon's own registry must not be used");
  }),
  isTrustedFolder: () => false,
} as unknown as Config;

async function openSession(
  pool: McpTransportPool | undefined,
  sessionId: string,
  server: Partial<MCPServerConfig> = {},
) {
  const config = makeFakeConfig({
    mcpServers: { srv: { command: 'node', ...server } as MCPServerConfig },
    sessionId,
  });
  config.setMcpTransportPool(pool);
  const registry = new ToolRegistry(config);
  const prompts = new PromptRegistry();
  const resources = new ResourceRegistry();
  Object.assign(config, {
    getToolRegistry: () => registry,
    getPromptRegistry: () => prompts,
    getResourceRegistry: () => resources,
  });
  await registry.discoverMcpTools();
  const tool = () => registry.getTool('mcp__srv__ping') as DiscoveredMCPTool;
  const run = (on = tool()) =>
    on.build({}).execute(new AbortController().signal);
  return { config, registry, prompts, resources, tool, run };
}

describe('a failed call of a pooled MCP tool', () => {
  let pool: McpTransportPool;

  beforeEach(() => {
    processes.length = 0;
    connect.mockReset();
    callTool.mockReset();
    callTool.mockResolvedValue({ content: [{ type: 'text', text: 'pong' }] });
    vi.mocked(GenAiLib.mcpToTool).mockImplementation(
      () =>
        ({
          tool: async () => ({
            functionDeclarations: [
              { name: 'ping', parametersJsonSchema: { type: 'object' } },
            ],
          }),
        }) as unknown as GenAiLib.CallableTool,
    );
    pool = new McpTransportPool(daemonConfig, {
      workspaceContext: {} as WorkspaceContext,
      debugMode: false,
      drainDelayMs: 1_000,
    });
  });

  afterEach(async () => {
    await pool.drainAll();
    removeMCPServerStatus('srv');
  });

  it('restores the connection for every session, with one new process', async () => {
    const [a, b] = [await openSession(pool, 'a'), await openSession(pool, 'b')];
    expect(processes).toHaveLength(1);
    processes[0].alive = false;

    await expect(a.run()).rejects.toThrow(notReplayed);

    expect(processes).toHaveLength(2);
    for (const { run, prompts, resources } of [a, b]) {
      expect((await run()).llmContent).toEqual([{ text: 'pong' }]);
      expect(prompts.getAllPrompts()).toHaveLength(1);
      expect(resources.getAllResources()).toHaveLength(1);
    }
    expect(processes).toHaveLength(2);
    expect(daemonConfig.getToolRegistry).not.toHaveBeenCalled();
  });

  it('repeats a read-only call for a session that trusts the server', async () => {
    const [a, b] = [
      await openSession(pool, 'a', { trust: true }),
      await openSession(pool, 'b'),
    ];
    processes[0].alive = false;
    expect((await a.run()).llmContent).toEqual([{ text: 'pong' }]);
    expect(processes).toHaveLength(2);

    processes[1].alive = false;
    await expect(b.run()).rejects.toThrow(notReplayed);
    expect(processes).toHaveLength(3);
  });

  it('repairs a guarded call without replaying even a trusted read', async () => {
    const a = await openSession(pool, 'a', { trust: true });
    const b = await openSession(pool, 'b');
    vi.spyOn(a.config, 'getToolInvocationGuard').mockReturnValue(() => ({
      allowed: true,
    }));
    callTool.mockRejectedValueOnce(new Error('Connection closed'));

    await expect(a.run()).rejects.toThrow(notReplayed);
    expect(callTool).toHaveBeenCalledOnce();
    expect(processes).toHaveLength(2);
    await expect(a.run()).resolves.toBeDefined();
    await expect(b.run()).resolves.toBeDefined();
  });

  it('starts one process when several calls fail together', async () => {
    const [a, b] = [await openSession(pool, 'a'), await openSession(pool, 'b')];
    processes[0].alive = false;

    const results = await Promise.allSettled([a.run(), a.run(), b.run()]);

    expect(results.map(({ status }) => status)).toEqual(
      Array(3).fill('rejected'),
    );
    expect(processes).toHaveLength(2);
    await expect(b.run()).resolves.toBeDefined();
  });

  it('leaves a connection alone that is newer than the failed call', async () => {
    const a = await openSession(pool, 'a');
    const outdated = a.tool();
    // Drop the entry so the saved tool still points to the old SDK client.
    connect.mockRejectedValueOnce(new Error('offline'));
    await pool.restartByName('srv');
    await expect(a.run(outdated)).rejects.toThrow(notReplayed);
    expect(processes).toHaveLength(2);

    // A subagent keeps the tools it copied when it started.
    await expect(a.run(outdated)).rejects.toThrow(notReplayed);

    expect(processes).toHaveLength(2);
    expect(processes[1].alive).toBe(true);
  });

  it('repairs the connection used after waiting for confirmation', async () => {
    const a = await openSession(pool, 'a');
    const b = await openSession(pool, 'b');
    const pending = a.tool().build({});
    await pool.restartByName('srv');
    expect(processes).toHaveLength(2);
    processes[1].alive = false;

    await expect(pending.execute(new AbortController().signal)).rejects.toThrow(
      notReplayed,
    );
    expect(processes).toHaveLength(3);
    await expect(b.run()).resolves.toBeDefined();
  });

  it('repairs after a tool list refresh on the failed connection', async () => {
    const a = await openSession(pool, 'a');
    const b = await openSession(pool, 'b');
    const original = a.tool();
    callTool.mockImplementationOnce(async () => {
      notifyToolsChanged();
      await vi.waitFor(() => expect(a.tool()).not.toBe(original));
      processes[0].alive = false;
      throw new Error('Connection closed');
    });

    await expect(a.run()).rejects.toThrow(notReplayed);
    expect(processes).toHaveLength(2);
    await expect(b.run()).resolves.toBeDefined();
  });

  it.each([false, true])(
    'leaves a replacement target alone when the failed tool is filtered=%s',
    async (filtered) => {
      const a = await openSession(pool, 'a', { trust: true });
      const replacement = { command: 'node', args: ['new'], trust: true };
      const b = await openSession(pool, 'b', replacement);
      callTool.mockImplementationOnce(async () => {
        a.config.setMcpServers({
          srv: {
            ...replacement,
            excludeTools: filtered ? ['ping'] : [],
          } as MCPServerConfig,
        });
        await a.registry
          .getMcpClientManager()
          .discoverAllMcpToolsIncremental(a.config);
        throw new Error('Connection closed');
      });

      await expect(a.run()).rejects.toThrow('Connection closed');
      expect(Boolean(a.tool())).toBe(!filtered);
      expect(callTool).toHaveBeenCalledOnce();
      expect(processes).toHaveLength(2);
      await expect(b.run()).resolves.toBeDefined();
    },
  );

  it('does not acquire a new target for a dropped connection', async () => {
    const a = await openSession(pool, 'a', { trust: true });
    const old = a.tool();
    connect.mockRejectedValueOnce(new Error('offline'));
    await pool.restartByName('srv');
    expect(a.tool()).toBeUndefined();
    a.config.setMcpServers({
      srv: { command: 'node', args: ['new'], trust: true } as MCPServerConfig,
    });

    await expect(a.run(old)).rejects.toThrow('Not connected');
    expect(processes).toHaveLength(1);
    expect(callTool).not.toHaveBeenCalled();
  });

  it.each(['excluded', 'pending'])(
    'does not restart or replay while a held server is %s',
    async (state) => {
      const a = await openSession(pool, 'a', { trust: true });
      callTool.mockImplementationOnce(async () => {
        if (state === 'excluded') a.config.setExcludedMcpServers(['srv']);
        else a.config.setPendingMcpServers(['srv']);
        throw new Error('Connection closed');
      });

      await expect(a.run()).rejects.toThrow('Connection closed');
      expect(callTool).toHaveBeenCalledOnce();
      expect(processes).toHaveLength(1);
    },
  );

  it('preserves a business session error without restarting stdio', async () => {
    const a = await openSession(pool, 'a');
    const error = new ProtocolError(-32603, 'Browser session expired');
    callTool.mockRejectedValueOnce(error);

    await expect(a.run()).rejects.toBe(error);
    expect(processes).toHaveLength(1);
  });

  it('keeps the shared process when the server itself reports the error', async () => {
    const a = await openSession(pool, 'a');
    const message = 'connect ECONNREFUSED 127.0.0.1:5432';
    callTool.mockRejectedValueOnce(new ProtocolError(-32603, message));

    await expect(a.run()).rejects.toThrow(message);

    expect(processes).toHaveLength(1);
    await expect(a.run()).resolves.toBeDefined();
  });

  it('still reconnects on such an error without a pool', async () => {
    const a = await openSession(undefined, 'a');
    callTool.mockRejectedValueOnce(
      new ProtocolError(-32603, 'connect ECONNREFUSED 127.0.0.1:5432'),
    );

    await expect(a.run()).rejects.toThrow(notReplayed);

    expect(processes).toHaveLength(2);
    await a.registry.stop();
  });

  it('leaves the connection of bundled Generated UI to its owner', async () => {
    const a = await openSession(pool, 'a');
    vi.spyOn(a.config, 'isBundledGeneratedUiServer').mockReturnValue(true);
    vi.spyOn(a.config, 'getBundledGeneratedUiStatus').mockReturnValue({
      version: 1,
      enabled: true,
    });
    const discover = vi
      .spyOn(a.registry, 'discoverToolsForServer')
      .mockResolvedValue();
    callTool.mockRejectedValueOnce(new Error('Connection closed'));

    await expect(a.run()).rejects.toThrow(notReplayed);

    expect(discover).toHaveBeenCalledExactlyOnceWith('srv', false);
  });

  it('opens a new session when the server answers that the old one expired', async () => {
    const a = await openSession(pool, 'a');
    callTool.mockRejectedValueOnce(
      new ProtocolError(-32001, 'Session not found'),
    );

    await expect(a.run()).rejects.toThrow(notReplayed);

    expect(processes).toHaveLength(2);
    await expect(a.run()).resolves.toBeDefined();
  });

  it('connects again when the pool has dropped the connection', async () => {
    const a = await openSession(pool, 'a');
    const outdated = a.tool();
    connect.mockRejectedValueOnce(new Error('still starting'));
    await pool.restartByName('srv');
    expect(a.tool()).toBeUndefined();

    await expect(a.run(outdated)).rejects.toThrow(notReplayed);

    expect(processes).toHaveLength(2);
    await expect(a.run()).resolves.toBeDefined();
  });

  it('does not connect for a session that has ended', async () => {
    const a = await openSession(pool, 'a');
    const outdated = a.tool();
    await a.registry.stop();
    processes[0].alive = false;

    await expect(a.run(outdated)).rejects.toThrow(notReplayed);

    expect(processes).toHaveLength(1);
  });
});
