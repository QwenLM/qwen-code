/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import * as tar from 'tar';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ManagedExtensionCache } from './managed-extension-cache.js';
import {
  MAX_SEED_MANIFEST_BYTES,
  MAX_SEED_PACKAGES,
  parseSeedExtensionCacheArgs,
  parseSeedExtensionCacheManifest,
  runSeedExtensionCacheCli,
  SEED_EXTENSION_CACHE_EXIT_MISSING,
  seedManagedExtensionCache,
} from './managed-extension-cache-seed.js';

let temporary: string;

beforeEach(async () => {
  temporary = await fs.mkdtemp(
    path.join(os.tmpdir(), 'managed-extension-seed-'),
  );
});

afterEach(async () => {
  await fs.rm(temporary, { force: true, recursive: true });
});

async function makeArchive(
  name: string,
  options: { symlink?: boolean; payload?: string } = {},
) {
  const source = path.join(temporary, `src-${name}`);
  await fs.mkdir(path.join(source, 'skills'), { recursive: true });
  await fs.writeFile(
    path.join(source, 'qwen-extension.json'),
    JSON.stringify({ name }),
  );
  await fs.writeFile(
    path.join(source, 'skills', 'SKILL.md'),
    options.payload ?? `# ${name}\n`,
  );
  if (options.symlink) {
    await fs.symlink('/etc/passwd', path.join(source, 'escape'));
  }
  const archivePath = path.join(temporary, `${name}.tar.gz`);
  await tar.c({ cwd: source, file: archivePath, gzip: true }, ['.']);
  const bytes = await fs.readFile(archivePath);
  return {
    archivePath,
    digest: createHash('sha256').update(bytes).digest('hex'),
  };
}

async function runCli(
  args: string[],
  stdinContent?: string,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
  stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
  let exitCode = 0;
  await runSeedExtensionCacheCli(args, {
    stdin:
      stdinContent !== undefined
        ? Readable.from([Buffer.from(stdinContent, 'utf8')])
        : Readable.from([]),
    stdout,
    stderr,
    setExitCode: (code) => {
      exitCode = code;
    },
  });
  return {
    stdout: Buffer.concat(stdoutChunks).toString('utf8'),
    stderr: Buffer.concat(stderrChunks).toString('utf8'),
    exitCode,
  };
}

describe('parseSeedExtensionCacheArgs', () => {
  it('accepts --cache-dir with --manifest or --stdin, and --help alone', () => {
    expect(parseSeedExtensionCacheArgs(['--help'])).toEqual({ help: true });
    expect(parseSeedExtensionCacheArgs(['-h'])).toEqual({ help: true });
    expect(
      parseSeedExtensionCacheArgs([
        '--cache-dir',
        '/var/cache/ext',
        '--manifest',
        '/tmp/seed.json',
      ]),
    ).toEqual({
      cacheDir: path.resolve('/var/cache/ext'),
      manifestPath: '/tmp/seed.json',
    });
    expect(
      parseSeedExtensionCacheArgs(['--cache-dir', '/var/cache/ext', '--stdin']),
    ).toEqual({
      cacheDir: path.resolve('/var/cache/ext'),
      stdin: true,
    });
  });

  it.each([
    [[]],
    [['--cache-dir', '/var/cache/ext']],
    [['--cache-dir', 'relative/path', '--stdin']],
    [['--cache-dir', '/var/cache/ext', '--manifest', '/tmp/a', '--stdin']],
    [['--cache-dir', '/var/cache/a', '--cache-dir', '/var/cache/b', '--stdin']],
    [['--cache-dir', '/var/cache/ext', '--stdin', '--unknown']],
    [['--cache-dir', '/var/cache/ext', '--stdin', 'extra']],
    [['--help', '--stdin']],
  ])('rejects invalid argument list %j', (args) => {
    expect(parseSeedExtensionCacheArgs(args)).toBeUndefined();
  });
});

