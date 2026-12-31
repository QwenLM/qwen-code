/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { JSONRPCMessage } from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MCPServerConfig, type Config } from '../config/config.js';
import type { PromptRegistry } from '../prompts/prompt-registry.js';
import type { ResourceRegistry } from '../resources/resource-registry.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import { McpClient, MCPServerStatus } from './mcp-client.js';
import {
  addMCPStatusChangeListener,
  getMCPServerLastError,
  removeMCPServerStatus,
  removeMCPStatusChangeListener,
} from './mcp-status.js';
import type { DiscoveredMCPTool } from './mcp-tool.js';
import { McpTransportPool } from './mcp-transport-pool.js';
import type { ToolRegistry } from './tool-registry.js';

vi.mock('./pid-descendants.js', () => ({
  listDescendantPids: vi.fn().mockResolvedValue([]),
  sigtermPids: vi.fn().mockReturnValue(0),
}));

/** What the scripted server does; tests change it while connected. */
interface ServerScript {
  /** Declare `tools.listChanged` in the server's capabilities. */
  declare: boolean;
  /** How a 2026-07-28 server answers `subscriptions/listen`; `exit` closes the transport instead. */
  listen: 'ack' | 'refuse' | 'exit';
  tools: string[];
  /** `tools/list` answers with an error while set. */
  failList: boolean;
  /** Each `tools/list` waits for this before it answers. */
  holdList?: Promise<void>;
  /** `prompts/list` waits for this before it answers. */
  holdPrompts?: Promise<void>;
}

interface ScriptedTransport {
  script: ServerScript;
  listCalls: number;
  listenRequests: number;
  /** Sends `notifications/tools/list_changed`, on the listen stream when there is one. */
  notifyToolsChanged(): void;
  /** The server process exits. */
  close(): Promise<void>;
}

const SUBSCRIPTION_ID_KEY = 'io.modelcontextprotocol/subscriptionId';
const transports = vi.hoisted((): ScriptedTransport[] => []);
const nextScript = vi.hoisted(() => ({ value: undefined as unknown }));

