/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readGitBranchFast } from './git-branch-fast.js';
import { getGitBranch, NO_EXEC_CONFIG } from './gitUtils.js';

vi.mock('node:child_process', { spy: true });

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, ...args: string[]): string {
  return childProcess
    .execFileSync('git', [...NO_EXEC_CONFIG, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    .trim();
}

function oracleGitBranch(cwd: string): string | undefined {
  try {
    const out = runGit(cwd, 'rev-parse', '--abbrev-ref', 'HEAD');
    return out || undefined;
  } catch {
    return undefined;
  }
}

function initCommittedRepo(branch = 'main'): string {
  const repo = makeTempDir('git-branch-fast-repo-');
  runGit(repo, 'init', '-b', branch);
  runGit(repo, 'config', 'user.email', 'test@example.com');
  runGit(repo, 'config', 'user.name', 'Test User');
  fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
  runGit(repo, 'add', 'README.md');
  runGit(repo, 'commit', '-m', 'init');
  return repo;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('readGitBranchFast / getGitBranch parity without spawning git', () => {
  it('resolves normal branch, nested subdir, and slash branch with zero subprocess spawns', () => {
    const repo = initCommittedRepo('main');
    const nested = path.join(repo, 'packages', 'core', 'src');
    fs.mkdirSync(nested, { recursive: true });

    const expectedMain = oracleGitBranch(repo);
    const expectedNested = oracleGitBranch(nested);

    const execSpy = vi.mocked(childProcess.execFileSync);
    execSpy.mockClear();
    expect(getGitBranch(repo)).toBe(expectedMain);
    expect(getGitBranch(nested)).toBe(expectedNested);
    expect(execSpy).not.toHaveBeenCalled();

    runGit(repo, 'checkout', '-b', 'feat/a/b');
    const expectedSlash = oracleGitBranch(repo);

    execSpy.mockClear();
    expect(getGitBranch(repo)).toBe(expectedSlash);
    expect(getGitBranch(repo)).toBe('feat/a/b');
    expect(execSpy).not.toHaveBeenCalled();

    // A tag namespace directory `refs/tags/release/` (from tag `release/v1`)
    // must not be mistaken for a colliding `refs/tags/release` ref file.
    runGit(repo, 'checkout', '-b', 'release');
    runGit(repo, 'tag', 'release/v1');
    const expectedRelease = oracleGitBranch(repo);

    execSpy.mockClear();
    expect(getGitBranch(repo)).toBe(expectedRelease);
    expect(getGitBranch(repo)).toBe('release');
    expect(execSpy).not.toHaveBeenCalled();
  });

  it('resolves detached HEAD to "HEAD" with zero subprocess spawns', () => {
    const repo = initCommittedRepo('main');
    runGit(repo, 'checkout', '--detach');
    const expected = oracleGitBranch(repo);

    const execSpy = vi.mocked(childProcess.execFileSync);
    execSpy.mockClear();
    expect(getGitBranch(repo)).toBe(expected);
    expect(getGitBranch(repo)).toBe('HEAD');
    expect(execSpy).not.toHaveBeenCalled();
  });

  it('resolves unborn and orphan branches to undefined matching git with zero spawns', () => {
    const unborn = makeTempDir('git-branch-fast-unborn-');
    runGit(unborn, 'init', '-b', 'main');
    const expectedUnborn = oracleGitBranch(unborn);
    expect(expectedUnborn).toBeUndefined();

    const execSpy = vi.mocked(childProcess.execFileSync);
    execSpy.mockClear();
    expect(getGitBranch(unborn)).toBeUndefined();
    expect(execSpy).not.toHaveBeenCalled();

    const repo = initCommittedRepo('main');
    runGit(repo, 'pack-refs', '--all');
    runGit(repo, 'checkout', '--orphan', 'orphan/branch');
    const expectedOrphan = oracleGitBranch(repo);
    expect(expectedOrphan).toBeUndefined();

    execSpy.mockClear();
    expect(getGitBranch(repo)).toBeUndefined();
    expect(execSpy).not.toHaveBeenCalled();
  });

  it('resolves linked worktrees (branch and detached) with zero subprocess spawns', () => {
    const repo = initCommittedRepo('main');
    const wtRoot = makeTempDir('git-branch-fast-wt-');
    const wtBranch = path.join(wtRoot, 'wt-branch');
    const wtDetached = path.join(wtRoot, 'wt-detached');
    runGit(repo, 'worktree', 'add', '-b', 'wt/feature/one', wtBranch);
    runGit(repo, 'worktree', 'add', '--detach', wtDetached);

    const expectedBranch = oracleGitBranch(wtBranch);
    const expectedDetached = oracleGitBranch(wtDetached);

    const execSpy = vi.mocked(childProcess.execFileSync);
    execSpy.mockClear();
    expect(getGitBranch(wtBranch)).toBe(expectedBranch);
    expect(getGitBranch(wtBranch)).toBe('wt/feature/one');
    expect(getGitBranch(wtDetached)).toBe(expectedDetached);
    expect(getGitBranch(wtDetached)).toBe('HEAD');
    expect(execSpy).not.toHaveBeenCalled();
  });

  it('resolves packed-refs branches (small and large sorted binary search) with zero spawns', () => {
    const repo = initCommittedRepo('main');
    runGit(repo, 'pack-refs', '--all');
    expect(
      fs.existsSync(path.join(repo, '.git', 'refs', 'heads', 'main')),
    ).toBe(false);
    const expectedSmall = oracleGitBranch(repo);

    const execSpy = vi.mocked(childProcess.execFileSync);
    execSpy.mockClear();
    expect(getGitBranch(repo)).toBe(expectedSmall);
    expect(execSpy).not.toHaveBeenCalled();

    // Synthesize a >64KB sorted packed-refs file to exercise binary search.
    const sha = runGit(repo, 'rev-parse', 'HEAD');
    const entries: string[] = [];
    for (let i = 0; i < 1500; i++) {
      entries.push(`${sha} refs/heads/branch-${String(i).padStart(4, '0')}`);
    }
    entries.push(`${sha} refs/heads/main`);
    entries.sort();
    const packedPath = path.join(repo, '.git', 'packed-refs');
    fs.writeFileSync(
      packedPath,
      `# pack-refs with: peeled fully-peeled sorted \n${entries.join('\n')}\n`,
    );
    expect(fs.statSync(packedPath).size).toBeGreaterThan(64 * 1024);

    execSpy.mockClear();
    expect(getGitBranch(repo)).toBe('main');
    expect(execSpy).not.toHaveBeenCalled();

    // Missing branch in large sorted packed-refs -> undefined without spawning.
    fs.writeFileSync(
      path.join(repo, '.git', 'HEAD'),
      'ref: refs/heads/branch-not-present\n',
    );
    execSpy.mockClear();
    expect(getGitBranch(repo)).toBeUndefined();
    expect(execSpy).not.toHaveBeenCalled();
  });

  it('resolves a real non-git directory to undefined with zero subprocess spawns', () => {
    const nonGit = makeTempDir('git-branch-fast-nogit-');
    expect(oracleGitBranch(nonGit)).toBeUndefined();

    const execSpy = vi.mocked(childProcess.execFileSync);
    execSpy.mockClear();
    expect(getGitBranch(nonGit)).toBeUndefined();
    expect(execSpy).not.toHaveBeenCalled();
  });

  it('falls back to git on ambiguous tags, symlinks, malformed .git files, bare repos, and GIT_DIR', () => {
    // 1. Ambiguous branch + same-named tag -> git returns "heads/main"
    const repo = initCommittedRepo('main');
    runGit(repo, 'tag', 'main');
    const expectedAmbiguous = oracleGitBranch(repo);
    expect(expectedAmbiguous).toBe('heads/main');
    expect(readGitBranchFast(repo)).toEqual({ resolved: false });
    expect(getGitBranch(repo)).toBe(expectedAmbiguous);

    // 2. Ambiguous packed tag with loose branch -> fallback
    runGit(repo, 'pack-refs', '--all');
    runGit(repo, 'checkout', '-b', 'release');
    runGit(repo, 'tag', 'release');
    runGit(repo, 'pack-refs', '--all');
    fs.writeFileSync(
      path.join(repo, '.git', 'refs', 'heads', 'release'),
      `${runGit(repo, 'rev-parse', 'HEAD')}\n`,
    );
    expect(readGitBranchFast(repo)).toEqual({ resolved: false });
    expect(getGitBranch(repo)).toBe(oracleGitBranch(repo));

    // 3. Symlink .git directory -> fallback
    const symlinkHost = makeTempDir('git-branch-fast-symlink-');
    fs.symlinkSync(path.join(repo, '.git'), path.join(symlinkHost, '.git'));
    expect(readGitBranchFast(symlinkHost)).toEqual({ resolved: false });

    // 4. Malformed .git file (bad prefix / control chars / bogus target) -> fallback
    const badFileHost = makeTempDir('git-branch-fast-badgitfile-');
    fs.writeFileSync(path.join(badFileHost, '.git'), 'not-a-gitdir-line\n');
    expect(readGitBranchFast(badFileHost)).toEqual({ resolved: false });
    fs.writeFileSync(
      path.join(badFileHost, '.git'),
      'gitdir: /nonexistent/dir\x00evil\n',
    );
    expect(readGitBranchFast(badFileHost)).toEqual({ resolved: false });

    // 5. Bare repo -> fallback matching git
    const bareRoot = makeTempDir('git-branch-fast-bare-');
    const bareDir = path.join(bareRoot, 'repo.git');
    runGit(bareRoot, 'clone', '--bare', repo, bareDir);
    expect(readGitBranchFast(bareDir)).toEqual({ resolved: false });
    expect(getGitBranch(bareDir)).toBe(oracleGitBranch(bareDir));

    // 6. GIT_DIR env override -> fallback
    const prevGitDir = process.env['GIT_DIR'];
    process.env['GIT_DIR'] = path.join(repo, '.git');
    try {
      expect(readGitBranchFast(repo)).toEqual({ resolved: false });
    } finally {
      if (prevGitDir === undefined) {
        delete process.env['GIT_DIR'];
      } else {
        process.env['GIT_DIR'] = prevGitDir;
      }
    }
  });

  it('matches git for symlinked subdirectory cwd and remote-ref branch-name collisions (loose and packed)', () => {
    const repo = initCommittedRepo('main');
    const subDir = path.join(repo, 'nested', 'sub');
    fs.mkdirSync(subDir, { recursive: true });
    const linkParent = makeTempDir('git-branch-fast-symlink-cwd-');

    // 1. Symlinked subdirectory cwd outside the repository must still resolve `main`.
    const linkDir = path.join(linkParent, 'link-to-sub');
    fs.symlinkSync(subDir, linkDir, 'dir');
    const oracleSymlink = oracleGitBranch(linkDir);
    expect(oracleSymlink).toBe('main');
    expect(readGitBranchFast(linkDir)).toEqual({
      resolved: true,
      branch: 'main',
    });
    expect(getGitBranch(linkDir)).toBe(oracleSymlink);

    // 2. Branch colliding with loose `refs/remotes/origin/main` (DWIM rule 5).
    const headSha = runGit(repo, 'rev-parse', 'HEAD');
    runGit(repo, 'update-ref', 'refs/remotes/origin/main', headSha);
    runGit(repo, 'checkout', '-b', 'origin/main');
    const oracleRemoteLoose = oracleGitBranch(repo);
    expect(oracleRemoteLoose).toBe('heads/origin/main');
    expect(readGitBranchFast(repo)).toEqual({ resolved: false });
    expect(getGitBranch(repo)).toBe(oracleRemoteLoose);

    // 3. Same collision when refs are packed (`git pack-refs --all`).
    runGit(repo, 'pack-refs', '--all');
    expect(readGitBranchFast(repo)).toEqual({ resolved: false });
    expect(getGitBranch(repo)).toBe(oracleRemoteLoose);

    // 4. Branch colliding with `refs/remotes/origin/HEAD` (DWIM rule 6).
    runGit(repo, 'checkout', 'main');
    runGit(repo, 'branch', '-D', 'origin/main');
    runGit(
      repo,
      'symbolic-ref',
      'refs/remotes/origin/HEAD',
      'refs/remotes/origin/main',
    );
    runGit(repo, 'checkout', '-b', 'origin');
    const oracleRemoteHead = oracleGitBranch(repo);
    expect(oracleRemoteHead).toBe('heads/origin');
    expect(readGitBranchFast(repo)).toEqual({ resolved: false });
    expect(getGitBranch(repo)).toBe(oracleRemoteHead);

    // 5. Branch colliding with packed `refs/<branch>` (`git update-ref refs/main HEAD && git pack-refs --all --prune`).
    runGit(repo, 'checkout', 'main');
    runGit(repo, 'update-ref', 'refs/main', headSha);
    runGit(repo, 'pack-refs', '--all', '--prune');
    const oraclePackedDirect = oracleGitBranch(repo);
    expect(oraclePackedDirect).toBe('heads/main');
    expect(readGitBranchFast(repo)).toEqual({ resolved: false });
    expect(getGitBranch(repo)).toBe(oraclePackedDirect);
    runGit(repo, 'update-ref', '-d', 'refs/main');

    // 6. Chained symbolic ref (`HEAD -> refs/heads/alias -> refs/heads/main`) falls back to git (`main`).
    runGit(repo, 'symbolic-ref', 'refs/heads/alias', 'refs/heads/main');
    runGit(repo, 'symbolic-ref', 'HEAD', 'refs/heads/alias');
    const oracleChained = oracleGitBranch(repo);
    expect(oracleChained).toBe('main');
    expect(readGitBranchFast(repo)).toEqual({ resolved: false });
    expect(getGitBranch(repo)).toBe(oracleChained);

    // 7. Corrupt / empty loose ref file falls back to git (`undefined`).
    fs.writeFileSync(
      path.join(repo, '.git', 'refs', 'heads', 'corrupt-branch'),
      '',
    );
    fs.writeFileSync(
      path.join(repo, '.git', 'HEAD'),
      'ref: refs/heads/corrupt-branch\n',
    );
    expect(oracleGitBranch(repo)).toBeUndefined();
    expect(readGitBranchFast(repo)).toEqual({ resolved: false });
    expect(getGitBranch(repo)).toBeUndefined();
  });
});
