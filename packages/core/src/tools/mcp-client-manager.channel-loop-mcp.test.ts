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
import { stubLiveClient } from './mcp-client-manager-test-helpers.js';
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

describe('McpClientManager — channel_loop shadowedSettings', () => {
  function setupManager(configOverrides: Record<string, unknown>) {
    const config = makeFakeConfig(configOverrides);
    const promptRegistry = new PromptRegistry();
    const resourceRegistry = new ResourceRegistry();
    vi.spyOn(config, 'getPromptRegistry').mockReturnValue(promptRegistry);
    vi.spyOn(config, 'getResourceRegistry').mockReturnValue(resourceRegistry);
    const toolRegistry = new ToolRegistry(config);
    const manager = new McpClientManager(config, toolRegistry);
    vi.mocked(McpClient).mockImplementation(
      () =>
        ({
          connect: vi.fn().mockResolvedValue(undefined),
          discover: vi.fn().mockResolvedValue(undefined),
          disconnect: vi.fn().mockResolvedValue(undefined),
          getStatus: vi.fn().mockReturnValue(MCPServerStatus.CONNECTED),
          getServerConfig: vi.fn().mockReturnValue({ type: 'sdk' }),
        }) as unknown as McpClient,
    );
    return { config, manager, toolRegistry };
  }

  it.each([
    { change: 'disconnect', metadata: {} },
    { change: 'includeTools', metadata: { includeTools: [] } },
    { change: 'excludeTools', metadata: { excludeTools: ['list'] } },
    { change: 'trust', metadata: { trust: true } },
  ])(
    'replaces the SDK binding after a change to $change',
    async ({ change, metadata }) => {
      const { manager, config } = setupManager({});
      const client = stubLiveClient();
      const name = 'channel_loop';
      await manager.addRuntimeMcpServer(name, { type: 'sdk' }, 'channel', {
        firstParty: true,
      });
      if (change === 'disconnect') {
        client.getStatus.mockReturnValue(MCPServerStatus.DISCONNECTED);
      }
      const replacement = stubLiveClient();
      const updated = { type: 'sdk', ...metadata } as const;
      await expect(
        manager.addRuntimeMcpServer(name, updated, 'channel', {
          firstParty: true,
        }),
      ).resolves.toMatchObject({ replaced: true });
      expect(client.disconnect).toHaveBeenCalledOnce();
      expect(replacement.connect).toHaveBeenCalledOnce();
      expect(config.getRuntimeMcpServers()[name]).toEqual(updated);
    },
  );

  it('rechecks exclusions, allowlists and live conflicts on an unchanged binding', async () => {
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
    config.setAllowedMcpServers(undefined);
    config.setMcpServers({ channel_loop: { command: 'custom-cmd' } });
    await expect(register()).resolves.toMatchObject({
      replaced: false,
      shadowedLiveSettings: true,
    });
  });

  describe.each([true, false])(
    'with lightweight config = %s',
    (lightweight) => {
      it.each([
        { allowedMcpServers: [], settings: false },
        { allowedMcpServers: ['other'], settings: false },
        { allowedMcpServers: [], settings: true },
        { allowedMcpServers: ['other'], settings: true },
      ])(
        'rejects disallowed channel_loop before binding ($allowedMcpServers, settings = $settings)',
        async ({ allowedMcpServers, settings }) => {
          const { config, manager, toolRegistry } = setupManager({
            allowedMcpServers,
            mcpServers: settings ? { channel_loop: { command: 'cmd' } } : {},
          });
          if (lightweight) {
            Object.assign(config, {
              getMcpGating: undefined,
              getMcpServers: undefined,
            });
          }
          vi.mocked(McpClient).mockClear();
          const register = vi.spyOn(toolRegistry, 'registerTool');
          const add = manager.addRuntimeMcpServer(
            'channel_loop',
            { type: 'sdk' },
            'channel',
            { firstParty: true },
          );
          await expect(add).rejects.toBeInstanceOf(InvalidMcpConfigError);
          await expect(add).rejects.toThrow(
            "server 'channel_loop' is not in allowedMcpServers and cannot be added at runtime",
          );
          expect(McpClient).not.toHaveBeenCalled();
          expect(register).not.toHaveBeenCalled();
          expect(config.getRuntimeMcpServers()).not.toHaveProperty(
            'channel_loop',
          );
        },
      );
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

  it.each([
    { settings: { excludedMcpServers: ['*'] }, live: false },
    { settings: { excludedMcpServers: ['channel_*'] }, live: false },
    { settings: { excludedMcpServers: ['channel_loo?'] }, live: false },
    { settings: { pendingMcpServers: ['channel_loop'] }, live: false },
    { settings: { allowedMcpServers: ['channel_*'] }, live: true },
    { settings: { trustedFolder: false }, live: false },
    { settings: { safeMode: true }, live: false },
    { settings: { sessionExecutionEngine: 'managed' }, live: false },
    { settings: { executionEnvironment: {} }, live: false },
    { settings: {}, live: true },
  ])(
    'checks settings admission before and during an overlay with $settings',
    async ({ settings, live }) => {
      const { manager } = setupManager({
        mcpServers: { channel_loop: { command: 'custom-cmd' } },
        ...settings,
      });
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(
          manager.addRuntimeMcpServer(
            'channel_loop',
            { type: 'sdk' },
            'channel',
            { firstParty: true },
          ),
        ).resolves.toMatchObject({
          shadowedSettings: true,
          shadowedLiveSettings: live,
        });
      }
    },
  );

  it.each([
    { allowed: undefined, pending: false, live: true },
    { allowed: ['channel_*'], pending: true, live: false },
  ])(
    'supports lightweight config without gating or a merged map ($allowed, $pending)',
    async ({ allowed, pending, live }) => {
      const { manager, config } = setupManager({
        mcpServers: { channel_loop: { command: 'cmd' } },
        allowedMcpServers: allowed,
        pendingMcpServers: pending ? ['channel_loop'] : [],
      });
      Object.assign(config, {
        getMcpGating: undefined,
        getMcpServers: undefined,
      });
      await expect(
        manager.addRuntimeMcpServer(
          'channel_loop',
          { type: 'sdk' },
          'channel',
          { firstParty: true },
        ),
      ).resolves.toMatchObject({
        shadowedSettings: true,
        shadowedLiveSettings: live,
      });
    },
  );

  it('keeps the public third-party add response unchanged', async () => {
    const { manager } = setupManager({
      mcpServers: { channel_loop: { command: 'cmd' } },
    });
    const result = await manager.addRuntimeMcpServer(
      'channel_loop',
      { type: 'sdk' },
      'client',
    );
    expect(result).toMatchObject({ shadowedSettings: true });
    expect(result).not.toHaveProperty('shadowedLiveSettings');
  });

  it('reports no settings conflict for a fresh first-party binding', async () => {
    const { manager } = setupManager({});
    await expect(
      manager.addRuntimeMcpServer('channel_loop', { type: 'sdk' }, 'channel', {
        firstParty: true,
      }),
    ).resolves.toMatchObject({
      shadowedSettings: false,
      shadowedLiveSettings: false,
    });
  });

  it('reports shadowedSettings when settings channel_loop is active', async () => {
    const { manager } = setupManager({
      mcpServers: { channel_loop: { command: 'custom-cmd' } },
    });

    const result = await manager.addRuntimeMcpServer(
      'channel_loop',
      { type: 'sdk' },
      'channel',
      { firstParty: true },
    );
    expect(result).toMatchObject({
      name: 'channel_loop',
      shadowedSettings: true,
      shadowedLiveSettings: true,
    });
  });
});
