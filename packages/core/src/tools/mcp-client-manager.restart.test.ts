/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config, MCPServerConfig } from '../config/config.js';
import { McpClientManager } from './mcp-client-manager.js';
import { MCPServerStatus } from './mcp-client.js';
import { connectionIdOf } from './mcp-pool-key.js';
import type { McpTransportPool } from './mcp-transport-pool.js';
import type { ToolRegistry } from './tool-registry.js';

function setup(gate: Partial<Config> = {}) {
  const server = { command: 'node', cwd: '/session' } as MCPServerConfig;
  const config = {
    getMcpServers: () => ({ srv: server, other: server }),
    getMcpServerCommand: () => undefined,
    getSessionId: () => 'sid-1',
    getTargetDir: () => '/session',
    isTrustedFolder: () => true,
    isMcpServerDisabled: () => false,
    getResourceRegistry: () => ({ removeResourcesByServer: vi.fn() }),
    getPromptRegistry: () => ({ removePromptsByServer: vi.fn() }),
    ...gate,
  } as Config;
  const conn = {
    transportId: connectionIdOf('srv', server),
    client: { getStatus: () => MCPServerStatus.CONNECTED },
    release: vi.fn(),
    project: vi.fn(),
    updateConfig: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
  };
  const acquire = vi.fn().mockResolvedValue(conn);
  const pool = {
    acquire,
    getBudget: () => undefined,
    reconnectLater: vi.fn(),
    releaseSession: vi.fn(),
  } as unknown as McpTransportPool;
  const registry = {
    removeMcpToolsByServer: vi.fn(),
  } as unknown as ToolRegistry;
  const manager = new McpClientManager(config, registry, { pool });
  return { manager, acquire, conn, server, config };
}

describe('McpClientManager pooled restart', () => {
  it('restores only the missing server and shares concurrent requests', async () => {
    const { manager, acquire, conn, server } = setup();
    await Promise.all([
      manager.restorePooledConnection('srv'),
      manager.restorePooledConnection('srv'),
    ]);
    await manager.restorePooledConnection('srv');
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(acquire.mock.calls[0].slice(0, 3)).toEqual(['srv', server, 'sid-1']);
    expect(manager.getServerStatus('srv')).toBe(MCPServerStatus.CONNECTED);

    conn.on.mock.calls[0][1]({ kind: 'failed' });
    expect(manager.getServerStatus('srv')).toBe(MCPServerStatus.DISCONNECTED);
    await manager.restorePooledConnection('srv');
    expect(acquire).toHaveBeenCalledTimes(2);
  });

  it.each([
    { isTrustedFolder: () => false },
    { isMcpServerDisabled: () => true },
    { isMcpServerPendingApproval: () => true },
  ])('respects session gating during pool recovery (%#)', async (gate) => {
    const { manager, acquire } = setup(gate);
    await manager.restorePooledConnection('srv');
    expect(acquire).not.toHaveBeenCalled();
  });

  it('ignores restart requests received after the manager stopped', async () => {
    const { manager, acquire } = setup();
    await manager.stop();
    await manager.restorePooledConnection('srv');
    expect(acquire).not.toHaveBeenCalled();
  });

  it('restores after a discovery pass lost its connection', async () => {
    const { manager, acquire, conn, config } = setup({
      isMcpServerDisabled: (name) => name !== 'srv',
    });
    await manager.discoverAllMcpTools(config);
    expect(acquire).toHaveBeenCalledOnce();
    conn.on.mock.calls[0][1]({ kind: 'failed' });
    await manager.restorePooledConnection('srv');
    expect(acquire).toHaveBeenCalledTimes(2);
  });

  it('stays stopped when a discovery pass arrives late', async () => {
    const { manager, acquire, config } = setup();
    await manager.stop();
    await manager.discoverAllMcpTools(config);
    await manager.restorePooledConnection('srv');
    expect(acquire).not.toHaveBeenCalled();
  });

  it.each(['disconnect', 'stop'])(
    'releases a late restore after %s',
    async (action) => {
      const { manager, acquire, conn } = setup();
      let resolve!: () => void;
      const gate = new Promise<void>((done) => {
        resolve = done;
      });
      acquire.mockImplementationOnce(async () => {
        await gate;
        return conn;
      });
      const restore = manager.restorePooledConnection('srv');
      await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce());
      if (action === 'stop') await manager.stop();
      else await manager.disconnectServer('srv');
      resolve();
      await restore;
      expect(conn.release).toHaveBeenCalledOnce();
      expect(conn.on).not.toHaveBeenCalled();
    },
  );
});
