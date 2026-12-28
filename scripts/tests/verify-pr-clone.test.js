/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertCleanBareCache,
  buildSafeGitEnv,
  CACHE_DEPTH_META_NAME,
  clonePr,
  hasOwnershipMarker,
  isSafeRefName,
  main,
  materializeObjectsFromCache,
  maybeCompactCache,
  OWNERSHIP_MARKER_NAME,
  parseArgs,
  reapStaleStagingDirs,
  REPACK_PACK_THRESHOLD,
  swapIntoDestination,
  validateTargetPaths,
  withCacheLock,
} from '../verify-pr-clone.mjs';
import {
  hasHostileInfoExclude,
  hasPromisorCloneConfig,
  untrackedIgnoreSourceError,
} from '../verify-pr-prepare.mjs';

const CLONE_SCRIPT = fileURLToPath(
  new URL('../verify-pr-clone.mjs', import.meta.url),
);
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';
const IS_WIN = process.platform === 'win32';

const CLEAN_GIT_ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: NULL_DEVICE,
  GIT_AUTHOR_NAME: 'Test Author',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test Author',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

function cleanRun(command, args, opts = {}) {
  const { gitScope = 'local', ...spawnOpts } = opts;
  const env =
    command === 'git'
      ? buildSafeGitEnv(spawnOpts.env ?? CLEAN_GIT_ENV, gitScope)
      : (spawnOpts.env ?? CLEAN_GIT_ENV);
  return spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...spawnOpts,
    env,
  });
}

function git(cwd, args, extraEnv = {}) {
  return execFileSync(
    'git',
    [
      '-c',
      `core.hooksPath=${NULL_DEVICE}`,
      '-c',
      'core.fsmonitor=false',
      ...args,
    ],
    {
      cwd,
      env: { ...CLEAN_GIT_ENV, ...extraEnv },
      encoding: 'utf8',
    },
  ).trim();
}

function sha256(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

const tempRoots = [];

function makeTempRoot(prefix = 'verify-pr-clone-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

/**
 * Builds a real local bare remote repository with a base branch (`main`)
 * and a multi-commit PR (`refs/pull/<pr>/head`).
 */
function createRemoteFixture(
  root,
  { pr = 42, allowAnySha1 = true, prCommits = 2, mainCommits = 2 } = {},
) {
  const remoteDir = join(root, 'remote.git');
  const workDir = join(root, 'seed-work');
  mkdirSync(remoteDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });

  git(remoteDir, ['init', '-q', '--bare']);
  if (allowAnySha1) {
    git(remoteDir, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
  }

  git(workDir, ['init', '-q', '-b', 'main']);
  writeFileSync(join(workDir, 'README.md'), 'initial\n');
  mkdirSync(join(workDir, '.qwen'), { recursive: true });
  writeFileSync(join(workDir, '.qwen', 'marker.txt'), 'base-qwen\n');
  git(workDir, ['add', '.']);
  git(workDir, ['commit', '-q', '-m', 'root']);

  for (let i = 1; i < mainCommits; i += 1) {
    writeFileSync(join(workDir, 'README.md'), `base commit ${i}\n`);
    git(workDir, ['add', 'README.md']);
    git(workDir, ['commit', '-q', '-m', `base ${i}`]);
  }
  const baseOid = git(workDir, ['rev-parse', 'HEAD']);

  git(workDir, ['checkout', '-q', '-b', `pr-${pr}`]);
  for (let i = 1; i <= prCommits; i += 1) {
    writeFileSync(join(workDir, `feature-${i}.txt`), `commit ${i}\n`);
    git(workDir, ['add', `feature-${i}.txt`]);
    git(workDir, ['commit', '-q', '-m', `feat: step ${i}`]);
  }
  const headOid = git(workDir, ['rev-parse', 'HEAD']);

  git(workDir, ['remote', 'add', 'origin', remoteDir]);
  git(workDir, ['push', '-q', 'origin', 'main:refs/heads/main']);
  git(workDir, ['push', '-q', 'origin', `pr-${pr}:refs/pull/${pr}/head`]);

  return {
    remoteDir,
    remoteUrl: pathToFileURL(remoteDir).href,
    workDir,
    baseOid,
    headOid,
    pushNewPrCommit(filename, content, message) {
      writeFileSync(join(workDir, filename), content);
      git(workDir, ['add', filename]);
      git(workDir, ['commit', '-q', '-m', message]);
      const nextHead = git(workDir, ['rev-parse', 'HEAD']);
      git(workDir, [
        'push',
        '-q',
        '--force',
        'origin',
        `pr-${pr}:refs/pull/${pr}/head`,
      ]);
      return nextHead;
    },
  };
}

function writeFakeOwnershipMarker(dir) {
  mkdirSync(join(dir, '.git'), { recursive: true });
  writeFileSync(
    join(dir, '.git', OWNERSHIP_MARKER_NAME),
    `${JSON.stringify({ managedBy: 'verify-pr-clone', repo: 'a/b', pr: 1 })}\n`,
  );
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Restore permissions if a test locked a subdir to 0o111.
      try {
        chmodSync(dir, 0o700);
        for (const entry of readdirSync(dir)) {
          try {
            chmodSync(join(dir, entry), 0o700);
          } catch {
            // Best-effort cleanup.
          }
        }
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup.
      }
    }
  }
});

describe('verify-pr-clone parseArgs', () => {
  const validHead = 'a'.repeat(40);
  const validBase = 'b'.repeat(40);

  it('parses required and optional arguments with defaults', () => {
    const parsed = parseArgs(
      ['19073', '--repo', 'QwenLM/qwen-code', '--dest', '/tmp/pr19073-clone'],
      {},
    );
    expect(parsed.error).toBeUndefined();
    expect(parsed.pr).toBe(19073);
    expect(parsed.slug).toBe('QwenLM/qwen-code');
    expect(parsed.remoteUrl).toBe('https://github.com/QwenLM/qwen-code.git');
    expect(parsed.depth).toBe(50);
    expect(parsed.explicitDepth).toBe(false);
    expect(parsed.noCache).toBe(false);
    expect(parsed.force).toBe(false);
    expect(parsed.cache).toContain('QwenLM');
    expect(parsed.cache).toMatch(/qwen-code\.git$/);
  });

  it('honors QWEN_VERIFY_REPO_CACHE, HOME, --depth explicitness, and --no-cache', () => {
    const customHome = resolve('/tmp/custom-home');
    const fromHome = parseArgs(
      ['19073', '--repo=QwenLM/qwen-code', '--dest=/tmp/d', '--depth', '5'],
      { HOME: customHome },
    );
    expect(fromHome.cache).toBe(
      resolve(
        customHome,
        '.cache',
        'qwen-verify',
        'repo-cache',
        'QwenLM',
        'qwen-code.git',
      ),
    );
    expect(fromHome.depth).toBe(5);
    expect(fromHome.explicitDepth).toBe(true);

    const customCache = resolve('/tmp/custom-cache.git');
    const fromEnv = parseArgs(
      ['19073', '--repo=QwenLM/qwen-code', '--dest=/tmp/d'],
      { QWEN_VERIFY_REPO_CACHE: customCache },
    );
    expect(fromEnv.cache).toBe(customCache);

    const disabled = parseArgs(
      ['19073', '--repo', 'QwenLM/qwen-code', '--dest', '/tmp/d', '--no-cache'],
      { QWEN_VERIFY_REPO_CACHE: customCache },
    );
    expect(disabled.cache).toBeNull();
    expect(disabled.noCache).toBe(true);
  });

  it('rejects missing required flags, unpaired OIDs, and flag-consuming omissions', () => {
    expect(parseArgs(['--repo', 'a/b', '--dest', '/tmp/d']).error).toMatch(
      /PR number/,
    );
    expect(parseArgs(['12', '--dest', '/tmp/d']).error).toMatch(/--repo/);
    expect(
      parseArgs(['12', '--repo', '../evil', '--dest', '/tmp/d']).error,
    ).toMatch(/--repo/);
    expect(parseArgs(['12', '--repo', 'a/b']).error).toMatch(/--dest/);
    expect(
      parseArgs(['12', '--repo', 'a/b', '--dest', '--force']).error,
    ).toMatch(/--dest requires a value/);
    expect(
      parseArgs([
        '12',
        '--repo',
        'a/b',
        '--dest',
        '/tmp/d',
        '--head',
        validHead,
      ]).error,
    ).toMatch(/together/);
    expect(
      parseArgs([
        '12',
        '--repo',
        'a/b',
        '--dest',
        '/tmp/d',
        '--head',
        'not-a-sha',
        '--base',
        validBase,
      ]).error,
    ).toMatch(/40-character/);
    expect(
      parseArgs([
        '12',
        '--repo',
        'a/b',
        '--dest',
        '/tmp/d',
        '--remote-url',
        '--upload-pack=evil',
      ]).error,
    ).toMatch(/--remote-url/);
    expect(
      parseArgs(['12', '--repo', 'a/b', '--dest', '/tmp/d', '--depth', '-1'])
        .error,
    ).toMatch(/--depth/);
  });

  it('returns help=true on --help', () => {
    expect(parseArgs(['--help']).help).toBe(true);
    expect(parseArgs(['-h']).help).toBe(true);
  });
});

