/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Kept out of mcp-tool.test.ts, which is past the test-file-size gate's hard
// limit. Covers Streamable HTTP 404 dead-session recovery for both the v2
// SdkHttpError shape (`status === 404`) and legacy numeric `code === 404`.

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { CallableTool } from '@google/genai';
import {
  Client,
  ProtocolError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import {
  getMCPServerStatus,
  MCPServerStatus,
  removeMCPServerStatus,
  updateMCPServerStatus,
} from './mcp-status.js';
import { DiscoveredMCPTool, type McpDirectClient } from './mcp-tool.js';

const serverName = 'http-404-recovery-server';
const unsafeReplayErrorMessage =
  'MCP tool execution may have completed before the connection failed';

function createRegistryHarness() {
  const discoverToolsForServer = vi.fn().mockResolvedValue(undefined);
  const ensureTool = vi.fn().mockResolvedValue(undefined);
  const config = {
    isTrustedFolder: () => true,
    getToolRegistry: () => ({
      discoverToolsForServer,
      ensureTool,
    }),
  } as unknown as Config;
  return { config, discoverToolsForServer, ensureTool };
}

function createTool(
  client: McpDirectClient,
  config: Config,
  annotations?: { readOnlyHint?: boolean },
) {
  return new DiscoveredMCPTool(
    { tool: vi.fn(), callTool: vi.fn() } as unknown as CallableTool,
    serverName,
    'ping',
    'A test MCP tool.',
    { type: 'object', properties: {} },
    true,
    undefined,
    config,
    client,
    undefined,
    undefined,
    annotations,
  );
}

interface MockStreamableHttpServer {
  url: URL;
  forgetSession: (body: string) => void;
  close: () => Promise<void>;
}

async function startMockStreamableHttpServer(): Promise<MockStreamableHttpServer> {
  let sessionSeq = 0;
  let activeSessionId: string | undefined;
  let lostSessionBody = '';

  const server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(405).end();
      return;
    }
    if (req.method === 'DELETE') {
      res.writeHead(204).end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const payload = JSON.parse(raw) as {
        id?: number | string;
        method?: string;
      };

      if (payload.method === 'initialize') {
        activeSessionId = `session-${++sessionSeq}`;
        res.writeHead(200, {
          'content-type': 'application/json',
          'mcp-session-id': activeSessionId,
        });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: payload.id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'mock-http-mcp', version: '1.0.0' },
            },
          }),
        );
        return;
      }

      if (payload.method === 'notifications/initialized') {
        res.writeHead(202).end();
        return;
      }

      const incomingSessionId = req.headers['mcp-session-id'];
      if (!activeSessionId || incomingSessionId !== activeSessionId) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end(lostSessionBody);
        return;
      }

      if (payload.method === 'tools/call') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'mcp-session-id': activeSessionId,
        });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: payload.id,
            result: {
              content: [{ type: 'text', text: `ok:${activeSessionId}` }],
            },
          }),
        );
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result: {} }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: new URL(`http://127.0.0.1:${port}/mcp`),
    forgetSession: (body: string) => {
      activeSessionId = undefined;
      lostSessionBody = body;
    },
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

