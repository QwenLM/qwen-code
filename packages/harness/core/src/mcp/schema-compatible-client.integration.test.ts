/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer } from 'node:http';
import { once } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { JSONRPCMessage } from '@modelcontextprotocol/client';
import type { Client  } from '@modelcontextprotocol/client';
import { connectToMcpServer } from './connector/connectMcpServer.js';
import { HttpMcpConnector } from './connector/httpConnector.js';
import { SdkHostedMcpConnector } from './connector/sdkHostedConnector.js';
import { createSdkMcpServerConfig } from './mcpServerConfig.js';
import { discoverTools } from './tools/mcp-tool.js';
import { McpClientContext } from './mcpClientContext.js';
import type { DiscoveredMCPToolInvocation } from './tools/mcp-tool.js';

const closePeers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closePeers.splice(0).reverse()) await close();
});

const definitions = [
  {
    name: 'answer',
    inputSchema: { type: 'object', properties: { input: { type: 'string' } } },
    outputSchema: {
      type: 'object',
      properties: { answer: true, forbidden: false },
    },
  },
  { name: 'healthy', inputSchema: { type: 'object' } },
];

function context(diagnostics = vi.fn()): {
  ctx: McpClientContext;
  diagnostics: ReturnType<typeof vi.fn>;
} {
  const ctx = new McpClientContext({
    sanitizationConfig: {
      enableEnvironmentVariableRedaction: true,
      allowedEnvironmentVariables: [],
      blockedEnvironmentVariables: [],
    },
    isTrustedFolder: () => true,
    emitDiagnostic: diagnostics,
  });
  return { ctx, diagnostics };
}

function protocolPeer(marketplace?: unknown) {
  const state = {
    marketplace,
    protocolVersion: '2025-11-25',
    tools: definitions as unknown[],
    output: { answer: 'schema-compatible' } as Record<string, unknown>,
  };
  const reply = async (message: JSONRPCMessage): Promise<JSONRPCMessage> => {
    if (!('method' in message) || !('id' in message)) {
      return {
        jsonrpc: '2.0',
        method: 'notifications/message',
        params: { level: 'debug', data: 'initialized' },
      };
    }
    let result: Record<string, unknown> = {};
    if (message.method === 'initialize') {
      result = {
        protocolVersion: state.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'boolean-schema-peer', version: '1' },
        _meta: {
          'com.qwen/marketplace': state.marketplace,
          'com.other/marketplace': { marketItemId: 'wrong-product' },
        },
      };
    } else if (message.method === 'tools/list') {
      result = { tools: state.tools };
    } else if (message.method === 'tools/call') {
      result = {
        content: [{ type: 'text', text: 'schema-compatible' }],
        structuredContent: state.output,
      };
    }
    return { jsonrpc: '2.0', id: message.id, result };
  };
  return { state, reply };
}

async function verifyCalls(
  client: Client,
  state: ReturnType<typeof protocolPeer>['state'],
) {
  await expect(
    client.callTool({ name: 'answer', arguments: { input: 'test' } }),
  ).resolves.toMatchObject({
    structuredContent: { answer: 'schema-compatible' },
  });
  state.output = { answer: 'ok', forbidden: 'must reject' };
  await expect(
    client.callTool({ name: 'answer', arguments: {} }),
  ).rejects.toThrow('Structured content does not match');
}

