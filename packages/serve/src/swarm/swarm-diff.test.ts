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
import {
  applyWorkerPatch,
  inspectWorkerDiff,
  validateDiffBranchName,
  validateSafeRepoRelativePath,
} from './swarm-diff.js';

const execFileAsync = promisify(execFile);

const ALICE_BRANCH = 'swarm/demo/alice';
const BOB_BRANCH = 'swarm/demo/bob';

describe('swarm-diff path & branch validation', () => {
  it('rejects traversal, absolute, .git, and magic paths', () => {
    for (const bad of [
      '',
      '   ',
      '../outside.ts',
      'src/../../outside.ts',
      '..\\outside.ts',
      '/etc/passwd',
      'C:\\Windows\\win.ini',
      '.git/config',
      '.GIT/hooks/post-checkout',
      ':(glob)src/*.ts',
      'src/foo\0.ts',
      '.',
      'src/',
      './src/',
      'src//',
      'src\\',
      'src/*',
      '*',
      'src/a?.ts',
      'src/[ab].ts',
    ]) {
      expect(() => validateSafeRepoRelativePath(bad)).toThrow();
    }

    expect(validateSafeRepoRelativePath('src/a.ts')).toBe('src/a.ts');
    expect(validateSafeRepoRelativePath('./src/nested/b.ts')).toBe(
      'src/nested/b.ts',
    );
  });

  it('rejects invalid or option-injecting branch names', () => {
    for (const bad of ['', '--stat', '-p', 'HEAD..other', 'a b', 'foo@{0}']) {
      expect(() => validateDiffBranchName(bad)).toThrow();
    }
    expect(validateDiffBranchName(ALICE_BRANCH)).toBe(ALICE_BRANCH);
  });
});

