/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_STALE_LOCK_AGE_MS,
  classifyGitIndexLockFailure,
  formatGitLockAge,
  formatSafeGitLockPath,
  formatWorktreeGitLockedMessage,
  inspectGitIndexLock,
  isGitArgvRelevant,
  isGitProcessLineRelevant,
  parseGitIndexLockErrorPath,
  parseLsofCwdOutput,
  resolvePosixProcessCwds,
} from './git-index-lock.js';

describe('parseGitIndexLockErrorPath', () => {
  it('parses POSIX single-quoted index.lock path', () => {
    const err =
      "error: Unable to create '/Users/alice/repo/.git/index.lock': File exists.\n" +
      '\nAnother git process seems to be running in this repository';
    expect(parseGitIndexLockErrorPath(err)).toBe(
      '/Users/alice/repo/.git/index.lock',
    );
  });

  it('parses Windows double-quoted index.lock path', () => {
    const err =
      'fatal: Unable to create "C:\\Users\\alice\\repo\\.git\\worktrees\\wt1\\index.lock": File exists.';
    expect(parseGitIndexLockErrorPath(err)).toBe(
      'C:\\Users\\alice\\repo\\.git\\worktrees\\wt1\\index.lock',
    );
  });

  it('ignores non-index lock files and unrelated git errors', () => {
    expect(
      parseGitIndexLockErrorPath(
        "error: Unable to create '/repo/.git/config.lock': File exists.",
      ),
    ).toBeNull();
    expect(
      parseGitIndexLockErrorPath(
        "error: Unable to create '/repo/.git/packed-refs.lock': File exists.",
      ),
    ).toBeNull();
    expect(
      parseGitIndexLockErrorPath('error: could not write index'),
    ).toBeNull();
  });
});

describe('formatSafeGitLockPath', () => {
  it('redacts host absolute prefixes while keeping repo-relative .git paths', () => {
    expect(formatSafeGitLockPath('/Users/alice/repo/.git/index.lock')).toBe(
      '.git/index.lock',
    );
    expect(
      formatSafeGitLockPath('/srv/work/.git/worktrees/feat-1/index.lock'),
    ).toBe('.git/worktrees/feat-1/index.lock');
    expect(
      formatSafeGitLockPath(
        'C:\\Users\\alice\\repo\\.git\\modules\\sub\\index.lock',
      ),
    ).toBe('.git/modules/sub/index.lock');
    expect(formatSafeGitLockPath('.git/index.lock')).toBe('.git/index.lock');
  });

  it('falls back to bare index.lock for traversal or non-.git paths', () => {
    expect(
      formatSafeGitLockPath('/Users/alice/.git/../secret/index.lock'),
    ).toBe('index.lock');
    expect(formatSafeGitLockPath('/custom/gitdir/index.lock')).toBe(
      'index.lock',
    );
  });
});

describe('formatGitLockAge and formatWorktreeGitLockedMessage', () => {
  it('formats lock ages compactly and clamps invalid/negative values', () => {
    expect(formatGitLockAge(-1000)).toBe('<1m');
    expect(formatGitLockAge(Number.NaN)).toBe('<1m');
    expect(formatGitLockAge(30_000)).toBe('<1m');
    expect(formatGitLockAge(12 * 60_000)).toBe('12m');
    expect(formatGitLockAge(45 * 3_600_000)).toBe('45h');
    expect(formatGitLockAge(72 * 3_600_000)).toBe('3d');
    expect(formatGitLockAge(5 * 3_600_000)).toBe('5h');
  });

  it('produces distinct actionable messages for live, stale, and bare-locator locks', () => {
    const live = formatWorktreeGitLockedMessage({
      lockPath: '.git/index.lock',
      stale: false,
      ageMs: 2_000,
    });
    expect(live).toContain('.git/index.lock');
    expect(live).toContain('Wait for it to finish');
    expect(live).not.toContain('remove the lock file');

    const stale = formatWorktreeGitLockedMessage({
      lockPath: '.git/worktrees/wt/index.lock',
      stale: true,
      ageMs: 4 * 3_600_000,
    });
    expect(stale).toContain('.git/worktrees/wt/index.lock');
    expect(stale).toContain('4h old');
    expect(stale).toContain('appears to be stale');
    expect(stale).toContain('Verify no git process or other tool is using it');
    expect(stale).toContain('remove the lock file');

    const bare = formatWorktreeGitLockedMessage({
      lockPath: 'index.lock',
      stale: true,
      ageMs: 2 * 3_600_000,
    });
    expect(bare).toContain('index.lock (see daemon log for full path)');
  });
});