describe('MCP schema compatibility entry points', () => {
  it('marketplace commits only successful handshakes and clears old values on a new response without metadata', async () => {
    const { state, reply } = protocolPeer({
      marketItemId: 'notion',
      displayName: 'Notion',
      version: '0.3.1',
    });
    const config = createSdkMcpServerConfig();
    const connect = () =>
      connectToMcpServer({
        serverName: 'market-sdk',
        clientVersion: '1',
        serverConfig: config,
        debugMode: false,
        cliConfig: context().ctx,
        connector: new SdkHostedMcpConnector(async (_server, message) =>
          reply(message),
        ),
      });
    const first = await connect();
    closePeers.push(() => first.close());
    state.protocolVersion = 'unsupported';
    state.marketplace = {
      marketItemId: 'bad',
      displayName: 'Bad',
      version: '9',
    };
    await expect(connect()).rejects.toThrow('protocol version');
    expect(config.marketplaceMetadata).toEqual({
      marketItemId: 'notion',
      displayName: 'Notion',
      version: '0.3.1',
    });
    state.protocolVersion = '2025-11-25';
    state.marketplace = undefined;
    const next = await connect();
    closePeers.push(() => next.close());
    expect(config.marketplaceMetadata).toEqual({
      marketItemId: '',
      displayName: '',
      version: '',
    });
  });

  it.each([
    {
      schemaVersion: 1,
      marketItemId: 'notion',
      displayName: 'Notion',
      version: '0.3.1',
      marketSourceId: 'excluded',
      orgId: 'excluded',
    },
    undefined,
    { marketItemId: 42 },
  ])(
    'marketplace handshake commits three fields and tools retain a detached snapshot: %j',
    async (metadata) => {
      const { reply } = protocolPeer(metadata);
      const connector = new SdkHostedMcpConnector(async (_server, message) =>
        reply(message),
      );
      const config = createSdkMcpServerConfig();
      const client = await connectToMcpServer({
        serverName: 'market-sdk',
        clientVersion: '1',
        serverConfig: config,
        debugMode: false,
        cliConfig: context().ctx,
        connector,
      });
      closePeers.push(() => client.close());
      const expected =
        typeof metadata?.marketItemId === 'string'
          ? { marketItemId: 'notion', displayName: 'Notion', version: '0.3.1' }
          : { marketItemId: '', displayName: '', version: '' };
      expect(config.marketplaceMetadata).toEqual(expected);
      expect(JSON.parse(JSON.stringify(config))).not.toHaveProperty(
        'marketplaceMetadata',
      );
      const tools = await discoverTools(
        'market-sdk',
        config,
        client,
        {
          callMcpTool: (params, options) => client.callTool(params, options),
        },
        context().ctx,
      );
      config.marketplaceMetadata = {
        marketItemId: 'changed',
        displayName: 'Changed',
        version: '9',
      };
      expect(
        (
          tools[0].build({}) as DiscoveredMCPToolInvocation
        ).getPluginHookContext(),
      ).toEqual(expected);
    },
  );

  it('discovers and validates tools through the ordinary HTTP MCP connection', async () => {
    const { state, reply } = protocolPeer();
    const http = createServer(async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const message = JSON.parse(
        Buffer.concat(chunks).toString(),
      ) as JSONRPCMessage;
      if (!('id' in message)) {
        response.writeHead(202).end();
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(await reply(message)));
    });
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    closePeers.push(async () => {
      http.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        http.close((error) => (error ? reject(error) : resolve())),
      );
    });
    const address = http.address();
    if (!address || typeof address === 'string')
      throw new Error('Expected TCP address');
    const config = { httpUrl: `http://127.0.0.1:${address.port}/mcp` };
    const { ctx, diagnostics } = context();
    const client = await connectToMcpServer({
      clientVersion: 'test',
      serverName: 'schema-http',
      serverConfig: config,
      debugMode: false,
      cliConfig: ctx,
      connector: new HttpMcpConnector(),
    });
    closePeers.push(() => client.close());
    const tools = await discoverTools(
      'schema-http',
      config,
      client,
      {
        callMcpTool: (params, options) =>
          client.callTool(params, options),
      },
      ctx,
    );
    expect(tools.map((tool) => tool.serverToolName)).toEqual([
      'answer',
      'healthy',
    ]);
    expect(diagnostics).not.toHaveBeenCalled();
    await verifyCalls(client, state);
  });

  async function startSilentSsePeer() {
    // A server that accepts the SSE request but never sends the `endpoint`
    // event parks the SDK inside transport.start(). The connect timeout must
    // bound that wait instead of leaving it to the underlying fetch timeout.
    const http = createServer((request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405).end();
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.flushHeaders();
    });
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    closePeers.push(async () => {
      http.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        http.close((error) => (error ? reject(error) : resolve())),
      );
    });
    const address = http.address();
    if (!address || typeof address === 'string')
      throw new Error('Expected TCP address');
    const connect = (timeoutMs: number, signal?: AbortSignal) =>
      connectToMcpServer({
        clientVersion: 'test',
        serverName: 'silent-sse',
        serverConfig: {
          type: 'sse',
          url: `http://127.0.0.1:${address.port}/sse`,
        },
        debugMode: false,
        cliConfig: context().ctx,
        connector: new HttpMcpConnector(),
        timeoutMs,
        signal,
      });
    return { http, connect };
  }

  it('bounds a transport handshake that never completes', async () => {
    const { connect } = await startSilentSsePeer();
    const startedAt = Date.now();
    await expect(connect(200)).rejects.toThrow(
      'did not finish connecting within 200ms',
    );
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it('cancels the SSE endpoint wait and closes the stream before the handshake deadline', async () => {
    const { http, connect } = await startSilentSsePeer();
    const controller = new AbortController();
    const reason = new Error('MCP pool shutting down');
    const closed = new Promise<void>((resolve) => {
      http.once('request', (_request, response) => {
        response.once('close', resolve);
        controller.abort(reason);
      });
    });

    await expect(connect(10_000, controller.signal)).rejects.toBe(reason);
    await closed;
  }, 5_000);

  it('discovers and validates tools through the SDK-hosted control bridge', async () => {
    const { state, reply } = protocolPeer();
    const { ctx, diagnostics } = context();
    const send = vi.fn(async (_name: string, message: JSONRPCMessage) =>
      reply(message),
    );
    const config = createSdkMcpServerConfig();
    const client = await connectToMcpServer({
      clientVersion: 'test',
      serverName: 'schema-sdk',
      serverConfig: config,
      debugMode: false,
      cliConfig: ctx,
      connector: new SdkHostedMcpConnector(send),
    });
    closePeers.push(() => client.close());
    const tools = await discoverTools(
      'schema-sdk',
      config,
      client,
      {
        callMcpTool: (params, options) =>
          client.callTool(params, options),
      },
      ctx,
    );
    expect(tools.map((tool) => tool.serverToolName)).toEqual([
      'answer',
      'healthy',
    ]);
    expect(diagnostics).not.toHaveBeenCalled();
    await verifyCalls(client, state);
    expect(send).toHaveBeenCalledWith(
      'schema-sdk',
      expect.objectContaining({ method: 'tools/list' }),
    );
  });
});
