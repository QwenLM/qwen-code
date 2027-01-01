/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import yargs from 'yargs';
import { openManagedLocalState } from '@qwen-code/serve/managed-local-state.js';
import { backupCommand } from './backup.js';
import { restoreStagingPrefix } from './backup-restore.js';
import {
  repository,
  runBackup,
  setupBackup,
} from '../test-utils/backup-fixture.js';

let root: string;
let home: string;
let target: string;
let key: string;

beforeEach(async () => {
  ({ root, home, target, key } = await setupBackup());
});

const run = (...args: string[]) => runBackup(key, ...args);

describe('OSS help and directory option diagnostics', () => {
  it('documents default public endpoint data access in --oss-region help', async () => {
    const help = await yargs(['backup', 'init', '--help'])
      .command(backupCommand)
      .exitProcess(false)
      .wrap(null)
      .help()
      .getHelp();
    expect(help).toEqual(expect.stringContaining('default public endpoint'));
    expect(help).toEqual(expect.stringContaining('data access'));
    expect(help).toEqual(expect.stringContaining('mainland China'));
  });
});

it.each(['--oss-region', '--oss-credentials-file'])(
  'explains why %s conflicts with a directory repository',
  async (flag) => {
    await expect(
      run('init', '--to', target, flag, 'unused-value'),
    ).rejects.toThrow(
      /\(--oss-region and --oss-credentials-file are only valid for oss:\/\/ repositories\)$/,
    );
  },
);

