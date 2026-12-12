/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { McpClientManager } from './mcp-client-manager.js';
import { McpClient, MCPServerStatus } from './mcp-client.js';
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
    return { config, manager };
  }

  it('reports shadowedSettings when settings channel_loop is present even under wildcard exclusion', async () => {
    const { config, manager } = setupManager({
      mcpServers: { channel_loop: { command: 'custom-cmd' } },
      excludedMcpServers: ['*'],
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
    });
  });
});