describe('parseSeedExtensionCacheManifest', () => {
  const validDigest = 'a'.repeat(64);

  it('parses valid archive and digest-only entries', () => {
    const entries = parseSeedExtensionCacheManifest(
      JSON.stringify({
        packages: [
          { digest: validDigest, archivePath: '/tmp/a.tar.gz' },
          { digest: 'b'.repeat(64) },
        ],
      }),
    );
    expect(entries).toEqual([
      { digest: validDigest, archivePath: '/tmp/a.tar.gz' },
      { digest: 'b'.repeat(64) },
    ]);
  });

  it('rejects malformed JSON, unknown fields, bad digests, duplicates, and relative archive paths', () => {
    expect(() => parseSeedExtensionCacheManifest('{bad')).toThrow('JSON');
    expect(() =>
      parseSeedExtensionCacheManifest(
        JSON.stringify({ packages: [], extra: true }),
      ),
    ).toThrow('only a "packages"');
    expect(() =>
      parseSeedExtensionCacheManifest(
        JSON.stringify({
          packages: [{ digest: validDigest, path: '/tmp/typo.tar.gz' }],
        }),
      ),
    ).toThrow('Unsupported');
    expect(() =>
      parseSeedExtensionCacheManifest(
        JSON.stringify({ packages: [{ digest: 'not-a-digest' }] }),
      ),
    ).toThrow('Invalid package digest');
    expect(() =>
      parseSeedExtensionCacheManifest(
        JSON.stringify({
          packages: [{ digest: validDigest }, { digest: validDigest }],
        }),
      ),
    ).toThrow('Duplicate');
    expect(() =>
      parseSeedExtensionCacheManifest(
        JSON.stringify({
          packages: [{ digest: validDigest, archivePath: 'relative.tar.gz' }],
        }),
      ),
    ).toThrow('absolute path');
    expect(() =>
      parseSeedExtensionCacheManifest(
        JSON.stringify({
          packages: Array.from({ length: MAX_SEED_PACKAGES + 1 }, (_, i) => ({
            digest: i.toString(16).padStart(64, '0'),
          })),
        }),
      ),
    ).toThrow('limit');
  });
});