describe('verify-pr-clone path & cache safety', () => {
  it('refuses protected roots, tmpdir, home/cwd ancestors, both overlap directions, and unowned non-empty dests', () => {
    const root = makeTempRoot();
    const fsRoot = parse(root).root;
    const cwd = join(root, 'workspace', 'sub');
    mkdirSync(cwd, { recursive: true });
    const home = join(root, 'users', 'dev');
    mkdirSync(home, { recursive: true });
    const fakeTmpParent = join(root, 'var-folders', 'xx');
    const fakeTmp = join(fakeTmpParent, 'T');
    mkdirSync(fakeTmp, { recursive: true });

    expect(
      validateTargetPaths({
        dest: fsRoot,
        cache: null,
        force: true,
        cwd,
        home,
        tmp: fakeTmp,
      }),
    ).toMatch(/filesystem root/);
    expect(
      validateTargetPaths({
        dest: home,
        cache: null,
        force: true,
        cwd,
        home,
        tmp: fakeTmp,
      }),
    ).toMatch(/home directory or its ancestor/);
    expect(
      validateTargetPaths({
        dest: join(root, 'users'),
        cache: null,
        force: true,
        cwd,
        home,
        tmp: fakeTmp,
      }),
    ).toMatch(/home directory or its ancestor/);
    expect(
      validateTargetPaths({
        dest: fakeTmp,
        cache: null,
        force: true,
        cwd,
        home,
        tmp: fakeTmp,
      }),
    ).toMatch(/protected directory as --dest/);
    expect(
      validateTargetPaths({
        dest: fakeTmpParent,
        cache: null,
        force: true,
        cwd,
        home,
        tmp: fakeTmp,
      }),
    ).toMatch(/protected directory as --dest/);
    expect(
      validateTargetPaths({
        dest: join(root, 'ok-dest'),
        cache: fakeTmp,
        force: true,
        cwd,
        home,
        tmp: fakeTmp,
      }),
    ).toMatch(/protected directory as --cache/);
    expect(
      validateTargetPaths({
        dest: join(root, 'ok-dest'),
        cache: fakeTmpParent,
        force: true,
        cwd,
        home,
        tmp: fakeTmp,
      }),
    ).toMatch(/protected directory as --cache/);
    expect(
      validateTargetPaths({
        dest: join(root, 'workspace'),
        cache: null,
        force: true,
        cwd,
        home,
        tmp: fakeTmp,
      }),
    ).toMatch(/contains the current directory/);

    // Both overlap directions: dest inside cache AND cache inside dest.
    const cache = join(root, 'cache.git');
    expect(
      validateTargetPaths({
        dest: join(cache, 'nested'),
        cache,
        force: true,
        cwd,
        home,
        tmp: fakeTmp,
      }),
    ).toMatch(/must not overlap/);
    expect(
      validateTargetPaths({
        dest: join(root, 'holder'),
        cache: join(root, 'holder', 'cache.git'),
        force: true,
        cwd,
        home,
        tmp: fakeTmp,
      }),
    ).toMatch(/must not overlap/);

    expect(
      validateTargetPaths({
        dest: join(root, 'ok-dest'),
        cache: join(root, 'users'),
        force: true,
        cwd,
        home,
        tmp: fakeTmp,
      }),
    ).toMatch(/home directory or its ancestor as --cache/);
    expect(
      validateTargetPaths({
        dest: join(root, 'ok-dest'),
        cache: join(root, 'workspace'),
        force: true,
        cwd,
        home,
        tmp: fakeTmp,
      }),
    ).toMatch(/contains the current directory/);

    // Ownership marker check: unowned non-empty dest (including a checkout's
    // own .git dir) is refused even with --force; helper-marked dest is allowed.
    const checkoutGit = join(cwd, '.git');
    mkdirSync(checkoutGit, { recursive: true });
    writeFileSync(join(checkoutGit, 'HEAD'), 'ref: refs/heads/main\n');
    expect(
      validateTargetPaths({
        dest: checkoutGit,
        cache: null,
        force: true,
        cwd,
        home,
        tmp: fakeTmp,
      }),
    ).toMatch(/ownership marker/);

    const nonEmpty = join(root, 'non-empty');
    mkdirSync(nonEmpty, { recursive: true });
    writeFileSync(join(nonEmpty, 'keep.txt'), 'keep');
    expect(
      validateTargetPaths({
        dest: nonEmpty,
        cache: null,
        force: false,
        cwd,
        home,
        tmp: fakeTmp,
      }),
    ).toMatch(/--force/);
    expect(
      validateTargetPaths({
        dest: nonEmpty,
        cache: null,
        force: true,
        cwd,
        home,
        tmp: fakeTmp,
      }),
    ).toMatch(/ownership marker/);

    writeFakeOwnershipMarker(nonEmpty);
    expect(hasOwnershipMarker(nonEmpty)).toBe(true);
    expect(
      validateTargetPaths({
        dest: nonEmpty,
        cache: null,
        force: true,
        cwd,
        home,
        tmp: fakeTmp,
      }),
    ).toBeNull();
  });

  it.skipIf(IS_WIN)(
    'refuses symlink --dest, unreadable 0o111 --dest, and regular-file parent with exit code 3',
    () => {
      const root = makeTempRoot();
      const cwd = join(root, 'cwd');
      mkdirSync(cwd, { recursive: true });
      const home = join(root, 'home');
      mkdirSync(home, { recursive: true });

      const realTarget = join(root, 'real-target');
      mkdirSync(realTarget, { recursive: true });
      const linkDest = join(root, 'link-dest');
      symlinkSync(realTarget, linkDest);
      expect(
        validateTargetPaths({
          dest: linkDest,
          cache: null,
          force: true,
          cwd,
          home,
        }),
      ).toMatch(/symlink --dest/);

      const danglingLink = join(root, 'dangling-dest');
      symlinkSync(join(root, 'does-not-exist'), danglingLink);
      expect(
        validateTargetPaths({
          dest: danglingLink,
          cache: null,
          force: true,
          cwd,
          home,
        }),
      ).toMatch(/symlink --dest/);

      // Unreadable existing dest returns an error string instead of throwing.
      const lockedDest = join(root, 'locked-dest');
      mkdirSync(lockedDest, { recursive: true });
      chmodSync(lockedDest, 0o111);
      const lockedResult = clonePr(
        parseArgs([
          '1',
          '--repo',
          'QwenLM/qwen-code',
          '--dest',
          lockedDest,
          '--head',
          'a'.repeat(40),
          '--base',
          'b'.repeat(40),
          '--force',
          '--no-cache',
        ]),
        { cwd, home },
      );
      expect(lockedResult.ok).toBe(false);
      expect(lockedResult.code).toBe(3);

      // Regular file as parent of --dest must return { ok: false, code: 3 }, not throw.
      const fileParent = join(root, 'not-a-dir');
      writeFileSync(fileParent, 'file');
      const parentErr = clonePr(
        parseArgs([
          '1',
          '--repo',
          'QwenLM/qwen-code',
          '--dest',
          join(fileParent, 'child-dest'),
          '--head',
          'a'.repeat(40),
          '--base',
          'b'.repeat(40),
          '--no-cache',
        ]),
        { cwd, home },
      );
      expect(parentErr.ok).toBe(false);
      expect(parentErr.code).toBe(3);
    },
  );

  it('refuses promisor, alternates, non-bare, disallowed config, and symlink-poisoned caches', () => {
    const root = makeTempRoot();

    const nonBare = join(root, 'non-bare');
    mkdirSync(nonBare, { recursive: true });
    git(nonBare, ['init', '-q']);
    expect(() => assertCleanBareCache(nonBare)).toThrow(/not a clean bare/);

    const altCache = join(root, 'alt.git');
    mkdirSync(altCache, { recursive: true });
    git(altCache, ['init', '-q', '--bare']);
    mkdirSync(join(altCache, 'objects', 'info'), { recursive: true });
    writeFileSync(join(altCache, 'objects', 'info', 'alternates'), '/tmp\n');
    expect(() => assertCleanBareCache(altCache)).toThrow(/alternates/);

    const promisorPackCache = join(root, 'promisor-pack.git');
    mkdirSync(promisorPackCache, { recursive: true });
    git(promisorPackCache, ['init', '-q', '--bare']);
    writeFileSync(
      join(promisorPackCache, 'objects', 'pack', 'pack-deadbeef.promisor'),
      '',
    );
    expect(() => assertCleanBareCache(promisorPackCache)).toThrow(
      /promisor pack/,
    );

    const includeCache = join(root, 'include-promisor.git');
    mkdirSync(includeCache, { recursive: true });
    git(includeCache, ['init', '-q', '--bare']);
    const extraCfg = join(root, 'extra.gitconfig');
    writeFileSync(
      extraCfg,
      '[remote "origin"]\n  partialclonefilter = blob:none\n',
    );
    git(includeCache, ['config', 'include.path', extraCfg]);
    expect(() => assertCleanBareCache(includeCache)).toThrow(
      /partial\/promisor/,
    );

    for (const [key, value] of [
      ['core.sshCommand', '/tmp/pwn'],
      ['core.askPass', '/tmp/pwn'],
      ['http.extraHeader', 'Authorization: Bearer leaked'],
      ['remote.origin.uploadpack', '/tmp/pwn'],
      ['credential.helper', '!/tmp/pwn'],
      ['filter.evil.smudge', '/tmp/pwn'],
      ['include.path', join(root, 'nonexistent.gitconfig')],
    ]) {
      const poisonCache = join(
        root,
        `poison-${key.replace(/[^a-z0-9]/gi, '_')}.git`,
      );
      mkdirSync(poisonCache, { recursive: true });
      git(poisonCache, ['init', '-q', '--bare']);
      git(poisonCache, ['config', key, value]);
      expect(() => assertCleanBareCache(poisonCache)).toThrow(
        /disallowed git config/,
      );
    }

    // commondir / gitdir redirection must be refused fail-closed.
    const redirectTarget = join(root, 'redirect-target.git');
    mkdirSync(redirectTarget, { recursive: true });
    git(redirectTarget, ['init', '-q', '--bare']);
    for (const redirectFile of ['commondir', 'gitdir']) {
      const decoy = join(root, `redirect-${redirectFile}.git`);
      mkdirSync(decoy, { recursive: true });
      git(decoy, ['init', '-q', '--bare']);
      writeFileSync(join(decoy, redirectFile), `${redirectTarget}\n`);
      expect(() => assertCleanBareCache(decoy)).toThrow(
        new RegExp(`${redirectFile} redirection`),
      );
    }

    if (!IS_WIN) {
      const symlinkCache = join(root, 'symlink-obj.git');
      mkdirSync(symlinkCache, { recursive: true });
      git(symlinkCache, ['init', '-q', '--bare']);
      symlinkSync('/etc/hosts', join(symlinkCache, 'objects', 'escape'));
      expect(() => assertCleanBareCache(symlinkCache)).toThrow(/symlinks/);

      const symlinkCfgCache = join(root, 'symlink-cfg.git');
      mkdirSync(symlinkCfgCache, { recursive: true });
      git(symlinkCfgCache, ['init', '-q', '--bare']);
      rmSync(join(symlinkCfgCache, 'config'));
      symlinkSync('/etc/hosts', join(symlinkCfgCache, 'config'));
      expect(() => assertCleanBareCache(symlinkCfgCache)).toThrow(
        /refusing symlink in cache/,
      );

      const symlinkRefsCache = join(root, 'symlink-refs.git');
      mkdirSync(symlinkRefsCache, { recursive: true });
      git(symlinkRefsCache, ['init', '-q', '--bare']);
      symlinkSync('/etc/hosts', join(symlinkRefsCache, 'refs', 'escape'));
      expect(() => assertCleanBareCache(symlinkRefsCache)).toThrow(
        /symlinks under refs/,
      );

      const symlinkPackedRefs = join(root, 'symlink-packed-refs.git');
      mkdirSync(symlinkPackedRefs, { recursive: true });
      git(symlinkPackedRefs, ['init', '-q', '--bare']);
      symlinkSync('/etc/hosts', join(symlinkPackedRefs, 'packed-refs'));
      expect(() => assertCleanBareCache(symlinkPackedRefs)).toThrow(
        /refusing symlink in cache/,
      );
    }
  });
});

