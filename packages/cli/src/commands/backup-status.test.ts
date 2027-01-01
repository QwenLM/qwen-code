/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it, expect, onTestFinished, vi } from 'vitest';
import yargs from 'yargs';
import {
  DirectoryBackupStorage,
  repositoryRoot,
} from '@qwen-code/serve/backup/directory.js';
import { BackupService } from '@qwen-code/serve/backup/engine.js';
import { OssBackupStorage } from '@qwen-code/serve/backup/oss.js';
import {
  repository,
  runBackup,
  setupBackup,
} from '../test-utils/backup-fixture.js';
import { backupCommand } from './backup.js';
import { isHealthyBackupStatus, type BackupStatus } from './backup-status.js';

async function fixture() {
  const previous = process.exitCode;
  onTestFinished(() => {
    process.exitCode = previous;
  });
  const { root, target, key } = await setupBackup();
  await runBackup(key, 'init', '--to', target);
  return {
    root,
    target,
    key,
    create: () => runBackup(key, 'create', '--to', target),
    status: () => runBackup(key, 'status', '--from', target),
  };
}

it('distinguishes empty, partial and entirely unreadable repositories', async () => {
  const { create, status, target } = await fixture();
  expect(await status()).toEqual({
    verification: 'manifests-only',
    targets: [{ status: 'empty', snapshotCount: 0 }],
  });
  expect(process.exitCode).toBe(1);
  process.exitCode = 0;
  const first = await create();
  const second = await create();
  const get = vi.spyOn(DirectoryBackupStorage.prototype, 'get');
  expect(await status()).toMatchObject({
    targets: [
      {
        status: 'available',
        snapshotCount: 2,
        latest: { snapshotId: second.snapshotId, createdAt: second.createdAt },
      },
    ],
  });
  expect(process.exitCode).toBe(0);
  const corrupt = (id: string) =>
    writeFile(
      join(repositoryRoot(target, repository), 'snapshots', `${id}.enc`),
      'broken',
    );
  await corrupt(second.snapshotId);
  expect(await status()).toMatchObject({
    targets: [
      {
        status: 'incomplete',
        snapshotCount: 1,
        latest: { snapshotId: first.snapshotId },
      },
    ],
  });
  expect(process.exitCode).toBe(1);
  await corrupt(first.snapshotId);
  expect(await status()).toEqual({
    verification: 'manifests-only',
    targets: [{ status: 'unavailable' }],
  });
  expect(get.mock.calls.some(([key]) => key.startsWith('objects/'))).toBe(
    false,
  );
});

