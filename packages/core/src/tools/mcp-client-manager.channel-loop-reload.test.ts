/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { PromptRegistry } from '../prompts/prompt-registry.js';
import { ResourceRegistry } from '../resources/resource-registry.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { McpTransportPool } from './mcp-transport-pool.js';
import { WorkspaceMcpBudget } from './mcp-workspace-budget.js';
import { MCPServerStatus } from './mcp-client.js';
import { McpBudgetWouldExceedError } from './mcp-errors.js';
import { SdkControlClientTransport } from './sdk-control-client-transport.js';
import { ToolRegistry } from './tool-registry.js';

const name = 'channel_loop';

describe.each([false, true])('channel_loop reload (pooled=%s)', (pooled) => {
  function setupManager(safeMode: boolean, budget?: WorkspaceMcpBudget) {
    const config = makeFakeConfig({
      safeMode,
      trustedFolder: true,
      excludedMcpServers: safeMode ? [] : ['*'],
    });
    if (pooled) {
      config.setMcpTransportPool(
        new McpTransportPool(config, {
          workspaceContext: config.getWorkspaceContext(),
          debugMode: false,
          budget,
        }),
      );
    }
    vi.spyOn(config, 'getPromptRegistry').mockReturnValue(new PromptRegistry());
    vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
      new ResourceRegistry(),
    );
    const start = vi.spyOn(SdkControlClientTransport.prototype, 'start');
    const close = vi.spyOn(SdkControlClientTransport.prototype, 'close');
    const registry = new ToolRegistry(config, undefined, async (_, message) => {
      if (!('id' in message) || !('method' in message)) return message;
      const result =
        message.method === 'initialize'
          ? {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'channel_loop', version: '1' },
            }
          : { tools: [{ name: 'list', inputSchema: { type: 'object' } }] };
      return { jsonrpc: '2.0', id: message.id, result };
    });
    const manager = registry.getMcpClientManager();
    onTestFinished(async () => {
      await manager.stop();
      start.mockRestore();
      close.mockRestore();
    });
    return { config, manager, registry, start, close };
  }

  async function setup(safeMode = false) {
    const context = setupManager(safeMode);
    const { manager, registry } = context;
    const register = () =>
      manager.addRuntimeMcpServer('channel_loop', { type: 'sdk' }, 'channel', {
        firstParty: true,
      });
    await register();
    function expectConnected() {
      expect(manager.getServerStatus(name)).toBe(MCPServerStatus.CONNECTED);
      expect(registry.getToolsByServer(name)).toHaveLength(1);
    }
    expectConnected();
    return { ...context, register, expectConnected };
  }

  it('keeps the SDK transport open on unrelated MCP reload', async () => {
    const { config, manager, start, close, expectConnected } = await setup();
    config.setMcpServers({ other: { command: 'other' } });
    await manager.discoverAllMcpToolsIncremental(config);
    expect(start).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    expectConnected();
  });

  it('disconnects and clears tools on exact exclusion', async () => {
    const { config, manager, registry, close } = await setup();
    config.setExcludedMcpServers([name]);
    await manager.discoverAllMcpToolsIncremental(config);
    expect(close).toHaveBeenCalledOnce();
    expect(registry.getToolsByServer(name)).toEqual([]);
    expect(manager.getServerStatus(name)).toBe(MCPServerStatus.DISCONNECTED);
  });

  it('restores tools after an exact exclusion is lifted on reload', async () => {
    const { config, manager, registry, start, close, expectConnected } =
      await setup();
    config.setExcludedMcpServers([name]);
    await manager.discoverAllMcpToolsIncremental(config);
    expect(registry.getToolsByServer(name)).toEqual([]);
    config.setExcludedMcpServers(['channel_*']);
    await manager.discoverAllMcpToolsIncremental(config);
    expect(start).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledOnce();
    expectConnected();
  });

  it('removes a binding when the allowlist stops admitting it', async () => {
    const { config, manager, registry, close } = await setup();
    config.setAllowedMcpServers(['other']);
    await manager.discoverAllMcpToolsIncremental(config);
    expect(close).toHaveBeenCalledOnce();
    expect(registry.getToolsByServer(name)).toEqual([]);
    expect(config.getMcpServerUnavailableReason(name)).toBe('not_allowed');
  });

  it('preserves a non-excluded safe-mode SDK binding on reload', async () => {
    const { config, manager, register, start, close, expectConnected } =
      await setup(true);
    expect.soft(config.isFirstPartyRuntimeMcpServer(name)).toBe(true);
    expect(config.getMcpServers()).not.toHaveProperty(name);
    await manager.discoverAllMcpToolsIncremental(config);
    expectConnected();
    await expect(register()).resolves.toMatchObject({
      replaced: false,
      toolCount: 1,
    });
    expect(start).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    expectConnected();
  });

  it.each(['*', name])(
    'drops a safe-mode SDK binding excluded by %s',
    async (pattern) => {
      const { config, manager, registry, close, register } = await setup(true);
      config.setExcludedMcpServers([pattern]);
      await expect(register()).rejects.toThrow('excludedMcpServers');
      await manager.discoverAllMcpToolsIncremental(config);
      expect(close).toHaveBeenCalledOnce();
      expect(registry.getToolsByServer(name)).toEqual([]);
      expect(manager.getServerStatus(name)).toBe(MCPServerStatus.DISCONNECTED);
    },
  );

  it('can rediscover a safe-mode SDK server individually', async () => {
    const { config, manager, start, expectConnected } = await setup(true);
    await manager.disconnectServer(name);
    await manager.discoverMcpToolsForServer(name, config);
    expect(start).toHaveBeenCalledTimes(2);
    expectConnected();
  });

  it('rediscovers tools after the registry clears them for full discovery', async () => {
    const { registry, expectConnected, start } = await setup();
    await registry.discoverMcpTools();
    expect(start).toHaveBeenCalledTimes(2);
    expectConnected();
  });

  if (!pooled) {
    it('drops an ordinary SDK server on safe-mode reload and skips individual rediscovery', async () => {
      const { config, manager, registry, expectConnected } = await setup(true);
      await manager.addRuntimeMcpServer(
        'ordinary',
        { type: 'sdk' },
        'external',
      );
      expect(manager.getServerStatus('ordinary')).toBe(
        MCPServerStatus.CONNECTED,
      );
      expect(registry.getToolsByServer('ordinary')).toHaveLength(1);

      function expectOnlyChannelLoopConnected() {
        expect(manager.getServerStatus('ordinary')).toBe(
          MCPServerStatus.DISCONNECTED,
        );
        expect(registry.getToolsByServer('ordinary')).toEqual([]);
        expectConnected();
      }

      await manager.discoverAllMcpToolsIncremental(config);
      expectOnlyChannelLoopConnected();
      await manager.discoverMcpToolsForServer('ordinary', config);
      expectOnlyChannelLoopConnected();
    });
  }

  if (pooled) {
    it('keeps an ordinary SDK client connected until removal frees its workspace budget slot', async () => {
      const budget = new WorkspaceMcpBudget({
        clientBudget: 1,
        mode: 'enforce',
      });
      const { config, manager, close } = setupManager(false, budget);
      const add = (server: string) =>
        manager.addRuntimeMcpServer(server, { type: 'sdk' }, 'external');
      config.setExcludedMcpServers([]);
      await add('ordinary');
      config.setExcludedMcpServers(['ordinary']);
      await manager.discoverAllMcpToolsIncremental(config);

      expect(manager.getServerStatus('ordinary')).toBe(
        MCPServerStatus.CONNECTED,
      );
      expect(close).not.toHaveBeenCalled();
      expect(budget.getReservedSlots()).toEqual(['ordinary']);
      await expect(add('next')).rejects.toThrow(McpBudgetWouldExceedError);

      await manager.removeRuntimeMcpServer('ordinary', 'external');
      expect(close).toHaveBeenCalledOnce();
      expect(budget.getReservedSlots()).toEqual([]);
      await expect(add('next')).resolves.toMatchObject({ toolCount: 1 });
      expect(budget.getReservedSlots()).toEqual(['next']);
    });

    it('rediscovers a connected SDK binding whose tools are missing', async () => {
      const { config, registry, manager, start, expectConnected } =
        await setup();
      registry.removeMcpToolsByServer(name);
      expect(registry.getToolsByServer(name)).toEqual([]);
      await manager.discoverAllMcpToolsIncremental(config);
      expect(start).toHaveBeenCalledTimes(2);
      expectConnected();
    });

    it('keeps rediscovering an ordinary SDK binding on incremental reload', async () => {
      const { config, manager, registry, start, close, expectConnected } =
        await setup();
      config.setExcludedMcpServers([]);
      await manager.addRuntimeMcpServer(
        'ordinary',
        { type: 'sdk' },
        'external',
      );
      expect(start).toHaveBeenCalledTimes(2);
      await manager.discoverAllMcpToolsIncremental(config);
      expect(start).toHaveBeenCalledTimes(3);
      expect(close).toHaveBeenCalledOnce();
      expect(registry.getToolsByServer('ordinary')).toHaveLength(1);
      expectConnected();
    });
  }

  it('reuses an unchanged binding on repeat registration', async () => {
    const { register, start, close, expectConnected } = await setup();
    await expect(register()).resolves.toMatchObject({
      replaced: false,
      toolCount: 1,
      shadowedSettings: false,
    });
    expect(start).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    expectConnected();
  });
});
