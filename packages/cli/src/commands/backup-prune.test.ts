/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstat, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import yargs from 'yargs';
import {
  DirectoryBackupStorage,
  repositoryRoot,
} from '@qwen-code/serve/backup/directory.js';
import { BackupService } from '@qwen-code/serve/backup/engine.js';
import { spaceStats } from '@qwen-code/serve/backup/space-stats.js';
import { BACKUP_SOURCES } from '@qwen-code/serve/backup/sources.js';
import {
  repository,
  runBackup,
  setupBackup,
} from '../test-utils/backup-fixture.js';
import { previewPrune, PreviewPolicyError } from './backup-prune.js';
import { backupCommand } from './backup.js';

async function fingerprint(dir: string) {
  const entries: string[] = [];
  async function walk(current: string): Promise<void> {
    for (const name of (await readdir(current)).sort()) {
      const file = join(current, name);
      const stat = await lstat(file);
      entries.push(
        `${file.slice(dir.length)} ${stat.isDirectory() ? 'd' : 'f'} ${stat.size} ${stat.nlink} ${stat.mode} ${stat.mtimeMs} ${stat.ctimeMs}`,
      );
      if (stat.isDirectory()) await walk(file);
    }
  }
  await walk(dir);
  return entries;
}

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
  return { target, key, create, prune };
}

