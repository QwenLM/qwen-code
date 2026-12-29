/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import * as tar from 'tar';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ManagedExtensionCache } from './managed-extension-cache.js';

let temporary: string;
beforeEach(async () => {
  temporary = await fs.mkdtemp(
    path.join(os.tmpdir(), 'managed-package-cache-'),
  );
});
afterEach(async () => {
  await fs.rm(temporary, { force: true, recursive: true });
});

async function archive(link = false) {
  const source = path.join(temporary, 'source');
  await fs.mkdir(source);
  await fs.writeFile(
    path.join(source, 'qwen-extension.json'),
    '{"name":"test"}',
  );
  await fs.mkdir(path.join(source, 'skills'));
  await fs.writeFile(path.join(source, 'skills', 'script.sh'), 'echo test');
  if (link) await fs.symlink('/etc/passwd', path.join(source, 'outside'));
  const file = path.join(temporary, 'package.tar.gz');
  await tar.c({ cwd: source, file, gzip: true }, ['.']);
  const bytes = await fs.readFile(file);
  return { bytes, digest: createHash('sha256').update(bytes).digest('hex') };
}

describe('ManagedExtensionCache', () => {
  it('retains full package resources and never replaces another materialization', async () => {
    const { bytes, digest } = await archive();
    const cache = new ManagedExtensionCache(path.join(temporary, 'cache'));
    await cache.upload(digest, Readable.from(bytes));
    const first = await cache.materialize(digest);
    expect(
      await fs.readFile(path.join(first, 'skills/script.sh'), 'utf8'),
    ).toBe('echo test');
    const [concurrentA, concurrentB] = await Promise.all([
      cache.materialize(digest),
      cache.materialize(digest),
    ]);
    expect(concurrentA).not.toBe(concurrentB);
    const second = await cache.materialize(digest);
    expect(second).not.toBe(first);
    expect(
      await fs.readFile(path.join(first, 'skills/script.sh'), 'utf8'),
    ).toBe('echo test');
  });

  it('repairs missing or drifted assets at the identical path only from a verified archive', async () => {
    const { bytes, digest } = await archive();
    const cache = new ManagedExtensionCache(path.join(temporary, 'cache'));
    await cache.upload(digest, Readable.from(bytes));
    const pinned = await cache.materialize(digest);
    await fs.rm(pinned, { recursive: true });
    await cache.restoreMaterialized(digest, pinned);
    await expect(
      cache.verifyMaterialized(digest, pinned),
    ).resolves.toBeUndefined();
    await fs.writeFile(path.join(pinned, 'skills/script.sh'), 'changed');
    await expect(cache.verifyMaterialized(digest, pinned)).rejects.toThrow(
      'drifted',
    );
    await cache.restoreMaterialized(digest, pinned);
    expect(
      await fs.readFile(path.join(pinned, 'skills/script.sh'), 'utf8'),
    ).toBe('echo test');
    const sibling = await cache.materialize(digest);
    await fs.writeFile(path.join(pinned, 'skills/script.sh'), 'changed again');
    await fs.writeFile(
      path.join(cache.directory, `${digest}.tar.gz`),
      'corrupt',
    );
    await expect(cache.restoreMaterialized(digest, pinned)).rejects.toThrow(
      'digest',
    );
    expect(
      await fs.readFile(path.join(pinned, 'skills/script.sh'), 'utf8'),
    ).toBe('changed again');
    await expect(
      cache.verifyMaterialized(digest, sibling),
    ).resolves.toBeUndefined();
    const outside = path.join(temporary, `${digest}-${'a'.repeat(36)}`);
    await fs.mkdir(outside);
    await expect(cache.restoreMaterialized(digest, outside)).rejects.toThrow(
      'scope',
    );
    expect(await fs.stat(outside)).toBeDefined();
  });

  it('rejects corrupt uploads without leaving a cache artifact', async () => {
    const { bytes } = await archive();
    const cachePath = path.join(temporary, 'cache');
    const cache = new ManagedExtensionCache(cachePath);
    await expect(
      cache.upload('0'.repeat(64), Readable.from(bytes)),
    ).rejects.toThrow('digest');
    expect(await fs.readdir(cachePath)).toEqual([]);
  });

  it('rejects links before materializing a directory', async () => {
    const { bytes, digest } = await archive(true);
    const cachePath = path.join(temporary, 'cache');
    const cache = new ManagedExtensionCache(cachePath);
    await expect(cache.upload(digest, Readable.from(bytes))).rejects.toThrow();
    expect(await fs.readdir(cachePath)).toEqual([]);
  });

  it('cleans up an interrupted stream', async () => {
    const cachePath = path.join(temporary, 'cache');
    const cache = new ManagedExtensionCache(cachePath);
    const stream = Readable.from(
      (async function* () {
        yield Buffer.from('partial');
        throw new Error('disconnected');
      })(),
    );
    await expect(cache.upload('0'.repeat(64), stream)).rejects.toThrow(
      'disconnected',
    );
    expect(await fs.readdir(cachePath)).toEqual([]);
  });

  it('probes cached packages and reuses pre-materialized templates while preserving isolation', async () => {
    const { bytes, digest } = await archive();
    const missingDigest = 'a'.repeat(64);
    const cachePath = path.join(temporary, 'cache');
    const cache = new ManagedExtensionCache(cachePath);
    await cache.upload(digest, Readable.from(bytes));

    const reportedTemplates = new Map<string, string>();
    const probed = await cache.probe([digest, missingDigest], {
      prematerialize: true,
      onTemplate: (id, dir) => {
        reportedTemplates.set(id, dir);
      },
    });
    expect(probed).toEqual({
      present: [digest],
      missing: [missingDigest],
    });
    const templateDir = path.join(cachePath, 'materialized', digest);
    expect(reportedTemplates.get(digest)).toBe(templateDir);
    expect((await fs.lstat(templateDir)).isDirectory()).toBe(true);

    // Mutating a materialized session copy must never corrupt the shared template or sibling copies.
    const first = await cache.materialize(digest);
    const second = await cache.materialize(digest);
    expect(first).not.toBe(second);
    await fs.writeFile(path.join(first, 'skills/script.sh'), 'mutated');
    expect(
      await fs.readFile(path.join(templateDir, 'skills/script.sh'), 'utf8'),
    ).toBe('echo test');
    expect(
      await fs.readFile(path.join(second, 'skills/script.sh'), 'utf8'),
    ).toBe('echo test');

    // A fresh cache instance reuses the on-disk pre-materialized template and detects archive corruption.
    const freshCache = new ManagedExtensionCache(cachePath);
    expect(await freshCache.probe([digest])).toEqual({
      present: [digest],
      missing: [],
    });
    const third = await freshCache.materialize(digest);
    expect(
      await fs.readFile(path.join(third, 'skills/script.sh'), 'utf8'),
    ).toBe('echo test');
    await fs.writeFile(path.join(cachePath, `${digest}.tar.gz`), 'corrupt');
    expect(await freshCache.probe([digest])).toEqual({
      present: [],
      missing: [digest],
    });
  });

  it('mounts workspace-scoped immutable snapshots without per-session clones and detects or repairs drift', async () => {
    const { bytes, digest } = await archive();
    const cachePath = path.join(temporary, 'cache');
    const cache = new ManagedExtensionCache(cachePath);
    await cache.upload(digest, Readable.from(bytes));

    const first = await cache.acquireSnapshot(digest);
    const second = await cache.acquireSnapshot(digest);
    const expectedSnapshot = path.join(cachePath, 'materialized', digest);
    expect(first).toBe(expectedSnapshot);
    expect(second).toBe(expectedSnapshot);
    expect(cache.isSharedSnapshot(digest, first)).toBe(true);
    expect(cache.isAnySharedSnapshot(first)).toBe(true);
    expect(cache.isMaterializedPath(digest, first)).toBe(true);

    // No per-session <digest>-<uuid> clone directories should be created.
    const topLevelEntries = await fs.readdir(cachePath);
    expect(
      topLevelEntries.filter((entry) => entry.startsWith(`${digest}-`)),
    ).toEqual([]);

    await expect(
      cache.verifyMaterialized(digest, first),
    ).resolves.toBeUndefined();

    // Tampering on disk while cached in verifiedTemplates is detected and
    // repaired directly by acquireSnapshot without a prior verifyMaterialized call.
    await fs.writeFile(path.join(first, 'skills/script.sh'), 'tampered-direct');
    const directlyRepaired = await cache.acquireSnapshot(digest);
    expect(directlyRepaired).toBe(expectedSnapshot);
    expect(
      await fs.readFile(
        path.join(directlyRepaired, 'skills/script.sh'),
        'utf8',
      ),
    ).toBe('echo test');

    // Tampering on disk fails closed during verification and is repaired by acquireSnapshot/restoreMaterialized.
    await fs.writeFile(path.join(first, 'skills/script.sh'), 'tampered');
    await expect(cache.verifyMaterialized(digest, first)).rejects.toThrow(
      'drifted',
    );
    const repaired = await cache.acquireSnapshot(digest);
    expect(repaired).toBe(expectedSnapshot);
    expect(
      await fs.readFile(path.join(repaired, 'skills/script.sh'), 'utf8'),
    ).toBe('echo test');

    // Missing snapshot is repaired at the exact same path by restoreMaterialized.
    await fs.rm(expectedSnapshot, { recursive: true, force: true });
    await expect(
      cache.verifyMaterialized(digest, expectedSnapshot),
    ).rejects.toThrow();
    await expect(
      cache.restoreMaterialized(digest, expectedSnapshot),
    ).resolves.toBeUndefined();
    expect(
      await fs.readFile(
        path.join(expectedSnapshot, 'skills/script.sh'),
        'utf8',
      ),
    ).toBe('echo test');

    // Corrupting the archive refuses repair without leaving a valid snapshot.
    await fs.writeFile(path.join(expectedSnapshot, 'skills/script.sh'), 'bad');
    await fs.writeFile(path.join(cachePath, `${digest}.tar.gz`), 'corrupt');
    await expect(
      cache.restoreMaterialized(digest, expectedSnapshot),
    ).rejects.toThrow('digest');
  });

  it('preserves existing valid archive inode on redundant upload and replaces corrupt archives', async () => {
    const { bytes, digest } = await archive();
    const cachePath = path.join(temporary, 'cache');
    const cacheA = new ManagedExtensionCache(cachePath);
    const cacheB = new ManagedExtensionCache(cachePath);
    const target = path.join(cachePath, `${digest}.tar.gz`);

    await cacheA.upload(digest, Readable.from(bytes));
    const before = await fs.lstat(target, { bigint: true });

    // A redundant upload of the same digest must not replace the existing valid inode.
    await cacheB.upload(digest, Readable.from(bytes));
    const after = await fs.lstat(target, { bigint: true });
    expect(after.ino).toBe(before.ino);
    expect(after.ctimeNs).toBe(before.ctimeNs);

    // Corrupting the existing archive causes a fresh upload to replace it cleanly.
    await fs.writeFile(target, 'corrupt');
    await cacheB.upload(digest, Readable.from(bytes));
    expect(await cacheA.hasArchive(digest)).toBe(true);
    const entries = await fs.readdir(cachePath);
    expect(entries).toEqual([`${digest}.tar.gz`]);
  });
});
