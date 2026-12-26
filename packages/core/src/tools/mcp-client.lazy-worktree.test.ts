/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import * as SdkClientStdioLib from '@modelcontextprotocol/client/stdio';
import { describe, expect, it, vi } from 'vitest';
import type { MCPServerConfig } from '../config/config.js';
import { createTransport } from './mcp-client.js';

const materializeLazyWorktreeMock = vi.hoisted(() => vi.fn());
vi.mock('@modelcontextprotocol/client/stdio');
vi.mock('../services/lazy-worktree.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../services/lazy-worktree.js')>();
  return { ...actual, materializeLazyWorktree: materializeLazyWorktreeMock };
});

async function createLazyCwd(): Promise<{ root: string; worktree: string }> {
  const root = await fsp.mkdtemp(
    path.join(tmpdir(), 'qwen-mcp-transport-lazy-'),
  );
  const worktree = path.join(root, '.qwen', 'worktrees', 'lazy');
  await fsp.mkdir(worktree, { recursive: true });
  const marker = path.join(root, '.git', 'worktrees', 'lazy', 'qwen-lazy');
  await fsp.mkdir(path.dirname(marker), { recursive: true });
  await fsp.writeFile(marker, 'base\n');
  return { root, worktree };
}

describe('MCP stdio transport lazy worktree materialization', () => {
  it('materializes a lazy worktree cwd before creating the stdio transport', async () => {
    const { root, worktree } = await createLazyCwd();
    const order: string[] = [];
    materializeLazyWorktreeMock.mockReset().mockImplementation(async () => {
      order.push('materialize');
    });
    const stdioSpy = vi
      .spyOn(SdkClientStdioLib, 'StdioClientTransport')
      .mockImplementation(() => {
        order.push('spawn');
        return {} as SdkClientStdioLib.StdioClientTransport;
      });
    try {
      await createTransport(
        'local',
        {
          command: process.execPath,
          args: ['-e', ''],
          cwd: worktree,
        } as MCPServerConfig,
        false,
        undefined,
        () => true,
      );
      expect(order).toEqual(['materialize', 'spawn']);
      expect(materializeLazyWorktreeMock).toHaveBeenCalledWith(worktree);
    } finally {
      stdioSpy.mockRestore();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it('materializes a lazy worktree cwd reached through a symlink alias', async () => {
    const { root, worktree } = await createLazyCwd();
    const alias = path.join(root, 'alias');
    await fsp.symlink(path.relative(root, worktree), alias);
    materializeLazyWorktreeMock.mockReset().mockResolvedValue(undefined);
    const stdioSpy = vi
      .spyOn(SdkClientStdioLib, 'StdioClientTransport')
      .mockReturnValue({} as SdkClientStdioLib.StdioClientTransport);
    try {
      await createTransport(
        'local',
        { command: process.execPath, cwd: alias } as MCPServerConfig,
        false,
        undefined,
        () => true,
      );
      expect(materializeLazyWorktreeMock).toHaveBeenCalledWith(
        await fsp.realpath(worktree),
      );
    } finally {
      stdioSpy.mockRestore();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it('materializes an implicit process cwd inside a lazy worktree', async () => {
    const { root, worktree } = await createLazyCwd();
    materializeLazyWorktreeMock.mockReset().mockResolvedValue(undefined);
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(worktree);
    const stdioSpy = vi
      .spyOn(SdkClientStdioLib, 'StdioClientTransport')
      .mockReturnValue({} as SdkClientStdioLib.StdioClientTransport);
    try {
      await createTransport(
        'local',
        { command: process.execPath } as MCPServerConfig,
        false,
        undefined,
        () => true,
      );
      expect(materializeLazyWorktreeMock).toHaveBeenCalledWith(
        await fsp.realpath(worktree),
      );
    } finally {
      cwdSpy.mockRestore();
      stdioSpy.mockRestore();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it('treats an empty cwd as implicit and materializes a lazy process cwd', async () => {
    const { root, worktree } = await createLazyCwd();
    materializeLazyWorktreeMock.mockReset().mockResolvedValue(undefined);
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(worktree);
    const stdioSpy = vi
      .spyOn(SdkClientStdioLib, 'StdioClientTransport')
      .mockReturnValue({} as SdkClientStdioLib.StdioClientTransport);
    try {
      await createTransport(
        'local',
        { command: process.execPath, cwd: '' } as MCPServerConfig,
        false,
        undefined,
        () => true,
      );
      expect(materializeLazyWorktreeMock).toHaveBeenCalledWith(
        await fsp.realpath(worktree),
      );
    } finally {
      cwdSpy.mockRestore();
      stdioSpy.mockRestore();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it('does not fail when the implicit process cwd was deleted', async () => {
    materializeLazyWorktreeMock.mockReset().mockResolvedValue(undefined);
    const cwdSpy = vi.spyOn(process, 'cwd').mockImplementation(() => {
      const error = new Error('uv_cwd') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      throw error;
    });
    const stdioSpy = vi
      .spyOn(SdkClientStdioLib, 'StdioClientTransport')
      .mockReturnValue({} as SdkClientStdioLib.StdioClientTransport);
    try {
      await createTransport(
        'local',
        { command: process.execPath } as MCPServerConfig,
        false,
      );
      expect(materializeLazyWorktreeMock).not.toHaveBeenCalled();
    } finally {
      cwdSpy.mockRestore();
      stdioSpy.mockRestore();
    }
  });

  it('refuses to materialize or spawn when the cwd trust guard rejects', async () => {
    const { root, worktree } = await createLazyCwd();
    materializeLazyWorktreeMock.mockReset().mockResolvedValue(undefined);
    const stdioSpy = vi
      .spyOn(SdkClientStdioLib, 'StdioClientTransport')
      .mockReturnValue({} as SdkClientStdioLib.StdioClientTransport);
    try {
      const config = {
        command: process.execPath,
        cwd: worktree,
      } as MCPServerConfig;
      await expect(createTransport('local', config, false)).rejects.toThrow(
        'untrusted lazy worktree',
      );
      await expect(
        createTransport('local', config, false, undefined, () => false),
      ).rejects.toThrow('untrusted lazy worktree');
      expect(materializeLazyWorktreeMock).not.toHaveBeenCalled();
      expect(stdioSpy).not.toHaveBeenCalled();
    } finally {
      stdioSpy.mockRestore();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it('does not materialize for a remote-only server', async () => {
    const { root, worktree } = await createLazyCwd();
    materializeLazyWorktreeMock.mockReset().mockResolvedValue(undefined);
    try {
      await createTransport(
        'remote',
        {
          httpUrl: 'https://example.invalid/mcp',
          cwd: worktree,
        } as MCPServerConfig,
        false,
      );
      expect(materializeLazyWorktreeMock).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it('does not materialize for a non-lazy cwd', async () => {
    materializeLazyWorktreeMock.mockReset().mockResolvedValue(undefined);
    const stdioSpy = vi
      .spyOn(SdkClientStdioLib, 'StdioClientTransport')
      .mockReturnValue({} as SdkClientStdioLib.StdioClientTransport);
    try {
      await createTransport(
        'local',
        {
          command: process.execPath,
          cwd: tmpdir(),
        } as MCPServerConfig,
        false,
      );
      expect(materializeLazyWorktreeMock).not.toHaveBeenCalled();
    } finally {
      stdioSpy.mockRestore();
    }
  });
});
