/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { JSONRPCMessage } from '@modelcontextprotocol/client';
import type { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config, MCPServerConfig } from '../config/config.js';
import type { PromptRegistry } from '../prompts/prompt-registry.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import { McpClient, MCPServerStatus } from './mcp-client.js';
import {
  addMCPStatusChangeListener,
  getMCPServerLastError,
  removeMCPServerStatus,
  removeMCPStatusChangeListener,
} from './mcp-status.js';
import type { ToolRegistry } from './tool-registry.js';

interface FakeStdioTransport {
  terminateSession?: () => Promise<void>;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  readonly stderr: PassThrough;
}

const transports = vi.hoisted((): FakeStdioTransport[] => []);

// Stands in for the stdio child so the real SDK client negotiates over it: it
// answers the 2026-07-28 `server/discover` probe and the legacy `initialize`.
vi.mock('@modelcontextprotocol/client/stdio', async () => {
  const { PassThrough } = await import('node:stream');
  class StdioClientTransport {
    onclose?: () => void;
    onerror?: (error: Error) => void;
    onmessage?: (message: JSONRPCMessage) => void;
    readonly stderr = new PassThrough();

    constructor() {
      transports.push(this);
    }

    async start(): Promise<void> {}

    async send(message: JSONRPCMessage): Promise<void> {
      if (!('id' in message) || !('method' in message)) {
        return;
      }
      const result =
        message.method === 'server/discover'
          ? {
              supportedVersions: ['2026-07-28'],
              capabilities: { tools: {} },
              ttlMs: 60_000,
              cacheScope: 'private',
            }
          : message.method === 'tools/list'
            ? { tools: [{ name: 'ping', inputSchema: { type: 'object' } }] }
            : {
                protocolVersion: '2025-06-18',
                capabilities: { tools: {} },
                serverInfo: { name: 'fake-server', version: '1.0.0' },
              };
      queueMicrotask(() =>
        this.onmessage?.({
          jsonrpc: '2.0',
          id: message.id,
          result,
        } as JSONRPCMessage),
      );
    }

    async close(): Promise<void> {
      this.onclose?.();
    }
  }
  return { StdioClientTransport };
});

const MODERN = {
  command: 'fake-server',
  versionNegotiation: 'auto',
} as MCPServerConfig;
const LEGACY = { command: 'fake-server' } as MCPServerConfig;

const serverNames: string[] = [];

async function connect(
  config: MCPServerConfig,
  unlistenDirectories = vi.fn(),
  pooled = false,
): Promise<{
  client: McpClient;
  transport: FakeStdioTransport;
  serverName: string;
}> {
  const serverName = `modern-close-${serverNames.length}`;
  serverNames.push(serverName);
  const client = new McpClient(
    serverName,
    config,
    {} as ToolRegistry,
    {} as PromptRegistry,
    {
      getDirectories: () => [],
      onDirectoriesChanged: () => unlistenDirectories,
    } as unknown as WorkspaceContext,
    false,
    undefined,
    undefined,
    pooled,
  );
  await client.connect();
  const transport = transports[transports.length - 1];
  if (!transport) {
    throw new Error('connect() created no transport');
  }
  return { client, transport, serverName };
}

afterEach(() => {
  for (const name of serverNames.splice(0)) {
    removeMCPServerStatus(name);
  }
  transports.length = 0;
});

it.each([
  ['2025', 401, LEGACY],
  ['2025', 403, LEGACY],
  ['2026', 401, MODERN],
  ['2026', 403, MODERN],
] as const)(
  'preserves a %s listing refusal (%s) when the pooled transport closes',
  async (_era, status, server) => {
    const { client, transport } = await connect(server, undefined, true);
    const config = { getToolRegistry: () => undefined } as unknown as Config;
    const refusal = Object.assign(new Error('Listing refused'), { status });
    let finishListing!: (result: object) => void;
    const remaining = new Promise<object>((resolve) => {
      finishListing = resolve;
    });
    const request = vi
      .spyOn(client.getDirectClient(), 'request')
      .mockReturnValue(remaining)
      .mockRejectedValueOnce(refusal);

    const listing = client.discoverAndReturn(config);
    await new Promise<void>((resolve) => setImmediate(resolve));
    transport.onclose?.();
    finishListing({
      tools: [],
      resources: [],
      resultType: 'complete',
      ttlMs: 0,
      cacheScope: 'private',
    });

    expect(client.getLastTransportError()?.message).toBe('Connection closed');
    await expect(listing).rejects.toBe(refusal);
    expect(request.mock.calls[0]?.[0].method).toBe('prompts/list');
  },
);

it.each(['prompts', 'resources', 'tools'])(
  'reports the close when %s were listed and the other listings refused',
  async (listed) => {
    const { client, transport } = await connect(LEGACY, undefined, true);
    const config = { getToolRegistry: () => undefined } as unknown as Config;
    let answer!: () => void;
    const closed = new Promise<void>((resolve) => (answer = resolve));
    vi.spyOn(client.getDirectClient(), 'request').mockImplementation((async ({
      method,
    }: {
      method: string;
    }) => {
      await closed;
      if (method !== `${listed}/list`) {
        throw Object.assign(new Error('Listing refused'), { status: 403 });
      }
      const item = { name: 'x', uri: 'x://x', inputSchema: { type: 'object' } };
      return { [listed]: [item] };
    }) as never);

    const listing = client.discoverAndReturn(config);
    transport.onclose?.();
    answer();

    await expect(listing).rejects.toThrow('Connection closed');
  },
);