describe('isGitProcessLineRelevant and isGitArgvRelevant', () => {
  const repoMain = path.join('/repo', 'main');
  const repoMainSub = path.join(repoMain, 'sub');
  const otherWorkspace = path.join('/other', 'workspace');
  const outer = '/outer';
  const outerNested = path.join(outer, 'nested-repo');
  const spacedRepo = path.join('/work', 'My Repo');
  const spacedRepoPrefix = path.join('/work', 'My');

  const realMap = new Map<string, string>([
    ['/repo/main', '/repo/main'],
    ['/repo/main/sub', '/repo/main/sub'],
    ['/other/workspace', '/other/workspace'],
    ['/outer', '/outer'],
    ['/outer/nested-repo', '/outer/nested-repo'],
    ['/work/My Repo', '/work/My Repo'],
    ['/work/My', '/work/My'],
    [repoMain, repoMain],
    [repoMainSub, repoMainSub],
    [otherWorkspace, otherWorkspace],
    [outer, outer],
    [outerNested, outerNested],
    [spacedRepo, spacedRepo],
    [spacedRepoPrefix, spacedRepoPrefix],
    ['C:\\work\\repo', 'C:\\work\\repo'],
    ['C:\\work\\repo\\sub', 'C:\\work\\repo\\sub'],
    ['C:\\other\\repo', 'C:\\other\\repo'],
  ]);
  const resolveReal = (p: string) => realMap.get(p) ?? null;

  it('ignores non-git processes even when arguments contain /git/ paths', () => {
    expect(
      isGitProcessLineRelevant(
        '1001 node /Users/alice/git/qwen-code/dist/cli.js serve',
        repoMain,
        resolveReal,
      ),
    ).toBe(false);
    expect(
      isGitProcessLineRelevant(
        '1002 /bin/zsh -c cd /Users/alice/git/qwen-code',
        repoMain,
        resolveReal,
      ),
    ).toBe(false);
    expect(
      isGitProcessLineRelevant(
        '1003 /Applications/iTerm.app/Contents/MacOS/iTerm2 /Users/alice/git',
        repoMain,
        resolveReal,
      ),
    ).toBe(false);
    expect(
      isGitProcessLineRelevant(
        '1004 /usr/local/bin/mytool --bin=/opt/bin/git status',
        repoMain,
        resolveReal,
      ),
    ).toBe(false);
  });

  it('ignores long-lived non-locking git daemons', () => {
    expect(
      isGitProcessLineRelevant(
        '2001 /usr/bin/git fsmonitor--daemon run --detach',
        repoMain,
        resolveReal,
      ),
    ).toBe(false);
    expect(
      isGitProcessLineRelevant(
        '2002 /usr/bin/git-fsmonitor--daemon run',
        repoMain,
        resolveReal,
      ),
    ).toBe(false);
    expect(
      isGitProcessLineRelevant(
        '2003 /usr/bin/git credential-osxkeychain get',
        repoMain,
        resolveReal,
      ),
    ).toBe(false);
    expect(
      isGitProcessLineRelevant(
        '2004 /usr/bin/git-credential-cache--daemon /tmp/sock',
        repoMain,
        resolveReal,
      ),
    ).toBe(false);
  });

  it('excludes git -C and cwd targeting another repo across POSIX and Windows', () => {
    expect(
      isGitProcessLineRelevant(
        '3001 /usr/bin/git -C /other/workspace status --porcelain=v2',
        '/repo/main',
        resolveReal,
      ),
    ).toBe(false);
    expect(
      isGitProcessLineRelevant(
        '3002 /Library/Developer/CommandLineTools/usr/bin/git -C /outer status',
        '/outer/nested-repo',
        resolveReal,
      ),
    ).toBe(false);
    expect(
      isGitProcessLineRelevant(
        '3003 /usr/bin/git commit -m init',
        repoMain,
        resolveReal,
        otherWorkspace,
      ),
    ).toBe(false);
    expect(
      isGitProcessLineRelevant(
        '3004 /usr/bin/git commit -m init',
        repoMain,
        resolveReal,
        repoMainSub,
      ),
    ).toBe(true);
    expect(
      isGitProcessLineRelevant(
        '3005 C:\\Program Files\\Git\\cmd\\git.exe -C C:\\other\\repo status',
        'C:\\work\\repo',
        resolveReal,
      ),
    ).toBe(false);
    expect(
      isGitProcessLineRelevant(
        '3006 C:\\Program Files\\Git\\cmd\\git.exe -C C:\\work\\repo status',
        'C:\\work\\repo',
        resolveReal,
      ),
    ).toBe(true);
  });

  it('recognizes spaced executable paths and space-split -C targets conservatively (R1-1)', () => {
    expect(
      isGitProcessLineRelevant(
        '4101 /Users/alice/My Tools/bin/git status',
        '/repo/main',
        resolveReal,
        '/repo/main',
      ),
    ).toBe(true);
    expect(
      isGitProcessLineRelevant(
        '4102 /Users/alice/My Tools/bin/git -C /other/workspace status',
        '/repo/main',
        resolveReal,
        '/repo/main',
        '/Users/alice/My Tools/bin/git',
      ),
    ).toBe(false);
    expect(
      isGitProcessLineRelevant(
        '4103 /usr/bin/git -C /work/My Repo status',
        '/work/My Repo',
        resolveReal,
        '/other/workspace',
      ),
    ).toBe(true);
    // Space-split -C where the prefix happens to exist as an unrelated dir fails closed via subcommand check.
    expect(
      isGitProcessLineRelevant(
        '4105 /usr/bin/git -C /outer Repo status',
        '/repo/main',
        resolveReal,
        '/other/workspace',
      ),
    ).toBe(true);
    // Exact comm mismatch fails closed.
    expect(
      isGitProcessLineRelevant(
        '4104 rewritten-argv0 -C /other/workspace status',
        '/repo/main',
        resolveReal,
        '/other/workspace',
        '/Users/alice/My Tools/git',
      ),
    ).toBe(true);
    // Exact NUL-separated argv handles spaces in both binary and -C cleanly.
    expect(
      isGitArgvRelevant(
        ['/Users/alice/My Tools/git', '-C', '/work/My Repo', 'status'],
        '/work/My Repo',
        resolveReal,
        '/other/workspace',
      ),
    ).toBe(true);
    expect(
      isGitArgvRelevant(
        ['/Users/alice/My Tools/git', '-C', '/other/workspace', 'status'],
        '/work/My Repo',
        resolveReal,
        '/work/My Repo',
      ),
    ).toBe(false);
  });

  it('treats same-repo git, unscoped git, relative -C, --git-dir, and git worktree conservatively as relevant', () => {
    expect(
      isGitProcessLineRelevant(
        '4001 /usr/bin/git -C /repo/main add -A',
        '/repo/main',
        resolveReal,
      ),
    ).toBe(true);
    expect(
      isGitProcessLineRelevant(
        '4002 /usr/bin/git -C /repo/main/sub commit -m hi',
        '/repo/main',
        resolveReal,
      ),
    ).toBe(true);
    expect(
      isGitProcessLineRelevant(
        '4003 /usr/bin/git commit -m hi',
        '/repo/main',
        resolveReal,
      ),
    ).toBe(true);
    expect(
      isGitProcessLineRelevant(
        '4004 /usr/bin/git -C ./sub status',
        '/repo/main',
        resolveReal,
      ),
    ).toBe(true);
    expect(
      isGitProcessLineRelevant(
        '4005 /usr/bin/git -C /other/workspace --git-dir=/repo/main/.git status',
        '/repo/main',
        resolveReal,
      ),
    ).toBe(true);
    expect(
      isGitProcessLineRelevant(
        '4006 /usr/bin/git -C /other/workspace worktree prune',
        '/repo/main',
        resolveReal,
      ),
    ).toBe(true);
    expect(
      isGitProcessLineRelevant(
        '4007 /usr/bin/git -C /unresolvable/path status',
        '/repo/main',
        resolveReal,
      ),
    ).toBe(true);
    expect(
      isGitProcessLineRelevant(
        '4008 /Applications/Xcode 16.app/Contents/Developer/usr/bin/git status',
        '/repo/main',
        resolveReal,
      ),
    ).toBe(true);
    expect(
      isGitProcessLineRelevant(
        '4009 /usr/bin/git -C /outer nested/repo status',
        '/repo/main',
        resolveReal,
      ),
    ).toBe(true);
  });
});