it('requires one explicit preview and canonical positive safe retention counts', async () => {
  const { target, prune } = await fixture();
  const open = vi.spyOn(DirectoryBackupStorage, 'open');
  const count = ['--keep-last', '1'];
  const valid = ['--dry-run', ...count];
  for (const args of [
    count,
    ['--keep-daily', '1'],
    ['--keep-weekly', '1'],
    ['--keep-monthly', '1'],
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
    [...valid, 'extra'],
    [...valid, '--', 'extra'],
    ['--dry-run', '--keep-daily=1', '--keep-daily=1'],
    ['--dry-run', '--keep-weekly=1', '--keep-weekly=2'],
    ['--dry-run', '--keep-monthly=1', '--keep-monthly=2'],
    ['--dry-run', '--keepDaily=1'],
    ['--dry-run', '--keepWeekly=1'],
    ['--dry-run', '--keepMonthly=1'],
    ['--dry-run', '--keep--daily=1'],
    ['--dry-run', '--keep-daily.value=1'],
    ['--dry-run', '--no-keep-daily'],
    ['--dry-run', '--keep-daily', '--keep-last', '1'],
    ['--dry-run', '--keep-last', '1', '--keep-weekly'],
    ['--dry-run', '--keep-daily=1', '--keep-weekly=0'],
  ]) {
    await expect(prune(...args)).rejects.toThrow();
  }
  const flags = [
    '--keep-last',
    '--keep-daily',
    '--keep-weekly',
    '--keep-monthly',
  ];
  for (const flag of flags) {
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
      'NaN',
      '1_000',
      '9007199254740992',
    ]) {
      await expect(prune('--dry-run', `${flag}=${value}`)).rejects.toThrow(
        flag,
      );
    }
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
  const emptyGfs = await prune(
    '--dry-run',
    '--keep-daily=9007199254740991',
    '--keep-weekly=4',
    '--keep-monthly=12',
  );
  expect(emptyGfs).toEqual({
    dryRun: true,
    keepDaily: Number.MAX_SAFE_INTEGER,
    keepWeekly: 4,
    keepMonthly: 12,
    kept: [],
    candidates: [],
    dataBlocksVerified: false,
    warning: expect.stringMatching(
      /not checked.*reclaimable.*OSS billing.*not guaranteed safe to delete/,
    ),
  });
  for (const badPolicy of [
    {},
    { keepLast: 0 },
    { keepDaily: -1 },
    { keepWeekly: 1.5 },
    { keepMonthly: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    await expect(
      previewPrune({ listStats: async () => spaceStats([]) }, badPolicy),
    ).rejects.toThrow('Unexpected retention policy');
  }
});

it('rejects tokens after -- when required flags precede it before opening storage', async () => {
  const { target, key } = await fixture();
  const open = vi.spyOn(DirectoryBackupStorage, 'open');
  vi.mocked(process.stdout.write).mockClear();
  for (const tail of [
    ['extra'],
    ['--apply'],
    ['--dry-run=false'],
    ['extra1', 'extra2'],
  ]) {
    const runYargs = async () =>
      yargs([
        'backup',
        'prune',
        '--dry-run',
        '--keep-daily',
        '1',
        '--from',
        target,
        '--repository-id',
        repository,
        '--key-file',
        key,
        '--',
        ...tail,
      ])
        .command(backupCommand)
        .exitProcess(false)
        .fail((message, error) => {
          throw error ?? new Error(message);
        })
        .parseAsync();
    await expect(runYargs()).rejects.toThrow('Unexpected prune arguments');
  }
  expect(open).not.toHaveBeenCalled();
  expect(process.stdout.write).not.toHaveBeenCalled();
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
  expect(await prune('--dry-run', '--keep-daily', '1')).toMatchObject({
    keepDaily: 1,
    candidates: [old],
    kept: [sessions, ...ties, user, project, managed],
  });
  const latest = await create(7, 'global');
  expect(await preview()).toMatchObject({
    candidates: [...ties, old],
    kept: [latest, sessions, user, project, managed],
  });
  expect(await prune('--dry-run', '--keep-monthly', '1')).toMatchObject({
    keepMonthly: 1,
    candidates: [...ties, old],
    kept: [latest, sessions, user, project, managed],
  });
});

it('does not let a Managed snapshot displace the latest ordinary-only snapshot', async () => {
  const { create, prune } = await fixture();
  const ordinary = await create(1, 'global');
  const sessions = await create(2, 'global', 'sessions');
  const managed = await create(3, 'managed');
  for (const bucketArgs of [
    ['--keep-last', '1'],
    ['--keep-daily', '1'],
  ]) {
    const report = await prune('--dry-run', ...bucketArgs);
    expect(report.candidates).toEqual([]);
    expect(report.kept).toEqual([managed, sessions, ordinary]);
  }
});

it('does not let a sessions-only snapshot displace the latest ordinary-only snapshot', async () => {
  const { create, prune } = await fixture();
  const ordinary = await create(1, 'global');
  const mixed = await create(2, 'global', 'sessions');
  const sessionsOnly = await create(3, 'sessions');
  for (const bucketArgs of [
    ['--keep-last', '1'],
    ['--keep-daily', '1'],
  ]) {
    const report = await prune('--dry-run', ...bucketArgs);
    expect(report.candidates).toEqual([]);
    expect(report.kept).toEqual([sessionsOnly, mixed, ordinary]);
  }
});

it('samples the preview clock after listing so snapshots published during listing pass', async () => {
  const baseWarning =
    'Data blocks were not checked. Logical bytes do not estimate reclaimable space or OSS billing. Candidates are not guaranteed safe to delete.';
  let clock = 1000;
  const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
  try {
    const row = {
      snapshotId: 'b'.repeat(32),
      createdAt: '1970-01-01T00:00:01.500Z',
      sources: ['global'],
      fileCount: 1,
      logicalBytes: 1,
    };
    const report = await previewPrune(
      {
        listStats: async () => {
          clock = 2000;
          return spaceStats([row]);
        },
      },
      { keepLast: 1 },
    );
    expect(report.candidates).toEqual([]);
    expect(report.kept).toEqual([
      { snapshotId: row.snapshotId, logicalBytes: 1 },
    ]);
    expect(report.warning).toBe(
      `${baseWarning} Some snapshots have timestamps after the preview started (1 affected, first 1 shown: ${row.snapshotId}); verify their timestamps before relying on retention order.`,
    );

    clock = 1000;
    const equalRow = {
      ...row,
      snapshotId: 'd'.repeat(32),
      createdAt: '1970-01-01T00:00:01.000Z',
    };
    const equalReport = await previewPrune(
      {
        listStats: async () => {
          clock = 2000;
          return spaceStats([equalRow]);
        },
      },
      { keepLast: 1 },
    );
    expect(equalReport.warning).toBe(baseWarning);
    expect(equalReport.warning).not.toContain('after the preview started');

    clock = 1000;
    const earlier = {
      ...row,
      snapshotId: 'c'.repeat(32),
      createdAt: '1970-01-01T00:00:00.500Z',
    };
    const normalReport = await previewPrune(
      {
        listStats: async () => {
          clock = 2000;
          return spaceStats([earlier]);
        },
      },
      { keepLast: 1 },
    );
    expect(normalReport.warning).toBe(baseWarning);
    expect(normalReport.warning).not.toContain(earlier.snapshotId);

    clock = 1000;
    const many = Array.from({ length: 12 }, (_, index) => ({
      ...row,
      snapshotId: (index + 1).toString(16).padStart(32, '0'),
    }));
    const capped = await previewPrune(
      {
        listStats: async () => {
          clock = 2000;
          return spaceStats(many);
        },
      },
      { keepLast: 12 },
    );
    expect(capped.warning).toContain('(12 affected, first 10 shown:');
    expect(capped.warning.match(/[0-9a-f]{32}/g)).toHaveLength(10);
  } finally {
    spy.mockRestore();
  }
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
      { keepLast: 1 },
    );
    expect(keptTies.kept).toEqual([
      { snapshotId: b.snapshotId, logicalBytes: 5 },
      { snapshotId: a.snapshotId, logicalBytes: 7 },
    ]);
    expect(keptTies.candidates).toEqual([]);
    const candidateTies = await previewPrune(
      { listStats: async () => spaceStats([b, c, a]) },
      { keepLast: 1 },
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
  const { target, create, prune } = await fixture();
  const old = await create(1, 'global');
  const a = await create(2, 'global');
  const b = await create(2, 'global');
  const latest = await create(3, 'global');
  const get = vi.spyOn(DirectoryBackupStorage.prototype, 'get');
  const put = vi.spyOn(DirectoryBackupStorage.prototype, 'putIfAbsent');
  const root = repositoryRoot(target, repository);
  const before = await fingerprint(root);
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
  expect(put).not.toHaveBeenCalled();
  expect(await fingerprint(root)).toEqual(before);
  expect((await prune('--dry-run', '--keep-last', '5')).candidates).toEqual([]);
  const gfs = await prune(
    '--dry-run',
    '--keep-daily',
    '1',
    '--keep-weekly',
    '1',
    '--keep-monthly',
    '1',
  );
  expect(gfs.kept).toEqual([latest]);
  expect(gfs.candidates).toEqual(expect.arrayContaining([old, a, b]));
  expect(put).not.toHaveBeenCalled();
  expect(await fingerprint(root)).toEqual(before);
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

it('accepts every canonical backup source label', async () => {
  expect(BACKUP_SOURCES).toEqual([
    'global',
    'user-memory',
    'project-memory',
    'sessions',
    'managed',
  ]);
  for (const source of BACKUP_SOURCES) {
    const row = {
      snapshotId: 'a'.repeat(32),
      createdAt: '2026-01-01T00:00:00.000Z',
      sources: [source],
      fileCount: 1,
      logicalBytes: 1,
    };
    for (const policy of [{ keepLast: 1 }, { keepDaily: 1 }]) {
      const report = await previewPrune(
        { listStats: async () => spaceStats([row]) },
        policy,
      );
      expect(report.candidates).toEqual([]);
      expect(report.kept).toEqual([
        { snapshotId: row.snapshotId, logicalBytes: 1 },
      ]);
    }
  }
});

it.each([
  '1970-01-01T00:00:00.000Z',
  '2000-01-01T00:00:01Z',
  '2000-01-01T00:00:01.000+00:00',
])('rejects epoch or non-canonical timestamp %s', async (createdAt) => {
  const row = {
    snapshotId: 'a'.repeat(32),
    createdAt,
    sources: ['global'],
    fileCount: 1,
    logicalBytes: 1,
  };
  await expect(
    previewPrune({ listStats: async () => spaceStats([row]) }, { keepLast: 1 }),
  ).rejects.toBeInstanceOf(PreviewPolicyError);
  await expect(
    previewPrune(
      { listStats: async () => spaceStats([row]) },
      { keepWeekly: 1, keepMonthly: 1 },
    ),
  ).rejects.toThrow('creation time');
});
it('groups cross-year UTC ISO weeks correctly including 2026-12-31 / 2027-01-01 and 2024-12-30 / 2025-01-01', async () => {
  const { create, prune } = await fixture();
  // 2024-12-29 (Sun) = 2024-W52; 2024-12-30 (Mon)..2025-01-01 (Wed) = 2025-W01.
  const y24w52 = await create(
    Date.UTC(2024, 11, 29, 23, 59, 59, 999),
    'global',
  );
  const y25w01Mon = await create(Date.UTC(2024, 11, 30, 0, 0, 0, 0), 'global');
  const y25w01Tue = await create(
    Date.UTC(2024, 11, 31, 23, 59, 59, 999),
    'global',
  );
  const y25w01Wed = await create(Date.UTC(2025, 0, 1, 0, 0, 0, 0), 'global');
  // 2026-12-27 (Sun) = 2026-W52; 2026-12-28 (Mon)..2027-01-03 (Sun) = 2026-W53;
  // 2027-01-04 (Mon) = 2027-W01.
  const y26w52 = await create(
    Date.UTC(2026, 11, 27, 23, 59, 59, 999),
    'global',
  );
  const y26w53Mon = await create(Date.UTC(2026, 11, 28, 0, 0, 0, 0), 'global');
  const y26w53Thu = await create(
    Date.UTC(2026, 11, 31, 23, 59, 59, 999),
    'global',
  );
  const y26w53Fri = await create(Date.UTC(2027, 0, 1, 0, 0, 0, 0), 'global');

  // 2026-12-31 and 2027-01-01 share 2026-W53, so keep-weekly 2 reaches 2026-W52.
  expect(await prune('--dry-run', '--keep-weekly', '2')).toMatchObject({
    dryRun: true,
    keepWeekly: 2,
    kept: [y26w53Fri, y26w52],
    candidates: [y26w53Thu, y26w53Mon, y25w01Wed, y25w01Tue, y25w01Mon, y24w52],
  });

  // keep-weekly 4 selects 2026-W53, 2026-W52, 2025-W01, and 2024-W52 (skipping empty weeks).
  expect(await prune('--dry-run', '--keep-weekly', '4')).toMatchObject({
    kept: [y26w53Fri, y26w52, y25w01Wed, y24w52],
    candidates: [y26w53Thu, y26w53Mon, y25w01Tue, y25w01Mon],
  });

  const y26w53Sun = await create(
    Date.UTC(2027, 0, 3, 23, 59, 59, 999),
    'global',
  );
  const y27w01Mon = await create(Date.UTC(2027, 0, 4, 0, 0, 0, 0), 'global');
  expect(await prune('--dry-run', '--keep-weekly', '2')).toMatchObject({
    kept: [y27w01Mon, y26w53Sun],
    candidates: [
      y26w53Fri,
      y26w53Thu,
      y26w53Mon,
      y26w52,
      y25w01Wed,
      y25w01Tue,
      y25w01Mon,
      y24w52,
    ],
  });
});

it('handles leap-year February UTC daily, weekly and monthly buckets', async () => {
  const { create, prune } = await fixture();
  const feb28 = await create(Date.UTC(2024, 1, 28, 12, 0, 0, 0), 'global');
  const feb29Early = await create(Date.UTC(2024, 1, 29, 12, 0, 0, 0), 'global');
  const feb29Late = await create(
    Date.UTC(2024, 1, 29, 23, 59, 59, 999),
    'global',
  );
  const mar01 = await create(Date.UTC(2024, 2, 1, 0, 0, 0, 0), 'global');

  expect(await prune('--dry-run', '--keep-monthly', '2')).toMatchObject({
    keepMonthly: 2,
    kept: [mar01, feb29Late],
    candidates: [feb29Early, feb28],
  });
  expect(await prune('--dry-run', '--keep-daily', '2')).toMatchObject({
    keepDaily: 2,
    kept: [mar01, feb29Late],
    candidates: [feb29Early, feb28],
  });
  expect(await prune('--dry-run', '--keep-daily', '3')).toMatchObject({
    keepDaily: 3,
    kept: [mar01, feb29Late, feb28],
    candidates: [feb29Early],
  });
  // 2024-02-28 (Wed), 2024-02-29 (Thu), and 2024-03-01 (Fri) are all in 2024-W09.
  expect(await prune('--dry-run', '--keep-weekly', '1')).toMatchObject({
    keepWeekly: 1,
    kept: [mar01],
    candidates: [feb29Late, feb29Early, feb28],
  });
});

it('skips empty calendar buckets and keeps all same-millisecond ties per bucket', async () => {
  const { create, prune } = await fixture();
  const oldTieA = await create(Date.UTC(2025, 0, 5, 10, 0, 0, 0), 'global');
  const oldTieB = await create(Date.UTC(2025, 0, 5, 10, 0, 0, 0), 'global');
  const midEarlier = await create(Date.UTC(2025, 5, 12, 8, 0, 0, 0), 'global');
  const midTieA = await create(Date.UTC(2025, 5, 12, 18, 0, 0, 0), 'global');
  const midTieB = await create(Date.UTC(2025, 5, 12, 18, 0, 0, 0), 'global');
  const recent = await create(Date.UTC(2026, 2, 1, 0, 0, 0, 0), 'global');
  // Preview much later than the latest snapshot; empty months/days between are skipped.
  vi.setSystemTime(Date.UTC(2027, 0, 1, 12, 0, 0, 0));

  const midTies = [midTieA, midTieB].sort((a, b) =>
    a.snapshotId < b.snapshotId ? 1 : a.snapshotId > b.snapshotId ? -1 : 0,
  );
  const oldTies = [oldTieA, oldTieB].sort((a, b) =>
    a.snapshotId < b.snapshotId ? 1 : a.snapshotId > b.snapshotId ? -1 : 0,
  );
  expect(await prune('--dry-run', '--keep-daily', '2')).toMatchObject({
    kept: [recent, ...midTies],
    candidates: [midEarlier, ...oldTies],
  });
  expect(await prune('--dry-run', '--keep-weekly', '2')).toMatchObject({
    kept: [recent, ...midTies],
    candidates: [midEarlier, ...oldTies],
  });
  expect(await prune('--dry-run', '--keep-monthly', '2')).toMatchObject({
    kept: [recent, ...midTies],
    candidates: [midEarlier, ...oldTies],
  });
});

it('unions keep-last, keep-daily, keep-weekly and keep-monthly without short-circuiting', async () => {
  const { create, prune } = await fixture();
  const oct = await create(Date.UTC(2026, 9, 15, 10, 0, 0, 0), 'global');
  const novEarly = await create(Date.UTC(2026, 10, 10, 10, 0, 0, 0), 'global');
  const novLate = await create(Date.UTC(2026, 10, 20, 10, 0, 0, 0), 'global');
  const decW51 = await create(Date.UTC(2026, 11, 20, 10, 0, 0, 0), 'global');
  const dec30 = await create(Date.UTC(2026, 11, 30, 10, 0, 0, 0), 'global');
  const dec31 = await create(Date.UTC(2026, 11, 31, 16, 30, 0, 0), 'global');
  const jan01a = await create(Date.UTC(2027, 0, 1, 8, 0, 0, 0), 'global');
  const jan01b = await create(Date.UTC(2027, 0, 1, 10, 0, 0, 0), 'global');
  const jan01c = await create(Date.UTC(2027, 0, 1, 12, 0, 0, 0), 'global');

  // keep-last 2: jan01c, jan01b (uniquely keeps jan01b)
  // keep-daily 3: 2027-01-01 (jan01c), 2026-12-31 (dec31), 2026-12-30 (dec30; uniquely kept)
  // keep-weekly 2: 2026-W53 (jan01c), 2026-W51 (decW51; uniquely kept because dec30/dec31/jan01 share 2026-W53)
  // keep-monthly 3: 2027-01 (jan01c), 2026-12 (dec31), 2026-11 (novLate; uniquely kept)
  const report = await prune(
    '--dry-run',
    '--keep-last',
    '2',
    '--keep-daily',
    '3',
    '--keep-weekly',
    '2',
    '--keep-monthly',
    '3',
  );
  expect(report).toEqual({
    dryRun: true,
    keepLast: 2,
    keepDaily: 3,
    keepWeekly: 2,
    keepMonthly: 3,
    kept: [jan01c, jan01b, dec31, dec30, decW51, novLate],
    candidates: [jan01a, novEarly, oct],
    dataBlocksVerified: false,
    warning: expect.stringMatching(
      /not checked.*reclaimable.*OSS billing.*not guaranteed safe to delete/,
    ),
  });
});

it('rejects future, epoch or non-canonical timestamps under bucket rules with zero stdout', async () => {
  const { create, prune } = await fixture();
  await create(Date.UTC(2026, 0, 1, 12, 0, 0, 0), 'global');
  await create(Date.UTC(2026, 0, 2, 12, 0, 0, 0), 'global');
  vi.mocked(process.stdout.write).mockClear();
  vi.setSystemTime(Date.UTC(2026, 0, 2, 11, 59, 59, 999));
  await expect(prune('--dry-run', '--keep-daily', '1')).rejects.toThrow(
    'creation time',
  );
  expect(process.stdout.write).not.toHaveBeenCalled();

  vi.setSystemTime(Date.UTC(2026, 0, 3, 0, 0, 0, 0));
  for (const createdAt of [
    '1970-01-01T00:00:00.000Z',
    '2026-01-01T12:00:00Z',
    '2026-01-01T12:00:00.000+00:00',
  ]) {
    await expect(
      previewPrune(
        {
          listStats: async () =>
            spaceStats([
              {
                snapshotId: `aa${'0'.repeat(30)}`,
                createdAt,
                sources: ['global'],
                fileCount: 1,
                logicalBytes: 1,
              },
            ]),
        },
        { keepDaily: 1 },
      ),
    ).rejects.toThrow('Unexpected backup creation time');
  }
});