describe('McpClient connection status on 2026-07-28 connections', () => {
  it('marks the server disconnected when the transport closes, with the stderr tail as the cause', async () => {
    const { client, transport, serverName } = await connect(MODERN);
    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);

    transport.stderr.write('fatal: out of memory\n');
    await new Promise((resolve) => setImmediate(resolve));
    transport.onclose?.();

    expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
    expect(client.getLastTransportError()?.message).toContain(
      'Connection closed',
    );
    expect(getMCPServerLastError(serverName)).toContain('Connection closed');
    expect(getMCPServerLastError(serverName)).toContain('fatal: out of memory');
  });

  it('records the cause before status listeners hear of the disconnect', async () => {
    const { client, transport, serverName } = await connect(MODERN);
    const causesSeen: Array<string | undefined> = [];
    const listener = (name: string, status: MCPServerStatus | undefined) => {
      if (name === serverName && status === MCPServerStatus.DISCONNECTED) {
        causesSeen.push(getMCPServerLastError(serverName));
        causesSeen.push(client.getLastTransportError()?.message);
      }
    };
    addMCPStatusChangeListener(listener);
    try {
      transport.onclose?.();
    } finally {
      removeMCPStatusChangeListener(listener);
    }

    expect(causesSeen).toHaveLength(2);
    for (const cause of causesSeen) {
      expect(cause).toContain('Connection closed');
    }
  });

  it('stays connected after a transport error, and reports a later close rather than that error', async () => {
    const { client, transport, serverName } = await connect(MODERN);

    // What the SDK reports, and then skips, for a stdout line that is JSON but
    // not JSON-RPC, such as a server's JSON log output.
    const lineError = new Error('stdout line is not a JSON-RPC message');
    transport.onerror?.(lineError);

    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
    expect(client.getLastTransportError()).toBe(lineError);

    transport.onclose?.();

    expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
    expect(client.getLastTransportError()?.message).toContain(
      'Connection closed',
    );
    expect(getMCPServerLastError(serverName)).not.toContain('JSON-RPC');
  });

  it('records nothing for the close that disconnect() causes', async () => {
    const { client, serverName } = await connect(MODERN);

    await client.disconnect();

    expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
    expect(client.getLastTransportError()).toBeUndefined();
    expect(getMCPServerLastError(serverName)).toBeUndefined();
  });

  it('still releases the workspace roots listener when the transport closes', async () => {
    const unlistenDirectories = vi.fn();
    const { client, transport } = await connect(MODERN, unlistenDirectories);

    transport.onclose?.();

    expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
    expect(unlistenDirectories).toHaveBeenCalledTimes(1);
  });
});

describe('McpClient connection status on legacy connections', () => {
  it('marks the server disconnected on a transport error', async () => {
    const { client, transport } = await connect(LEGACY);

    transport.onerror?.(new Error('read ECONNRESET'));

    expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
  });

  it('keeps the status when the transport closes', async () => {
    const unlistenDirectories = vi.fn();
    const { client, transport, serverName } = await connect(
      LEGACY,
      unlistenDirectories,
    );

    transport.onclose?.();

    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
    expect(getMCPServerLastError(serverName)).toBeUndefined();
    expect(unlistenDirectories).toHaveBeenCalledTimes(1);
  });

  it('marks a server of the pool disconnected when the transport closes', async () => {
    const { client, transport, serverName } = await connect(
      LEGACY,
      undefined,
      true,
    );

    transport.onclose?.();

    expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
    expect(getMCPServerLastError(serverName)).toContain('Connection closed');
  });

  it('counts a server of the pool as connected once it is listed, unless it is being disconnected', async () => {
    const config = { getToolRegistry: () => undefined } as unknown as Config;
    const { client, transport } = await connect(LEGACY, undefined, true);
    const listing = client.discoverAndReturn(config);
    transport.onerror?.(new Error('not a message'));
    expect((await listing).tools).toHaveLength(1);
    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);

    // Ending the session at the server comes before the close.
    let ended!: () => void;
    transport.terminateSession = () =>
      new Promise((resolve) => (ended = resolve));
    const relisting = client.discoverAndReturn(config);
    const disconnecting = client.disconnect();
    expect((await relisting).tools).toHaveLength(1);
    expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
    ended();
    await disconnecting;
  });

  it('keeps the cause that a transport error gave before the close', async () => {
    const { transport, serverName } = await connect(LEGACY, undefined, true);

    transport.onerror?.(new Error('read ECONNRESET'));
    transport.onclose?.();

    expect(getMCPServerLastError(serverName)).toContain('read ECONNRESET');
  });
});
