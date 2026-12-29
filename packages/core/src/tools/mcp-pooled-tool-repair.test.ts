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
import {
  createBundledGeneratedUiTool,
  type DiscoveredMCPTool,
} from './mcp-tool.js';
import { McpTransportPool } from './mcp-transport-pool.js';
import { ToolRegistry } from './tool-registry.js';

/** The server processes, oldest first. A call to a dead one fails. */
const processes: Array<{ alive: boolean; target: string }> = [];
const callTool = vi.fn();
/** Called with the command, URL path or `sdk` a client connects to. */
const connect = vi.fn();
const listTools = vi.fn();
let notifyToolsChanged: () => void;

vi.mock('@modelcontextprotocol/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@modelcontextprotocol/client')>()),
  Client: vi.fn(() => {
    let server: (typeof processes)[number] | undefined;
    return {
      connect: vi.fn(async (transport: { target?: string; _url?: URL }) => {
        const target =
          transport.target ?? transport._url?.pathname.slice(1) ?? 'sdk';
        await connect(target);
        server = { alive: true, target };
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
      listTools: async () => {
        await listTools();
        return {
          tools: [{ name: 'ping', annotations: { readOnlyHint: true } }],
        };
      },
      request: async ({ method }: { method: string }) =>
        method === 'resources/list'
          ? { resources: [{ uri: 'doc://1', name: 'doc' }] }
          : { prompts: [{ name: 'hello' }] },
      callTool: async (...args: unknown[]) => {
        if (!server?.alive) throw new Error('Not connected');
        return callTool(...args, server.target);
      },
    };
  }),
}));
vi.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: vi.fn(
    ({ command, args = [] }: { command: string; args?: string[] }) => ({
      target: [command, ...args].join(' '),
      close: async () => {},
    }),
  ),
}));
vi.mock('../mcp/oauth-token-storage.js', () => ({
  MCPOAuthTokenStorage: vi.fn(() => ({ getCredentials: async () => null })),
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
  const registry = new ToolRegistry(config, undefined, vi.fn());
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
  const manager = registry.getMcpClientManager();
  return { config, registry, manager, prompts, resources, tool, run };
}

const stdio = (...args: string[]) =>
  ({ command: 'node', args }) as unknown as MCPServerConfig;
const http = { httpUrl: 'http://127.0.0.1:9/http' } as MCPServerConfig;
const sse = { url: 'http://127.0.0.1:9/sse' } as MCPServerConfig;
const sdk = { type: 'sdk' } as unknown as MCPServerConfig;

/** Holds the next call until `finish()` or `fail()`. */
function holdCall() {
  let finish: () => void = () => {};
  let fail: (error: Error) => void = () => {};
  const answer = new Promise((resolve, reject) => {
    finish = () => resolve({ content: [{ type: 'text', text: 'held' }] });
    fail = reject;
  });
  answer.catch(() => {});
  callTool.mockImplementationOnce(() => answer);
  return { finish, fail };
}

const pong = [{ text: 'pong' }];

describe('a failed call of a pooled MCP tool', () => {
  let pool: McpTransportPool;

  beforeEach(() => {
    processes.length = 0;
    connect.mockReset();
    listTools.mockReset();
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
      pooledTransports: new Set(['stdio', 'http', 'sse']),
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

  it('leaves the connection alone that a restart opened before the call failed', async () => {
    const a = await openSession(pool, 'a');
    const b = await openSession(pool, 'b');
    const late = holdCall();
    const failing = a.run();
    await vi.waitFor(() => expect(callTool).toHaveBeenCalledOnce());
    await pool.restartByName('srv');
    const held = holdCall();
    const busy = b.run();

    late.fail(new Error('Connection closed'));
    await expect(failing).rejects.toThrow(notReplayed);

    held.finish();
    expect((await busy).llmContent).toEqual([{ text: 'held' }]);
    expect(processes.map((p) => p.alive)).toEqual([false, true]);
  });

  it('repairs a connection that is lost before the restart that opened it is over', async () => {
    const a = await openSession(pool, 'a');
    let listed: () => void = () => {};
    listTools.mockImplementationOnce(
      () => new Promise<void>((resolve) => (listed = resolve)),
    );
    const restarting = pool.restartByName('srv');
    await vi.waitFor(() => expect(processes).toHaveLength(2));
    await vi.waitFor(() => expect(listTools).toHaveBeenCalledTimes(2));
    const lost = holdCall();
    const failing = a.run();
    await vi.waitFor(() => expect(callTool).toHaveBeenCalledOnce());
    listed();
    processes[1].alive = false;
    lost.fail(new Error('Connection closed'));

    await expect(failing).rejects.toThrow(notReplayed);
    await restarting;

    expect(processes.map((p) => p.alive)).toEqual([false, false, true]);
    expect((await a.run()).llmContent).toEqual(pong);
  });

  it.each(['replaced', 'excluded', 'disabled'])(
    'follows the session when its server is %s during the reconnect',
    async (change) => {
      const a = await openSession(pool, 'a', { trust: true });
      const b = await openSession(pool, 'b');
      let connected: () => void = () => {};
      connect.mockImplementationOnce(
        () => new Promise<void>((resolve) => (connected = resolve)),
      );
      callTool.mockImplementationOnce(async () => {
        processes[0].alive = false;
        throw new Error('Connection closed');
      });
      const failing = a.run();
      failing.catch(() => {});
      await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(2));

      if (change === 'replaced') {
        await a.manager.addRuntimeMcpServer('srv', stdio('new'), 'client');
      } else if (change === 'excluded') {
        a.config.setMcpServers({
          srv: {
            command: 'node',
            trust: true,
            excludeTools: ['ping'],
          } as never,
        });
      } else {
        await a.registry.disableMcpServer('srv');
      }
      connected();
      await expect(failing).rejects.toThrow('Connection closed');

      // The other session shares the repaired connection.
      expect(callTool).toHaveBeenCalledOnce();
      expect((await b.run()).llmContent).toEqual(pong);
      if (change === 'replaced') {
        expect((await a.run()).llmContent).toEqual(pong);
        expect(callTool.mock.lastCall?.at(-1)).toBe('node new');
      } else {
        expect(a.tool()).toBeUndefined();
      }
    },
  );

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

  it.each([-32603, -32001])(
    'passes on a session error %i of the application on a stdio server',
    async (code) => {
      const a = await openSession(pool, 'a');
      const b = await openSession(pool, 'b');
      const held = holdCall();
      const busy = b.run();
      const error = new ProtocolError(code, 'Browser session expired');
      callTool.mockRejectedValueOnce(error);

      await expect(a.run()).rejects.toBe(error);
      held.finish();
      expect((await busy).llmContent).toEqual([{ text: 'held' }]);
      expect(processes).toHaveLength(1);
      expect(processes[0].alive).toBe(true);
    },
  );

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
    vi.spyOn(a.config, 'getBundledGeneratedUiStatus').mockReturnValue({
      version: 1,
      enabled: true,
    });
    const discover = vi
      .spyOn(a.registry, 'discoverToolsForServer')
      .mockResolvedValue();
    // It connects on its own when it is called.
    const bundled = createBundledGeneratedUiTool(a.config, stdio(), {
      callTool: () => Promise.reject(new Error('Connection closed')),
    })!;

    const call = bundled.build({
      title: 'T',
      summary: 'S',
      html: '<p>x</p>',
      css: '',
      javascript: '',
    });
    await expect(call.execute(new AbortController().signal)).rejects.toThrow(
      notReplayed,
    );

    expect(discover).toHaveBeenCalledExactlyOnceWith(bundled.serverName, false);
    expect(processes).toHaveLength(1);
  });

  describe.each([
    ['HTTP', http],
    ['SSE', sse],
  ] as const)('shared %s', (_transport, server) => {
    it.each([
      'Browser session expired',
      'MCP error -32001: Browser session terminated',
      'Session not found in browser',
    ])('keeps the connection on an application reply %s', async (message) => {
      const a = await openSession(pool, 'a', server);
      const b = await openSession(pool, 'b', server);
      expect(processes).toHaveLength(1);
      const held = holdCall();
      const busy = b.run();
      const error = new ProtocolError(-32001, message);
      callTool.mockRejectedValueOnce(error);

      const outcome = await a.run().catch((err: unknown) => err);
      held.finish();

      expect((await busy).llmContent).toEqual([{ text: 'held' }]);
      expect(processes.map(({ alive }) => alive)).toEqual([true]);
      expect(outcome).toBe(error);
    });

    it('keeps the connection on an MCP App application reply', async () => {
      const a = await openSession(pool, 'a', server);
      const onResult = vi.fn();
      callTool.mockRejectedValueOnce(
        new ProtocolError(-32001, 'Browser session expired'),
      );

      const call = a.tool().buildForApp({}, onResult);
      await expect(call.execute(new AbortController().signal)).rejects.toThrow(
        'MCP App tool call failed',
      );

      expect(processes).toHaveLength(1);
      expect(processes[0].alive).toBe(true);
      expect(onResult).not.toHaveBeenCalled();
    });

    it.each([
      'Session not found',
      'MCP error -32001: Session terminated',
      'MCP session expired',
    ])('opens a new session after a legacy reply %s', async (message) => {
      const a = await openSession(pool, 'a', server);
      callTool.mockRejectedValueOnce(new ProtocolError(-32001, message));

      await expect(a.run()).rejects.toThrow(notReplayed);

      expect(processes.map(({ alive }) => alive)).toEqual([false, true]);
      expect((await a.run()).llmContent).toEqual(pong);
    });
  });

  it('connects again when the pool has dropped the connection', async () => {
    const a = await openSession(pool, 'a');
    const outdated = a.tool();
    connect.mockRejectedValueOnce(new Error('still starting'));
    await pool.restartByName('srv');
    expect(a.tool()).toBeUndefined();
    a.config.setMcpServers({ srv: stdio(), other: stdio('other') });

    await expect(a.run(outdated)).rejects.toThrow(notReplayed);

    // Only the server of the call: the others are for a discovery pass.
    expect(processes.map((p) => p.target)).toEqual(['node', 'node']);
    await expect(a.run()).resolves.toBeDefined();
  });

  it('repairs a server that was added at runtime without a working directory', async () => {
    const [a, b] = [await openSession(pool, 'a'), await openSession(pool, 'b')];
    for (const { manager } of [a, b]) {
      await manager.addRuntimeMcpServer('srv', stdio('runtime'), 'client');
    }
    const shared = processes.filter((p) => p.target === 'node runtime');
    expect(shared).toHaveLength(1);
    callTool.mockImplementationOnce(async () => {
      shared[0].alive = false;
      throw new Error('Connection closed');
    });

    await expect(a.run()).rejects.toThrow(notReplayed);

    expect(processes.filter((p) => p.target === 'node runtime')).toHaveLength(
      2,
    );
    expect((await a.run()).llmContent).toEqual(pong);
    expect((await b.run()).llmContent).toEqual(pong);
  });

  it.each([false, true])(
    'keeps the tools of a server that replaces one being repaired (already open: %s)',
    async (warm) => {
      const a = await openSession(pool, 'a');
      const other = await openSession(pool, 'b', warm ? stdio('new') : {});
      // The pool drops the entry, so the repair has to connect again.
      connect.mockRejectedValueOnce(new Error('offline'));
      const outdated = a.tool();
      await pool.restartByName('srv', { entryIndex: 0 });
      let connected: () => void = () => {};
      connect.mockImplementationOnce(
        () => new Promise<void>((resolve) => (connected = resolve)),
      );
      const connects = connect.mock.calls.length;
      const failing = a.run(outdated);
      failing.catch(() => {});
      await vi.waitFor(() =>
        expect(connect).toHaveBeenCalledTimes(connects + 1),
      );

      await a.manager.addRuntimeMcpServer('srv', stdio('new'), 'client');
      connected();
      await expect(failing).rejects.toThrow(notReplayed);

      expect((await a.run()).llmContent).toEqual(pong);
      expect(callTool.mock.lastCall?.at(-1)).toBe('node new');
      expect(a.prompts.getAllPrompts()).toHaveLength(1);
      await vi.waitFor(() =>
        expect(processes.filter((p) => p.alive).map((p) => p.target)).toEqual([
          'node new',
        ]),
      );
      await other.registry.stop();
    },
  );

  it.each(['reload running', 'reload not started'])(
    'does not repeat a call of a tool that was excluded meanwhile (%s)',
    async (reload) => {
      const servers = (srv: Partial<MCPServerConfig> = {}) => ({
        srv: { ...stdio(), trust: true, ...srv } as MCPServerConfig,
        slow: stdio('slow'),
      });
      const a = await openSession(pool, 'a', { trust: true });
      let finishSlow: () => void = () => {};
      const slow = new Promise<void>((resolve) => (finishSlow = resolve));
      connect.mockImplementation(async (target: string) => {
        if (target === 'node slow') await slow;
      });
      let pass: Promise<void> | undefined;
      callTool.mockImplementationOnce(async () => {
        a.config.setMcpServers(servers({ excludeTools: ['ping'] }));
        if (reload === 'reload running') {
          pass = a.manager.discoverAllMcpToolsIncremental(a.config);
        }
        processes[0].alive = false;
        throw new Error('Connection closed');
      });

      await expect(a.run()).rejects.toThrow('Connection closed');

      expect(callTool).toHaveBeenCalledOnce();
      expect(a.tool()).toBeUndefined();
      // The server itself is repaired: the session still uses it.
      expect(processes.map((p) => p.alive)).toEqual([false, true]);
      finishSlow();
      await pass;
    },
  );

  it('does not touch the server that replaced one hosted by the client', async () => {
    const a = await openSession(pool, 'a', { trust: true });
    const b = await openSession(pool, 'b');
    await a.manager.addRuntimeMcpServer(
      'srv',
      { ...sdk, trust: true } as MCPServerConfig,
      'client',
    );
    const pending = a.tool().build({});
    await a.manager.removeRuntimeMcpServer('srv', 'client');
    await a.manager.discoverAllMcpToolsIncremental(a.config);
    const shared = processes.filter((p) => p.target === 'node');
    expect(shared).toHaveLength(1);
    const held = holdCall();
    const busy = b.run();

    await expect(
      pending.execute(new AbortController().signal),
    ).rejects.toThrow();

    // Not repeated there either: the call was meant for the other server.
    expect(callTool).toHaveBeenCalledOnce();
    held.finish();
    expect((await busy).llmContent).toEqual([{ text: 'held' }]);
    expect(processes.filter((p) => p.target === 'node')).toEqual(shared);
    expect(shared[0].alive).toBe(true);
    expect((await a.run()).llmContent).toEqual(pong);
  });

  it('still reconnects a server hosted by the client', async () => {
    const a = await openSession(pool, 'a');
    await a.manager.addRuntimeMcpServer('srv', sdk, 'client');
    processes.at(-1)!.alive = false;

    await expect(a.run()).rejects.toThrow(notReplayed);

    expect((await a.run()).llmContent).toEqual(pong);
    expect(callTool.mock.lastCall?.at(-1)).toBe('sdk');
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
