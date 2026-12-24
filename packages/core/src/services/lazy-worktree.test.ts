/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitWorktreeService, worktreeHasWork } from './gitWorktreeService.js';
import { isLazyWorktree, materializeLazyWorktree } from './lazy-worktree.js';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

describe.runIf(process.platform === 'linux')('lazy worktree', () => {
  let root: string;
  let base: string;
  beforeEach(async () => {
    root = await fs.realpath(
      await fs.mkdtemp(path.join(tmpdir(), 'qwen-lazy-')),
    );
    vi.stubEnv('HOME', root);
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'core.hooksPath', path.join(root, '.git/hooks'));
    git(root, 'config', 'user.name', 'Test');
    git(root, 'config', 'user.email', 'test@example.invalid');
    await fs.writeFile(path.join(root, 'AGENTS.md'), 'Use local tools');
    await fs.mkdir(path.join(root, 'src'));
    await fs.writeFile(path.join(root, 'src/a'), 'original');
    await fs.writeFile(path.join(root, 'space\nand newline'), 'other');
    git(root, 'add', '.');
    git(root, 'commit', '-qm', 'initial');
    base = git(root, 'rev-parse', 'HEAD');
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });
  async function create() {
    const result = await new GitWorktreeService(root).createUserWorktree(
      'test',
      base,
      { detached: true, carryDirtyState: true, lazy: true },
    );
    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
    return result.worktree!.path;
  }
  it('keeps instructions, clean status and a pinned checkout across concurrent readers', async () => {
    const cwd = await create();
    expect((await fs.readdir(cwd)).sort()).toEqual(['.git', 'AGENTS.md']);
    expect(await fs.readFile(path.join(cwd, 'AGENTS.md'), 'utf8')).toBe(
      'Use local tools',
    );
    expect(git(cwd, 'status', '--porcelain')).toBe('');
    expect(await worktreeHasWork(cwd)).toBe(false);
    await fs.writeFile(path.join(root, 'src/a'), 'main changed');
    git(root, 'commit', '-qam', 'advance');
    await Promise.all([
      materializeLazyWorktree(cwd),
      materializeLazyWorktree(cwd),
    ]);
    expect(await isLazyWorktree(cwd)).toBe(false);
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(base);
    expect(git(cwd, 'ls-files', '-v')).not.toMatch(/^S /m);
    expect(await fs.readFile(path.join(cwd, 'src/a'), 'utf8')).toBe('original');
    expect(git(cwd, 'status', '--porcelain')).toBe('');
    await fs.writeFile(path.join(cwd, 'src/a'), 'session edit');
    await materializeLazyWorktree(cwd);
    expect(await fs.readFile(path.join(cwd, 'src/a'), 'utf8')).toBe(
      'session edit',
    );
    expect(await fs.readFile(path.join(root, 'src/a'), 'utf8')).toBe(
      'main changed',
    );
  });
  it('refuses a collision without replacing the user file', async () => {
    const cwd = await create();
    await fs.mkdir(path.join(cwd, 'src'));
    await fs.writeFile(path.join(cwd, 'src/a'), 'user');
    expect(await worktreeHasWork(cwd)).toBe(true);
    await expect(materializeLazyWorktree(cwd)).rejects.toThrow();
    expect(await isLazyWorktree(cwd)).toBe(true);
    expect(await fs.readFile(path.join(cwd, 'src/a'), 'utf8')).toBe('user');
  });
  it('runs post-checkout hooks through the existing eager path', async () => {
    await fs.writeFile(
      path.join(root, '.git/hooks/post-checkout'),
      '#!/bin/sh\ntest -f src/a && touch hook-ran\n',
      { mode: 0o755 },
    );
    const cwd = await create();
    expect(await isLazyWorktree(cwd)).toBe(false);
    expect(await fs.readFile(path.join(cwd, 'hook-ran'), 'utf8')).toBe('');
  });
  it('does not write through a replaced directory', async () => {
    const cwd = await create();
    const elsewhere = path.join(root, 'elsewhere');
    await fs.mkdir(elsewhere);
    await fs.symlink(elsewhere, path.join(cwd, 'src'));
    await expect(materializeLazyWorktree(cwd)).rejects.toThrow();
    expect(await fs.readdir(elsewhere)).toEqual([]);
    expect((await fs.lstat(path.join(cwd, 'src'))).isSymbolicLink()).toBe(true);
  });
  it('leaves ordinary nested linked worktrees alone', async () => {
    const parent = await create();
    await materializeLazyWorktree(parent);
    const child = path.join(parent, '.qwen/worktrees/child');
    git(parent, 'worktree', 'add', '-q', '--detach', child, base);
    await materializeLazyWorktree(child);
    expect(await isLazyWorktree(child)).toBe(false);
    expect(await fs.readFile(path.join(child, 'src/a'), 'utf8')).toBe(
      'original',
    );
  });
  it('refuses a replaced HEAD before touching files', async () => {
    const cwd = await create();
    await fs.writeFile(path.join(root, 'src/a'), 'advanced');
    git(root, 'commit', '-qam', 'advance');
    git(cwd, 'update-ref', 'HEAD', git(root, 'rev-parse', 'HEAD'));
    await expect(materializeLazyWorktree(cwd)).rejects.toThrow(
      /identity or base/,
    );
    expect(await fs.readdir(cwd)).not.toContain('src');
  });
  it('refuses index drift', async () => {
    const cwd = await create();
    git(cwd, 'update-index', '--force-remove', 'AGENTS.md');
    expect(await worktreeHasWork(cwd)).toBe(true);
    await expect(materializeLazyWorktree(cwd)).rejects.toThrow();
    expect(await isLazyWorktree(cwd)).toBe(true);
  });
  it('carries dirty files through the original checkout', async () => {
    await fs.writeFile(path.join(root, 'src/a'), 'dirty');
    const cwd = await create();
    expect(await isLazyWorktree(cwd)).toBe(false);
    expect(await fs.readFile(path.join(cwd, 'src/a'), 'utf8')).toBe('dirty');
  });
  it.each(['.mcp.json', 'src/AGENTS.md', '.gitattributes'])(
    'uses full checkout for %s',
    async (name) => {
      await fs.writeFile(path.join(root, name), '');
      git(root, 'add', name);
      git(root, 'commit', '-qm', 'startup');
      base = git(root, 'rev-parse', 'HEAD');
      const cwd = await create();
      expect(await isLazyWorktree(cwd)).toBe(false);
      expect(await fs.readFile(path.join(cwd, 'src/a'), 'utf8')).toBe(
        'original',
      );
    },
  );
});
