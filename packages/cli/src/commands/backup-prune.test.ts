/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  DirectoryBackupStorage,
  repositoryRoot,
} from '@qwen-code/serve/backup/directory.js';
import { BackupService } from '@qwen-code/serve/backup/engine.js';
import { spaceStats } from '@qwen-code/serve/backup/space-stats.js';
import {
  repository,
  runBackup,
  setupBackup,
} from '../test-utils/backup-fixture.js';
import { previewPrune } from './backup-prune.js';

async function fixture() {
  const { target, key } = await setupBackup();
  await runBackup(key, 'init', '--to', target);
  const service = await BackupService.open(
    await DirectoryBackupStorage.open({
      directory: target,
      repositoryId: repository,
      protectedRoots: [],
    }),
    repository,
    await readFile(key),
  );
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const create = async (time: number, ...sources: string[]) => {
    vi.setSystemTime(time);
    const { snapshotId } = await service.create(
      sources.map((source) => ({ source, path: source, data: Buffer.of(1) })),
    );
    return { snapshotId, logicalBytes: sources.length };
  };
  const prune = (...args: string[]) =>
    runBackup(key, 'prune', '--from', target, ...args);
  return { target, create, prune };
}

it('requires one explicit preview and a canonical positive safe count', async () => {
  const { target, prune } = await fixture();
  const open = vi.spyOn(DirectoryBackupStorage, 'open');
  const count = ['--keep-last', '1'];
  const valid = ['--dry-run', ...count];
  for (const args of [
    count,
    ['--dry-run'],
    ['--no-dry-run', ...count],
    ['--dry-run=false', ...count],
    ['--dry-run=1', ...count],
    ['--dry-run=', ...count],
    ['--dry-run', ...valid],
    ['--dry-run=false', ...valid],
    ['--no-dry-run', ...valid],
    [...valid, '--dryRun'],
    [...valid, '--apply'],
    [...valid, '--from', target],
    [...valid, '--keep-last=2'],
    [...valid, '--keepLast=2'],
    [...valid, '--keep--last=2'],
    [...valid, '--keep-last.value=2'],
  ]) {
    await expect(prune(...args)).rejects.toThrow();
  }
  for (const value of [
    '',
    '0',
    '-1',
    '1.5',
    '1.0',
    '1e2',
    '0x10',
    '01',
    '+1',
    ' 1',
    '1 ',
    'Infinity',
    '9007199254740992',
  ]) {
    await expect(prune('--dry-run', `--keep-last=${value}`)).rejects.toThrow(
      '--keep-last',
    );
  }
  expect(open).not.toHaveBeenCalled();
  const empty = await prune('--dry-run=true', '--keep-last=9007199254740991');
  expect(empty).toEqual({
    dryRun: true,
    keepLast: Number.MAX_SAFE_INTEGER,
    kept: [],
    candidates: [],
    dataBlocksVerified: false,
    warning: expect.stringMatching(
      /not checked.*reclaimable.*OSS billing.*not guaranteed safe to delete/,
    ),
  });
});

it('protects each source, ordinary-only snapshots and all latest ties', async () => {
  const { create, prune } = await fixture();
  const old = await create(1, 'global');
  const managed = await create(2, 'managed');
  const project = await create(3, 'project-memory');
  const user = await create(4, 'user-memory');
  const ordinary = await create(5, 'global');
  const tied = await create(5, 'global');
  const sessions = await create(6, 'global', 'sessions');
  const preview = () => prune('--dry-run', '--keep-last', '1');
  const ties = [ordinary, tied].sort((a, b) =>
    a.snapshotId < b.snapshotId ? 1 : a.snapshotId > b.snapshotId ? -1 : 0,
  );
  expect(await preview()).toMatchObject({
    candidates: [old],
    kept: [sessions, ...ties, user, project, managed],
  });
  const latest = await create(7, 'global');
  expect(await preview()).toMatchObject({
    candidates: [...ties, old],
    kept: [latest, sessions, user, project, managed],
  });
});