it.skipIf(!process.geteuid)(
  'isolates private targets and infers age only from authenticated timestamps',
  async () => {
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const { root, target, key, create } = await fixture();
    const ossRepository = '2'.repeat(32);
    const ossBucket = 'demo-bucket';
    const ossRegion = 'cn-hangzhou';
    const ossPrefix = 'team/daily';
    const sts = {
      accessKeyId: 'synthetic-id',
      accessKeySecret: 'synthetic-secret',
      securityToken: 'synthetic-token',
    };
    const credentialsFile = join(root, 'sts');
    await writeFile(credentialsFile, JSON.stringify(sts), { mode: 0o600 });
    const objects = new Map<string, Buffer>();
    const repoPrefix = `${ossPrefix}/qwen-code/${ossRepository}/`;
    const transport = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        expect(url.origin).toBe(
          `https://${ossBucket}.oss-${ossRegion}.aliyuncs.com`,
        );
        const headers = new Headers(init?.headers);
        expect(headers.get('authorization')).toMatch(
          new RegExp(
            `^OSS4-HMAC-SHA256 Credential=${sts.accessKeyId}/\\d{8}/${ossRegion}/oss/aliyun_v4_request,Signature=[a-f0-9]{64}$`,
          ),
        );
        expect(headers.get('x-oss-security-token')).toBe(sts.securityToken);
        if (url.search === '?versioning')
          return new Response('<VersioningConfiguration/>');
        if (url.searchParams.has('list-type')) {
          expect(url.searchParams.get('prefix')).toBe(
            `${repoPrefix}snapshots/`,
          );
          const entries = [...objects.keys()]
            .filter((name) => name.startsWith(`${repoPrefix}snapshots/`))
            .map((name) => `<Contents><Key>${name}</Key></Contents>`);
          return new Response(
            `<ListBucketResult><IsTruncated>false</IsTruncated>${entries.join('')}</ListBucketResult>`,
          );
        }
        const name = url.pathname.slice(1);
        expect(name.startsWith(repoPrefix)).toBe(true);
        if (init?.method === 'PUT') {
          expect(headers.get('x-oss-forbid-overwrite')).toBe('true');
          objects.set(name, Buffer.from(init.body as Uint8Array));
          return new Response();
        }
        const data = objects.get(name);
        return data
          ? new Response(new Uint8Array(data))
          : new Response('<Error><Code>NoSuchKey</Code></Error>', {
              status: 404,
            });
      },
    );
    vi.stubGlobal('fetch', transport);
    const ossStorage = new OssBackupStorage(
      {
        bucket: ossBucket,
        region: ossRegion,
        prefix: ossPrefix,
        repositoryId: ossRepository,
        credentials: sts,
      },
      transport,
    );
    const ossService = await BackupService.initialize(
      ossStorage,
      ossRepository,
      await readFile(key),
    );
    const ossSnapshot = await ossService.create([
      { source: 'global', path: 'QWEN.md', data: Buffer.from('oss') },
    ]);
    const { snapshotId, createdAt } = await create();
    const config = join(root, 'private-config');
    const good = {
      id: 'second',
      name: 'secret',
      type: 'directory',
      directory: target,
      repositoryId: repository,
      keyFile: key,
      intervalMinutes: 1,
    };
    const ossTarget = {
      id: 'third',
      name: 'cloud-secret',
      type: 'oss',
      bucket: ossBucket,
      region: ossRegion,
      prefix: ossPrefix,
      repositoryId: ossRepository,
      keyFile: key,
      credentialsFile,
      intervalMinutes: 5,
    };
    await writeFile(
      config,
      JSON.stringify({
        targets: [
          { ...good, id: 'first', keyFile: join(root, 'missing') },
          good,
          ossTarget,
          { ...good, id: 'fourth', intervalMinutes: 35792 },
        ],
      }),
      { mode: 0o600 },
    );
    let output = '';
    vi.mocked(process.stdout.write).mockImplementation(
      (chunk, _encoding, callback) => {
        output += String(chunk);
        callback?.();
        return true;
      },
    );
    const query = async (...args: string[]) => {
      output = '';
      await yargs(['backup', 'status', '--backup-config', config, ...args])
        .command(backupCommand)
        .exitProcess(false)
        .fail((message, error) => {
          throw error ?? new Error(message);
        })
        .parseAsync();
      return JSON.parse(output);
    };
    transport.mockClear();
    const nowMs = Date.parse(createdAt) + 60_000;
    const now = vi.spyOn(Date, 'now').mockReturnValue(nowMs);
    const ossAgeSeconds = Math.floor(
      (nowMs - Date.parse(ossSnapshot.createdAt)) / 1000,
    );
    expect(await query()).toEqual({
      verification: 'manifests-only',
      targets: [
        { status: 'unavailable' },
        {
          status: 'fresh',
          intervalMinutes: 1,
          snapshotCount: 1,
          latest: { snapshotId, createdAt, ageSeconds: 60 },
        },
        {
          status: 'fresh',
          intervalMinutes: 5,
          snapshotCount: 1,
          latest: {
            snapshotId: ossSnapshot.snapshotId,
            createdAt: ossSnapshot.createdAt,
            ageSeconds: ossAgeSeconds,
          },
        },
        { status: 'unavailable' },
      ],
    });
    expect(transport).toHaveBeenCalled();
    for (const [url, init] of transport.mock.calls) {
      expect(init?.method ?? 'GET').toBe('GET');
      expect(String(url)).not.toContain('/objects/');
    }
    for (const redacted of [
      ossBucket,
      ossRegion,
      ossPrefix,
      sts.securityToken,
      sts.accessKeySecret,
      'cloud-secret',
      'secret',
      root,
    ]) {
      expect(output).not.toContain(redacted);
    }
    expect(process.exitCode).toBe(1);
    now.mockReturnValue(Date.parse(createdAt) + 60_001);
    const aged = await query();
    expect(aged.targets[1].status).toBe('stale');
    expect(aged.targets[2].status).toBe('fresh');
    now.mockReturnValue(Date.parse(ossSnapshot.createdAt) - 1);
    const future = await query();
    expect(future.targets[1]).toMatchObject({
      status: 'incomplete',
      latest: { ageSeconds: null },
    });
    expect(future.targets[2]).toMatchObject({
      status: 'incomplete',
      latest: { ageSeconds: null },
    });
    now.mockReturnValue(nowMs);
    transport.mockRejectedValue(new Error(sts.securityToken));
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((_chunk, _encoding, callback) => {
        callback?.();
        return true;
      });
    try {
      expect(await query()).toEqual({
        verification: 'manifests-only',
        targets: [
          { status: 'unavailable' },
          {
            status: 'fresh',
            intervalMinutes: 1,
            snapshotCount: 1,
            latest: { snapshotId, createdAt, ageSeconds: 60 },
          },
          { status: 'unavailable' },
          { status: 'unavailable' },
        ],
      });
      expect(output).not.toContain(sts.securityToken);
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
    }
    await expect(query('--from', target)).rejects.toThrow(/mutually exclusive/);
    await chmod(config, 0o644);
    await expect(query()).rejects.toThrow(
      /^Cannot load private --backup-config$/,
    );
  },
);

