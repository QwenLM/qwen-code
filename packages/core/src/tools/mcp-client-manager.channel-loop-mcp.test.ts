/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  InvalidMcpConfigError,
  McpClientManager,
} from './mcp-client-manager.js';
import { McpClient, MCPServerStatus } from './mcp-client.js';
import { DiscoveredMCPTool } from './mcp-tool.js';
import { ToolRegistry } from './tool-registry.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { PromptRegistry } from '../prompts/prompt-registry.js';
import { ResourceRegistry } from '../resources/resource-registry.js';

vi.mock('./mcp-client.js', async () => {
  const originalModule = await vi.importActual('./mcp-client.js');
  return {
    ...originalModule,
    McpClient: vi.fn(),
    populateMcpServerCommand: vi.fn((servers) => servers),
  };
});

describe('McpClientManager — channel_loop runtime admission', () => {
  function setupManager(configOverrides: Record<string, unknown>) {
    const config = makeFakeConfig(configOverrides);
    const promptRegistry = new PromptRegistry();
    const resourceRegistry = new ResourceRegistry();
    vi.spyOn(config, 'getPromptRegistry').mockReturnValue(promptRegistry);
    vi.spyOn(config, 'getResourceRegistry').mockReturnValue(resourceRegistry);
    const toolRegistry = new ToolRegistry(config);
    const manager = new McpClientManager(config, toolRegistry);
    const client = {
      connect: vi.fn(),
      discover: vi.fn(),
      disconnect: vi.fn(),
      getStatus: vi.fn().mockReturnValue(MCPServerStatus.CONNECTED),
    };
    vi.mocked(McpClient).mockReturnValue(client as unknown as McpClient);
    return { config, manager, toolRegistry, client };
  }

  const wsSdkServer = { type: 'sdk', __clientMcpOverWs: true } as const;

  it('adds the channel_loop SDK server under wildcard exclusion', async () => {
    const { config, manager } = setupManager({ excludedMcpServers: ['*'] });

    await expect(
      manager.addRuntimeMcpServer('channel_loop', wsSdkServer, 'channel', {
        firstParty: true,
      }),
    ).resolves.toMatchObject({ name: 'channel_loop', transport: 'sdk' });
    expect(config.getRuntimeMcpServers()).toHaveProperty('channel_loop');
    expect(config.isFirstPartyRuntimeMcpServer('channel_loop')).toBe(true);
    expect(config.isMcpServerDisabled('channel_loop')).toBe(false);
  });

  it('rejects a runtime server disabled outside the exclusion list', async () => {
    const { config, manager, client } = setupManager({
      excludedMcpServers: [],
    });
    const name = 'extension-server';
    vi.spyOn(config, 'isMcpServerDisabled').mockImplementation(
      (serverName) => serverName === name,
    );

    await expect(
      manager.addRuntimeMcpServer(name, wsSdkServer, 'client'),
    ).rejects.toThrow(InvalidMcpConfigError);
    expect(client.connect).not.toHaveBeenCalled();
    expect(config.getRuntimeMcpServers()).not.toHaveProperty(name);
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
      label: 'ordinary SDK with a forged first-party flag',
      name: 'other',
      pattern: '*',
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
      const { config, manager } = setupManager({
        excludedMcpServers: Array.isArray(pattern) ? pattern : [pattern],
      });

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
  it('rejects a first-party channel_loop add under a bare wildcard in safe mode', async () => {
    const { config, manager } = setupManager({
      safeMode: true,
      excludedMcpServers: ['*'],
    });

    expect(config.isMcpServerDisabled('channel_loop')).toBe(true);
    await expect(
      manager.addRuntimeMcpServer('channel_loop', wsSdkServer, 'channel', {
        firstParty: true,
      }),
    ).rejects.toThrow(InvalidMcpConfigError);
  });

  it('rejects a first-party channel_loop add under a wildcard in safe mode', async () => {
    const name = 'channel_loop';
    const { config, manager } = setupManager({
      safeMode: true,
      excludedMcpServers: ['*'],
      mcpServers: { [name]: { command: 'echo' } },
    });

    expect(config.isMcpServerDisabled(name)).toBe(true);
    await expect(
      manager.addRuntimeMcpServer(name, wsSdkServer, 'channel', {
        firstParty: true,
      }),
    ).rejects.toThrow(InvalidMcpConfigError);
  });

  it('requires first-party capability to remove a bound channel_loop', async () => {
    const name = 'channel_loop';
    const {
      config,
      manager,
      client,
      toolRegistry: registry,
    } = setupManager({
      excludedMcpServers: ['*'],
    });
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
  });

  it('rejects an external SDK registration even with an identical transport and origin', async () => {
    const { config, manager, client } = setupManager({});
    await manager.addRuntimeMcpServer('channel_loop', wsSdkServer, 'channel', {
      firstParty: true,
    });

    await expect(
      manager.addRuntimeMcpServer('channel_loop', wsSdkServer, 'channel'),
    ).rejects.toThrow(InvalidMcpConfigError);
    expect(config.isFirstPartyRuntimeMcpServer('channel_loop')).toBe(true);
    expect(client.disconnect).not.toHaveBeenCalled();
    expect(client.connect).toHaveBeenCalledOnce();
  });

  it('does not allow a foreign runtime add to replace a bound first-party channel_loop', async () => {
    // Without exclusions, this tests replacement of an existing binding.
    // ACP authenticates first-party origin separately via privateParentState.
    const { config, manager } = setupManager({});
    await manager.addRuntimeMcpServer('channel_loop', wsSdkServer, 'channel', {
      firstParty: true,
    });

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
  });

  it.each([
    { change: 'disconnect', metadata: {} },
    { change: 'includeTools', metadata: { includeTools: [] } },
    { change: 'excludeTools', metadata: { excludeTools: ['list'] } },
    { change: 'trust', metadata: { trust: true } },
  ])(
    'replaces the SDK binding after a change to $change',
    async ({ change, metadata }) => {
      const { manager, config, client } = setupManager({});
      const name = 'channel_loop';
      await manager.addRuntimeMcpServer(name, { type: 'sdk' }, 'channel', {
        firstParty: true,
      });
      if (change === 'disconnect') {
        client.getStatus.mockReturnValue(MCPServerStatus.DISCONNECTED);
      }

      const updated = { type: 'sdk', ...metadata } as const;
      await expect(
        manager.addRuntimeMcpServer(name, updated, 'channel', {
          firstParty: true,
        }),
      ).resolves.toMatchObject({ replaced: true });
      expect(client.disconnect).toHaveBeenCalledOnce();
      expect(client.connect).toHaveBeenCalledTimes(2);
      expect(config.getRuntimeMcpServers()[name]).toEqual(updated);
    },
  );

  it('rechecks exclusions and allowlists on an unchanged binding', async () => {
    const { manager, config } = setupManager({});
    const register = () =>
      manager.addRuntimeMcpServer('channel_loop', { type: 'sdk' }, 'channel', {
        firstParty: true,
      });
    await register();
    config.setExcludedMcpServers(['channel_loop']);
    await expect(register()).rejects.toThrow('excludedMcpServers');
    config.setExcludedMcpServers([]);
    config.setAllowedMcpServers(['other']);
    await expect(register()).rejects.toThrow('allowedMcpServers');
  });

  it.each([{ allowedMcpServers: [] }, { allowedMcpServers: ['other'] }])(
    'rejects a trusted candidate outside allowlist $allowedMcpServers',
    async ({ allowedMcpServers }) => {
      const { config, manager, client } = setupManager({ allowedMcpServers });
      await expect(
        manager.addRuntimeMcpServer('channel_loop', wsSdkServer, 'channel', {
          firstParty: true,
        }),
      ).rejects.toThrow('allowedMcpServers');
      expect(client.connect).not.toHaveBeenCalled();
      expect(config.getRuntimeMcpServers()).not.toHaveProperty('channel_loop');
    },
  );

  it.each([
    { label: 'eligible', overrides: {}, live: true },
    {
      label: 'pending',
      overrides: { pendingMcpServers: ['channel_loop'] },
      live: false,
    },
    { label: 'safe mode', overrides: { safeMode: true }, live: false },
  ])(
    'reports same-name settings on add and reuse ($label)',
    async ({ overrides, live }) => {
      const { manager } = setupManager({
        mcpServers: { channel_loop: { command: 'custom-cmd' } },
        excludedMcpServers: [],
        ...overrides,
      });
      const register = () =>
        manager.addRuntimeMcpServer('channel_loop', wsSdkServer, 'channel', {
          firstParty: true,
        });
      const expected = { shadowedSettings: true, shadowedLiveSettings: live };
      await expect(register()).resolves.toMatchObject(expected);
      await expect(register()).resolves.toMatchObject({
        ...expected,
        replaced: false,
      });
    },
  );

  it.each([
    { allowedMcpServers: undefined },
    { allowedMcpServers: ['channel_*'] },
    { allowedMcpServers: ['channel_loop'] },
  ])(
    'binds channel_loop under wildcard exclusion with allowlist $allowedMcpServers',
    async ({ allowedMcpServers }) => {
      const { config, manager } = setupManager({
        mcpServers: { channel_loop: { command: 'custom-cmd' } },
        excludedMcpServers: ['*'],
        allowedMcpServers,
      });
      expect(config.isMcpServerDisabled('channel_loop')).toBe(true);

      const result = await manager.addRuntimeMcpServer(
        'channel_loop',
        { type: 'sdk' },
        'channel',
        { firstParty: true },
      );
      expect(result).toMatchObject({
        name: 'channel_loop',
        shadowedSettings: true,
        shadowedLiveSettings: false,
      });
    },
  );
});
