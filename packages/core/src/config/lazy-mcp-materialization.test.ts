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
import { materializeLazyWorktreeForMcpIfNeeded } from './lazy-mcp-materialization.js';
describe('materializeLazyWorktreeForMcpIfNeeded', () => {
  let root: string;
  let worktree: string;
  beforeEach(async () => {
    root = await fsp.mkdtemp(path.join(tmpdir(), 'qwen-lazy-mcp-'));
    worktree = path.join(root, '.qwen', 'worktrees', 'lazy');
    await fsp.mkdir(worktree, { recursive: true });
    const marker = path.join(root, '.git', 'worktrees', 'lazy', 'qwen-lazy');
    await fsp.mkdir(path.dirname(marker), { recursive: true });
    await fsp.writeFile(marker, 'base\n');
    materializeLazyWorktreeMock.mockReset().mockResolvedValue(undefined);
  });
  afterEach(async () => {
    await fsp.rm(root, { recursive: true, force: true });
  });
  it('materializes for local servers and implicit serverCommand', async () => {
    await materializeLazyWorktreeForMcpIfNeeded(worktree, {
      local: { command: 'node' },
    });
    expect(materializeLazyWorktreeMock).toHaveBeenCalledWith(worktree);
    materializeLazyWorktreeMock.mockClear();
    await materializeLazyWorktreeForMcpIfNeeded(
      worktree,
      undefined,
      false,
      true,
    );
    expect(materializeLazyWorktreeMock).toHaveBeenCalledWith(worktree);
  });
  it('skips remote-only servers and the bundled generated-ui provider', async () => {
    await materializeLazyWorktreeForMcpIfNeeded(worktree, {
      remote: { httpUrl: 'https://example.invalid/mcp' },
    });
    expect(materializeLazyWorktreeMock).not.toHaveBeenCalled();
    await materializeLazyWorktreeForMcpIfNeeded(
      worktree,
      {
        'generated-ui': { command: 'node', cwd: '/assets' },
      },
      true,
    );
    expect(materializeLazyWorktreeMock).not.toHaveBeenCalled();
  });
  it('still checks a user server named generated-ui when bundled UI is inactive', async () => {
    await materializeLazyWorktreeForMcpIfNeeded(worktree, {
      'generated-ui': { command: 'node' },
    });
    expect(materializeLazyWorktreeMock).toHaveBeenCalledWith(worktree);
  });
  it('still materializes when another local server accompanies generated-ui', async () => {
    await materializeLazyWorktreeForMcpIfNeeded(
      worktree,
      {
        'generated-ui': { command: 'node', cwd: '/assets' },
        local: { command: 'node' },
      },
      true,
    );
    expect(materializeLazyWorktreeMock).toHaveBeenCalledWith(worktree);
  });
  it('skips materialization when the caller trust predicate rejects the path', async () => {
    await materializeLazyWorktreeForMcpIfNeeded(
      worktree,
      { local: { command: 'node' } },
      false,
      false,
      () => false,
    );
    expect(materializeLazyWorktreeMock).not.toHaveBeenCalled();
    await materializeLazyWorktreeForMcpIfNeeded(
      worktree,
      { local: { command: 'node' } },
      false,
      false,
      () => true,
    );
    expect(materializeLazyWorktreeMock).toHaveBeenCalledWith(worktree);
  });
  it('skips non-lazy or missing working directories', async () => {
    await materializeLazyWorktreeForMcpIfNeeded(undefined, {
      local: { command: 'node' },
    });
    await materializeLazyWorktreeForMcpIfNeeded('/not-a-worktree', {
      local: { command: 'node' },
    });
    expect(materializeLazyWorktreeMock).not.toHaveBeenCalled();
  });
});