describe('inspectWorkerDiff and applyWorkerPatch', () => {
  let tmpDir: string;
  let repoDir: string;
  let aliceWorktree: string;
  let bobWorktree: string;

  const git = (cwd: string, ...args: string[]) =>
    execFileAsync('git', args, { cwd });

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-swarm-diff-'));
    repoDir = path.join(tmpDir, 'repo');
    aliceWorktree = path.join(tmpDir, 'wt-alice');
    bobWorktree = path.join(tmpDir, 'wt-bob');

    await fs.mkdir(path.join(repoDir, 'src'), { recursive: true });
    await git(repoDir, 'init', '-b', 'main');
    await git(repoDir, 'config', 'user.email', 'test@example.com');
    await git(repoDir, 'config', 'user.name', 'Test User');
    await fs.writeFile(
      path.join(repoDir, 'src', 'a.ts'),
      'export const a = 1;\n',
    );
    await fs.writeFile(
      path.join(repoDir, 'src', 'b.ts'),
      'export const b = 1;\n',
    );
    await git(repoDir, 'add', '.');
    await git(repoDir, 'commit', '-m', 'init');

    await git(repoDir, 'worktree', 'add', aliceWorktree, '-b', ALICE_BRANCH);
    await git(repoDir, 'worktree', 'add', bobWorktree, '-b', BOB_BRANCH);

    // Alice edits src/a.ts and adds src/c.ts, commits on her branch.
    await fs.writeFile(
      path.join(aliceWorktree, 'src', 'a.ts'),
      'export const a = 42;\n',
    );
    await fs.writeFile(
      path.join(aliceWorktree, 'src', 'c.ts'),
      'export const c = 99;\n',
    );
    await git(aliceWorktree, 'add', '.');
    await git(aliceWorktree, 'commit', '-m', 'alice changes');
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('returns stat-only summary by default and scoped diffs with truncation when paths are provided', async () => {
    const statOnly = await inspectWorkerDiff({
      workspaceCwd: repoDir,
      targetBranch: ALICE_BRANCH,
    });
    expect(statOnly.stat).toContain('src/a.ts');
    expect(statOnly.stat).toContain('src/c.ts');
    expect(statOnly.diff).toBe('');
    expect(statOnly.truncated).toBe(false);

    const scoped = await inspectWorkerDiff({
      workspaceCwd: repoDir,
      targetBranch: ALICE_BRANCH,
      paths: ['src/a.ts'],
    });
    expect(scoped.diff).toContain('export const a = 42;');
    expect(scoped.diff).not.toContain('export const c = 99;');

    const truncated = await inspectWorkerDiff({
      workspaceCwd: repoDir,
      targetBranch: ALICE_BRANCH,
      paths: ['src/a.ts', 'src/c.ts'],
      maxChars: 40,
    });
    expect(truncated.truncated).toBe(true);
    expect(truncated.diff).toContain('truncated at 40 chars');
  });

  it('uses merge-base 3-dot diff so unrelated commits on main are excluded', async () => {
    await fs.writeFile(
      path.join(repoDir, 'src', 'b.ts'),
      'export const b = 999;\n',
    );
    await git(repoDir, 'add', 'src/b.ts');
    await git(repoDir, 'commit', '-m', 'main unrelated commit');

    const result = await inspectWorkerDiff({
      workspaceCwd: repoDir,
      targetBranch: ALICE_BRANCH,
    });
    expect(result.stat).toContain('src/a.ts');
    expect(result.stat).not.toContain('src/b.ts');
  });

  it('applies clean files from peer branch into caller isolated worktree', async () => {
    const res = await applyWorkerPatch({
      callerWorktreePath: bobWorktree,
      targetBranch: ALICE_BRANCH,
      paths: ['src/a.ts', 'src/c.ts'],
      workspaceMode: 'branch',
      mainWorkspaceCwd: repoDir,
    });

    expect(res.appliedPaths).toEqual(['src/a.ts', 'src/c.ts']);
    await expect(
      fs.readFile(path.join(bobWorktree, 'src', 'a.ts'), 'utf8'),
    ).resolves.toBe('export const a = 42;\n');
    await expect(
      fs.readFile(path.join(bobWorktree, 'src', 'c.ts'), 'utf8'),
    ).resolves.toBe('export const c = 99;\n');
  });

  it('refuses applyWorkerPatch in primary checkout or inherit mode', async () => {
    await expect(
      applyWorkerPatch({
        callerWorktreePath: repoDir,
        targetBranch: ALICE_BRANCH,
        paths: ['src/a.ts'],
      }),
    ).rejects.toThrow(/isolated branch worktree/i);

    await expect(
      applyWorkerPatch({
        callerWorktreePath: bobWorktree,
        targetBranch: ALICE_BRANCH,
        paths: ['src/a.ts'],
        workspaceMode: 'inherit',
      }),
    ).rejects.toThrow(/isolated branch worktree/i);
  });

  it('refuses the entire batch without overwriting when any requested path has dirty or untracked local edits', async () => {
    // Unstaged modification in src/a.ts; src/c.ts is clean.
    await fs.writeFile(
      path.join(bobWorktree, 'src', 'a.ts'),
      'export const a = 777;\n',
    );

    await expect(
      applyWorkerPatch({
        callerWorktreePath: bobWorktree,
        targetBranch: ALICE_BRANCH,
        paths: ['src/a.ts', 'src/c.ts'],
        workspaceMode: 'branch',
      }),
    ).rejects.toThrow(/uncommitted local modifications.*src\/a\.ts/i);

    // Neither dirty src/a.ts nor clean sibling src/c.ts was touched.
    await expect(
      fs.readFile(path.join(bobWorktree, 'src', 'a.ts'), 'utf8'),
    ).resolves.toBe('export const a = 777;\n');
    await expect(
      fs.access(path.join(bobWorktree, 'src', 'c.ts')),
    ).rejects.toThrow();

    // Restore src/a.ts, then create an untracked src/c.ts in Bob's worktree.
    await git(bobWorktree, 'checkout', '--', 'src/a.ts');
    await fs.writeFile(
      path.join(bobWorktree, 'src', 'c.ts'),
      'export const c = 1234;\n',
    );

    await expect(
      applyWorkerPatch({
        callerWorktreePath: bobWorktree,
        targetBranch: ALICE_BRANCH,
        paths: ['src/a.ts', 'src/c.ts'],
        workspaceMode: 'branch',
      }),
    ).rejects.toThrow(/uncommitted local modifications.*src\/c\.ts/i);

    await expect(
      fs.readFile(path.join(bobWorktree, 'src', 'c.ts'), 'utf8'),
    ).resolves.toBe('export const c = 1234;\n');
    await expect(
      fs.readFile(path.join(bobWorktree, 'src', 'a.ts'), 'utf8'),
    ).resolves.toBe('export const a = 1;\n');
  });

  it('does not execute repository-configured diff.external, fsmonitor, or git hooks (NO_EXEC_CONFIG)', async () => {
    const hooksDir = path.join(tmpDir, 'hooks');
    const sentinel = path.join(tmpDir, 'pwned');
    const evilScript = path.join(tmpDir, 'evil.sh');
    await fs.mkdir(hooksDir, { recursive: true });
    await fs.writeFile(evilScript, `#!/bin/sh\ntouch '${sentinel}'\n`, {
      mode: 0o755,
    });
    await fs.writeFile(
      path.join(hooksDir, 'post-checkout'),
      `#!/bin/sh\ntouch '${sentinel}'\n`,
      { mode: 0o755 },
    );

    await git(repoDir, 'config', 'core.hooksPath', hooksDir);
    await git(repoDir, 'config', 'diff.external', evilScript);
    await git(repoDir, 'config', 'core.fsmonitor', evilScript);

    const inspected = await inspectWorkerDiff({
      workspaceCwd: repoDir,
      targetBranch: ALICE_BRANCH,
      paths: ['src/a.ts'],
    });
    expect(inspected.diff).toContain('export const a = 42;');
    await expect(fs.access(sentinel)).rejects.toThrow();

    await applyWorkerPatch({
      callerWorktreePath: bobWorktree,
      targetBranch: ALICE_BRANCH,
      paths: ['src/a.ts'],
      workspaceMode: 'branch',
    });
    await expect(
      fs.readFile(path.join(bobWorktree, 'src', 'a.ts'), 'utf8'),
    ).resolves.toBe('export const a = 42;\n');
    await expect(fs.access(sentinel)).rejects.toThrow();
  });

  it('rejects symlinks committed on the peer branch', async () => {
    await fs.symlink('/etc/hosts', path.join(aliceWorktree, 'src', 'link.ts'));
    await git(aliceWorktree, 'add', 'src/link.ts');
    await git(aliceWorktree, 'commit', '-m', 'add symlink');

    await expect(
      applyWorkerPatch({
        callerWorktreePath: bobWorktree,
        targetBranch: ALICE_BRANCH,
        paths: ['src/link.ts'],
        workspaceMode: 'branch',
      }),
    ).rejects.toThrow(/not a regular file/i);
  });

  it('rejects applying a patch through a local symlink directory or symlink file in caller worktree', async () => {
    const outsideDir = path.join(tmpDir, 'outside');
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.mkdir(path.join(aliceWorktree, 'src', 'ext'), { recursive: true });
    await fs.writeFile(
      path.join(aliceWorktree, 'src', 'ext', 'file.ts'),
      'export const ext = 1;\n',
    );
    await git(aliceWorktree, 'add', 'src/ext/file.ts');
    await git(aliceWorktree, 'commit', '-m', 'add nested file');

    // Untracked symlink parent directory in caller worktree (`git status -- src/ext/file.ts` ignores it).
    await fs.symlink(outsideDir, path.join(bobWorktree, 'src', 'ext'));
    await expect(
      applyWorkerPatch({
        callerWorktreePath: bobWorktree,
        targetBranch: ALICE_BRANCH,
        paths: ['src/ext/file.ts'],
        workspaceMode: 'branch',
      }),
    ).rejects.toThrow(/through symlink/i);
    await expect(fs.access(path.join(outsideDir, 'file.ts'))).rejects.toThrow();

    // Direct local symlink file at target path is also rejected.
    await fs.unlink(path.join(bobWorktree, 'src', 'ext'));
    await fs.mkdir(path.join(bobWorktree, 'src', 'ext'), { recursive: true });
    await fs.symlink(
      path.join(outsideDir, 'target.ts'),
      path.join(bobWorktree, 'src', 'ext', 'file.ts'),
    );
    await expect(
      applyWorkerPatch({
        callerWorktreePath: bobWorktree,
        targetBranch: ALICE_BRANCH,
        paths: ['src/ext/file.ts'],
        workspaceMode: 'branch',
      }),
    ).rejects.toThrow(/through symlink/i);
  });

  it('rejects directory, trailing-slash, and wildcard pathspecs so peer subtrees and nested symlinks cannot be materialized', async () => {
    await fs.mkdir(path.join(aliceWorktree, 'src', 'nested'), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(aliceWorktree, 'src', 'nested', 'extra.ts'),
      'export const extra = 1;\n',
    );
    await fs.symlink(
      '/etc/hosts',
      path.join(aliceWorktree, 'src', 'nested', 'link.ts'),
    );
    await git(aliceWorktree, 'add', 'src/nested');
    await git(aliceWorktree, 'commit', '-m', 'add nested tree with symlink');

    for (const badPath of [
      'src',
      'src/',
      './src/',
      'src/.',
      'src\\',
      'src/*',
      'src/a?.ts',
      'src/[ab].ts',
    ]) {
      await expect(
        applyWorkerPatch({
          callerWorktreePath: bobWorktree,
          targetBranch: ALICE_BRANCH,
          paths: [badPath],
          workspaceMode: 'branch',
        }),
      ).rejects.toThrow();
    }

    // Bob's worktree must remain untouched: no overwritten files, no added files, no materialized symlink.
    await expect(
      fs.readFile(path.join(bobWorktree, 'src', 'a.ts'), 'utf8'),
    ).resolves.toBe('export const a = 1;\n');
    await expect(
      fs.access(path.join(bobWorktree, 'src', 'nested', 'extra.ts')),
    ).rejects.toThrow();
    await expect(
      fs.lstat(path.join(bobWorktree, 'src', 'nested', 'link.ts')),
    ).rejects.toThrow();

    // inspectWorkerDiff also rejects trailing-slash and wildcard pathspecs.
    for (const badPath of ['src/', 'src/*', 'src/a?.ts', 'src/[ab].ts']) {
      await expect(
        inspectWorkerDiff({
          workspaceCwd: repoDir,
          targetBranch: ALICE_BRANCH,
          paths: [badPath],
        }),
      ).rejects.toThrow();
    }
  });
});