describe.skipIf(!process.geteuid)('Alibaba Cloud OSS', () => {
  const uri = 'oss://demo-bucket/test/daily';
  const sts = {
    accessKeyId: 'synthetic-id',
    accessKeySecret: 'synthetic-secret',
    securityToken: 'synthetic-token',
  };
  let file: string;
  const flags = () => [
    '--oss-region',
    'cn-hangzhou',
    '--oss-credentials-file',
    file,
  ];

  beforeEach(async () => {
    file = path.join(root, 'sts');
    await fs.writeFile(file, JSON.stringify(sts), { mode: 0o600 });
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => vi.unstubAllGlobals());

  it('distinguishes repeated key flags from invalid key length before transport', async () => {
    await expect(
      run('list', '--from', uri, ...flags(), '--key-file', key),
    ).rejects.toThrow(/^Backup failed to validate --key-file\.$/);
    await expect(
      run(
        'restore',
        '0'.repeat(32),
        '--from',
        uri,
        '--to',
        path.join(root, 'missing-parent', 'restore'),
        ...flags(),
        '--key-file',
        key,
      ),
    ).rejects.toThrow(/^Backup failed to validate --key-file\.$/);
    await fs.writeFile(key, Buffer.alloc(31));
    await expect(run('list', '--from', uri, ...flags())).rejects.toThrow(
      /^Backup failed to validate recovery key length \(expected 32 bytes\)\.$/,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects blank STS credentials before transport', async () => {
    await fs.writeFile(file, JSON.stringify({ ...sts, securityToken: '   ' }), {
      mode: 0o600,
    });
    await expect(run('list', '--from', uri, ...flags())).rejects.toThrow(
      /^Backup failed to validate OSS location, --oss-region and private --oss-credentials-file\.$/,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  async function fileHandlePrototype() {
    const probe = await fs.open(file, 'r');
    const prototype = Object.getPrototypeOf(probe) as {
      read(
        buffer: Buffer,
        offset: number,
        length: number,
        position: number | null,
      ): Promise<{ bytesRead: number; buffer: Buffer }>;
    };
    await probe.close();
    return prototype;
  }

  function mockOss(ossPrefix = 'test/daily') {
    const objects = new Map<string, Buffer>();
    const prefix = `${ossPrefix}/qwen-code/${repository}/`;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      expect(url.origin).toBe(
        'https://demo-bucket.oss-cn-hangzhou.aliyuncs.com',
      );
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toMatch(
        /^OSS4-HMAC-SHA256 Credential=synthetic-id\/\d{8}\/cn-hangzhou\/oss\/aliyun_v4_request,Signature=[a-f0-9]{64}$/,
      );
      expect(headers.get('x-oss-security-token')).toBe(sts.securityToken);
      if (url.search === '?versioning')
        return new Response('<VersioningConfiguration/>');
      if (url.searchParams.has('list-type')) {
        expect(url.searchParams.get('prefix')).toBe(`${prefix}snapshots/`);
        const entries = [...objects.keys()]
          .filter((name) => name.startsWith(`${prefix}snapshots/`))
          .map((name) => `<Contents><Key>${name}</Key></Contents>`);
        return new Response(
          `<ListBucketResult><IsTruncated>false</IsTruncated>${entries.join('')}</ListBucketResult>`,
        );
      }
      const name = url.pathname.slice(1);
      expect(name.startsWith(prefix)).toBe(true);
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
    });
    return objects;
  }

  it('checks key ancestors before generating a key or initializing OSS', async () => {
    mockOss();
    const outer = path.join(root, 'outer');
    key = path.join(outer, 'private', 'key');
    await fs.mkdir(path.dirname(key), { recursive: true, mode: 0o700 });
    const init = () => run('init', '--to', uri, '--generate-key', ...flags());

    await fs.chmod(outer, 0o770);
    await expect(init()).rejects.toThrow(
      /^Backup failed to create a new private key file outside data and backup directories\.$/,
    );
    expect(fetch).not.toHaveBeenCalled();
    await expect(fs.lstat(key)).rejects.toMatchObject({ code: 'ENOENT' });

    await fs.chmod(outer, 0o700);
    await init();
    await expect(run('list', '--from', uri, ...flags())).resolves.toEqual([]);
  });

  it('queries status without fetching blocks or exposing OSS errors', async () => {
    mockOss();
    await run('init', '--to', uri, ...flags());
    const { snapshotId } = await run('create', '--to', uri, ...flags());
    const transport = vi.mocked(fetch);
    transport.mockClear();
    const status = () => run('status', '--from', uri, ...flags());
    expect(await status()).toMatchObject({
      targets: [{ status: 'available', latest: { snapshotId } }],
    });
    for (const [url, init] of transport.mock.calls) {
      expect(init?.method ?? 'GET').toBe('GET');
      expect(String(url)).not.toContain('/objects/');
    }
    transport.mockRejectedValue(new Error(sts.securityToken));
    const previous = process.exitCode;
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((_chunk, _encoding, callback) => {
        callback?.();
        return true;
      });
    try {
      expect(await status()).toEqual({
        verification: 'manifests-only',
        targets: [{ status: 'unavailable' }],
      });
      expect(stderr).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    } finally {
      stderr.mockRestore();
      process.exitCode = previous;
    }
  });

  it('reports logical bytes using only OSS metadata GETs', async () => {
    const objects = mockOss();
    await run('init', '--to', uri, ...flags());
    await run('create', '--to', uri, ...flags());
    const stats = () => run('list', '--stats', '--from', uri, ...flags());
    vi.mocked(fetch).mockClear();
    expect(await stats()).toMatchObject({
      snapshotCount: 1,
      totalLogicalBytes: 14,
      dataBlocksVerified: false,
      snapshots: [{ logicalBytes: 14, growthBytes: null }],
    });
    for (const [url, init] of vi.mocked(fetch).mock.calls) {
      expect(init?.method ?? 'GET').toBe('GET');
      expect(String(url)).not.toContain('/objects/');
    }
    const manifest = [...objects.keys()].find((k) =>
      k.includes('/snapshots/'),
    )!;
    objects.set(manifest, Buffer.alloc(0));
    await expect(stats()).rejects.toThrow(
      'Backup failed to compute logical bytes from all listed manifests.',
    );
  });

  it('previews retention with only metadata GETs and fails on a missing manifest', async () => {
    mockOss();
    await run('init', '--to', uri, ...flags());
    const { snapshotId } = await run('create', '--to', uri, ...flags());
    const preview = () =>
      run('prune', '--dry-run', '--keep-last', '1', '--from', uri, ...flags());
    const transport = vi.mocked(fetch);
    transport.mockClear();
    await expect(preview()).resolves.toMatchObject({
      kept: [{ snapshotId, logicalBytes: 14 }],
      candidates: [],
    });
    expect(transport).toHaveBeenCalledTimes(3);
    await expect(
      run(
        'prune',
        '--dry-run',
        '--keep-daily',
        '7',
        '--keep-weekly',
        '4',
        '--keep-monthly',
        '12',
        '--from',
        uri,
        ...flags(),
      ),
    ).resolves.toMatchObject({
      dryRun: true,
      keepDaily: 7,
      keepWeekly: 4,
      keepMonthly: 12,
      kept: [{ snapshotId, logicalBytes: 14 }],
      candidates: [],
      dataBlocksVerified: false,
    });
    expect(transport).toHaveBeenCalledTimes(6);
    const beforeBadFlags = transport.mock.calls.length;
    await expect(
      run('prune', '--dry-run', '--keep-daily=0', '--from', uri, ...flags()),
    ).rejects.toThrow('--keep-daily');
    await expect(
      run('prune', '--dry-run', '--from', uri, ...flags()),
    ).rejects.toThrow('--keep-monthly');
    expect(transport).toHaveBeenCalledTimes(beforeBadFlags);
    const original = transport.getMockImplementation()!;
    transport.mockImplementation(async (input, init) => {
      if (String(input).endsWith(`/snapshots/${snapshotId}.enc`))
        return new Response('<Error><Code>NoSuchKey</Code></Error>', {
          status: 404,
        });
      return original(input, init);
    });
    vi.mocked(process.stdout.write).mockClear();
    await expect(preview()).rejects.toThrow(
      /^Backup failed to preview retention from all listed manifests\.$/,
    );
    await expect(
      run('prune', '--dry-run', '--keep-daily', '1', '--from', uri, ...flags()),
    ).rejects.toThrow(
      /^Backup failed to preview retention from all listed manifests\.$/,
    );
    expect(process.stdout.write).not.toHaveBeenCalled();
    for (const [url, init] of transport.mock.calls) {
      expect(init?.method ?? 'GET').toBe('GET');
      expect(String(url)).not.toContain('/objects/');
    }
  });

  it('applies UTC daily/weekly/monthly retention on simulated OSS using GETs only', async () => {
    mockOss();
    await run('init', '--to', uri, ...flags());
    try {
      vi.setSystemTime(Date.UTC(2026, 11, 27, 12, 0, 0, 0)); // 2026-W52
      const w52 = await run('create', '--to', uri, ...flags());
      vi.setSystemTime(Date.UTC(2026, 11, 31, 12, 0, 0, 0)); // 2026-W53
      const dec31 = await run('create', '--to', uri, ...flags());
      vi.setSystemTime(Date.UTC(2027, 0, 1, 12, 0, 0, 0)); // 2026-W53
      const jan01 = await run('create', '--to', uri, ...flags());
      const transport = vi.mocked(fetch);
      transport.mockClear();
      const report = await run(
        'prune',
        '--dry-run',
        '--keep-weekly',
        '2',
        '--from',
        uri,
        ...flags(),
      );
      expect(report).toMatchObject({
        dryRun: true,
        keepWeekly: 2,
        kept: [
          { snapshotId: jan01.snapshotId, logicalBytes: 14 },
          { snapshotId: w52.snapshotId, logicalBytes: 14 },
        ],
        candidates: [{ snapshotId: dec31.snapshotId, logicalBytes: 14 }],
        dataBlocksVerified: false,
      });
      for (const [url, init] of transport.mock.calls) {
        expect(init?.method ?? 'GET').toBe('GET');
        expect(String(url)).not.toContain('/objects/');
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('surfaces local preview policy errors on OSS', async () => {
    mockOss();
    await run('init', '--to', uri, ...flags());
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
    let futureId = '';
    try {
      ({ snapshotId: futureId } = await run('create', '--to', uri, ...flags()));
    } finally {
      vi.useRealTimers();
    }
    const transport = vi.mocked(fetch);
    transport.mockClear();
    vi.mocked(process.stdout.write).mockClear();
    for (const args of [
      ['--keep-last', '1'],
      ['--keep-daily', '1', '--keep-weekly', '2'],
    ]) {
      const error: unknown = await run(
        'prune',
        '--dry-run',
        ...args,
        '--from',
        uri,
        ...flags(),
      ).catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(
        `Backup failed to preview retention from all listed manifests. (Unexpected backup creation time (${futureId}))`,
      );
    }
    expect(process.stdout.write).not.toHaveBeenCalled();
    for (const [url, init] of transport.mock.calls) {
      expect(init?.method ?? 'GET').toBe('GET');
      expect(String(url)).not.toContain('/objects/');
    }
  });

  it('checks OSS with GET only and discards a failed listing', async () => {
    mockOss();
    await run('init', '--to', uri, ...flags());
    await run('create', '--to', uri, ...flags());
    const doctor = () => run('doctor', '--from', uri, ...flags());
    const transport = vi.mocked(fetch);
    transport.mockClear();
    expect(await doctor()).toMatchObject({
      ok: true,
      verified: 1,
      publicationResidue: 'unsupported-oss',
    });
    expect(process.exitCode ?? 0).toBe(0);
    for (const [, init] of transport.mock.calls)
      expect(init?.method ?? 'GET').toBe('GET');
    const original = transport.getMockImplementation()!;
    transport.mockImplementation((input, init) => {
      if (String(input).includes('list-type'))
        throw new Error(sts.securityToken);
      return original(input, init);
    });
    const previous = process.exitCode;
    let errors = '';
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk, _encoding, callback) => {
        errors += String(chunk);
        callback?.();
        return true;
      });
    try {
      const result = await doctor();
      expect(result).toMatchObject({ ok: false, integrity: 'incomplete' });
      // The provider error is dropped outright, so neither stream can carry
      // it: OSS gets no diagnostic line at all, unlike a directory repository.
      expect(JSON.stringify(result)).not.toContain(sts.securityToken);
      expect(errors).toBe('');
      expect(process.exitCode).toBe(1);
    } finally {
      stderr.mockRestore();
      process.exitCode = previous;
    }
  });

  it.skipIf(process.platform !== 'linux')(
    'scans an explicit restore parent next to an OSS repository',
    async () => {
      mockOss();
      await run('init', '--to', uri, ...flags());
      await run('create', '--to', uri, ...flags());
      const parent = path.join(root, 'staging-parent');
      await fs.mkdir(parent);
      const staging = await fs.mkdtemp(path.join(parent, restoreStagingPrefix));
      const previous = process.exitCode;
      try {
        expect(
          await run(
            'doctor',
            '--from',
            uri,
            '--restore-parent',
            parent,
            ...flags(),
          ),
        ).toMatchObject({
          ok: false,
          verified: 1,
          publicationResidue: 'unsupported-oss',
          restoreResidue: { candidates: 1, incompleteMarkers: 0 },
        });
        expect(process.exitCode).toBe(1);
        expect(await fs.readdir(staging)).toEqual([]);
      } finally {
        process.exitCode = previous;
      }
    },
  );

  it('discloses a refused restore parent beside an OSS repository', async () => {
    // The staging arm is local and provider-independent, so the design
    // documents promise it speaks on any location — including OSS, where the
    // publication arm says nothing at all.
    mockOss();
    await run('init', '--to', uri, ...flags());
    await run('create', '--to', uri, ...flags());
    const previous = process.exitCode;
    let errors = '';
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk, _encoding, callback) => {
        errors += String(chunk);
        callback?.();
        return true;
      });
    try {
      // root is the stubbed HOME, so the scan refuses it as a root.
      expect(
        await run(
          'doctor',
          '--from',
          uri,
          '--restore-parent',
          root,
          ...flags(),
        ),
      ).toMatchObject({
        ok: false,
        publicationResidue: 'unsupported-oss',
        restoreResidue: 'unsafe',
      });
      expect(errors).toBe(
        'Backup restore parent residue scan refused its root.\n',
      );
    } finally {
      stderr.mockRestore();
      process.exitCode = previous;
    }
  });

  it('names a bad restore parent even on OSS', async () => {
    // Transport diagnostics are hidden on OSS, but argument validation is
    // composed from the operator's own flags and carries no provider text, so
    // hiding it would leave the documented OSS command line with no reason at
    // all.
    mockOss();
    await run('init', '--to', uri, ...flags());
    const previous = process.exitCode;
    try {
      await expect(
        run(
          'doctor',
          '--from',
          uri,
          '--restore-parent',
          'relative',
          ...flags(),
        ),
      ).rejects.toThrow(
        /Path must be absolute and contain no "\.\." segments: relative/,
      );
      await expect(
        run(
          'doctor',
          '--from',
          uri,
          '--restore-parent',
          path.join(root, 'not-created'),
          ...flags(),
        ),
      ).rejects.toThrow(/Restore parent must be an existing directory: /);
    } finally {
      process.exitCode = previous;
    }
  });

  it('keeps an OSS transport failure out of the failure message', async () => {
    mockOss();
    await run('init', '--to', uri, ...flags());
    const transport = vi.mocked(fetch);
    const original = transport.getMockImplementation()!;
    transport.mockImplementation((input, init) => {
      if (String(input).includes('repository.json'))
        throw new Error(sts.securityToken);
      return original(input, init);
    });
    const error = await run('doctor', '--from', uri, ...flags()).catch(
      (reason: unknown) => reason,
    );
    // Equality on the whole message, not a substring check: the OSS gate drops
    // the cause entirely, so nothing can ride along with it.
    expect((error as Error).message).toBe(
      'Backup failed to open repository with recovery key.',
    );
  });

  it('rejects bucket-root or trailing-slash OSS targets with a prefix remedy', async () => {
    for (const bad of [
      'oss://demo-bucket',
      'oss://demo-bucket/',
      'oss://demo-bucket/prefix/',
      'oss://demo-bucket/prefix\n',
    ]) {
      await expect(run('init', '--to', bad, ...flags())).rejects.toThrow(
        /^OSS repository target must be oss:\/\/bucket\/prefix with a non-empty prefix and no trailing slash$/,
      );
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('round-trips offline Managed H2 through OSS with separate private files', async () => {
    mockOss();
    const source = path.join(root, 'managed');
    const state = await openManagedLocalState(source, {
      cliVersion: '1.0.0',
      runtimeFingerprint: 'fixture',
    });
    const db = 'database/managed.mv.db';
    try {
      await fs.writeFile(path.join(source, db), randomBytes(4096));
      await state.markStartupReady();
    } finally {
      await state.release();
    }
    const create = () =>
      run('create', '--to', uri, '--managed-data-dir', source, ...flags());
    const savedFile = file;
    file = path.join(source, 'sts');
    await fs.rename(savedFile, file);
    await expect(create()).rejects.toThrow('validate OSS');
    await fs.rename(file, savedFile);
    file = savedFile;
    const savedKey = key;
    key = path.join(source, 'key');
    await fs.rename(savedKey, key);
    await expect(create()).rejects.toThrow('read private 32-byte key');
    await fs.rename(key, savedKey);
    key = savedKey;
    expect(fetch).not.toHaveBeenCalled();

    await run('init', '--to', uri, ...flags());
    await fs.writeFile(
      path.join(home, 'settings.json'),
      JSON.stringify({ context: { fileName: 'nested/CUSTOM_CTX.md' } }),
    );
    await expect(run('create', '--to', uri, ...flags())).rejects.toThrow(
      'collect backup sources',
    );
    const { snapshotId, excluded } = await create();
    expect(excluded).toEqual(['context', 'memories', 'sessions']);
    const dest = path.join(root, 'restored');
    const restore = ['restore', snapshotId, '--from', uri, ...flags()];
    await expect(run(...restore, '--to', dest)).rejects.toThrow(
      'verify snapshot',
    );
    expect(await run(...restore, '--managed-data-dir', dest)).toMatchObject({
      snapshotId,
      sources: ['managed'],
      fileCount: 4,
    });
    for (const name of [db, 'state.json']) {
      expect(await fs.readFile(path.join(dest, name))).toEqual(
        await fs.readFile(path.join(source, name)),
      );
    }
  });

  it('rejects OSS prefixes whose block object names exceed 1023 bytes', async () => {
    const allowed = 'a'.repeat(906);
    const objects = mockOss(allowed);
    await expect(
      run('init', '--to', `oss://demo-bucket/${allowed}`, ...flags()),
    ).resolves.toMatchObject({ repositoryId: repository });
    await run('create', '--to', `oss://demo-bucket/${allowed}`, ...flags());
    const lengths = [...objects.keys()].map((name) => Buffer.byteLength(name));
    expect(Math.max(...lengths)).toBe(1023);
    vi.mocked(fetch).mockClear();
    key = path.join(root, 'unused-key');
    await expect(
      run(
        'init',
        '--to',
        `oss://demo-bucket/${'a'.repeat(907)}`,
        '--generate-key',
        ...flags(),
      ),
    ).rejects.toThrow(
      /^Backup failed to validate OSS prefix length \(max 906 bytes\)\.$/,
    );
    expect(fetch).not.toHaveBeenCalled();
    await expect(fs.stat(key)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('gives distinct static stages for OSS flag and path preconditions', async () => {
    await expect(
      run('list', '--from', uri, '--oss-credentials-file', file),
    ).rejects.toThrow(/^Backup failed to validate OSS --oss-region\.$/);
    await expect(
      run(
        'list',
        '--from',
        uri,
        '--oss-region',
        'cn-hangzhou',
        '--oss-region',
        'cn-beijing',
        '--oss-credentials-file',
        file,
      ),
    ).rejects.toThrow(/^Backup failed to validate OSS --oss-region\.$/);
    await expect(
      run('list', '--from', uri, '--oss-region', 'cn-hangzhou'),
    ).rejects.toThrow(
      /^Backup failed to validate OSS --oss-credentials-file\.$/,
    );
    await expect(
      run(
        'list',
        '--from',
        uri,
        '--oss-region',
        'cn-hangzhou',
        '--oss-credentials-file',
        key,
      ),
    ).rejects.toThrow(
      /^Backup failed to validate OSS credential and key file separation\.$/,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('treats empty, blank or valueless OSS flags as missing in their stage', async () => {
    const cases: Array<[string[], RegExp]> = [
      [['--oss-region', ''], /^Backup failed to validate OSS --oss-region\.$/],
      [
        ['--oss-region', '   ', '--oss-credentials-file', file],
        /^Backup failed to validate OSS --oss-region\.$/,
      ],
      [
        ['--oss-region', '--oss-credentials-file', file],
        /^Backup failed to validate OSS --oss-region\.$/,
      ],
      [
        ['--oss-region', 'cn-hangzhou', '--oss-credentials-file', ''],
        /^Backup failed to validate OSS --oss-credentials-file\.$/,
      ],
      [
        ['--oss-region', 'cn-hangzhou', '--oss-credentials-file'],
        /^Backup failed to validate OSS --oss-credentials-file\.$/,
      ],
    ];
    for (const [args, expected] of cases) {
      await expect(run('list', '--from', uri, ...args)).rejects.toThrow(
        expected,
      );
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reports managed data directory argument failures in their stage', async () => {
    const source = path.join(root, 'managed-source');
    const id = '1'.repeat(32);
    const cases: string[][] = [
      [
        'create',
        '--to',
        uri,
        '--managed-data-dir',
        source,
        '--managed-data-dir',
        source,
      ],
      [
        'restore',
        id,
        '--from',
        uri,
        '--managed-data-dir',
        source,
        '--managed-data-dir',
        source,
      ],
      ['create', '--to', uri, '--managed-data-dir', `${source} `],
      ['restore', id, '--from', uri, '--managed-data-dir', `${source} `],
    ];
    for (const args of cases) {
      await expect(run(...args, ...flags())).rejects.toThrow(
        /^Backup failed to validate --managed-data-dir\.$/,
      );
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('round-trips encrypted snapshots through signed standard endpoints', async () => {
    mockOss();
    await run('init', '--to', uri, ...flags());
    const { snapshotId } = await run('create', '--to', uri, ...flags());
    expect(await run('list', '--from', uri, ...flags())).toMatchObject([
      { snapshotId },
    ]);
    const to = path.join(root, 'restored');
    await run('restore', snapshotId, '--from', uri, '--to', to, ...flags());
    expect(await fs.readFile(path.join(to, 'QWEN.md'), 'utf8')).toBe(
      'original',
    );
    expect(await fs.readdir(to)).toEqual(['QWEN.md', 'memories']);
  });

  it('rejects mixed targets, unsafe locations and non-private STS files before transport', async () => {
    for (const args of [
      [target, ...flags()],
      [uri, '--oss-region', 'cn-hangzhou'],
      [uri, '--oss-credentials-file', file],
      ['oss://demo-bucket/../daily', ...flags()],
      ['oss://user@demo-bucket/test', ...flags()],
      [uri, ...flags(), '--oss-endpoint', 'https://example.invalid'],
    ]) {
      await expect(run('init', '--to', ...args)).rejects.toThrow();
    }
    const init = () => run('init', '--to', uri, ...flags());
    await fs.writeFile(file, JSON.stringify(sts).padEnd(65537));
    await expect(init()).rejects.toThrow('validate OSS');
    await fs.writeFile(file, JSON.stringify(sts));
    await fs.chmod(file, 0o644);
    await expect(init()).rejects.toThrow('validate OSS');
    await fs.chmod(file, 0o600);
    const linked = `${file}-link`;
    await fs.symlink(file, linked);
    file = linked;
    await expect(init()).rejects.toThrow('validate OSS');
    file = path.join(home, 'sts');
    await fs.writeFile(file, JSON.stringify(sts), { mode: 0o600 });
    await expect(init()).rejects.toThrow('validate OSS');
    await fs.writeFile(key, JSON.stringify(sts), { mode: 0o600 });
    file = key;
    await expect(init()).rejects.toThrow('validate OSS');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('never echoes JSON parse errors or transport details', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const list = () => run('list', '--from', uri, ...flags());
    await fs.writeFile(file, sts.accessKeySecret);
    await expect(list()).rejects.toThrow(
      /^Backup failed to validate OSS location, --oss-region and private --oss-credentials-file\.$/,
    );
    expect(fetch).not.toHaveBeenCalled();
    await fs.writeFile(file, JSON.stringify(sts));
    vi.mocked(fetch).mockRejectedValue(new Error(JSON.stringify(sts)));
    await expect(list()).rejects.toThrow(
      /^Backup failed to open repository with recovery key\.$/,
    );
    expect(fetch).toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
    expect(process.stdout.write).not.toHaveBeenCalled();
  });

  it('zeroes partially read private file bytes when reading fails', async () => {
    await fs.writeFile(file, Buffer.alloc(65536, 0x73), { mode: 0o600 });
    const size = (await fs.stat(file)).size;
    const prototype = await fileHandlePrototype();
    let firstBuffer: Buffer | undefined;
    let reads = 0;
    const original = prototype.read;
    vi.spyOn(prototype, 'read').mockImplementation(async function (
      this: fs.FileHandle,
      buffer,
      offset,
      length,
      position,
    ) {
      if (buffer.length !== size + 1) {
        return original.call(this, buffer, offset, length, position);
      }
      if (reads++ === 0) {
        firstBuffer = buffer;
        buffer.fill(0x61, 0, 1024);
        return { bytesRead: 1024, buffer };
      }
      throw new Error('synthetic read failure');
    });
    await expect(run('list', '--from', uri, ...flags())).rejects.toThrow(
      /^Backup failed to validate OSS [^()]+\.$/,
    );
    expect(reads).toBe(2);
    expect(firstBuffer?.every((byte) => byte === 0)).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects private files whose size changes while reading', async () => {
    const payload = `${JSON.stringify(sts)}\n\n`;
    const size = Buffer.byteLength(payload);
    const prototype = await fileHandlePrototype();
    const original = prototype.read;
    for (const grow of [true, false]) {
      await fs.writeFile(file, payload, { mode: 0o600 });
      let reads = 0;
      const readSpy = vi
        .spyOn(prototype, 'read')
        .mockImplementation(async function (
          this: fs.FileHandle,
          buffer,
          offset,
          length,
          position,
        ) {
          if (buffer.length !== size + 1) {
            return original.call(this, buffer, offset, length, position);
          }
          if (reads++ === 0) {
            if (grow) {
              Buffer.from(payload).copy(buffer);
              buffer[size] = 0x20;
              return { bytesRead: size + 1, buffer };
            }
            Buffer.from(payload).copy(buffer, 0, 0, size - 1);
            return { bytesRead: size - 1, buffer };
          }
          return { bytesRead: 0, buffer };
        });
      await expect(run('list', '--from', uri, ...flags())).rejects.toThrow(
        /^Backup failed to validate OSS [^()]+\.$/,
      );
      readSpy.mockRestore();
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['OSS key', 'read private 32-byte key'],
    ['STS', 'validate OSS'],
    ['directory key', 'Private file size changed while reading'],
  ])(
    'rejects truncation of the %s file after a full read but before EOF',
    async (kind, message) => {
      mockOss();
      const name = kind === 'STS' ? file : key;
      const size = (await fs.stat(name)).size;
      const prototype = await fileHandlePrototype();
      const original = prototype.read;
      let captured: Buffer | undefined;
      vi.spyOn(prototype, 'read').mockImplementation(async function (
        this: fs.FileHandle,
        buffer,
        offset,
        length,
        position,
      ) {
        if (buffer.length === size + 1 && offset === size) {
          captured = buffer;
          await fs.truncate(name, size - 1);
        }
        return original.call(this, buffer, offset, length, position);
      });
      const args = kind === 'directory key' ? [target] : [uri, ...flags()];
      await expect(run('init', '--to', ...args)).rejects.toThrow(message);
      expect(captured?.every((byte) => byte === 0)).toBe(true);
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it('requires OSS private files to be owned by the current user', async () => {
    const real = process.geteuid!();
    let calls = 0;
    const spy = vi
      .spyOn(process as unknown as { geteuid: () => number }, 'geteuid')
      .mockImplementation(() => (++calls === 2 ? real + 1 : real));
    await expect(run('list', '--from', uri, ...flags())).rejects.toThrow(
      /^Backup failed to read private 32-byte key file outside data and backup directories\.$/,
    );
    expect(calls).toBe(2);
    spy.mockImplementation(() => real + 1);
    await expect(run('list', '--from', uri, ...flags())).rejects.toThrow(
      /^Backup failed to validate OSS [^()]+\.$/,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('zeroes private file bytes when closing fails', async () => {
    await fs.writeFile(file, Buffer.alloc(1024, 0x73), { mode: 0o600 });
    const size = (await fs.stat(file)).size;
    const prototype = await fileHandlePrototype();
    let captured: Buffer | undefined;
    let reads = 0;
    let closeAttempts = 0;
    const originalRead = prototype.read;
    vi.spyOn(prototype, 'read').mockImplementation(async function (
      this: fs.FileHandle,
      buffer,
      offset,
      length,
      position,
    ) {
      if (buffer.length !== size + 1) {
        return originalRead.call(this, buffer, offset, length, position);
      }
      if (reads++ > 0) return { bytesRead: 0, buffer };
      captured = buffer;
      buffer.fill(0x61, 0, size);
      const close = this.close.bind(this);
      this.close = async () => {
        closeAttempts++;
        await close();
        throw new Error('synthetic close failure');
      };
      return { bytesRead: size, buffer };
    });
    await expect(run('list', '--from', uri, ...flags())).rejects.toThrow(
      /^Backup failed to validate OSS [^()]+\.$/,
    );
    expect(closeAttempts).toBe(2);
    expect(captured?.every((byte) => byte === 0)).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('closes each private file handle exactly once on success', async () => {
    mockOss();
    await run('init', '--to', uri, ...flags());
    const sizes = [(await fs.stat(file)).size, (await fs.stat(key)).size];
    const prototype = await fileHandlePrototype();
    const originalRead = prototype.read;
    const tracked: Array<{ handle: fs.FileHandle; closes: number }> = [];
    vi.spyOn(prototype, 'read').mockImplementation(async function (
      this: fs.FileHandle,
      buffer,
      offset,
      length,
      position,
    ) {
      if (
        sizes.some((size) => buffer.length === size + 1) &&
        !tracked.some((entry) => entry.handle === this)
      ) {
        const entry = { handle: this, closes: 0 };
        tracked.push(entry);
        const close = this.close.bind(this);
        this.close = async () => {
          entry.closes++;
          await close();
        };
      }
      return originalRead.call(this, buffer, offset, length, position);
    });
    await run('list', '--from', uri, ...flags());
    expect(tracked).toHaveLength(2);
    expect(tracked.map((entry) => entry.closes)).toEqual([1, 1]);
  });
});
