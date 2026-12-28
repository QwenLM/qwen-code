/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import path from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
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
