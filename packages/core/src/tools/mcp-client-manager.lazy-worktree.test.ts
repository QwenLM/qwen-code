/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { McpClientManager } from './mcp-client-manager.js';
import type { McpTransportPool } from './mcp-transport-pool.js';
import type { ToolRegistry } from './tool-registry.js';
import type { Config } from '../config/config.js';
import { connectionIdOf } from './mcp-pool-key.js';
import { setLazyMaterializationPathTrust } from '../config/lazy-materialization-trust.js';
const materializeLazyWorktreeMock = vi.hoisted(() => vi.fn());
vi.mock('../services/lazy-worktree.js', () => ({
  materializeLazyWorktree: materializeLazyWorktreeMock,
}));
async function createLazyManager(budgetConfig?: {
  clientBudget: number;
  budgetMode: 'enforce' | 'warn';
}) {
  const root = await fsp.mkdtemp(path.join(tmpdir(), 'qwen-mcp-lazy-'));
  const worktree = path.join(root, '.qwen', 'worktrees', 'lazy');
  await fsp.mkdir(worktree, { recursive: true });
  const marker = path.join(root, '.git', 'worktrees', 'lazy', 'qwen-lazy');
  await fsp.mkdir(path.dirname(marker), { recursive: true });
  await fsp.writeFile(marker, 'base\n');
  const order: string[] = [];
  materializeLazyWorktreeMock.mockReset().mockImplementation(async () => {
    order.push('materialize');
  });
  const acquire = vi.fn().mockImplementation(async () => {
    order.push('acquire');
    return {
      release: vi.fn(),
      project: vi.fn(),
      updateConfig: vi.fn(),
      on: vi.fn(),
      off: vi.fn(),
      id: 'srv::abc',
      transportId: connectionIdOf('srv', { command: 'echo' } as never),
      serverName: 'srv',
      entryIndex: 0,
      toolsSnapshot: [],
      promptsSnapshot: [],
    };
  });
  const pool = {
    acquire,
    releaseSession: vi.fn(),
    publishStatus: vi.fn().mockReturnValue(false),
    getBudget: vi.fn().mockReturnValue(undefined),
    tryMakeRoomFor: vi.fn().mockReturnValue(false),
  } as unknown as McpTransportPool;
  const config = {
    isTrustedFolder: () => true,
    getMcpServers: () => ({}),
    getMcpServerCommand: () => undefined,
    getTargetDir: () => '/session/worktree',
    getResourceRegistry: () => ({ removeResourcesByServer: vi.fn() }),
    getPromptRegistry: () => ({ removePromptsByServer: vi.fn() }),
    getWorkspaceContext: () => ({}),
    getDebugMode: () => false,
    isMcpServerDisabled: () => false,
    getSessionId: () => 'sid-1',
    getWorkingDir: () => worktree,
    getSettingsMcpServers: () => ({}),
    getRuntimeMcpServers: () => ({}),
    assertGeneratedUiServerNotReplaced: vi.fn(),
    addRuntimeMcpServer: vi.fn(),
    removeRuntimeMcpServer: vi.fn().mockReturnValue(true),
  } as unknown as Config;
  const manager = new McpClientManager(
    config,
    { removeMcpToolsByServer: vi.fn() } as unknown as ToolRegistry,
    budgetConfig ? { budgetConfig } : { pool },
  );
  return { root, worktree, manager, acquire, order, config };
}
describe('McpClientManager lazy worktree materialization', () => {
  it('materializes a pending lazy worktree before spawning a runtime MCP server', async () => {
    const fixture = await createLazyManager();
    try {
      await fixture.manager.addRuntimeMcpServer(
        'srv',
        { command: 'echo' },
        'client-1',
      );
      expect(fixture.order).toEqual(['materialize', 'acquire']);
      expect(materializeLazyWorktreeMock).toHaveBeenCalledWith(
        fixture.worktree,
      );
    } finally {
      await fsp.rm(fixture.root, { recursive: true, force: true });
    }
  });
  it('does not materialize when the folder-trust checker rejects the worktree', async () => {
    const fixture = await createLazyManager();
    try {
      setLazyMaterializationPathTrust(fixture.config, () => false);
      await fixture.manager.addRuntimeMcpServer(
        'srv',
        { command: 'echo' },
        'client-1',
      );
      expect(fixture.order).toEqual(['acquire']);
      expect(materializeLazyWorktreeMock).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(fixture.root, { recursive: true, force: true });
    }
  });
  it('materializes for a non-stdio config that needs local files', async () => {
    const fixture = await createLazyManager();
    try {
      await fixture.manager.addRuntimeMcpServer(
        'srv',
        { url: 'https://example.invalid/sse', command: 'echo' },
        'client-1',
      );
      expect(fixture.order).toEqual(['materialize', 'acquire']);
    } finally {
      await fsp.rm(fixture.root, { recursive: true, force: true });
    }
  });
  it('does not materialize for a remote-only runtime MCP server', async () => {
    const fixture = await createLazyManager();
    try {
      await fixture.manager.addRuntimeMcpServer(
        'srv',
        { httpUrl: 'https://example.invalid/mcp' },
        'client-1',
      );
      expect(fixture.order).toEqual(['acquire']);
      expect(materializeLazyWorktreeMock).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(fixture.root, { recursive: true, force: true });
    }
  });
  it('does not spawn when lazy materialization fails', async () => {
    const fixture = await createLazyManager();
    try {
      materializeLazyWorktreeMock.mockRejectedValueOnce(
        new Error('checkout failed'),
      );
      await expect(
        fixture.manager.addRuntimeMcpServer(
          'srv',
          { command: 'echo' },
          'client-1',
        ),
      ).rejects.toThrow('checkout failed');
      expect(fixture.acquire).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(fixture.root, { recursive: true, force: true });
    }
  });
  it('releases the reserved budget slot when lazy materialization fails in standalone mode', async () => {
    const fixture = await createLazyManager({
      clientBudget: 1,
      budgetMode: 'enforce',
    });
    try {
      materializeLazyWorktreeMock.mockRejectedValueOnce(
        new Error('checkout failed'),
      );
      await expect(
        fixture.manager.addRuntimeMcpServer(
          'srv',
          { command: 'echo' },
          'client-1',
        ),
      ).rejects.toThrow('checkout failed');
      expect(fixture.manager.getMcpClientAccounting().reservedSlots).toEqual(
        [],
      );
    } finally {
      await fsp.rm(fixture.root, { recursive: true, force: true });
    }
  });
});
