/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  StreamableHTTPClientTransport,
  type Transport,
} from '@modelcontextprotocol/client';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { Config, MCPServerConfig } from '../config/config.js';
import type { PromptRegistry } from '../prompts/prompt-registry.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import {
  connectToMcpServer,
  McpClient,
  MCPServerStatus,
} from './mcp-client.js';
import {
  addMCPStatusChangeListener,
  getMCPServerLastError,
  removeMCPServerStatus,
  removeMCPStatusChangeListener,
} from './mcp-status.js';
import type { DiscoveredMCPTool } from './mcp-tool.js';
import type { ToolRegistry } from './tool-registry.js';

const SUBSCRIPTION_ID_KEY = 'io.modelcontextprotocol/subscriptionId';
const cliConfig = {
  getMcpToolIdleTimeoutMs: () => undefined,
} as unknown as Config;
const workspaceContext = {
  getDirectories: () => [],
  onDirectoriesChanged: () => () => {},
} as unknown as WorkspaceContext;

const cleanups: Array<() => Promise<void>> = [];
let serverCount = 0;

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/**
 * A Streamable HTTP server that speaks the 2025 handshake and, when it answers
 * the probe, 2026-07-28 with listen streams.
 */
async function startServer(
  discover: 'answer' | 'silent' | 'http500' | 'html' | 'dropped',
  options: { initialize?: 'success' | 'http500' } = {},
) {
  const methods: string[] = [];
  const tools = ['a'];
  const streams = new Set<ServerResponse>();
  let dropListen = false;
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST') return void response.writeHead(405).end();
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const message = JSON.parse(raw) as {
      id?: number;
      method: string;
      params?: { protocolVersion?: string; notifications?: unknown };
    };
    methods.push(message.method);
    if (message.id === undefined) return void response.writeHead(202).end();
    const modern = String(request.headers['mcp-protocol-version']).startsWith(
      '2026',
    );
    const cacheHints = modern
      ? { resultType: 'complete', ttlMs: 60_000, cacheScope: 'private' }
      : {};
    const reply = (body: object) =>
      response
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...body }));
    switch (message.method) {
      case 'server/discover':
        if (discover === 'silent') return;
        if (discover === 'http500') {
          return void response.writeHead(500).end('boom');
        }
        if (discover === 'html') {
          return void response
            .writeHead(200, { 'content-type': 'text/html' })
            .end('<html></html>');
        }
        if (discover === 'dropped') return void response.destroy();
        return reply({
          result: {
            supportedVersions: ['2026-07-28'],
            capabilities: { tools: { listChanged: true } },
            ...cacheHints,
          },
        });
      case 'initialize':
        if (options.initialize === 'http500') {
          return void response.writeHead(500).end('boom');
        }
        return reply({
          result: {
            protocolVersion: message.params?.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'remote', version: '1.0.0' },
            instructions: 'remote instructions',
          },
        });
      case 'subscriptions/listen':
        if (dropListen) return void response.destroy();
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        streams.add(response);
        response.on('close', () => streams.delete(response));
        response.write(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            method: 'notifications/subscriptions/acknowledged',
            params: {
              _meta: { [SUBSCRIPTION_ID_KEY]: String(message.id) },
              notifications: message.params?.notifications ?? {},
            },
          })}\n\n`,
        );
        return;
      case 'tools/list':
        return reply({
          result: {
            tools: tools.map((name) => ({
              name,
              inputSchema: { type: 'object' },
            })),
            ...cacheHints,
          },
        });
      default:
        return reply({ error: { code: -32601, message: 'Method not found' } });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  cleanups.push(close);
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    methods,
    tools,
    count: (method: string) => methods.filter((m) => m === method).length,
    endStreams: () => {
      for (const stream of streams) stream.end();
    },
    /** Drops every later listen request without an answer. */
    dropListenRequests: () => {
      dropListen = true;
    },
    close,
  };
}

function newClient(
  url: string,
  config: Partial<MCPServerConfig> = {},
  context: WorkspaceContext = workspaceContext,
) {
  const serverName = `remote-negotiation-${serverCount++}`;
  const client = new McpClient(
    serverName,
    { httpUrl: url, versionNegotiation: 'auto', ...config } as MCPServerConfig,
    {} as ToolRegistry,
    {} as PromptRegistry,
    context,
    false,
  );
  cleanups.push(async () => {
    await client.disconnect().catch(() => {});
    removeMCPServerStatus(serverName);
  });
  return { client, serverName };
}

/** Records the statuses `serverName` passes through until the returned stop. */
function recordStatuses(serverName: string) {
  const statuses: MCPServerStatus[] = [];
  const listener = (name: string, status: MCPServerStatus | undefined) => {
    if (name === serverName && status) statuses.push(status);
  };
  addMCPStatusChangeListener(listener);
  cleanups.push(async () => removeMCPStatusChangeListener(listener));
  return statuses;
}

// An HTTP probe may use half the discovery budget: 300 ms here.
const SHORT_PROBE = { discoveryTimeoutMs: 600 } as Partial<MCPServerConfig>;

describe('McpClient with a remote server that opts into negotiation', () => {
  it('connects with the 2025 handshake when the server does not answer the probe', async () => {
    const server = await startServer('silent');
    const { client, serverName } = newClient(server.url, SHORT_PROBE);
    const statuses = recordStatuses(serverName);
    const internals = client as unknown as {
      createTransport(): Promise<Transport>;
    };
    const create = internals.createTransport.bind(client);
    const terminateSessions: Array<MockInstance<() => Promise<void>>> = [];
    vi.spyOn(internals, 'createTransport').mockImplementation(async () => {
      const transport = await create();
      const withTermination = transport as Transport & {
        terminateSession: () => Promise<void>;
      };
      terminateSessions.push(vi.spyOn(withTermination, 'terminateSession'));
      return transport;
    });

    await client.connect();

    expect(statuses).toEqual([
      MCPServerStatus.CONNECTING,
      MCPServerStatus.CONNECTED,
    ]);
    expect(client.getDirectClient().getProtocolEra()).toBe('legacy');
    expect(server.methods).toEqual([
      'server/discover',
      'initialize',
      'notifications/initialized',
    ]);

    await client.disconnect();
    expect(terminateSessions).toHaveLength(2);
    expect(terminateSessions[0]).not.toHaveBeenCalled();
    expect(terminateSessions[1]).toHaveBeenCalledOnce();
  });

  it('falls back in the exported connectToMcpServer() too', async () => {
    const server = await startServer('silent');

    const client = await connectToMcpServer(
      `remote-negotiation-${serverCount++}`,
      {
        httpUrl: server.url,
        versionNegotiation: 'auto',
        ...SHORT_PROBE,
      } as MCPServerConfig,
      false,
      workspaceContext,
    );
    cleanups.push(() => client.close());

    expect(client.getProtocolEra()).toBe('legacy');
    expect(server.methods).toEqual([
      'server/discover',
      'initialize',
      'notifications/initialized',
    ]);
  });

  it('makes no second attempt after disconnect() during the probe', async () => {
    const server = await startServer('silent');
    const { client } = newClient(server.url);
    const internals = client as unknown as {
      createTransport(): Promise<Transport>;
    };
    const createTransportSpy = vi.spyOn(internals, 'createTransport');

    const connecting = client.connect().then(
      () => 'connected',
      () => 'failed',
    );
    await vi.waitFor(() => expect(server.methods).toHaveLength(1));
    await client.disconnect();

    expect(await connecting).toBe('failed');
    expect(server.methods).toEqual(['server/discover']);
    expect(createTransportSpy).toHaveBeenCalledOnce();
  });

  it.each<[string, 'http500' | 'html' | 'dropped']>([
    ['HTTP 500', 'http500'],
    ['an HTML page', 'html'],
    ['a dropped connection', 'dropped'],
  ])(
    'keeps the client status clean when the probe gets %s',
    async (_, discover) => {
      const server = await startServer(discover);
      const { client, serverName } = newClient(server.url, SHORT_PROBE);
      const statuses = recordStatuses(serverName);

      await client.connect();

      expect(statuses).toEqual([
        MCPServerStatus.CONNECTING,
        MCPServerStatus.CONNECTED,
      ]);
      expect(getMCPServerLastError(serverName)).toBeUndefined();
      expect(client.getDirectClient().getProtocolEra()).toBe('legacy');
      expect(server.methods).toEqual([
        'server/discover',
        'initialize',
        'notifications/initialized',
      ]);
    },
  );

  it('makes no second attempt after disconnect() while the fallback transport is created', async () => {
    const server = await startServer('silent');
    const { client } = newClient(server.url, SHORT_PROBE);
    const internals = client as unknown as {
      createTransport(): Promise<Transport>;
    };
    const create = internals.createTransport.bind(client);
    let created: Transport | undefined;
    vi.spyOn(internals, 'createTransport')
      .mockImplementationOnce(create)
      .mockImplementationOnce(async () => {
        created = await create();
        vi.spyOn(created, 'close');
        await client.disconnect();
        return created;
      });

    await expect(client.connect()).rejects.toThrow('Version negotiation probe');
    expect(server.methods).toEqual(['server/discover']);
    expect(created?.close).toHaveBeenCalled();
  });

  it('makes no second attempt for a connect that a later connect() replaced', async () => {
    const server = await startServer('silent');
    const { client } = newClient(server.url, SHORT_PROBE);

    const replaced = client.connect().then(
      () => 'connected',
      () => 'failed',
    );
    await vi.waitFor(() => expect(server.methods).toHaveLength(1));
    await client.disconnect();
    const current = client.connect();

    expect(await replaced).toBe('failed');
    await current;
    expect(server.count('initialize')).toBe(1);
    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
  });

  it('leaves a later connection alone when a replaced connect fails afterwards', async () => {
    const server = await startServer('silent');
    const unlistens: Array<ReturnType<typeof vi.fn>> = [];
    const context = {
      getDirectories: () => [],
      onDirectoriesChanged: () => {
        const unlisten = vi.fn();
        unlistens.push(unlisten);
        return unlisten;
      },
    } as unknown as WorkspaceContext;
    const { client, serverName } = newClient(server.url, SHORT_PROBE, context);
    const internals = client as unknown as {
      createTransport(): Promise<Transport>;
    };
    const create = internals.createTransport.bind(client);
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let fallbackStarted!: () => void;
    const inFallback = new Promise<void>(
      (resolve) => (fallbackStarted = resolve),
    );
    vi.spyOn(internals, 'createTransport')
      .mockImplementationOnce(create)
      .mockImplementationOnce(async () => {
        fallbackStarted();
        await released;
        return create();
      })
      .mockImplementation(create);

    const replaced = client.connect();
    replaced.catch(() => {});
    await inFallback;
    await client.disconnect();
    await client.connect();
    release();

    await expect(replaced).rejects.toThrow('Version negotiation probe');
    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
    expect(client.getInstructions()).toBe('remote instructions');
    expect(getMCPServerLastError(serverName)).toBeUndefined();
    expect(unlistens.at(-1)).not.toHaveBeenCalled();
    expect(server.count('initialize')).toBe(1);
  });

  it('reopens the listen stream and lists the tools changed while it was closed', async () => {
    const server = await startServer('answer');
    const { client } = newClient(server.url);
    await client.connect();
    await client.discoverAndReturn(cliConfig, { applyConfigFilters: false });
    const applied: string[][] = [];
    client.onToolsListChanged((tools: DiscoveredMCPTool[]) =>
      applied.push(tools.map((tool) => tool.serverToolName)),
    );
    expect(client.getDirectClient().getProtocolEra()).toBe('modern');
    expect(server.count('subscriptions/listen')).toBe(1);

    server.tools.push('b');
    server.endStreams();

    await vi.waitFor(() => expect(applied).toEqual([['a', 'b']]), {
      timeout: 3_000,
    });
    expect(server.count('subscriptions/listen')).toBe(2);
    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
  });

  it('marks the server disconnected when its listen stream cannot be reopened', async () => {
    const server = await startServer('answer');
    const { client, serverName } = newClient(server.url);
    await client.connect();
    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      server.dropListenRequests();
      server.endStreams();

      // Let real socket events settle between virtual retry delays.
      await vi.waitFor(
        async () => {
          await vi.advanceTimersByTimeAsync(1_000);
          expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
        },
        { interval: 10, timeout: 3_000 },
      );
      expect(server.count('subscriptions/listen')).toBe(4);
      expect(getMCPServerLastError(serverName)).toContain(
        "Could not reopen the server's change stream",
      );
      expect(client.getLastTransportError()?.message).toContain(
        "Could not reopen the server's change stream",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes the fallback transport when exported connect fails after fallback', async () => {
    const server = await startServer('http500', { initialize: 'http500' });
    const closeCalls: StreamableHTTPClientTransport[] = [];
    const originalClose = StreamableHTTPClientTransport.prototype.close;
    vi.spyOn(
      StreamableHTTPClientTransport.prototype,
      'close',
    ).mockImplementation(function (this: StreamableHTTPClientTransport) {
      closeCalls.push(this);
      return originalClose.call(this);
    });

    await expect(
      connectToMcpServer(
        `remote-negotiation-${serverCount++}`,
        {
          httpUrl: server.url,
          versionNegotiation: 'auto',
          ...SHORT_PROBE,
        } as MCPServerConfig,
        false,
        workspaceContext,
      ),
    ).rejects.toThrow();

    const fallback = closeCalls.find(
      (transport) => transport !== closeCalls[0],
    );
    expect(fallback).toBeDefined();
    // Both the SDK and the exported connect clean up the failed handshake.
    expect(
      closeCalls.filter((transport) => transport === fallback),
    ).toHaveLength(2);
  });
});
