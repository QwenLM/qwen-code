/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { PromptRegistry } from '../prompts/prompt-registry.js';
import { ResourceRegistry } from '../resources/resource-registry.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import { McpClient } from './mcp-client.js';
import {
  getMCPServerStatus,
  MCPServerStatus,
  removeMCPServerStatus,
  updateMCPServerStatus,
} from './mcp-status.js';
import type { ToolRegistry } from './tool-registry.js';

vi.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: vi.fn(),
}));

const serverName = 'in-memory-agent-abort';

describe('agent-scoped abort repair over MCP', () => {
  const servers: McpServer[] = [];
  const clients: McpClient[] = [];

  afterEach(async () => {
    for (const client of clients.splice(0)) await client.disconnect();
    for (const server of servers.splice(0)) await server.close();
    removeMCPServerStatus(serverName);
    vi.restoreAllMocks();
  });

  it.each(['error', 'close'] as const)(
    'returns the cancellation and requests repair after a later transport %s',
    async (failure) => {
      const server = new McpServer({ name: 'abort-test', version: '1.0.0' });
      servers.push(server);
      const slowCall = vi.fn();
      const serverCancelled = vi.fn();
      const ping = vi.fn(async () => ({
        content: [{ type: 'text' as const, text: 'pong' }],
      }));
      server.tool('slow', 'Wait until cancelled', {}, async (_args, extra) => {
        slowCall();
        await new Promise<void>((resolve) => {
          extra.signal.addEventListener(
            'abort',
            () => {
              serverCancelled();
              resolve();
            },
            { once: true },
          );
        });
        return { content: [{ type: 'text', text: 'cancelled' }] };
      });
      server.tool('ping', 'Return pong', {}, ping);
      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      vi.mocked(StdioClientTransport).mockImplementationOnce(
        () => clientTransport as unknown as StdioClientTransport,
      );

      const registry = {
        mcpStatusIsolated: true,
        discoverToolsForServer: vi.fn().mockResolvedValue(undefined),
        ensureTool: vi.fn().mockResolvedValue(undefined),
      };
      const config = {
        getToolRegistry: () => registry,
        getMcpToolIdleTimeoutMs: () => 0,
        getResourceRegistry: () => new ResourceRegistry(),
      } as unknown as Config;
      const client = new McpClient(
        serverName,
        { command: 'in-memory-server' },
        registry as unknown as ToolRegistry,
        new PromptRegistry(),
        { getDirectories: () => [] } as unknown as WorkspaceContext,
        false,
      );
      clients.push(client);
      updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
      await client.connect();
      const { tools } = await client.discoverAndReturn(config);
      const slow = tools.find((tool) => tool.serverToolName === 'slow');
      const fast = tools.find((tool) => tool.serverToolName === 'ping');
      expect(slow).toBeDefined();
      expect(fast).toBeDefined();

      const controller = new AbortController();
      const execution = slow!.build({}).execute(controller.signal);
      await vi.waitFor(() => expect(slowCall).toHaveBeenCalledOnce());
      controller.abort();
      await expect(execution).rejects.toMatchObject({ name: 'AbortError' });
      await vi.waitFor(() => expect(serverCancelled).toHaveBeenCalledOnce());
      expect(registry.discoverToolsForServer).not.toHaveBeenCalled();

      // Exercise both an error and a clean remote close after cancellation.
      if (failure === 'error') {
        clientTransport.onerror?.(
          new Error('Connection closed after cancellation'),
        );
      } else {
        await server.close();
      }
      await vi.waitFor(() =>
        expect(registry.discoverToolsForServer).toHaveBeenCalledOnce(),
      );
      expect(getMCPServerStatus(serverName)).toBe(MCPServerStatus.CONNECTED);
      expect(slowCall).toHaveBeenCalledOnce();
      expect(ping).not.toHaveBeenCalled();
    },
  );

  it('keeps a new SDK connection usable when an old close finishes late', async () => {
    const oldServer = new McpServer({ name: 'old', version: '1.0.0' });
    const newServer = new McpServer({ name: 'new', version: '1.0.0' });
    for (const server of [oldServer, newServer]) {
      server.tool('ping', 'Return pong', {}, async () => ({
        content: [{ type: 'text', text: 'pong' }],
      }));
      servers.push(server);
    }
    const [oldClientTransport, oldServerTransport] =
      InMemoryTransport.createLinkedPair();
    const [newClientTransport, newServerTransport] =
      InMemoryTransport.createLinkedPair();
    await oldServer.connect(oldServerTransport);
    await newServer.connect(newServerTransport);
    vi.mocked(StdioClientTransport)
      .mockImplementationOnce(
        () => oldClientTransport as unknown as StdioClientTransport,
      )
      .mockImplementationOnce(
        () => newClientTransport as unknown as StdioClientTransport,
      );
    const registry = { mcpStatusIsolated: true };
    const config = {
      getToolRegistry: () => registry,
      getMcpToolIdleTimeoutMs: () => 0,
      getResourceRegistry: () => new ResourceRegistry(),
    } as unknown as Config;
    const client = new McpClient(
      serverName,
      { command: 'in-memory-server' },
      registry as unknown as ToolRegistry,
      new PromptRegistry(),
      { getDirectories: () => [] } as unknown as WorkspaceContext,
      false,
    );
    clients.push(client);
    await client.connect();
    let finishClose = () => {};
    const gate = new Promise<void>((resolve) => {
      finishClose = resolve;
    });
    const closeOld = oldClientTransport.close.bind(oldClientTransport);
    const closeSpy = vi
      .spyOn(oldClientTransport, 'close')
      .mockImplementationOnce(async () => {
        await gate;
        await closeOld();
      });
    const stopping = client.disconnect();
    try {
      await vi.waitFor(() => expect(closeSpy).toHaveBeenCalledOnce());
      await client.connect();
    } finally {
      finishClose();
    }
    await stopping;

    const { tools } = await client.discoverAndReturn(config);
    const ping = tools.find((tool) => tool.serverToolName === 'ping');
    expect(ping).toBeDefined();
    const result = await ping!.build({}).execute(new AbortController().signal);
    expect(result.llmContent).toEqual([{ text: 'pong' }]);
  });
});
