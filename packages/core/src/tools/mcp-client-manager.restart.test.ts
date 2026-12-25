/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config, MCPServerConfig } from '../config/config.js';
import { McpClientManager } from './mcp-client-manager.js';
import * as mcpClientModule from './mcp-client.js';
import { MCPServerStatus } from './mcp-client.js';
import { connectionIdOf } from './mcp-pool-key.js';
import type { McpTransportPool } from './mcp-transport-pool.js';
import type { ToolRegistry } from './tool-registry.js';

function setup(
  gate: Partial<Config> = {},
  server = { command: 'node', cwd: '/session' } as MCPServerConfig,
) {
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
    toolsSnapshot: [],
    updateConfig: vi.fn(),
    release: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
  };
  const acquire = vi.fn().mockResolvedValue(conn);
  const reconnectLater = vi.fn<McpTransportPool['reconnectLater']>();
  const cancelReconnects = vi.fn();
  const pool = {
    acquire,
    getBudget: () => undefined,
    releaseSession: vi.fn(),
    reconnectLater,
    cancelReconnects,
  } as unknown as McpTransportPool;
  const registry = {
    getToolsByServer: () => [],
    removeMcpToolsByServer: vi.fn(),
  } as unknown as ToolRegistry;
  const manager = new McpClientManager(config, registry, { pool });
  return {
    manager,
    acquire,
    reconnectLater,
    cancelReconnects,
    conn,
    server,
    config,
  };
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

  it('allows restores again after a fresh pooled discovery', async () => {
    const { manager, acquire, conn, config } = setup({
      isMcpServerDisabled: (name) => name !== 'srv',
    });
    await manager.stop();
    await manager.discoverAllMcpTools(config);
    expect(acquire).toHaveBeenCalledOnce();
    conn.on.mock.calls[0][1]({ kind: 'failed' });
    await manager.restorePooledConnection('srv');
    expect(acquire).toHaveBeenCalledTimes(2);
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

describe('McpClientManager automatic reconnect', () => {
  const onlySrv = { isMcpServerDisabled: (name: string) => name !== 'srv' };
  const http = { httpUrl: 'http://127.0.0.1:1/mcp' } as MCPServerConfig;

  /** A session that had a connection and lost it. */
  async function lost(gate: Partial<Config> = {}, server?: MCPServerConfig) {
    const context = setup(gate, server);
    await context.manager.restorePooledConnection('srv');
    context.conn.on.mock.calls[0][1]({ kind: 'failed' });
    return context;
  }

  it('asks the pool to reconnect a lost server, and takes it up again', async () => {
    const { manager, acquire, reconnectLater, server } = await lost();

    expect(reconnectLater).toHaveBeenCalledOnce();
    const [name, config, owner, restore] = reconnectLater.mock.calls[0];
    expect([name, config, owner]).toEqual(['srv', server, manager]);

    acquire.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(restore()).rejects.toThrow('ECONNREFUSED');
    await expect(restore()).resolves.toBe(true);
    expect(manager.getServerStatus('srv')).toBe(MCPServerStatus.CONNECTED);
    // A connection restored in the meantime, for example by Reconnect.
    await expect(restore()).resolves.toBe(true);
    expect(acquire).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['disabled', { isMcpServerDisabled: () => true }],
    ['removed', { getMcpServers: () => ({}) }],
    ['not approved', { isMcpServerPendingApproval: () => true }],
    ['in an untrusted folder', { isTrustedFolder: () => false }],
    [
      'configured differently',
      { getMcpServers: () => ({ srv: { command: 'other' } }) },
    ],
  ] as Array<[string, Partial<Config>]>)(
    'gives up on a server that is %s by now',
    async (_, change) => {
      const { config, acquire, reconnectLater } = await lost();
      Object.assign(config, change);
      const restore = reconnectLater.mock.calls[0][3];

      await expect(restore()).resolves.toBe(false);
      expect(acquire).toHaveBeenCalledOnce();
    },
  );

  it('does not reconnect for a session that stopped', async () => {
    const { manager, conn, reconnectLater, cancelReconnects } = setup();
    await manager.restorePooledConnection('srv');

    await manager.stop();
    conn.on.mock.calls[0][1]({ kind: 'failed' });

    expect(cancelReconnects).toHaveBeenCalledWith(manager);
    expect(reconnectLater).not.toHaveBeenCalled();
  });

  it('stops reconnecting a server that the user disconnects', async () => {
    const { manager, cancelReconnects } = await lost();

    await manager.disconnectServer('srv');

    expect(cancelReconnects).toHaveBeenCalledWith(manager, 'srv');
  });

  it('does not reconnect when a session stops while it is still connecting', async () => {
    const { manager, acquire, reconnectLater, config } = setup(onlySrv, http);
    let fail!: (error: Error) => void;
    acquire.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
    const discovery = manager.discoverAllMcpTools(config);
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce());

    const stopped = manager.stop();
    fail(new Error('ECONNREFUSED'));
    await Promise.all([discovery, stopped]);

    expect(reconnectLater).not.toHaveBeenCalled();
  });

  it('releases a successful discovery that finishes after disconnect', async () => {
    const { manager, acquire, conn, config } = setup(onlySrv, http);
    acquire.mockImplementationOnce(async () => {
      await Promise.resolve();
      await manager.disconnectServer('srv');
      return conn;
    });
    await manager.discoverAllMcpTools(config);
    expect(conn.release).toHaveBeenCalledOnce();
    expect(conn.on).not.toHaveBeenCalled();
  });

  it.each([
    {
      action:
        'rediscovers a server enabled while its cancelled discovery is pending',
      disconnectAgain: false,
      expectedAcquires: 2,
      expectedStatus: MCPServerStatus.CONNECTED,
    },
    {
      action: 'honors a later disconnect before the new discovery starts',
      disconnectAgain: true,
      expectedAcquires: 1,
      expectedStatus: MCPServerStatus.DISCONNECTED,
    },
  ])(
    '$action',
    async ({ disconnectAgain, expectedAcquires, expectedStatus }) => {
      let disabled = false;
      const { manager, acquire, conn, config } = setup({
        isMcpServerDisabled: (name) => name !== 'srv' || disabled,
      });
      let finish!: (value: typeof conn) => void;
      acquire.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
      const discovery = manager.discoverAllMcpToolsIncremental(config);
      await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce());

      disabled = true;
      await manager.disconnectServer('srv');
      disabled = false;
      const enable = manager.discoverMcpToolsForServer('srv', config);
      if (disconnectAgain) await manager.disconnectServer('srv');
      finish(conn);
      await Promise.all([discovery, enable]);

      expect(conn.release).toHaveBeenCalledOnce();
      expect(acquire).toHaveBeenCalledTimes(expectedAcquires);
      expect(manager.getServerStatus('srv')).toBe(expectedStatus);
    },
  );

  it('ignores direct discovery on a permanently closed session', async () => {
    const { manager, config, acquire, reconnectLater } = setup(onlySrv, http);
    await manager.stop();
    Object.assign(config, { isShutdownRequested: () => true });
    acquire.mockRejectedValue(new Error('offline'));
    await manager.discoverMcpToolsForServer('srv', config);
    expect(acquire).not.toHaveBeenCalled();
    expect(reconnectLater).not.toHaveBeenCalled();
  });

  it.each(['remove', 'disconnect'])(
    'cancels a waiting runtime add on %s',
    async (action) => {
      const write = vi.fn();
      const { manager, acquire, conn, reconnectLater } = await lost(
        {
          assertGeneratedUiServerNotReplaced: vi.fn(),
          getSettingsMcpServers: () => ({}),
          addRuntimeMcpServer: write,
          removeRuntimeMcpServer: () => true,
        },
        http,
      );
      let finish!: (value: typeof conn) => void;
      acquire.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
      const restore = reconnectLater.mock.calls[0][3]();
      await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(2));
      const add = manager.addRuntimeMcpServer('srv', http, 'client');
      if (action === 'remove') {
        await manager.removeRuntimeMcpServer('srv', 'client');
      } else {
        await manager.disconnectServer('srv');
      }
      finish(conn);
      await expect(add).rejects.toThrow(/cancelled/);
      await restore;
      expect(write).not.toHaveBeenCalled();
      expect(acquire).toHaveBeenCalledTimes(2);
      expect(conn.release).toHaveBeenCalledOnce();
    },
  );

  it.each(['restore', 'discovery'])(
    'releases a cancelled %s before a new runtime add can publish tools',
    async (phase) => {
      const gate = {
        ...onlySrv,
        assertGeneratedUiServerNotReplaced: vi.fn(),
        getSettingsMcpServers: () => ({}),
        addRuntimeMcpServer: vi.fn(),
        removeRuntimeMcpServer: () => true,
      };
      const { manager, config, acquire, conn, reconnectLater, server } =
        phase === 'restore' ? await lost(gate, http) : setup(gate);
      acquire.mockClear();
      let finish!: (value: typeof conn) => void;
      acquire.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
      const pending =
        phase === 'restore'
          ? reconnectLater.mock.calls[0][3]()
          : manager.discoverAllMcpTools(config);
      await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce());
      if (phase === 'restore')
        await manager.removeRuntimeMcpServer('srv', 'client');
      else await manager.disconnectServer('srv');

      const replacement =
        phase === 'restore'
          ? ({ httpUrl: 'http://127.0.0.1:2/mcp' } as MCPServerConfig)
          : server;
      const next = {
        ...conn,
        transportId: connectionIdOf('srv', replacement),
        release: vi.fn(),
      };
      acquire.mockResolvedValueOnce(next);
      const add = manager.addRuntimeMcpServer('srv', replacement, 'client');
      finish(conn);
      await Promise.all([pending, add]);
      expect(acquire).toHaveBeenCalledTimes(2);
      expect(conn.release.mock.invocationCallOrder[0]).toBeLessThan(
        acquire.mock.invocationCallOrder[1],
      );
      expect(manager.getServerStatus('srv')).toBe(MCPServerStatus.CONNECTED);
      await manager.disconnectServer('srv');
      expect(next.release).toHaveBeenCalledOnce();
    },
  );

  it('does not resume a waiting runtime add after stop', async () => {
    const { manager, acquire, conn, reconnectLater } = await lost({}, http);
    let finish!: (value: typeof conn) => void;
    acquire.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const restore = reconnectLater.mock.calls[0][3]();
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(2));
    const add = manager.addRuntimeMcpServer('srv', http, 'client');
    await manager.stop();
    finish(conn);
    await expect(add).rejects.toThrow(/Session stopped/);
    await restore;
    expect(acquire).toHaveBeenCalledTimes(2);
    expect(conn.release).toHaveBeenCalledOnce();
  });

  it.each(['add', 'restore'])(
    'shares one acquire when runtime %s starts first',
    async (first) => {
      const { manager, acquire, conn, reconnectLater } = await lost(
        {
          assertGeneratedUiServerNotReplaced: vi.fn(),
          getSettingsMcpServers: () => ({}),
          addRuntimeMcpServer: vi.fn(),
        },
        http,
      );
      let finish!: (value: typeof conn) => void;
      acquire.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
      const restore = reconnectLater.mock.calls[0][3];
      const add = () => manager.addRuntimeMcpServer('srv', http, 'client');
      const pending = first === 'add' ? add() : restore();
      await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(2));
      const other = first === 'add' ? restore() : add();
      await Promise.resolve();
      finish(conn);
      await Promise.all([pending, other]);
      expect(acquire).toHaveBeenCalledTimes(2);
      await manager.disconnectServer('srv');
      expect(conn.release).toHaveBeenCalledOnce();
    },
  );

  it('honors a disconnect during the OAuth probe for this discovery only', async () => {
    const { manager, acquire, reconnectLater, config } = setup(onlySrv, http);
    acquire.mockRejectedValue(new Error('ECONNREFUSED'));
    vi.spyOn(mcpClientModule, 'probeMcpServerForOAuth').mockImplementationOnce(
      async () => {
        await manager.disconnectServer('srv');
        return false;
      },
    );

    await manager.discoverAllMcpTools(config);
    expect(reconnectLater).not.toHaveBeenCalled();
    await manager.discoverAllMcpTools(config);
    expect(reconnectLater).toHaveBeenCalledOnce();
  });

  it.each([
    ['tries a remote server that was down at the start again', http, 1],
    ['leaves a command that did not start alone', { command: 'nope' }, 0],
  ] as Array<[string, MCPServerConfig, number]>)(
    '%s',
    async (_, server, times) => {
      const context = setup(onlySrv, server);
      context.acquire.mockRejectedValueOnce(new Error('ECONNREFUSED'));

      await context.manager.discoverAllMcpTools(context.config);

      expect(context.reconnectLater).toHaveBeenCalledTimes(times);
    },
  );

  it('leaves a server that asks for a login at the start alone', async () => {
    vi.spyOn(mcpClientModule, 'probeMcpServerForOAuth').mockResolvedValueOnce(
      true,
    );
    const { manager, acquire, reconnectLater, config } = setup(onlySrv, http);
    acquire.mockRejectedValueOnce(new Error('HTTP 401'));

    await manager.discoverAllMcpTools(config);

    expect(reconnectLater).not.toHaveBeenCalled();
  });

  it('does not queue a retry after an initial HTTP 403', async () => {
    vi.spyOn(mcpClientModule, 'probeMcpServerForOAuth').mockResolvedValueOnce(
      false,
    );
    const { manager, acquire, reconnectLater, config } = setup(onlySrv, http);
    acquire.mockRejectedValueOnce(new Error('HTTP 403'));

    await manager.discoverAllMcpTools(config);

    expect(reconnectLater).not.toHaveBeenCalled();
  });
});
