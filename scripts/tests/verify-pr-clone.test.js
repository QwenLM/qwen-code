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
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertCleanBareCache,
  clonePr,
  isSafeRefName,
  main,
  materializeObjectsFromCache,
  parseArgs,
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

const CLEAN_GIT_ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Test Author',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test Author',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

function git(cwd, args, extraEnv = {}) {
  return execFileSync(
    'git',
    ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args],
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
  { pr = 42, allowAnySha1 = true, prCommits = 2 } = {},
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

  writeFileSync(join(workDir, 'README.md'), 'base commit\n');
  git(workDir, ['add', 'README.md']);
  git(workDir, ['commit', '-q', '-m', 'base']);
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
    remoteUrl: `file://${remoteDir}`,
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

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    rmSync(dir, { recursive: true, force: true });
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
    expect(parsed.noCache).toBe(false);
    expect(parsed.force).toBe(false);
    expect(parsed.cache).toContain('QwenLM');
    expect(parsed.cache).toMatch(/qwen-code\.git$/);
  });

  it('honors QWEN_VERIFY_REPO_CACHE, HOME, and --no-cache', () => {
    const fromHome = parseArgs(
      ['19073', '--repo=QwenLM/qwen-code', '--dest=/tmp/d'],
      { HOME: '/tmp/custom-home' },
    );
    expect(fromHome.cache).toBe(
      '/tmp/custom-home/.cache/qwen-verify/repo-cache/QwenLM/qwen-code.git',
    );

    const fromEnv = parseArgs(
      ['19073', '--repo=QwenLM/qwen-code', '--dest=/tmp/d'],
      { QWEN_VERIFY_REPO_CACHE: '/tmp/custom-cache.git' },
    );
    expect(fromEnv.cache).toBe('/tmp/custom-cache.git');

    const disabled = parseArgs(
      ['19073', '--repo', 'QwenLM/qwen-code', '--dest', '/tmp/d', '--no-cache'],
      { QWEN_VERIFY_REPO_CACHE: '/tmp/custom-cache.git' },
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
  it('refuses protected roots, home ancestors, cwd containment, cache overlap, and symlinks', () => {
    const root = makeTempRoot();
    const cwd = join(root, 'workspace', 'sub');
    mkdirSync(cwd, { recursive: true });
    const home = join(root, 'users', 'dev');
    mkdirSync(home, { recursive: true });

    expect(
      validateTargetPaths({ dest: '/', cache: null, force: true, cwd, home }),
    ).toMatch(/filesystem root/);
    expect(
      validateTargetPaths({ dest: home, cache: null, force: true, cwd, home }),
    ).toMatch(/home directory or its ancestor/);
    expect(
      validateTargetPaths({
        dest: join(root, 'users'),
        cache: null,
        force: true,
        cwd,
        home,
      }),
    ).toMatch(/home directory or its ancestor/);
    expect(
      validateTargetPaths({
        dest: join(root, 'workspace'),
        cache: null,
        force: true,
        cwd,
        home,
      }),
    ).toMatch(/contains the current directory/);

    const cache = join(root, 'cache.git');
    expect(
      validateTargetPaths({
        dest: join(cache, 'nested'),
        cache,
        force: true,
        cwd,
        home,
      }),
    ).toMatch(/must not overlap/);
    expect(
      validateTargetPaths({
        dest: join(root, 'ok-dest'),
        cache: join(root, 'users'),
        force: true,
        cwd,
        home,
      }),
    ).toMatch(/home directory or its ancestor as --cache/);
    expect(
      validateTargetPaths({
        dest: join(root, 'ok-dest'),
        cache: join(root, 'workspace'),
        force: true,
        cwd,
        home,
      }),
    ).toMatch(/contains the current directory/);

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
      }),
    ).toMatch(/--force/);
    expect(
      validateTargetPaths({
        dest: nonEmpty,
        cache: null,
        force: true,
        cwd,
        home,
      }),
    ).toBeNull();
  });

  it('refuses promisor, alternates, non-bare, and symlink-poisoned caches', () => {
    const root = makeTempRoot();

    // Non-bare repository
    const nonBare = join(root, 'non-bare');
    mkdirSync(nonBare, { recursive: true });
    git(nonBare, ['init', '-q']);
    expect(() => assertCleanBareCache(nonBare)).toThrow(/not a clean bare/);

    // Alternates cache
    const altCache = join(root, 'alt.git');
    mkdirSync(altCache, { recursive: true });
    git(altCache, ['init', '-q', '--bare']);
    mkdirSync(join(altCache, 'objects', 'info'), { recursive: true });
    writeFileSync(join(altCache, 'objects', 'info', 'alternates'), '/tmp\n');
    expect(() => assertCleanBareCache(altCache)).toThrow(/alternates/);

    // Promisor pack marker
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

    // Partial clone config hidden behind [include]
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

    // Symlink inside objects/
    const symlinkCache = join(root, 'symlink-obj.git');
    mkdirSync(symlinkCache, { recursive: true });
    git(symlinkCache, ['init', '-q', '--bare']);
    symlinkSync('/etc/hosts', join(symlinkCache, 'objects', 'escape'));
    expect(() => assertCleanBareCache(symlinkCache)).toThrow(/symlinks/);

    // Symlinked config file
    const symlinkCfgCache = join(root, 'symlink-cfg.git');
    mkdirSync(symlinkCfgCache, { recursive: true });
    git(symlinkCfgCache, ['init', '-q', '--bare']);
    rmSync(join(symlinkCfgCache, 'config'));
    symlinkSync('/etc/hosts', join(symlinkCfgCache, 'config'));
    expect(() => assertCleanBareCache(symlinkCfgCache)).toThrow(
      /refusing symlink in cache/,
    );

    // Disallowed config keys (allowlist enforcement covers askPass, extraHeader,
    // sshCommand, uploadpack, credential, filter, include)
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

    // Nested symlink under refs/
    const symlinkRefsCache = join(root, 'symlink-refs.git');
    mkdirSync(symlinkRefsCache, { recursive: true });
    git(symlinkRefsCache, ['init', '-q', '--bare']);
    symlinkSync('/etc/hosts', join(symlinkRefsCache, 'refs', 'escape'));
    expect(() => assertCleanBareCache(symlinkRefsCache)).toThrow(
      /symlinks under refs/,
    );
  });
});

