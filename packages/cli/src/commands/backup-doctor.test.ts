/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { DirectoryBackupStorage } from '@qwen-code/serve/backup/directory.js';
import {
  repository,
  runBackup,
  setupBackup,
} from '../test-utils/backup-fixture.js';

async function fixture() {
  const previous = process.exitCode;
  onTestFinished(() => {
    process.exitCode = previous;
  });
  const { root, target, key, home } = await setupBackup();
  await runBackup(key, 'init', '--to', target);
  return {
    root,
    home,
    repo: path.join(target, 'qwen-code', repository),
    create: () => runBackup(key, 'create', '--to', target),
    doctor: (...args: string[]) =>
      runBackup(key, 'doctor', '--from', target, ...args),
  };
}

it.skipIf(process.platform !== 'linux')(
  'counts only unpublished block-only directories, without touching blocks',
  async () => {
    const { repo, create, doctor } = await fixture();
    const { snapshotId } = await create();
    const dir = (id: string) => path.join(repo, 'objects', id.repeat(32));
    const block = (id: string) => path.join(dir(id), '0'.repeat(32));
    for (const id of 'abcdef') {
      await fs.mkdir(dir(id));
      if (id !== 'f') await fs.writeFile(block(id), 'published');
    }
    await fs.writeFile(path.join(dir('a'), '1'.repeat(32)), 'second');
    await fs.writeFile(path.join(dir('b'), 'other'), 'unknown');
    await fs.symlink(block('a'), path.join(dir('c'), '1'.repeat(32)));
    await fs.link(block('d'), path.join(dir('d'), '1'.repeat(32)));
    expect(await doctor()).toMatchObject({
      ok: false,
      integrity: 'verified',
      publication: { candidates: 0, orphanCandidates: 2 },
    });
    expect(process.exitCode).toBe(1);
    const broken = `${'e'.repeat(32)}.enc`;
    await fs.writeFile(path.join(repo, 'snapshots', broken), 'broken');
    expect(await doctor()).toMatchObject({
      verified: 1,
      failedSnapshotIds: ['e'.repeat(32)],
      publication: { orphanCandidates: 1 },
    });
    const temp = path.join(
      dir('a'),
      '.pending-12345678-abcd-4567-8901-123456789abc',
    );
    await fs.writeFile(temp, 'active');
    expect((await doctor()).publication).toMatchObject({
      candidates: 1,
      orphanCandidates: 0,
    });
    expect(await fs.readFile(temp, 'utf8')).toBe('active');
    expect(await fs.readFile(block('a'), 'utf8')).toBe('published');
    expect(await fs.readlink(path.join(dir('c'), '1'.repeat(32)))).toBe(
      block('a'),
    );
    expect((await fs.readdir(path.join(repo, 'snapshots'))).sort()).toEqual(
      [`${snapshotId}.enc`, broken].sort(),
    );
  },
);

it.skipIf(process.platform !== 'linux')(
  'makes no orphan judgment when a subsequent page fails',
  async () => {
    const { repo, create, doctor } = await fixture();
    const { snapshotId } = await create();
    const key = `snapshots/${snapshotId}.enc`;
    await fs.cp(
      path.join(repo, 'objects', snapshotId),
      path.join(repo, 'objects', 'a'.repeat(32)),
      { recursive: true },
    );
    vi.spyOn(DirectoryBackupStorage.prototype, 'list')
      .mockResolvedValueOnce({ keys: [key], nextCursor: key })
      .mockRejectedValueOnce(new Error('incomplete'));
    expect(await doctor()).toMatchObject({
      ok: false,
      verified: 1,
      listingComplete: false,
      publication: { orphanCandidates: 'unknown' },
    });
  },
);

it('does not certify an empty repository', async () => {
  const { doctor } = await fixture();
  expect(await doctor()).toMatchObject({ ok: false, integrity: 'empty' });
  expect(process.exitCode).toBe(1);
});

it.skipIf(process.platform !== 'linux')(
  'continues past linked and corrupt manifests and detects a damaged last block',
  async () => {
    const { repo, home, create, doctor } = await fixture();
    await fs.writeFile(
      path.join(home, 'QWEN.md'),
      Buffer.alloc(5 * 1024 * 1024),
    );
    await create();
    await create();
    const [bad, good] = (await fs.readdir(path.join(repo, 'objects'))).sort();
    const objects = path.join(repo, 'objects', bad);
    const blocks = await fs.readdir(objects);
    const last = [];
    for (const name of blocks) {
      const file = path.join(objects, name);
      const { size } = await fs.stat(file);
      if (size > 1024 * 1024 && size < 2 * 1024 * 1024) last.push(file);
    }
    expect(last).toHaveLength(1);
    await fs.truncate(last[0], 1);
    const linked = '0'.repeat(32);
    const corrupt = '1'.repeat(32);
    const manifest = (id: string) => path.join(repo, 'snapshots', `${id}.enc`);
    await fs.symlink(manifest(good), manifest(linked));
    await fs.writeFile(manifest(corrupt), 'private text');
    const report = await doctor();
    expect(report).toMatchObject({
      ok: false,
      integrity: 'failed',
      verified: 1,
      failedSnapshotIds: [linked, corrupt, bad].sort(),
      applicationRestart: 'not-checked',
      restore: 'not-requested',
    });
    expect(process.exitCode).toBe(1);
    expect(await fs.readlink(manifest(linked))).toBe(manifest(good));
    expect((await fs.stat(last[0])).size).toBe(1);
    expect(JSON.stringify(report)).not.toContain('private text');
  },
);

it.skipIf(process.platform !== 'linux')(
  'limits residue hints to explicit directories without following links or removing files',
  async () => {
    const { root, repo, create, doctor } = await fixture();
    await create();
    const parent = path.join(root, 'parent');
    const staging = path.join(parent, '.qwen-restore-abc123');
    await fs.mkdir(staging, { recursive: true });
    const marker = path.join(staging, 'INCOMPLETE');
    await fs.writeFile(marker, 'secret destination');
    const check = (dir: string) => doctor('--restore-parent', dir);
    expect(await doctor()).toMatchObject({
      ok: true,
      restore: 'not-requested',
    });
    const pending = path.join(
      repo,
      'snapshots',
      '.pending-12345678-abcd-4567-8901-123456789abc',
    );
    await fs.writeFile(pending, 'pending');
    expect(await check(parent)).toMatchObject({
      ok: false,
      integrity: 'verified',
      publication: { candidates: 1 },
      restore: { candidates: 1, incompleteMarkers: 1 },
    });
    expect(await fs.readFile(marker, 'utf8')).toBe('secret destination');
    expect(await fs.readFile(pending, 'utf8')).toBe('pending');
    expect((await check(root)).restore).toBe('incomplete');
    await fs.symlink(staging, path.join(parent, '.qwen-restore-def456'));
    expect((await check(parent)).restore).toBe('incomplete');
    await fs.symlink(parent, path.join(root, 'alias'));
    expect((await check(path.join(root, 'alias'))).restore).toBe('incomplete');
  },
);
