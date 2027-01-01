/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config, MCPServerConfig } from '../../config/config.js';
import type { PromptRegistry } from '../../prompts/prompt-registry.js';
import { MonitorRegistry } from '../../services/monitorRegistry.js';
import { McpClient } from '../../tools/mcp-client.js';
import {
  addMCPStatusChangeListener,
  MCPServerStatus,
  removeMCPServerStatus,
  removeMCPStatusChangeListener,
  updateMCPServerStatus,
} from '../../tools/mcp-status.js';
import type { ToolRegistry } from '../../tools/tool-registry.js';
import type { WorkspaceContext } from '../../utils/workspaceContext.js';
import { McpEventSubscriptions } from './event-subscriptions.js';

const EVENTS = 'io.modelcontextprotocol/events';
const CAPABILITIES_KEY = 'io.modelcontextprotocol/clientCapabilities';
const workspaceContext = {
  getDirectories: () => [],
  onDirectoriesChanged: () => () => {},
} as unknown as WorkspaceContext;

const cleanups: Array<() => Promise<void>> = [];
let serverCount = 0;

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Received {
  method: string;
  params?: {
    name?: string;
    arguments?: unknown;
    cursor?: string | null;
    _meta?: Record<string, { extensions?: Record<string, unknown> }>;
  };
}

/**
 * A 2026-07-28 Streamable HTTP server with one poll-only event type. Every
 * poll returns the events after the cursor it was sent. An optional listing
 * method returns an error, after an optional first page.
 */
async function startServer({
  extensions = { [EVENTS]: {} },
  capabilities = {},
  failing,
  firstPage,
  failure = { code: -32603, message: 'Internal error' },
}: {
  extensions?: object;
  capabilities?: object;
  failing?: string;
  firstPage?: object;
  failure?: { code: number; message: string };
} = {}) {
  const received: Received[] = [];
  const hooks = { onDiscover: () => {} };
  let emitted = 0;
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST') return void response.writeHead(405).end();
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const message = JSON.parse(raw) as Received & { id?: number | string };
    received.push(message);
    if (message.id === undefined) return void response.writeHead(202).end();
    const reply = (body: object) =>
      response
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...body }));
    const complete = { resultType: 'complete' };
    switch (message.method) {
      case 'server/discover':
        hooks.onDiscover();
        return reply({
          result: {
            supportedVersions: ['2026-07-28'],
            capabilities: { ...capabilities, extensions },
            ttlMs: 0,
            cacheScope: 'private',
            ...complete,
          },
        });
      case 'events/list':
        return reply({
          result: {
            events: [
              {
                name: 'build.finished',
                description: 'A build finished',
                delivery: ['poll'],
                inputSchema: { type: 'object' },
                payloadSchema: { type: 'object' },
              },
            ],
            ...complete,
          },
        });
      case 'events/poll': {
        const from = Number(message.params?.cursor ?? 0);
        const events = [];
        for (let n = from + 1; n <= emitted; n++) {
          events.push({
            eventId: `build-${n}`,
            name: 'build.finished',
            timestamp: '2026-12-20T00:00:00.000Z',
            data: { n },
          });
        }
        return reply({
          result: {
            events,
            cursor: String(emitted),
            truncated: false,
            hasMore: false,
            nextPollMs: 0,
            ...complete,
          },
        });
      }
      default:
        if (
          message.method === failing &&
          firstPage &&
          message.params?.cursor === undefined
        ) {
          return reply({
            result: {
              ...firstPage,
              nextCursor: 'page-2',
              ttlMs: 0,
              cacheScope: 'private',
              ...complete,
            },
          });
        }
        return reply({
          error:
            message.method === failing
              ? failure
              : { code: -32601, message: 'Method not found' },
        });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    received,
    hooks,
    polls: () => received.filter((r) => r.method === 'events/poll'),
    emit: () => {
      emitted++;
    },
  };
}

function newClient(url: string, toolRegistry: Partial<ToolRegistry>) {
  const serverName = `events-loopback-${serverCount++}`;
  const client = new McpClient(
    serverName,
    { httpUrl: url, versionNegotiation: 'auto' } as MCPServerConfig,
    toolRegistry as ToolRegistry,
    {} as PromptRegistry,
    workspaceContext,
    false,
  );
  cleanups.push(async () => {
    await client.disconnect().catch(() => {});
    removeMCPServerStatus(serverName);
  });
  return { client, serverName };
}

const declaredEvents = (received: Received[]) =>
  received[0]?.params?._meta?.[CAPABILITIES_KEY]?.extensions?.[EVENTS];