it('orders same-millisecond ties by descending code-point ID independent of locale', async () => {
  const collator = new Intl.Collator('da-DK');
  const spy = vi
    .spyOn(String.prototype, 'localeCompare')
    .mockImplementation(function (this: string, that: string) {
      return collator.compare(this, that);
    });
  try {
    const a = {
      snapshotId: `aa${'0'.repeat(30)}`,
      createdAt: '1970-01-01T00:00:00.001Z',
      sources: ['global'],
      fileCount: 1,
      logicalBytes: 7,
    };
    const b = {
      snapshotId: `ab${'0'.repeat(30)}`,
      createdAt: '1970-01-01T00:00:00.001Z',
      sources: ['global'],
      fileCount: 1,
      logicalBytes: 5,
    };
    const c = {
      snapshotId: `ac${'0'.repeat(30)}`,
      createdAt: '1970-01-01T00:00:00.002Z',
      sources: ['global'],
      fileCount: 1,
      logicalBytes: 3,
    };
    const keptTies = await previewPrune(
      { listStats: async () => spaceStats([b, a]) },
      1,
    );
    expect(keptTies.kept).toEqual([
      { snapshotId: b.snapshotId, logicalBytes: 5 },
      { snapshotId: a.snapshotId, logicalBytes: 7 },
    ]);
    expect(keptTies.candidates).toEqual([]);
    const candidateTies = await previewPrune(
      { listStats: async () => spaceStats([b, c, a]) },
      1,
    );
    expect(candidateTies.kept).toEqual([
      { snapshotId: c.snapshotId, logicalBytes: 3 },
    ]);
    expect(candidateTies.candidates).toEqual([
      { snapshotId: b.snapshotId, logicalBytes: 5 },
      { snapshotId: a.snapshotId, logicalBytes: 7 },
    ]);
    expect(spy).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
});

it('uses the Nth newest time, never an ID, as the cutoff', async () => {
  const { create, prune } = await fixture();
  const old = await create(1, 'global');
  const a = await create(2, 'global');
  const b = await create(2, 'global');
  const latest = await create(3, 'global');
  const get = vi.spyOn(DirectoryBackupStorage.prototype, 'get');
  const report = await prune('--dry-run', '--keep-last', '2');
  expect(report.candidates).toEqual([old]);
  expect(report.kept).toHaveLength(3);
  expect(report.kept).toEqual(expect.arrayContaining([a, b, latest]));
  expect(get.mock.calls.map(([key]) => key)).toEqual([
    'repository.json',
    ...[old, a, b, latest]
      .map(({ snapshotId }) => `snapshots/${snapshotId}.enc`)
      .sort(),
  ]);
  expect((await prune('--dry-run', '--keep-last', '5')).candidates).toEqual([]);
});

it('fails without partial output on a future or corrupt manifest', async () => {
  const { target, create, prune } = await fixture();
  const first = await create(1, 'global');
  const second = await create(2, 'global');
  const preview = () => prune('--dry-run', '--keep-last', '1');
  vi.mocked(process.stdout.write).mockClear();
  vi.setSystemTime(1);
  await expect(preview()).rejects.toThrow('creation time');
  vi.setSystemTime(2);
  const last = [first.snapshotId, second.snapshotId].sort()[1];
  await writeFile(
    join(repositoryRoot(target, repository), 'snapshots', `${last}.enc`),
    'broken',
  );
  await expect(preview()).rejects.toThrow('preview retention');
  expect(process.stdout.write).not.toHaveBeenCalled();
});

it.each([['unknown'], ['managed', 'global']])(
  'rejects unexpected source combinations starting with %s',
  async (...sources) => {
    const { create, prune } = await fixture();
    await create(1, ...sources);
    await expect(prune('--dry-run', '--keep-last', '1')).rejects.toThrow(
      'Unexpected backup sources',
    );
  },
);
