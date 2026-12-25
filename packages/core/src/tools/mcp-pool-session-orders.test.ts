/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The real pool, budget, managers and registries of several sessions over a
// faked MCP SDK client: what a session shows and can call must follow what
// it last asked for, in whatever order connection attempts finish.

import * as GenAiLib from '@google/genai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { MCPServerConfig } from '../config/config.js';
import { PromptRegistry } from '../prompts/prompt-registry.js';
import { ResourceRegistry } from '../resources/resource-registry.js';
import { makeFakeConfig } from '../test-utils/config.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import { McpClient, MCPServerStatus } from './mcp-client.js';
import {
  McpBudgetWouldExceedError,
  McpServerSpawnFailedError,
} from './mcp-client-manager.js';
import { removeMCPServerStatus } from './mcp-status.js';
import { McpTransportPool } from './mcp-transport-pool.js';
import { WorkspaceMcpBudget } from './mcp-workspace-budget.js';
import { ToolRegistry } from './tool-registry.js';

interface FakeServer {
  target: string;
  closed: boolean;
}

const fake = vi.hoisted(() => ({
  /** Connections that are open, by the server they reached. */
  live: new Set<{ target: string; closed: boolean }>(),
  /** Connects of a target wait for these, one each, in order. */
  gates: new Map<string, Array<Promise<void>>>(),
  /** Bumped to make a server list other tools from now on. */
  version: new Map<string, number>(),
  connects: [] as string[],
  /** Connects that got as far as an open connection. */
  connected: [] as string[],
  /** How long a connect without a gate takes, and whether it fails. */
  plan: (_target: string): { ticks: number; fail: boolean } => ({
    ticks: 0,
    fail: false,
  }),
}));

vi.mock('@modelcontextprotocol/client', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Client: vi.fn(() => {
    const self: FakeServer & Record<string, unknown> = {
      target: '',
      closed: false,
    };
    let stop: (error: Error) => void = () => {};
    const toolName = () =>
      `${self.target}_v${fake.version.get(self.target) ?? 0}`;
    Object.assign(self, {
      connect: async (transport: {
        target?: string;
        url?: URL;
        _url?: URL;
      }) => {
        const url = transport._url ?? transport.url;
        self.target =
          transport.target ??
          (url ? new URL(String(url)).pathname.slice(1) : 'sdk');
        self.closed = false;
        fake.connects.push(self.target);
        const stopped = new Promise<never>((_, reject) => {
          stop = reject;
        });
        stopped.catch(() => {});
        const gate = fake.gates.get(self.target)?.shift();
        if (gate) await Promise.race([gate, stopped]);
        const plan = fake.plan(self.target);
        for (let i = 0; i < plan.ticks; i++) {
          await Promise.race([
            new Promise((resolve) => setImmediate(resolve)),
            stopped,
          ]);
        }
        if (plan.fail) throw new Error(`${self.target} is down`);
        fake.live.add(self);
        fake.connected.push(self.target);
      },
      close: async () => {
        self.closed = true;
        fake.live.delete(self);
        stop(new Error('Connection closed'));
      },
      registerCapabilities: vi.fn(),
      setRequestHandler: vi.fn(),
      setNotificationHandler: vi.fn(),
      getServerCapabilities: () => ({ tools: {}, resources: {}, prompts: {} }),
      getInstructions: () => `use ${self.target}`,
      readResource: async () => ({ contents: [] }),
      request: async (request: { method: string }) => {
        if (request.method === 'prompts/list') {
          return { prompts: [{ name: toolName() }] };
        }
        if (request.method === 'resources/list') {
          return {
            resources: [{ uri: `x://${toolName()}`, name: toolName() }],
          };
        }
        if (request.method === 'resources/read') return { contents: [] };
        throw Object.assign(new Error('Method not found'), { code: -32601 });
      },
      listResources: async () => ({
        resources: [{ uri: `x://${toolName()}`, name: toolName() }],
      }),
      listPrompts: async () => ({ prompts: [{ name: toolName() }] }),
      listTools: async () => ({ tools: [{ name: toolName() }] }),
    });
    return self;
  }),
}));
vi.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: vi.fn((params: { command: string }) => ({
    target: params.command,
    close: async () => {},
  })),
}));
vi.mock('../mcp/oauth-token-storage.js', () => ({
  MCPOAuthTokenStorage: vi.fn(() => ({ getCredentials: async () => null })),
}));
vi.mock('@google/genai', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  mcpToTool: vi.fn(),
}));

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
/** Lets everything that is not held by a gate run to its end. */
async function settle() {
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 12; j++) await tick();
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

