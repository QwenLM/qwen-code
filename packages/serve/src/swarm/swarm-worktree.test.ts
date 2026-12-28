/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitWorktreeService } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { defaultWorktreeOps } from './swarm-worktree.js';

const execFileAsync = promisify(execFile);

const BRANCH = 'swarm/demo/alice';
const SLUG = 'swarm-demo-alice';
const ROOT = '.qwen-worktrees';

describe('defaultWorktreeOps.removeWorktree', () => {
  let tmpDir: string;
  let repoDir: string;
  let worktreePath: string;

  const remove = (discard: boolean) =>
    defaultWorktreeOps.removeWorktree({
      workspaceCwd: repoDir,
      worktreePath,
      branchName: BRANCH,
      discard,
      git: new GitWorktreeService(repoDir, { worktreeRoot: ROOT }),
      slug: SLUG,
    });

  const branchExists = async () => {
    const { stdout } = await execFileAsync(
      'git',
      ['branch', '--list', '--format=%(refname:short)', BRANCH],
      { cwd: repoDir },
    );
    return stdout.trim() === BRANCH;
  };

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-swarm-worktree-'));
    repoDir = path.join(tmpDir, 'repo');
    worktreePath = path.join(repoDir, ROOT, SLUG);
    const git = (...args: string[]) =>
      execFileAsync('git', args, { cwd: repoDir });
    await fs.mkdir(repoDir, { recursive: true });
    await git('init', '-b', 'main');
    await git('config', 'user.email', 'test@example.com');
    await git('config', 'user.name', 'Test');
    await fs.writeFile(path.join(repoDir, '.gitignore'), 'notes.local\n');
    await fs.writeFile(path.join(repoDir, 'README.md'), '# demo\n');
    await git('add', '.');
    await git('commit', '-m', 'init');
    await git('worktree', 'add', worktreePath, '-b', BRANCH);
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('keeps a checkout whose only content is an ignored hand-written file', async () => {
    await fs.writeFile(path.join(worktreePath, 'notes.local'), 'scratch\n');

    await expect(remove(false)).rejects.toThrow('Keeping the worktree');
    await expect(
      fs.readFile(path.join(worktreePath, 'notes.local'), 'utf8'),
    ).resolves.toBe('scratch\n');
    expect(await branchExists()).toBe(true);
  });

  it('removes a clean checkout on a normal stop', async () => {
    await expect(remove(false)).resolves.toBeUndefined();
    await expect(fs.access(worktreePath)).rejects.toThrow();
    expect(await branchExists()).toBe(false);
  });

  it('discards the same file when the caller asked for it', async () => {
    await fs.writeFile(path.join(worktreePath, 'notes.local'), 'scratch\n');

    await expect(remove(true)).resolves.toBeUndefined();
    await expect(fs.access(worktreePath)).rejects.toThrow();
    expect(await branchExists()).toBe(false);
  });
});
