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
import { getGitWorkingTreeStatus } from './gitDiff.js';

const execFileAsync = promisify(execFile);
const ZERO_SHA = '0000000000000000000000000000000000000000\n';

async function git(cwd: string, ...args: string[]): Promise<void> {
  await execFileAsync('git', args, { cwd });
}

describe('getGitWorkingTreeStatus lightweight mode', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-gitdiff-light-'));
    await git(repo, 'init', '-q', '-b', 'main');
    await git(repo, 'config', 'user.email', 'test@example.com');
    await git(repo, 'config', 'user.name', 'Test');
    await git(repo, 'config', 'commit.gpgsign', 'false');
    await fs.writeFile(path.join(repo, 'a.txt'), 'base\n');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-q', '-m', 'init');
    await fs.writeFile(path.join(repo, 'a.txt'), 'one\n');
    await git(repo, 'stash', '-q');
    await fs.writeFile(path.join(repo, 'a.txt'), 'two\n');
    await git(repo, 'stash', '-q');
    await fs.writeFile(path.join(repo, 'a.txt'), 'dirty\n');
    await fs.writeFile(path.join(repo, 'new.txt'), 'untracked\n');
    await fs.writeFile(path.join(repo, '.git', 'MERGE_HEAD'), ZERO_SHA);
  });

  afterEach(async () => {
    await fs.rm(repo, { recursive: true, force: true });
  });

  it('keeps the default behavior: counts stash and detects operations', async () => {
    const status = await getGitWorkingTreeStatus(repo);
    expect(status).toMatchObject({
      branch: 'main',
      detached: false,
      hasHead: true,
      staged: 0,
      unstaged: 1,
      untracked: 1,
      conflicted: 0,
      stashCount: 2,
      operation: 'merge',
    });
  });

  it('skips stash and operation reads while preserving the status fields', async () => {
    const status = await getGitWorkingTreeStatus(repo, { lightweight: true });
    expect(status).toMatchObject({
      branch: 'main',
      detached: false,
      hasHead: true,
      staged: 0,
      unstaged: 1,
      untracked: 1,
      conflicted: 0,
      stashCount: 0,
    });
    expect(status?.operation).toBeUndefined();
    expect(status && 'operation' in status).toBe(false);
  });
});