describe('MCP Events with the SDK client', () => {
  it('declares no Events support while the feature is off', async () => {
    const server = await startServer();
    const { client } = newClient(server.url, {});
    await client.connect();

    expect(server.received[0].method).toBe('server/discover');
    expect(declaredEvents(server.received)).toBeUndefined();
    expect(client.getEvents()).toBeUndefined();
  });

  it('declares no Events support for an agent-scoped registry', async () => {
    const server = await startServer();
    const { client } = newClient(server.url, {
      mcpEvents: true,
      mcpStatusIsolated: true,
    });
    await client.connect();

    expect(declaredEvents(server.received)).toBeUndefined();
    expect(client.getEvents()).toBeUndefined();
  });

  it('keeps a server that offers only events connected', async () => {
    const server = await startServer();
    const { client } = newClient(server.url, { mcpEvents: true });
    await client.connect();

    await expect(client.discoverAndReturn({} as Config)).resolves.toEqual({
      tools: [],
      prompts: [],
      resources: [],
    });
    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
  });

  it.each([
    ['declares no Events', {}, undefined, true],
    ['is used while the feature is off', undefined, undefined, false],
    ['cannot list its tools', undefined, 'tools/list', true],
    ['cannot list its prompts', undefined, 'prompts/list', true],
    ['cannot list its resources', undefined, 'resources/list', true],
  ])(
    'still fails an empty server that %s',
    async (_name, extensions, failing, mcpEvents) => {
      const server = await startServer({ extensions, failing });
      const { client } = newClient(server.url, { mcpEvents });
      await client.connect();

      await expect(client.discoverAndReturn({} as Config)).rejects.toThrow(
        'No prompts, tools, or resources found on the server.',
      );
      expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
    },
  );

  it.each(['prompts', 'resources'])(
    'fails an empty Events server when a later %s page fails',
    async (list) => {
      const method = `${list}/list`;
      const server = await startServer({
        failing: method,
        firstPage: { [list]: [] },
      });
      const { client } = newClient(server.url, { mcpEvents: true });
      await client.connect();

      await expect(client.discoverAndReturn({} as Config)).rejects.toThrow(
        'No prompts, tools, or resources found on the server.',
      );
      expect(
        server.received.some(
          (request) =>
            request.method === method && request.params?.cursor === 'page-2',
        ),
      ).toBe(true);
      expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
    },
  );

  it.each([
    { list: 'tools', advertised: false },
    { list: 'tools', advertised: true },
    { list: 'prompts', advertised: true },
    { list: 'resources', advertised: true },
  ])(
    'rejects Method not found after the first $list page (advertised: $advertised)',
    async ({ list, advertised }) => {
      const method = `${list}/list`;
      const server = await startServer({
        capabilities: advertised ? { [list]: {} } : {},
        failing: method,
        firstPage: { [list]: [] },
        failure: { code: -32601, message: 'Method not found' },
      });
      const { client } = newClient(server.url, { mcpEvents: true });
      await client.connect();

      await expect(client.discoverAndReturn({} as Config)).rejects.toThrow(
        'No prompts, tools, or resources found on the server.',
      );
      expect(
        server.received.some(
          (request) =>
            request.method === method && request.params?.cursor === 'page-2',
        ),
      ).toBe(true);
      expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
    },
  );

  it('uses the RPC error code when a listing error mentions Method not found', async () => {
    const server = await startServer({
      failing: 'prompts/list',
      failure: { code: -32603, message: 'Upstream Method not found' },
    });
    const { client } = newClient(server.url, { mcpEvents: true });
    await client.connect();

    await expect(client.discoverAndReturn({} as Config)).rejects.toThrow(
      'No prompts, tools, or resources found on the server.',
    );
    expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
  });

  it('delivers polled events and subscribes again from the cursor after a reconnect', async () => {
    const server = await startServer();
    const { client, serverName } = newClient(server.url, { mcpEvents: true });
    await client.connect();

    expect(declaredEvents(server.received)).toEqual({});
    expect(client.getEvents()?.client.supported).toBe(true);

    const monitors = new MonitorRegistry();
    const notified = vi.fn();
    monitors.setNotificationCallback(notified);
    cleanups.push(async () => monitors.abortAll({ notify: false }));
    const subscriptions = new McpEventSubscriptions({
      monitors,
      outputFile: (id) => `/tmp/${id}.log`,
      hasServer: () => true,
      serverConfigId: () => server.url,
      eventsClient: (name) =>
        name === serverName ? client.getEvents() : undefined,
      onServerStatus: (listener) => {
        addMCPStatusChangeListener(listener);
        return () => removeMCPStatusChangeListener(listener);
      },
    });

    const id = await subscriptions.subscribe(
      {
        server: serverName,
        connectionId: client.getEvents()!.connectionId,
        event: 'build.finished',
        arguments: { branch: 'main' },
        description: 'builds on main',
      },
      new AbortController().signal,
    );
    expect(server.polls()[0].params).toMatchObject({
      name: 'build.finished',
      arguments: { branch: 'main' },
      cursor: null,
    });

    server.emit();
    server.emit();
    await vi.waitFor(() => expect(notified).toHaveBeenCalledTimes(1), 10_000);
    expect(notified.mock.calls[0][0]).toContain('builds on main');
    expect(
      subscriptions.read().groups[0].events.map((event) => event.eventId),
    ).toEqual(['build-1', 'build-2']);

    await client.disconnect();
    server.emit();
    const before = server.polls().length;
    // Another session's connection to the same server is up first.
    server.hooks.onDiscover = () =>
      updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    await client.connect();

    await vi.waitFor(() => expect(notified).toHaveBeenCalledTimes(2), 10_000);
    expect(server.polls()[before].params).toMatchObject({ cursor: '2' });
    expect(subscriptions.read().groups).toEqual([
      expect.objectContaining({
        id,
        gap: false,
        events: [expect.objectContaining({ eventId: 'build-3' })],
      }),
    ]);
    expect(monitors.get(id)?.status).toBe('running');
  }, 30_000);
});