it('surfaces safe direct-mode argument errors while keeping target failures unavailable', async () => {
  const { root, target, key } = await fixture();
  const parseDirect = (...args: string[]) =>
    yargs(['backup', 'status', ...args])
      .command(backupCommand)
      .exitProcess(false)
      .fail((message, error) => {
        throw error ?? new Error(message);
      })
      .parseAsync();

  vi.mocked(process.stdout.write).mockClear();
  await expect(
    parseDirect(
      '--from',
      target,
      '--repository-id',
      'not-hex',
      '--key-file',
      key,
    ),
  ).rejects.toThrow(/32 lowercase hexadecimal characters/);
  await expect(
    parseDirect(
      '--from',
      'relative/path',
      '--repository-id',
      repository,
      '--key-file',
      key,
    ),
  ).rejects.toThrow(/Repository directory must be an absolute path/);
  await expect(
    runBackup(key, 'status', '--from', target, '--oss-region', 'cn-hangzhou'),
  ).rejects.toThrow(/only valid for oss:\/\/ repositories/);
  await expect(
    runBackup(key, 'status', '--from', 'oss://demo-bucket/'),
  ).rejects.toThrow(/non-empty prefix and no trailing slash/);
  await expect(
    runBackup(key, 'status', '--from', 'oss://demo-bucket/test/daily'),
  ).rejects.toThrow(/^Backup failed to validate OSS --oss-region\.$/);
  await expect(
    runBackup(
      key,
      'status',
      '--from',
      'oss://demo-bucket/test/daily',
      '--oss-region',
      'cn-hangzhou',
    ),
  ).rejects.toThrow(/^Backup failed to validate OSS --oss-credentials-file\.$/);
  const validSts = join(root, 'valid-sts');
  await writeFile(
    validSts,
    JSON.stringify({
      accessKeyId: 'synthetic-id',
      accessKeySecret: 'synthetic-secret',
    }),
    { mode: 0o600 },
  );
  for (const [uri, ...ossArgs] of [
    ['oss://demo-bucket/../daily'],
    ['oss://Demo_Bucket/daily'],
    ['oss://demo-bucket/daily', '--oss-region', 'Bogus Region'],
  ] as const) {
    const regionArgs = ossArgs.length
      ? ossArgs
      : ['--oss-region', 'cn-hangzhou'];
    vi.mocked(process.stdout.write).mockClear();
    await expect(
      runBackup(
        key,
        'status',
        '--from',
        uri,
        ...regionArgs,
        '--oss-credentials-file',
        validSts,
      ),
    ).rejects.toThrow(
      /^Backup failed to validate OSS bucket, --oss-region and prefix format\.$/,
    );
    expect(process.stdout.write).not.toHaveBeenCalled();
  }
  await expect(
    runBackup(key, 'status', '--from', target, '--key-file', key),
  ).rejects.toThrow(/Pass --key-file once/);
  const savedRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
  const settingsFile = join(root, '.qwen', 'settings.json');
  await writeFile(settingsFile, '{');
  vi.stubEnv('QWEN_RUNTIME_DIR', '');
  try {
    await expect(runBackup(key, 'status', '--from', target)).rejects.toThrow(
      /^Backup failed to resolve Qwen data roots \(set QWEN_RUNTIME_DIR if needed\)\.$/,
    );
    await expect(runBackup(key, 'list', '--from', target)).rejects.toThrow(
      /^Backup failed to resolve Qwen data roots \(set QWEN_RUNTIME_DIR if needed\)\. \(/,
    );
  } finally {
    vi.stubEnv('QWEN_RUNTIME_DIR', savedRuntimeDir ?? '');
    await writeFile(settingsFile, '{}');
  }
  if (process.geteuid) {
    const lockedParent = join(root, 'locked-runtime');
    await mkdir(join(lockedParent, 'rt'), { recursive: true });
    await chmod(lockedParent, 0o000);
    vi.stubEnv('QWEN_RUNTIME_DIR', join(lockedParent, 'rt'));
    try {
      await expect(runBackup(key, 'status', '--from', target)).rejects.toThrow(
        /^Backup failed to resolve Qwen data roots\.$/,
      );
    } finally {
      vi.stubEnv('QWEN_RUNTIME_DIR', savedRuntimeDir ?? '');
      await chmod(lockedParent, 0o700);
    }
  }
  expect(process.stdout.write).not.toHaveBeenCalled();

  const stderr = vi
    .spyOn(process.stderr, 'write')
    .mockImplementation((_chunk, _encoding, callback) => {
      callback?.();
      return true;
    });
  try {
    const wrongKey = join(root, 'wrong-key');
    await writeFile(wrongKey, Buffer.alloc(32, 9), { mode: 0o600 });
    expect(await runBackup(wrongKey, 'status', '--from', target)).toEqual({
      verification: 'manifests-only',
      targets: [{ status: 'unavailable' }],
    });
    expect(process.exitCode).toBe(1);

    process.exitCode = 0;
    const uninitialized = join(root, 'empty-dir');
    await mkdir(uninitialized);
    expect(await runBackup(key, 'status', '--from', uninitialized)).toEqual({
      verification: 'manifests-only',
      targets: [{ status: 'unavailable' }],
    });
    expect(process.exitCode).toBe(1);

    process.exitCode = 0;
    expect(
      await runBackup(join(root, 'missing-key'), 'status', '--from', target),
    ).toEqual({
      verification: 'manifests-only',
      targets: [{ status: 'unavailable' }],
    });
    expect(process.exitCode).toBe(1);

    if (process.geteuid) {
      process.exitCode = 0;
      const badSts = join(root, 'bad-sts');
      await writeFile(badSts, 'secret-not-json', { mode: 0o600 });
      expect(
        await runBackup(
          key,
          'status',
          '--from',
          'oss://demo-bucket/test/daily',
          '--oss-region',
          'cn-hangzhou',
          '--oss-credentials-file',
          badSts,
        ),
      ).toEqual({
        verification: 'manifests-only',
        targets: [{ status: 'unavailable' }],
      });
      expect(process.exitCode).toBe(1);
    }
    expect(stderr).not.toHaveBeenCalled();
  } finally {
    stderr.mockRestore();
  }

  const allStatuses: BackupStatus[] = [
    'available',
    'fresh',
    'empty',
    'incomplete',
    'stale',
    'unavailable',
  ];
  expect(allStatuses.filter(isHealthyBackupStatus)).toEqual([
    'available',
    'fresh',
  ]);
});
