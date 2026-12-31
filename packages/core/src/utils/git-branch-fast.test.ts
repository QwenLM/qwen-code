/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  runGit(repo, 'config', 'commit.gpgsign', 'false');
  runGit(repo, 'config', 'tag.gpgsign', 'false');
  runGit(repo, 'config', 'core.hooksPath', path.join(repo, '.git', 'no-hooks'));
  fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
  runGit(repo, 'add', 'README.md');
  runGit(repo, 'commit', '-m', 'init');
  return repo;
}

// The zero-spawn contract only holds with no ambient git override. A husky
// hook exports GIT_DIR, and a developer shell may export GIT_WORK_TREE or
// GIT_CEILING_DIRECTORIES; without this the whole file reds for environment
// reasons while production code is correct.
const GIT_OVERRIDE_ENV_VARS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
] as const;
const savedGitEnv = new Map<string, string | undefined>();

beforeEach(() => {
  savedGitEnv.clear();
  for (const key of GIT_OVERRIDE_ENV_VARS) {
    savedGitEnv.set(key, process.env[key]);
    delete process.env[key];
  }
});

afterEach(() => {
  for (const [key, value] of savedGitEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedGitEnv.clear();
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

    // 3. Symlink .git directory -> fallback. Use a fresh repo: `repo` is left
    // ambiguous by step 2, so the collision guard would force a fallback even
    // with the symlink guard removed and the assertion would be vacuous.
    const symlinkTarget = initCommittedRepo('main');
    const symlinkHost = makeTempDir('git-branch-fast-symlink-');
    fs.symlinkSync(
      path.join(symlinkTarget, '.git'),
      path.join(symlinkHost, '.git'),
    );
    const symlinkExpected = oracleGitBranch(symlinkHost);
    const symlinkSpy = vi.mocked(childProcess.execFileSync);
    symlinkSpy.mockClear();
    expect(readGitBranchFast(symlinkHost)).toEqual({ resolved: false });
    expect(getGitBranch(symlinkHost)).toBe(symlinkExpected);
    expect(symlinkSpy).toHaveBeenCalledTimes(1);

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

  it('pins GIT_* env overrides (including empty string), loose refs/<branch> and $GIT_DIR/<branch>, both-packed tag, uppercase OID, malformed packed-refs/HEAD, and O_NOFOLLOW symlinks', () => {
    const cleanRepo = initCommittedRepo('main');
    const headSha = runGit(cleanRepo, 'rev-parse', 'HEAD');

    // 1. All GIT_* env vars (including empty string and GIT_OBJECT_DIRECTORY) force fallback on a clean repo.
    for (const envKey of [
      'GIT_DIR',
      'GIT_WORK_TREE',
      'GIT_COMMON_DIR',
      'GIT_OBJECT_DIRECTORY',
      'GIT_ALTERNATE_OBJECT_DIRECTORIES',
      'GIT_CEILING_DIRECTORIES',
      'GIT_DISCOVERY_ACROSS_FILESYSTEM',
    ]) {
      const prev = process.env[envKey];
      process.env[envKey] = '';
      try {
        expect(readGitBranchFast(cleanRepo)).toEqual({ resolved: false });
      } finally {
        if (prev === undefined) delete process.env[envKey];
        else process.env[envKey] = prev;
      }
    }

    // 2. Loose refs/<branch> and $GIT_DIR/<branch> collisions fall back and match git.
    runGit(cleanRepo, 'checkout', '-b', 'stash');
    runGit(cleanRepo, 'update-ref', 'refs/stash', headSha);
    expect(oracleGitBranch(cleanRepo)).toBe('heads/stash');
    expect(readGitBranchFast(cleanRepo)).toEqual({ resolved: false });
    expect(getGitBranch(cleanRepo)).toBe('heads/stash');
    runGit(cleanRepo, 'update-ref', '-d', 'refs/stash');

    runGit(cleanRepo, 'checkout', '-b', 'CUSTOM_REF');
    fs.writeFileSync(
      path.join(cleanRepo, '.git', 'CUSTOM_REF'),
      `${headSha}\n`,
    );
    expect(oracleGitBranch(cleanRepo)).toBe('heads/CUSTOM_REF');
    expect(readGitBranchFast(cleanRepo)).toEqual({ resolved: false });
    expect(getGitBranch(cleanRepo)).toBe('heads/CUSTOM_REF');
    fs.rmSync(path.join(cleanRepo, '.git', 'CUSTOM_REF'), { force: true });
    runGit(cleanRepo, 'checkout', 'main');

    // 3. Both branch and colliding tag packed together -> fallback matching git (`heads/main`).
    const packedRepo = initCommittedRepo('main');
    runGit(packedRepo, 'tag', 'main');
    runGit(packedRepo, 'pack-refs', '--all', '--prune');
    expect(oracleGitBranch(packedRepo)).toBe('heads/main');
    expect(readGitBranchFast(packedRepo)).toEqual({ resolved: false });
    expect(getGitBranch(packedRepo)).toBe('heads/main');

    // 4. Uppercase hex OIDs in packed-refs resolve identically to git; CRLF / unterminated packed-refs fail closed.
    const upperRepo = initCommittedRepo('feat');
    const upperSha = runGit(upperRepo, 'rev-parse', 'HEAD').toUpperCase();
    fs.rmSync(path.join(upperRepo, '.git', 'refs', 'heads', 'feat'), {
      force: true,
    });
    fs.writeFileSync(
      path.join(upperRepo, '.git', 'packed-refs'),
      `${upperSha} refs/heads/feat\n`,
    );
    expect(oracleGitBranch(upperRepo)).toBe('feat');
    expect(readGitBranchFast(upperRepo)).toEqual({
      resolved: true,
      branch: 'feat',
    });

    // Unterminated final line in packed-refs -> fail closed to git.
    fs.writeFileSync(
      path.join(upperRepo, '.git', 'packed-refs'),
      `${upperSha} refs/heads/feat`,
    );
    expect(readGitBranchFast(upperRepo)).toEqual({ resolved: false });

    // CRLF in packed-refs -> fail closed to git.
    fs.writeFileSync(
      path.join(upperRepo, '.git', 'packed-refs'),
      `${upperSha} refs/heads/feat\r\n`,
    );
    expect(readGitBranchFast(upperRepo)).toEqual({ resolved: false });

    // Unsorted >64 KiB packed-refs resolves via linear scan; >4 MiB falls back.
    const unsortedLines = [
      '# pack-refs with: peeled',
      ...Array.from(
        { length: 1_500 },
        (_, i) => `${upperSha.toLowerCase()} refs/heads/z-${1500 - i}`,
      ),
      `${upperSha.toLowerCase()} refs/heads/feat`,
    ];
    fs.writeFileSync(
      path.join(upperRepo, '.git', 'packed-refs'),
      `${unsortedLines.join('\n')}\n`,
    );
    expect(readGitBranchFast(upperRepo)).toEqual({
      resolved: true,
      branch: 'feat',
    });

    // 5. Symlinked .git/HEAD (O_NOFOLLOW) and trailing non-blank HEAD content fail closed.
    const symHeadRepo = initCommittedRepo('main');
    const externalHead = path.join(symHeadRepo, 'ext-head');
    fs.writeFileSync(externalHead, 'ref: refs/heads/main\n');
    fs.rmSync(path.join(symHeadRepo, '.git', 'HEAD'));
    fs.symlinkSync(externalHead, path.join(symHeadRepo, '.git', 'HEAD'));
    expect(readGitBranchFast(symHeadRepo)).toEqual({ resolved: false });

    fs.rmSync(path.join(symHeadRepo, '.git', 'HEAD'));
    fs.writeFileSync(
      path.join(symHeadRepo, '.git', 'HEAD'),
      'ref: refs/heads/main\ngarbage-line\n',
    );
    expect(readGitBranchFast(symHeadRepo)).toEqual({ resolved: false });
    expect(getGitBranch(symHeadRepo)).toBe(oracleGitBranch(symHeadRepo));

    // 6. Non-UTF-8 bytes in HEAD fail closed to git.
    fs.writeFileSync(
      path.join(symHeadRepo, '.git', 'HEAD'),
      Buffer.concat([
        Buffer.from('ref: refs/heads/caf'),
        Buffer.from([0xe9, 0x0a]),
      ]),
    );
    expect(readGitBranchFast(symHeadRepo)).toEqual({ resolved: false });

    // 7. 64-hex loose ref inside a SHA-1 repo fails closed to git (`undefined`).
    const sha64Repo = initCommittedRepo('main');
    fs.writeFileSync(
      path.join(sha64Repo, '.git', 'refs', 'heads', 'main'),
      `${'a'.repeat(64)}\n`,
    );
    expect(oracleGitBranch(sha64Repo)).toBeUndefined();
    expect(readGitBranchFast(sha64Repo)).toEqual({ resolved: false });
    expect(getGitBranch(sha64Repo)).toBeUndefined();
  });

  it('fails closed on padded gitfile paths, leading-whitespace HEAD/loose refs, slash-branch $GIT_DIR collisions, and packed 64-hex OIDs', () => {
    // 1. `$GIT_DIR/<branch>` DWIM collision for a slash-containing branch.
    const slashRepo = initCommittedRepo('a/b');
    const slashSha = runGit(slashRepo, 'rev-parse', 'HEAD');
    fs.mkdirSync(path.join(slashRepo, '.git', 'a'), { recursive: true });
    fs.writeFileSync(path.join(slashRepo, '.git', 'a', 'b'), `${slashSha}\n`);
    expect(oracleGitBranch(slashRepo)).toBe('heads/a/b');
    expect(readGitBranchFast(slashRepo)).toEqual({ resolved: false });
    expect(getGitBranch(slashRepo)).toBe('heads/a/b');

    // 2. Padded gitfile path (git writes exactly `gitdir: <path>`).
    const wtParent = initCommittedRepo('main');
    for (const pad of ['trailing', 'leading'] as const) {
      const wtDir = `${wtParent}-wt-${pad}`;
      runGit(wtParent, 'worktree', 'add', '-b', `wt-${pad}`, wtDir);
      const gitFile = path.join(wtDir, '.git');
      const canonical = fs.readFileSync(gitFile, 'utf8').trimEnd();
      const target = canonical.slice('gitdir: '.length);
      fs.writeFileSync(
        gitFile,
        pad === 'trailing' ? `gitdir: ${target} \n` : `gitdir:  ${target}\n`,
      );
      expect(oracleGitBranch(wtDir)).toBeUndefined();
      expect(readGitBranchFast(wtDir)).toEqual({ resolved: false });
      expect(getGitBranch(wtDir)).toBeUndefined();
      fs.writeFileSync(gitFile, `${canonical}\n`);
      expect(readGitBranchFast(wtDir)).toEqual({
        resolved: true,
        branch: `wt-${pad}`,
      });
      runGit(wtParent, 'worktree', 'remove', '--force', wtDir);
    }

    // 3. Leading whitespace in HEAD / loose ref files: git refuses, so must we.
    const wsRepo = initCommittedRepo('main');
    const wsSha = runGit(wsRepo, 'rev-parse', 'HEAD');
    const headPath = path.join(wsRepo, '.git', 'HEAD');
    const loosePath = path.join(wsRepo, '.git', 'refs', 'heads', 'main');
    for (const prefix of [' ', '\t']) {
      fs.writeFileSync(headPath, `${prefix}ref: refs/heads/main\n`);
      expect(oracleGitBranch(wsRepo)).toBeUndefined();
      expect(readGitBranchFast(wsRepo)).toEqual({ resolved: false });
      expect(getGitBranch(wsRepo)).toBeUndefined();

      fs.writeFileSync(headPath, 'ref: refs/heads/main\n');
      fs.writeFileSync(loosePath, `${prefix}${wsSha}\n`);
      expect(oracleGitBranch(wsRepo)).toBeUndefined();
      expect(readGitBranchFast(wsRepo)).toEqual({ resolved: false });
      expect(getGitBranch(wsRepo)).toBeUndefined();
      fs.writeFileSync(loosePath, `${wsSha}\n`);
    }
    // Trailing whitespace stays accepted (git tolerates it).
    fs.writeFileSync(loosePath, `${wsSha}  \n`);
    expect(readGitBranchFast(wsRepo)).toEqual({
      resolved: true,
      branch: 'main',
    });

    // 4. Packed 64-hex OID in a SHA-1 repo fails closed like the loose form.
    const packed64Repo = initCommittedRepo('main');
    fs.rmSync(path.join(packed64Repo, '.git', 'refs', 'heads', 'main'));
    fs.writeFileSync(
      path.join(packed64Repo, '.git', 'packed-refs'),
      `${'b'.repeat(64)} refs/heads/main\n`,
    );
    expect(oracleGitBranch(packed64Repo)).toBeUndefined();
    expect(readGitBranchFast(packed64Repo)).toEqual({ resolved: false });
    expect(getGitBranch(packed64Repo)).toBeUndefined();
  });
});

describe('readGitBranchFast conservative bounds', () => {
  function expectFallback(cwd: string): void {
    const expected = oracleGitBranch(cwd);
    const execSpy = vi.mocked(childProcess.execFileSync);
    execSpy.mockClear();
    expect(readGitBranchFast(cwd)).toEqual({ resolved: false });
    expect(getGitBranch(cwd)).toBe(expected);
    expect(execSpy).toHaveBeenCalledTimes(1);
  }

  function expectFast(cwd: string, branch: string): void {
    const execSpy = vi.mocked(childProcess.execFileSync);
    execSpy.mockClear();
    expect(oracleGitBranch(cwd)).toBe(branch);
    execSpy.mockClear();
    expect(readGitBranchFast(cwd)).toEqual({ resolved: true, branch });
    expect(getGitBranch(cwd)).toBe(branch);
    expect(execSpy).not.toHaveBeenCalled();
  }

  it('strips a CR from a CRLF gitfile pointer and still resolves without spawning', () => {
    const repo = initCommittedRepo('main');
    const wt = path.join(makeTempDir('git-branch-fast-crlf-'), 'wt');
    runGit(repo, 'worktree', 'add', '-b', 'wt/crlf', wt);
    const pointer = fs.readFileSync(path.join(wt, '.git'), 'utf8').trim();
    fs.writeFileSync(path.join(wt, '.git'), `${pointer}\r\n`);
    expectFast(wt, 'wt/crlf');
  });

  it('falls back for branch names beyond the length cap', () => {
    const repo = initCommittedRepo('main');
    const longBranch = Array.from({ length: 200 }, () => 'abcdefgh').join('/');
    expect(longBranch.length).toBeGreaterThan(1024);
    // Avoid creating a loose ref beyond the filesystem's path limit.
    fs.writeFileSync(
      path.join(repo, '.git', 'HEAD'),
      `ref: refs/heads/${longBranch}\n`,
    );
    expectFallback(repo);
  });

  it('falls back for HEAD targets git itself rejects (.. and .lock)', () => {
    for (const target of ['refs/heads/a..b', 'refs/heads/foo.lock']) {
      const repo = initCommittedRepo('main');
      fs.writeFileSync(path.join(repo, '.git', 'HEAD'), `ref: ${target}\n`);
      expectFallback(repo);
    }
  });

  it('falls back when the git dir carries a reftable marker', () => {
    const repo = initCommittedRepo('main');
    fs.mkdirSync(path.join(repo, '.git', 'reftable'), { recursive: true });
    expectFallback(repo);
  });

  it('falls back when HEAD points outside refs/heads/', () => {
    const repo = initCommittedRepo('main');
    runGit(repo, 'tag', 'main');
    fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/tags/main\n');
    expect(oracleGitBranch(repo)).toBe('tags/main');
    expectFallback(repo);
  });

  function writeBigPackedRefs(repo: string, sorted: boolean): void {
    const oid = runGit(repo, 'rev-parse', 'HEAD');
    const lines: string[] = [];
    for (let i = 0; i < 90_000; i++) {
      lines.push(`${oid} refs/heads/a${String(i).padStart(6, '0')}`);
    }
    lines.push(`${oid} refs/heads/main`);
    const header = sorted
      ? '# pack-refs with: peeled fully-peeled sorted'
      : '# pack-refs with: peeled fully-peeled';
    const body = `${header}\n${lines.join('\n')}\n`;
    expect(Buffer.byteLength(body)).toBeGreaterThan(4 * 1024 * 1024);
    fs.rmSync(path.join(repo, '.git', 'refs', 'heads', 'main'));
    fs.writeFileSync(path.join(repo, '.git', 'packed-refs'), body);
  }

  it('binary-searches a sorted packed-refs larger than the unsorted cap', () => {
    const repo = initCommittedRepo('main');
    writeBigPackedRefs(repo, true);
    expectFast(repo, 'main');
  });

  it('falls back for an unsorted packed-refs larger than the scan cap', () => {
    const repo = initCommittedRepo('main');
    writeBigPackedRefs(repo, false);
    expectFallback(repo);
  });

  it('resolves from the loose ref when packed-refs is empty', () => {
    const repo = initCommittedRepo('main');
    fs.writeFileSync(path.join(repo, '.git', 'packed-refs'), '');
    expectFast(repo, 'main');
  });

  it('falls back when packed-refs is corrupt even though the loose ref is valid', () => {
    const repo = initCommittedRepo('main');
    const oid = runGit(repo, 'rev-parse', 'HEAD');
    fs.writeFileSync(
      path.join(repo, '.git', 'packed-refs'),
      `# pack-refs with: peeled fully-peeled sorted\n${oid} refs/heads/main`,
    );
    expectFallback(repo);
  });

  function linkedWorktree(branch: string): { wt: string; gitDir: string } {
    const main = initCommittedRepo('main');
    const wt = path.join(makeTempDir('git-branch-fast-wt-'), 'wt');
    runGit(main, 'worktree', 'add', '-b', branch, wt);
    const gitDir = fs
      .readFileSync(path.join(wt, '.git'), 'utf8')
      .trim()
      .replace(/^gitdir: /, '');
    return { wt, gitDir };
  }

  it('falls back for per-worktree refs that make git emit heads/<branch>', () => {
    for (const [branch, ref] of [
      ['worktree/foo', 'refs/worktree/foo'],
      ['bisect/start', 'refs/bisect/start'],
      ['rewritten/x', 'refs/rewritten/x'],
    ]) {
      const { wt } = linkedWorktree(branch);
      runGit(wt, 'update-ref', ref, runGit(wt, 'rev-parse', 'HEAD'));
      expect(oracleGitBranch(wt)).toBe(`heads/${branch}`);
      expectFallback(wt);
    }
  });

  it('resolves deep nesting below the ancestor cap and falls back beyond it', () => {
    const repo = initCommittedRepo('main');
    let deep = repo;
    for (let i = 0; i < 60; i++) deep = path.join(deep, 'd');
    fs.mkdirSync(deep, { recursive: true });
    expectFast(deep, 'main');

    const tooDeepRepo = initCommittedRepo('main');
    let tooDeep = tooDeepRepo;
    for (let i = 0; i < 130; i++) tooDeep = path.join(tooDeep, 'd');
    fs.mkdirSync(tooDeep, { recursive: true });
    expectFallback(tooDeep);
  });

  it('falls back when HEAD exceeds the metadata byte cap', () => {
    const repo = initCommittedRepo('main');
    fs.writeFileSync(
      path.join(repo, '.git', 'HEAD'),
      `ref: refs/heads/main${' '.repeat(5000)}\n`,
    );
    expectFallback(repo);
  });

  it('falls back for loose ref names git rejects (~, ^, :) and leading-dot segments', () => {
    for (const target of [
      'refs/heads/foo~1',
      'refs/heads/foo^2',
      'refs/heads/foo:bar',
      'refs/heads/.hidden',
    ]) {
      const repo = initCommittedRepo('main');
      const oid = runGit(repo, 'rev-parse', 'HEAD');
      const refPath = path.join(repo, '.git', target);
      fs.mkdirSync(path.dirname(refPath), { recursive: true });
      fs.writeFileSync(refPath, `${oid}\n`);
      fs.writeFileSync(path.join(repo, '.git', 'HEAD'), `ref: ${target}\n`);
      expect(oracleGitBranch(repo)).toBeUndefined();
      expectFallback(repo);
    }
  });

  it('falls back for padded or empty commondir, and for a symlinked commondir target', () => {
    for (const mode of ['leading', 'trailing', 'empty', 'symlink'] as const) {
      const { wt, gitDir } = linkedWorktree(`wt/${mode}`);
      // Without a store in the worktree gitdir, hasGitStoreSync forces the
      // fallback for an unrelated reason and the commondir guard never decides.
      fs.mkdirSync(path.join(gitDir, 'refs'), { recursive: true });
      fs.mkdirSync(path.join(gitDir, 'objects'), { recursive: true });
      const cdFile = path.join(gitDir, 'commondir');
      const raw = fs.readFileSync(cdFile, 'utf8').trim();
      if (mode === 'leading') fs.writeFileSync(cdFile, `  ${raw}\n`);
      else if (mode === 'trailing') fs.writeFileSync(cdFile, `${raw}  \n`);
      else if (mode === 'empty') fs.writeFileSync(cdFile, '\n');
      else {
        const link = path.join(makeTempDir('git-branch-fast-cdlink-'), 'store');
        fs.symlinkSync(path.resolve(gitDir, raw), link, 'dir');
        fs.writeFileSync(cdFile, `${link}\n`);
      }
      expectFallback(wt);
    }
  });

  it('falls back when the gitfile path carries a control character', () => {
    const { gitDir } = linkedWorktree('wt/ctrl');
    // The target must exist: a missing target falls back for another reason.
    const controlTarget = `${gitDir}\u0001tail`;
    fs.cpSync(gitDir, controlTarget, { recursive: true });
    const host = makeTempDir('git-branch-fast-ctrl-');
    fs.writeFileSync(path.join(host, '.git'), `gitdir: ${controlTarget}\n`);
    expectFallback(host);
  });

  it('falls back for a commonDir refs/<branch> collision in a linked worktree', () => {
    const { wt, gitDir } = linkedWorktree('release');
    const commonDir = path.resolve(
      gitDir,
      fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim(),
    );
    expect(commonDir).not.toBe(gitDir);
    fs.writeFileSync(
      path.join(commonDir, 'refs', 'release'),
      `${runGit(wt, 'rev-parse', 'HEAD')}\n`,
    );
    expectFallback(wt);
  });

  it('falls back for a CRLF header on a large sorted packed-refs', () => {
    const repo = initCommittedRepo('main');
    const oid = runGit(repo, 'rev-parse', 'HEAD');
    const lines: string[] = [];
    for (let i = 0; i < 2000; i++) {
      lines.push(`${oid} refs/heads/a${String(i).padStart(6, '0')}`);
    }
    lines.push(`${oid} refs/heads/main`);
    const body = `# pack-refs with: peeled fully-peeled sorted\r\n${lines.join('\n')}\n`;
    expect(Buffer.byteLength(body)).toBeGreaterThan(64 * 1024);
    fs.rmSync(path.join(repo, '.git', 'refs', 'heads', 'main'));
    fs.writeFileSync(path.join(repo, '.git', 'packed-refs'), body);
    expectFallback(repo);
  });
});