// Stands in for the stdio child, so the real SDK client negotiates with a
// scripted server: the 2025-era `initialize`, or the 2026-07-28
// `server/discover` and `subscriptions/listen`.
vi.mock('@modelcontextprotocol/client/stdio', async () => {
  const { PassThrough } = await import('node:stream');
  class StdioClientTransport {
    onclose?: () => void;
    onerror?: (error: Error) => void;
    onmessage?: (message: JSONRPCMessage) => void;
    readonly stderr = new PassThrough();
    readonly script = nextScript.value as ServerScript;
    listCalls = 0;
    listenRequests = 0;
    private listenId?: string;
    // The session transport of a 2026-07-28 connection never sees
    // `server/discover`: the SDK adopts the answer of a short-lived probe.
    private legacy = false;
    private closed = false;

    constructor() {
      transports.push(this as unknown as ScriptedTransport);
    }

    async start(): Promise<void> {}

    private reply(message: JSONRPCMessage): void {
      queueMicrotask(() => {
        if (!this.closed) this.onmessage?.(message);
      });
    }

    notifyToolsChanged(): void {
      this.reply({
        jsonrpc: '2.0',
        method: 'notifications/tools/list_changed',
        ...(this.listenId && {
          params: { _meta: { [SUBSCRIPTION_ID_KEY]: this.listenId } },
        }),
      } as JSONRPCMessage);
    }

    async send(message: JSONRPCMessage): Promise<void> {
      if (!('id' in message) || !('method' in message)) return;
      const { id, method } = message;
      const capabilities = {
        tools: this.script.declare ? { listChanged: true } : {},
      };
      // The SDK rejects 2026-07-28 results without `resultType` and cache
      // hints.
      const result = (value: object) =>
        this.reply({
          jsonrpc: '2.0',
          id,
          result: this.legacy
            ? value
            : {
                resultType: 'complete',
                ttlMs: 60_000,
                cacheScope: 'private',
                ...value,
              },
        } as JSONRPCMessage);
      const error = (code: number, text: string) =>
        this.reply({
          jsonrpc: '2.0',
          id,
          error: { code, message: text },
        } as JSONRPCMessage);
      switch (method) {
        case 'server/discover':
          return this.reply({
            jsonrpc: '2.0',
            id,
            result: {
              supportedVersions: ['2026-07-28'],
              capabilities,
              ttlMs: 60_000,
              cacheScope: 'private',
            },
          } as JSONRPCMessage);
        case 'initialize':
          this.legacy = true;
          return result({
            protocolVersion: '2025-06-18',
            capabilities,
            serverInfo: { name: 'scripted', version: '1.0.0' },
          });
        case 'subscriptions/listen': {
          this.listenRequests += 1;
          if (this.script.listen === 'refuse') {
            return error(-32603, 'listen streams are not available');
          }
          if (this.script.listen === 'exit') {
            queueMicrotask(() => void this.close());
            return;
          }
          this.listenId = String(id);
          const params = (message as { params?: { notifications?: unknown } })
            .params;
          return this.reply({
            jsonrpc: '2.0',
            method: 'notifications/subscriptions/acknowledged',
            params: {
              _meta: { [SUBSCRIPTION_ID_KEY]: this.listenId },
              notifications: params?.notifications ?? {},
            },
          } as JSONRPCMessage);
        }
        case 'tools/list': {
          this.listCalls += 1;
          const names = [...this.script.tools];
          const failed = this.script.failList;
          await this.script.holdList;
          if (failed) return error(-32603, 'tools/list is unavailable');
          return result({
            tools: names.map((name) => ({
              name,
              description: `tool ${name}`,
              inputSchema: { type: 'object', properties: {} },
            })),
          });
        }
        case 'prompts/list':
          await this.script.holdPrompts;
          return result({ prompts: [] });
        case 'resources/list':
          return result({ resources: [] });
        default:
          return result({});
      }
    }

    async close(): Promise<void> {
      this.closed = true;
      this.onclose?.();
    }
  }
  return { StdioClientTransport };
});

const LEGACY = { command: 'scripted-server' } as MCPServerConfig;
const MODERN = {
  command: 'scripted-server',
  versionNegotiation: 'auto',
} as MCPServerConfig;
const cliConfig = {
  getMcpToolIdleTimeoutMs: () => undefined,
} as unknown as Config;

const serverNames: string[] = [];

function names(tools: DiscoveredMCPTool[]): string[] {
  return tools.map((tool) => tool.serverToolName);
}

/** Lets queued replies and promise callbacks run. */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const workspaceContext = {
  getDirectories: () => [],
  onDirectoriesChanged: () => () => {},
} as unknown as WorkspaceContext;

function setScript(script: Partial<ServerScript>): void {
  nextScript.value = {
    declare: true,
    listen: 'ack',
    tools: ['a'],
    failList: false,
    ...script,
  } satisfies ServerScript;
}

function nextServerName(): string {
  const serverName = `tools-list-changed-${serverNames.length}`;
  serverNames.push(serverName);
  return serverName;
}

function newClient(config: MCPServerConfig, script: Partial<ServerScript>) {
  setScript(script);
  const serverName = nextServerName();
  const client = new McpClient(
    serverName,
    config,
    {} as ToolRegistry,
    {} as PromptRegistry,
    workspaceContext,
    false,
  );
  return { client, serverName };
}

