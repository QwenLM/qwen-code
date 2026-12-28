/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readHeadCommitFast } from './git-head-fast.js';

const SHA1 = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const SHA256 = '0123456789abcdef'.repeat(4);

describe('readHeadCommitFast', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'git-head-fast-'));
  });

  afterEach(() => {
    delete process.env['GIT_DIR'];
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('resolves non-git directories to undefined without fallback', () => {
    const plainDir = path.join(tmpRoot, 'plain', 'nested');
    fs.mkdirSync(plainDir, { recursive: true });
    expect(readHeadCommitFast(plainDir)).toEqual({
      resolved: true,
      commit: undefined,
    });
  });

  it('resolves detached 40-hex and 64-hex HEAD commits from nested subdirs', () => {
    const repo = path.join(tmpRoot, 'detached');
    const nested = path.join(repo, 'src', 'pkg');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.git', 'HEAD'),
      `${SHA1.toUpperCase()}\n`,
    );

    expect(readHeadCommitFast(nested)).toEqual({
      resolved: true,
      commit: SHA1,
    });

    fs.writeFileSync(path.join(repo, '.git', 'HEAD'), `${SHA256}\r\n`);
    expect(readHeadCommitFast(repo)).toEqual({
      resolved: true,
      commit: SHA256,
    });
  });

  it('resolves loose branch refs and chained symbolic refs', () => {
    const repo = path.join(tmpRoot, 'branch');
    fs.mkdirSync(path.join(repo, '.git', 'refs', 'heads'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.git', 'HEAD'),
      'ref: refs/heads/alias\n',
    );
    fs.writeFileSync(
      path.join(repo, '.git', 'refs', 'heads', 'alias'),
      'ref: refs/heads/main\n',
    );
    fs.writeFileSync(
      path.join(repo, '.git', 'refs', 'heads', 'main'),
      `${SHA1}\n`,
    );

    expect(readHeadCommitFast(repo)).toEqual({
      resolved: true,
      commit: SHA1,
    });
  });

  it('resolves packed-refs when loose ref is absent and handles unborn HEAD', () => {
    const repo = path.join(tmpRoot, 'packed');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');

    expect(readHeadCommitFast(repo)).toEqual({
      resolved: true,
      commit: undefined,
    });

    fs.writeFileSync(
      path.join(repo, '.git', 'packed-refs'),
      [
        '# pack-refs with: peeled fully-peeled sorted',
        `${'1'.repeat(40)} refs/tags/v1`,
        `^${'2'.repeat(40)}`,
        `${SHA1} refs/heads/main`,
        '',
      ].join('\n'),
    );
    expect(readHeadCommitFast(repo)).toEqual({
      resolved: true,
      commit: SHA1,
    });

    fs.writeFileSync(
      path.join(repo, '.git', 'HEAD'),
      'ref: refs/heads/unborn\n',
    );
    expect(readHeadCommitFast(repo)).toEqual({
      resolved: true,
      commit: undefined,
    });
  });

  it('follows worktree .git gitfile and commondir for loose and packed refs', () => {
    const commonDir = path.join(tmpRoot, 'main-repo', '.git');
    const wtGitDir = path.join(commonDir, 'worktrees', 'wt-1');
    const wtDir = path.join(tmpRoot, 'wt-1');
    fs.mkdirSync(path.join(commonDir, 'refs', 'heads'), { recursive: true });
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.mkdirSync(wtDir, { recursive: true });
    fs.writeFileSync(path.join(wtDir, '.git'), `gitdir: ${wtGitDir}\n`);
    fs.writeFileSync(path.join(wtGitDir, 'commondir'), '../..\n');
    fs.writeFileSync(path.join(wtGitDir, 'HEAD'), 'ref: refs/heads/feat\n');
    fs.writeFileSync(
      path.join(commonDir, 'packed-refs'),
      `${SHA1} refs/heads/feat\n`,
    );

    expect(readHeadCommitFast(wtDir)).toEqual({
      resolved: true,
      commit: SHA1,
    });
  });

  it('returns resolved:false for reftable, env overrides, traversal refs, symlinks, and missing paths', () => {
    const repo = path.join(tmpRoot, 'reftable-repo');
    fs.mkdirSync(path.join(repo, '.git', 'reftable'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.git', 'HEAD'),
      'ref: refs/heads/.invalid\n',
    );
    expect(readHeadCommitFast(repo)).toEqual({ resolved: false });

    const traversal = path.join(tmpRoot, 'traversal');
    fs.mkdirSync(path.join(traversal, '.git'), { recursive: true });
    fs.writeFileSync(
      path.join(traversal, '.git', 'HEAD'),
      'ref: ../../outside\n',
    );
    expect(readHeadCommitFast(traversal)).toEqual({ resolved: false });

    const symlinkRepo = path.join(tmpRoot, 'symlink-repo');
    fs.mkdirSync(symlinkRepo, { recursive: true });
    fs.symlinkSync(path.join(repo, '.git'), path.join(symlinkRepo, '.git'));
    expect(readHeadCommitFast(symlinkRepo)).toEqual({ resolved: false });

    const envRepo = path.join(tmpRoot, 'env-repo');
    fs.mkdirSync(path.join(envRepo, '.git'), { recursive: true });
    fs.writeFileSync(path.join(envRepo, '.git', 'HEAD'), `${SHA1}\n`);
    process.env['GIT_DIR'] = path.join(envRepo, '.git');
    expect(readHeadCommitFast(envRepo)).toEqual({ resolved: false });

    expect(readHeadCommitFast(path.join(tmpRoot, 'does-not-exist'))).toEqual({
      resolved: false,
    });
  });
});
