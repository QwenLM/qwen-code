/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('./git-worktree-hooks-fastpath.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./git-worktree-hooks-fastpath.js')>();
  return {
    ...actual,
    readLocalGitHooksPathFast: vi.fn(async () => ({
      value: null,
      commonDir: null,
    })),
  };
});

import { GitWorktreeService } from './gitWorktreeService.js';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('configureHooksPath common-dir fallback', () => {
  it('uses the repo layout common dir when the fast worktree-dir read returns null', async () => {
    const rawRepo = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-hooks-common-dir-'),
    );
    const repo = await fs.realpath(rawRepo);
    tempDirs.push(repo);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Qwen Test'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'qwen@example.invalid'], {
      cwd: repo,
    });
    await fs.writeFile(path.join(repo, 'README.md'), 'hello\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo });
    await fs.mkdir(path.join(repo, '.git', 'hooks'), { recursive: true });

    const wtPath = path.join(repo, '.qwen', 'worktrees', 'fallback-check');
    await fs.mkdir(path.dirname(wtPath), { recursive: true });
    execFileSync('git', ['worktree', 'add', '--detach', wtPath, 'HEAD'], {
      cwd: repo,
    });

    const service = new GitWorktreeService(repo);
    await service.configureHooksPath(wtPath);

    let effective: string | undefined;
    try {
      effective = execFileSync('git', ['config', '--local', 'core.hooksPath'], {
        cwd: wtPath,
        encoding: 'utf8',
      }).trim();
    } catch {
      effective = undefined;
    }
    expect(effective).toBe(path.join(repo, '.git', 'hooks'));
  });
});
