/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const materializeLazyWorktreeMock = vi.hoisted(() => vi.fn());
vi.mock('../services/lazy-worktree.js', () => ({
  materializeLazyWorktree: materializeLazyWorktreeMock,
}));

import { Config } from './config.js';
import type { MCPServerConfig } from './mcp-server-config.js';

describe('Config lazy MCP reload preparation', () => {
  let root: string;
  let worktree: string;
  let config: Config;

  beforeEach(async () => {
    root = await fsp.mkdtemp(path.join(tmpdir(), 'qwen-config-lazy-mcp-'));
    worktree = path.join(root, '.qwen', 'worktrees', 'lazy');
    await fsp.mkdir(worktree, { recursive: true });
    const marker = path.join(root, '.git', 'worktrees', 'lazy', 'qwen-lazy');
    await fsp.mkdir(path.dirname(marker), { recursive: true });
    await fsp.writeFile(marker, 'base\n');
    materializeLazyWorktreeMock.mockReset().mockResolvedValue(undefined);
    config = new Config({
      cwd: worktree,
      targetDir: worktree,
      debugMode: false,
      model: 'test-model',
      usageStatisticsEnabled: false,
      bareMode: false,
      mcpServers: { oldLocal: { command: 'node' } },
    });
    (config as unknown as { initialized: boolean }).initialized = true;
  });

  afterEach(async () => {
    await fsp.rm(root, { recursive: true, force: true });
  });

  it('does not materialize when a reload removes a local server or switches to remote', async () => {
    await config.prepareMcpServersReload(
      {
        remote: { httpUrl: 'https://example.invalid/mcp' },
      } as Record<string, MCPServerConfig>,
      undefined,
    );
    expect(materializeLazyWorktreeMock).not.toHaveBeenCalled();

    await config.prepareMcpServersReload(undefined, undefined);
    expect(materializeLazyWorktreeMock).not.toHaveBeenCalled();
  });

  it('materializes for local servers and mcp.serverCommand', async () => {
    await config.prepareMcpServersReload(
      {
        local: { command: 'node' },
      } as Record<string, MCPServerConfig>,
      undefined,
    );
    expect(materializeLazyWorktreeMock).toHaveBeenCalledWith(worktree);

    materializeLazyWorktreeMock.mockClear();
    const commandConfig = new Config({
      cwd: worktree,
      targetDir: worktree,
      debugMode: false,
      model: 'test-model',
      usageStatisticsEnabled: false,
      bareMode: false,
      mcpServerCommand: 'node server.js',
    });
    (commandConfig as unknown as { initialized: boolean }).initialized = true;
    await commandConfig.prepareMcpServersReload(undefined, undefined);
    expect(materializeLazyWorktreeMock).toHaveBeenCalledWith(worktree);
  });

  it('applies the prospective allow-list to the materialization decision', async () => {
    const allowConfig = new Config({
      cwd: worktree,
      targetDir: worktree,
      debugMode: false,
      model: 'test-model',
      usageStatisticsEnabled: false,
      bareMode: false,
      allowedMcpServers: ['other'],
      mcpServers: { local: { command: 'node' } },
    });
    (allowConfig as unknown as { initialized: boolean }).initialized = true;

    await allowConfig.prepareMcpServersReload(
      { local: { command: 'node' } } as Record<string, MCPServerConfig>,
      ['other'],
    );
    expect(materializeLazyWorktreeMock).not.toHaveBeenCalled();

    await allowConfig.prepareMcpServersReload(
      { local: { command: 'node' } } as Record<string, MCPServerConfig>,
      [],
    );
    expect(materializeLazyWorktreeMock).not.toHaveBeenCalled();

    await allowConfig.prepareMcpServersReload(
      { local: { command: 'node' } } as Record<string, MCPServerConfig>,
      ['local'],
    );
    expect(materializeLazyWorktreeMock).toHaveBeenCalledWith(worktree);

    materializeLazyWorktreeMock.mockClear();
    await allowConfig.prepareMcpServersReload(
      { local: { command: 'node' } } as Record<string, MCPServerConfig>,
      undefined,
    );
    expect(materializeLazyWorktreeMock).toHaveBeenCalledWith(worktree);
  });

  it('does not materialize for excluded or pending-approval local servers', async () => {
    const excludedConfig = new Config({
      cwd: worktree,
      targetDir: worktree,
      debugMode: false,
      model: 'test-model',
      usageStatisticsEnabled: false,
      bareMode: false,
      mcpServers: { local: { command: 'node' } },
      excludedMcpServers: ['local'],
    });
    (excludedConfig as unknown as { initialized: boolean }).initialized = true;
    await excludedConfig.prepareMcpServersReload(
      { local: { command: 'node' } } as Record<string, MCPServerConfig>,
      undefined,
    );
    expect(materializeLazyWorktreeMock).not.toHaveBeenCalled();

    await excludedConfig.prepareMcpServersReload(
      { local: { command: 'node' } } as Record<string, MCPServerConfig>,
      undefined,
      { excluded: [], pending: [] },
    );
    expect(materializeLazyWorktreeMock).toHaveBeenCalledWith(worktree);
    materializeLazyWorktreeMock.mockClear();

    const pendingConfig = new Config({
      cwd: worktree,
      targetDir: worktree,
      debugMode: false,
      model: 'test-model',
      usageStatisticsEnabled: false,
      bareMode: false,
      mcpServers: { local: { command: 'node', scope: 'project' } },
      pendingMcpServers: ['local'],
    });
    (pendingConfig as unknown as { initialized: boolean }).initialized = true;
    await pendingConfig.prepareMcpServersReload(
      {
        local: { command: 'node', scope: 'project' },
      } as Record<string, MCPServerConfig>,
      undefined,
    );
    expect(materializeLazyWorktreeMock).not.toHaveBeenCalled();

    await pendingConfig.prepareMcpServersReload(
      {
        local: { command: 'node', scope: 'project' },
      } as Record<string, MCPServerConfig>,
      undefined,
      { excluded: [], pending: [] },
    );
    expect(materializeLazyWorktreeMock).toHaveBeenCalledWith(worktree);
  });

  it('treats undefined prospective gating as cleared for excluded and pending lists', async () => {
    const clearedConfig = new Config({
      cwd: worktree,
      targetDir: worktree,
      debugMode: false,
      model: 'test-model',
      usageStatisticsEnabled: false,
      bareMode: false,
      mcpServers: { local: { command: 'node', scope: 'project' } },
      excludedMcpServers: ['local'],
      pendingMcpServers: ['local'],
    });
    (clearedConfig as unknown as { initialized: boolean }).initialized = true;
    await clearedConfig.prepareMcpServersReload(
      {
        local: { command: 'node', scope: 'project' },
      } as Record<string, MCPServerConfig>,
      undefined,
      { excluded: undefined, pending: undefined },
    );
    expect(materializeLazyWorktreeMock).toHaveBeenCalledWith(worktree);
  });

  it('leaves the settings layer untouched when reinitialize materialization fails', async () => {
    const before = config.getSettingsMcpServers();
    materializeLazyWorktreeMock.mockRejectedValueOnce(
      new Error('checkout conflict'),
    );
    await expect(
      config.reinitializeMcpServers({
        localReplacement: { command: 'node' },
      } as Record<string, MCPServerConfig>),
    ).rejects.toThrow('checkout conflict');
    expect(config.getSettingsMcpServers()).toEqual(before);
  });
});