describe('MCP HTTP 404 dead-session recovery', () => {
  afterEach(() => {
    removeMCPServerStatus(serverName);
  });

  it.each([
    { label: 'empty body', body: '' },
    { label: 'Unknown session body', body: 'Unknown session' },
  ])(
    'recovers from a real v2 StreamableHTTPClientTransport 404 ($label) while local status stays CONNECTED',
    async ({ body }) => {
      const mockServer = await startMockStreamableHttpServer();
      const transport = new StreamableHTTPClientTransport(mockServer.url);
      const sdkClient = new Client({
        name: 'qwen-code-test',
        version: '1.0.0',
      });

      try {
        await sdkClient.connect(transport);
        updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);

        const { config, discoverToolsForServer, ensureTool } =
          createRegistryHarness();
        const tool = createTool(
          sdkClient as unknown as McpDirectClient,
          config,
        );

        // Baseline tool call succeeds on the live HTTP session.
        const baseline = await tool
          .build({})
          .execute(new AbortController().signal);
        expect(baseline.llmContent).toEqual([{ text: 'ok:session-1' }]);

        // Server restarts and forgets the session; local status remains CONNECTED.
        mockServer.forgetSession(body);
        expect(getMCPServerStatus(serverName)).toBe(MCPServerStatus.CONNECTED);

        await expect(
          tool.build({}).execute(new AbortController().signal),
        ).rejects.toThrow(unsafeReplayErrorMessage);

        expect(getMCPServerStatus(serverName)).toBe(MCPServerStatus.CONNECTED);
        expect(discoverToolsForServer).toHaveBeenCalledTimes(1);
        expect(discoverToolsForServer).toHaveBeenCalledWith(serverName, false);
        expect(ensureTool).toHaveBeenCalledTimes(1);
      } finally {
        await sdkClient.close().catch(() => {});
        await mockServer.close();
      }
    },
  );

  it('re-establishes a new real HTTP session and replays a trusted read-only call after a 404 empty-body response while status stays CONNECTED', async () => {
    const mockServer = await startMockStreamableHttpServer();
    const initialClient = new Client({
      name: 'qwen-code-test',
      version: '1.0.0',
    });
    let reconnectedClient: Client | undefined;

    try {
      await initialClient.connect(
        new StreamableHTTPClientTransport(mockServer.url),
      );
      updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);

      let recoveredTool: DiscoveredMCPTool | undefined;
      const discoverToolsForServer = vi.fn().mockImplementation(async () => {
        reconnectedClient = new Client({
          name: 'qwen-code-test',
          version: '1.0.0',
        });
        await reconnectedClient.connect(
          new StreamableHTTPClientTransport(mockServer.url),
        );
        recoveredTool = createTool(
          reconnectedClient as unknown as McpDirectClient,
          config,
          { readOnlyHint: true },
        );
      });
      const ensureTool = vi.fn().mockImplementation(async () => recoveredTool);
      const config = {
        isTrustedFolder: () => true,
        getToolRegistry: () => ({
          discoverToolsForServer,
          ensureTool,
        }),
      } as unknown as Config;

      const tool = createTool(
        initialClient as unknown as McpDirectClient,
        config,
        { readOnlyHint: true },
      );

      const first = await tool.build({}).execute(new AbortController().signal);
      expect(first.llmContent).toEqual([{ text: 'ok:session-1' }]);

      mockServer.forgetSession('');
      expect(getMCPServerStatus(serverName)).toBe(MCPServerStatus.CONNECTED);

      const replayed = await tool
        .build({})
        .execute(new AbortController().signal);
      expect(replayed.llmContent).toEqual([{ text: 'ok:session-2' }]);
      expect(discoverToolsForServer).toHaveBeenCalledTimes(1);
      expect(ensureTool).toHaveBeenCalledTimes(1);
    } finally {
      await initialClient.close().catch(() => {});
      await reconnectedClient?.close().catch(() => {});
      await mockServer.close();
    }
  });

  it.each([
    {
      label: 'SdkHttpError 404 with empty body',
      error: () =>
        new SdkHttpError(
          SdkErrorCode.ClientHttpNotImplemented,
          'Error POSTing to endpoint: ',
          { status: 404, statusText: 'Not Found', text: '' },
        ),
    },
    {
      label: 'SdkHttpError 404 with Unknown session body',
      error: () =>
        new SdkHttpError(
          SdkErrorCode.ClientHttpNotImplemented,
          'Error POSTing to endpoint: Unknown session',
          { status: 404, statusText: 'Not Found', text: 'Unknown session' },
        ),
    },
    {
      label: 'SdkHttpError 404 with non-32601 JSON-RPC error body',
      error: () =>
        new SdkHttpError(
          SdkErrorCode.ClientHttpNotImplemented,
          'Error POSTing to endpoint: {"jsonrpc":"2.0","error":{"code":-32000,"message":"Unknown session"},"id":null}',
          {
            status: 404,
            statusText: 'Not Found',
            text: '{"jsonrpc":"2.0","error":{"code":-32000,"message":"Unknown session"},"id":null}',
          },
        ),
    },
    {
      label: 'legacy numeric code 404 error',
      error: () => Object.assign(new Error('Unknown session'), { code: 404 }),
    },
  ])(
    'triggers session recovery for $label while status remains CONNECTED',
    async ({ error }) => {
      updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
      const { config, discoverToolsForServer, ensureTool } =
        createRegistryHarness();
      const client: McpDirectClient = {
        callTool: vi.fn().mockRejectedValueOnce(error()),
      };

      await expect(
        createTool(client, config)
          .build({})
          .execute(new AbortController().signal),
      ).rejects.toThrow(unsafeReplayErrorMessage);

      expect(discoverToolsForServer).toHaveBeenCalledTimes(1);
      expect(discoverToolsForServer).toHaveBeenCalledWith(serverName, false);
      expect(ensureTool).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    {
      label: 'SdkHttpError 404 carrying benign JSON-RPC -32601 payload',
      error: () =>
        new SdkHttpError(
          SdkErrorCode.ClientHttpNotImplemented,
          'Error POSTing to endpoint: {"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"Method not found"}}',
          {
            status: 404,
            statusText: 'Not Found',
            text: '{"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"Method not found"}}',
          },
        ),
    },
    {
      label: 'SdkHttpError 401 unauthorized',
      error: () =>
        new SdkHttpError(
          SdkErrorCode.ClientHttpAuthentication,
          'Server returned 401 after re-authentication',
          { status: 401, statusText: 'Unauthorized' },
        ),
    },
    {
      label: 'SdkHttpError 403 forbidden',
      error: () =>
        new SdkHttpError(
          SdkErrorCode.ClientHttpForbidden,
          'Error POSTing to endpoint: Forbidden',
          { status: 403, statusText: 'Forbidden', text: 'Forbidden' },
        ),
    },
    {
      label: 'SdkHttpError 500 server error',
      error: () =>
        new SdkHttpError(
          SdkErrorCode.ClientHttpNotImplemented,
          'Error POSTing to endpoint: Internal Server Error',
          {
            status: 500,
            statusText: 'Internal Server Error',
            text: 'Internal Server Error',
          },
        ),
    },
    {
      label: 'SdkHttpError 503 service unavailable',
      error: () =>
        new SdkHttpError(
          SdkErrorCode.ClientHttpNotImplemented,
          'Error POSTing to endpoint: Service Unavailable',
          {
            status: 503,
            statusText: 'Service Unavailable',
            text: 'Service Unavailable',
          },
        ),
    },
    {
      label: 'legacy numeric code 500 error',
      error: () =>
        Object.assign(new Error('Internal Server Error'), { code: 500 }),
    },
    {
      label: 'ProtocolError with numeric code 404',
      error: () => new ProtocolError(404, 'Resource not found'),
    },
    {
      label: 'non-SDK error with status 404',
      error: () =>
        Object.assign(new Error('Resource not found'), { status: 404 }),
    },
    {
      label: 'plain error with not found message',
      error: () => new Error('File not found'),
    },
  ])(
    'does not trigger recovery for $label while status remains CONNECTED',
    async ({ error }) => {
      updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
      const { config, discoverToolsForServer, ensureTool } =
        createRegistryHarness();
      const thrown = error();
      const client: McpDirectClient = {
        callTool: vi.fn().mockRejectedValueOnce(thrown),
      };

      await expect(
        createTool(client, config)
          .build({})
          .execute(new AbortController().signal),
      ).rejects.toBe(thrown);

      expect(discoverToolsForServer).not.toHaveBeenCalled();
      expect(ensureTool).not.toHaveBeenCalled();
    },
  );

  it.each([
    'Resource not found',
    'HTTP 404: item not found',
    'Session not found',
  ])(
    'does not trigger recovery for a tool-level isError result (%s)',
    async (text) => {
      updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
      const { config, discoverToolsForServer, ensureTool } =
        createRegistryHarness();
      const client: McpDirectClient = {
        callTool: vi.fn().mockResolvedValueOnce({
          isError: true,
          content: [{ type: 'text', text }],
        }),
      };

      const result = await createTool(client, config)
        .build({})
        .execute(new AbortController().signal);

      expect(result.isError).toBe(true);
      expect(discoverToolsForServer).not.toHaveBeenCalled();
      expect(ensureTool).not.toHaveBeenCalled();
    },
  );
});