/** Holds the next connect to `target` until `open()` or `fail()`. */
function holdConnect(target: string) {
  let open: () => void = () => {};
  let fail: (error: Error) => void = () => {};
  const gate = new Promise<void>((resolve, reject) => {
    open = resolve;
    fail = reject;
  });
  gate.catch(() => {});
  const queue = fake.gates.get(target) ?? [];
  queue.push(gate);
  fake.gates.set(target, queue);
  return { open, fail: () => fail(new Error(`${target} is down`)) };
}

const stdio = (target: string) => new MCPServerConfig(target);
/** A server on a transport the pool does not share between sessions. */
const http = (target: string) =>
  ({ httpUrl: `http://127.0.0.1:9/${target}` }) as MCPServerConfig;
const sdk = () => ({ type: 'sdk' }) as unknown as MCPServerConfig;

interface Session {
  id: string;
  config: Config;
  registry: ToolRegistry;
  manager: ReturnType<ToolRegistry['getMcpClientManager']>;
  prompts: PromptRegistry;
  resources: ResourceRegistry;
}

function world(options: { cap?: number; drainDelayMs?: number } = {}) {
  const budget = new WorkspaceMcpBudget({
    clientBudget: options.cap ?? 8,
    mode: 'enforce',
  });
  const pool = new McpTransportPool(
    { isTrustedFolder: () => true } as unknown as Config,
    {
      workspaceContext: {} as WorkspaceContext,
      debugMode: false,
      drainDelayMs: options.drainDelayMs ?? 0,
      budget,
    },
  );
  const sessions: Session[] = [];
  /** A session, or another registry of the same session (a sub-agent). */
  const open = (
    id: string,
    mcpServers: Record<string, MCPServerConfig> = {},
  ): Session => {
    const config = makeFakeConfig({ mcpServers, sessionId: id });
    config.setMcpTransportPool(pool);
    const registry = new ToolRegistry(config, undefined, vi.fn());
    const prompts = new PromptRegistry();
    const resources = new ResourceRegistry();
    vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
    vi.spyOn(config, 'getPromptRegistry').mockReturnValue(prompts);
    vi.spyOn(config, 'getResourceRegistry').mockReturnValue(resources);
    const session = {
      id,
      config,
      registry,
      manager: registry.getMcpClientManager(),
      prompts,
      resources,
    };
    sessions.push(session);
    return session;
  };
  /** Ends a session the way the ACP agent does. */
  const close = async (session: Session) => {
    await session.manager.stop();
    pool.releaseSession(session.id);
  };
  return { budget, pool, open, close, sessions };
}

/** The server tools a session can see, e.g. `one_v0`. */
const toolsOf = (session: Session, server = 'srv') =>
  session.registry
    .getAllTools()
    .map((tool) => tool.name)
    .filter((name) => name.startsWith(`mcp__${server}__`))
    .map((name) => name.slice(`mcp__${server}__`.length))
    .sort();
const promptsOf = (session: Session, server = 'srv') =>
  session.prompts.getPromptsByServer(server).map((prompt) => prompt.name);
const resourcesOf = (session: Session, server = 'srv') =>
  session.resources.getResourcesByServer(server).map((r) => r.name);
const openTargets = () => [...fake.live].map((c) => c.target).sort();
const add = (session: Session, target: string, server = 'srv') => {
  const added = session.manager.addRuntimeMcpServer(
    server,
    target === 'sdk' ? sdk() : stdio(target),
    'client',
  );
  // Tests look at a rejection when they get to it.
  added.catch(() => {});
  return added;
};
const remove = (session: Session, server = 'srv') =>
  session.manager.removeRuntimeMcpServer(server, 'client');
const entriesOf = (pool: McpTransportPool, server = 'srv') =>
  pool.getSnapshot().byName[server]?.entrySummary ?? [];

beforeEach(() => {
  fake.live.clear();
  fake.gates.clear();
  fake.version.clear();
  fake.connects.length = 0;
  fake.connected.length = 0;
  fake.plan = () => ({ ticks: 0, fail: false });
  vi.mocked(GenAiLib.mcpToTool).mockImplementation(((client: {
    listTools: () => Promise<{ tools: Array<{ name: string }> }>;
  }) => ({
    tool: async () => ({
      functionDeclarations: (await client.listTools()).tools.map((tool) => ({
        name: tool.name,
        parametersJsonSchema: { type: 'object' },
      })),
    }),
  })) as unknown as typeof GenAiLib.mcpToTool);
});

