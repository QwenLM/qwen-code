/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { McpClientManager } from './mcp-client-manager.js';
import { McpClient } from './mcp-client.js';
import type { DiscoveredMCPTool } from './mcp-tool.js';
import type { ToolRegistry } from './tool-registry.js';

vi.mock('./mcp-client.js', async () => {
  const originalModule = await vi.importActual('./mcp-client.js');
  return {
    ...originalModule,
    McpClient: vi.fn(),
    populateMcpServerCommand: vi.fn((servers) => servers),
  };
});

function cfg(servers: Record<string, unknown>): Config {
  return {
    isTrustedFolder: () => true,
    isMcpServerDisabled: () => false,
    getMcpServers: () => servers,
    getMcpServerCommand: () => undefined,
    getTargetDir: () => '/session/worktree',
    getResourceRegistry: () => ({ removeResourcesByServer: vi.fn() }),
    getPromptRegistry: () => ({ removePromptsByServer: vi.fn() }),
    getWorkspaceContext: () => ({}),
    getDebugMode: () => false,
  } as unknown as Config;
}

function setup(
  discover = vi.fn().mockResolvedValue(undefined),
  servers: Record<string, unknown> = { gate: {} },
) {
  let apply: ((tools: DiscoveredMCPTool[]) => void) | undefined;
  const client = {
    connect: vi.fn().mockResolvedValue(undefined),
    discover,
    disconnect: vi.fn().mockResolvedValue(undefined),
    getStatus: vi.fn(),
    readResource: vi.fn().mockResolvedValue({ contents: [] }),
    onToolsListChanged: vi.fn((fn: (tools: DiscoveredMCPTool[]) => void) => {
      apply = fn;
    }),
  };
  vi.mocked(McpClient).mockReturnValue(client as unknown as McpClient);
  const toolRegistry = {
    removeMcpToolsByServer: vi.fn(),
    replaceMcpToolsByServer: vi.fn(),
  };
  const eventEmitter = new EventEmitter();
  const updates = vi.fn();
  eventEmitter.on('mcp-client-update', updates);
  const config = cfg(servers);
  const manager = new McpClientManager(
    config,
    toolRegistry as unknown as ToolRegistry,
    { eventEmitter, healthConfig: { autoReconnect: false } },
  );
  return {
    client,
    toolRegistry,
    updates,
    config,
    manager,
    apply: (tools: DiscoveredMCPTool[]) => apply?.(tools),
  };
}

const listed = [
  { name: 'mcp__gate__secret' },
] as unknown as DiscoveredMCPTool[];

describe('McpClientManager tool refresh', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('replaces the server tools after startup discovery', async () => {
    const { client, toolRegistry, updates, config, manager, apply } = setup();
    await manager.discoverAllMcpTools(config);
    expect(client.onToolsListChanged).toHaveBeenCalledTimes(1);
    updates.mockClear();

    apply(listed);

    expect(toolRegistry.replaceMcpToolsByServer).toHaveBeenCalledWith(
      'gate',
      listed,
    );
    expect(updates).toHaveBeenCalledTimes(1);
  });

  it('replaces the server tools after a single-server discovery', async () => {
    const { client, toolRegistry, config, manager, apply } = setup();
    await manager.discoverMcpToolsForServer('gate', config);
    expect(client.onToolsListChanged).toHaveBeenCalledTimes(1);

    apply(listed);

    expect(toolRegistry.replaceMcpToolsByServer).toHaveBeenCalledWith(
      'gate',
      listed,
    );
  });

  it('replaces the server tools after a lazy spawn whose discovery ends after the read', async () => {
    let endDiscovery!: () => void;
    const discover = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          endDiscovery = resolve;
        }),
    );
    const { client, toolRegistry, manager, apply } = setup(discover, {
      gate: { discoveryTimeoutMs: 100 },
    });

    // The read stops waiting for discovery after the timeout.
    await manager.readResource('gate', 'mcp://gate/doc');
    expect(client.readResource).toHaveBeenCalledTimes(1);
    expect(client.onToolsListChanged).not.toHaveBeenCalled();

    endDiscovery();
    await vi.waitFor(() =>
      expect(client.onToolsListChanged).toHaveBeenCalledTimes(1),
    );
    apply(listed);

    expect(toolRegistry.replaceMcpToolsByServer).toHaveBeenCalledWith(
      'gate',
      listed,
    );
  });

  it('installs nothing when discovery fails', async () => {
    const { client, config, manager } = setup(
      vi.fn().mockRejectedValue(new Error('discovery failed')),
    );
    await manager.discoverMcpToolsForServer('gate', config);
    expect(client.onToolsListChanged).not.toHaveBeenCalled();
  });
});