/** One session's registries, recording what the pool applies to them. */
function sessionRegistries() {
  const registered: string[] = [];
  const replaced: string[][] = [];
  const tools = {
    registerTool: (tool: DiscoveredMCPTool) => {
      registered.push(tool.serverToolName);
    },
    removeMcpToolsByServer: () => {
      registered.length = 0;
    },
    replaceMcpToolsByServer: (_: string, list: DiscoveredMCPTool[]) => {
      replaced.push(names(list));
    },
    mcpStatusIsolated: false,
  } as unknown as ToolRegistry;
  const prompts = {
    registerPrompt: () => {},
    removePromptsByServer: () => {},
  } as unknown as PromptRegistry;
  const resources = {
    registerResource: () => {},
    removeResourcesByServer: () => {},
  } as unknown as ResourceRegistry;
  return { registered, replaced, tools, prompts, resources };
}

/** Connects, runs the initial discovery and installs `apply`, as an owner does. */
async function connectAndDiscover(
  config: MCPServerConfig,
  script: Partial<ServerScript> = {},
) {
  const { client, serverName } = newClient(config, script);
  await client.connect();
  const server = transports[transports.length - 1];
  const initial = await client.discoverAndReturn(cliConfig, {
    applyConfigFilters: false,
  });
  const applied: string[][] = [];
  client.onToolsListChanged((tools) => applied.push(names(tools)));
  return { client, serverName, server, initial, applied };
}

afterEach(() => {
  for (const name of serverNames.splice(0)) {
    removeMCPServerStatus(name);
  }
  transports.length = 0;
});