afterEach(() => {
  for (const name of ['srv', 'other', 'far']) removeMCPServerStatus(name);
  vi.restoreAllMocks();
});

describe('a connection attempt that finishes after the session moved on', () => {
  it('registers nothing after the server was disconnected', async () => {
    const { budget, pool, open } = world();
    const a = open('a');
    const connect = holdConnect('one');
    const added = add(a, 'one');
    await settle();

    await a.registry.disconnectServer('srv');
    connect.open();
    await added.catch(() => {});
    await settle();

    expect(toolsOf(a)).toEqual([]);
    expect(promptsOf(a)).toEqual([]);
    expect(resourcesOf(a)).toEqual([]);
    expect(openTargets()).toEqual([]);
    expect(entriesOf(pool)).toEqual([]);
    expect(budget.getReservedSlots()).toEqual([]);
    expect(a.manager.getServerStatus('srv')).not.toBe(
      MCPServerStatus.CONNECTED,
    );
  });

  it('registers nothing after the server was disabled', async () => {
    const { budget, open } = world();
    const a = open('a', { srv: stdio('one') });
    const connect = holdConnect('one');
    const pass = a.manager.discoverAllMcpToolsIncremental(a.config);
    await settle();

    await a.registry.disableMcpServer('srv');
    connect.open();
    await pass;
    await settle();

    expect(toolsOf(a)).toEqual([]);
    expect(openTargets()).toEqual([]);
    expect(budget.getReservedSlots()).toEqual([]);
  });

  it('registers nothing after the server was removed', async () => {
    const { budget, open } = world();
    const a = open('a');
    const connect = holdConnect('one');
    const added = add(a, 'one');
    await settle();

    await remove(a);
    connect.open();
    await added.catch(() => {});
    await settle();

    expect(toolsOf(a)).toEqual([]);
    expect(a.config.getRuntimeMcpServers()['srv']).toBeUndefined();
    expect(openTargets()).toEqual([]);
    expect(budget.getReservedSlots()).toEqual([]);
    // The add is told that it did not happen.
    await expect(added).rejects.toBeInstanceOf(McpServerSpawnFailedError);
  });

  it('leaves the tools of the server that replaced it', async () => {
    const { budget, open } = world();
    const a = open('a');
    const slow = holdConnect('one');
    const first = add(a, 'one');
    await settle();

    await add(a, 'two');
    expect(toolsOf(a)).toEqual(['two_v0']);
    slow.open();
    await first.catch(() => {});
    await settle();

    expect(toolsOf(a)).toEqual(['two_v0']);
    expect(promptsOf(a)).toEqual(['two_v0']);
    expect(resourcesOf(a)).toEqual(['two_v0']);
    expect(openTargets()).toEqual(['two']);
    expect(budget.getReservedSlots()).toEqual(['srv']);
    expect(a.manager.getServerStatus('srv')).toBe(MCPServerStatus.CONNECTED);
    await expect(first).rejects.toBeInstanceOf(McpServerSpawnFailedError);
  });

  it('does not undo the server that replaced it when it fails', async () => {
    const { open } = world();
    const a = open('a');
    const slow = holdConnect('one');
    const first = add(a, 'one');
    await settle();

    await add(a, 'two');
    slow.fail();
    await expect(first).rejects.toBeInstanceOf(McpServerSpawnFailedError);
    await settle();

    expect(toolsOf(a)).toEqual(['two_v0']);
    expect(a.config.getRuntimeMcpServers()['srv']).toMatchObject({
      command: 'two',
    });
    expect(a.manager.getServerStatus('srv')).toBe(MCPServerStatus.CONNECTED);
    expect(openTargets()).toEqual(['two']);
  });

  it('opens nothing for a session that stopped', async () => {
    const { budget, pool, open, close } = world();
    const a = open('a', { srv: stdio('one') });
    const connect = holdConnect('one');
    const pass = a.manager.discoverAllMcpToolsIncremental(a.config);
    await settle();

    await close(a);
    connect.open();
    await pass;
    await settle();

    expect(toolsOf(a)).toEqual([]);
    expect(openTargets()).toEqual([]);
    expect(entriesOf(pool)).toEqual([]);
    expect(budget.getReservedSlots()).toEqual([]);

    // Whatever still runs for the stopped session cannot acquire again.
    await a.manager.discoverAllMcpToolsIncremental(a.config);
    await a.manager.restorePooledConnection('srv');
    await settle();
    expect(openTargets()).toEqual([]);
    expect(toolsOf(a)).toEqual([]);
  });

  it('keeps the attempt for another session that still waits for it', async () => {
    const { open } = world();
    const a = open('a');
    const b = open('b');
    const connect = holdConnect('one');
    const first = add(a, 'one');
    const second = add(b, 'one');
    await settle();

    await remove(a);
    connect.open();
    await second;
    await first.catch(() => {});

    expect(fake.connects).toEqual(['one']);
    expect(toolsOf(a)).toEqual([]);
    expect(toolsOf(b)).toEqual(['one_v0']);
    expect(openTargets()).toEqual(['one']);
  });

  it('follows the last of two overlapping discovery passes', async () => {
    const { open } = world();
    const a = open('a', { srv: stdio('one') });
    const connect = holdConnect('one');
    const first = a.manager.discoverAllMcpToolsIncremental(a.config);
    await settle();

    a.config.setExcludedMcpServers(['srv']);
    const second = a.manager.discoverAllMcpToolsIncremental(a.config);
    connect.open();
    await Promise.all([first, second]);
    await settle();

    expect(toolsOf(a)).toEqual([]);
    expect(openTargets()).toEqual([]);
  });

  it('does not connect a server that is being disabled', async () => {
    const { open } = world();
    const a = open('a', { srv: stdio('one') });
    await a.manager.discoverAllMcpToolsIncremental(a.config);

    const disabled = a.registry.disableMcpServer('srv');
    const pass = a.manager.discoverAllMcpToolsIncremental(a.config);
    const added = add(a, 'two');
    await Promise.all([disabled, pass, added.catch(() => {})]);
    await settle();

    expect(a.config.isMcpServerDisabled('srv')).toBe(true);
    expect(toolsOf(a)).toEqual([]);
    expect(openTargets()).toEqual([]);
    await expect(added).rejects.toThrow(/excludedMcpServers/);
  });

  it('keeps the server added while the removed one was still closing', async () => {
    const { budget, open } = world({ cap: 1 });
    const a = open('a');
    await add(a, 'sdk');

    const removed = remove(a);
    const added = add(a, 'one');
    await Promise.all([removed, added]);
    await settle();

    expect(toolsOf(a)).toEqual(['one_v0']);
    expect(openTargets()).toEqual(['one']);
    expect(budget.getReservedSlots()).toEqual(['srv']);
    expect(a.manager.getServerStatus('srv')).toBe(MCPServerStatus.CONNECTED);

    const disconnected = a.registry.disconnectServer('srv');
    const again = add(a, 'sdk');
    await Promise.all([disconnected, again]);
    await settle();
    expect(toolsOf(a)).toEqual(['sdk_v0']);
    expect(openTargets()).toEqual(['sdk']);
    expect(budget.getReservedSlots()).toEqual(['srv']);
  });

  it('leaves nothing open when a server is restarted while it connects', async () => {
    const { pool, budget, open } = world();
    const a = open('a');
    const connect = holdConnect('one');
    const added = a.manager.addRuntimeMcpServer('srv', http('one'), 'client');
    added.catch(() => {});
    await settle();

    await expect(pool.restartByName('srv')).resolves.toMatchObject([
      { restarted: false },
    ]);
    await remove(a);
    connect.open();
    await settle();

    expect(fake.connects).toEqual(['one']);
    expect(openTargets()).toEqual([]);
    expect(budget.getReservedSlots()).toEqual([]);
  });

  it('stops a local server at once, and lets a remote one finish connecting so that its session can be ended', async () => {
    const { open } = world();
    const a = open('a');
    const local = holdConnect('one');
    const remote = holdConnect('two');
    add(a, 'one');
    a.manager.addRuntimeMcpServer('far', http('two'), 'client').catch(() => {});
    await settle();

    await remove(a);
    await a.manager.removeRuntimeMcpServer('far', 'client');
    await settle();
    local.open();
    remote.open();
    await settle();

    // The process was killed while it started; the remote handshake went
    // through and was then closed properly.
    expect(fake.connected).toEqual(['two']);
    expect(openTargets()).toEqual([]);
    expect(toolsOf(a)).toEqual([]);
    expect(toolsOf(a, 'far')).toEqual([]);
  });

  it('joins a second request for the same server instead of connecting twice', async () => {
    const { open } = world();
    const a = open('a', { srv: stdio('one') });
    const connect = holdConnect('one');
    const first = a.manager.discoverAllMcpToolsIncremental(a.config);
    const second = a.manager.discoverAllMcpToolsIncremental(a.config);
    await settle();
    connect.open();
    await Promise.all([first, second]);

    expect(fake.connects).toEqual(['one']);
    expect(toolsOf(a)).toEqual(['one_v0']);
  });
});