describe('resolvePosixProcessCwds partial lsof output (R1-10)', () => {
  it('retains surviving PID cwds when lsof exits non-zero because another PID exited', async () => {
    const partialError = Object.assign(new Error('Command failed'), {
      code: 1,
      stdout: 'p12345\nfcwd\nn/other/workspace\n',
      stderr: '',
    });
    const cwds = await resolvePosixProcessCwds(
      ['12345', '99999'],
      'darwin',
      () => Promise.reject(partialError),
    );
    expect(cwds.get('12345')).toBe('/other/workspace');
    expect(cwds.has('99999')).toBe(false);
    expect(
      parseLsofCwdOutput('p42\nfcwd\nn/repo/a\np43\nfcwd\nn/repo/b\n'),
    ).toEqual(
      new Map([
        ['42', '/repo/a'],
        ['43', '/repo/b'],
      ]),
    );
  });
});

describe('inspectGitIndexLock', () => {
  let tmpDir: string;
  let gitDir: string;
  let lockPath: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-git-lock-test-'));
    gitDir = path.join(tmpDir, '.git');
    await fs.mkdir(gitDir, { recursive: true });
    lockPath = path.join(gitDir, 'index.lock');
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('classifies a 0-byte aged lock with no handle and no live git process as stale and forwards repoTop', async () => {
    await fs.writeFile(lockPath, '');
    const nowMs = Date.now();
    const oldSec = (nowMs - DEFAULT_STALE_LOCK_AGE_MS - 60_000) / 1000;
    await fs.utimes(lockPath, oldSec, oldSec);
    const probeLiveGitProcess = vi.fn().mockResolvedValue('none');

    const result = await inspectGitIndexLock(lockPath, {
      repoTop: tmpDir,
      deps: {
        now: () => nowMs,
        probeOpenHandle: vi.fn().mockResolvedValue('none'),
        probeLiveGitProcess,
      },
    });
    expect(probeLiveGitProcess).toHaveBeenCalledExactlyOnceWith(tmpDir);
    expect(result).toMatchObject({
      lockPath: '.git/index.lock',
      absoluteLockPath: lockPath,
      stale: true,
    });
    expect(result!.ageMs).toBeGreaterThanOrEqual(DEFAULT_STALE_LOCK_AGE_MS);
  });

  it('classifies a fresh lock as live without spawning handle or process probes', async () => {
    await fs.writeFile(lockPath, '');
    const nowMs = Date.now();
    const probeOpenHandle = vi.fn().mockResolvedValue('none');
    const probeLiveGitProcess = vi.fn().mockResolvedValue('none');

    const result = await inspectGitIndexLock(lockPath, {
      repoTop: tmpDir,
      deps: { now: () => nowMs, probeOpenHandle, probeLiveGitProcess },
    });
    expect(result?.stale).toBe(false);
    expect(probeOpenHandle).not.toHaveBeenCalled();
    expect(probeLiveGitProcess).not.toHaveBeenCalled();
  });

  it('clamps future mtime to 0 and marks it non-stale', async () => {
    await fs.writeFile(lockPath, '');
    const nowMs = Date.now();
    const futureSec = (nowMs + 3_600_000) / 1000;
    await fs.utimes(lockPath, futureSec, futureSec);

    const result = await inspectGitIndexLock(lockPath, {
      repoTop: tmpDir,
      deps: {
        now: () => nowMs,
        probeOpenHandle: vi.fn().mockResolvedValue('none'),
        probeLiveGitProcess: vi.fn().mockResolvedValue('none'),
      },
    });
    expect(result).toMatchObject({ stale: false, ageMs: 0 });
  });

  it('marks a non-empty aged lock as non-stale', async () => {
    await fs.writeFile(lockPath, 'DIRC');
    const nowMs = Date.now();
    const oldSec = (nowMs - DEFAULT_STALE_LOCK_AGE_MS - 60_000) / 1000;
    await fs.utimes(lockPath, oldSec, oldSec);

    const result = await inspectGitIndexLock(lockPath, {
      repoTop: tmpDir,
      deps: {
        now: () => nowMs,
        probeOpenHandle: vi.fn().mockResolvedValue('none'),
        probeLiveGitProcess: vi.fn().mockResolvedValue('none'),
      },
    });
    expect(result?.stale).toBe(false);
  });

  it('marks a symlink aged lock as non-stale', async () => {
    const target = path.join(tmpDir, 'target');
    await fs.writeFile(target, '');
    await fs.symlink(target, lockPath);

    const result = await inspectGitIndexLock(lockPath, {
      repoTop: tmpDir,
      deps: {
        now: () => Date.now() + DEFAULT_STALE_LOCK_AGE_MS + 60_000,
        probeOpenHandle: vi.fn().mockResolvedValue('none'),
        probeLiveGitProcess: vi.fn().mockResolvedValue('none'),
      },
    });
    expect(result?.stale).toBe(false);
  });

  it('marks an aged 0-byte lock held by an open file descriptor as live and skips process probe', async () => {
    await fs.writeFile(lockPath, '');
    const nowMs = Date.now();
    const oldSec = (nowMs - DEFAULT_STALE_LOCK_AGE_MS - 60_000) / 1000;
    await fs.utimes(lockPath, oldSec, oldSec);
    const probeLiveGitProcess = vi.fn().mockResolvedValue('none');

    const result = await inspectGitIndexLock(lockPath, {
      repoTop: tmpDir,
      deps: {
        now: () => nowMs,
        probeOpenHandle: vi.fn().mockResolvedValue('held'),
        probeLiveGitProcess,
      },
    });
    expect(result?.stale).toBe(false);
    expect(probeLiveGitProcess).not.toHaveBeenCalled();
  });

  it('marks an aged 0-byte lock as live when a relevant git process is running or probe is unavailable', async () => {
    await fs.writeFile(lockPath, '');
    const nowMs = Date.now();
    const oldSec = (nowMs - DEFAULT_STALE_LOCK_AGE_MS - 60_000) / 1000;
    await fs.utimes(lockPath, oldSec, oldSec);

    const running = await inspectGitIndexLock(lockPath, {
      repoTop: tmpDir,
      deps: {
        now: () => nowMs,
        probeOpenHandle: vi.fn().mockResolvedValue('none'),
        probeLiveGitProcess: vi.fn().mockResolvedValue('running'),
      },
    });
    expect(running?.stale).toBe(false);

    const unavailable = await inspectGitIndexLock(lockPath, {
      repoTop: tmpDir,
      deps: {
        now: () => nowMs,
        probeOpenHandle: vi.fn().mockResolvedValue('none'),
        probeLiveGitProcess: vi.fn().mockResolvedValue('unavailable'),
      },
    });
    expect(unavailable?.stale).toBe(false);
  });

  it('still classifies as stale when lsof is unavailable but process probe confirms zero live git processes', async () => {
    await fs.writeFile(lockPath, '');
    const nowMs = Date.now();
    const oldSec = (nowMs - DEFAULT_STALE_LOCK_AGE_MS - 60_000) / 1000;
    await fs.utimes(lockPath, oldSec, oldSec);

    const result = await inspectGitIndexLock(lockPath, {
      repoTop: tmpDir,
      deps: {
        now: () => nowMs,
        probeOpenHandle: vi.fn().mockResolvedValue('unavailable'),
        probeLiveGitProcess: vi.fn().mockResolvedValue('none'),
      },
    });
    expect(result?.stale).toBe(true);
  });

  it('handles missing lock according to treatMissingAsTransientLive', async () => {
    expect(
      await inspectGitIndexLock(lockPath, {
        treatMissingAsTransientLive: false,
      }),
    ).toBeNull();
    expect(
      await inspectGitIndexLock(lockPath, {
        treatMissingAsTransientLive: true,
      }),
    ).toMatchObject({
      lockPath: '.git/index.lock',
      stale: false,
      ageMs: 0,
    });
  });

  it('classifyGitIndexLockFailure handles transient vanished lock and silent failure with/without disk lock', async () => {
    const transient = await classifyGitIndexLockFailure(
      tmpDir,
      `error: Unable to create '${lockPath}': File exists.`,
    );
    expect(transient).toMatchObject({
      lockPath: '.git/index.lock',
      stale: false,
      ageMs: 0,
    });

    expect(
      await classifyGitIndexLockFailure(tmpDir, 'git exited with code 1', {
        knownGitDir: gitDir,
      }),
    ).toBeNull();

    await fs.writeFile(lockPath, '');
    const silentLocked = await classifyGitIndexLockFailure(
      tmpDir,
      'git exited with code 1',
      {
        knownGitDir: gitDir,
        deps: {
          now: () => Date.now(),
          probeOpenHandle: vi.fn().mockResolvedValue('none'),
          probeLiveGitProcess: vi.fn().mockResolvedValue('none'),
        },
      },
    );
    expect(silentLocked).toMatchObject({
      lockPath: '.git/index.lock',
      stale: false,
    });
  });
});
