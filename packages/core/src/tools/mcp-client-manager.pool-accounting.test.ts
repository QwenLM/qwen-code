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
import type { McpPoolBindings } from './mcp-pool-bindings.js';
import type { PooledConnection } from './mcp-pool-entry.js';
import type { McpTransportPool } from './mcp-transport-pool.js';

function createFakeClient(status: MCPServerStatus): McpClient {
  return {
    getStatus: vi.fn(() => status),
  } as unknown as McpClient;
}

function createFakePooledConnection(status: MCPServerStatus): PooledConnection {
  return {
    client: createFakeClient(status),
    release: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
  } as unknown as PooledConnection;
}

/** A pool-mode manager that holds `connections`, and its internals. */
async function managerHolding(
  servers: Record<string, MCPServerConfig>,
  connections: Record<string, PooledConnection>,
) {
  const config = {
    getMcpServers: () => servers,
    getDebugMode: () => false,
    getSessionId: () => 'sid-1',
    getPromptRegistry: () => ({}),
    getResourceRegistry: () => ({}),
    getWorkspaceContext: () => ({ getDirectories: () => ['/tmp'] }),
  } as unknown as Config;
  const pool = {
    acquire: vi.fn(async (name: string) => connections[name]),
    getBudget: () => undefined,
  } as unknown as McpTransportPool;
  const manager = new McpClientManager(config, {} as ToolRegistry, { pool });
  const internal = manager as unknown as {
    pooled: McpPoolBindings;
    clients: Map<string, McpClient>;
  };
  for (const name of Object.keys(connections)) {
    await internal.pooled.bind(name, servers[name], { project: false }).outcome;
  }
  return { manager, internal };
}

describe('McpClientManager.getMcpClientAccounting with pooled connections', () => {
  it('counts CONNECTED pool connections in total, byTransport, and subprocessCount without touching reservedSlots', async () => {
    const servers: Record<string, MCPServerConfig> = {
      'pooled-stdio': { command: 'node', args: ['a.js'] },
      'pooled-disconnected': { command: 'node', args: ['b.js'] },
      'direct-http': { httpUrl: 'https://example.test/mcp' },
    };
    const { manager, internal } = await managerHolding(servers, {
      'pooled-stdio': createFakePooledConnection(MCPServerStatus.CONNECTED),
      'pooled-disconnected': createFakePooledConnection(
        MCPServerStatus.DISCONNECTED,
      ),
    });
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

  it('deduplicates a server present in both the pool bindings and clients', async () => {
    const servers: Record<string, MCPServerConfig> = {
      shared: { command: 'node', args: ['s.js'] },
    };
    const { manager, internal } = await managerHolding(servers, {
      shared: createFakePooledConnection(MCPServerStatus.CONNECTED),
    });
    internal.clients.set('shared', createFakeClient(MCPServerStatus.CONNECTED));

    const accounting = manager.getMcpClientAccounting();
    expect(accounting.total).toBe(1);
    expect(accounting.byTransport.stdio).toBe(1);
    expect(accounting.subprocessCount).toBe(1);
    expect(manager.getMcpDirectClientCount()).toBe(0);
  });
});
