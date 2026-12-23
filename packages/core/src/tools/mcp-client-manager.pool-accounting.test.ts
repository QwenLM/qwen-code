/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config, MCPServerConfig } from '../config/config.js';
import type { ToolRegistry } from './tool-registry.js';
import { McpClientManager } from './mcp-client-manager.js';
import { MCPServerStatus, type McpClient } from './mcp-client.js';
import type { PooledConnection } from './mcp-pool-entry.js';

function createFakeClient(status: MCPServerStatus): McpClient {
  return {
    getStatus: vi.fn(() => status),
  } as unknown as McpClient;
}

function createFakePooledConnection(status: MCPServerStatus): PooledConnection {
  return {
    client: createFakeClient(status),
    release: vi.fn(),
  } as unknown as PooledConnection;
}

describe('McpClientManager.getMcpClientAccounting with pooled connections', () => {
  it('counts CONNECTED pooledConnections in total, byTransport, and subprocessCount without touching reservedSlots', () => {
    const servers: Record<string, MCPServerConfig> = {
      'pooled-stdio': { command: 'node', args: ['a.js'] },
      'pooled-disconnected': { command: 'node', args: ['b.js'] },
      'direct-http': { httpUrl: 'https://example.test/mcp' },
    };
    const config = {
      getMcpServers: () => servers,
      getDebugMode: () => false,
      getPromptRegistry: () => ({}),
      getResourceRegistry: () => ({}),
      getWorkspaceContext: () => ({ getDirectories: () => ['/tmp'] }),
    } as unknown as Config;
    const manager = new McpClientManager(config, {} as ToolRegistry);

    const internal = manager as unknown as {
      pooledConnections: Map<string, PooledConnection>;
      clients: Map<string, McpClient>;
    };
    internal.pooledConnections.set(
      'pooled-stdio',
      createFakePooledConnection(MCPServerStatus.CONNECTED),
    );
    internal.pooledConnections.set(
      'pooled-disconnected',
      createFakePooledConnection(MCPServerStatus.DISCONNECTED),
    );
    internal.clients.set(
      'direct-http',
      createFakeClient(MCPServerStatus.CONNECTED),
    );

    const accounting = manager.getMcpClientAccounting();
    expect(accounting.total).toBe(2);
    expect(accounting.byTransport.stdio).toBe(1);
    expect(accounting.byTransport.http).toBe(1);
    expect(accounting.subprocessCount).toBe(1);
    expect(accounting.reservedSlots).toEqual([]);
    expect(manager.getMcpDirectClientCount()).toBe(1);
  });

  it('deduplicates a server present in both pooledConnections and clients', () => {
    const servers: Record<string, MCPServerConfig> = {
      shared: { command: 'node', args: ['s.js'] },
    };
    const config = {
      getMcpServers: () => servers,
      getDebugMode: () => false,
      getPromptRegistry: () => ({}),
      getResourceRegistry: () => ({}),
      getWorkspaceContext: () => ({ getDirectories: () => ['/tmp'] }),
    } as unknown as Config;
    const manager = new McpClientManager(config, {} as ToolRegistry);
    const internal = manager as unknown as {
      pooledConnections: Map<string, PooledConnection>;
      clients: Map<string, McpClient>;
    };
    internal.pooledConnections.set(
      'shared',
      createFakePooledConnection(MCPServerStatus.CONNECTED),
    );
    internal.clients.set('shared', createFakeClient(MCPServerStatus.CONNECTED));

    const accounting = manager.getMcpClientAccounting();
    expect(accounting.total).toBe(1);
    expect(accounting.byTransport.stdio).toBe(1);
    expect(accounting.subprocessCount).toBe(1);
    expect(manager.getMcpDirectClientCount()).toBe(0);
  });
});
