/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { McpClientManager } from './mcp-client-manager.js';
import { BudgetExhaustedError } from './mcp-client-manager.js';
import { connectionIdOf } from './mcp-pool-key.js';
import {
  McpClient,
  MCPServerStatus,
  getMCPServerStatus,
  updateMCPServerStatus,
} from './mcp-client.js';
import {
  InvalidMcpConfigError,
  McpBudgetWouldExceedError,
  McpServerSpawnFailedError,
} from './mcp-errors.js';
import {
  McpTransportPool,
  SupersededPoolAcquireError,
} from './mcp-transport-pool.js';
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
  makeConnectedMcpClientMock,
  mkConn,
  mkManager,
  mkPool,
  mkRuntimeConfig,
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

describe('McpClientManager — runtime add/remove & channel_loop', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  const wsSdkServer = { type: 'sdk', __clientMcpOverWs: true } as const;

  it.each(['resolves', 'rejects'])(
    'skips a superseded runtime acquire that %s after removal',
    async (outcome) => {
      const gate = deferred();
      const budget = new WorkspaceMcpBudget({
        mode: 'enforce',
        clientBudget: 1,
      });
      const tool = new DiscoveredMCPTool(
        { tool: vi.fn(), callTool: vi.fn() },
        'foo',
        'stale_tool',
        'Stale tool',
        { type: 'object', properties: {} },
        false,
      );
      const conn = mkConn('foo', {
        toolsSnapshot: [tool],
        release: vi.fn(() => registry.removeMcpToolsByServer('foo')),
      });
      const acquire = vi.fn(async () => {
        await gate.promise;
        if (outcome === 'rejects') throw new SupersededPoolAcquireError('foo');
        registry.registerTool(tool);
        return conn;
      });
      const config = makeFakeConfig();
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(
        new PromptRegistry(),
      );
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
        new ResourceRegistry(),
      );
      const registry = new ToolRegistry(config);
      const manager = mkManager({
        config,
        toolRegistry: registry,
        options: { pool: mkPool(acquire, budget) },
      });
      const adding = manager.addRuntimeMcpServer(
        'foo',
        { command: 'node' },
        'c1',
      );
      await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce());
      await expect(
        manager.removeRuntimeMcpServer('foo', 'c1'),
      ).resolves.toMatchObject({
        removed: true,
      });
      gate.resolve();
      await expect(adding).resolves.toEqual({
        name: 'foo',
        skipped: true,
        reason: 'not_present',
      });
      expect(acquire).toHaveBeenCalledWith(
        'foo',
        expect.anything(),
        config.getSessionId(),
        registry,
        config.getPromptRegistry(),
        config.getResourceRegistry(),
        { shouldCommit: expect.any(Function) },
      );
      expect(conn.release).toHaveBeenCalledTimes(
        outcome === 'resolves' ? 1 : 0,
      );
      expect(priv(manager, 'pooledConnections').size).toBe(0);
      expect(registry.getToolsByServer('foo')).toEqual([]);
      expect(budget.getReservedSlots()).toEqual([]);
    },
  );

  it.each(['disconnect', 'stop'] as const)(
    'rolls back a pooled runtime overlay when %s supersedes the add',
    async (termination) => {
      const gate = deferred();
      const conn = mkConn('foo', { toolsSnapshot: [] });
      const acquire = vi.fn(async () => {
        await gate.promise;
        return conn;
      });
      const config = makeFakeConfig();
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(
        new PromptRegistry(),
      );
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
        new ResourceRegistry(),
      );
      const manager = mkManager({ config, options: { pool: mkPool(acquire) } });
      const server = { command: 'node' };

      const adding = manager.addRuntimeMcpServer('foo', server, 'client-1');
      expect(acquire).toHaveBeenCalledOnce();
      expect(config.getRuntimeMcpServers()['foo']).toBe(server);
      if (termination === 'disconnect') await manager.disconnectServer('foo');
      else await manager.stop();
      gate.resolve();

      await expect(adding).resolves.toEqual({
        name: 'foo',
        skipped: true,
        reason: 'not_present',
      });
      expect(conn.release).toHaveBeenCalledOnce();
      expect(config.getRuntimeMcpServers()['foo']).toBeUndefined();
    },
  );

  it('preserves the pooled runtime overlay when rediscovery takes over after disconnect', async () => {
    const name = 'srv';
    const server = { command: 'node' };
    const config = makeFakeConfig();
    vi.spyOn(config, 'getPromptRegistry').mockReturnValue(new PromptRegistry());
    vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
      new ResourceRegistry(),
    );
    const gate = deferred();
    const stale = mkConn(name, { toolsSnapshot: [] });
    const active = mkConn(name, {
      transportId: connectionIdOf(name, server),
      client: { getStatus: () => MCPServerStatus.CONNECTED },
    });
    const acquire = vi
      .fn()
      .mockImplementationOnce(async () => {
        await gate.promise;
        return stale;
      })
      .mockResolvedValueOnce(active);
    const manager = mkManager({
      config,
      toolRegistry: new ToolRegistry(config),
      options: { pool: mkPool(acquire) },
    });

    const adding = manager.addRuntimeMcpServer(name, server, 'client-1');
    expect(acquire).toHaveBeenCalledOnce();
    await manager.disconnectServer(name);
    await manager.discoverAllMcpToolsIncremental(config);
    expect(acquire).toHaveBeenCalledTimes(2);
    expect(acquire.mock.lastCall?.[1]).toBe(server);
    expect(priv(manager, 'pooledConnections').get(name)).toBe(active);
    gate.resolve();

    await expect(adding).resolves.toEqual({
      name,
      skipped: true,
      reason: 'not_present',
    });
    expect(stale.release).toHaveBeenCalledOnce();
    expect(active.release).not.toHaveBeenCalled();
    expect(manager.getServerStatus(name)).toBe(MCPServerStatus.CONNECTED);
    expect(config.getRuntimeMcpServers()[name]).toBe(server);
  });

  it.each([
    'rediscovery',
    'rediscovery after disconnect',
    'another add',
  ] as const)(
    'preserves the first-party runtime overlay when %s uses the same config',
    async (operation) => {
      const name = 'channel_loop';
      const config = makeFakeConfig();
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(
        new PromptRegistry(),
      );
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
        new ResourceRegistry(),
      );
      const registry = new ToolRegistry(config);
      const manager = mkManager({ config, toolRegistry: registry });
      const started = deferred();
      const gate = deferred();
      const stale = stubLiveClient();
      stale.discover.mockImplementationOnce(async () => {
        started.resolve();
        await gate.promise;
      });
      const adding = manager.addRuntimeMcpServer(name, wsSdkServer, 'c1', {
        firstParty: true,
      });
      await started.promise;

      const active = stubLiveClient();
      const tool = new DiscoveredMCPTool(
        { tool: vi.fn(), callTool: vi.fn() },
        name,
        'channel_loop_list',
        'List channel loops',
        { type: 'object', properties: {} },
        false,
      );
      active.discover.mockImplementationOnce(async () => {
        registry.registerTool(tool);
      });
      if (operation === 'another add') {
        await manager.addRuntimeMcpServer(name, wsSdkServer, 'c2', {
          firstParty: true,
        });
      } else {
        if (operation === 'rediscovery after disconnect') {
          await manager.disconnectServer(name);
        }
        await manager.discoverMcpToolsForServer(name, config);
      }
      gate.resolve();

      await expect(adding).resolves.toEqual({
        name,
        skipped: true,
        reason: 'not_present',
      });
      expect(vi.mocked(McpClient).mock.lastCall?.[1]).toBe(wsSdkServer);
      expect.soft(config.getRuntimeMcpServers()[name]).toBe(wsSdkServer);
      expect.soft(config.isFirstPartyRuntimeMcpServer(name)).toBe(true);
      expect(active.disconnect).not.toHaveBeenCalled();
      expect(priv(manager, 'clients').get(name)).toBe(active);
      expect(manager.getServerStatus(name)).toBe(MCPServerStatus.CONNECTED);
      expect(registry.getToolsByServer(name)).toEqual([tool]);
      await manager.stop();
    },
  );

  it.each(['resolves', 'rejects'])(
    'preserves a replacement when a superseded runtime client discovery %s',
    async (outcome) => {
      const config = makeFakeConfig();
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(
        new PromptRegistry(),
      );
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
        new ResourceRegistry(),
      );
      const registry = new ToolRegistry(config);
      const budget = new WorkspaceMcpBudget({
        mode: 'enforce',
        clientBudget: 1,
      });
      const manager = mkManager({
        config,
        toolRegistry: registry,
        options: { pool: mkPool(vi.fn(), budget) },
      });
      const gate = deferred();
      const stale = stubLiveClient();
      stale.discover.mockImplementationOnce(async () => {
        await gate.promise;
        if (outcome === 'rejects') throw new Error('old discovery failed');
      });
      const adding = manager.addRuntimeMcpServer('foo', wsSdkServer, 'c1');
      await vi.waitFor(() => expect(stale.discover).toHaveBeenCalledOnce());
      const replacement = stubLiveClient();
      const replacementConfig = { ...wsSdkServer, includeTools: ['new-tool'] };
      await manager.addRuntimeMcpServer('foo', replacementConfig, 'c2');
      gate.resolve();

      await expect(adding).resolves.toEqual({
        name: 'foo',
        skipped: true,
        reason: 'not_present',
      });
      expect(stale.discover).toHaveBeenCalledWith(config, {
        shouldCommit: expect.any(Function),
      });
      expect(replacement.disconnect).not.toHaveBeenCalled();
      expect(manager.getServerStatus('foo')).toBe(MCPServerStatus.CONNECTED);
      expect(config.getRuntimeMcpServers()).toEqual({ foo: replacementConfig });
      expect(budget.getReservedSlots()).toEqual(['foo']);
      expect(hasSdkBudgetHolders(budget, 'foo')).toBe(true);
      await manager.stop();
    },
  );

  it.each(['before', 'after'])(
    'preserves a runtime replacement and suppresses settings restoration when the old removal finishes %s the add',
    async (order) => {
      const name = 'channel_loop';
      const config = makeFakeConfig({
        mcpServers: { [name]: { command: 'settings-server' } },
      });
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(
        new PromptRegistry(),
      );
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
        new ResourceRegistry(),
      );
      const registry = new ToolRegistry(config);
      const budget = new WorkspaceMcpBudget({
        mode: 'enforce',
        clientBudget: 1,
      });
      const manager = mkManager({
        config,
        toolRegistry: registry,
        options: { pool: mkPool(vi.fn(), budget) },
      });
      const oldClient = stubLiveClient();
      await expect(
        manager.addRuntimeMcpServer(name, wsSdkServer, 'original'),
      ).resolves.toMatchObject({ shadowedSettings: true });
      const removeGate = deferred();
      const replaceGate = deferred();
      oldClient.disconnect
        .mockReturnValueOnce(removeGate.promise)
        .mockReturnValueOnce(replaceGate.promise);

      const replacement = stubLiveClient();
      const tool = new DiscoveredMCPTool(
        { tool: vi.fn(), callTool: vi.fn() },
        name,
        'replacement_tool',
        'Replacement tool',
        { type: 'object', properties: {} },
        false,
      );
      replacement.discover.mockImplementationOnce(async () => {
        registry.registerTool(tool);
        updateMCPServerStatus(name, MCPServerStatus.CONNECTED);
      });
      const removing = manager.removeRuntimeMcpServer(name, 'remover');
      const adding = manager.addRuntimeMcpServer(
        name,
        wsSdkServer,
        'replacement',
      );
      const removed = {
        name,
        removed: true,
        wasShadowingSettings: false,
        originatorClientId: 'remover',
      };
      try {
        expect(oldClient.disconnect).toHaveBeenCalledTimes(2);
        if (order === 'before') {
          removeGate.resolve();
          await expect(removing).resolves.toEqual(removed);
          expect(replacement.connect).not.toHaveBeenCalled();
          expect(budget.getReservedSlots()).toEqual([name]);
        }
        replaceGate.resolve();
        await expect(adding).resolves.toMatchObject({
          name,
          replaced: true,
          toolCount: 1,
        });
        removeGate.resolve();
        await expect(removing).resolves.toEqual(removed);

        expect(priv(manager, 'clients').get(name)).toBe(replacement);
        expect(registry.getToolsByServer(name)).toEqual([tool]);
        expect(getMCPServerStatus(name)).toBe(MCPServerStatus.CONNECTED);
        expect(budget.getReservedSlots()).toEqual([name]);
        expect(hasSdkBudgetHolders(budget, name)).toBe(true);
        await expect(
          manager.removeRuntimeMcpServer(name, 'replacement'),
        ).resolves.toMatchObject({ removed: true, wasShadowingSettings: true });
        expect(budget.getReservedSlots()).toEqual([]);
        expect(hasSdkBudgetHolders(budget, name)).toBe(false);
      } finally {
        removeGate.resolve();
        replaceGate.resolve();
        await Promise.allSettled([removing, adding]);
        await manager.stop();
      }
    },
  );

  it('preserves a peer pool reservation when a divergent runtime add fails', async () => {
    const budget = new WorkspaceMcpBudget({ mode: 'enforce', clientBudget: 1 });
    const poolConfig = makeFakeConfig();
    const pool = new McpTransportPool(poolConfig, {
      budget,
      workspaceContext: poolConfig.getWorkspaceContext(),
      debugMode: false,
    });
    const owner = mkManager({
      config: poolConfig,
      toolRegistry: new ToolRegistry(poolConfig),
      options: { pool },
    });
    vi.spyOn(poolConfig, 'getPromptRegistry').mockReturnValue(
      new PromptRegistry(),
    );
    vi.spyOn(poolConfig, 'getResourceRegistry').mockReturnValue(
      new ResourceRegistry(),
    );
    const peerConfig = mkRuntimeConfig();
    const peer = mkManager({
      config: peerConfig,
      options: { pool },
    });
    stubClient(
      asyncClient({
        getStatus: vi.fn().mockReturnValue(MCPServerStatus.CONNECTED),
        discoverAndReturn: vi
          .fn()
          .mockResolvedValue({ tools: [], prompts: [], resources: [] }),
      }),
    );
    try {
      await owner.addRuntimeMcpServer('foo', { command: 'node' }, 'c1');
      vi.mocked(McpClient).mockReturnValueOnce(
        asyncClient({
          connect: vi.fn().mockRejectedValue(new Error('spawn failed')),
        }) as unknown as McpClient,
      );
      await expect(
        peer.addRuntimeMcpServer('foo', { command: 'other' }, 'c2'),
      ).rejects.toThrow(McpServerSpawnFailedError);
      expect(budget.getReservedSlots()).toEqual(['foo']);
      await expect(
        peer.addRuntimeMcpServer('other', { command: 'node' }, 'c2'),
      ).rejects.toThrow(McpBudgetWouldExceedError);
    } finally {
      await peer.stop();
      await owner.stop();
      await pool.drainAll({ force: true });
    }
  });

  it('preserves a resource read budget hold acquired during a failed pooled add', async () => {
    const budget = new WorkspaceMcpBudget({ mode: 'enforce', clientBudget: 1 });
    const gate = deferred();
    const acquire = vi.fn(async () => {
      await gate.promise;
      throw new Error('spawn failed');
    });
    const config = makeFakeConfig({ mcpServers: { srv: { command: 'node' } } });
    vi.spyOn(config, 'getPromptRegistry').mockReturnValue(new PromptRegistry());
    vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
      new ResourceRegistry(),
    );
    const manager = mkManager({
      config,
      options: { pool: mkPool(acquire, budget) },
    });
    stubClient(
      asyncClient({
        readResource: vi.fn().mockResolvedValue({ contents: [] }),
      }),
    );

    const adding = manager.addRuntimeMcpServer(
      'srv',
      { command: 'node' },
      'c1',
    );
    expect(acquire).toHaveBeenCalledOnce();
    await expect(manager.readResource('srv', 'file:///doc')).resolves.toEqual({
      contents: [],
    });
    expect(hasSdkBudgetHolders(budget, 'srv')).toBe(true);
    gate.resolve();
    await expect(adding).rejects.toThrow(McpServerSpawnFailedError);
    expect(hasSdkBudgetHolders(budget, 'srv')).toBe(true);
    expect(budget.getReservedCount()).toBe(1);
  });

  it('preserves a concurrent resource read hold after a successful pooled add and eviction', async () => {
    vi.useFakeTimers();
    const name = 'srv';
    const budget = new WorkspaceMcpBudget({ mode: 'enforce', clientBudget: 1 });
    const config = makeFakeConfig();
    vi.spyOn(config, 'getPromptRegistry').mockReturnValue(new PromptRegistry());
    vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
      new ResourceRegistry(),
    );
    const pool = new McpTransportPool(config, {
      budget,
      workspaceContext: config.getWorkspaceContext(),
      debugMode: false,
      drainDelayMs: 100,
    });
    const gate = deferred();
    const acquire = pool.acquire.bind(pool);
    const delayedAcquire = vi
      .spyOn(pool, 'acquire')
      .mockImplementationOnce(async (...args) => {
        await gate.promise;
        return acquire(...args);
      });
    const manager = mkManager({
      config,
      toolRegistry: new ToolRegistry(config),
      options: { pool },
    });
    const pooledClient = stubClient(
      asyncClient({
        getStatus: () => MCPServerStatus.CONNECTED,
        discoverAndReturn: vi.fn().mockResolvedValue({
          tools: [],
          prompts: [],
          resources: [],
        }),
      }),
    );
    const directClient = asyncClient({
      getStatus: () => MCPServerStatus.CONNECTED,
      readResource: vi.fn().mockResolvedValue({ contents: [] }),
    });
    vi.mocked(McpClient).mockReturnValueOnce(
      directClient as unknown as McpClient,
    );
    const adding = manager.addRuntimeMcpServer(name, { command: 'node' }, 'c1');

    try {
      expect(delayedAcquire).toHaveBeenCalledOnce();
      await expect(manager.readResource(name, 'file:///doc')).resolves.toEqual({
        contents: [],
      });
      expect(hasSdkBudgetHolders(budget, name)).toBe(true);
      gate.resolve();
      await expect(adding).resolves.toMatchObject({ name, transport: 'stdio' });
      expect(pool.hasNameHolder(name)).toBe(true);
      expect.soft(hasSdkBudgetHolders(budget, name)).toBe(true);

      pool.releaseSession(config.getSessionId());
      await vi.advanceTimersByTimeAsync(100);

      expect(pooledClient.disconnect).toHaveBeenCalledOnce();
      expect(pool.hasNameHolder(name)).toBe(false);
      expect(priv(manager, 'clients').get(name)).toBe(directClient);
      expect(directClient.disconnect).not.toHaveBeenCalled();
      expect(budget.getReservedSlots()).toEqual([name]);
    } finally {
      gate.resolve();
      await Promise.allSettled([adding]);
      await manager.stop();
      await pool.drainAll({ force: true });
      vi.useRealTimers();
    }
  });

  it('releases a concurrent resource read hold when removing a pooled runtime server', async () => {
    const budget = new WorkspaceMcpBudget({ mode: 'enforce', clientBudget: 1 });
    const gate = deferred();
    const acquire = vi.fn(async () => {
      await gate.promise;
      return mkConn('srv', { toolsSnapshot: [] });
    });
    const config = makeFakeConfig();
    vi.spyOn(config, 'getPromptRegistry').mockReturnValue(new PromptRegistry());
    vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
      new ResourceRegistry(),
    );
    const manager = mkManager({
      config,
      options: { pool: mkPool(acquire, budget) },
    });
    stubClient(
      asyncClient({
        readResource: vi.fn().mockResolvedValue({ contents: [] }),
      }),
    );

    const adding = manager.addRuntimeMcpServer(
      'srv',
      { command: 'node' },
      'client-1',
    );
    expect(acquire).toHaveBeenCalledOnce();
    await expect(manager.readResource('srv', 'res://a')).resolves.toEqual({
      contents: [],
    });
    expect(hasSdkBudgetHolders(budget, 'srv')).toBe(true);
    gate.resolve();
    await expect(adding).resolves.toMatchObject({
      name: 'srv',
      transport: 'stdio',
    });

    await expect(
      manager.removeRuntimeMcpServer('srv', 'client-1'),
    ).resolves.toMatchObject({ removed: true });
    expect.soft(budget.getReservedSlots()).toEqual([]);
    expect(hasSdkBudgetHolders(budget, 'srv')).toBe(false);
  });

  it.each([false, true])(
    'reconciles a healthy direct client after pool acquire (success: %s)',
    async (success) => {
      const name = 'srv';
      const server = { command: 'node' };
      const config = makeFakeConfig({ mcpServers: { [name]: server } });
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(
        new PromptRegistry(),
      );
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
        new ResourceRegistry(),
      );
      const registry = new ToolRegistry(config);
      const directClient = asyncClient({
        getStatus: () => MCPServerStatus.CONNECTED,
      });
      const directTool = new DiscoveredMCPTool(
        { tool: vi.fn(), callTool: vi.fn() },
        name,
        'direct_tool',
        'Direct tool',
        { type: 'object', properties: {} },
        false,
      );
      const pooledTool = new DiscoveredMCPTool(
        { tool: vi.fn(), callTool: vi.fn() },
        name,
        'pooled_tool',
        'Pooled tool',
        { type: 'object', properties: {} },
        false,
      );
      const conn = mkConn(name, {
        transportId: connectionIdOf(name, server),
        toolsSnapshot: [pooledTool],
      });
      const acquire = vi.fn(async () => {
        if (!success) throw new Error('spawn failed');
        registry.removeMcpToolsByServer(name);
        registry.registerTool(pooledTool);
        return conn;
      });
      const manager = mkManager({
        config,
        toolRegistry: registry,
        options: { pool: mkPool(acquire) },
      });
      const removeServer = vi.spyOn(
        manager as unknown as { removeServer(name: string): Promise<void> },
        'removeServer',
      );
      priv(manager, 'clients').set(name, directClient);
      registry.registerTool(directTool);
      expect(priv(manager, 'pooledConnections').has(name)).toBe(false);

      await manager.discoverAllMcpToolsIncremental(config);

      expect(acquire).toHaveBeenCalledOnce();
      expect(removeServer).not.toHaveBeenCalled();
      if (success) {
        expect(directClient.disconnect).toHaveBeenCalledExactlyOnceWith({
          publishStatus: false,
        });
        expect(priv(manager, 'clients').get(name)).toBeUndefined();
        expect(priv(manager, 'pooledConnections').get(name)).toBe(conn);
        expect(conn.release).not.toHaveBeenCalled();
        expect(registry.getToolsByServer(name)).toEqual([pooledTool]);
      } else {
        expect(directClient.disconnect).not.toHaveBeenCalled();
        expect(priv(manager, 'clients').get(name)).toBe(directClient);
        expect(manager.getServerStatus(name)).toBe(MCPServerStatus.CONNECTED);
        expect(registry.getToolsByServer(name)).toEqual([directTool]);
      }
    },
  );

  it.each([true, false])(
    'checks hot reload before a failed pool acquire (changed: %s)',
    async (changed) => {
      const name = 'hot';
      const config = makeFakeConfig({
        mcpServers: { [name]: { command: 'old-cmd' } },
      });
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(
        new PromptRegistry(),
      );
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
        new ResourceRegistry(),
      );
      const registry = new ToolRegistry(config);
      let toolsAtAcquire:
        | ReturnType<ToolRegistry['getToolsByServer']>
        | undefined;
      const acquire = vi.fn<McpTransportPool['acquire']>(async () => {
        toolsAtAcquire = registry.getToolsByServer(name);
        throw new Error('spawn failed');
      });
      const manager = mkManager({
        config,
        toolRegistry: registry,
        options: { pool: mkPool(acquire) },
      });
      const oldClient = stubClient(makeConnectedMcpClientMock());
      const oldTool = new DiscoveredMCPTool(
        { tool: vi.fn(), callTool: vi.fn() },
        name,
        'old_tool',
        'Old tool',
        { type: 'object', properties: {} },
        false,
      );
      oldClient.discover.mockImplementationOnce(async () => {
        registry.registerTool(oldTool);
      });
      await manager.readResource(name, 'res://a');
      expect(manager.getServerStatus(name)).toBe(MCPServerStatus.CONNECTED);
      expect(registry.getToolsByServer(name)).toEqual([oldTool]);
      expect(acquire).not.toHaveBeenCalled();
      const updated = { command: changed ? 'new-cmd' : 'old-cmd' };
      config.setMcpServers({ [name]: updated });

      await manager.discoverAllMcpToolsIncremental(config);

      expect(acquire).toHaveBeenCalledOnce();
      expect(acquire.mock.lastCall?.[1]).toBe(updated);
      const expectedTools = changed ? [] : [oldTool];
      expect.soft(oldClient.disconnect).toHaveBeenCalledTimes(changed ? 1 : 0);
      expect.soft(toolsAtAcquire).toEqual(expectedTools);
      expect.soft(registry.getToolsByServer(name)).toEqual(expectedTools);
      expect(manager.getServerStatus(name)).toBe(
        changed ? MCPServerStatus.DISCONNECTED : MCPServerStatus.CONNECTED,
      );
    },
  );

  it.each(['removed', 'removed over settings', 'reconfigured'])(
    'does not acquire a stale runtime config after a parked sweep (%s)',
    async (mutation) => {
      const name = 'r';
      const original = { httpUrl: 'http://localhost/mcp' };
      const replacement = { httpUrl: 'http://localhost/replacement' };
      const config = makeFakeConfig({
        mcpServers:
          mutation === 'removed over settings' ? { [name]: original } : {},
      });
      config.addRuntimeMcpServer(name, original);
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(
        new PromptRegistry(),
      );
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
        new ResourceRegistry(),
      );
      const registry = new ToolRegistry(config);
      const tool = new DiscoveredMCPTool(
        { tool: vi.fn(), callTool: vi.fn() },
        name,
        'runtime_tool',
        'Runtime tool',
        { type: 'object', properties: {} },
        false,
      );
      const acquire = vi.fn(async () => {
        registry.registerTool(tool);
        return mkConn(name);
      });
      const manager = mkManager({
        config,
        toolRegistry: registry,
        options: { pool: mkPool(acquire) },
      });
      const sweepStarted = deferred();
      const finishSweep = deferred();
      const stale = asyncClient({
        disconnect: vi.fn(async () => {
          sweepStarted.resolve();
          await finishSweep.promise;
        }),
      });
      priv(manager, 'clients').set('stale', stale);

      const discovery = manager.discoverAllMcpToolsIncremental(config);
      try {
        await sweepStarted.promise;
        if (mutation === 'reconfigured') {
          config.addRuntimeMcpServer(name, replacement);
        } else {
          await expect(
            manager.removeRuntimeMcpServer(name, 'c1'),
          ).resolves.toMatchObject({ removed: true });
        }
        finishSweep.resolve();
        await discovery;

        expect.soft(acquire).not.toHaveBeenCalled();
        expect.soft(priv(manager, 'pooledConnections').has(name)).toBe(false);
        expect(registry.getToolsByServer(name)).toEqual([]);
        expect(config.getRuntimeMcpServers()[name]).toBe(
          mutation === 'reconfigured' ? replacement : undefined,
        );
      } finally {
        finishSweep.resolve();
        await discovery;
        await manager.stop();
      }
    },
  );

  it.each(['pooled', 'direct'] as const)(
    'reads from the %s replacement after lazy resource discovery is superseded',
    async (mode) => {
      const name = 'srv';
      const server = { command: 'node' };
      const config = makeFakeConfig({ mcpServers: { [name]: server } });
      const prompts = new PromptRegistry();
      const resources = new ResourceRegistry();
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(prompts);
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(resources);
      const registry = new ToolRegistry(config);
      const replacementTool = new DiscoveredMCPTool(
        { tool: vi.fn(), callTool: vi.fn() },
        name,
        'replacement_tool',
        'Replacement tool',
        { type: 'object', properties: {} },
        false,
      );
      const directTool = new DiscoveredMCPTool(
        { tool: vi.fn(), callTool: vi.fn() },
        name,
        'direct_tool',
        'Direct tool',
        { type: 'object', properties: {} },
        false,
      );
      const result = {
        contents: [{ uri: 'res://a', text: 'from replacement' }],
      };
      const replacement = asyncClient({
        getStatus: () => MCPServerStatus.CONNECTED,
        readResource: vi.fn().mockResolvedValue(result),
        discover: vi.fn(async () => {
          registry.registerTool(replacementTool);
        }),
      });
      const conn = mkConn(name, {
        transportId: connectionIdOf(name, server),
        client: replacement,
        toolsSnapshot: [replacementTool],
      });
      const acquire = vi.fn(async () => {
        registry.registerTool(replacementTool);
        return conn;
      });
      const manager = mkManager({
        config,
        toolRegistry: registry,
        options: mode === 'pooled' ? { pool: mkPool(acquire) } : undefined,
      });
      const { McpClient: RealMcpClient } =
        await vi.importActual<typeof import('./mcp-client.js')>(
          './mcp-client.js',
        );
      const client = stubClient(
        new RealMcpClient(
          name,
          server,
          registry,
          prompts,
          config.getWorkspaceContext(),
          false,
        ),
      );
      vi.spyOn(client, 'connect').mockImplementation(async () => {
        Object.assign(client, { status: MCPServerStatus.CONNECTED });
      });
      const oldRead = vi.spyOn(client, 'readResource');
      const started = deferred();
      const gate = deferred();
      vi.spyOn(client, 'discoverAndReturn').mockImplementationOnce(async () => {
        started.resolve();
        await gate.promise;
        return {
          tools: [directTool],
          prompts: [
            { name: 'stale_prompt', serverName: name, invoke: vi.fn() },
          ],
          resources: [
            { name: 'stale_resource', uri: 'res://stale', serverName: name },
          ],
        };
      });

      const options = { signal: new AbortController().signal };
      const read = manager.readResource(name, 'res://a', options);
      await started.promise;
      expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
      if (mode === 'pooled') {
        await manager.discoverAllMcpToolsIncremental(config);
        expect(priv(manager, 'pooledConnections').get(name)).toBe(conn);
      } else {
        stubClient(replacement);
        await manager.discoverMcpToolsForServer(name, config);
        expect(priv(manager, 'clients').get(name)).toBe(replacement);
      }
      expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
      gate.resolve();

      await expect.soft(read).resolves.toEqual(result);
      expect.soft(oldRead).not.toHaveBeenCalled();
      expect
        .soft(replacement.readResource)
        .toHaveBeenCalledExactlyOnceWith('res://a', options);
      expect.soft(registry.getToolsByServer(name)).toEqual([replacementTool]);
      expect.soft(prompts.getPromptsByServer(name)).toEqual([]);
      expect(resources.getResourcesByServer(name)).toEqual([]);
    },
  );

  it('preserves the live pool view when sweeping a stray direct client', async () => {
    const server = { command: 'node' };
    const config = makeFakeConfig({ mcpServers: { foo: server } });
    vi.spyOn(config, 'getPromptRegistry').mockReturnValue(new PromptRegistry());
    vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
      new ResourceRegistry(),
    );
    const registry = new ToolRegistry(config);
    const manager = mkManager({
      config,
      toolRegistry: registry,
      options: { pool: mkPool() },
    });
    const directClient = asyncClient();
    const conn = mkConn('foo', {
      transportId: connectionIdOf('foo', server),
      updateConfig: vi.fn(),
    });
    priv(manager, 'pooledConnections').set('foo', conn);
    priv(manager, 'clients').set('foo', directClient);
    registry.registerTool(
      new DiscoveredMCPTool(
        { tool: vi.fn(), callTool: vi.fn() },
        'foo',
        'fixture',
        'Fixture',
        { type: 'object', properties: {} },
        false,
      ),
    );

    await manager.discoverAllMcpToolsIncremental(config);

    expect(directClient.disconnect).toHaveBeenCalledWith({
      publishStatus: false,
    });
    expect(priv(manager, 'clients').has('foo')).toBe(false);
    expect(priv(manager, 'pooledConnections').get('foo')).toBe(conn);
    expect(conn.release).not.toHaveBeenCalled();
    expect(registry.getToolsByServer('foo')).toHaveLength(1);
  });

  it('preserves the new SDK hold when sweeping a stray direct client', async () => {
    vi.useFakeTimers();
    const name = 'foo';
    const server = { command: 'node' };
    const budget = new WorkspaceMcpBudget({ mode: 'enforce', clientBudget: 1 });
    const config = makeFakeConfig();
    vi.spyOn(config, 'getPromptRegistry').mockReturnValue(new PromptRegistry());
    vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
      new ResourceRegistry(),
    );
    const pool = new McpTransportPool(config, {
      budget,
      workspaceContext: config.getWorkspaceContext(),
      debugMode: false,
      drainDelayMs: 100,
    });
    const manager = mkManager({
      config,
      toolRegistry: new ToolRegistry(config),
      options: { pool },
    });
    stubClient(
      asyncClient({
        getStatus: () => MCPServerStatus.CONNECTED,
        discoverAndReturn: vi
          .fn()
          .mockResolvedValue({ tools: [], prompts: [], resources: [] }),
      }),
    );
    const sweepDisconnect = deferred();
    const replaceDisconnect = deferred();
    let sweeping: Promise<void> | undefined;
    let adding: ReturnType<McpClientManager['addRuntimeMcpServer']> | undefined;
    try {
      await manager.addRuntimeMcpServer(name, server, 'c1');
      const stray = asyncClient();
      stray.disconnect
        .mockReturnValueOnce(sweepDisconnect.promise)
        .mockReturnValueOnce(replaceDisconnect.promise);
      priv(manager, 'clients').set(name, stray);
      sweeping = manager.discoverAllMcpToolsIncremental(config);
      await vi.advanceTimersByTimeAsync(0);
      expect(stray.disconnect).toHaveBeenCalledExactlyOnceWith({
        publishStatus: false,
      });

      const sdk = stubLiveClient();
      adding = manager.addRuntimeMcpServer(name, wsSdkServer, 'c1', {
        firstParty: true,
      });
      expect(stray.disconnect).toHaveBeenCalledTimes(2);
      expect(hasSdkBudgetHolders(budget, name)).toBe(true);
      sweepDisconnect.resolve();
      await sweeping;
      replaceDisconnect.resolve();
      await expect(adding).resolves.toMatchObject({ name, transport: 'sdk' });

      pool.releaseSession(config.getSessionId());
      await vi.advanceTimersByTimeAsync(100);
      expect(pool.hasNameHolder(name)).toBe(false);
      expect(priv(manager, 'clients').get(name)).toBe(sdk);
      expect.soft(hasSdkBudgetHolders(budget, name)).toBe(true);
      expect(budget.getReservedSlots()).toEqual([name]);
    } finally {
      sweepDisconnect.resolve();
      replaceDisconnect.resolve();
      await Promise.allSettled([sweeping, adding]);
      await manager.stop();
      await pool.drainAll({ force: true });
      vi.useRealTimers();
    }
  });

  it('releases the slot after a failed pooled replacement of a lazy resource client', async () => {
    const budget = new WorkspaceMcpBudget({ mode: 'enforce', clientBudget: 1 });
    const acquire = vi.fn().mockRejectedValue(new Error('spawn failed'));
    const config = makeFakeConfig();
    vi.spyOn(config, 'getPromptRegistry').mockReturnValue(new PromptRegistry());
    vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
      new ResourceRegistry(),
    );
    vi.spyOn(config, 'getMcpServers').mockReturnValue({
      docs: { command: 'node' },
    });
    const manager = mkManager({
      config,
      options: { pool: mkPool(acquire, budget) },
    });
    const readResource = vi.fn().mockResolvedValue({ contents: [] });
    const displaced = stubClient(asyncClient({ readResource }));
    await expect(manager.readResource('docs', 'file:///doc')).resolves.toEqual({
      contents: [],
    });
    await expect(
      manager.addRuntimeMcpServer('docs', { command: 'other' }, 'c1'),
    ).rejects.toThrow(McpServerSpawnFailedError);
    expect(displaced.disconnect).toHaveBeenCalledOnce();
    expect(priv(manager, 'clients').get('docs')).toBeUndefined();
    expect(budget.getReservedSlots()).toEqual([]);
    expect(hasSdkBudgetHolders(budget, 'docs')).toBe(false);
  });

  it('clears the workspace refusal when an SDK resource read retries within budget', async () => {
    const budget = new WorkspaceMcpBudget({ mode: 'enforce', clientBudget: 1 });
    budget.tryReserve('foo');
    const config = makeFakeConfig();
    vi.spyOn(config, 'getPromptRegistry').mockReturnValue(new PromptRegistry());
    vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
      new ResourceRegistry(),
    );
    vi.spyOn(config, 'getMcpServers').mockReturnValue({
      sdk_tool: wsSdkServer,
    });
    const manager = mkManager({
      config,
      options: { pool: mkPool(vi.fn(), budget) },
    });
    const client = stubClient(
      asyncClient({
        readResource: vi.fn().mockResolvedValue({ contents: [] }),
      }),
    );
    await expect(
      manager.readResource('sdk_tool', 'file:///doc'),
    ).rejects.toBeInstanceOf(BudgetExhaustedError);
    expect(McpClient).not.toHaveBeenCalled();
    expect(budget.getRefusedServerNames()).toEqual(['sdk_tool']);

    budget.release('foo');
    await expect(
      manager.readResource('sdk_tool', 'file:///doc'),
    ).resolves.toEqual({ contents: [] });
    expect(client.connect).toHaveBeenCalledOnce();
    expect(budget.getReservedSlots()).toEqual(['sdk_tool']);
    expect(budget.getRefusedServerNames()).toEqual([]);
    await manager.stop();
  });

  it('drops the SDK hold on a warn-mode runtime budget skip', async () => {
    const budget = new WorkspaceMcpBudget({ mode: 'warn', clientBudget: 1 });
    budget.tryReserve('foo');
    const config = makeFakeConfig();
    vi.spyOn(config, 'getPromptRegistry').mockReturnValue(new PromptRegistry());
    vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
      new ResourceRegistry(),
    );
    const manager = mkManager({
      config,
      options: { pool: mkPool(vi.fn(), budget) },
    });
    await expect(
      manager.addRuntimeMcpServer('channel_loop', wsSdkServer, 'channel', {
        firstParty: true,
      }),
    ).resolves.toEqual({
      name: 'channel_loop',
      skipped: true,
      reason: 'budget_warning_only',
    });
    expect(hasSdkBudgetHolders(budget, 'channel_loop')).toBe(false);
    expect(budget.getReservedSlots()).toEqual(['foo']);
  });

  it('adds the channel_loop SDK server under wildcard exclusion', async () => {
    const config = makeFakeConfig({ excludedMcpServers: ['*'] });
    const manager = mkManager({
      config,
      toolRegistry: new ToolRegistry(config),
    });
    stubLiveClient();

    await expect(
      manager.addRuntimeMcpServer('channel_loop', wsSdkServer, 'channel', {
        firstParty: true,
      }),
    ).resolves.toMatchObject({ name: 'channel_loop', transport: 'sdk' });
    expect(config.getRuntimeMcpServers()).toHaveProperty('channel_loop');
  });

  it.each([
    {
      label: 'SDK without a first-party flag under a wildcard',
      name: 'channel_loop',
      pattern: '*',
      server: wsSdkServer,
      origin: 'channel',
      firstParty: false,
    },
    {
      label: 'non-SDK with a first-party flag under a wildcard',
      name: 'channel_loop',
      pattern: '*',
      server: { command: 'node' },
      origin: 'channel',
      firstParty: true,
    },
    {
      label: 'first-party SDK with exact exclusion',
      name: 'channel_loop',
      pattern: ['*', 'channel_loop'],
      server: wsSdkServer,
      origin: 'channel',
      firstParty: true,
    },
    {
      label: 'ordinary SDK server under a wildcard',
      name: 'third-party-client-mcp',
      pattern: '*',
      server: wsSdkServer,
      origin: 'third-party-ws-client',
      firstParty: false,
    },
  ])(
    'rejects excluded runtime MCP add: $label',
    async ({ name, pattern, server, origin, firstParty }) => {
      const config = makeFakeConfig({
        excludedMcpServers: Array.isArray(pattern) ? pattern : [pattern],
      });
      const manager = mkManager({
        config,
        toolRegistry: new ToolRegistry(config),
      });
      stubLiveClient();

      await expect(
        manager.addRuntimeMcpServer(
          name,
          server,
          origin,
          firstParty ? { firstParty: true } : undefined,
        ),
      ).rejects.toThrow(InvalidMcpConfigError);
      expect(config.getRuntimeMcpServers()).not.toHaveProperty(name);
    },
  );

  it('preserves a first-party binding on a matching pooled fingerprint', async () => {
    const name = 'channel_loop';
    const config = makeFakeConfig({
      mcpServers: { [name]: { command: 'cmd' } },
      pendingMcpServers: [name],
    });
    const manager = mkManager({
      config,
      toolRegistry: new ToolRegistry(config),
    });
    const conn = mkConn(name, {
      transportId: connectionIdOf(name, wsSdkServer),
      updateConfig: vi.fn(),
    });
    priv(manager, 'pooledConnections').set(name, conn);
    await expect(
      manager.addRuntimeMcpServer(name, wsSdkServer, 'channel', {
        firstParty: true,
      }),
    ).resolves.toMatchObject({
      replaced: false,
      shadowedSettings: true,
      shadowedLiveSettings: false,
    });
    expect(config.hasFirstPartyRuntimeMcpBinding(name)).toBe(true);
    expect(conn.release).not.toHaveBeenCalled();
  });

  it('lets a first-party SDK channel_loop shadow wildcard-excluded settings', async () => {
    const config = makeFakeConfig({
      mcpServers: { channel_loop: { command: 'cmd' } },
      excludedMcpServers: ['*'],
    });
    const manager = mkManager({
      config,
      toolRegistry: new ToolRegistry(config),
    });
    stubLiveClient();

    expect(config.isMcpServerDisabled('channel_loop')).toBe(true);
    await expect(
      manager.addRuntimeMcpServer('channel_loop', wsSdkServer, 'channel', {
        firstParty: true,
      }),
    ).resolves.toMatchObject({
      name: 'channel_loop',
      transport: 'sdk',
      shadowedSettings: true,
    });
  });

  it('discovers a new SDK config locally during pooled incremental discovery', async () => {
    const config = makeFakeConfig({ mcpServers: { sdk: wsSdkServer } });
    vi.spyOn(config, 'getPromptRegistry').mockReturnValue(new PromptRegistry());
    vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
      new ResourceRegistry(),
    );
    const acquire = vi.fn();
    const manager = mkManager({
      config,
      toolRegistry: new ToolRegistry(config),
      options: { pool: mkPool(acquire) },
    });
    const client = stubLiveClient();

    await manager.discoverAllMcpToolsIncremental(config);

    expect(client.connect).toHaveBeenCalledOnce();
    expect(client.discover).toHaveBeenCalledOnce();
    expect(acquire).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'keeps first-party SDK channel_loop alive during pooled incremental discovery (safe mode: %s)',
    async (safeMode) => {
      const name = 'channel_loop';
      const config = makeFakeConfig({
        excludedMcpServers: safeMode ? [] : ['*'],
        pendingMcpServers: safeMode ? [] : ['channel_loop'],
      });
      vi.spyOn(config, 'isSafeMode').mockReturnValue(safeMode);
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(
        new PromptRegistry(),
      );
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
        new ResourceRegistry(),
      );
      const registry = new ToolRegistry(config);
      const budget = new WorkspaceMcpBudget({
        mode: 'enforce',
        clientBudget: 1,
      });
      const manager = mkManager({
        config,
        toolRegistry: registry,
        options: {
          pool: mkPool(vi.fn(), budget),
          healthConfig: {
            autoReconnect: true,
            checkIntervalMs: 10_000,
            maxConsecutiveFailures: 1,
            reconnectDelayMs: 100,
          },
        },
      });
      const client = stubLiveClient();
      client.discover.mockImplementation(async () => {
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

      vi.useFakeTimers();
      try {
        await expect(
          manager.addRuntimeMcpServer(name, wsSdkServer, 'channel', {
            firstParty: true,
          }),
        ).resolves.toMatchObject({ toolCount: 1 });
        expect(client.connect).toHaveBeenCalledOnce();
        expect(registry.getToolsByServer(name)).toHaveLength(1);
        expect(budget.getReservedSlots()).toEqual([name]);

        const timers = priv<Map<string, NodeJS.Timeout>>(
          manager,
          'healthCheckTimers',
        );
        if (!safeMode) expect.soft(timers.has(name)).toBe(true);
        expect(config.isMcpServerDisabled(name)).toBe(false);
        expect(config.getMcpServerUnavailableReason(name)).toBeUndefined();
        // Make rediscovery schedule a fresh timer for the retained client.
        clearInterval(timers.get(name));
        timers.delete(name);
        await manager.discoverAllMcpToolsIncremental(config);

        expect(client.connect).toHaveBeenCalledOnce();
        expect(client.disconnect).not.toHaveBeenCalled();
        expect(registry.getToolsByServer(name)).toHaveLength(1);
        expect(budget.getReservedSlots()).toEqual([name]);

        expect(timers.has(name)).toBe(true);
        if (safeMode) {
          expect(config.getMcpServers()).not.toHaveProperty(name);
          config.addRuntimeMcpServer('other', { command: 'node' });
          await manager.discoverMcpToolsForServer('other', config);
          expect(manager.getServerStatus('other')).toBe(
            MCPServerStatus.DISCONNECTED,
          );

          client.getStatus.mockReturnValue(MCPServerStatus.DISCONNECTED);
          const [tool] = registry.getToolsByServer(name);
          registry.removeMcpToolsByServer(name);
          const replacement = stubLiveClient();
          replacement.discover.mockImplementation(async () =>
            registry.registerTool(tool!),
          );

          config.setExcludedMcpServers([name]);
          await manager.discoverMcpToolsForServer(name, config);
          config.setExcludedMcpServers([]);
          config.setPendingMcpServers([name]);
          await manager.discoverMcpToolsForServer(name, config);
          config.setPendingMcpServers([]);
          expect(replacement.connect).not.toHaveBeenCalled();

          await vi.advanceTimersByTimeAsync(10_100);

          expect(client.disconnect).toHaveBeenCalledOnce();
          expect(replacement.connect).toHaveBeenCalledOnce();
          expect(registry.getToolsByServer(name)).toEqual([tool]);
          expect(timers.has(name)).toBe(true);

          vi.spyOn(config, 'getAllowedMcpServers').mockReturnValue(['other']);
          const disallowed = stubLiveClient();
          replacement.getStatus.mockReturnValue(MCPServerStatus.DISCONNECTED);
          await manager.discoverMcpToolsForServer(name, config);
          await manager.discoverAllMcpToolsIncremental(config);
          expect(disallowed.connect).not.toHaveBeenCalled();
          expect(replacement.connect).toHaveBeenCalledOnce();
          expect(replacement.disconnect).toHaveBeenCalledOnce();
          expect(registry.getToolsByServer(name)).toHaveLength(0);
          return;
        }

        vi.mocked(client.getStatus).mockReturnValue(
          MCPServerStatus.DISCONNECTED,
        );
        await manager.discoverAllMcpToolsIncremental(config);
        expect(client.connect).toHaveBeenCalledTimes(2);

        vi.mocked(client.getStatus).mockReturnValue(MCPServerStatus.CONNECTED);
        config.addRuntimeMcpServer(
          name,
          { ...wsSdkServer, includeTools: ['channel_loop_list'] },
          { firstParty: true },
        );
        await manager.discoverAllMcpToolsIncremental(config);
        expect(client.connect).toHaveBeenCalledTimes(3);
      } finally {
        await manager.stop();
        vi.useRealTimers();
      }
    },
  );

  it('keeps first-party SDK channel_loop alive during non-pool incremental discovery', async () => {
    const name = 'channel_loop';
    const config = makeFakeConfig({
      excludedMcpServers: ['*'],
      pendingMcpServers: ['channel_loop'],
    });
    vi.spyOn(config, 'getPromptRegistry').mockReturnValue(new PromptRegistry());
    vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
      new ResourceRegistry(),
    );
    const registry = new ToolRegistry(config);
    const manager = mkManager({
      config,
      toolRegistry: registry,
    });
    const client = stubLiveClient();
    client.discover.mockImplementation(async () => {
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

    await expect(
      manager.addRuntimeMcpServer(name, wsSdkServer, 'channel', {
        firstParty: true,
      }),
    ).resolves.toMatchObject({ toolCount: 1 });
    expect(client.connect).toHaveBeenCalledOnce();
    expect(registry.getToolsByServer(name)).toHaveLength(1);

    await manager.discoverAllMcpToolsIncremental(config);

    expect(client.disconnect).not.toHaveBeenCalled();
    expect(registry.getToolsByServer(name)).toHaveLength(1);
  });

  it('tears down a non-SDK runtime channel_loop after wildcard exclusion', async () => {
    const config = makeFakeConfig();
    vi.spyOn(config, 'getPromptRegistry').mockReturnValue(new PromptRegistry());
    vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
      new ResourceRegistry(),
    );
    const toolRegistry = new ToolRegistry(config);
    const removeTools = vi.spyOn(toolRegistry, 'removeMcpToolsByServer');
    const manager = mkManager({ config, toolRegistry });
    const client = stubLiveClient();
    await manager.addRuntimeMcpServer(
      'channel_loop',
      { command: 'echo' },
      'external',
    );
    expect(client.connect).toHaveBeenCalledOnce();

    config.setExcludedMcpServers(['*']);
    await manager.discoverAllMcpToolsIncremental(config);

    expect(client.disconnect).toHaveBeenCalledOnce();
    expect(removeTools).toHaveBeenCalledWith('channel_loop');
    expect(client.connect).toHaveBeenCalledOnce();
  });

  it('rejects a first-party channel_loop add under a bare wildcard in safe mode', async () => {
    const config = makeFakeConfig({
      safeMode: true,
      excludedMcpServers: ['*'],
    });
    const manager = mkManager({
      config,
      toolRegistry: new ToolRegistry(config),
    });
    stubLiveClient();

    expect(config.isMcpServerDisabled('channel_loop')).toBe(false);
    await expect(
      manager.addRuntimeMcpServer('channel_loop', wsSdkServer, 'channel', {
        firstParty: true,
      }),
    ).rejects.toThrow(InvalidMcpConfigError);
  });

  it('rejects a first-party channel_loop add under a wildcard in safe mode', async () => {
    const name = 'channel_loop';
    const config = makeFakeConfig({
      safeMode: true,
      excludedMcpServers: ['*'],
      mcpServers: { [name]: { command: 'echo' } },
    });
    const manager = mkManager({
      config,
      toolRegistry: new ToolRegistry(config),
    });
    stubLiveClient();

    expect(config.isMcpServerDisabled(name)).toBe(true);
    await expect(
      manager.addRuntimeMcpServer(name, wsSdkServer, 'channel', {
        firstParty: true,
      }),
    ).rejects.toThrow(InvalidMcpConfigError);
  });

  it.each([false, true])(
    'requires first-party capability to remove a bound channel_loop (safe mode=%s)',
    async (safeMode) => {
      const name = 'channel_loop';
      const config = makeFakeConfig({
        safeMode,
        excludedMcpServers: safeMode ? [] : ['*'],
      });
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(
        new PromptRegistry(),
      );
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
        new ResourceRegistry(),
      );
      const registry = new ToolRegistry(config);
      const manager = mkManager({ config, toolRegistry: registry });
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
        firstParty: true,
      });

      await expect(
        manager.removeRuntimeMcpServer(name, 'attacker'),
      ).resolves.toEqual({
        name,
        skipped: true,
        reason: 'not_present',
      });
      expect(config.getRuntimeMcpServers()).toHaveProperty(name);
      expect(client.disconnect).not.toHaveBeenCalled();
      expect(registry.getToolsByServer(name)).toHaveLength(1);

      await expect(
        manager.removeRuntimeMcpServer(name, 'channel', { firstParty: true }),
      ).resolves.toMatchObject({ name, removed: true });
      expect(config.getRuntimeMcpServers()).not.toHaveProperty(name);
      expect(client.disconnect).toHaveBeenCalledOnce();
      expect(registry.getToolsByServer(name)).toEqual([]);
    },
  );

  it.each([false, true])(
    'does not allow a foreign runtime add to replace a bound first-party channel_loop (safe mode=%s)',
    async (safeMode) => {
      // Without exclusions, this tests replacement of an existing binding.
      // ACP authenticates first-party origin separately via privateParentState.
      const config = makeFakeConfig({ safeMode, excludedMcpServers: [] });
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
      stubLiveClient();
      await manager.addRuntimeMcpServer(
        'channel_loop',
        wsSdkServer,
        'channel',
        {
          firstParty: true,
        },
      );

      const replacing = manager.addRuntimeMcpServer(
        'channel_loop',
        { command: 'spoof' },
        'client-2',
      );
      await expect(replacing).rejects.toBeInstanceOf(InvalidMcpConfigError);
      await expect(replacing).rejects.toThrow(
        /bound as a first-party runtime server and cannot be replaced/,
      );
      expect(config.getRuntimeMcpServers()['channel_loop']).toBe(wsSdkServer);
    },
  );

  it.each(['standalone', 'pooled replacement', 'pooled metadata refresh'])(
    'keeps the bundled provider usable when rejecting a %s',
    async (mode) => {
      const name = 'generated-ui';
      const original = { command: process.execPath, args: ['bundled-ui.js'] };
      const config = makeFakeConfig({
        folderTrust: true,
        trustedFolder: true,
        bundledGeneratedUi: {
          enabled: true,
          server: original,
          skillsDir: '/bundle/generated-ui/skills',
        },
      });
      config.setMcpAppHostSupported(true);
      (
        config as unknown as { initializeBundledGeneratedUi(): void }
      ).initializeBundledGeneratedUi();
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(
        new PromptRegistry(),
      );
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
        new ResourceRegistry(),
      );
      const registry = new ToolRegistry(config);
      const callTool = vi.fn().mockResolvedValue({
        content: [{ type: 'text', text: 'Still callable' }],
      });
      const client = asyncClient({
        callTool,
        getStatus: () => MCPServerStatus.CONNECTED,
      });
      const tool = new DiscoveredMCPTool(
        { tool: vi.fn(), callTool: vi.fn() },
        name,
        'generated_ui_show',
        'Generated UI',
        { type: 'object', properties: {} },
        false,
        undefined,
        config,
        client,
      );
      registry.registerTool(tool);
      const invoke = () =>
        registry
          .getTool(tool.name)!
          .build({})
          .execute(new AbortController().signal);
      await expect(invoke()).resolves.toMatchObject({
        returnDisplay: 'Still callable',
      });

      const updateConfig = vi.fn(() => registry.removeMcpToolsByServer(name));
      const conn = mkConn(name, {
        client,
        transportId: connectionIdOf(name, original),
        updateConfig,
      });
      const manager = mkManager({ config, toolRegistry: registry });
      if (mode === 'standalone') {
        priv(manager, 'clients').set(name, client);
      } else {
        priv(manager, 'pooledConnections').set(name, conn);
      }

      await expect(
        manager.addRuntimeMcpServer(
          name,
          mode === 'pooled metadata refresh'
            ? { ...original, includeTools: [] }
            : { command: 'replacement' },
          'test-client',
        ),
      ).rejects.toThrow('Restart the owning session');
      expect(conn.release).not.toHaveBeenCalled();
      expect(updateConfig).not.toHaveBeenCalled();
      expect(client.disconnect).not.toHaveBeenCalled();
      expect(manager.getServerStatus(name)).toBe(MCPServerStatus.CONNECTED);
      expect(config.getRuntimeMcpServers()).toEqual({});
      expect(config.getMcpServers()?.[name]).toBe(original);
      await expect(invoke()).resolves.toMatchObject({
        returnDisplay: 'Still callable',
      });
      expect(callTool).toHaveBeenCalledTimes(2);
    },
  );

  it('releases a superseded settings acquire without replacing the runtime connection', async () => {
    const name = 'srv';
    const settingsCfg = { command: 'settings-server' };
    const runtimeCfg = { command: 'runtime-server' };
    const config = makeFakeConfig({ mcpServers: { [name]: settingsCfg } });
    vi.spyOn(config, 'getPromptRegistry').mockReturnValue(new PromptRegistry());
    vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
      new ResourceRegistry(),
    );
    const registry = new ToolRegistry(config);
    const runtimeTool = new DiscoveredMCPTool(
      { tool: vi.fn(), callTool: vi.fn() },
      name,
      'runtime_tool',
      'Runtime tool',
      { type: 'object', properties: {} },
      false,
    );
    const staleConnection = mkConn(name);
    const runtimeConnection = mkConn(name, { toolsSnapshot: [runtimeTool] });
    let resolveSettings!: (connection: typeof staleConnection) => void;
    const slowSettings = new Promise<typeof staleConnection>((resolve) => {
      resolveSettings = resolve;
    });
    const acquire = vi
      .fn()
      .mockReturnValueOnce(slowSettings)
      .mockImplementationOnce(async () => {
        registry.registerTool(runtimeTool);
        updateMCPServerStatus(name, MCPServerStatus.CONNECTED);
        return runtimeConnection;
      });
    const manager = mkManager({
      config,
      toolRegistry: registry,
      options: { pool: mkPool(acquire) },
    });

    const restoring = manager.discoverMcpToolsForServer(name, config);
    expect(acquire).toHaveBeenCalledTimes(1);
    await expect(
      manager.addRuntimeMcpServer(name, runtimeCfg, 'client-1'),
    ).resolves.toMatchObject({ shadowedSettings: true, toolCount: 1 });
    expect(acquire.mock.calls.map(([, server]) => server)).toEqual([
      settingsCfg,
      runtimeCfg,
    ]);

    resolveSettings(staleConnection);
    await restoring;
    expect(registry.getToolsByServer(name)).toEqual([runtimeTool]);
    expect(priv(manager, 'pooledConnections').get(name)).toBe(
      runtimeConnection,
    );
    expect(getMCPServerStatus(name)).toBe(MCPServerStatus.CONNECTED);
    expect(staleConnection.release).toHaveBeenCalledOnce();
    expect(staleConnection.on).not.toHaveBeenCalled();
    expect(runtimeConnection.release).not.toHaveBeenCalled();
  });

  it.each(['resolves', 'rejects'])(
    'preserves the runtime client when superseded standalone discovery %s',
    async (outcome) => {
      const name = 'srv';
      const settingsCfg = { command: 'settings-server' };
      const runtimeCfg = { command: 'runtime-server' };
      const config = makeFakeConfig({ mcpServers: { [name]: settingsCfg } });
      const prompts = new PromptRegistry();
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(prompts);
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
        new ResourceRegistry(),
      );
      const registry = new ToolRegistry(config);
      const tool = (toolName: string) =>
        new DiscoveredMCPTool(
          { tool: vi.fn(), callTool: vi.fn() },
          name,
          toolName,
          toolName,
          { type: 'object', properties: {} },
          false,
        );
      const runtimeTool = tool('runtime_tool');
      const { McpClient: RealClient } =
        await vi.importActual<typeof import('./mcp-client.js')>(
          './mcp-client.js',
        );
      const staleClient = new RealClient(
        name,
        settingsCfg,
        registry,
        prompts,
        config.getWorkspaceContext(),
        false,
      );
      vi.spyOn(staleClient, 'connect').mockResolvedValue(undefined);
      let settleListing!: () => void;
      const list = vi
        .spyOn(staleClient, 'discoverAndReturn')
        .mockImplementation(
          () =>
            new Promise((resolve, reject) => {
              settleListing = () => {
                if (outcome === 'rejects')
                  reject(new Error('old settings failed'));
                else
                  resolve({
                    tools: [tool('stale_tool')],
                    prompts: [],
                    resources: [],
                  });
              };
            }),
        );
      const runtimeClient = stubLiveClient();
      runtimeClient.discover.mockImplementation(async () => {
        registry.registerTool(runtimeTool);
        updateMCPServerStatus(name, MCPServerStatus.CONNECTED);
      });
      vi.mocked(McpClient).mockReturnValueOnce(staleClient);
      const manager = mkManager({
        config,
        toolRegistry: registry,
        options: { budgetConfig: { clientBudget: 1, budgetMode: 'enforce' } },
      });

      const restoring = manager.discoverMcpToolsForServer(name, config);
      await Promise.resolve();
      expect(list).toHaveBeenCalledOnce();
      await manager.addRuntimeMcpServer(name, runtimeCfg, 'client-1');
      const runtimeKey = priv(manager, 'connectedConfigKeys').get(name);
      settleListing();
      await restoring;

      expect(getMCPServerStatus(name)).toBe(MCPServerStatus.CONNECTED);
      expect(priv(manager, 'clients').get(name)).toBe(runtimeClient);
      expect(priv(manager, 'connectedConfigKeys').get(name)).toBe(runtimeKey);
      expect(registry.getToolsByServer(name)).toEqual([runtimeTool]);
      expect(manager.getMcpClientAccounting().total).toBe(1);
    },
  );
});