describe('a session keeps what it asked for', () => {
  it('keeps the tools of a connected server that is enabled again', async () => {
    const { open } = world();
    const a = open('a', { srv: stdio('one') });
    await a.manager.discoverAllMcpToolsIncremental(a.config);
    expect(toolsOf(a)).toEqual(['one_v0']);

    await a.registry.discoverToolsForServer('srv');

    expect(toolsOf(a)).toEqual(['one_v0']);
    expect(promptsOf(a)).toEqual(['one_v0']);
    expect(resourcesOf(a)).toEqual(['one_v0']);
    expect(fake.connects).toEqual(['one']);
  });

  it('shows the tools again after a full rediscovery', async () => {
    const { open } = world();
    const a = open('a', { srv: stdio('one') });
    await a.registry.discoverMcpTools();
    await a.registry.discoverMcpTools();

    expect(toolsOf(a)).toEqual(['one_v0']);
    expect(fake.connects).toEqual(['one']);
  });

  it('gets the new tools of a restarted server', async () => {
    const { pool, open } = world();
    const a = open('a', { srv: stdio('one') });
    const b = open('b', { srv: stdio('one') });
    await a.manager.discoverAllMcpToolsIncremental(a.config);
    await b.manager.discoverAllMcpToolsIncremental(b.config);

    fake.version.set('one', 1);
    await pool.restartByName('srv');
    await settle();

    expect(toolsOf(a)).toEqual(['one_v1']);
    expect(toolsOf(b)).toEqual(['one_v1']);
    expect(openTargets()).toEqual(['one']);
  });

  it('connects again when asked after its connection was lost for good', async () => {
    const { open } = world();
    const a = open('a', { srv: stdio('one') });
    await a.manager.discoverAllMcpToolsIncremental(a.config);
    const down = holdConnect('one');
    const restart = a.registry.discoverToolsForServer('srv', true);
    restart.catch(() => {});
    await settle();
    down.fail();
    await restart.catch(() => {});
    await settle();
    expect(toolsOf(a)).toEqual([]);
    expect(a.manager.getServerStatus('srv')).not.toBe(
      MCPServerStatus.CONNECTED,
    );

    await a.manager.restorePooledConnection('srv');

    expect(toolsOf(a)).toEqual(['one_v0']);
    expect(a.manager.getServerStatus('srv')).toBe(MCPServerStatus.CONNECTED);
    expect(openTargets()).toEqual(['one']);
  });

  it('reads a resource of a lost server through the pool again', async () => {
    const { budget, pool, open } = world({ cap: 1 });
    const a = open('a', { srv: stdio('one') });
    const b = open('b', { srv: stdio('one') });
    await a.manager.discoverAllMcpToolsIncremental(a.config);
    await b.manager.discoverAllMcpToolsIncremental(b.config);
    await a.manager.disconnectServer('srv');
    expect(toolsOf(a)).toEqual([]);

    await a.manager.readResource('srv', 'x://one_v0');

    // No connection of its own next to the shared one.
    expect(fake.connects).toEqual(['one']);
    expect(entriesOf(pool)).toMatchObject([{ refs: 2 }]);
    expect(toolsOf(a)).toEqual(['one_v0']);
    expect(a.manager.getMcpDirectClientCount()).toBe(0);
    expect(budget.getReservedSlots()).toEqual(['srv']);
  });

  it('can be closed and loaded again under the same id', async () => {
    const { pool, open, close } = world();
    const first = open('a', { srv: stdio('one') });
    await first.manager.discoverAllMcpToolsIncremental(first.config);
    await close(first);
    // One close path releases a session the pool no longer knows.
    pool.releaseSession('a');

    const again = open('a', { srv: stdio('one') });
    await again.manager.discoverAllMcpToolsIncremental(again.config);

    expect(toolsOf(again)).toEqual(['one_v0']);
    expect(openTargets()).toEqual(['one']);
  });
});

