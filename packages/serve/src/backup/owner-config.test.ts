/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  chmod,
  chown,
  link,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DirectoryBackupStorage } from './directory.js';
import { BackupService } from './engine.js';
import { isValidOssPrefix, OssBackupStorage } from './oss.js';
import { loadOwnerBackupTargets } from './owner-config.js';
import { createBackupScheduler, protectedBackupRoots } from './targets.js';

describe.skipIf(!process.geteuid)('private owner schedules', () => {
  let base: string;
  let file: string;
  let home: string;
  let keyFile: string;
  let directory: string;
  const repositoryId = 'a'.repeat(32);
  const key = Buffer.alloc(32, 42);
  const privateMode = { mode: 0o600 };
  const target = () => ({
    type: 'directory',
    id: 'disk',
    name: 'Disk',
    intervalMinutes: 1,
    directory,
    repositoryId,
    keyFile,
  });
  beforeEach(async () => {
    base = await mkdtemp(join(await realpath(tmpdir()), 'owner-backup-'));
    home = join(base, 'data');
    directory = join(base, 'repo');
    keyFile = join(base, 'key');
    file = join(base, 'config');
    await mkdir(home);
    await mkdir(directory);
    await writeFile(keyFile, key, privateMode);
    await writeFile(file, JSON.stringify({ targets: [target()] }), privateMode);
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await rm(base, { recursive: true, force: true });
  });

  it('rechecks private ancestors for config and lazy key reads without exposing paths', async () => {
    const [disk] = await loadOwnerBackupTargets(file, []);
    await chmod(base, 0o770);
    for (const read of [
      () => loadOwnerBackupTargets(file, []),
      () => disk.loadRecoveryKey(),
    ]) {
      await expect(read()).rejects.toMatchObject({
        cause: { message: 'Unsafe private directory' },
      });
    }
  });

  it('follows the user memory root but excludes private files and repositories there', async () => {
    const memory = join(base, 'external');
    const link = join(home, 'memories');
    await mkdir(memory);
    await symlink(memory, link);
    await writeFile(join(memory, '.topic.md'), 'linked');
    await symlink(keyFile, join(memory, 'skip.md'));
    const roots = { qwenHome: home, runtimeRoot: home };
    const excluded = protectedBackupRoots(roots);
    const config = join(memory, 'config');
    await writeFile(
      config,
      JSON.stringify({ targets: [target()] }),
      privateMode,
    );
    await expect(loadOwnerBackupTargets(config, excluded)).rejects.toThrow();
    const storage = await DirectoryBackupStorage.create({
      directory,
      repositoryId,
      protectedRoots: [home],
    });
    const service = await BackupService.initialize(storage, repositoryId, key);
    const [disk] = await loadOwnerBackupTargets(file, excluded);
    const scheduler = createBackupScheduler([disk], roots);
    scheduler.start();
    scheduler.run('disk');
    await scheduler.close();
    const [snapshot] = await service.list();
    expect(await service.restore(snapshot.snapshotId)).toEqual([
      {
        source: 'user-memory',
        path: 'memories/.topic.md',
        data: Buffer.from('linked'),
      },
    ]);
    await rm(link);
    await symlink(directory, link);
    await expect(
      DirectoryBackupStorage.open({
        directory,
        repositoryId,
        protectedRoots: excluded,
      }),
    ).rejects.toThrow(/overlaps/);
  });

  it('publishes on the timer only after the correct key is supplied, then rejects changed permissions', async () => {
    const storage = await DirectoryBackupStorage.create({
      directory,
      repositoryId,
      protectedRoots: [home],
    });
    const service = await BackupService.initialize(storage, repositoryId, key);
    await writeFile(join(home, 'QWEN.md'), 'fixture');
    const targets = await loadOwnerBackupTargets(file, [home]);
    const scheduler = createBackupScheduler(targets, {
      qwenHome: home,
      runtimeRoot: home,
    });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      scheduler.start();
      for (const status of ['failed', 'idle', 'failed']) {
        if (status === 'idle') await writeFile(keyFile, key);
        else if (scheduler.list()[0].lastSuccessAt) await chmod(keyFile, 0o644);
        else await writeFile(keyFile, Buffer.alloc(32));
        vi.advanceTimersByTime(60000);
        expect(scheduler.list()[0].status).toBe('running');
        await vi.waitFor(() => expect(scheduler.list()[0].status).toBe(status));
      }
    } finally {
      await scheduler.close();
      vi.useRealTimers();
    }
    const snapshots = await service.list();
    expect(snapshots).toHaveLength(1);
    expect(
      (await service.restore(snapshots[0].snapshotId))[0].data.toString(),
    ).toBe('fixture');
    expect(JSON.stringify(scheduler.list())).not.toContain(base);
  });

  it('warns without publishing when ordinary data shrinks unexpectedly', async () => {
    const storage = await DirectoryBackupStorage.create({
      directory,
      repositoryId,
      protectedRoots: [home],
    });
    const service = await BackupService.initialize(storage, repositoryId, key);
    const warn = vi.fn();
    const scheduler = createBackupScheduler(
      await loadOwnerBackupTargets(file, [home]),
      { qwenHome: home, runtimeRoot: home },
      warn,
    );
    scheduler.start();
    try {
      for (const text of ['synthetic fixture', 'x']) {
        await writeFile(join(home, 'QWEN.md'), text);
        expect(scheduler.run('disk')).toBe('accepted');
        await vi.waitFor(() =>
          expect(scheduler.list()[0].status).not.toBe('running'),
        );
      }
    } finally {
      await scheduler.close();
    }
    expect(warn.mock.calls).toEqual([['disk', 'Possible backup source loss']]);
    expect(await service.list()).toHaveLength(1);
  });

  it('rejects workspace or linked config, loose permissions, relative paths and inline secrets', async () => {
    const alias = join(base, 'alias');
    await symlink(file, alias);
    for (const path of [alias, 'relative', file]) {
      await expect(
        loadOwnerBackupTargets(path, path === file ? [base] : []),
      ).rejects.toThrow(/backup-config/);
    }
    await chmod(file, 0o644);
    await expect(loadOwnerBackupTargets(file, [])).rejects.toThrow(
      /backup-config/,
    );
    await chmod(file, 0o600);
    for (const extra of [
      { keyFile: 'relative' },
      { key: 'synthetic' },
      { type: 'oss' },
    ]) {
      await writeFile(
        file,
        JSON.stringify({ targets: [{ ...target(), ...extra }] }),
      );
      await expect(loadOwnerBackupTargets(file, [])).rejects.toThrow(
        /^Invalid or inaccessible private --backup-config file: /,
      );
    }
  });

  const cloud = () => ({
    type: 'oss',
    id: 'cloud',
    name: 'Cloud',
    intervalMinutes: 1,
    region: 'cn-hangzhou',
    bucket: 'synthetic-bucket',
    prefix: 'daily',
    repositoryId,
    keyFile,
    credentialsFile: join(base, 'sts'),
  });
  const credentials = {
    accessKeyId: 'fixture',
    accessKeySecret: 'synthetic',
    securityToken: 'first',
  };

  it('accepts only CLI-addressable OSS prefixes at startup', async () => {
    const load = async (prefix: string) => {
      await writeFile(
        file,
        JSON.stringify({ targets: [target(), { ...cloud(), prefix }] }),
      );
      return loadOwnerBackupTargets(file, [home]);
    };
    const limit = 'a'.repeat(906);
    for (const prefix of ['', '/a', 'a/', 'a//b', 'a/.b', 'a b', `${limit}b`]) {
      await expect(load(prefix)).rejects.toThrow(
        /^Invalid or inaccessible private --backup-config file: /,
      );
    }
    for (const prefix of [limit, 'A_1/-daily.v2']) {
      await expect(load(prefix)).resolves.toMatchObject([
        { type: 'directory', directory },
        { type: 'oss', prefix },
      ]);
    }
  });

  it('rejects endpoint overrides and rechecks private STS files across targets', async () => {
    for (const extra of [
      { endpoint: 'https://example.invalid' },
      { credentials },
    ]) {
      await writeFile(
        file,
        JSON.stringify({ targets: [{ ...cloud(), ...extra }] }),
      );
      await expect(loadOwnerBackupTargets(file, [])).rejects.toThrow(
        /^Invalid or inaccessible private --backup-config file: /,
      );
    }
    const roots = protectedBackupRoots({ qwenHome: home, runtimeRoot: home });
    const alias = join(base, 'repo-alias');
    await symlink(directory, alias);
    for (const dir of [directory, base]) {
      const credentialsFile = join(dir, 'sts');
      await writeFile(
        credentialsFile,
        JSON.stringify(credentials),
        privateMode,
      );
      await writeFile(
        file,
        JSON.stringify({
          targets: [
            { ...cloud(), credentialsFile },
            { ...target(), directory: alias },
          ],
        }),
      );
      const [oss, disk] = await loadOwnerBackupTargets(file, roots);
      expect(disk).toMatchObject({ type: 'directory', directory });
      if (oss.type !== 'oss') throw new Error();
      if (dir === base) {
        await expect(oss.loadCredentials()).resolves.toEqual(credentials);
        await chmod(base, 0o770);
        await expect(oss.loadCredentials()).rejects.toMatchObject({
          cause: { message: 'Unsafe private directory' },
        });
        await chmod(base, 0o700);
        await chmod(credentialsFile, 0o644);
        await expect(oss.loadCredentials()).rejects.toThrow(
          /^Cannot read private backup STS credentials: /,
        );
        await chmod(credentialsFile, 0o600);
        await symlink(base, join(home, 'memories'));
      }
      await expect(oss.loadCredentials()).rejects.toThrow(
        /^Cannot read private backup STS credentials: /,
      );
    }
  });

  it('cancels pending OSS requests and redacts transport errors', async () => {
    const oss = cloud();
    await writeFile(file, JSON.stringify({ targets: [oss] }));
    await writeFile(
      oss.credentialsFile,
      JSON.stringify(credentials),
      privateMode,
    );
    const transport = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(new Error(oss.credentialsFile)),
          );
        }),
    );
    vi.stubGlobal('fetch', transport);
    const warn = vi.fn();
    const scheduler = createBackupScheduler(
      await loadOwnerBackupTargets(file, [home]),
      { qwenHome: home, runtimeRoot: home },
      warn,
    );
    scheduler.start();
    try {
      scheduler.run('cloud');
      await vi.waitFor(() => expect(transport).toHaveBeenCalledOnce());
    } finally {
      await scheduler.close();
    }
    expect(transport.mock.calls[0][1].signal?.aborted).toBe(true);
    expect(warn.mock.calls).toEqual([['cloud', 'Backup cancelled']]);
  });

  it('rotates STS on mixed ticks and publishes only authenticated, loss-safe OSS snapshots', async () => {
    const oss = cloud();
    const objects = new Map<string, ArrayBuffer>();
    const tokens = new Set<string>();
    let versioned = false;
    const transport = vi.fn(async (url: string, init: RequestInit) => {
      const { origin, pathname, searchParams } = new URL(url);
      expect(origin).toBe(
        'https://synthetic-bucket.oss-cn-hangzhou.aliyuncs.com',
      );
      expect(init.redirect).toBe('error');
      const headers = new Headers(init.headers);
      tokens.add(headers.get('x-oss-security-token')!);
      if (searchParams.has('versioning'))
        return new Response(
          versioned
            ? '<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>'
            : '<VersioningConfiguration/>',
        );
      if (searchParams.has('prefix')) {
        const entries = [...objects.keys()]
          .filter((k) => k.startsWith(searchParams.get('prefix')!))
          .map((k) => `<Contents><Key>${k}</Key></Contents>`)
          .join('');
        return new Response(
          `<ListBucketResult>${entries}<IsTruncated>false</IsTruncated></ListBucketResult>`,
        );
      }
      const name = pathname.slice(1);
      expect(name.startsWith(`daily/qwen-code/${repositoryId}/`)).toBe(true);
      if (init.method === 'PUT') {
        expect(headers.get('x-oss-forbid-overwrite')).toBe('true');
        expect(objects.has(name)).toBe(false);
        objects.set(name, await new Response(init.body).arrayBuffer());
        return new Response();
      }
      return objects.has(name)
        ? new Response(objects.get(name))
        : new Response('<Error><Code>NoSuchKey</Code></Error>', {
            status: 404,
          });
    });
    vi.stubGlobal('fetch', transport);
    const disk = await BackupService.initialize(
      await DirectoryBackupStorage.create({
        directory,
        repositoryId,
        protectedRoots: [home],
      }),
      repositoryId,
      key,
    );
    await writeFile(
      file,
      JSON.stringify({
        targets: [{ ...target(), keyFile: join(base, 'disk-key') }, oss],
      }),
    );
    await writeFile(join(base, 'disk-key'), key, privateMode);
    await writeFile(
      oss.credentialsFile,
      JSON.stringify(credentials),
      privateMode,
    );
    const context = join(home, 'CUSTOM.md');
    await writeFile(context, 'synthetic fixture');
    const warn = vi.fn();
    const scheduler = createBackupScheduler(
      await loadOwnerBackupTargets(file, [home]),
      { qwenHome: home, runtimeRoot: home },
      warn,
      'CUSTOM.md',
    );
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    scheduler.start();
    async function tick(status: string) {
      tokens.clear();
      vi.advanceTimersByTime(60000);
      expect(scheduler.list().map((t) => t.status)).toEqual([
        'running',
        'running',
      ]);
      await vi.waitFor(() =>
        expect(scheduler.list().map((t) => t.status)).toEqual(['idle', status]),
      );
    }
    try {
      await tick('failed');
      expect(objects.size).toBe(0);
      const service = await BackupService.initialize(
        new OssBackupStorage({ ...oss, credentials }),
        repositoryId,
        key,
      );
      await writeFile(keyFile, Buffer.alloc(32));
      await tick('failed');
      expect(objects.size).toBe(1);
      await writeFile(keyFile, key);
      versioned = true;
      transport.mockClear();
      await tick('failed');
      expect(
        transport.mock.calls.some(([url]) => url.endsWith('?versioning')),
      ).toBe(true);
      expect(
        transport.mock.calls.every(([, init]) => init.method === 'GET'),
      ).toBe(true);
      expect(objects.size).toBe(1);
      versioned = false;
      for (const securityToken of ['first', 'second']) {
        await writeFile(
          oss.credentialsFile,
          JSON.stringify({ ...credentials, securityToken }),
        );
        await tick('idle');
        expect([...tokens]).toEqual([securityToken]);
      }
      expect(await disk.list()).toHaveLength(5);
      await writeFile(context, 'x');
      expect(scheduler.run('cloud')).toBe('accepted');
      await vi.waitFor(() => expect(scheduler.list()[1].status).toBe('failed'));
      expect(warn.mock.calls).toEqual([
        ...Array(3).fill(['cloud', 'Backup failed']),
        ['cloud', 'Possible backup source loss'],
      ]);
      const snapshots = await service.list();
      expect(snapshots).toHaveLength(2);
      expect(
        (await service.restore(snapshots[0].snapshotId))[0].data.toString(),
      ).toBe('synthetic fixture');
    } finally {
      await scheduler.close();
      vi.useRealTimers();
    }
  });

  it('rejects keys in source or destination trees and rechecks links', async () => {
    const [disk] = await loadOwnerBackupTargets(file, [home]);
    await link(keyFile, join(base, 'linked'));
    await expect(disk.loadRecoveryKey()).rejects.toThrow();
    for (const dir of [home, directory]) {
      const inside = join(dir, 'private');
      await writeFile(inside, key, privateMode);
      await writeFile(
        file,
        JSON.stringify({ targets: [{ ...target(), keyFile: inside }] }),
      );
      const [bad] = await loadOwnerBackupTargets(file, [home]);
      await expect(bad.loadRecoveryKey()).rejects.toThrow();
    }
  });

  it('pins config repository containment, size cap, key identity and 32-byte length', async () => {
    const inRepoConfig = join(directory, 'config');
    await writeFile(
      inRepoConfig,
      JSON.stringify({ targets: [target()] }),
      privateMode,
    );
    await expect(loadOwnerBackupTargets(inRepoConfig, [])).rejects.toThrow();
    await writeFile(
      file,
      JSON.stringify({ targets: [target()] }) + ' '.repeat(65537),
      privateMode,
    );
    await expect(loadOwnerBackupTargets(file, [])).rejects.toThrow();
    await writeFile(
      file,
      JSON.stringify({ targets: [{ ...target(), keyFile: file }] }),
      privateMode,
    );
    const [same] = await loadOwnerBackupTargets(file, []);
    await expect(same.loadRecoveryKey()).rejects.toThrow(/recovery key/);
    for (const size of [31, 33]) {
      await writeFile(keyFile, Buffer.alloc(size, 1), privateMode);
      await writeFile(
        file,
        JSON.stringify({ targets: [target()] }),
        privateMode,
      );
      const [badKey] = await loadOwnerBackupTargets(file, []);
      await expect(badKey.loadRecoveryKey()).rejects.toThrow(
        /^Cannot read private backup recovery key: /,
      );
    }
  });

  it('rejects empty targets and unknown top-level keys', async () => {
    for (const body of [
      { targets: [] },
      { targets: [target()], extra: true },
    ]) {
      await writeFile(file, JSON.stringify(body), privateMode);
      await expect(loadOwnerBackupTargets(file, [])).rejects.toThrow(
        /^Invalid or inaccessible private --backup-config file: /,
      );
    }
  });

  it('allows missing excluded roots while excluding private files outside them', async () => {
    const missing = join(home, 'missing-memories');
    const [disk] = await loadOwnerBackupTargets(file, [missing]);
    expect(await disk.loadRecoveryKey()).toHaveLength(32);
  });

  it('rejects a key inside a repository named through a symlink alias', async () => {
    const alias = join(base, 'repo-alias');
    await symlink(directory, alias);
    const repoKey = join(directory, 'key');
    await writeFile(repoKey, key, privateMode);
    await writeFile(
      file,
      JSON.stringify({
        targets: [{ ...target(), directory: alias, keyFile: repoKey }],
      }),
      privateMode,
    );
    const [loaded] = await loadOwnerBackupTargets(file, []);
    await expect(loaded.loadRecoveryKey()).rejects.toThrow(
      /^Cannot read private backup recovery key: /,
    );
  });

  it('rejects config and keys in a second workspace and after a memories link retarget', async () => {
    const ws2 = join(base, 'ws2');
    await mkdir(ws2);
    const ws2Config = join(ws2, 'config');
    await writeFile(
      ws2Config,
      JSON.stringify({ targets: [target()] }),
      privateMode,
    );
    await expect(
      loadOwnerBackupTargets(ws2Config, [home, ws2]),
    ).rejects.toThrow();
    const ws2Key = join(ws2, 'key');
    await writeFile(ws2Key, key, privateMode);
    await writeFile(
      file,
      JSON.stringify({ targets: [{ ...target(), keyFile: ws2Key }] }),
      privateMode,
    );
    const [ws2Target] = await loadOwnerBackupTargets(file, [home, ws2]);
    await expect(ws2Target.loadRecoveryKey()).rejects.toThrow();

    const link = join(home, 'memories');
    const oldTarget = join(base, 'old-mem');
    const newTarget = join(base, 'new-mem');
    await mkdir(oldTarget);
    await mkdir(newTarget);
    await symlink(oldTarget, link);
    const evilKey = join(newTarget, 'key');
    await writeFile(evilKey, key, privateMode);
    await writeFile(
      file,
      JSON.stringify({ targets: [{ ...target(), keyFile: evilKey }] }),
      privateMode,
    );
    await rm(link);
    await symlink(newTarget, link);
    const excluded = protectedBackupRoots({
      qwenHome: home,
      runtimeRoot: home,
    });
    const [retargeted] = await loadOwnerBackupTargets(file, excluded);
    await expect(retargeted.loadRecoveryKey()).rejects.toThrow(
      /^Cannot read private backup recovery key: /,
    );
  });

  it('checks deep ancestors, allows sticky ancestors and rejects foreign owners', async () => {
    const outer = join(base, 'outer');
    const inner = join(outer, 'inner');
    await mkdir(inner, { recursive: true, mode: 0o700 });
    await chmod(outer, 0o700);
    const deepFile = join(inner, 'config');
    await writeFile(
      deepFile,
      JSON.stringify({ targets: [target()] }),
      privateMode,
    );
    await expect(loadOwnerBackupTargets(deepFile, [])).resolves.toHaveLength(1);
    for (const mode of [0o775, 0o770, 0o707]) {
      await chmod(outer, mode);
      await expect(loadOwnerBackupTargets(deepFile, [])).rejects.toMatchObject({
        cause: { message: 'Unsafe private directory' },
      });
    }
    for (const mode of [0o1770, 0o1777]) {
      await chmod(outer, mode);
      await expect(loadOwnerBackupTargets(deepFile, [])).resolves.toHaveLength(
        1,
      );
    }
    await chmod(outer, 0o700);
    if (process.geteuid?.() === 0) {
      await chown(outer, 65534, 65534);
      await expect(loadOwnerBackupTargets(deepFile, [])).rejects.toMatchObject({
        cause: { message: 'Unsafe private directory' },
      });
      await chown(outer, process.getuid!(), process.getgid!());
    }
  });

  it('maps malformed JSON, invalid schema and blank STS fields to fixed redacted categories', async () => {
    const secret = 'SECRET_MARKER_9f8e';
    for (const body of [
      `{"targets":[${secret}`,
      JSON.stringify({ targets: [{ ...target(), id: secret, extra: 1 }] }),
      JSON.stringify({ targets: [], secret }),
    ]) {
      await writeFile(file, body, privateMode);
      const error = (await loadOwnerBackupTargets(file, []).catch(
        (reason: unknown) => reason,
      )) as Error;
      expect(error.message).toBe(
        'Invalid or inaccessible private --backup-config file: Invalid configuration format',
      );
      expect((error.cause as Error).message).toBe(
        'Invalid configuration format',
      );
      expect(
        `${error.message}\n${(error.cause as Error).message}`,
      ).not.toContain(secret);
    }
    const oss = cloud();
    await writeFile(file, JSON.stringify({ targets: [oss] }), privateMode);
    for (const accessKeyId of ['', '   ']) {
      await writeFile(
        oss.credentialsFile,
        JSON.stringify({ ...credentials, accessKeyId }),
        privateMode,
      );
      const [loaded] = await loadOwnerBackupTargets(file, []);
      if (loaded.type !== 'oss') throw new Error();
      await expect(loaded.loadCredentials()).rejects.toMatchObject({
        message:
          'Cannot read private backup STS credentials: Invalid configuration format',
        cause: { message: 'Invalid configuration format' },
      });
    }
    await writeFile(
      oss.credentialsFile,
      JSON.stringify({
        accessKeyId: ' fixture ',
        accessKeySecret: ' synthetic ',
        securityToken: ' first ',
      }),
      privateMode,
    );
    const [trimmed] = await loadOwnerBackupTargets(file, []);
    if (trimmed.type !== 'oss') throw new Error();
    await expect(trimmed.loadCredentials()).resolves.toEqual(credentials);
  });

  it('keeps owner-config prefixes, buckets and regions aligned with OssBackupStorage', async () => {
    const adapterAccepts = (
      prefix: string,
      bucket = 'synthetic-bucket',
      region = 'cn-hangzhou',
    ) => {
      try {
        new OssBackupStorage({
          bucket,
          region,
          prefix,
          repositoryId,
          credentials,
        });
        return true;
      } catch {
        return false;
      }
    };
    const prefixes = [
      '',
      'a',
      'ab',
      'daily',
      'A_1/-daily.v2',
      '/a',
      'a/',
      'a//b',
      'a/.b',
      'a b',
      'é',
      'a'.repeat(906),
      'a'.repeat(907),
    ];
    for (const prefix of prefixes) {
      expect(adapterAccepts(prefix)).toBe(isValidOssPrefix(prefix));
      await writeFile(
        file,
        JSON.stringify({ targets: [target(), { ...cloud(), prefix }] }),
        privateMode,
      );
      const ownerAccepts = await loadOwnerBackupTargets(file, [home]).then(
        () => true,
        () => false,
      );
      expect(ownerAccepts).toBe(prefix.length > 0 && isValidOssPrefix(prefix));
    }
    for (const [bucket, region] of [
      ['', 'cn-hangzhou'],
      ['Bad_Bucket', 'cn-hangzhou'],
      ['synthetic-bucket', ''],
      ['synthetic-bucket', 'cn hangzhou'],
    ]) {
      await writeFile(
        file,
        JSON.stringify({
          targets: [{ ...cloud(), bucket, region }],
        }),
        privateMode,
      );
      await expect(loadOwnerBackupTargets(file, [home])).rejects.toMatchObject({
        cause: { message: 'Invalid configuration format' },
      });
      expect(adapterAccepts('daily', bucket, region)).toBe(false);
    }
    expect(adapterAccepts('daily')).toBe(true);
    expect(
      () =>
        new OssBackupStorage({
          bucket: 'synthetic-bucket',
          region: 'cn-hangzhou',
          prefix: 'daily',
          repositoryId,
          credentials: { ...credentials, securityToken: '   ' },
        }),
    ).toThrow('OSS STS credentials required');
  });
});
