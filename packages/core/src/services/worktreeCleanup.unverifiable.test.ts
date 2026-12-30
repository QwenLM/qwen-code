/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// These fixtures need no chmod, so the unverifiable-worktree guard stays
// pinned under emulated or real Windows permission semantics too.
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitWorktreeService } from './gitWorktreeService.js';
import { cleanupStaleAgentWorktreesWithStats } from './worktreeCleanup.js';
import { isSlowTestHost } from '../test-utils/slow-test-host.js';

const AGED = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);

describe('cleanupStaleAgentWorktreesWithStats unverifiable worktrees', () => {
  const timeoutMs = isSlowTestHost() ? 60_000 : 30_000;
  vi.setConfig({ testTimeout: timeoutMs, hookTimeout: timeoutMs });

  let parent: string;
  let repoRoot: string;
  let worktreesDir: string;
  let worktreePath: string;
  let service: GitWorktreeService;

  beforeEach(async () => {
    parent = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-wt-unverifiable-')),
    );
    repoRoot = path.join(parent, 'repo');
    await fs.mkdir(repoRoot);
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: repoRoot, stdio: 'ignore' });
    git('init', '-q');
    git('symbolic-ref', 'HEAD', 'refs/heads/main');
    git('config', 'user.email', 't@e.com');
    git('config', 'user.name', 't');
    git('config', 'commit.gpgsign', 'false');
    await fs.writeFile(path.join(repoRoot, '.gitignore'), 'node_modules/\n');
    git('add', '.');
    git('commit', '-qm', 'init', '--no-verify');
    service = new GitWorktreeService(repoRoot);
    const created = await service.createUserWorktree('agent-aabbccd', 'main');
    expect(created.success).toBe(true);
    worktreePath = created.worktree!.path;
    worktreesDir = path.join(repoRoot, '.qwen', 'worktrees');
  });

  afterEach(async () => {
    await fs.rm(parent, { recursive: true, force: true });
  });

  it('does not certify a stale directory whose .git link is missing', async () => {
    await fs.rm(path.join(worktreePath, '.git'), { force: true });
    await fs.utimes(worktreePath, AGED, AGED);
    const warnings: string[] = [];
    const res = await cleanupStaleAgentWorktreesWithStats(repoRoot, {
      onWarning: (message) => warnings.push(message),
    });
    expect(res.removed).toBe(0);
    expect(res.completed).toBe(false);
    expect(warnings.join('\n')).toContain('has no .git link');
    await expect(fs.stat(worktreePath)).resolves.toBeDefined();
  });

  it('does not certify a stale worktree whose admin directory was pruned', async () => {
    await fs.rm(path.join(repoRoot, '.git', 'worktrees', 'agent-aabbccd'), {
      recursive: true,
      force: true,
    });
    await fs.utimes(worktreePath, AGED, AGED);
    const warnings: string[] = [];
    const res = await cleanupStaleAgentWorktreesWithStats(repoRoot, {
      onWarning: (message) => warnings.push(message),
    });
    expect(res.removed).toBe(0);
    expect(res.completed).toBe(false);
    expect(warnings.join('\n')).toContain('is not a registered worktree');
    await expect(fs.stat(worktreePath)).resolves.toBeDefined();
  });

  it('does not certify a stale worktree whose .git file points nowhere', async () => {
    await fs.writeFile(
      path.join(worktreePath, '.git'),
      'gitdir: /nonexistent/qwen-wt-gitdir\n',
    );
    await fs.utimes(worktreePath, AGED, AGED);
    const warnings: string[] = [];
    const res = await cleanupStaleAgentWorktreesWithStats(repoRoot, {
      onWarning: (message) => warnings.push(message),
    });
    expect(res.removed).toBe(0);
    expect(res.completed).toBe(false);
    expect(warnings.join('\n')).toContain('is not a registered worktree');
  });

  it('still certifies a stale dirty registered worktree that is preserved', async () => {
    await fs.writeFile(path.join(worktreePath, 'user-notes.txt'), 'keep me');
    await fs.utimes(worktreePath, AGED, AGED);
    const warnings: string[] = [];
    const res = await cleanupStaleAgentWorktreesWithStats(repoRoot, {
      onWarning: (message) => warnings.push(message),
    });
    expect(res.removed).toBe(0);
    expect(res.completed).toBeUndefined();
    expect(warnings).toEqual([]);
    await expect(fs.stat(worktreePath)).resolves.toBeDefined();
  });

  it('ignores stale non-ephemeral directory names', async () => {
    const otherDir = path.join(worktreesDir, 'feature-not-agent');
    await fs.mkdir(otherDir, { recursive: true });
    await fs.writeFile(path.join(otherDir, 'keep.txt'), 'x');
    await fs.utimes(otherDir, AGED, AGED);
    const warnings: string[] = [];
    const res = await cleanupStaleAgentWorktreesWithStats(repoRoot, {
      onWarning: (message) => warnings.push(message),
    });
    expect(res.removed).toBe(0);
    expect(res.completed).toBeUndefined();
    expect(warnings).toEqual([]);
    await expect(fs.stat(otherDir)).resolves.toBeDefined();
  });
});