describe('sessions do not damage each other', () => {
  it('keeps the connection of a session whose sub-agent finished', async () => {
    const { pool, open } = world();
    const parent = open('a', { srv: stdio('one') });
    await parent.manager.discoverAllMcpToolsIncremental(parent.config);
    // A sub-agent has registries of its own under the parent's session id.
    const subAgent = open('a', { srv: stdio('one') });
    await subAgent.manager.discoverAllMcpToolsIncremental(subAgent.config);
    expect(toolsOf(subAgent)).toEqual(['one_v0']);

    await subAgent.manager.stop();
    await settle();

    expect(toolsOf(subAgent)).toEqual([]);
    expect(toolsOf(parent)).toEqual(['one_v0']);
    expect(openTargets()).toEqual(['one']);
    expect(entriesOf(pool)).toMatchObject([{ refs: 1 }]);

    fake.version.set('one', 1);
    await pool.restartByName('srv');
    await settle();
    expect(toolsOf(parent)).toEqual(['one_v1']);
  });

  it('leaves the other session its server when one removes or replaces it', async () => {
    const { budget, open } = world();
    const a = open('a');
    const b = open('b');
    await add(a, 'one');
    await add(b, 'one');

    await add(a, 'two');
    expect(toolsOf(b)).toEqual(['one_v0']);
    await remove(a);
    await settle();

    expect(toolsOf(a)).toEqual([]);
    expect(toolsOf(b)).toEqual(['one_v0']);
    expect(openTargets()).toEqual(['one']);
    expect(budget.getReservedSlots()).toEqual(['srv']);
    expect(b.manager.getServerStatus('srv')).toBe(MCPServerStatus.CONNECTED);
  });
});

