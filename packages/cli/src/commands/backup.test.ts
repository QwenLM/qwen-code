/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import yargs from 'yargs';
import { DirectoryBackupStorage } from '@qwen-code/serve/backup/directory.js';
import { BackupService } from '@qwen-code/serve/backup/engine.js';
import { openManagedLocalState } from '@qwen-code/serve/managed-local-state.js';
import { rebuildAutoMemoryIndexAtRoot } from '@qwen-code/qwen-code-core/memory/indexer.js';
import { isManagedExecutionTranscriptSync } from '@qwen-code/qwen-code-core/utils/sessionStorageUtils.js';
import { backupCommand } from './backup.js';

const repository = '1'.repeat(32);
let root: string;
let home: string;
let runtime: string;
let target: string;
let key: string;
let output: string;

beforeEach(async () => {
  root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'backup-cli-')),
  );
  home = path.join(root, '.qwen');
  runtime = path.join(root, 'runtime');
  target = path.join(root, 'backups');
  key = path.join(root, 'key');
  vi.stubEnv('HOME', root);
  vi.stubEnv('USERPROFILE', root);
  vi.stubEnv('QWEN_HOME', home);
  vi.stubEnv('QWEN_RUNTIME_DIR', runtime);
  await fs.mkdir(home);
  await fs.mkdir(path.join(runtime, 'memories'), { recursive: true });
  await fs.mkdir(target);
  await fs.writeFile(key, randomBytes(32), { mode: 0o600 });
  await fs.writeFile(path.join(home, 'QWEN.md'), 'original');
  await fs.writeFile(path.join(home, 'oauth_creds.json'), 'excluded');
  await fs.writeFile(path.join(runtime, 'memories', 'topic.md'), 'memory');
  output = '';
  vi.spyOn(process.stdout, 'write').mockImplementation(
    (chunk, _encoding, callback) => {
      output += String(chunk);
      callback?.();
      return true;
    },
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

async function run(...args: string[]) {
  output = '';
  await yargs([
    'backup',
    ...args,
    '--repository-id',
    repository,
    '--key-file',
    key,
  ])
    .command(backupCommand)
    .exitProcess(false)
    .fail((message, error) => {
      throw error ?? new Error(message);
    })
    .parseAsync();
  return JSON.parse(output);
}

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
  }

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
    mockOss(allowed);
    await expect(
      run('init', '--to', `oss://demo-bucket/${allowed}`, ...flags()),
    ).resolves.toMatchObject({ repositoryId: repository });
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
    ).rejects.toThrow('validate OSS');
    expect(fetch).not.toHaveBeenCalled();
    await expect(fs.stat(key)).rejects.toMatchObject({ code: 'ENOENT' });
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
    await expect(
      run('init', '--to', target, '--oss-region', 'cn-hangzhou'),
    ).rejects.toThrow(
      '--oss-region and --oss-credentials-file are only valid for oss:// repositories',
    );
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
    expect(output).toBe('');
  });

  it('zeroes partially read private file bytes when reading fails', async () => {
    await fs.writeFile(file, Buffer.alloc(65536, 0x73), { mode: 0o600 });
    const size = (await fs.stat(file)).size;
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
    let firstBuffer: Buffer | undefined;
    let reads = 0;
    const original = prototype.read;
    vi.spyOn(prototype, 'read').mockImplementation(async function (
      this: typeof probe,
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
    const original = prototype.read;
    for (const grow of [true, false]) {
      await fs.writeFile(file, payload, { mode: 0o600 });
      let reads = 0;
      const readSpy = vi
        .spyOn(prototype, 'read')
        .mockImplementation(async function (
          this: typeof probe,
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

  it('rejects a key truncated after it has been fully read', async () => {
    mockOss();
    const size = (await fs.stat(key)).size;
    const probe = await fs.open(key, 'r');
    const prototype = Object.getPrototypeOf(probe) as {
      read(
        buffer: Buffer,
        offset: number,
        length: number,
        position: number | null,
      ): Promise<{ bytesRead: number; buffer: Buffer }>;
    };
    await probe.close();
    let reads = 0;
    const originalRead = prototype.read;
    vi.spyOn(prototype, 'read').mockImplementation(async function (
      this: typeof probe,
      buffer,
      offset,
      length,
      position,
    ) {
      const result = await originalRead.call(
        this,
        buffer,
        offset,
        length,
        position,
      );
      if (buffer.length === size + 1 && reads++ === 0)
        await fs.truncate(key, size - 1);
      return result;
    });
    await expect(run('init', '--to', uri, ...flags())).rejects.toThrow(
      'read private 32-byte key file',
    );
    expect(fetch).not.toHaveBeenCalled();
  });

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
    let captured: Buffer | undefined;
    let reads = 0;
    let closeAttempts = 0;
    const originalRead = prototype.read;
    vi.spyOn(prototype, 'read').mockImplementation(async function (
      this: typeof probe,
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
});

it('restores the selected version without local state or credentials', async () => {
  await run('init', '--to', target);
  const first = await run('create', '--to', target);
  expect(first.excluded).toContain('Managed');
  expect(first.fileCount).toBe(2);
  await fs.writeFile(path.join(home, 'QWEN.md'), 'changed');
  const second = await run('create', '--to', target);
  await fs.rename(home, `${home}-lost`);
  await fs.rename(runtime, `${runtime}-lost`);
  const list = await run('list', '--from', target);
  expect(list).toHaveLength(2);
  expect(list).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ snapshotId: first.snapshotId }),
      expect.objectContaining({ snapshotId: second.snapshotId }),
    ]),
  );
  const to = path.join(root, 'recovered');
  await run('restore', first.snapshotId, '--from', target, '--to', to);
  expect(await fs.readFile(path.join(to, 'QWEN.md'), 'utf8')).toBe('original');
  expect(await fs.readFile(path.join(to, 'memories', 'topic.md'), 'utf8')).toBe(
    'memory',
  );
  expect(await fs.readdir(to)).toEqual(['QWEN.md', 'memories']);
  await expect(fs.stat(home)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('round trips only offline Managed H2 and separates restore modes', async () => {
  await run('init', '--to', target);
  const source = path.join(home, 'managed-local');
  const state = await openManagedLocalState(source, {
    cliVersion: '1.0.0',
    runtimeFingerprint: 'fixture',
  });
  const db = 'database/managed.mv.db';
  const create = ['create', '--to', target, '--managed-data-dir', source];
  try {
    await fs.writeFile(path.join(source, db), 'database');
    await state.markStartupReady();
    await expect(run(...create)).rejects.toThrow('export offline Managed H2');
    expect(await run('list', '--from', target)).toEqual([]);
  } finally {
    await state.release();
  }
  await expect(run(...create, '--include-sessions')).rejects.toThrow();
  const stateFile = path.join(source, 'state.json');
  const original = await fs.readFile(stateFile, 'utf8');
  await fs.writeFile(
    stateFile,
    JSON.stringify({ ...JSON.parse(original), runtimeCredentialKey: 'bad' }),
  );
  await expect(run(...create)).rejects.toThrow('Invalid local state');
  await fs.writeFile(stateFile, original);
  await fs.writeFile(
    path.join(home, 'settings.json'),
    JSON.stringify({ context: { fileName: 'nested/context.md' } }),
  );
  await run(...create);
  await fs.writeFile(path.join(home, 'settings.json'), '{"context":');
  await expect(run('create', '--to', target)).rejects.toThrow('settings.json');
  vi.stubEnv('QWEN_RUNTIME_DIR', '');
  await expect(run(...create)).rejects.toThrow('settings.json');
  vi.stubEnv('QWEN_RUNTIME_DIR', runtime);
  await expect(run(...create)).resolves.toMatchObject({
    fileCount: 4,
    excluded: ['context', 'memories', 'sessions'],
  });
  vi.stubEnv('QWEN_RUNTIME_DIR', '');
  await fs.writeFile(
    path.join(home, 'settings.json'),
    JSON.stringify({
      advanced: { runtimeOutputDir: runtime },
      context: { fileName: 'nested/context.md' },
    }),
  );
  await expect(run('create', '--to', target)).rejects.toThrow(
    'Unsupported context.fileName',
  );
  await expect(run(...create)).resolves.toMatchObject({
    fileCount: 4,
    excluded: ['context', 'memories', 'sessions'],
  });
  vi.stubEnv('QWEN_RUNTIME_DIR', runtime);
  const snapshot = await run(...create);
  expect(snapshot).toMatchObject({
    sources: ['managed'],
    fileCount: 4,
    excluded: ['context', 'memories', 'sessions'],
  });
  await fs.unlink(path.join(home, 'settings.json'));
  const restore = ['restore', snapshot.snapshotId, '--from', target];
  const dest = path.join(root, 'restored data');
  const into = ['--managed-data-dir', dest];
  const before = (await fs.readdir(root)).sort();
  for (const invalid of [`${dest} `, `${dest} ${path.sep}`]) {
    await expect(
      run(...restore, '--managed-data-dir', invalid),
    ).rejects.toThrow('trailing whitespace');
  }
  expect((await fs.readdir(root)).sort()).toEqual(before);
  await expect(
    run('create', '--to', target, '--managed-data-dir', `${source}\t`),
  ).rejects.toThrow('trailing whitespace');
  await expect(run(...restore)).rejects.toThrow('Specify --to');
  await expect(run(...restore, '--to', dest, ...into)).rejects.toThrow();
  await expect(run(...restore, '--to', dest)).rejects.toThrow(
    'verify snapshot',
  );
  await expect(
    run(...restore, '--managed-data-dir', `${dest};bad`),
  ).rejects.toThrow('cannot contain');
  const ordinary = await run('create', '--to', target);
  await expect(
    run('restore', ordinary.snapshotId, '--from', target, ...into),
  ).rejects.toThrow('managed backup source');
  await expect(fs.stat(dest)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await run(...restore, ...into)).toEqual({
    snapshotId: snapshot.snapshotId,
    publication: expect.stringMatching(
      /^(atomic-no-replace|exclusive-non-atomic)$/,
    ),
    fileCount: 4,
    sources: ['managed'],
  });
  await expect(run(...restore, ...into)).rejects.toThrow();
  if (process.platform !== 'win32') {
    expect((await fs.stat(dest)).mode & 0o777).toBe(0o700);
    const restoredState = await fs.stat(path.join(dest, 'state.json'));
    expect(restoredState.mode & 0o777).toBe(0o600);
  }
  for (const name of [db, 'state.json', 'storage-meta.json']) {
    expect(await fs.readFile(path.join(dest, name))).toEqual(
      await fs.readFile(path.join(source, name)),
    );
  }
});

it.runIf(process.platform !== 'win32')(
  'pins Managed overlap and canonical source guards',
  async () => {
    await run('init', '--to', target);
    const source = path.join(home, 'managed-local');
    const state = await openManagedLocalState(source, {
      cliVersion: '1.0.0',
      runtimeFingerprint: 'fixture',
    });
    const db = 'database/managed.mv.db';
    try {
      await fs.writeFile(path.join(source, db), 'database');
      await state.markStartupReady();
    } finally {
      await state.release();
    }
    const snapshot = await run(
      'create',
      '--to',
      target,
      '--managed-data-dir',
      source,
    );

    const inQwenHome = path.join(home, 'managed-restored');
    await expect(
      run(
        'restore',
        snapshot.snapshotId,
        '--from',
        target,
        '--managed-data-dir',
        inQwenHome,
      ),
    ).rejects.toThrow('overlaps protected root');
    await expect(fs.stat(inQwenHome)).rejects.toMatchObject({ code: 'ENOENT' });

    const outerSource = path.join(root, 'outer-managed');
    const outerState = await openManagedLocalState(outerSource, {
      cliVersion: '1.0.0',
      runtimeFingerprint: 'fixture',
    });
    try {
      await fs.writeFile(path.join(outerSource, db), 'database');
      await outerState.markStartupReady();
    } finally {
      await outerState.release();
    }
    const repoInside = path.join(outerSource, 'repo-inside');
    await fs.mkdir(repoInside);
    await run('init', '--to', repoInside);
    await expect(
      run('create', '--to', repoInside, '--managed-data-dir', outerSource),
    ).rejects.toThrow('overlaps protected root');
    await expect(run('list', '--from', repoInside)).resolves.toEqual([]);

    const keyInside = path.join(outerSource, 'key-inside.bin');
    await fs.writeFile(keyInside, await fs.readFile(key), { mode: 0o600 });
    await expect(
      yargs([
        'backup',
        'create',
        '--to',
        target,
        '--managed-data-dir',
        outerSource,
        '--repository-id',
        repository,
        '--key-file',
        keyInside,
      ])
        .command(backupCommand)
        .exitProcess(false)
        .fail((message, error) => {
          throw error ?? new Error(message);
        })
        .parseAsync(),
    ).rejects.toThrow('overlaps protected root');

    const linkSource = path.join(root, 'link-source');
    await fs.symlink(source, linkSource, 'dir');
    await expect(
      run('create', '--to', target, '--managed-data-dir', linkSource),
    ).rejects.toThrow('canonical path without symlinks');

    const parentLink = path.join(root, 'link-parent');
    await fs.symlink(home, parentLink, 'dir');
    await expect(
      run(
        'create',
        '--to',
        target,
        '--managed-data-dir',
        path.join(parentLink, 'managed-local'),
      ),
    ).rejects.toThrow(
      'resolves through a symlink rather than a canonical path',
    );
  },
);

it('does not publish a snapshot when a source changes after the first block', async () => {
  await run('init', '--to', target);
  const source = path.join(home, 'QWEN.md');
  await fs.truncate(source, 5 * 1024 * 1024);
  const put = DirectoryBackupStorage.prototype.putIfAbsent;
  vi.spyOn(
    DirectoryBackupStorage.prototype,
    'putIfAbsent',
  ).mockImplementationOnce(async function (
    this: DirectoryBackupStorage,
    name,
    data,
  ) {
    const written = await put.call(this, name, data);
    await fs.truncate(source, 1);
    return written;
  });
  await expect(run('create', '--to', target)).rejects.toThrow(
    'collect backup sources',
  );
  expect((await fs.stat(source)).size).toBe(1);
  expect(await run('list', '--from', target)).toEqual([]);
});

it('backs up complete transcript records only on explicit request', async () => {
  const sessionId = 'a'.repeat(32);
  const file = `projects/demo/chats/${sessionId}.jsonl`;
  const record =
    JSON.stringify({
      sessionId,
      uuid: 'first',
      parentUuid: null,
      timestamp: '2026-12-26T00:00:00Z',
      cwd: '/demo',
      version: '1',
      type: 'user',
    }) + '\n';
  await fs.mkdir(path.dirname(path.join(runtime, file)), { recursive: true });
  await fs.writeFile(path.join(runtime, file), record + '{');
  await run('init', '--to', target);
  const ordinary = await run('create', '--to', target);
  expect(ordinary.sources).not.toContain('sessions');
  expect(ordinary.excluded).toContain('sessions');
  const snapshot = await run('create', '--to', target, '--include-sessions');
  expect(snapshot.sources).toContain('sessions');
  expect(snapshot.excluded).not.toContain('sessions');
  const to = path.join(root, 'restored');
  const result = await run(
    'restore',
    snapshot.snapshotId,
    '--from',
    target,
    '--to',
    to,
  );
  expect(result.sources).toContain('sessions');
  expect(await fs.readFile(path.join(to, file), 'utf8')).toBe(record);
});

it('rejects mixed, unknown and mislabeled sources before publishing files', async () => {
  await run('init', '--to', target);
  const storage = await DirectoryBackupStorage.open({
    directory: target,
    repositoryId: repository,
    protectedRoots: [home, runtime],
  });
  const service = await BackupService.open(
    storage,
    repository,
    await fs.readFile(key),
  );
  const ordinary = { source: 'global', path: 'QWEN.md', data: randomBytes(8) };
  const memory = {
    source: 'user-memory',
    path: 'memories/topic.md',
    data: randomBytes(8),
  };
  const dest = path.join(root, 'new');
  for (const files of [
    [ordinary, { ...memory, source: 'unknown' }],
    [{ ...memory, source: 'global' }],
    [{ ...ordinary, source: 'sessions' }],
    [
      {
        source: 'project-memory',
        path: 'imported-project-memory/not-hex/imported/a/0.md',
        data: randomBytes(8),
      },
    ],
  ]) {
    const { snapshotId } = await service.create(files);
    await expect(
      run('restore', snapshotId, '--from', target, '--to', dest),
    ).rejects.toThrow('snapshot sources');
    await expect(fs.stat(dest)).rejects.toMatchObject({ code: 'ENOENT' });
  }
});

it('only initializes explicitly and requires a valid independent key before writing', async () => {
  await expect(run('list', '--from', target)).rejects.toThrow();
  await expect(run('create', '--to', target)).rejects.toThrow();
  await expect(
    run(
      'restore',
      repository,
      '--from',
      target,
      '--to',
      path.join(root, 'new'),
    ),
  ).rejects.toThrow();
  await fs.writeFile(key, randomBytes(31));
  await expect(run('init', '--to', target)).rejects.toThrow('key file');
  for (const dir of [home, runtime, target]) {
    key = path.join(dir, 'bad');
    await fs.writeFile(key, randomBytes(32), { mode: 0o600 });
    await expect(run('init', '--to', target)).rejects.toThrow('key file');
    await fs.unlink(key);
  }
  expect(await fs.readdir(target)).toEqual([]);
});

it('refuses existing, linked and protected destinations and a wrong recovery key', async () => {
  await run('init', '--to', target);
  const { snapshotId } = await run('create', '--to', target);
  const restore = (to: string) =>
    run('restore', snapshotId, '--from', target, '--to', to);
  const empty = path.join(root, 'empty');
  await fs.mkdir(empty);
  await expect(restore(empty)).rejects.toThrow();
  const link = path.join(root, 'linked');
  await fs.symlink(empty, link, 'junction');
  await expect(restore(path.join(link, 'child'))).rejects.toThrow();
  expect(await fs.readdir(empty)).toEqual([]);
  for (const dir of [home, runtime, target])
    await expect(restore(path.join(dir, 'child'))).rejects.toThrow();
  await fs.writeFile(key, randomBytes(32));
  const to = path.join(root, 'new');
  await expect(restore(to)).rejects.toThrow('open repository');
  await expect(fs.stat(to)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('keeps restored data, repositories and keys outside linked user memory', async () => {
  const memories = path.join(runtime, 'memories');
  const notes = path.join(root, 'notes');
  await fs.rename(memories, notes);
  await fs.symlink(notes, memories, 'junction');
  await run('init', '--to', target);
  const { snapshotId, fileCount } = await run('create', '--to', target);
  expect(fileCount).toBe(2);
  const recovered = path.join(notes, 'recovered');
  await expect(
    run('restore', snapshotId, '--from', target, '--to', recovered),
  ).rejects.toThrow('validate restore destination');
  expect(await fs.readdir(notes)).toEqual(['topic.md']);

  const nestedRepo = path.join(notes, 'repo');
  await fs.mkdir(nestedRepo);
  await expect(run('init', '--to', nestedRepo)).rejects.toThrow(
    'overlaps protected root',
  );
  expect(await fs.readdir(nestedRepo)).toEqual([]);
  key = path.join(notes, 'key');
  await fs.writeFile(key, randomBytes(32), { mode: 0o600 });
  await expect(run('list', '--from', target)).rejects.toThrow('read private');
});

it('uses the global runtime setting and verifies all objects before creating output', async () => {
  vi.stubEnv('QWEN_RUNTIME_DIR', undefined);
  await fs.writeFile(
    path.join(home, 'settings.json'),
    JSON.stringify({ advanced: { runtimeOutputDir: runtime } }),
  );
  await run('init', '--to', target);
  const { snapshotId, fileCount } = await run('create', '--to', target);
  expect(fileCount).toBe(2);
  const objects = path.join(
    target,
    'qwen-code',
    repository,
    'objects',
    snapshotId,
  );
  await fs.writeFile(
    path.join(objects, (await fs.readdir(objects))[0]),
    'corrupt',
  );
  const to = path.join(root, 'out');
  await expect(
    run('restore', snapshotId, '--from', target, '--to', to),
  ).rejects.toThrow('verify snapshot');
  await expect(fs.stat(to)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('round trips indexed nested and imported memories and excludes Managed transcripts', async () => {
  const projectRel = 'projects/demo/memory';
  const identity = 'e'.repeat(64);
  const importedRel = `imported-project-memory/${identity}`;
  const topicPaths = [
    'memories/imported/batch/0.md',
    `${projectRel}/project/subtopic/note.md`,
    `${importedRel}/imported/batch/0.md`,
  ];
  for (const rel of topicPaths) {
    await fs.mkdir(path.dirname(path.join(runtime, rel)), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(runtime, rel),
      `---\ntype: project\nname: ${rel}\ndescription: test\n---\ncontent ${rel}\n`,
    );
  }
  for (const [dir, scope] of [
    ['memories', 'user'],
    [projectRel, 'project'],
    [importedRel, 'project'],
  ] as const) {
    await rebuildAutoMemoryIndexAtRoot(path.join(runtime, dir), scope);
    await fs.mkdir(path.join(runtime, dir, 'archive'), { recursive: true });
    await fs.writeFile(path.join(runtime, dir, 'archive', 'old.md'), 'archive');
  }

  const managedId = 'f'.repeat(32);
  const ordinaryId = 'a'.repeat(31) + 'b';
  const record = (id: string, subtype?: string) =>
    JSON.stringify({
      sessionId: id,
      uuid: 'uuid-' + id.slice(0, 4),
      parentUuid: null,
      timestamp: '2026-12-26T00:00:00Z',
      cwd: '/demo',
      version: '1',
      type: subtype ? 'system' : 'user',
      ...(subtype
        ? { subtype, systemPayload: { engine: 'managed', version: 1 } }
        : {}),
    }) + '\n';
  const managedRel = `projects/demo/chats/${managedId}.jsonl`;
  const archivedManagedRel = `projects/demo/chats/archive/${managedId.slice(0, 31)}c.jsonl`;
  const ordinaryRel = `projects/demo/chats/${ordinaryId}.jsonl`;
  for (const rel of [managedRel, archivedManagedRel, ordinaryRel]) {
    await fs.mkdir(path.dirname(path.join(runtime, rel)), {
      recursive: true,
    });
  }
  await fs.writeFile(
    path.join(runtime, managedRel),
    record(managedId, 'session_execution_engine') +
      record(managedId, 'managed_session_header_v1'),
  );
  await fs.writeFile(
    path.join(runtime, archivedManagedRel),
    record(managedId.slice(0, 31) + 'c', 'session_execution_engine'),
  );
  await fs.writeFile(path.join(runtime, ordinaryRel), record(ordinaryId));

  await run('init', '--to', target);
  const created = await run('create', '--to', target, '--include-sessions');
  expect(created.excluded).toEqual(['Managed']);
  expect(created.sources).toEqual(expect.arrayContaining(['sessions']));

  await fs.rm(home, { recursive: true });
  await fs.rm(runtime, { recursive: true });
  const to = path.join(root, 'restored');
  const restored = await run(
    'restore',
    created.snapshotId,
    '--from',
    target,
    '--to',
    to,
  );
  expect(restored.sources).toEqual(
    expect.arrayContaining(['global', 'sessions']),
  );
  expect(await fs.readFile(path.join(to, ordinaryRel), 'utf8')).toBe(
    record(ordinaryId),
  );
  await expect(fs.stat(path.join(to, managedRel))).rejects.toMatchObject({
    code: 'ENOENT',
  });
  await expect(
    fs.stat(path.join(to, archivedManagedRel)),
  ).rejects.toMatchObject({ code: 'ENOENT' });

  for (const rel of topicPaths) {
    expect(await fs.readFile(path.join(to, rel), 'utf8')).toContain(
      `content ${rel}`,
    );
  }
  for (const dir of ['memories', projectRel, importedRel]) {
    await expect(
      fs.stat(path.join(to, dir, 'archive', 'old.md')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    const index = await fs.readFile(path.join(to, dir, 'MEMORY.md'), 'utf8');
    for (const match of index.matchAll(/\]\(([^)\s]+\.md)\)/g)) {
      expect(
        (
          await fs.stat(path.join(to, dir, decodeURIComponent(match[1])))
        ).isFile(),
      ).toBe(true);
    }
  }
  expect(isManagedExecutionTranscriptSync(path.join(to, ordinaryRel))).toBe(
    false,
  );
});

it.runIf(process.platform !== 'win32')(
  'refuses a group- or world-readable private key file',
  async () => {
    await run('init', '--to', target);
    await fs.chmod(key, 0o644);
    await expect(run('create', '--to', target)).rejects.toThrow('key file');
    await fs.chmod(key, 0o600);
    await expect(run('create', '--to', target)).resolves.toBeDefined();
  },
);

it('canonicalizes symlinked data roots and follows a symlinked user memory root', async () => {
  const realHome = path.join(root, 'real-qwen');
  const realRuntime = path.join(root, 'real-runtime');
  const dotfiles = path.join(root, 'dotfiles-memories');
  await fs.mkdir(realHome);
  await fs.mkdir(path.join(dotfiles, 'sub'), { recursive: true });
  await fs.writeFile(path.join(dotfiles, 'style.md'), 'style from dotfiles');
  await fs.writeFile(path.join(dotfiles, 'sub', 'kept.md'), 'nested kept');
  const outsideDir = path.join(root, 'outside-mem');
  await fs.mkdir(outsideDir);
  await fs.writeFile(path.join(outsideDir, 'secret.md'), 'outside secret');
  await fs.symlink(
    path.join(outsideDir, 'secret.md'),
    path.join(dotfiles, 'sub', 'inner-link.md'),
  );
  await fs.mkdir(realRuntime, { recursive: true });
  await fs.symlink(dotfiles, path.join(realRuntime, 'memories'), 'dir');
  await fs.rename(path.join(home, 'QWEN.md'), path.join(realHome, 'QWEN.md'));
  await fs.rm(home, { recursive: true, force: true });
  await fs.rm(runtime, { recursive: true, force: true });
  const linkHome = path.join(root, 'link-qwen');
  const linkRuntime = path.join(root, 'link-runtime');
  await fs.symlink(realHome, linkHome, 'dir');
  await fs.symlink(realRuntime, linkRuntime, 'dir');
  vi.stubEnv('QWEN_HOME', linkHome);
  vi.stubEnv('QWEN_RUNTIME_DIR', linkRuntime);

  await run('init', '--to', target);
  const created = await run('create', '--to', target);
  expect(created.sources).toEqual(
    expect.arrayContaining(['global', 'user-memory']),
  );
  const to = path.join(root, 'restored-links');
  await run('restore', created.snapshotId, '--from', target, '--to', to);
  expect(await fs.readFile(path.join(to, 'QWEN.md'), 'utf8')).toBe('original');
  expect(await fs.readFile(path.join(to, 'memories', 'style.md'), 'utf8')).toBe(
    'style from dotfiles',
  );
  expect(
    await fs.readFile(path.join(to, 'memories', 'sub', 'kept.md'), 'utf8'),
  ).toBe('nested kept');
  await expect(
    fs.stat(path.join(to, 'memories', 'sub', 'inner-link.md')),
  ).rejects.toMatchObject({ code: 'ENOENT' });
});

it('reports actual restored sources without claiming Managed exclusion on older snapshots', async () => {
  const sessionId = '0'.repeat(32);
  const managedRecord =
    JSON.stringify({
      sessionId,
      uuid: 'm-1',
      parentUuid: null,
      timestamp: '2026-12-26T00:00:00Z',
      cwd: '/demo',
      version: '1',
      type: 'system',
      subtype: 'session_execution_engine',
      systemPayload: { engine: 'managed', version: 1 },
    }) + '\n';
  await run('init', '--to', target);
  const storage = await DirectoryBackupStorage.open({
    directory: target,
    repositoryId: repository,
    protectedRoots: [home, runtime],
  });
  const service = await BackupService.open(
    storage,
    repository,
    await fs.readFile(key),
  );
  const { snapshotId } = await service.create([
    { source: 'global', path: 'QWEN.md', data: Buffer.from('context') },
    {
      source: 'sessions',
      path: `projects/demo/chats/${sessionId}.jsonl`,
      data: Buffer.from(managedRecord),
    },
  ]);
  const to = path.join(root, 'restored-legacy');
  const result = await run('restore', snapshotId, '--from', target, '--to', to);
  expect(result.sources).toEqual(['global', 'sessions']);
  expect(result).not.toHaveProperty('excluded');
  expect(
    await fs.readFile(
      path.join(to, 'projects', 'demo', 'chats', `${sessionId}.jsonl`),
      'utf8',
    ),
  ).toBe(managedRecord);
  expect(
    isManagedExecutionTranscriptSync(
      path.join(to, 'projects', 'demo', 'chats', `${sessionId}.jsonl`),
    ),
  ).toBe(true);
});

it('round trips hard-linked indexed memories and a final record without newline', async () => {
  const memories = path.join(runtime, 'memories');
  const body =
    '---\ntype: user\nname: linked\ndescription: test\n---\nhard body\n';
  await fs.writeFile(path.join(memories, 'general.md'), body);
  await fs.link(
    path.join(memories, 'general.md'),
    path.join(memories, 'linked.md'),
  );
  await rebuildAutoMemoryIndexAtRoot(memories, 'user');
  const id = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
  const record =
    JSON.stringify({
      sessionId: id,
      uuid: 'u-tail',
      parentUuid: null,
      timestamp: '2026-12-26T00:00:00Z',
      cwd: '/demo',
      version: '1',
      type: 'user',
    }) + '\n\n';
  const withoutFinalNewline = record.slice(0, -2);
  const transcriptRel = `projects/demo/chats/${id}.jsonl`;
  await fs.mkdir(path.join(runtime, 'projects', 'demo', 'chats'), {
    recursive: true,
  });
  await fs.writeFile(
    path.join(runtime, transcriptRel),
    record + withoutFinalNewline,
  );
  await run('init', '--to', target);
  const created = await run('create', '--to', target, '--include-sessions');
  expect(created.fileCount).toBe(6);
  await fs.rm(home, { recursive: true });
  await fs.rm(runtime, { recursive: true });
  const to = path.join(root, 'restored-hardlink');
  await run('restore', created.snapshotId, '--from', target, '--to', to);
  expect(
    await fs.readFile(path.join(to, 'memories', 'general.md'), 'utf8'),
  ).toBe(body);
  expect(
    await fs.readFile(path.join(to, 'memories', 'linked.md'), 'utf8'),
  ).toBe(body);
  expect(
    await fs.readFile(path.join(to, 'memories', 'MEMORY.md'), 'utf8'),
  ).toContain('linked.md');
  expect(await fs.readFile(path.join(to, transcriptRel), 'utf8')).toBe(
    record + withoutFinalNewline,
  );
});

it('includes the underlying cause message in failed-step errors', async () => {
  const error = await run(
    'list',
    '--from',
    path.join(root, 'nonexistent'),
  ).then(
    () => undefined,
    (e: unknown) => e as Error,
  );
  expect(error?.message).toMatch(/^Backup failed to .+\..+\(.+\)/);
});

it('backs up configured global context files including AGENTS.md and follows context symlinks', async () => {
  await fs.unlink(path.join(home, 'QWEN.md'));
  await fs.writeFile(path.join(home, 'AGENTS.md'), 'agents instructions');
  await run('init', '--to', target);
  let created = await run('create', '--to', target);
  expect(created.sources).toContain('global');
  let to = path.join(root, 'restored-agents');
  const restored = await run(
    'restore',
    created.snapshotId,
    '--from',
    target,
    '--to',
    to,
  );
  expect(restored.fileCount).toBe(created.fileCount);
  expect(await fs.readFile(path.join(to, 'AGENTS.md'), 'utf8')).toBe(
    'agents instructions',
  );

  const dotfile = path.join(root, 'dotfiles-QWEN.md');
  await fs.writeFile(dotfile, 'symlinked global context');
  await fs.symlink(dotfile, path.join(home, 'QWEN.md'));
  created = await run('create', '--to', target);
  to = path.join(root, 'restored-sym-context');
  await run('restore', created.snapshotId, '--from', target, '--to', to);
  expect((await fs.lstat(path.join(to, 'QWEN.md'))).isSymbolicLink()).toBe(
    false,
  );
  expect(await fs.readFile(path.join(to, 'QWEN.md'), 'utf8')).toBe(
    'symlinked global context',
  );
  expect(await fs.readFile(path.join(to, 'AGENTS.md'), 'utf8')).toBe(
    'agents instructions',
  );
});

it('honours settings context.fileName string or array and restores custom context names', async () => {
  await fs.unlink(path.join(home, 'QWEN.md'));
  await fs.writeFile(
    path.join(home, 'settings.json'),
    JSON.stringify({ context: { fileName: ['CUSTOM_CTX.md', 'QWEN.md'] } }),
  );
  await fs.writeFile(path.join(home, 'CUSTOM_CTX.md'), 'custom context body');
  await run('init', '--to', target);
  const created = await run('create', '--to', target);
  expect(created.sources).toContain('global');
  // Restored on a default-config home: bare .md context names remain allowed.
  await fs.unlink(path.join(home, 'settings.json'));
  const to = path.join(root, 'restored-custom');
  const result = await run(
    'restore',
    created.snapshotId,
    '--from',
    target,
    '--to',
    to,
  );
  expect(result.fileCount).toBe(created.fileCount);
  expect(await fs.readFile(path.join(to, 'CUSTOM_CTX.md'), 'utf8')).toBe(
    'custom context body',
  );
});

it('restores an uppercase .md global context file name', async () => {
  await fs.writeFile(
    path.join(home, 'settings.json'),
    JSON.stringify({ context: { fileName: 'QWEN.MD' } }),
  );
  await fs.writeFile(path.join(home, 'QWEN.MD'), 'uppercase context body');
  await run('init', '--to', target);
  const created = await run('create', '--to', target);
  const to = path.join(root, 'restored-uppercase');
  await run('restore', created.snapshotId, '--from', target, '--to', to);
  expect(await fs.readdir(to)).toContain('QWEN.MD');
  expect(await fs.readFile(path.join(to, 'QWEN.MD'), 'utf8')).toBe(
    'uppercase context body',
  );
});

it('lists and restores with an explicit runtime when settings are unreadable', async () => {
  await run('init', '--to', target);
  const { snapshotId } = await run('create', '--to', target);
  const settings = path.join(home, 'settings.json');
  await fs.writeFile(settings, '{"context":');
  const listed = await run('list', '--from', target);
  expect(listed).toEqual([expect.objectContaining({ snapshotId })]);
  const to = path.join(root, 'restored-after-corruption');
  await run('restore', snapshotId, '--from', target, '--to', to);
  expect(await fs.readFile(path.join(to, 'QWEN.md'), 'utf8')).toBe('original');
  await expect(run('create', '--to', target)).rejects.toThrow('settings.json');
  expect(await fs.readFile(settings, 'utf8')).toBe('{"context":');
});

it('backs up and restores more than 16 configured context files without truncating', async () => {
  const names = Array.from({ length: 17 }, (_, i) => `c${i + 1}.md`);
  await fs.writeFile(
    path.join(home, 'settings.json'),
    JSON.stringify({ context: { fileName: names } }),
  );
  for (const name of names) {
    await fs.writeFile(path.join(home, name), `body-${name}`);
  }
  await run('init', '--to', target);
  const created = await run('create', '--to', target);
  const to = path.join(root, 'restored-many');
  await run('restore', created.snapshotId, '--from', target, '--to', to);
  for (const name of names) {
    expect(await fs.readFile(path.join(to, name), 'utf8')).toBe(`body-${name}`);
  }
});

it('refuses create loudly on unsupported context.fileName entries and still restores earlier snapshots', async () => {
  await run('init', '--to', target);
  const healthy = await run('create', '--to', target);
  for (const bad of [
    'CONTEXT.txt',
    'AGENTS',
    'NOTES.markdown',
    'docs/CTX.md',
    './CTX.md',
    '配置.md',
    'my ctx.md',
    '.ctx.md',
  ]) {
    await fs.writeFile(
      path.join(home, 'settings.json'),
      JSON.stringify({ context: { fileName: ['QWEN.md', bad] } }),
    );
    await expect(run('create', '--to', target)).rejects.toThrow(
      `Unsupported context.fileName for backup: ${bad}`,
    );
  }
  const listed = await run('list', '--from', target);
  expect(listed.map((item: { snapshotId: string }) => item.snapshotId)).toEqual(
    [healthy.snapshotId],
  );
  const to = path.join(root, 'restored-after-bad-config');
  await run('restore', healthy.snapshotId, '--from', target, '--to', to);
  expect(await fs.readFile(path.join(to, 'QWEN.md'), 'utf8')).toBe('original');
});

it('trims context names and ignores blank or non-string items without coupling restore to settings', async () => {
  await fs.writeFile(
    path.join(home, 'settings.json'),
    JSON.stringify({ context: { fileName: ['  ', '  PADDED.md  '] } }),
  );
  await fs.writeFile(path.join(home, 'PADDED.md'), 'padded body');
  await run('init', '--to', target);
  const first = await run('create', '--to', target);
  const to = path.join(root, 'restored-padded');
  await run('restore', first.snapshotId, '--from', target, '--to', to);
  expect(await fs.readFile(path.join(to, 'PADDED.md'), 'utf8')).toBe(
    'padded body',
  );
  await expect(fs.stat(path.join(to, 'QWEN.md'))).rejects.toMatchObject({
    code: 'ENOENT',
  });

  // Whitespace-only string behaves like core setMemoryFilename: keep defaults.
  await fs.writeFile(
    path.join(home, 'settings.json'),
    JSON.stringify({ context: { fileName: '   ' } }),
  );
  const defaultsSnap = await run('create', '--to', target);
  const defaultsOut = path.join(root, 'restored-defaults');
  await run(
    'restore',
    defaultsSnap.snapshotId,
    '--from',
    target,
    '--to',
    defaultsOut,
  );
  expect(await fs.readFile(path.join(defaultsOut, 'QWEN.md'), 'utf8')).toBe(
    'original',
  );

  // Malformed array entries never block restoring an existing snapshot.
  await fs.writeFile(
    path.join(home, 'settings.json'),
    JSON.stringify({ context: { fileName: [null, 'QWEN.md'] } }),
  );
  const to2 = path.join(root, 'restored-null-item');
  await run('restore', first.snapshotId, '--from', target, '--to', to2);
  expect(await fs.readFile(path.join(to2, 'PADDED.md'), 'utf8')).toBe(
    'padded body',
  );
});

it('rejects non-context global paths on restore', async () => {
  await run('init', '--to', target);
  for (const badPath of ['settings.json', 'sub/ctx.md']) {
    const storage = await DirectoryBackupStorage.open({
      directory: target,
      repositoryId: repository,
      protectedRoots: [home, runtime],
    });
    const service = await BackupService.open(
      storage,
      repository,
      await fs.readFile(key),
    );
    const { snapshotId } = await service.create([
      { source: 'global', path: badPath, data: Buffer.from('x') },
    ]);
    const to = path.join(root, 'bad-global-out');
    await expect(
      run('restore', snapshotId, '--from', target, '--to', to),
    ).rejects.toThrow();
    await expect(fs.stat(to)).rejects.toMatchObject({ code: 'ENOENT' });
    await fs.rm(to, { recursive: true, force: true });
  }
});

it('skips an unreadable manifest in list and reports its ID on stderr', async () => {
  await run('init', '--to', target);
  await run('create', '--to', target);
  await run('create', '--to', target);
  const repoDir = path.join(target, 'qwen-code', repository, 'snapshots');
  const entries = (await fs.readdir(repoDir)).sort();
  const victim = entries.find((e) => e.endsWith('.enc'))!;
  expect(victim).toBeTruthy();
  await fs.appendFile(path.join(repoDir, victim), Buffer.from('corrupt'));
  const stderr = vi
    .spyOn(process.stderr, 'write')
    .mockImplementation(() => true);
  try {
    const listed = await run('list', '--from', target);
    expect(listed).toHaveLength(1);
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('Skipping unreadable backup manifest:'),
    );
  } finally {
    stderr.mockRestore();
  }
});

it.runIf(process.platform !== 'win32')(
  'refuses a hard-linked private key file',
  async () => {
    await fs.link(key, path.join(root, 'key-hardlink'));
    await expect(run('create', '--to', target)).rejects.toThrow('key file');
  },
);

it('gives distinct diagnostic causes for failed validations without exposing key bytes', async () => {
  await run('init', '--to', target);
  const { snapshotId } = await run('create', '--to', target);
  const keyBytes = await fs.readFile(key);
  const originalKey = key;
  const messages: string[] = [];
  const capture = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).cause).toBeInstanceOf(Error);
      const msg = error instanceof Error ? error.message : String(error);
      messages.push(msg);
      return msg;
    }
    throw new Error('Expected command to fail');
  };

  try {
    expect(
      await capture(
        run(
          'restore',
          snapshotId,
          '--from',
          target,
          '--to',
          path.join(runtime, 'out'),
        ),
      ),
    ).toContain('overlaps protected root');

    const hard = path.join(root, 'hard-key');
    await fs.link(key, hard);
    expect(await capture(run('list', '--from', target))).toContain(
      'exactly one link',
    );
    await fs.unlink(hard);

    if (process.platform !== 'win32') {
      await fs.chmod(key, 0o644);
      expect(await capture(run('list', '--from', target))).toContain(
        'group or other permissions',
      );
      await fs.chmod(key, 0o600);

      const linkKey = path.join(root, 'linked-key');
      await fs.symlink(key, linkKey);
      key = linkKey;
      expect(await capture(run('list', '--from', target))).toContain('symlink');
      key = originalKey;
    }

    key = path.join(root, 'absent-key');
    expect(await capture(run('list', '--from', target))).toContain('missing');

    key = path.join(root, 'short-key');
    await fs.writeFile(key, Buffer.alloc(31, 7), { mode: 0o600 });
    expect(await capture(run('list', '--from', target))).toContain(
      'exactly 32 bytes',
    );
  } finally {
    key = originalKey;
    await fs.chmod(key, 0o600).catch(() => {});
  }
  expect(new Set(messages).size).toBe(messages.length);
  for (const msg of messages) {
    expect(msg).not.toContain(keyBytes.toString('hex'));
  }
});