describe('verify-pr-clone withCacheLock', () => {
  it('refuses a symlinked lock file without reading or unlinking its target', () => {
    const root = makeTempRoot();
    const secretFile = join(root, 'secret.txt');
    writeFileSync(secretFile, 'do-not-touch');
    const lockPath = join(root, 'repo.git.lock');
    symlinkSync(secretFile, lockPath);

    expect(() =>
      withCacheLock(lockPath, () => 'should-not-run', { timeoutMs: 200 }),
    ).toThrow(/non-regular cache lock file/);
    expect(readFileSync(secretFile, 'utf8')).toBe('do-not-touch');
  });
  it('reclaims a lock left by a dead PID and releases on error', () => {
    const root = makeTempRoot();
    const lockPath = join(root, 'repo.git.lock');
    writeFileSync(
      lockPath,
      `${JSON.stringify({ pid: 999_999, token: 'dead', at: Date.now() })}\n`,
    );

    const value = withCacheLock(lockPath, () => 'acquired', {
      isPidAlive: () => false,
      timeoutMs: 1_000,
    });
    expect(value).toBe('acquired');
    expect(existsSync(lockPath)).toBe(false);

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

  it('reclaims corrupt stale locks and times out on a live holder', () => {
    const root = makeTempRoot();
    const corruptLock = join(root, 'corrupt.lock');
    writeFileSync(corruptLock, '{not-json');
    const past = new Date(Date.now() - 10_000);
    utimesSync(corruptLock, past, past);
    expect(
      withCacheLock(corruptLock, () => 'recovered', { timeoutMs: 1_000 }),
    ).toBe('recovered');

    const liveLock = join(root, 'live.lock');
    writeFileSync(
      liveLock,
      `${JSON.stringify({ pid: process.pid, token: 'live', at: Date.now() })}\n`,
    );
    expect(() =>
      withCacheLock(liveLock, () => 'never', {
        isPidAlive: () => true,
        timeoutMs: 60,
        pollMs: 15,
      }),
    ).toThrow(/timed out waiting for cache lock/);
  });
});

describe('verify-pr-clone end-to-end with real git repositories', () => {
  it('seeds cache, hits cache offline, fetches incrementally, isolates pack inodes, and passes prepare gates', () => {
    const root = makeTempRoot();
    const fixture = createRemoteFixture(root, { pr: 42, prCommits: 2 });
    const cacheDir = join(root, 'repo-cache', 'QwenLM', 'qwen-code.git');
    const dest1 = join(root, 'pr42-clone-1');

    // 1. Cold seed via cache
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
    );
    expect(first.ok).toBe(true);
    expect(first.source).toBe('cache-fetch');
    expect(lstatSync(join(dest1, '.git')).isDirectory()).toBe(true);
    expect(git(dest1, ['rev-parse', 'HEAD'])).toBe(fixture.headOid);
    expect(git(dest1, ['status', '--porcelain'])).toBe('');
    expect(git(dest1, ['for-each-ref'])).toBe('');
    // Multi-commit PR history between base and head is preserved.
    const prLog = git(dest1, [
      'log',
      '--oneline',
      `${fixture.baseOid}..${fixture.headOid}`,
    ]).split('\n');
    expect(prLog).toHaveLength(2);
    expect(readFileSync(join(dest1, 'feature-2.txt'), 'utf8')).toBe(
      'commit 2\n',
    );
    // Passes verify-pr-prepare host git hardening checks.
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
        `file://${join(root, 'does-not-exist.git')}`,
      ]),
    );
    expect(packedRes.ok).toBe(true);
    expect(packedRes.source).toBe('cache-hit');
    expect(git(destPacked, ['rev-parse', 'HEAD'])).toBe(fixture.headOid);

    // Verify independent inodes: corrupting destPacked's pack must NOT corrupt cacheDir.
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

    // 2. Cache hit with unreachable remote URL proves zero network access.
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
        `file://${join(root, 'does-not-exist.git')}`,
      ]),
    );
    expect(second.ok).toBe(true);
    expect(second.source).toBe('cache-hit');
    expect(git(dest2, ['rev-parse', 'HEAD'])).toBe(fixture.headOid);

    // 3. Incremental fetch after a new commit lands on the PR.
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
    );
    expect(third.ok).toBe(true);
    expect(third.source).toBe('cache-fetch');
    expect(git(dest2, ['rev-parse', 'HEAD'])).toBe(head2);
    expect(readFileSync(join(dest2, 'feature-3.txt'), 'utf8')).toBe(
      'commit 3\n',
    );
  });

  it('falls back to named refs when raw SHA fetch is disallowed and fails closed on head drift', () => {
    const root = makeTempRoot();
    const fixture = createRemoteFixture(root, {
      pr: 77,
      allowAnySha1: false,
      prCommits: 1,
    });
    const cacheDir = join(root, 'cache-named.git');
    const dest = join(root, 'pr77-clone');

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
    );
    expect(ok.ok).toBe(true);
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

    // PR A with a distinct large blob
    git(workDir, ['checkout', '-q', '-b', 'pr-a', baseOid]);
    writeFileSync(join(workDir, 'pr-a.bin'), Buffer.alloc(64 * 1024, 0x41));
    git(workDir, ['add', 'pr-a.bin']);
    git(workDir, ['commit', '-q', '-m', 'pr a commit']);
    const headA = git(workDir, ['rev-parse', 'HEAD']);
    const blobA = git(workDir, ['rev-parse', `${headA}:pr-a.bin`]);

    // PR B on an independent branch with deeper commits and a distinct blob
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

    // Fetch PR A with depth=2, then PR B with depth=2 into the SAME cache.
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
          `file://${remoteDir}`,
        ]),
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
          `file://${remoteDir}`,
        ]),
      ).ok,
    ).toBe(true);

    // Cache now holds both PR A and PR B shallow boundaries and blobs.
    const cacheShallowLines = readFileSync(join(cacheDir, 'shallow'), 'utf8')
      .trim()
      .split('\n');
    expect(cacheShallowLines.length).toBeGreaterThanOrEqual(2);

    // Re-materializing PR A must contain blobA, exclude blobB, and filter
    // PR B's shallow boundary out of destA2/.git/shallow.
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
        '--cache',
        cacheDir,
        '--remote-url',
        `file://${join(root, 'offline.git')}`,
      ]),
    );
    expect(resA2.ok).toBe(true);
    expect(resA2.source).toBe('cache-hit');
    expect(
      spawnSync('git', ['-C', destA2, 'cat-file', '-e', blobA]).status,
    ).toBe(0);
    expect(
      spawnSync('git', ['-C', destA2, 'cat-file', '-e', blobB]).status,
    ).not.toBe(0);

    const destAShallow = readFileSync(join(destA2, '.git', 'shallow'), 'utf8')
      .trim()
      .split('\n');
    expect(destAShallow.length).toBeLessThan(cacheShallowLines.length);
    for (const oid of destAShallow) {
      expect(
        spawnSync('git', ['-C', destA2, 'cat-file', '-e', `${oid}^{commit}`])
          .status,
      ).toBe(0);
    }
    expect(
      spawnSync('git', ['-C', destA2, 'fsck', '--connectivity-only']).status,
    ).toBe(0);
  });

  it('rejects symlinked or malformed cache shallow files fail-closed', () => {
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
      ).ok,
    ).toBe(true);

    const tmpDest = join(root, 'bad-shallow-dest');
    mkdirSync(tmpDest, { recursive: true });
    git(tmpDest, ['init', '-q']);

    // Symlinked shallow file
    const shallowPath = join(cacheDir, 'shallow');
    rmSync(shallowPath, { force: true });
    symlinkSync('/etc/hosts', shallowPath);
    expect(() =>
      materializeObjectsFromCache(cacheDir, tmpDest, {
        head: fixture.headOid,
        base: fixture.baseOid,
      }),
    ).toThrow(/non-regular shallow file/);

    // Malformed shallow file
    rmSync(shallowPath, { force: true });
    writeFileSync(shallowPath, 'not-a-valid-oid\n');
    const tmpDest2 = join(root, 'bad-shallow-dest-2');
    mkdirSync(tmpDest2, { recursive: true });
    git(tmpDest2, ['init', '-q']);
    expect(() =>
      materializeObjectsFromCache(cacheDir, tmpDest2, {
        head: fixture.headOid,
        base: fixture.baseOid,
      }),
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
          return spawnSync(command, args, {
            encoding: 'utf8',
            maxBuffer: 64 * 1024 * 1024,
            ...opts,
          });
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
          return spawnSync(command, args, {
            encoding: 'utf8',
            maxBuffer: 64 * 1024 * 1024,
            ...opts,
          });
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
          return spawnSync(command, args, {
            encoding: 'utf8',
            maxBuffer: 64 * 1024 * 1024,
            ...opts,
          });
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

  it('runs end-to-end as a CLI subprocess and prints structured summary', () => {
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
      { encoding: 'utf8' },
    );
    expect(runResult.status).toBe(0);
    expect(runResult.stdout).toContain('verify-pr clone');
    expect(runResult.stdout).toContain('repo       QwenLM/qwen-code');
    expect(runResult.stdout).toContain('pr         #88');
    expect(runResult.stdout).toContain(`head       ${fixture.headOid}`);
    expect(runResult.stdout).toContain(`base       ${fixture.baseOid}`);
    expect(runResult.stdout).toContain('source     cache-fetch');

    const badArgs = spawnSync(process.execPath, [CLONE_SCRIPT], {
      encoding: 'utf8',
    });
    expect(badArgs.status).toBe(2);
    expect(badArgs.stderr).toContain('Usage:');
  });

  it('unshallows an existing shallow cache when --depth 0 is requested', () => {
    const root = makeTempRoot();
    const fixture = createRemoteFixture(root, { pr: 64, prCommits: 4 });
    const cacheDir = join(root, 'unshallow-cache.git');
    const destShallow = join(root, 'dest-shallow');
    const destFull = join(root, 'dest-full');

    const shallowRes = clonePr(
      parseArgs([
        '64',
        '--repo',
        'QwenLM/qwen-code',
        '--dest',
        destShallow,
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
    );
    expect(shallowRes.ok).toBe(true);
    expect(git(destShallow, ['rev-parse', '--is-shallow-repository'])).toBe(
      'true',
    );

    const fullRes = clonePr(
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
    );
    expect(fullRes.ok).toBe(true);
    expect(fullRes.source).toBe('cache-fetch');
    expect(git(destFull, ['rev-parse', '--is-shallow-repository'])).toBe(
      'false',
    );
    expect(
      git(destFull, [
        'log',
        '--oneline',
        `${fixture.baseOid}..${fixture.headOid}`,
      ]).split('\n'),
    ).toHaveLength(4);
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
      `pr-66:refs/pull/66/head`,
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
        env: { ...process.env, GIT_CONFIG_GLOBAL: globalCfg },
      },
    );
    expect(runResult.status).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(join(dest, 'payload.txt'), 'utf8')).toBe('untrusted\n');
  });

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