describe('the limit on MCP servers', () => {
  it('counts a server until its last user gave it up', async () => {
    const { budget, open } = world({ cap: 1 });
    const a = open('a');
    const b = open('b');
    await add(a, 'one');
    await add(b, 'one');

    await remove(a);
    await settle();
    expect(budget.getReservedSlots()).toEqual(['srv']);
    await expect(add(a, 'four', 'other')).rejects.toBeInstanceOf(
      McpBudgetWouldExceedError,
    );
    expect(a.config.getRuntimeMcpServers()['other']).toBeUndefined();

    await remove(b);
    await settle();
    await add(a, 'four', 'other');
    expect(toolsOf(a, 'other')).toEqual(['four_v0']);
    expect(budget.getReservedSlots()).toEqual(['other']);
  });

  it('gives the slot of a server nobody uses to the next one at once', async () => {
    // The removed server's connection lingers for a while so that a session
    // which wants it back need not start it again.
    const { budget, open } = world({ cap: 1, drainDelayMs: 60_000 });
    const a = open('a');
    await add(a, 'one');
    await remove(a);
    expect(openTargets()).toEqual(['one']);

    await add(a, 'four', 'other');
    await settle();

    expect(toolsOf(a, 'other')).toEqual(['four_v0']);
    expect(openTargets()).toEqual(['four']);
    expect(budget.getReservedSlots()).toEqual(['other']);
  });

  it('frees the slot of an attempt that was given up or failed', async () => {
    const { budget, open } = world({ cap: 1 });
    const a = open('a');
    const slow = holdConnect('one');
    const first = add(a, 'one');
    await settle();
    await remove(a);
    await add(a, 'four', 'other');
    slow.open();
    await first.catch(() => {});
    await settle();
    expect(budget.getReservedSlots()).toEqual(['other']);

    await remove(a, 'other');
    await settle();
    const down = holdConnect('one');
    const failing = add(a, 'one');
    await settle();
    down.fail();
    await expect(failing).rejects.toBeInstanceOf(McpServerSpawnFailedError);
    expect(budget.getReservedSlots()).toEqual([]);
  });

  it('keeps the slot of a name while it changes between a shared and a session-owned server', async () => {
    const { budget, open } = world({ cap: 1 });
    const a = open('a');
    await add(a, 'one');

    await add(a, 'sdk');
    await settle();
    expect(toolsOf(a)).toEqual(['sdk_v0']);
    expect(openTargets()).toEqual(['sdk']);
    expect(budget.getReservedSlots()).toEqual(['srv']);

    await add(a, 'one');
    await settle();
    expect(toolsOf(a)).toEqual(['one_v0']);
    expect(openTargets()).toEqual(['one']);
    expect(budget.getReservedSlots()).toEqual(['srv']);

    await remove(a);
    await settle();
    expect(openTargets()).toEqual([]);
    expect(budget.getReservedSlots()).toEqual([]);
  });

  it("keeps a session-owned server's slot when a shared server of that name closes", async () => {
    const { budget, open } = world({ cap: 1 });
    const a = open('a');
    const b = open('b');
    await add(b, 'sdk');
    await add(a, 'one');
    expect(budget.getReservedSlots()).toEqual(['srv']);

    await remove(a);
    await settle();
    expect(openTargets()).toEqual(['sdk']);
    expect(budget.getReservedSlots()).toEqual(['srv']);
    await expect(add(a, 'four', 'other')).rejects.toBeInstanceOf(
      McpBudgetWouldExceedError,
    );

    await remove(b);
    await settle();
    expect(budget.getReservedSlots()).toEqual([]);
  });

  it('leaves nothing open or reserved when every session has ended', async () => {
    const { budget, pool, open, close } = world();
    const a = open('a', { srv: stdio('one') });
    const b = open('b');
    await a.manager.discoverAllMcpToolsIncremental(a.config);
    await add(b, 'two');
    await add(b, 'sdk', 'other');
    const slow = holdConnect('four');
    const pending = add(a, 'four', 'other');
    await settle();

    await close(a);
    await close(b);
    slow.open();
    await pending.catch(() => {});
    await settle();

    expect(openTargets()).toEqual([]);
    expect(pool.getSnapshot().total).toBe(0);
    expect(budget.getReservedSlots()).toEqual([]);
  });
});