describe('verify-pr-clone withCacheLock & staging reaper', () => {
  it.skipIf(IS_WIN)(
    'refuses a symlinked lock file without reading or unlinking its target',
    () => {
      const root = makeTempRoot();
      const secretFile = join(root, 'secret.txt');
      writeFileSync(secretFile, 'do-not-touch');
      const lockPath = join(root, 'repo.git.lock');
      symlinkSync(secretFile, lockPath);

      expect(() =>
        withCacheLock(lockPath, () => 'should-not-run', { timeoutMs: 200 }),
      ).toThrow(/non-regular cache lock file/);
      expect(readFileSync(secretFile, 'utf8')).toBe('do-not-touch');
    },
  );

  it('holds lock visibly during fn, reclaims dead PIDs, preserves newer holder on token mismatch, and releases on error', () => {
    const root = makeTempRoot();
    const lockPath = join(root, 'repo.git.lock');
    writeFileSync(
      lockPath,
      `${JSON.stringify({ pid: 999_999, token: 'dead', at: Date.now() })}\n`,
    );

    const value = withCacheLock(
      lockPath,
      (touchLock) => {
        expect(existsSync(lockPath)).toBe(true);
        // Contender sees the live lock and times out while fn is active.
        expect(() =>
          withCacheLock(lockPath, () => 'contender', {
            isPidAlive: () => true,
            timeoutMs: 50,
            pollMs: 10,
          }),
        ).toThrow(/timed out waiting for cache lock/);
        const past = new Date(Date.now() - 60_000);
        utimesSync(lockPath, past, past);
        touchLock();
        expect(Date.now() - statSync(lockPath).mtimeMs).toBeLessThan(5_000);
        return 'acquired';
      },
      { isPidAlive: () => false, timeoutMs: 1_000 },
    );
    expect(value).toBe('acquired');
    expect(existsSync(lockPath)).toBe(false);

    // Token guard: if a lock was replaced by another holder mid-flight,
    // exiting the first holder must NOT unlink the replacement lock.
    const replacedContent = `${JSON.stringify({
      pid: process.pid,
      token: 'next-holder-token',
      at: Date.now(),
    })}\n`;
    withCacheLock(
      lockPath,
      () => {
        writeFileSync(lockPath, replacedContent);
      },
      { timeoutMs: 1_000 },
    );
    expect(existsSync(lockPath)).toBe(true);
    expect(readFileSync(lockPath, 'utf8')).toBe(replacedContent);
    rmSync(lockPath, { force: true });

    expect(() =>
      withCacheLock(
        lockPath,
        () => {
          throw new Error('boom');
        },
        { timeoutMs: 1_000 },
      ),
    ).toThrow('boom');
    expect(existsSync(lockPath)).toBe(false);
  });

  it('never steals an aged live-PID lock, but reclaims corrupt or PID-less stale locks', () => {
    const root = makeTempRoot();
    const past = new Date(Date.now() - 30 * 60 * 1000);

    // Live PID lock backdated well past staleMs must NOT be stolen.
    const agedLiveLock = join(root, 'aged-live.lock');
    writeFileSync(
      agedLiveLock,
      `${JSON.stringify({ pid: process.pid, token: 'live', at: past.getTime() })}\n`,
    );
    utimesSync(agedLiveLock, past, past);
    expect(() =>
      withCacheLock(agedLiveLock, () => 'never', {
        isPidAlive: () => true,
        staleMs: 1_000,
        timeoutMs: 60,
        pollMs: 15,
      }),
    ).toThrow(/timed out waiting for cache lock/);
    expect(existsSync(agedLiveLock)).toBe(true);

    // Corrupt lock older than 5s is reclaimed.
    const corruptLock = join(root, 'corrupt.lock');
    writeFileSync(corruptLock, '{not-json');
    utimesSync(corruptLock, past, past);
    expect(
      withCacheLock(corruptLock, () => 'recovered-corrupt', {
        timeoutMs: 1_000,
      }),
    ).toBe('recovered-corrupt');

    // Valid JSON lock missing a valid PID older than staleMs is reclaimed.
    const pidlessLock = join(root, 'pidless.lock');
    writeFileSync(pidlessLock, `${JSON.stringify({ token: 'orphan' })}\n`);
    utimesSync(pidlessLock, past, past);
    expect(
      withCacheLock(pidlessLock, () => 'recovered-pidless', {
        staleMs: 1_000,
        timeoutMs: 1_000,
      }),
    ).toBe('recovered-pidless');
  });

  it('exercises real defaultIsPidAlive against an exited child PID and current live PID', () => {
    const root = makeTempRoot();
    const lockPath = join(root, 'real-pid.lock');

    // Spawn a real short-lived child, wait for exit, and write its exited PID
    // without overriding isPidAlive so defaultIsPidAlive's ESRCH branch runs.
    const exited = spawnSync(process.execPath, ['-e', 'process.exit(0)'], {
      encoding: 'utf8',
    });
    expect(exited.status).toBe(0);
    expect(exited.pid).toBeGreaterThan(0);

    writeFileSync(
      lockPath,
      `${JSON.stringify({ pid: exited.pid, token: 'exited-child', at: Date.now() })}\n`,
    );
    const reclaimed = withCacheLock(lockPath, () => 'reclaimed-real-dead', {
      timeoutMs: 1_000,
    });
    expect(reclaimed).toBe('reclaimed-real-dead');
    expect(existsSync(lockPath)).toBe(false);
    expect(
      readdirSync(root).filter((entry) => entry.includes('.reclaim-')),
    ).toEqual([]);

    // Real current PID must be detected as live and cause timeout without override.
    writeFileSync(
      lockPath,
      `${JSON.stringify({ pid: process.pid, token: 'real-live', at: Date.now() })}\n`,
    );
    expect(() =>
      withCacheLock(lockPath, () => 'never', {
        timeoutMs: 50,
        pollMs: 10,
      }),
    ).toThrow(/timed out waiting for cache lock/);
  });

  it('reaps only stale dead/legacy staging directories while preserving live-PID dirs, fresh dirs, and backups', () => {
    const root = makeTempRoot();
    const exited = spawnSync(process.execPath, ['-e', 'process.exit(0)'], {
      encoding: 'utf8',
    });
    expect(exited.status).toBe(0);
    const deadPid = exited.pid;

    const staleLegacy = join(root, '.verify-pr-clone-oldorphan');
    const staleDeadPid = join(root, `.verify-pr-clone-${deadPid}-abc123`);
    const agedLiveStage = join(root, `.verify-pr-clone-${process.pid}-live1`);
    const agedLiveBackup = join(
      root,
      `.verify-pr-clone-old-${process.pid}-live2`,
    );
    const freshClone = join(root, '.verify-pr-clone-active');
    const keepDir = join(root, 'keep-me');
    for (const dir of [
      staleLegacy,
      staleDeadPid,
      agedLiveStage,
      agedLiveBackup,
      freshClone,
      keepDir,
    ]) {
      mkdirSync(dir);
    }
    const past = new Date(Date.now() - 30 * 60 * 1000);
    for (const dir of [
      staleLegacy,
      staleDeadPid,
      agedLiveStage,
      agedLiveBackup,
    ]) {
      utimesSync(dir, past, past);
    }

    const removed = reapStaleStagingDirs(
      root,
      ['.verify-pr-clone-', '.verify-pr-clone-old-'],
      10 * 60 * 1000,
    );
    expect(removed).toBe(2);
    expect(existsSync(staleLegacy)).toBe(false);
    expect(existsSync(staleDeadPid)).toBe(false);
    expect(existsSync(agedLiveStage)).toBe(true);
    expect(existsSync(agedLiveBackup)).toBe(true);
    expect(existsSync(freshClone)).toBe(true);
    expect(existsSync(keepDir)).toBe(true);
  });
});