describe('McpClient tool refresh on notifications/tools/list_changed', () => {
  it('lists the tools again when a legacy server reports a change', async () => {
    const { server, initial, applied } = await connectAndDiscover(LEGACY);
    expect(names(initial.tools)).toEqual(['a']);

    server.script.tools = ['a', 'b'];
    server.notifyToolsChanged();
    await vi.waitFor(() => expect(applied).toEqual([['a', 'b']]));

    expect(server.listCalls).toBe(2);
  });

  it("applies the server's trust, alwaysLoadTools and tool filters to the new listing", async () => {
    const { client } = newClient(
      {
        ...LEGACY,
        trust: true,
        alwaysLoadTools: true,
        excludeTools: ['hidden'],
      } as MCPServerConfig,
      {},
    );
    await client.connect();
    const server = transports[transports.length - 1];
    await client.discoverAndReturn(cliConfig);
    const applied: DiscoveredMCPTool[][] = [];
    client.onToolsListChanged((tools) => applied.push(tools));

    server.script.tools = ['a', 'hidden', 'b'];
    server.notifyToolsChanged();
    await vi.waitFor(() => expect(applied).toHaveLength(1));

    expect(applied.map(names)).toEqual([['a', 'b']]);
    expect(applied[0].every((tool) => tool.trust === true)).toBe(true);
    expect(applied[0].every((tool) => tool.alwaysLoad)).toBe(true);
  });

  it('also refreshes a legacy server that does not declare the capability', async () => {
    const { server, applied } = await connectAndDiscover(LEGACY, {
      declare: false,
    });

    server.script.tools = ['b'];
    server.notifyToolsChanged();
    await vi.waitFor(() => expect(applied).toEqual([['b']]));
  });

  it('keeps the tools and the status when listing them again fails', async () => {
    const { client, serverName, server, applied } =
      await connectAndDiscover(LEGACY);

    server.script.failList = true;
    server.notifyToolsChanged();
    await vi.waitFor(() => expect(server.listCalls).toBe(2));

    server.script.failList = false;
    server.script.tools = ['a', 'b'];
    server.notifyToolsChanged();
    await vi.waitFor(() => expect(applied).toHaveLength(1));

    // Listings run one at a time, so the failed one ended before this one.
    expect(applied).toEqual([['a', 'b']]);
    expect(server.listCalls).toBe(3);
    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
    expect(getMCPServerLastError(serverName)).toBeUndefined();
  });

  it('folds a burst of notifications into one more listing', async () => {
    const { server, applied } = await connectAndDiscover(LEGACY);
    const hold = deferred();
    server.script.holdList = hold.promise;
    server.script.tools = ['a', 'b'];

    server.notifyToolsChanged();
    await vi.waitFor(() => expect(server.listCalls).toBe(2));
    for (let i = 0; i < 10; i++) server.notifyToolsChanged();
    await settle();
    hold.resolve();
    await vi.waitFor(() => expect(applied).toHaveLength(2));
    await settle();

    expect(server.listCalls).toBe(3);
    expect(applied).toEqual([
      ['a', 'b'],
      ['a', 'b'],
    ]);
  });

  it('keeps a change reported during the initial discovery', async () => {
    const holdPrompts = deferred();
    const { client } = newClient(LEGACY, { holdPrompts: holdPrompts.promise });
    await client.connect();
    const server = transports[transports.length - 1];

    const discovery = client.discoverAndReturn(cliConfig, {
      applyConfigFilters: false,
    });
    await vi.waitFor(() => expect(server.listCalls).toBe(1));
    await settle();
    // The first tools/list has answered; the rest of discovery still runs.
    server.script.tools = ['a', 'b'];
    server.notifyToolsChanged();
    await settle();
    holdPrompts.resolve();
    const initial = await discovery;
    expect(names(initial.tools)).toEqual(['a']);

    const applied: string[][] = [];
    client.onToolsListChanged((tools) => applied.push(names(tools)));
    await vi.waitFor(() => expect(applied).toEqual([['a', 'b']]));
  });

  it('applies nothing when the client disconnects during a listing', async () => {
    const { client, server, applied } = await connectAndDiscover(LEGACY);
    const hold = deferred();
    server.script.holdList = hold.promise;
    server.script.tools = ['a', 'b'];
    server.notifyToolsChanged();
    await vi.waitFor(() => expect(server.listCalls).toBe(2));

    await client.disconnect();
    hold.resolve();
    await settle();

    expect(server.listCalls).toBe(2);
    expect(applied).toEqual([]);
  });

  it('applies nothing from a connection that dropped, and refreshes on the next one', async () => {
    // Undeclared: only the handler McpClient registers itself serves the
    // second connection of the same SDK client.
    const { client, server, applied } = await connectAndDiscover(LEGACY, {
      declare: false,
    });
    const hold = deferred();
    server.script.holdList = hold.promise;
    server.notifyToolsChanged();
    await vi.waitFor(() => expect(server.listCalls).toBe(2));
    server.script.holdList = undefined;

    // The server process exits with the listing unanswered; the owner
    // reconnects, discovers again and installs its apply function again.
    await server.close();
    await client.connect();
    const next = transports[transports.length - 1];
    await client.discoverAndReturn(cliConfig, { applyConfigFilters: false });
    const appliedNext: string[][] = [];
    client.onToolsListChanged((tools) => appliedNext.push(names(tools)));
    hold.resolve();
    await settle();

    next.script.tools = ['a', 'b'];
    next.notifyToolsChanged();
    await vi.waitFor(() => expect(appliedNext).toEqual([['a', 'b']]));

    expect(applied).toEqual([]);
  });
});

describe('McpClient tool refresh on 2026-07-28 connections', () => {
  it('opens a listen stream at connect and refreshes on its notifications', async () => {
    const { server, applied } = await connectAndDiscover(MODERN);
    expect(server.listenRequests).toBe(1);

    server.script.tools = ['a', 'b'];
    server.notifyToolsChanged();
    await vi.waitFor(() => expect(applied).toEqual([['a', 'b']]));
  });

  it('opens no listen stream when the server does not declare the capability', async () => {
    const { server } = await connectAndDiscover(MODERN, { declare: false });
    expect(server.listenRequests).toBe(0);
  });

  it('stays connected, without passing through disconnected, when the server refuses the stream', async () => {
    const { client, serverName } = newClient(MODERN, { listen: 'refuse' });
    const statuses: MCPServerStatus[] = [];
    const listener = (name: string, status: MCPServerStatus | undefined) => {
      if (name === serverName && status !== undefined) statuses.push(status);
    };
    addMCPStatusChangeListener(listener);
    try {
      await client.connect();
    } finally {
      removeMCPStatusChangeListener(listener);
    }

    expect(transports[transports.length - 1].listenRequests).toBe(1);
    expect(statuses).toEqual([
      MCPServerStatus.CONNECTING,
      MCPServerStatus.CONNECTED,
    ]);
    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
  });

  it('fails the connect when the server exits before acknowledging the stream', async () => {
    const { client, serverName } = newClient(MODERN, { listen: 'exit' });
    const statuses: MCPServerStatus[] = [];
    const listener = (name: string, status: MCPServerStatus | undefined) => {
      if (name === serverName && status !== undefined) statuses.push(status);
    };
    addMCPStatusChangeListener(listener);
    try {
      await expect(client.connect()).rejects.toThrow('Connection closed');
    } finally {
      removeMCPStatusChangeListener(listener);
    }

    expect(transports[transports.length - 1].listenRequests).toBe(1);
    expect(statuses).toEqual([
      MCPServerStatus.CONNECTING,
      MCPServerStatus.DISCONNECTED,
    ]);
  });
});