describe('seedManagedExtensionCache & CLI', () => {
  it('seeds archives and materialized templates reusable by a fresh ManagedExtensionCache, and is idempotent', async () => {
    const pkgA = await makeArchive('ext-a');
    const pkgB = await makeArchive('ext-b');
    const cacheDir = path.join(temporary, 'cache');
    const manifestPath = path.join(temporary, 'manifest.json');
    const manifest = {
      packages: [
        { digest: pkgA.digest, archivePath: pkgA.archivePath },
        { digest: pkgB.digest, archivePath: pkgB.archivePath },
      ],
    };
    await fs.writeFile(manifestPath, JSON.stringify(manifest), 'utf8');

    const first = await runCli([
      '--cache-dir',
      cacheDir,
      '--manifest',
      manifestPath,
    ]);
    expect(first.exitCode).toBe(0);
    expect(first.stderr).toBe('');
    expect(JSON.parse(first.stdout)).toEqual({
      cacheDir: path.resolve(cacheDir),
      seeded: [pkgA.digest, pkgB.digest].sort(),
      reused: [],
      missing: [],
      failed: [],
    });

    // Fresh worker-side ManagedExtensionCache verifies both archive and materialized snapshot directly.
    const reader = new ManagedExtensionCache(cacheDir);
    const probe = await reader.probe([pkgA.digest, pkgB.digest], {
      prematerialize: true,
    });
    expect(probe).toEqual({
      present: [pkgA.digest, pkgB.digest].sort(),
      missing: [],
    });
    const snapA = await reader.acquireSnapshot(pkgA.digest);
    expect(
      await fs.readFile(path.join(snapA, 'skills', 'SKILL.md'), 'utf8'),
    ).toBe('# ext-a\n');

    // Re-running is idempotent and skips extraction/re-upload even after source archives are removed.
    await fs.rm(pkgA.archivePath);
    await fs.rm(pkgB.archivePath);
    const second = await runCli([
      '--cache-dir',
      cacheDir,
      '--manifest',
      manifestPath,
    ]);
    expect(second.exitCode).toBe(0);
    expect(JSON.parse(second.stdout)).toEqual({
      cacheDir: path.resolve(cacheDir),
      seeded: [],
      reused: [pkgA.digest, pkgB.digest].sort(),
      missing: [],
      failed: [],
    });
  });

  it('supports --stdin digest-only checks with distinct exit code 2 when entries are missing', async () => {
    const pkg = await makeArchive('ext-check');
    const missingDigest = 'f'.repeat(64);
    const cacheDir = path.join(temporary, 'absent-cache');

    // Absent cache dir: digest-only check reports missing without creating the directory.
    const beforeSeed = await runCli(
      ['--cache-dir', cacheDir, '--stdin'],
      JSON.stringify({ packages: [{ digest: pkg.digest }] }),
    );
    expect(beforeSeed.exitCode).toBe(SEED_EXTENSION_CACHE_EXIT_MISSING);
    expect(JSON.parse(beforeSeed.stdout)).toEqual({
      cacheDir: path.resolve(cacheDir),
      seeded: [],
      reused: [],
      missing: [pkg.digest],
      failed: [],
    });
    await expect(fs.lstat(cacheDir)).rejects.toThrow();

    // Seed one package, then check one present + one missing via --stdin.
    await seedManagedExtensionCache(cacheDir, [
      { digest: pkg.digest, archivePath: pkg.archivePath },
    ]);
    const mixed = await runCli(
      ['--cache-dir', cacheDir, '--stdin'],
      JSON.stringify({
        packages: [{ digest: pkg.digest }, { digest: missingDigest }],
      }),
    );
    expect(mixed.exitCode).toBe(SEED_EXTENSION_CACHE_EXIT_MISSING);
    expect(JSON.parse(mixed.stdout)).toEqual({
      cacheDir: path.resolve(cacheDir),
      seeded: [],
      reused: [pkg.digest],
      missing: [missingDigest],
      failed: [],
    });
  });

  it('repairs drifted materialized templates from the verified archive', async () => {
    const pkg = await makeArchive('ext-repair');
    const cacheDir = path.join(temporary, 'cache');
    await seedManagedExtensionCache(cacheDir, [
      { digest: pkg.digest, archivePath: pkg.archivePath },
    ]);

    const cache = new ManagedExtensionCache(cacheDir);
    const skillFile = path.join(
      cache.snapshotPath(pkg.digest),
      'skills',
      'SKILL.md',
    );
    await fs.writeFile(skillFile, 'tampered');

    const repaired = await seedManagedExtensionCache(cacheDir, [
      { digest: pkg.digest },
    ]);
    expect(repaired.seeded).toEqual([pkg.digest]);
    expect(repaired.failed).toEqual([]);
    expect(await fs.readFile(skillFile, 'utf8')).toBe('# ext-repair\n');
    await expect(
      cache.verifyMaterialized(pkg.digest, cache.snapshotPath(pkg.digest)),
    ).resolves.toBeUndefined();
  });

  it('enforces digest, archive-safety, and symlink protections fail-closed', async () => {
    const good = await makeArchive('ext-good');
    const unsafe = await makeArchive('ext-symlink', { symlink: true });
    const cacheDir = path.join(temporary, 'cache');

    // Digest mismatch + unsafe symlink tarball + symlink archivePath all fail without polluting cache.
    const linkedArchive = path.join(temporary, 'linked.tar.gz');
    await fs.symlink(good.archivePath, linkedArchive);
    const badDigest = '0'.repeat(64);
    const result = await runCli(
      ['--cache-dir', cacheDir, '--stdin'],
      JSON.stringify({
        packages: [
          { digest: badDigest, archivePath: good.archivePath },
          { digest: unsafe.digest, archivePath: unsafe.archivePath },
          { digest: good.digest, archivePath: linkedArchive },
        ],
      }),
    );
    expect(result.exitCode).toBe(1);
    const summary = JSON.parse(result.stdout);
    expect(summary.seeded).toEqual([]);
    expect(summary.failed).toHaveLength(3);
    expect(await fs.readdir(cacheDir)).toEqual([]);

    // Symlink cacheDir is refused fail-closed.
    const realTarget = path.join(temporary, 'real-target');
    await fs.mkdir(realTarget);
    const symlinkCacheDir = path.join(temporary, 'symlink-cache');
    await fs.symlink(realTarget, symlinkCacheDir);
    const symlinkRun = await runCli(
      ['--cache-dir', symlinkCacheDir, '--stdin'],
      JSON.stringify({
        packages: [{ digest: good.digest, archivePath: good.archivePath }],
      }),
    );
    expect(symlinkRun.exitCode).toBe(1);
    expect(symlinkRun.stderr).toContain('non-symlink');

    // Symlinked --manifest path is refused fail-closed.
    const realManifest = path.join(temporary, 'real-manifest.json');
    await fs.writeFile(realManifest, JSON.stringify({ packages: [] }), 'utf8');
    const symlinkManifest = path.join(temporary, 'symlink-manifest.json');
    await fs.symlink(realManifest, symlinkManifest);
    const symlinkManifestRun = await runCli([
      '--cache-dir',
      cacheDir,
      '--manifest',
      symlinkManifest,
    ]);
    expect(symlinkManifestRun.exitCode).toBe(1);
    expect(symlinkManifestRun.stderr).toContain('non-symlink');

    // Oversized manifest files and stdin inputs (> MAX_SEED_MANIFEST_BYTES) are rejected.
    const oversizePayload = `{"packages":[]}${' '.repeat(MAX_SEED_MANIFEST_BYTES + 1)}`;
    const oversizeFile = path.join(temporary, 'oversize-manifest.json');
    await fs.writeFile(oversizeFile, oversizePayload, 'utf8');
    const oversizeFileRun = await runCli([
      '--cache-dir',
      cacheDir,
      '--manifest',
      oversizeFile,
    ]);
    expect(oversizeFileRun.exitCode).toBe(1);
    expect(oversizeFileRun.stderr).toContain('size limit');

    const oversizeStdinRun = await runCli(
      ['--cache-dir', cacheDir, '--stdin'],
      oversizePayload,
    );
    expect(oversizeStdinRun.exitCode).toBe(1);
    expect(oversizeStdinRun.stderr).toContain('size limit');
  });

  it('is safe under concurrent seeding of overlapping digests across multiple cache instances', async () => {
    const pkgA = await makeArchive('ext-concurrent-a');
    const pkgB = await makeArchive('ext-concurrent-b');
    const pkgC = await makeArchive('ext-concurrent-c');
    const cacheDir = path.join(temporary, 'cache');
    const entries = [
      { digest: pkgA.digest, archivePath: pkgA.archivePath },
      { digest: pkgB.digest, archivePath: pkgB.archivePath },
      { digest: pkgC.digest, archivePath: pkgC.archivePath },
    ];

    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        seedManagedExtensionCache(cacheDir, entries),
      ),
    );
    for (const result of results) {
      expect(result.failed).toEqual([]);
      expect(result.seeded.length + result.reused.length).toBe(3);
    }

    const reader = new ManagedExtensionCache(cacheDir);
    for (const pkg of [pkgA, pkgB, pkgC]) {
      await expect(
        reader.verifyMaterialized(pkg.digest, reader.snapshotPath(pkg.digest)),
      ).resolves.toBeUndefined();
    }
  });
});