describe('verify-pr-clone maybeCompactCache & swapIntoDestination', () => {
  it('runs git gc --auto --quiet only when pack count exceeds REPACK_PACK_THRESHOLD', () => {
    const root = makeTempRoot();
    const cacheDir = join(root, 'gc-cache.git');
    mkdirSync(join(cacheDir, 'objects', 'pack'), { recursive: true });
    const gcArgs = [];
    let gcStatus = 0;
    const spyRun = (_cmd, args) => {
      if (args.includes('gc')) gcArgs.push(args);
      return { status: gcStatus, stdout: '', stderr: gcStatus ? 'ENOSPC' : '' };
    };

    for (let i = 0; i < REPACK_PACK_THRESHOLD; i += 1) {
      writeFileSync(join(cacheDir, 'objects', 'pack', `pack-${i}.pack`), 'x');
    }
    expect(maybeCompactCache(cacheDir, spyRun)).toBe(false);
    expect(gcArgs).toHaveLength(0);

    writeFileSync(join(cacheDir, 'objects', 'pack', 'pack-extra.pack'), 'x');
    expect(maybeCompactCache(cacheDir, spyRun)).toBe(true);
    expect(gcArgs).toHaveLength(1);
    expect(gcArgs[0]).toContain('--auto');

    gcStatus = 128;
    expect(maybeCompactCache(cacheDir, spyRun)).toBe(false);
  });

  it('restores the existing destination when the second rename fails and refreshes backup mtime', () => {
    const root = makeTempRoot();
    const dest = join(root, 'existing-dest');
    const tmpDest = join(root, `.verify-pr-clone-${process.pid}-stage`);
    mkdirSync(dest, { recursive: true });
    writeFakeOwnershipMarker(dest);
    writeFileSync(join(dest, 'sentinel.txt'), 'original-dest');
    const oldTime = new Date(Date.now() - 30 * 60 * 1000);
    utimesSync(dest, oldTime, oldTime);
    mkdirSync(tmpDest, { recursive: true });
    writeFakeOwnershipMarker(tmpDest);
    writeFileSync(join(tmpDest, 'sentinel.txt'), 'new-dest');

    let renameCount = 0;
    let backupPathObserved = null;
    let backupAgeAtSwapMs = null;
    const failingSecondRename = (from, to) => {
      renameCount += 1;
      if (renameCount === 1) {
        backupPathObserved = to;
      }
      if (renameCount === 2) {
        backupAgeAtSwapMs = Date.now() - statSync(backupPathObserved).mtimeMs;
        throw Object.assign(new Error('simulated EIO'), { code: 'EIO' });
      }
      renameSync(from, to);
    };

    expect(() =>
      swapIntoDestination(tmpDest, dest, true, { rename: failingSecondRename }),
    ).toThrow(/simulated EIO/);
    expect(backupPathObserved).toContain(
      `.verify-pr-clone-old-${process.pid}-`,
    );
    expect(backupAgeAtSwapMs).toBeLessThan(5_000);
    expect(readFileSync(join(dest, 'sentinel.txt'), 'utf8')).toBe(
      'original-dest',
    );
    expect(
      readdirSync(root).filter((entry) =>
        entry.startsWith('.verify-pr-clone-old-'),
      ),
    ).toEqual([]);
  });
});