describe('what a session reports', () => {
  it('lists instructions and event subscriptions only of the connection it holds', async () => {
    vi.spyOn(McpClient.prototype, 'getEvents').mockImplementation(function (
      this: McpClient,
    ) {
      return {
        client: {} as never,
        connectionId: this.getInstructions() as never,
        connected: this.getStatus() === MCPServerStatus.CONNECTED,
      };
    });
    const { pool, open } = world();
    const a = open('a');
    const eventsOf = () =>
      Object.fromEntries(
        [...a.manager.getEventsClients()].map(([name, events]) => [
          name,
          `${events.connectionId}${events.connected ? '' : ' (down)'}`,
        ]),
      );

    await add(a, 'one');
    expect(eventsOf()).toEqual({ srv: 'use one' });
    expect(a.manager.getServerInstructions().get('srv')).toBe('use one');

    // Kept: the same request again.
    await add(a, 'one');
    expect(eventsOf()).toEqual({ srv: 'use one' });

    // Replaced, with the old attempt still running.
    const slow = holdConnect('two');
    const replacing = add(a, 'two');
    await settle();
    expect(eventsOf()).toEqual({});
    slow.open();
    await replacing;
    expect(eventsOf()).toEqual({ srv: 'use two' });
    expect(a.manager.getServerInstructions().get('srv')).toBe('use two');

    // Restarted.
    await pool.restartByName('srv');
    await settle();
    expect(eventsOf()).toEqual({ srv: 'use two' });

    // Given up.
    await a.registry.disconnectServer('srv');
    expect(eventsOf()).toEqual({});
    expect(a.manager.getServerInstructions().has('srv')).toBe(false);
  });

  it('does not count a server it gave up', async () => {
    const { open } = world();
    const a = open('a');
    const b = open('b');
    await add(a, 'one');
    await add(b, 'one');
    expect(a.manager.getMcpClientAccounting().total).toBe(1);

    await remove(a);

    expect(a.manager.getMcpClientAccounting().total).toBe(0);
    expect(b.manager.getMcpClientAccounting().total).toBe(1);
  });
});

