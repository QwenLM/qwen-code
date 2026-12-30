/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { promises as fs, ReadStream } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import * as tar from 'tar';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MANAGED_EXTENSION_ARCHIVE_MAX_BYTES,
  ManagedExtensionCache,
  resolveManagedExtensionConfigurationDirectory,
} from './managed-extension-cache.js';
import {
  MAX_SEED_MANIFEST_BYTES,
  MAX_SEED_PACKAGES,
  parseSeedExtensionCacheArgs,
  parseSeedExtensionCacheManifest,
  runSeedExtensionCacheCli,
  SEED_EXTENSION_CACHE_EXIT_MISSING,
  seedManagedExtensionCache,
} from './managed-extension-cache-seed.js';
import { ManagedExtensionRuntime } from './managed-extension-runtime.js';
import * as noFollowOpen from './no-follow-open.js';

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
  stdinInput?: string | Readable,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
  stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
  let exitCode = 0;
  const stdin =
    typeof stdinInput === 'string'
      ? Readable.from([Buffer.from(stdinInput, 'utf8')])
      : (stdinInput ?? Readable.from([]));
  await runSeedExtensionCacheCli(args, {
    stdin,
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
  it('accepts --cache-dir with --manifest, --stdin, optional binding scope, and --help alone', () => {
    expect(parseSeedExtensionCacheArgs(['--help'])).toEqual({ help: true });
    expect(parseSeedExtensionCacheArgs(['-h'])).toEqual({ help: true });
    expect(
      parseSeedExtensionCacheArgs([
        '--cache-dir',
        '/var/cache/../cache/ext/',
        '--manifest',
        '/tmp/seed.json',
      ]),
    ).toEqual({
      cacheDir: path.resolve('/var/cache/ext'),
      manifestPath: '/tmp/seed.json',
    });
    expect(
      parseSeedExtensionCacheArgs([
        '--cache-dir',
        '/var/cache/../cache/ext/',
        '--stdin',
      ]),
    ).toEqual({
      cacheDir: path.resolve('/var/cache/ext'),
      stdin: true,
    });
    const scope = {
      tenantId: 'tenant-1',
      workspaceId: 'ws-1',
      workspaceGeneration: '1',
    };
    const expectedScopeHash = createHash('sha256')
      .update(['tenant-1', 'ws-1', '1'].join('\0'))
      .digest('hex');
    const expectedScopedDir = path.join(
      path.resolve('/var/cache/root'),
      expectedScopeHash,
      'packages',
    );
    expect(
      parseSeedExtensionCacheArgs([
        '--cache-dir',
        '/var/cache/../cache/root/',
        '--tenant-id',
        scope.tenantId,
        '--workspace-id',
        scope.workspaceId,
        '--workspace-generation',
        scope.workspaceGeneration,
        '--stdin',
      ]),
    ).toEqual({
      cacheDir: expectedScopedDir,
      scopeRoot: path.resolve('/var/cache/root'),
      stdin: true,
    });
    expect(
      parseSeedExtensionCacheArgs([
        '--cache-dir',
        '/var/cache/../cache/root/',
        '--tenant-id',
        scope.tenantId,
        '--workspace-id',
        scope.workspaceId,
        '--workspace-generation',
        scope.workspaceGeneration,
        '--manifest',
        '/tmp/seed.json',
      ]),
    ).toEqual({
      cacheDir: expectedScopedDir,
      scopeRoot: path.resolve('/var/cache/root'),
      manifestPath: '/tmp/seed.json',
    });
  });

  const scopedArgs = (t: string, w: string, g: string) => [
    '--cache-dir',
    '/var/cache/ext',
    '--tenant-id',
    t,
    '--workspace-id',
    w,
    '--workspace-generation',
    g,
    '--stdin',
  ];

  it.each([
    [[]],
    [['--cache-dir']],
    [['--stdin']],
    [['--cache-dir', '/var/cache/ext']],
    [['--cache-dir', 'relative/path', '--stdin']],
    [['--cache-dir', '/var/cache/\0ext', '--stdin']],
    [['--cache-dir', '/var/cache/ext', '--manifest', '']],
    [['--cache-dir', '/var/cache/ext', '--manifest', '/tmp/a\0b']],
    [['--cache-dir', '/var/cache/ext', '--manifest', '/tmp/a', '--stdin']],
    [['--cache-dir', '/var/cache/a', '--cache-dir', '/var/cache/b', '--stdin']],
    [
      [
        '--cache-dir',
        '/var/cache/ext',
        '--manifest',
        '/tmp/a',
        '--manifest',
        '/tmp/b',
      ],
    ],
    [['--cache-dir', '/var/cache/ext', '--stdin', '--stdin']],
    [['--cache-dir', '/var/cache/ext', '--stdin', '--unknown']],
    [['--cache-dir', '/var/cache/ext', '--stdin', 'extra']],
    [['--help', '--help']],
    [['--help', '--stdin']],
    [['--cache-dir', '/var/cache/ext', '--help']],
    [['--manifest', '/tmp/a', '--help']],
    [['--cache-dir', '/var/cache/ext', '--tenant-id', 't1', '--stdin']],
    [
      [
        '--cache-dir',
        '/var/cache/ext',
        '--tenant-id',
        't1',
        '--workspace-id',
        'ws1',
        '--stdin',
      ],
    ],
    [['--tenant-id', 't2', ...scopedArgs('t1', 'ws1', '1')]],
    [scopedArgs('t1\0x', 'ws1', '1')],
    [scopedArgs(' ', 'ws1', '1')],
    [scopedArgs(' t1 ', 'ws1', '1')],
    [scopedArgs('t1', 'ws/bad', '1')],
    [scopedArgs('t1', 'ws1', 'gen-42')],
    [scopedArgs('t1', 'ws1', '0')],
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
    expect(() => parseSeedExtensionCacheManifest('[]')).toThrow('JSON object');
    expect(() => parseSeedExtensionCacheManifest('null')).toThrow(
      'JSON object',
    );
    expect(() => parseSeedExtensionCacheManifest('{}')).toThrow(
      'only a "packages"',
    );
    expect(() => parseSeedExtensionCacheManifest('{"packages":{}}')).toThrow(
      'array',
    );
    expect(() =>
      parseSeedExtensionCacheManifest('{"packages":[null]}'),
    ).toThrow('object');
    expect(() => parseSeedExtensionCacheManifest('{"packages":[[]]}')).toThrow(
      'object',
    );
    expect(() =>
      parseSeedExtensionCacheManifest(
        JSON.stringify({ packages: [{ digest: 123 }] }),
      ),
    ).toThrow('Invalid package digest');
    expect(() =>
      parseSeedExtensionCacheManifest(
        JSON.stringify({ packages: [{ digest: [validDigest] }] }),
      ),
    ).toThrow('Invalid package digest');
    expect(() =>
      parseSeedExtensionCacheManifest(
        JSON.stringify({ packages: [{ digest: 'A'.repeat(64) }] }),
      ),
    ).toThrow('Invalid package digest');
    expect(() =>
      parseSeedExtensionCacheManifest(
        JSON.stringify({
          packages: [{ digest: validDigest, archivePath: '' }],
        }),
      ),
    ).toThrow('absolute path');
    expect(() =>
      parseSeedExtensionCacheManifest(
        JSON.stringify({
          packages: [{ digest: validDigest, archivePath: '/tmp/a\0b.tar.gz' }],
        }),
      ),
    ).toThrow('absolute path');
    expect(() =>
      parseSeedExtensionCacheManifest(
        JSON.stringify({
          packages: [{ digest: validDigest, archivePath: 123 }],
        }),
      ),
    ).toThrow('absolute path');
    expect(
      parseSeedExtensionCacheManifest(
        JSON.stringify({
          packages: Array.from({ length: MAX_SEED_PACKAGES }, (_, i) => ({
            digest: i.toString(16).padStart(64, '0'),
          })),
        }),
      ),
    ).toHaveLength(MAX_SEED_PACKAGES);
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
    expect(SEED_EXTENSION_CACHE_EXIT_MISSING).toBe(2);
    const beforeSeed = await runCli(
      ['--cache-dir', cacheDir, '--stdin'],
      JSON.stringify({ packages: [{ digest: pkg.digest }] }),
    );
    expect(beforeSeed.exitCode).toBe(2);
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
    expect(mixed.exitCode).toBe(2);
    expect(JSON.parse(mixed.stdout)).toEqual({
      cacheDir: path.resolve(cacheDir),
      seeded: [],
      reused: [pkg.digest],
      missing: [missingDigest],
      failed: [],
    });

    // Exit code precedence: failed (1) wins over missing (2).
    const brokenDigest = 'e'.repeat(64);
    const failedAndMissing = await runCli(
      ['--cache-dir', cacheDir, '--stdin'],
      JSON.stringify({
        packages: [
          { digest: missingDigest },
          {
            digest: brokenDigest,
            archivePath: path.join(temporary, 'does-not-exist.tar.gz'),
          },
        ],
      }),
    );
    expect(failedAndMissing.exitCode).toBe(1);
    const precedenceSummary = JSON.parse(failedAndMissing.stdout);
    expect(precedenceSummary.missing).toEqual([missingDigest]);
    expect(precedenceSummary.failed).toHaveLength(1);
    expect(precedenceSummary.failed[0].digest).toBe(brokenDigest);
  });

  it('seeds worker-scoped cache directories directly probeable by ManagedExtensionRuntime', async () => {
    const pkg = await makeArchive('ext-scoped');
    const cacheRoot = path.join(temporary, 'worker-cache-root');
    const scope = {
      tenantId: 'tenant-alpha',
      workspaceId: 'workspace-beta',
      workspaceGeneration: '42',
    };

    const expectedScopeHash = createHash('sha256')
      .update(['tenant-alpha', 'workspace-beta', '42'].join('\0'))
      .digest('hex');
    const expectedConfigDir = path.join(cacheRoot, expectedScopeHash);
    expect(
      resolveManagedExtensionConfigurationDirectory(cacheRoot, scope),
    ).toBe(expectedConfigDir);

    const seeded = await runCli(
      [
        '--cache-dir',
        cacheRoot,
        '--tenant-id',
        scope.tenantId,
        '--workspace-id',
        scope.workspaceId,
        '--workspace-generation',
        scope.workspaceGeneration,
        '--stdin',
      ],
      JSON.stringify({
        packages: [{ digest: pkg.digest, archivePath: pkg.archivePath }],
      }),
    );
    expect(seeded.exitCode).toBe(0);
    expect(JSON.parse(seeded.stdout)).toMatchObject({
      cacheDir: path.join(expectedConfigDir, 'packages'),
      seeded: [pkg.digest],
      failed: [],
    });

    const runtime = new ManagedExtensionRuntime({
      executionMode: 'developer-process-group',
      directory: expectedConfigDir,
      admitted: async () => true,
      idle: () => true,
      compile: async () => {
        throw new Error('unexpected compile');
      },
      drain: async () => {},
      install: async () => {},
    });
    expect(await runtime.cache.probe([pkg.digest])).toEqual({
      present: [pkg.digest],
      missing: [],
    });
  });

  it('handles --help, invalid arguments, and malformed manifest JSON through the CLI entrypoint', async () => {
    const help = await runCli(['--help']);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain('Usage:');
    expect(help.stderr).toBe('');

    const badArgs = await runCli(['--cache-dir', '/tmp/x']);
    expect(badArgs.exitCode).toBe(1);
    expect(badArgs.stderr).toContain('Usage:');

    const uncreated = path.join(temporary, 'uncreated-cache');
    const badJson = await runCli(['--cache-dir', uncreated, '--stdin'], '{bad');
    expect(badJson.exitCode).toBe(1);
    expect(badJson.stderr).toContain('JSON');
    await expect(fs.lstat(uncreated)).rejects.toThrow();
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
    expect(
      (await fs.readdir(path.join(cacheDir, 'materialized'))).sort(),
    ).toEqual([pkg.digest, `${pkg.digest}.integrity`].sort());

    // An unrepairable directory occupying materialized/<digest>.integrity must fail
    // closed (exit 1, reported in failed, never seeded) in both repair and upload modes.
    const integrityPath = `${cache.snapshotPath(pkg.digest)}.integrity`;
    await fs.rm(integrityPath, { force: true });
    await fs.mkdir(integrityPath);
    const repairDirRun = await runCli(
      ['--cache-dir', cacheDir, '--stdin'],
      JSON.stringify({ packages: [{ digest: pkg.digest }] }),
    );
    expect(repairDirRun.exitCode).toBe(1);
    const repairDirSummary = JSON.parse(repairDirRun.stdout);
    expect(repairDirSummary.seeded).toEqual([]);
    expect(repairDirSummary.reused).toEqual([]);
    expect(repairDirSummary.failed).toHaveLength(1);
    expect(repairDirSummary.failed[0].digest).toBe(pkg.digest);

    const pkg2 = await makeArchive('ext-integrity-dir');
    const integrityDir2 = `${cache.snapshotPath(pkg2.digest)}.integrity`;
    await fs.mkdir(integrityDir2, { recursive: true });
    const uploadDirRun = await runCli(
      ['--cache-dir', cacheDir, '--stdin'],
      JSON.stringify({
        packages: [{ digest: pkg2.digest, archivePath: pkg2.archivePath }],
      }),
    );
    expect(uploadDirRun.exitCode).toBe(1);
    const uploadDirSummary = JSON.parse(uploadDirRun.stdout);
    expect(uploadDirSummary.seeded).toEqual([]);
    expect(uploadDirSummary.failed).toHaveLength(1);
    expect(uploadDirSummary.failed[0].digest).toBe(pkg2.digest);
  });

  it('enforces digest, archive-safety, and symlink protections fail-closed', async () => {
    const good = await makeArchive('ext-good');
    const unsafe = await makeArchive('ext-symlink', { symlink: true });
    const cacheDir = path.join(temporary, 'cache');

    // Digest mismatch, unsafe symlink tarball, symlink/empty/directory/trailing-slash archivePath fail cleanly.
    const linkedArchive = path.join(temporary, 'linked.tar.gz');
    await fs.symlink(good.archivePath, linkedArchive);
    const emptyArchive = path.join(temporary, 'empty.tar.gz');
    await fs.writeFile(emptyArchive, '');
    const dirArchive = path.join(temporary, 'dir.tar.gz');
    await fs.mkdir(dirArchive);
    const badDigest = '0'.repeat(64);
    const emptyDigest = '1'.repeat(64);
    const dirDigest = '2'.repeat(64);
    const trailingDigest = '3'.repeat(64);
    const result = await runCli(
      ['--cache-dir', cacheDir, '--stdin'],
      JSON.stringify({
        packages: [
          { digest: badDigest, archivePath: good.archivePath },
          { digest: unsafe.digest, archivePath: unsafe.archivePath },
          { digest: good.digest, archivePath: linkedArchive },
          { digest: emptyDigest, archivePath: emptyArchive },
          { digest: dirDigest, archivePath: dirArchive },
          { digest: trailingDigest, archivePath: `${good.archivePath}/` },
        ],
      }),
    );
    expect(result.exitCode).toBe(1);
    const summary = JSON.parse(result.stdout);
    expect(summary.seeded).toEqual([]);
    expect(summary.failed).toHaveLength(6);
    expect(
      summary.failed.find((f: { digest: string }) => f.digest === emptyDigest)
        ?.error,
    ).toContain('empty');
    expect(
      summary.failed.find((f: { digest: string }) => f.digest === dirDigest)
        ?.error,
    ).toContain('non-symlink');
    expect(
      summary.failed.find(
        (f: { digest: string }) => f.digest === trailingDigest,
      )?.error,
    ).toContain('non-symlink');
    expect(await fs.readdir(cacheDir)).toEqual([]);

    // Direct callers passing empty or relative cacheDir fail closed without writing to cwd.
    await expect(seedManagedExtensionCache('', [])).rejects.toThrow(
      'Cache directory must be an absolute path.',
    );
    await expect(
      seedManagedExtensionCache('relative-cache', []),
    ).rejects.toThrow('Cache directory must be an absolute path.');

    // Failed upload on invalid digest still destroys the opened archive stream.
    const destroySpy = vi.spyOn(ReadStream.prototype, 'destroy');
    try {
      const invalidDigestRes = await seedManagedExtensionCache(cacheDir, [
        { digest: 'A'.repeat(64), archivePath: good.archivePath },
      ]);
      expect(invalidDigestRes.failed).toHaveLength(1);
      expect(destroySpy).toHaveBeenCalled();
    } finally {
      destroySpy.mockRestore();
    }

    // Fail closed when openNoFollowRegularFileForRead reports an unverifiable swap.
    const unverifiableSpy = vi
      .spyOn(noFollowOpen, 'openNoFollowRegularFileForRead')
      .mockResolvedValueOnce({ ok: false, kind: 'unverifiable' });
    try {
      const unverifiableManifest = await runCli([
        '--cache-dir',
        cacheDir,
        '--manifest',
        path.join(temporary, 'swapped-manifest.json'),
      ]);
      expect(unverifiableManifest.exitCode).toBe(1);
      expect(unverifiableManifest.stderr).toContain('non-symlink');
    } finally {
      unverifiableSpy.mockRestore();
    }

    // Oversized archive (> MANAGED_EXTENSION_ARCHIVE_MAX_BYTES) fails early via stat before upload.
    const oversizeArchive = path.join(temporary, 'oversize-archive.tar.gz');
    await fs.writeFile(oversizeArchive, '');
    await fs.truncate(oversizeArchive, MANAGED_EXTENSION_ARCHIVE_MAX_BYTES + 1);
    const uploadSpy = vi.spyOn(ManagedExtensionCache.prototype, 'upload');
    try {
      const oversizeArchiveRes = await seedManagedExtensionCache(cacheDir, [
        { digest: '4'.repeat(64), archivePath: oversizeArchive },
      ]);
      expect(oversizeArchiveRes.failed).toHaveLength(1);
      expect(oversizeArchiveRes.failed[0]!.error).toContain('size limit');
      expect(uploadSpy).not.toHaveBeenCalled();
      expect(await fs.readdir(cacheDir)).toEqual([]);
    } finally {
      uploadSpy.mockRestore();
    }

    // Missing and directory --manifest paths report distinct fail-closed errors without spies.
    const missingManifestRun = await runCli([
      '--cache-dir',
      cacheDir,
      '--manifest',
      path.join(temporary, 'missing-manifest.json'),
    ]);
    expect(missingManifestRun.exitCode).toBe(1);
    expect(missingManifestRun.stdout).toBe('');
    expect(missingManifestRun.stderr).toContain('Seed manifest file not found');

    const dirManifest = path.join(temporary, 'dir-manifest.json');
    await fs.mkdir(dirManifest);
    const dirManifestRun = await runCli([
      '--cache-dir',
      cacheDir,
      '--manifest',
      dirManifest,
    ]);
    expect(dirManifestRun.exitCode).toBe(1);
    expect(dirManifestRun.stdout).toBe('');
    expect(dirManifestRun.stderr).toContain('non-symlink');

    // Symlink cacheDir is refused fail-closed in both direct and binding-scope modes.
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
    expect(await fs.readdir(realTarget)).toEqual([]);

    const scopedSymlinkRun = await runCli(
      [
        '--cache-dir',
        symlinkCacheDir,
        '--tenant-id',
        't1',
        '--workspace-id',
        'ws1',
        '--workspace-generation',
        '1',
        '--stdin',
      ],
      JSON.stringify({
        packages: [{ digest: good.digest, archivePath: good.archivePath }],
      }),
    );
    expect(scopedSymlinkRun.exitCode).toBe(1);
    expect(scopedSymlinkRun.stderr).toContain('non-symlink');
    expect(await fs.readdir(realTarget)).toEqual([]);

    // Intermediate symlink at <cacheRoot>/<scopeHash> is also refused fail-closed.
    const realScopeRoot = path.join(temporary, 'real-scope-root');
    await fs.mkdir(realScopeRoot);
    const scopeHash = createHash('sha256')
      .update(['t1', 'ws1', '1'].join('\0'))
      .digest('hex');
    await fs.symlink(realTarget, path.join(realScopeRoot, scopeHash));
    const intermediateSymlinkRun = await runCli(
      [
        '--cache-dir',
        realScopeRoot,
        '--tenant-id',
        't1',
        '--workspace-id',
        'ws1',
        '--workspace-generation',
        '1',
        '--stdin',
      ],
      JSON.stringify({
        packages: [{ digest: good.digest, archivePath: good.archivePath }],
      }),
    );
    expect(intermediateSymlinkRun.exitCode).toBe(1);
    expect(intermediateSymlinkRun.stderr).toContain('non-symlink');
    expect(await fs.readdir(realTarget)).toEqual([]);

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

    // Exact MAX_SEED_MANIFEST_BYTES stdin payload succeeds; multi-chunk oversize destroys stream.
    const exactBase = '{"packages":[]}';
    const exactPayload = `${exactBase}${' '.repeat(MAX_SEED_MANIFEST_BYTES - Buffer.byteLength(exactBase))}`;
    const exactStdinRun = await runCli(
      ['--cache-dir', cacheDir, '--stdin'],
      exactPayload,
    );
    expect(exactStdinRun.exitCode).toBe(0);

    let pulledChunks = 0;
    const chunkSize = 256 * 1024;
    const multiChunkOversize = new Readable({
      read() {
        pulledChunks += 1;
        this.push(Buffer.alloc(chunkSize, 0x20));
      },
    });
    const oversizeStdinRun = await runCli(
      ['--cache-dir', cacheDir, '--stdin'],
      multiChunkOversize,
    );
    expect(oversizeStdinRun.exitCode).toBe(1);
    expect(oversizeStdinRun.stderr).toContain('size limit');
    expect(multiChunkOversize.destroyed).toBe(true);
    expect(pulledChunks).toBeLessThanOrEqual(
      Math.ceil((MAX_SEED_MANIFEST_BYTES + 1) / chunkSize) + 2,
    );

    // On POSIX, a regular filename ending with '\' is valid for manifest and archive paths.
    if (process.platform !== 'win32') {
      const backslashArchive = path.join(temporary, 'ext-bs\\');
      await fs.copyFile(good.archivePath, backslashArchive);
      const backslashManifest = path.join(temporary, 'manifest-bs\\');
      await fs.writeFile(
        backslashManifest,
        JSON.stringify({
          packages: [{ digest: good.digest, archivePath: backslashArchive }],
        }),
        'utf8',
      );
      const bsCacheDir = path.join(temporary, 'bs-cache');
      const bsRun = await runCli([
        '--cache-dir',
        bsCacheDir,
        '--manifest',
        backslashManifest,
      ]);
      expect(bsRun.exitCode).toBe(0);
      expect(JSON.parse(bsRun.stdout).seeded).toEqual([good.digest]);
    }
  });

  it('continues processing beyond worker concurrency after an entry fails', async () => {
    const pkgs = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        makeArchive(`ext-batch-${i}`, { payload: `# batch ${i}\n` }),
      ),
    );
    const missingArchiveDigest = 'c'.repeat(64);
    const cacheDir = path.join(temporary, 'batch-cache');
    const result = await runCli(
      ['--cache-dir', cacheDir, '--stdin'],
      JSON.stringify({
        packages: [
          {
            digest: missingArchiveDigest,
            archivePath: path.join(temporary, 'missing-batch.tar.gz'),
          },
          ...pkgs.map((pkg) => ({
            digest: pkg.digest,
            archivePath: pkg.archivePath,
          })),
        ],
      }),
    );
    expect(result.exitCode).toBe(1);
    const summary = JSON.parse(result.stdout);
    expect(summary.seeded).toEqual(pkgs.map((pkg) => pkg.digest).sort());
    expect(summary.failed).toHaveLength(1);
    expect(summary.failed[0].digest).toBe(missingArchiveDigest);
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
    const digests = [pkgA.digest, pkgB.digest, pkgC.digest];
    expect((await fs.readdir(cacheDir)).sort()).toEqual(
      [...digests.map((d) => `${d}.tar.gz`), 'materialized'].sort(),
    );
    expect(
      (await fs.readdir(path.join(cacheDir, 'materialized'))).sort(),
    ).toEqual([...digests, ...digests.map((d) => `${d}.integrity`)].sort());
  });
});
