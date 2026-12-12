/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectionIdOf } from './mcp-pool-key.js';
import { McpClient, MCPServerStatus } from './mcp-client.js';
import {
  McpBudgetWouldExceedError,
  McpServerSpawnFailedError,
} from './mcp-errors.js';
import { McpTransportPool } from './mcp-transport-pool.js';
import {
  hasSdkBudgetHolders,
  WorkspaceMcpBudget,
} from './mcp-workspace-budget.js';
import { ToolRegistry } from './tool-registry.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { DiscoveredMCPTool } from './mcp-tool.js';
import { PromptRegistry } from '../prompts/prompt-registry.js';
import { ResourceRegistry } from '../resources/resource-registry.js';
import {
  asyncClient,
  deferred,
  mkConn,
  mkManager,
  mkPool,
  priv,
  stubClient,
  stubLiveClient,
} from './mcp-client-manager-test-helpers.js';

vi.mock('./mcp-client.js', async () => {
  const originalModule = await vi.importActual('./mcp-client.js');
  return {
    ...originalModule,
    McpClient: vi.fn(),
    populateMcpServerCommand: vi.fn((servers) => servers),
  };
});

vi.mock('./pid-descendants.js', () => ({
  listDescendantPids: vi.fn().mockResolvedValue([]),
  sigtermPids: vi.fn().mockReturnValue(0),
}));