describe('any order of requests', () => {
  const targetOf = (config: MCPServerConfig | undefined) =>
    !config
      ? null
      : (config as { type?: string }).type === 'sdk'
        ? 'sdk'
        : (config.command ?? null);
  /** The server a session asked for under 'srv', if any. */
  const wantOf = (session: Session) =>
    session.config.isMcpServerDisabled('srv')
      ? null
      : targetOf(session.config.getMcpServers()?.['srv']);

  async function sequence(seed: number): Promise<string[]> {
    let state = (seed * 2654435761) >>> 0 || 1;
    const random = (n: number) => {
      state ^= state << 13;
      state >>>= 0;
      state ^= state >>> 17;
      state ^= state << 5;
      state >>>= 0;
      return state % n;
    };
    // Each sequence is judged on its own.
    fake.live.clear();
    const { budget, pool, open, close, sessions } = world({ cap: 2 });
    const a = open('a', random(2) ? { srv: stdio('cfg') } : {});
    const b = open('b');
    const closed = new Set<Session>();
    let connects = 0;
    fake.plan = () => {
      connects += 1;
      const roll = (seed * 31 + connects * 7919) % 97;
      return { ticks: roll % 5, fail: roll % 11 === 0 };
    };

    const steps: string[] = [];
    const running: Array<Promise<unknown>> = [];
    const run = (name: string, work: Promise<unknown>) => {
      steps.push(name);
      running.push(work.catch(() => {}));
    };
    const length = 2 + random(7);
    for (let i = 0; i < length; i++) {
      const session = random(3) === 0 ? b : a;
      if (closed.has(session)) continue;
      const { id, config, manager, registry } = session;
      const pick = random(14);
      if (pick <= 3) {
        const target = ['one', 'two', 'sdk', 'one'][pick]!;
        run(`${id}:add ${target}`, add(session, target));
      } else if (pick === 4) run(`${id}:remove`, remove(session));
      else if (pick === 5) {
        run(`${id}:disconnect`, registry.disconnectServer('srv'));
      } else if (pick === 6) {
        run(`${id}:disable`, registry.disableMcpServer('srv'));
      } else if (pick === 7) {
        config.setExcludedMcpServers([]);
        run(`${id}:enable`, registry.discoverToolsForServer('srv'));
      } else if (pick === 8) {
        run(`${id}:pass`, manager.discoverAllMcpToolsIncremental(config));
      } else if (pick === 9) run(`${id}:full`, registry.discoverMcpTools());
      else if (pick === 10) {
        run(`${id}:restore`, manager.restorePooledConnection('srv'));
      } else if (pick === 11) {
        // Not while the session's server is its own client: a read that
        // meets such a client mid-connect connects it a second time. That
        // path belongs to sessions without a pool as well and is left alone.
        if (wantOf(session) === 'sdk') continue;
        run(`${id}:read`, manager.readResource('srv', 'x://y'));
      } else if (pick === 12) run('restart', pool.restartByName('srv'));
      else if (session === b) {
        closed.add(b);
        run('b:close', close(b));
      }
      for (let gap = random(4); gap > 0; gap--) await tick();
    }
    await Promise.all(running);
    await settle();

    const problems: string[] = [];
    const check = (ok: boolean, problem: string) => {
      if (!ok) problems.push(`${problem} [seed ${seed}: ${steps.join(', ')}]`);
    };
    const live = sessions.filter((session) => !closed.has(session));
    for (const session of live) {
      const want = wantOf(session);
      const shown = [
        ...toolsOf(session),
        ...promptsOf(session),
        ...resourcesOf(session),
      ];
      check(
        shown.every((name) => want !== null && name === `${want}_v0`),
        `${session.id} wants ${want} and shows ${shown.join()}`,
      );
      const clients = session.registry
        .getAllTools()
        .filter((tool) => tool.name.startsWith('mcp__srv__'))
        .map(
          (tool) => (tool as unknown as { mcpClient: FakeServer }).mcpClient,
        );
      check(
        clients.every((client) => fake.live.has(client)),
        `${session.id} shows a tool of a closed connection`,
      );
      check(
        session.manager.getServerStatus('srv') !== MCPServerStatus.CONNECTED ||
          toolsOf(session).length > 0,
        `${session.id} reports a server as connected that it does not show`,
      );
    }
    const held =
      pool.getSnapshot().total +
      live.reduce((n, s) => n + s.manager.getMcpDirectClientCount(), 0);
    check(
      fake.live.size <= held,
      `${fake.live.size} connections open, ${held} held`,
    );
    check(
      entriesOf(pool).length === 0 || budget.getReservedSlots().includes('srv'),
      'a pool connection without a slot',
    );

    // Nothing left over keeps a session from getting what it asks for.
    fake.plan = () => ({ ticks: 0, fail: false });
    for (const session of live) {
      await session.manager.discoverAllMcpToolsIncremental(session.config);
    }
    await settle();
    for (const session of live) {
      const want = wantOf(session);
      check(
        toolsOf(session).join() === (want ? `${want}_v0` : ''),
        `${session.id} wants ${want} and after a discovery shows ${toolsOf(session).join() || 'nothing'}`,
      );
    }

    for (const session of live) await close(session);
    await settle();
    check(
      fake.live.size === 0,
      'a connection is open after every session ended',
    );
    check(pool.getSnapshot().total === 0, 'the pool is not empty at the end');
    check(
      budget.getReservedSlots().length === 0,
      `slots left at the end: ${budget.getReservedSlots().join()}`,
    );
    removeMCPServerStatus('srv');
    return problems;
  }

  it('leaves every session with what it last asked for', async () => {
    const problems: string[] = [];
    for (let seed = 1; seed <= 300; seed++) {
      problems.push(...(await sequence(seed)));
    }
    expect(problems).toEqual([]);
  }, 120_000);
});