describe('McpClient tool refresh on pooled connections', () => {
  it('refreshes every session that shares the connection, and later sessions get the new tools', async () => {
    setScript({});
    const serverName = nextServerName();
    const pool = new McpTransportPool(cliConfig, {
      workspaceContext,
      debugMode: false,
      drainDelayMs: 1_000,
    });
    const cfg = new MCPServerConfig('scripted-server');
    const acquire = async (
      sessionId: string,
      r: ReturnType<typeof sessionRegistries>,
    ) => {
      const connection = await pool.acquire(
        serverName,
        cfg,
        sessionId,
        r.tools,
        r.prompts,
        r.resources,
      );
      connection.project();
      return connection;
    };
    try {
      const a = sessionRegistries();
      const b = sessionRegistries();
      const connection = await acquire('A', a);
      await acquire('B', b);
      const changes: string[][] = [];
      connection.on('event', (event) => {
        if (event.kind === 'toolsChanged') changes.push(names(event.snapshot));
      });
      expect(transports).toHaveLength(1);
      expect(a.registered).toEqual(['a']);
      expect(b.registered).toEqual(['a']);

      const server = transports[0];
      server.script.tools = ['a', 'b'];
      server.notifyToolsChanged();
      await vi.waitFor(() => expect(changes).toHaveLength(1));

      expect(server.listCalls).toBe(2);
      expect(a.replaced).toEqual([['a', 'b']]);
      expect(b.replaced).toEqual([['a', 'b']]);
      expect(changes).toEqual([['a', 'b']]);

      const c = sessionRegistries();
      await acquire('C', c);
      expect(c.registered).toEqual(['a', 'b']);
    } finally {
      await pool.drainAll();
    }
  });

  it('keeps refreshing after the pool restarts the connection', async () => {
    setScript({ declare: false });
    const serverName = nextServerName();
    const pool = new McpTransportPool(cliConfig, {
      workspaceContext,
      debugMode: false,
      drainDelayMs: 1_000,
    });
    const cfg = new MCPServerConfig('scripted-server');
    try {
      const a = sessionRegistries();
      const b = sessionRegistries();
      for (const [sessionId, r] of [
        ['A', a],
        ['B', b],
      ] as const) {
        const connection = await pool.acquire(
          serverName,
          cfg,
          sessionId,
          r.tools,
          r.prompts,
          r.resources,
        );
        connection.project();
      }
      const [restart] = await pool.restartByName(serverName);
      expect(restart?.restarted).toBe(true);
      expect(transports).toHaveLength(2);

      const server = transports[1];
      server.script.tools = ['a', 'b'];
      server.notifyToolsChanged();
      await vi.waitFor(() => expect(a.replaced).toHaveLength(1));

      expect(a.replaced).toEqual([['a', 'b']]);
      expect(b.replaced).toEqual([['a', 'b']]);
    } finally {
      await pool.drainAll();
    }
  });
});