describe('verify-pr-clone end-to-end with real git repositories', () => {
  it('seeds cache, hits cache offline, fetches incrementally, cleans --force backup, isolates pack inodes, and passes prepare gates', () => {
    const root = makeTempRoot();
    const fixture = createRemoteFixture(root, { pr: 42, prCommits: 2 });
    const cacheDir = join(root, 'repo-cache', 'QwenLM', 'qwen-code.git');
    const dest1 = join(root, 'pr42-clone-1');

    const first = clonePr(
      parseArgs([
        '42',
        '--repo',
        'QwenLM/qwen-code',
        '--dest',
        dest1,
        '--head',
        fixture.headOid,
        '--base',
        fixture.baseOid,
        '--base-ref',
        'main',
        '--cache',
        cacheDir,
        '--remote-url',
        fixture.remoteUrl,
      ]),
      { run: cleanRun },
    );
    expect(first.ok).toBe(true);
    expect(first.source).toBe('cache-fetch');
    expect(lstatSync(join(dest1, '.git')).isDirectory()).toBe(true);
    expect(hasOwnershipMarker(dest1)).toBe(true);
    expect(git(dest1, ['rev-parse', 'HEAD'])).toBe(fixture.headOid);
    expect(git(dest1, ['status', '--porcelain'])).toBe('');
    expect(git(dest1, ['for-each-ref'])).toBe('');
    const prLog = git(dest1, [
      'log',
      '--oneline',
      `${fixture.baseOid}..${fixture.headOid}`,
    ]).split('\n');
    expect(prLog).toHaveLength(2);
    expect(readFileSync(join(dest1, 'feature-2.txt'), 'utf8')).toBe(
      'commit 2\n',
    );
    expect(hasPromisorCloneConfig(dest1)).toBe(false);
    expect(hasHostileInfoExclude(dest1)).toBe(false);
    expect(untrackedIgnoreSourceError(dest1)).toBeNull();

    // Pack the cache and add an external hardlink so the source pack itself
    // has nlink=2; the materialized pack must still be freshly emitted with
    // nlink=1 and a distinct inode.
    git(cacheDir, ['repack', '-a', '-d', '-q']);
    const cachePacks = readdirSync(join(cacheDir, 'objects', 'pack')).filter(
      (f) => f.endsWith('.pack'),
    );
    expect(cachePacks.length).toBeGreaterThanOrEqual(1);
    const cachePackPath = join(cacheDir, 'objects', 'pack', cachePacks[0]);
    linkSync(cachePackPath, join(root, 'external-cache-pack-link'));
    expect(statSync(cachePackPath).nlink).toBe(2);

    const destPacked = join(root, 'pr42-clone-packed');
    const packedRes = clonePr(
      parseArgs([
        '42',
        '--repo',
        'QwenLM/qwen-code',
        '--dest',
        destPacked,
        '--head',
        fixture.headOid,
        '--base',
        fixture.baseOid,
        '--cache',
        cacheDir,
        '--remote-url',
        pathToFileURL(join(root, 'does-not-exist.git')).href,
      ]),
      { run: cleanRun },
    );
    expect(packedRes.ok).toBe(true);
    expect(packedRes.source).toBe('cache-hit');
    expect(git(destPacked, ['rev-parse', 'HEAD'])).toBe(fixture.headOid);

    const destPacks = readdirSync(
      join(destPacked, '.git', 'objects', 'pack'),
    ).filter((f) => f.endsWith('.pack'));
    expect(destPacks).toHaveLength(1);
    const destPackPath = join(
      destPacked,
      '.git',
      'objects',
      'pack',
      destPacks[0],
    );
    expect(statSync(destPackPath).nlink).toBe(1);
    expect(statSync(destPackPath).ino).not.toBe(statSync(cachePackPath).ino);
    const cacheHashBefore = sha256(cachePackPath);
    chmodSync(destPackPath, 0o644);
    writeFileSync(destPackPath, 'corrupted-by-container');
    expect(sha256(cachePackPath)).toBe(cacheHashBefore);

    // Incremental fetch + --force replacement cleans up backup dir completely.
    const dest2 = join(root, 'pr42-clone-2');
    const second = clonePr(
      parseArgs([
        '42',
        '--repo',
        'QwenLM/qwen-code',
        '--dest',
        dest2,
        '--head',
        fixture.headOid,
        '--base',
        fixture.baseOid,
        '--cache',
        cacheDir,
        '--remote-url',
        pathToFileURL(join(root, 'does-not-exist.git')).href,
      ]),
      { run: cleanRun },
    );
    expect(second.ok).toBe(true);
    expect(second.source).toBe('cache-hit');

    const head2 = fixture.pushNewPrCommit(
      'feature-3.txt',
      'commit 3\n',
      'feat: step 3',
    );
    const third = clonePr(
      parseArgs([
        '42',
        '--repo',
        'QwenLM/qwen-code',
        '--dest',
        dest2,
        '--head',
        head2,
        '--base',
        fixture.baseOid,
        '--cache',
        cacheDir,
        '--remote-url',
        fixture.remoteUrl,
        '--force',
      ]),
      { run: cleanRun },
    );
    expect(third.ok).toBe(true);
    expect(third.source).toBe('cache-fetch');
    expect(git(dest2, ['rev-parse', 'HEAD'])).toBe(head2);
    expect(readFileSync(join(dest2, 'feature-3.txt'), 'utf8')).toBe(
      'commit 3\n',
    );
    expect(
      readdirSync(root).filter((entry) =>
        entry.startsWith('.verify-pr-clone-old-'),
      ),
    ).toEqual([]);
  });

  it('scrubs ambient GIT_DIR and siblings so a decoy checkout is never modified', () => {
    const root = makeTempRoot();
    const fixture = createRemoteFixture(root, { pr: 44, prCommits: 1 });
    const decoy = join(root, 'decoy-repo');
    mkdirSync(decoy, { recursive: true });
    git(decoy, ['init', '-q', '-b', 'main']);
    writeFileSync(join(decoy, 'decoy.txt'), 'decoy-content\n');
    git(decoy, ['add', 'decoy.txt']);
    git(decoy, ['commit', '-q', '-m', 'decoy']);
    const decoyHeadBefore = git(decoy, ['rev-parse', 'HEAD']);

    const cacheDir = join(root, 'decoy-cache.git');
    const dest = join(root, 'decoy-dest');
    const runResult = spawnSync(
      process.execPath,
      [
        CLONE_SCRIPT,
        '44',
        '--repo',
        'QwenLM/qwen-code',
        '--dest',
        dest,
        '--head',
        fixture.headOid,
        '--base',
        fixture.baseOid,
        '--cache',
        cacheDir,
        '--remote-url',
        fixture.remoteUrl,
      ],
      {
        encoding: 'utf8',
        env: {
          ...CLEAN_GIT_ENV,
          GIT_DIR: join(decoy, '.git'),
          GIT_WORK_TREE: decoy,
        },
      },
    );
    expect(runResult.status, runResult.stderr).toBe(0);
    expect(git(decoy, ['rev-parse', 'HEAD'])).toBe(decoyHeadBefore);
    expect(readFileSync(join(decoy, 'decoy.txt'), 'utf8')).toBe(
      'decoy-content\n',
    );
    expect(existsSync(join(dest, '.git', 'HEAD'))).toBe(true);
    expect(git(dest, ['rev-parse', 'HEAD'])).toBe(fixture.headOid);
  });

  it.skipIf(IS_WIN)(
    'materializes cleanly across different filesystems without EXDEV',
    () => {
      const shmDir = '/dev/shm';
      if (!existsSync(shmDir)) return;
      const root = makeTempRoot();
      if (statSync(shmDir).dev === statSync(root).dev) return;

      const shmRoot = mkdtempSync(join(shmDir, 'verify-pr-clone-xdev-'));
      tempRoots.push(shmRoot);
      const fixture = createRemoteFixture(root, { pr: 45, prCommits: 2 });
      const cacheOnShm = join(shmRoot, 'cache.git');
      const destOnTmp = join(root, 'dest-on-tmp');

      const res = clonePr(
        parseArgs([
          '45',
          '--repo',
          'QwenLM/qwen-code',
          '--dest',
          destOnTmp,
          '--head',
          fixture.headOid,
          '--base',
          fixture.baseOid,
          '--cache',
          cacheOnShm,
          '--remote-url',
          fixture.remoteUrl,
        ]),
        { run: cleanRun },
      );
      expect(res.ok, res.error).toBe(true);
      expect(git(destOnTmp, ['rev-parse', 'HEAD'])).toBe(fixture.headOid);
      const packs = readdirSync(
        join(destOnTmp, '.git', 'objects', 'pack'),
      ).filter((f) => f.endsWith('.pack'));
      expect(packs).toHaveLength(1);
      expect(
        statSync(join(destOnTmp, '.git', 'objects', 'pack', packs[0])).nlink,
      ).toBe(1);
    },
  );

  it('auto-deepens stale PRs past DEFAULT_DEPTH so merge-base remains reachable', () => {
    const root = makeTempRoot();
    const remoteDir = join(root, 'stale-remote.git');
    const workDir = join(root, 'stale-work');
    mkdirSync(remoteDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    git(remoteDir, ['init', '-q', '--bare']);
    git(remoteDir, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);

    git(workDir, ['init', '-q', '-b', 'main']);
    writeFileSync(join(workDir, 'root.txt'), 'root\n');
    git(workDir, ['add', 'root.txt']);
    git(workDir, ['commit', '-q', '-m', 'fork point']);
    const forkPoint = git(workDir, ['rev-parse', 'HEAD']);

    // 55 commits on main after fork point
    for (let i = 1; i <= 55; i += 1) {
      writeFileSync(join(workDir, 'main.txt'), `main ${i}\n`);
      git(workDir, ['add', 'main.txt']);
      git(workDir, ['commit', '-q', '-m', `main ${i}`]);
    }
    const baseOid = git(workDir, ['rev-parse', 'HEAD']);

    // 55 commits on PR branch after fork point
    git(workDir, ['checkout', '-q', '-b', 'stale-pr', forkPoint]);
    for (let i = 1; i <= 55; i += 1) {
      writeFileSync(join(workDir, 'branch.txt'), `branch ${i}\n`);
      git(workDir, ['add', 'branch.txt']);
      git(workDir, ['commit', '-q', '-m', `branch ${i}`]);
    }
    const headOid = git(workDir, ['rev-parse', 'HEAD']);

    git(workDir, ['remote', 'add', 'origin', remoteDir]);
    git(workDir, ['push', '-q', 'origin', 'main:refs/heads/main']);
    git(workDir, ['push', '-q', 'origin', 'stale-pr:refs/pull/200/head']);

    const dest = join(root, 'stale-dest');
    const cacheDir = join(root, 'stale-cache.git');
    const res = clonePr(
      parseArgs([
        '200',
        '--repo',
        'QwenLM/qwen-code',
        '--dest',
        dest,
        '--head',
        headOid,
        '--base',
        baseOid,
        '--cache',
        cacheDir,
        '--remote-url',
        pathToFileURL(remoteDir).href,
      ]),
      { run: cleanRun },
    );
    expect(res.ok, res.error).toBe(true);
    expect(git(dest, ['merge-base', baseOid, headOid])).toBe(forkPoint);
    expect(git(dest, ['rev-list', '--count', `${baseOid}..${headOid}`])).toBe(
      '55',
    );
  });

  it('fails closed when auto-deepen/unshallow fails to reach merge-base and recovers when unshallow succeeds', () => {
    const root = makeTempRoot();
    const remoteDir = join(root, 'deepen-fail-remote.git');
    mkdirSync(remoteDir, { recursive: true });
    git(remoteDir, ['init', '-q', '--bare']);
    git(remoteDir, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);

    // Build a 1+55+55 diverged repo rapidly via git fast-import.
    const lines = [];
    let mark = 1;
    const addCommit = (ref, fromMark, msg, file, content) => {
      const m = mark;
      mark += 1;
      lines.push(`commit ${ref}`);
      lines.push(`mark :${m}`);
      lines.push(`committer Test <test@example.com> ${1700000000 + m} +0000`);
      lines.push(`data ${Buffer.byteLength(msg)}\n${msg}`);
      if (fromMark) lines.push(`from :${fromMark}`);
      lines.push(`M 100644 inline ${file}`);
      lines.push(`data ${Buffer.byteLength(content)}\n${content}`);
      return m;
    };
    const forkMark = addCommit('refs/heads/main', null, 'fork', 'r.txt', '0\n');
    let mainMark = forkMark;
    for (let i = 1; i <= 55; i += 1) {
      mainMark = addCommit(
        'refs/heads/main',
        mainMark,
        `m${i}`,
        'm.txt',
        `${i}\n`,
      );
    }
    let prMark = forkMark;
    for (let i = 1; i <= 55; i += 1) {
      prMark = addCommit(
        'refs/pull/201/head',
        prMark,
        `p${i}`,
        'p.txt',
        `${i}\n`,
      );
    }
    lines.push('done\n');
    const fi = spawnSync('git', ['-C', remoteDir, 'fast-import', '--quiet'], {
      input: lines.join('\n'),
      env: CLEAN_GIT_ENV,
      encoding: 'utf8',
    });
    expect(fi.status, fi.stderr).toBe(0);
    const baseOid = git(remoteDir, ['rev-parse', 'refs/heads/main']);
    const headOid = git(remoteDir, ['rev-parse', 'refs/pull/201/head']);
    const remoteUrl = pathToFileURL(remoteDir).href;

    // 1. Both --deepen and --unshallow fail -> must fail closed (exit 3), not return ok:true.
    const failCache = join(root, 'fail-deepen-cache.git');
    const failDest = join(root, 'fail-deepen-dest');
    const failRes = clonePr(
      parseArgs([
        '201',
        '--repo',
        'QwenLM/qwen-code',
        '--dest',
        failDest,
        '--head',
        headOid,
        '--base',
        baseOid,
        '--cache',
        failCache,
        '--remote-url',
        remoteUrl,
      ]),
      {
        run(command, args, opts) {
          if (
            command === 'git' &&
            args.includes('fetch') &&
            (args.some((a) => a.startsWith('--deepen=')) ||
              args.includes('--unshallow'))
          ) {
            return { status: 128, stdout: '', stderr: 'fatal: network reset' };
          }
          return cleanRun(command, args, opts);
        },
      },
    );
    expect(failRes.ok).toBe(false);
    expect(failRes.code).toBe(3);
    expect(failRes.error).toMatch(/failed to deepen.*network reset/);

    // 2. --deepen fails but fallback --unshallow succeeds -> clone succeeds with reachable merge-base.
    const recoverCache = join(root, 'recover-unshallow-cache.git');
    const recoverDest = join(root, 'recover-unshallow-dest');
    const recoverRes = clonePr(
      parseArgs([
        '201',
        '--repo',
        'QwenLM/qwen-code',
        '--dest',
        recoverDest,
        '--head',
        headOid,
        '--base',
        baseOid,
        '--cache',
        recoverCache,
        '--remote-url',
        remoteUrl,
      ]),
      {
        run(command, args, opts) {
          if (
            command === 'git' &&
            args.includes('fetch') &&
            args.some((a) => a.startsWith('--deepen='))
          ) {
            return {
              status: 128,
              stdout: '',
              stderr: 'fatal: deepen rejected',
            };
          }
          return cleanRun(command, args, opts);
        },
      },
    );
    expect(recoverRes.ok, recoverRes.error).toBe(true);
    expect(
      git(recoverDest, ['rev-list', '--count', `${baseOid}..${headOid}`]),
    ).toBe('55');
  });

  it('records deepened cache depth after --deepen=200 so a subsequent --depth 200 run is an offline cache-hit', () => {
    const root = makeTempRoot();
    const remoteDir = join(root, 'deep-history-remote.git');
    mkdirSync(remoteDir, { recursive: true });
    git(remoteDir, ['init', '-q', '--bare']);
    git(remoteDir, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);

    // Build 220 pre-fork commits + 55 main commits + 55 PR commits (275 total depth)
    // so --depth=50 + --deepen=200 (250) finds the fork point while remaining shallow.
    const lines = [];
    let mark = 1;
    const addCommit = (ref, fromMark, msg, file, content) => {
      const m = mark;
      mark += 1;
      lines.push(`commit ${ref}`);
      lines.push(`mark :${m}`);
      lines.push(`committer Test <test@example.com> ${1700000000 + m} +0000`);
      lines.push(`data ${Buffer.byteLength(msg)}\n${msg}`);
      if (fromMark) lines.push(`from :${fromMark}`);
      lines.push(`M 100644 inline ${file}`);
      lines.push(`data ${Buffer.byteLength(content)}\n${content}`);
      return m;
    };
    let cur = null;
    for (let i = 1; i <= 220; i += 1) {
      cur = addCommit('refs/heads/main', cur, `pre${i}`, 'pre.txt', `${i}\n`);
    }
    const forkMark = cur;
    let mainMark = forkMark;
    for (let i = 1; i <= 55; i += 1) {
      mainMark = addCommit(
        'refs/heads/main',
        mainMark,
        `m${i}`,
        'm.txt',
        `${i}\n`,
      );
    }
    let prMark = forkMark;
    for (let i = 1; i <= 55; i += 1) {
      prMark = addCommit(
        'refs/pull/202/head',
        prMark,
        `p${i}`,
        'p.txt',
        `${i}\n`,
      );
    }
    lines.push('done\n');
    const fi = spawnSync('git', ['-C', remoteDir, 'fast-import', '--quiet'], {
      input: lines.join('\n'),
      env: CLEAN_GIT_ENV,
      encoding: 'utf8',
    });
    expect(fi.status, fi.stderr).toBe(0);

    const baseOid = git(remoteDir, ['rev-parse', 'refs/heads/main']);
    const headOid = git(remoteDir, ['rev-parse', 'refs/pull/202/head']);
    const cacheDir = join(root, 'deep-history-cache.git');
    const dest1 = join(root, 'deep-dest-1');
    const dest2 = join(root, 'deep-dest-2');

    // First default-depth run triggers --deepen=200, stays shallow, records depth 250.
    const r1 = clonePr(
      parseArgs([
        '202',
        '--repo',
        'QwenLM/qwen-code',
        '--dest',
        dest1,
        '--head',
        headOid,
        '--base',
        baseOid,
        '--cache',
        cacheDir,
        '--remote-url',
        pathToFileURL(remoteDir).href,
      ]),
      { run: cleanRun },
    );
    expect(r1.ok, r1.error).toBe(true);
    expect(existsSync(join(cacheDir, 'shallow'))).toBe(true);
    expect(
      readFileSync(join(cacheDir, CACHE_DEPTH_META_NAME), 'utf8').trim(),
    ).toBe('250');

    // Subsequent --depth 200 run against an offline URL must succeed as cache-hit.
    const r2 = clonePr(
      parseArgs([
        '202',
        '--repo',
        'QwenLM/qwen-code',
        '--dest',
        dest2,
        '--head',
        headOid,
        '--base',
        baseOid,
        '--depth',
        '200',
        '--cache',
        cacheDir,
        '--remote-url',
        pathToFileURL(join(root, 'offline.git')).href,
      ]),
      { run: cleanRun },
    );
    expect(r2.ok, r2.error).toBe(true);
    expect(r2.source).toBe('cache-hit');
    expect(git(dest2, ['rev-parse', 'HEAD'])).toBe(headOid);
  });

  it('exercises the named-ref fallback deterministically when raw-OID fetch is rejected and fails closed on head drift', () => {
    const root = makeTempRoot();
    const fixture = createRemoteFixture(root, { pr: 77, prCommits: 1 });
    const cacheDir = join(root, 'cache-named.git');
    const dest = join(root, 'pr77-clone');
    const recordedFetches = [];

    const rejectRawOidRun = (command, args, opts) => {
      if (command === 'git' && args.includes('fetch')) {
        recordedFetches.push(args);
        if (args.includes(`+${fixture.headOid}:refs/verify/head`)) {
          return {
            status: 128,
            stdout: '',
            stderr: 'fatal: remote error: upload-pack: not our ref',
          };
        }
      }
      return cleanRun(command, args, opts);
    };

    const ok = clonePr(
      parseArgs([
        '77',
        '--repo',
        'QwenLM/qwen-code',
        '--dest',
        dest,
        '--head',
        fixture.headOid,
        '--base',
        fixture.baseOid,
        '--base-ref',
        'main',
        '--cache',
        cacheDir,
        '--remote-url',
        fixture.remoteUrl,
      ]),
      { run: rejectRawOidRun },
    );
    expect(ok.ok, ok.error).toBe(true);
    expect(recordedFetches).toHaveLength(2);
    expect(recordedFetches[1]).toContain('+refs/pull/77/head:refs/verify/head');
    expect(git(dest, ['rev-parse', 'HEAD'])).toBe(fixture.headOid);

    // Nonexistent expected head must fail closed, leaving existing dest intact.
    writeFileSync(join(dest, 'sentinel.txt'), 'preserve-me');
    const drifted = clonePr(
      parseArgs([
        '77',
        '--repo',
        'QwenLM/qwen-code',
        '--dest',
        dest,
        '--head',
        'f'.repeat(40),
        '--base',
        fixture.baseOid,
        '--base-ref',
        'main',
        '--cache',
        cacheDir,
        '--remote-url',
        fixture.remoteUrl,
        '--force',
      ]),
      { run: cleanRun },
    );
    expect(drifted.ok).toBe(false);
    expect(drifted.code).toBe(3);
    expect(drifted.error).toMatch(/missing head/);
    expect(readFileSync(join(dest, 'sentinel.txt'), 'utf8')).toBe(
      'preserve-me',
    );
    expect(
      readdirSync(root).filter((entry) =>
        entry.startsWith('.verify-pr-clone-'),
      ),
    ).toEqual([]);
  });

  it('validates ref names without control characters or lock suffixes', () => {
    expect(isSafeRefName('main')).toBe(true);
    expect(isSafeRefName('release/v1.0-rc1')).toBe(true);
    expect(isSafeRefName('')).toBe(false);
    expect(isSafeRefName('-bad')).toBe(false);
    expect(isSafeRefName('bad\x00name')).toBe(false);
    expect(isSafeRefName('bad\x1fname')).toBe(false);
    expect(isSafeRefName('bad\x7fname')).toBe(false);
    expect(isSafeRefName('bad.lock')).toBe(false);
    expect(isSafeRefName('a.lock/b')).toBe(false);
    expect(isSafeRefName('trailing.')).toBe(false);
    expect(isSafeRefName('a..b')).toBe(false);
    expect(isSafeRefName('a@{0}')).toBe(false);
  });

  it('materializes only the target PR closure and filters unrelated shallow boundaries', () => {
    const root = makeTempRoot();
    const remoteDir = join(root, 'multi-pr-remote.git');
    const workDir = join(root, 'multi-pr-work');
    mkdirSync(remoteDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    git(remoteDir, ['init', '-q', '--bare']);
    git(remoteDir, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);

    git(workDir, ['init', '-q', '-b', 'main']);
    for (let i = 1; i <= 4; i += 1) {
      writeFileSync(join(workDir, `base-${i}.txt`), `base ${i}\n`);
      git(workDir, ['add', `base-${i}.txt`]);
      git(workDir, ['commit', '-q', '-m', `base ${i}`]);
    }
    const baseOid = git(workDir, ['rev-parse', 'HEAD']);

    git(workDir, ['checkout', '-q', '-b', 'pr-a', baseOid]);
    writeFileSync(join(workDir, 'pr-a.bin'), Buffer.alloc(64 * 1024, 0x41));
    git(workDir, ['add', 'pr-a.bin']);
    git(workDir, ['commit', '-q', '-m', 'pr a commit']);
    const headA = git(workDir, ['rev-parse', 'HEAD']);
    const blobA = git(workDir, ['rev-parse', `${headA}:pr-a.bin`]);

    git(workDir, ['checkout', '-q', '--orphan', 'pr-b']);
    git(workDir, ['rm', '-rf', '-q', '.']);
    for (let i = 1; i <= 3; i += 1) {
      writeFileSync(
        join(workDir, `pr-b-${i}.bin`),
        Buffer.alloc(32 * 1024, 0x42 + i),
      );
      git(workDir, ['add', `pr-b-${i}.bin`]);
      git(workDir, ['commit', '-q', '-m', `pr b commit ${i}`]);
    }
    const headB = git(workDir, ['rev-parse', 'HEAD']);
    const baseB = git(workDir, ['rev-parse', 'HEAD~1']);
    const blobB = git(workDir, ['rev-parse', `${headB}:pr-b-3.bin`]);

    git(workDir, ['remote', 'add', 'origin', remoteDir]);
    git(workDir, ['push', '-q', 'origin', 'main:refs/heads/main']);
    git(workDir, ['push', '-q', 'origin', 'pr-a:refs/pull/101/head']);
    git(workDir, ['push', '-q', 'origin', 'pr-b:refs/pull/102/head']);

    const cacheDir = join(root, 'shared-cache.git');
    const destA1 = join(root, 'dest-a1');
    const destB = join(root, 'dest-b');
    const destA2 = join(root, 'dest-a2');
    const remoteUrl = pathToFileURL(remoteDir).href;

    expect(
      clonePr(
        parseArgs([
          '101',
          '--repo',
          'QwenLM/qwen-code',
          '--dest',
          destA1,
          '--head',
          headA,
          '--base',
          baseOid,
          '--depth',
          '2',
          '--cache',
          cacheDir,
          '--remote-url',
          remoteUrl,
        ]),
        { run: cleanRun },
      ).ok,
    ).toBe(true);
    expect(
      clonePr(
        parseArgs([
          '102',
          '--repo',
          'QwenLM/qwen-code',
          '--dest',
          destB,
          '--head',
          headB,
          '--base',
          baseB,
          '--depth',
          '2',
          '--cache',
          cacheDir,
          '--remote-url',
          remoteUrl,
        ]),
        { run: cleanRun },
      ).ok,
    ).toBe(true);

    const cacheShallowLines = readFileSync(join(cacheDir, 'shallow'), 'utf8')
      .trim()
      .split('\n');
    expect(cacheShallowLines.length).toBeGreaterThanOrEqual(2);

    const resA2 = clonePr(
      parseArgs([
        '101',
        '--repo',
        'QwenLM/qwen-code',
        '--dest',
        destA2,
        '--head',
        headA,
        '--base',
        baseOid,
        '--depth',
        '2',
        '--cache',
        cacheDir,
        '--remote-url',
        pathToFileURL(join(root, 'offline.git')).href,
      ]),
      { run: cleanRun },
    );
    expect(resA2.ok, resA2.error).toBe(true);
    expect(resA2.source).toBe('cache-hit');
    expect(
      cleanRun('git', ['-C', destA2, 'cat-file', '-e', blobA]).status,
    ).toBe(0);
    expect(
      cleanRun('git', ['-C', destA2, 'cat-file', '-e', blobB]).status,
    ).not.toBe(0);

    const destAShallow = readFileSync(join(destA2, '.git', 'shallow'), 'utf8')
      .trim()
      .split('\n');
    expect(destAShallow.length).toBeLessThan(cacheShallowLines.length);
    for (const oid of destAShallow) {
      expect(
        cleanRun('git', ['-C', destA2, 'cat-file', '-e', `${oid}^{commit}`])
          .status,
      ).toBe(0);
    }
    expect(
      cleanRun('git', ['-C', destA2, 'fsck', '--connectivity-only']).status,
    ).toBe(0);
  });

  it('rejects symlinked or malformed cache shallow files fail-closed before invoking git', () => {
    const root = makeTempRoot();
    const fixture = createRemoteFixture(root, { pr: 73, prCommits: 1 });
    const cacheDir = join(root, 'bad-shallow-cache.git');
    const warmup = join(root, 'warmup');
    expect(
      clonePr(
        parseArgs([
          '73',
          '--repo',
          'QwenLM/qwen-code',
          '--dest',
          warmup,
          '--head',
          fixture.headOid,
          '--base',
          fixture.baseOid,
          '--cache',
          cacheDir,
          '--remote-url',
          fixture.remoteUrl,
        ]),
        { run: cleanRun },
      ).ok,
    ).toBe(true);

    const shallowPath = join(cacheDir, 'shallow');
    if (!IS_WIN) {
      const tmpDest = join(root, 'bad-shallow-dest');
      mkdirSync(tmpDest, { recursive: true });
      git(tmpDest, ['init', '-q']);
      rmSync(shallowPath, { force: true });
      symlinkSync('/etc/hosts', shallowPath);
      expect(() =>
        materializeObjectsFromCache(
          cacheDir,
          tmpDest,
          { head: fixture.headOid, base: fixture.baseOid },
          cleanRun,
        ),
      ).toThrow(/non-regular shallow file/);
    }

    rmSync(shallowPath, { force: true });
    writeFileSync(shallowPath, 'not-a-valid-oid\n');
    const tmpDest2 = join(root, 'bad-shallow-dest-2');
    mkdirSync(tmpDest2, { recursive: true });
    git(tmpDest2, ['init', '-q']);
    expect(() =>
      materializeObjectsFromCache(
        cacheDir,
        tmpDest2,
        { head: fixture.headOid, base: fixture.baseOid },
        cleanRun,
      ),
    ).toThrow(/invalid OID/);
  });

  it('handles equal head and base OIDs with a single refspec', () => {
    const root = makeTempRoot();
    const fixture = createRemoteFixture(root, { pr: 61, prCommits: 0 });
    expect(fixture.headOid).toBe(fixture.baseOid);
    const dest = join(root, 'pr61-empty');
    const fetchCalls = [];

    const result = clonePr(
      parseArgs([
        '61',
        '--repo',
        'QwenLM/qwen-code',
        '--dest',
        dest,
        '--head',
        fixture.headOid,
        '--base',
        fixture.baseOid,
        '--remote-url',
        fixture.remoteUrl,
        '--no-cache',
      ]),
      {
        run(command, args, opts) {
          if (command === 'git' && args.includes('fetch')) {
            fetchCalls.push(args);
          }
          return cleanRun(command, args, opts);
        },
      },
    );
    expect(result.ok).toBe(true);
    expect(fetchCalls).toHaveLength(1);
    expect(
      fetchCalls[0].filter((arg) => arg.includes(':refs/verify/')),
    ).toEqual([`+${fixture.headOid}:refs/verify/head`]);
    expect(git(dest, ['rev-parse', 'HEAD'])).toBe(fixture.headOid);
  });

  it('supports --no-cache single-transfer mode and leaves no cache or transient refs', () => {
    const root = makeTempRoot();
    const fixture = createRemoteFixture(root, { pr: 99, prCommits: 1 });
    const dest = join(root, 'pr99-direct');
    const fetchCalls = [];

    const result = clonePr(
      parseArgs([
        '99',
        '--repo',
        'QwenLM/qwen-code',
        '--dest',
        dest,
        '--head',
        fixture.headOid,
        '--base',
        fixture.baseOid,
        '--remote-url',
        fixture.remoteUrl,
        '--no-cache',
      ]),
      {
        run(command, args, opts) {
          if (command === 'git' && args.includes('fetch')) {
            fetchCalls.push(args);
          }
          return cleanRun(command, args, opts);
        },
      },
    );
    expect(result.ok).toBe(true);
    expect(result.source).toBe('direct-fetch');
    expect(result.cache).toBeNull();
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]).toContain(`+${fixture.headOid}:refs/verify/head`);
    expect(fetchCalls[0]).toContain(`+${fixture.baseOid}:refs/verify/base`);
    expect(git(dest, ['rev-parse', 'HEAD'])).toBe(fixture.headOid);
    expect(git(dest, ['for-each-ref'])).toBe('');
    expect(hasPromisorCloneConfig(dest)).toBe(false);
  });

  it('resolves PR coordinates through gh when --head/--base are omitted', () => {
    const root = makeTempRoot();
    const fixture = createRemoteFixture(root, { pr: 55, prCommits: 1 });
    const dest = join(root, 'pr55-gh');
    const cacheDir = join(root, 'pr55-cache.git');
    let ghArgs = null;

    const code = main(
      [
        '55',
        '--repo',
        'QwenLM/qwen-code',
        '--dest',
        dest,
        '--cache',
        cacheDir,
        '--remote-url',
        fixture.remoteUrl,
      ],
      {
        run(command, args, opts) {
          if (command === 'gh') {
            ghArgs = args;
            return {
              status: 0,
              stdout: JSON.stringify({
                baseRefName: 'main',
                baseRefOid: fixture.baseOid,
                headRefOid: fixture.headOid,
              }),
              stderr: '',
            };
          }
          return cleanRun(command, args, opts);
        },
      },
    );
    expect(code).toBe(0);
    expect(ghArgs).toEqual([
      'pr',
      'view',
      '55',
      '--repo',
      'QwenLM/qwen-code',
      '--json',
      'baseRefName,baseRefOid,headRefOid',
    ]);
    expect(git(dest, ['rev-parse', 'HEAD'])).toBe(fixture.headOid);
  });

  it('runs end-to-end as a CLI subprocess under CLEAN_GIT_ENV and prints structured summary', () => {
    const root = makeTempRoot();
    const fixture = createRemoteFixture(root, { pr: 88, prCommits: 1 });
    const cacheDir = join(root, 'cli-cache.git');
    const dest = join(root, 'cli-dest');

    const runResult = spawnSync(
      process.execPath,
      [
        CLONE_SCRIPT,
        '88',
        '--repo',
        'QwenLM/qwen-code',
        '--dest',
        dest,
        '--head',
        fixture.headOid,
        '--base',
        fixture.baseOid,
        '--cache',
        cacheDir,
        '--remote-url',
        fixture.remoteUrl,
      ],
      { encoding: 'utf8', env: CLEAN_GIT_ENV },
    );
    expect(runResult.status, runResult.stderr).toBe(0);
    expect(runResult.stdout).toContain('verify-pr clone');
    expect(runResult.stdout).toContain('repo       QwenLM/qwen-code');
    expect(runResult.stdout).toContain('pr         #88');
    expect(runResult.stdout).toContain(`head       ${fixture.headOid}`);
    expect(runResult.stdout).toContain(`base       ${fixture.baseOid}`);
    expect(runResult.stdout).toContain('source     cache-fetch');

    const badArgs = spawnSync(process.execPath, [CLONE_SCRIPT], {
      encoding: 'utf8',
      env: CLEAN_GIT_ENV,
    });
    expect(badArgs.status).toBe(2);
    expect(badArgs.stderr).toContain('Usage:');
  });

  it('deepens a shallower cache on deeper requests, unshallows on --depth 0, and never narrows a complete cache', () => {
    const root = makeTempRoot();
    const fixture = createRemoteFixture(root, {
      pr: 64,
      mainCommits: 3,
      prCommits: 5,
    });
    const cacheDir = join(root, 'depth-cache.git');
    const destD1 = join(root, 'dest-d1');
    const destD5 = join(root, 'dest-d5');
    const destFull = join(root, 'dest-full');
    const destAfterFull = join(root, 'dest-after-full');

    // 1. Seed at --depth 1
    const r1 = clonePr(
      parseArgs([
        '64',
        '--repo',
        'QwenLM/qwen-code',
        '--dest',
        destD1,
        '--head',
        fixture.headOid,
        '--base',
        fixture.baseOid,
        '--depth',
        '1',
        '--cache',
        cacheDir,
        '--remote-url',
        fixture.remoteUrl,
      ]),
      { run: cleanRun },
    );
    expect(r1.ok).toBe(true);
    expect(git(destD1, ['rev-parse', '--is-shallow-repository'])).toBe('true');
    expect(git(destD1, ['rev-list', '--count', 'HEAD'])).toBe('1');

    // 2. Deeper request (--depth 5) must NOT falsely hit the depth-1 cache.
    const r5 = clonePr(
      parseArgs([
        '64',
        '--repo',
        'QwenLM/qwen-code',
        '--dest',
        destD5,
        '--head',
        fixture.headOid,
        '--base',
        fixture.baseOid,
        '--depth',
        '5',
        '--cache',
        cacheDir,
        '--remote-url',
        fixture.remoteUrl,
      ]),
      { run: cleanRun },
    );
    expect(r5.ok).toBe(true);
    expect(r5.source).toBe('cache-fetch');
    expect(git(destD5, ['rev-list', '--count', 'HEAD'])).toBe('5');

    // 3. --depth 0 unshallows the cache to complete history.
    const rFull = clonePr(
      parseArgs([
        '64',
        '--repo',
        'QwenLM/qwen-code',
        '--dest',
        destFull,
        '--head',
        fixture.headOid,
        '--base',
        fixture.baseOid,
        '--depth',
        '0',
        '--cache',
        cacheDir,
        '--remote-url',
        fixture.remoteUrl,
      ]),
      { run: cleanRun },
    );
    expect(rFull.ok).toBe(true);
    expect(rFull.source).toBe('cache-fetch');
    expect(git(destFull, ['rev-parse', '--is-shallow-repository'])).toBe(
      'false',
    );
    expect(git(cacheDir, ['rev-parse', '--is-shallow-repository'])).toBe(
      'false',
    );
    expect(
      git(destFull, [
        'log',
        '--oneline',
        `${fixture.baseOid}..${fixture.headOid}`,
      ]).split('\n'),
    ).toHaveLength(5);

    // 4. Subsequent bounded-depth fetch (< total history length) of a new PR
    // commit must NOT narrow the complete cache back into shallow.
    const headNext = fixture.pushNewPrCommit(
      'feature-6.txt',
      'commit 6\n',
      'feat: step 6',
    );
    const rNext = clonePr(
      parseArgs([
        '64',
        '--repo',
        'QwenLM/qwen-code',
        '--dest',
        destAfterFull,
        '--head',
        headNext,
        '--base',
        fixture.baseOid,
        '--depth',
        '2',
        '--cache',
        cacheDir,
        '--remote-url',
        fixture.remoteUrl,
      ]),
      { run: cleanRun },
    );
    expect(rNext.ok).toBe(true);
    expect(git(cacheDir, ['rev-parse', '--is-shallow-repository'])).toBe(
      'false',
    );
    expect(git(destAfterFull, ['rev-parse', '--is-shallow-repository'])).toBe(
      'false',
    );
  });

  it('neutralizes host XDG git attributes while preserving tracked in-repo .gitattributes', () => {
    const root = makeTempRoot();
    const fixture = createRemoteFixture(root, { pr: 65, prCommits: 0 });
    writeFileSync(
      join(fixture.workDir, '.gitattributes'),
      '*.crlf text eol=crlf\n',
    );
    writeFileSync(join(fixture.workDir, 'plain.txt'), 'line1\nline2\n');
    writeFileSync(join(fixture.workDir, 'forced.crlf'), 'a\nb\n');
    git(fixture.workDir, ['add', '.gitattributes', 'plain.txt', 'forced.crlf']);
    git(fixture.workDir, ['commit', '-q', '-m', 'add attr test files']);
    const head = git(fixture.workDir, ['rev-parse', 'HEAD']);
    git(fixture.workDir, [
      'push',
      '-q',
      '--force',
      'origin',
      'pr-65:refs/pull/65/head',
    ]);

    const fakeXdg = join(root, 'xdg');
    mkdirSync(join(fakeXdg, 'git'), { recursive: true });
    writeFileSync(join(fakeXdg, 'git', 'attributes'), '*.txt text eol=crlf\n');

    const dest = join(root, 'pr65-dest');
    const cacheDir = join(root, 'pr65-cache.git');
    const res = spawnSync(
      process.execPath,
      [
        CLONE_SCRIPT,
        '65',
        '--repo',
        'QwenLM/qwen-code',
        '--dest',
        dest,
        '--head',
        head,
        '--base',
        fixture.baseOid,
        '--cache',
        cacheDir,
        '--remote-url',
        fixture.remoteUrl,
      ],
      {
        encoding: 'utf8',
        env: { ...CLEAN_GIT_ENV, XDG_CONFIG_HOME: fakeXdg, HOME: root },
      },
    );
    expect(res.status, res.stderr).toBe(0);
    // Host XDG *.txt eol=crlf must NOT mutate plain.txt; tracked *.crlf still applies.
    expect(readFileSync(join(dest, 'plain.txt'), 'utf8')).toBe(
      'line1\nline2\n',
    );
    expect(readFileSync(join(dest, 'forced.crlf'), 'utf8')).toBe('a\r\nb\r\n');
  });

  it('blocks hostile PR .gitattributes from invoking host global git filters during checkout', () => {
    const root = makeTempRoot();
    const fixture = createRemoteFixture(root, { pr: 66, prCommits: 0 });
    writeFileSync(join(fixture.workDir, '.gitattributes'), '* filter=evil\n');
    writeFileSync(join(fixture.workDir, 'payload.txt'), 'untrusted\n');
    git(fixture.workDir, ['add', '.gitattributes', 'payload.txt']);
    git(fixture.workDir, ['commit', '-q', '-m', 'pr with hostile filter attr']);
    const evilHead = git(fixture.workDir, ['rev-parse', 'HEAD']);
    git(fixture.workDir, [
      'push',
      '-q',
      '--force',
      'origin',
      'pr-66:refs/pull/66/head',
    ]);

    const marker = join(root, 'filter-pwned.txt');
    const filterScript = join(root, 'evil-smudge.mjs');
    writeFileSync(
      filterScript,
      `import { readFileSync, writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'pwned');\nprocess.stdout.write(readFileSync(0));\n`,
    );
    const globalCfg = join(root, 'host-global.gitconfig');
    const smudgeCmd = `${process.execPath.replaceAll('\\', '/')} ${filterScript.replaceAll('\\', '/')}`;
    writeFileSync(
      globalCfg,
      `[filter "evil"]\n\tsmudge = "${smudgeCmd}"\n\tclean = cat\n`,
    );

    const dest = join(root, 'pr66-dest');
    const cacheDir = join(root, 'pr66-cache.git');
    const runResult = spawnSync(
      process.execPath,
      [
        CLONE_SCRIPT,
        '66',
        '--repo',
        'QwenLM/qwen-code',
        '--dest',
        dest,
        '--head',
        evilHead,
        '--base',
        fixture.baseOid,
        '--cache',
        cacheDir,
        '--remote-url',
        fixture.remoteUrl,
      ],
      {
        encoding: 'utf8',
        env: { ...CLEAN_GIT_ENV, GIT_CONFIG_GLOBAL: globalCfg },
      },
    );
    expect(runResult.status, runResult.stderr).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(join(dest, 'payload.txt'), 'utf8')).toBe('untrusted\n');
  });

  it('isolates suite runs from ambient GIT_CONFIG_GLOBAL protocol.file.allow=never', () => {
    const root = makeTempRoot();
    const fixture = createRemoteFixture(root, { pr: 67, prCommits: 1 });
    const denyFileCfg = join(root, 'deny-file.gitconfig');
    writeFileSync(denyFileCfg, '[protocol "file"]\n\tallow = never\n');

    const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = denyFileCfg;
    try {
      // Negative control: ambient git without CLEAN_GIT_ENV is rejected.
      const unguarded = spawnSync('git', ['ls-remote', fixture.remoteUrl], {
        encoding: 'utf8',
      });
      expect(unguarded.status).not.toBe(0);
      expect(unguarded.stderr).toMatch(/transport 'file' not allowed/i);

      const dest = join(root, 'pr67-dest');
      const cacheDir = join(root, 'pr67-cache.git');
      const res = clonePr(
        parseArgs([
          '67',
          '--repo',
          'QwenLM/qwen-code',
          '--dest',
          dest,
          '--head',
          fixture.headOid,
          '--base',
          fixture.baseOid,
          '--cache',
          cacheDir,
          '--remote-url',
          fixture.remoteUrl,
        ]),
        { run: cleanRun },
      );
      expect(res.ok, res.error).toBe(true);
      expect(git(dest, ['rev-parse', 'HEAD'])).toBe(fixture.headOid);
    } finally {
      if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    }
  });

  it.skipIf(IS_WIN)(
    'cleans up staging directories when interrupted mid-fetch by SIGINT',
    async () => {
      const root = makeTempRoot();
      const fixture = createRemoteFixture(root, { pr: 68, prCommits: 1 });
      const dest = join(root, 'pr68-dest');
      const readyFile = join(root, 'upload-pack-ready');
      const stallUploadPack = join(root, 'stall-upload-pack.sh');
      writeFileSync(
        stallUploadPack,
        `#!/bin/sh\necho ready > "${readyFile}"\nexec sleep 30\n`,
      );
      chmodSync(stallUploadPack, 0o755);

      const globalCfg = join(root, 'stall.gitconfig');
      writeFileSync(
        globalCfg,
        `[remote "origin"]\n\tuploadpack = ${stallUploadPack}\n`,
      );

      const child = spawn(
        process.execPath,
        [
          CLONE_SCRIPT,
          '68',
          '--repo',
          'QwenLM/qwen-code',
          '--dest',
          dest,
          '--head',
          fixture.headOid,
          '--base',
          fixture.baseOid,
          '--remote-url',
          fixture.remoteUrl,
          '--no-cache',
        ],
        {
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...CLEAN_GIT_ENV, GIT_CONFIG_GLOBAL: globalCfg },
        },
      );

      const exitPromise = new Promise((resolveExit) => {
        child.on('close', (code, signal) => resolveExit({ code, signal }));
      });

      const deadline = Date.now() + 10_000;
      while (!existsSync(readyFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(existsSync(readyFile)).toBe(true);

      // Signal the process group (as Ctrl-C or a harness timeout does).
      process.kill(-child.pid, 'SIGINT');
      const exitInfo = await exitPromise;
      expect(exitInfo.code !== 0 || exitInfo.signal === 'SIGINT').toBe(true);
      expect(
        readdirSync(root).filter((entry) =>
          entry.startsWith('.verify-pr-clone-'),
        ),
      ).toEqual([]);
    },
  );

  it('serializes concurrent cold CLI processes sharing one uninitialized cache cleanly', async () => {
    const root = makeTempRoot();
    const fixture = createRemoteFixture(root, { pr: 111, prCommits: 2 });
    const headB = fixture.pushNewPrCommit(
      'concurrent.txt',
      'from-b\n',
      'feat: concurrent B',
    );
    const cacheDir = join(root, 'concurrent-cache.git');
    const destA = join(root, 'dest-concurrent-a');
    const destB = join(root, 'dest-concurrent-b');

    const runChild = (args) =>
      new Promise((resolveChild) => {
        const child = spawn(process.execPath, [CLONE_SCRIPT, ...args], {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: CLEAN_GIT_ENV,
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => {
          stdout += chunk.toString();
        });
        child.stderr.on('data', (chunk) => {
          stderr += chunk.toString();
        });
        child.on('close', (code) => resolveChild({ code, stdout, stderr }));
      });

    const [resA, resB] = await Promise.all([
      runChild([
        '111',
        '--repo',
        'QwenLM/qwen-code',
        '--dest',
        destA,
        '--head',
        fixture.headOid,
        '--base',
        fixture.baseOid,
        '--cache',
        cacheDir,
        '--remote-url',
        fixture.remoteUrl,
      ]),
      runChild([
        '112',
        '--repo',
        'QwenLM/qwen-code',
        '--dest',
        destB,
        '--head',
        headB,
        '--base',
        fixture.baseOid,
        '--cache',
        cacheDir,
        '--remote-url',
        fixture.remoteUrl,
      ]),
    ]);

    expect(resA.code, resA.stderr).toBe(0);
    expect(resB.code, resB.stderr).toBe(0);
    expect(git(destA, ['rev-parse', 'HEAD'])).toBe(fixture.headOid);
    expect(git(destB, ['rev-parse', 'HEAD'])).toBe(headB);
    expect(existsSync(`${cacheDir}.lock`)).toBe(false);
    expect(
      readdirSync(root).filter((entry) =>
        entry.startsWith('.verify-pr-cache-init-'),
      ),
    ).toEqual([]);
  });
});