describe('McpClientManager — pooled SDK budget & recovery', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  const wsSdkServer = { type: 'sdk', __clientMcpOverWs: true } as const;

  it.each(['single-server discovery', 'runtime add', 'lazy resource read'])(
    'reconnects a server after a timed-out shutdown via %s',
    async (operation) => {
      const name = 'srv';
      const server = { command: 'node' };
      const config = makeFakeConfig({
        mcpServers: operation === 'runtime add' ? {} : { [name]: server },
      });
      const registry = new ToolRegistry(config);
      const manager = mkManager({ config, toolRegistry: registry });
      const resource = { contents: [{ uri: 'res://a', text: 'available' }] };
      const client = stubClient(
        asyncClient({
          getStatus: vi.fn().mockReturnValue(MCPServerStatus.CONNECTED),
          readResource: vi.fn().mockResolvedValue(resource),
        }),
      );
      client.discover.mockImplementation(async (_config, { shouldCommit }) => {
        if (shouldCommit()) {
          registry.registerTool(
            new DiscoveredMCPTool(
              { tool: vi.fn(), callTool: vi.fn() },
              name,
              'lookup',
              'Look up records',
              { type: 'object', properties: {} },
              false,
            ),
          );
        }
      });
      Object.assign(manager, { stopTimedOut: true });

      if (operation === 'runtime add') {
        await manager.addRuntimeMcpServer(name, server, 'test');
      } else if (operation === 'lazy resource read') {
        client.getStatus.mockReturnValueOnce(MCPServerStatus.DISCONNECTED);
        await expect(manager.readResource(name, 'res://a')).resolves.toEqual(
          resource,
        );
      } else {
        await manager.discoverMcpToolsForServer(name, config);
      }

      expect(client.connect).toHaveBeenCalledOnce();
      expect(manager.getServerStatus(name)).toBe(MCPServerStatus.CONNECTED);
      expect(registry.getToolsByServer(name)).toHaveLength(1);
      expect(priv<boolean>(manager, 'stopTimedOut')).toBe(false);
    },
  );

  it('keeps the health failure count when reconnect discovery fails', async () => {
    vi.useFakeTimers();
    try {
      const config = makeFakeConfig({
        mcpServers: { srv: { command: 'node' } },
      });
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(
        new PromptRegistry(),
      );
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
        new ResourceRegistry(),
      );
      const manager = mkManager({
        config,
        toolRegistry: new ToolRegistry(config),
      });
      const previous = asyncClient();
      priv(manager, 'clients').set('srv', previous);
      priv(manager, 'consecutiveFailures').set('srv', 3);
      stubClient(
        asyncClient({
          connect: vi.fn().mockRejectedValue(new Error('reconnect failed')),
          getStatus: () => MCPServerStatus.DISCONNECTED,
        }),
      );
      const reconnecting = priv<
        (name: string, client: typeof previous) => Promise<void>
      >(manager, 'reconnectServer').call(manager, 'srv', previous);
      await vi.runOnlyPendingTimersAsync();
      await reconnecting;
      expect(priv(manager, 'consecutiveFailures').get('srv')).toBe(3);
      await manager.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  describe('pooled SDK budget', () => {
    const name = 'channel_loop';

    function makeSession(pool: McpTransportPool) {
      const config = makeFakeConfig({ excludedMcpServers: ['*'] });
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(
        new PromptRegistry(),
      );
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
        new ResourceRegistry(),
      );
      const manager = mkManager({
        config,
        toolRegistry: new ToolRegistry(config),
        options: { pool },
      });
      return { config, manager };
    }

    it.each([
      'parked SDK sweep',
      'parked stdio sweep',
      'in-flight SDK discovery',
    ])(
      'leaves no clients or health timers after stop during a %s',
      async (phase) => {
        vi.useFakeTimers();
        const acquire = vi.fn().mockResolvedValue(mkConn(name));
        const { config, manager } = makeSession(mkPool(acquire));
        if (phase === 'parked stdio sweep') {
          config.setExcludedMcpServers([]);
          config.addRuntimeMcpServer(name, { command: 'node' });
        } else {
          config.addRuntimeMcpServer(name, wsSdkServer, { firstParty: true });
        }
        const parkedSweep = phase !== 'in-flight SDK discovery';
        manager.updateHealthConfig({ autoReconnect: true });
        const gate = deferred();
        const started = deferred();
        const client = stubLiveClient();
        if (parkedSweep) {
          const stale = asyncClient();
          stale.disconnect.mockImplementationOnce(() => {
            started.resolve();
            return gate.promise;
          });
          priv(manager, 'clients').set('stale', stale);
        } else {
          client.connect.mockImplementationOnce(() => {
            started.resolve();
            return gate.promise;
          });
        }
        const discovery = manager.discoverAllMcpToolsIncremental(config);
        try {
          await started.promise;
          const stopping = manager.stop();
          if (parkedSweep) {
            await vi.advanceTimersByTimeAsync(5_001);
            await stopping;
          }
          gate.resolve();
          await discovery;
          await stopping;

          if (parkedSweep) {
            expect.soft(client.connect).not.toHaveBeenCalled();
          } else {
            expect(client.discover).not.toHaveBeenCalled();
          }
          expect.soft(priv(manager, 'clients').size).toBe(0);
          expect(priv(manager, 'healthCheckTimers').size).toBe(0);
          expect(priv(manager, 'pooledConnections').size).toBe(0);
          expect(acquire).not.toHaveBeenCalled();
        } finally {
          gate.resolve();
          await discovery;
          await manager.stop();
          vi.useRealTimers();
        }
      },
    );

    it.each([
      {
        transport: 'HTTP',
        config: { httpUrl: 'http://localhost/mcp' },
        drainElapsed: true,
      },
      {
        transport: 'SSE',
        config: { url: 'http://localhost/sse' },
        drainElapsed: true,
      },
      {
        transport: 'HTTP',
        config: { httpUrl: 'http://localhost/mcp' },
        drainElapsed: false,
      },
    ])(
      'keeps a pooled runtime slot reserved while same-named unpooled $transport starts (drain elapsed: $drainElapsed)',
      async ({ config: remoteConfig, drainElapsed }) => {
        vi.useFakeTimers();
        const budget = new WorkspaceMcpBudget({
          clientBudget: 1,
          mode: 'enforce',
        });
        const poolConfig = makeFakeConfig();
        const pool = new McpTransportPool(poolConfig, {
          budget,
          workspaceContext: poolConfig.getWorkspaceContext(),
          debugMode: false,
          drainDelayMs: drainElapsed ? 100 : 30_000,
        });
        const owner = makeSession(pool);
        const peer = makeSession(pool);
        owner.config.setExcludedMcpServers([]);
        peer.config.setExcludedMcpServers([]);
        const stdio = { command: 'node' };
        stubClient(
          asyncClient({
            getStatus: vi.fn().mockReturnValue(MCPServerStatus.CONNECTED),
            discoverAndReturn: vi
              .fn()
              .mockResolvedValue({ tools: [], prompts: [], resources: [] }),
          }),
        );
        const connecting = deferred();
        const remote = asyncClient({
          connect: vi.fn(async () => {
            await connecting.promise;
            throw new Error('remote connect failed');
          }),
        });
        try {
          await owner.manager.addRuntimeMcpServer('docs', stdio, 'owner');
          vi.mocked(McpClient).mockReturnValueOnce(
            remote as unknown as McpClient,
          );
          const startup = peer.manager.addRuntimeMcpServer(
            'docs',
            remoteConfig,
            'peer',
          );
          try {
            expect(remote.connect).toHaveBeenCalledOnce();
            await owner.manager.removeRuntimeMcpServer('docs', 'owner');
            expect.soft(budget.getReservedSlots()).toEqual(['docs']);
            if (drainElapsed) {
              await vi.advanceTimersByTimeAsync(100);
              expect(pool.getSnapshot().byName['docs'].entryCount).toBe(1);
            }
            await expect(
              owner.manager.addRuntimeMcpServer('other', stdio, 'owner'),
            ).rejects.toBeInstanceOf(McpBudgetWouldExceedError);
          } finally {
            connecting.resolve();
            await expect(startup).rejects.toBeInstanceOf(
              McpServerSpawnFailedError,
            );
          }
          expect(pool.getSnapshot().byName['docs']).toBeUndefined();
          expect(budget.getReservedSlots()).toEqual([]);
          await expect(
            owner.manager.addRuntimeMcpServer('other', stdio, 'owner'),
          ).resolves.toMatchObject({ name: 'other' });
        } finally {
          await owner.manager.stop();
          await peer.manager.stop();
          await pool.drainAll({ force: true });
          vi.useRealTimers();
        }
      },
    );

    it.each([false, true])(
      'releases the removed stdio budget slot immediately unless a peer holds it (peer: %s)',
      async (withPeer) => {
        vi.useFakeTimers();
        const budget = new WorkspaceMcpBudget({
          clientBudget: 1,
          mode: 'enforce',
        });
        const poolConfig = makeFakeConfig();
        const pool = new McpTransportPool(poolConfig, {
          budget,
          workspaceContext: poolConfig.getWorkspaceContext(),
          debugMode: false,
          drainDelayMs: 100,
        });
        const { config, manager } = makeSession(pool);
        const peer = makeSession(pool);
        const stdio = { command: 'node' };
        config.setExcludedMcpServers([]);
        peer.config.setExcludedMcpServers([]);
        stubClient(
          asyncClient({
            getStatus: vi.fn().mockReturnValue(MCPServerStatus.CONNECTED),
            discoverAndReturn: vi
              .fn()
              .mockResolvedValue({ tools: [], prompts: [], resources: [] }),
          }),
        );
        try {
          await manager.addRuntimeMcpServer('A', stdio, 'owner');
          if (withPeer)
            await peer.manager.addRuntimeMcpServer('A', stdio, 'peer');
          expect(budget.getReservedSlots()).toEqual(['A']);

          await manager.removeRuntimeMcpServer('A', 'owner');
          expect(budget.getReservedSlots()).toEqual(withPeer ? ['A'] : []);
          const remaining = pool.getSnapshot().byName['A'];
          if (withPeer) {
            expect(remaining.entrySummary).toEqual([
              expect.objectContaining({ refs: 1 }),
            ]);
          } else {
            expect(remaining).toBeUndefined();
          }
          if (!withPeer) {
            await expect(
              manager.addRuntimeMcpServer('B', stdio, 'owner'),
            ).resolves.toMatchObject({ name: 'B', transport: 'stdio' });
            expect(budget.getReservedSlots()).toEqual(['B']);
          }
        } finally {
          await manager.stop();
          await peer.manager.stop();
          await pool.drainAll({ force: true });
          vi.useRealTimers();
        }
      },
    );

    it('releases the removed unpooled HTTP slot while disconnect is pending', async () => {
      vi.useFakeTimers();
      const budget = new WorkspaceMcpBudget({
        clientBudget: 1,
        mode: 'enforce',
      });
      const poolConfig = makeFakeConfig();
      const pool = new McpTransportPool(poolConfig, {
        budget,
        workspaceContext: poolConfig.getWorkspaceContext(),
        debugMode: false,
      });
      const { config, manager } = makeSession(pool);
      config.setExcludedMcpServers([]);
      const connected = {
        getStatus: vi.fn().mockReturnValue(MCPServerStatus.CONNECTED),
        discoverAndReturn: vi
          .fn()
          .mockResolvedValue({ tools: [], prompts: [], resources: [] }),
      };
      const disconnect = deferred();
      const original = stubClient(
        asyncClient({
          ...connected,
          disconnect: vi.fn(() => disconnect.promise),
        }),
      );
      const release = vi.spyOn(budget, 'release');
      try {
        await manager.addRuntimeMcpServer(
          'A',
          { httpUrl: 'http://localhost/mcp' },
          'client-1',
        );
        expect(budget.getReservedSlots()).toEqual(['A']);

        await manager.removeRuntimeMcpServer('A', 'client-1');
        expect(original.disconnect).toHaveBeenCalledOnce();
        expect.soft(budget.getReservedSlots()).toEqual([]);

        stubClient(asyncClient(connected));
        await expect(
          manager.addRuntimeMcpServer('B', { command: 'node' }, 'client-1'),
        ).resolves.toMatchObject({ name: 'B', transport: 'stdio' });

        release.mockClear();
        disconnect.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(release).not.toHaveBeenCalled();
        expect(budget.getReservedSlots()).toEqual(['B']);
      } finally {
        disconnect.resolve();
        await manager.stop();
        await pool.drainAll({ force: true });
        release.mockRestore();
        vi.useRealTimers();
      }
    });

    it.each(['disconnectServer', 'removeServer'] as const)(
      'preserves the replacement SDK client and budget after a parked %s',
      async (method) => {
        const budget = new WorkspaceMcpBudget({
          clientBudget: 1,
          mode: 'enforce',
        });
        const { manager } = makeSession(mkPool(vi.fn(), budget));
        const original = stubLiveClient();
        await manager.addRuntimeMcpServer(name, wsSdkServer, 'c1', {
          firstParty: true,
        });
        const gate = deferred();
        original.disconnect.mockReturnValueOnce(gate.promise);
        const removing =
          method === 'disconnectServer'
            ? manager.disconnectServer(name)
            : manager['removeServer'](name);
        try {
          expect(original.disconnect).toHaveBeenCalledOnce();
          const replacement = stubLiveClient();
          await manager.addRuntimeMcpServer(name, wsSdkServer, 'c2', {
            firstParty: true,
          });
          const key = priv(manager, 'connectedConfigKeys').get(name);
          expect(key).toBeDefined();

          gate.resolve();
          await removing;
          expect.soft(priv(manager, 'clients').get(name)).toBe(replacement);
          expect.soft(priv(manager, 'connectedConfigKeys').get(name)).toBe(key);
          expect.soft(hasSdkBudgetHolders(budget, name)).toBe(true);
          expect(budget.getReservedSlots()).toEqual([name]);
        } finally {
          gate.resolve();
          await removing;
          await manager.stop();
        }
      },
    );

    it.each([
      { action: 'stop', slow: false },
      { action: 'stop', slow: true },
      { action: 'disconnect', slow: true },
    ] as const)(
      'cancels a delayed SDK health reconnect on $action (slow: $slow)',
      async ({ action, slow }) => {
        const budget = new WorkspaceMcpBudget({
          mode: 'enforce',
          clientBudget: 1,
        });
        const { config, manager } = makeSession(mkPool(vi.fn(), budget));
        config.setExcludedMcpServers([]);
        vi.spyOn(config, 'isSafeMode').mockReturnValue(true);
        vi.useFakeTimers();
        const client = stubLiveClient();
        const disconnectGate = deferred();
        manager.updateHealthConfig({
          autoReconnect: true,
          checkIntervalMs: 100,
          maxConsecutiveFailures: 1,
          reconnectDelayMs: 5_000,
        });
        try {
          await manager.addRuntimeMcpServer(name, wsSdkServer, 'channel', {
            firstParty: true,
          });
          expect(budget.getReservedSlots()).toEqual([name]);
          client.getStatus.mockReturnValue(MCPServerStatus.DISCONNECTED);
          await vi.advanceTimersByTimeAsync(100);
          client.getStatus.mockReturnValue(MCPServerStatus.CONNECTED);
          expect(client.getStatus).toHaveReturnedWith(
            MCPServerStatus.DISCONNECTED,
          );
          if (slow)
            client.disconnect.mockReturnValueOnce(disconnectGate.promise);

          const teardown =
            action === 'stop' ? manager.stop() : manager.disconnectServer(name);
          if (!slow) await teardown;
          try {
            await vi.advanceTimersByTimeAsync(5_000);
            expect(client.connect).toHaveBeenCalledOnce();
          } finally {
            disconnectGate.resolve();
            await teardown;
          }
          expect(manager.getServerStatus(name)).toBe(
            MCPServerStatus.DISCONNECTED,
          );
          expect(priv(manager, 'clients').has(name)).toBe(false);
          expect(budget.getReservedSlots()).toEqual([]);
        } finally {
          await manager.stop();
          vi.useRealTimers();
        }
      },
    );

    it('retains the reservation for a live pool entry when the last SDK holder leaves', async () => {
      const budget = new WorkspaceMcpBudget({
        mode: 'enforce',
        clientBudget: 1,
      });
      const poolConfig = makeFakeConfig();
      const pool = new McpTransportPool(poolConfig, {
        budget,
        workspaceContext: poolConfig.getWorkspaceContext(),
        debugMode: false,
      });
      const { manager } = makeSession(pool);
      const transport = makeSession(pool);
      const sdkClient = stubLiveClient();
      const stdioClient = asyncClient({
        getStatus: vi.fn().mockReturnValue(MCPServerStatus.CONNECTED),
        discoverAndReturn: vi
          .fn()
          .mockResolvedValue({ tools: [], prompts: [], resources: [] }),
      });
      vi.mocked(McpClient)
        .mockReturnValueOnce(sdkClient as unknown as McpClient)
        .mockReturnValueOnce(stdioClient as unknown as McpClient);
      try {
        transport.config.setExcludedMcpServers([]);
        await manager.addRuntimeMcpServer(name, wsSdkServer, 'channel', {
          firstParty: true,
        });
        await transport.manager.addRuntimeMcpServer(
          name,
          { command: 'node' },
          'test',
        );
        expect(pool.hasNameHolder(name)).toBe(true);
        await manager.removeRuntimeMcpServer(name, 'channel', {
          firstParty: true,
        });
        expect(budget.getReservedSlots()).toEqual([name]);
      } finally {
        await manager.stop();
        await transport.manager.stop();
        await pool.drainAll({ force: true });
      }
    });

    it('keeps the SDK budget slot when its replaced stdio entry drains', async () => {
      vi.useFakeTimers();
      const budget = new WorkspaceMcpBudget({
        mode: 'enforce',
        clientBudget: 1,
      });
      const poolConfig = makeFakeConfig();
      const pool = new McpTransportPool(poolConfig, {
        budget,
        workspaceContext: poolConfig.getWorkspaceContext(),
        debugMode: false,
        drainDelayMs: 100,
      });
      const { config, manager } = makeSession(pool);
      const stdioClient = asyncClient({
        getStatus: vi.fn().mockReturnValue(MCPServerStatus.CONNECTED),
        discoverAndReturn: vi
          .fn()
          .mockResolvedValue({ tools: [], prompts: [], resources: [] }),
      });
      stubLiveClient();
      vi.mocked(McpClient).mockReturnValueOnce(
        stdioClient as unknown as McpClient,
      );
      try {
        config.setExcludedMcpServers([]);
        await manager.addRuntimeMcpServer(name, { command: 'node' }, 'test');
        expect(pool.getSnapshot().byName[name]?.entryCount).toBe(1);

        await manager.addRuntimeMcpServer(name, wsSdkServer, 'channel', {
          firstParty: true,
        });
        expect(budget.getReservedSlots()).toEqual([name]);
        await vi.advanceTimersByTimeAsync(100);
        expect(stdioClient.disconnect).toHaveBeenCalledOnce();
        expect(pool.getSnapshot().byName[name]).toBeUndefined();
        expect(budget.getReservedSlots()).toEqual([name]);
        await expect(
          manager.addRuntimeMcpServer('other', wsSdkServer, 'test'),
        ).rejects.toThrow(McpBudgetWouldExceedError);

        await manager.removeRuntimeMcpServer(name, 'channel', {
          firstParty: true,
        });
        await manager.addRuntimeMcpServer('other', wsSdkServer, 'test');
        expect(budget.getReservedSlots()).toEqual(['other']);
      } finally {
        await manager.stop();
        await pool.drainAll({ force: true });
        vi.useRealTimers();
      }
    });

    it('releases the held SDK budget slot when disabled after rediscovery times out', async () => {
      vi.useFakeTimers();
      const budget = new WorkspaceMcpBudget({
        mode: 'enforce',
        clientBudget: 1,
      });
      const { config, manager } = makeSession(mkPool(vi.fn(), budget));
      const client = stubLiveClient();
      try {
        await manager.addRuntimeMcpServer(name, wsSdkServer, 'channel', {
          firstParty: true,
        });
        config.addRuntimeMcpServer(
          name,
          {
            ...wsSdkServer,
            includeTools: ['list'],
            discoveryTimeoutMs: 100,
          },
          { firstParty: true },
        );
        let rejectConnect!: (error: Error) => void;
        client.connect.mockReturnValueOnce(
          new Promise<never>((_resolve, reject) => {
            rejectConnect = reject;
          }),
        );
        const discovery = manager.discoverAllMcpToolsIncremental(config);
        await vi.advanceTimersByTimeAsync(100);
        rejectConnect(new Error('connect ended'));
        await discovery;
        expect(client.connect).toHaveBeenCalledTimes(2);
        expect(manager.getMcpClientAccounting().total).toBe(0);
        expect(budget.getReservedSlots()).toEqual([name]);

        config.setExcludedMcpServers(['*', name]);
        await manager.discoverAllMcpToolsIncremental(config);
        expect(budget.getReservedSlots()).toEqual([]);
        config.setExcludedMcpServers([name]);
        await manager.addRuntimeMcpServer('other', wsSdkServer, 'test');
        expect(budget.getReservedSlots()).toEqual(['other']);
      } finally {
        await manager.stop();
        vi.useRealTimers();
      }
    });

    it('releases an orphaned SDK hold when a pooled replacement is evicted', async () => {
      vi.useFakeTimers();
      const name = 'foo';
      const budget = new WorkspaceMcpBudget({
        mode: 'enforce',
        clientBudget: 1,
      });
      const poolConfig = makeFakeConfig();
      const pool = new McpTransportPool(poolConfig, {
        budget,
        workspaceContext: poolConfig.getWorkspaceContext(),
        debugMode: false,
        drainDelayMs: 100,
      });
      const { config, manager } = makeSession(pool);
      config.setExcludedMcpServers([]);
      const client = stubLiveClient();
      const connecting = deferred();
      try {
        await manager.addRuntimeMcpServer(name, wsSdkServer, 'c1');
        config.addRuntimeMcpServer(name, {
          ...wsSdkServer,
          includeTools: ['list'],
          discoveryTimeoutMs: 100,
        });
        client.connect.mockReturnValueOnce(connecting.promise);
        const discovery = manager.discoverAllMcpToolsIncremental(config);
        await vi.advanceTimersByTimeAsync(100);
        connecting.resolve();
        await discovery;
        expect(priv(manager, 'clients').has(name)).toBe(false);
        expect(hasSdkBudgetHolders(budget, name)).toBe(true);

        stubClient(
          asyncClient({
            getStatus: () => MCPServerStatus.CONNECTED,
            discoverAndReturn: vi
              .fn()
              .mockResolvedValue({ tools: [], prompts: [], resources: [] }),
          }),
        );
        await expect(
          manager.addRuntimeMcpServer(name, { command: 'node' }, 'c1'),
        ).resolves.toMatchObject({
          name,
          transport: 'stdio',
        });
        expect(pool.hasNameHolder(name)).toBe(true);
        expect.soft(hasSdkBudgetHolders(budget, name)).toBe(false);

        pool.releaseSession(config.getSessionId());
        await vi.advanceTimersByTimeAsync(100);
        expect(pool.hasNameHolder(name)).toBe(false);
        expect(budget.getReservedSlots()).toEqual([]);
      } finally {
        connecting.resolve();
        await manager.stop();
        await pool.drainAll({ force: true });
        vi.useRealTimers();
      }
    });

    it('keeps the budget slot while a same-named stdio entry is spawning', async () => {
      const budget = new WorkspaceMcpBudget({
        mode: 'enforce',
        clientBudget: 1,
      });
      const poolConfig = makeFakeConfig();
      const pool = new McpTransportPool(poolConfig, {
        budget,
        workspaceContext: poolConfig.getWorkspaceContext(),
        debugMode: false,
      });
      const { manager } = makeSession(pool);
      const peer = makeSession(pool);
      peer.config.setExcludedMcpServers([]);
      const client = stubLiveClient();
      await manager.addRuntimeMcpServer(name, wsSdkServer, 'channel', {
        firstParty: true,
      });
      let finishConnect!: () => void;
      const stdioClient = asyncClient({
        getStatus: vi.fn().mockReturnValue(MCPServerStatus.CONNECTED),
        connect: vi.fn().mockReturnValue(
          new Promise<void>((resolve) => {
            finishConnect = resolve;
          }),
        ),
        discoverAndReturn: vi
          .fn()
          .mockResolvedValue({ tools: [], prompts: [], resources: [] }),
      });
      vi.mocked(McpClient).mockReturnValueOnce(
        stdioClient as unknown as McpClient,
      );
      const spawn = peer.manager.addRuntimeMcpServer(
        name,
        { command: 'node' },
        'test',
      );
      try {
        expect(stdioClient.connect).toHaveBeenCalledOnce();
        expect(pool.getSnapshot().byName[name]).toBeUndefined();
        await manager.removeRuntimeMcpServer(name, 'channel', {
          firstParty: true,
        });
        expect(budget.getReservedSlots()).toEqual([name]);
        expect(client.disconnect).toHaveBeenCalledOnce();
      } finally {
        finishConnect();
        await spawn;
        await peer.manager.stop();
        await pool.drainAll({ force: true });
      }
      expect(budget.getReservedSlots()).toEqual([]);
    });

    it.each(['sdk', 'stdio'] as const)(
      'releases an excluded SDK slot for a %s replacement and enforces the cap on re-enable',
      async (transport) => {
        const budget = new WorkspaceMcpBudget({
          mode: 'enforce',
          clientBudget: 1,
        });
        const other = transport === 'sdk' ? wsSdkServer : { command: 'node' };
        const acquire = vi.fn().mockResolvedValue(
          mkConn('other', {
            toolsSnapshot: [],
            transportId: connectionIdOf('other', other),
            updateConfig: vi.fn(),
          }),
        );
        const { config, manager } = makeSession(mkPool(acquire, budget));
        const client = stubLiveClient();
        await manager.addRuntimeMcpServer(name, wsSdkServer, 'channel', {
          firstParty: true,
        });

        config.setExcludedMcpServers(['*', name]);
        await manager.discoverAllMcpToolsIncremental(config);
        expect(budget.getReservedSlots()).toEqual([]);

        config.setExcludedMcpServers([name]);
        await manager.addRuntimeMcpServer('other', other, 'test');
        expect(client.connect).toHaveBeenCalledTimes(
          transport === 'sdk' ? 2 : 1,
        );
        expect(acquire).toHaveBeenCalledTimes(transport === 'stdio' ? 1 : 0);
        config.setExcludedMcpServers([]);
        await manager.discoverAllMcpToolsIncremental(config);
        expect(client.connect).toHaveBeenCalledTimes(
          transport === 'sdk' ? 2 : 1,
        );
        expect(acquire).toHaveBeenCalledTimes(transport === 'stdio' ? 1 : 0);
        expect(budget.getReservedSlots()).toEqual(['other']);
        expect(budget.getRefusedServerNames()).toEqual([name]);
      },
    );

    it.each(['exclude', 'remove', 'disconnect', 'stop'] as const)(
      'keeps the shared slot until the last SDK holder leaves via %s',
      async (action) => {
        const budget = new WorkspaceMcpBudget({
          mode: 'enforce',
          clientBudget: 1,
        });
        const pool = mkPool(vi.fn(), budget);
        const sessions = [makeSession(pool), makeSession(pool)];
        stubLiveClient();
        for (const { manager } of sessions) {
          await manager.addRuntimeMcpServer(name, wsSdkServer, 'channel', {
            firstParty: true,
          });
        }
        expect(budget.getReservedSlots()).toEqual([name]);

        for (const [index, { config, manager }] of sessions.entries()) {
          if (action === 'exclude') {
            config.setExcludedMcpServers(['*', name]);
            await manager.discoverAllMcpToolsIncremental(config);
          } else if (action === 'remove') {
            await manager.removeRuntimeMcpServer(name, 'channel', {
              firstParty: true,
            });
          } else if (action === 'disconnect') {
            await manager.disconnectServer(name);
          } else {
            await manager.stop();
          }
          expect(budget.getReservedSlots()).toEqual(index === 0 ? [name] : []);
        }
      },
    );

    it('releases the slot after initial SDK discovery fails', async () => {
      const budget = new WorkspaceMcpBudget({
        mode: 'enforce',
        clientBudget: 1,
      });
      const { config, manager } = makeSession(mkPool(vi.fn(), budget));
      const client = stubLiveClient();
      config.setExcludedMcpServers([]);
      config.addRuntimeMcpServer(name, wsSdkServer);
      let slotsAtConnect: string[] | undefined;
      client.connect.mockImplementationOnce(async () => {
        slotsAtConnect = budget.getReservedSlots();
        throw new Error('connect failed');
      });
      await manager.discoverAllMcpToolsIncremental(config);
      expect(slotsAtConnect).toEqual([name]);
      expect(client.disconnect).toHaveBeenCalledOnce();
      expect(budget.getReservedSlots()).toEqual([]);
    });

    it('releases a fresh pooled SDK slot when discovery times out', async () => {
      vi.useFakeTimers();
      const budget = new WorkspaceMcpBudget({
        mode: 'enforce',
        clientBudget: 1,
      });
      const { config, manager } = makeSession(mkPool(vi.fn(), budget));
      const client = stubLiveClient();
      config.setExcludedMcpServers([]);
      config.addRuntimeMcpServer(name, {
        ...wsSdkServer,
        discoveryTimeoutMs: 100,
      });
      let rejectConnect!: (error: Error) => void;
      client.connect.mockReturnValueOnce(
        new Promise<never>((_resolve, reject) => {
          rejectConnect = reject;
        }),
      );
      const discovery = manager.discoverAllMcpToolsIncremental(config);
      try {
        expect(budget.getReservedSlots()).toEqual([name]);
        await vi.advanceTimersByTimeAsync(100);
        expect(budget.getReservedSlots()).toEqual([]);
        expect(client.disconnect).toHaveBeenCalledOnce();
      } finally {
        rejectConnect(new Error('connect ended'));
        await discovery;
        vi.useRealTimers();
      }
    });

    it('preserves a fresh SDK hold when the previous discovery times out during replacement', async () => {
      vi.useFakeTimers();
      const budget = new WorkspaceMcpBudget({
        mode: 'enforce',
        clientBudget: 1,
      });
      const { config, manager } = makeSession(mkPool(vi.fn(), budget));
      config.setExcludedMcpServers([]);
      config.addRuntimeMcpServer(name, {
        ...wsSdkServer,
        discoveryTimeoutMs: 100,
      });
      const oldConnect = deferred();
      const oldDisconnect = deferred();
      const newConnect = deferred();
      const oldClient = stubLiveClient();
      oldClient.connect.mockReturnValueOnce(oldConnect.promise);
      oldClient.disconnect.mockReturnValueOnce(oldDisconnect.promise);
      const discovery = manager.discoverAllMcpToolsIncremental(config);
      let replacement: Promise<void> | undefined;
      try {
        await vi.advanceTimersByTimeAsync(100);
        expect(oldClient.disconnect).toHaveBeenCalledOnce();
        await manager.disconnectServer(name);

        const newClient = stubLiveClient();
        newClient.connect.mockReturnValueOnce(newConnect.promise);
        replacement = manager.discoverMcpToolsForServer(name, config);
        expect(newClient.connect).toHaveBeenCalledOnce();
        oldDisconnect.resolve();
        await discovery;
        expect(hasSdkBudgetHolders(budget, name)).toBe(true);
        expect(budget.getReservedSlots()).toEqual([name]);
        newConnect.resolve();
        await replacement;
        expect(manager.getServerStatus(name)).toBe(MCPServerStatus.CONNECTED);
      } finally {
        oldConnect.resolve();
        oldDisconnect.resolve();
        newConnect.resolve();
        await discovery;
        await replacement;
        await manager.stop();
        vi.useRealTimers();
      }
    });

    it('keeps a same-named pool entry reserved after the last SDK holder leaves', async () => {
      const budget = new WorkspaceMcpBudget({
        mode: 'enforce',
        clientBudget: 1,
      });
      budget.tryReserve(name);
      const pool = Object.assign(mkPool(vi.fn(), budget), {
        getSnapshot: () => ({ byName: { [name]: { entryCount: 1 } } }),
        hasNameHolder: () => true,
      });
      const { manager } = makeSession(pool);
      stubLiveClient();
      await manager.addRuntimeMcpServer(name, wsSdkServer, 'channel', {
        firstParty: true,
      });

      await manager.removeRuntimeMcpServer(name, 'channel', {
        firstParty: true,
      });
      expect(budget.getReservedSlots()).toEqual([name]);
    });

    it('does not release a peer SDK slot when a second runtime add fails', async () => {
      const budget = new WorkspaceMcpBudget({
        mode: 'enforce',
        clientBudget: 1,
      });
      const pool = mkPool(vi.fn(), budget);
      const { manager: owner } = makeSession(pool);
      const { manager: peer } = makeSession(pool);
      const client = stubLiveClient();
      await owner.addRuntimeMcpServer(name, wsSdkServer, 'channel', {
        firstParty: true,
      });
      client.connect.mockRejectedValueOnce(new Error('connect failed'));
      await expect(
        peer.addRuntimeMcpServer(name, wsSdkServer, 'channel', {
          firstParty: true,
        }),
      ).rejects.toThrow(McpServerSpawnFailedError);
      expect(budget.getReservedSlots()).toEqual([name]);

      await owner.stop();
      expect(budget.getReservedSlots()).toEqual([]);
    });
  });

  describe.each(['non-pool', 'pooled'])('SDK teardown in %s mode', (mode) => {
    const reasons = ['exact exclusion', 'removal', 'pending approval'] as const;
    it.each(
      mode === 'pooled' ? [...reasons, 'transport change' as const] : reasons,
    )('tears down channel_loop after %s', async (reason) => {
      const name = 'channel_loop';
      const config = makeFakeConfig({ excludedMcpServers: [] });
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(
        new PromptRegistry(),
      );
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
        new ResourceRegistry(),
      );
      const registry = new ToolRegistry(config);
      const acquire = vi.fn(async () => {
        // Pool attach replaces the session's tools even for an empty snapshot.
        registry.removeMcpToolsByServer(name);
        return mkConn(name, { toolsSnapshot: [] });
      });
      const manager = mkManager({
        config,
        toolRegistry: registry,
        options: mode === 'pooled' ? { pool: mkPool(acquire) } : undefined,
      });
      const client = stubLiveClient();
      client.discover.mockImplementationOnce(async () => {
        registry.registerTool(
          new DiscoveredMCPTool(
            { tool: vi.fn(), callTool: vi.fn() },
            name,
            'channel_loop_list',
            'List channel loops',
            { type: 'object', properties: {} },
            false,
          ),
        );
      });
      await manager.addRuntimeMcpServer(name, wsSdkServer, 'channel', {
        firstParty: reason === 'exact exclusion',
      });

      if (reason === 'exact exclusion')
        config.setExcludedMcpServers(['*', name]);
      else if (reason === 'removal') config.removeRuntimeMcpServer(name);
      else if (reason === 'pending approval') {
        vi.spyOn(config, 'isMcpServerPendingApproval').mockReturnValue(true);
      } else {
        config.addRuntimeMcpServer(name, { command: 'node' });
      }
      await manager.discoverAllMcpToolsIncremental(config);

      expect(client.disconnect).toHaveBeenCalledOnce();
      expect(acquire).toHaveBeenCalledTimes(
        reason === 'transport change' ? 1 : 0,
      );
      expect(registry.getToolsByServer(name)).toEqual([]);
      expect(Boolean(config.getRuntimeMcpServers()[name])).toBe(
        reason !== 'removal',
      );
    });
  });
});
