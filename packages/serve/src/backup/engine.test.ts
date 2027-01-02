/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DirectoryBackupStorage } from './directory.js';
import { describe, expect, it, vi } from 'vitest';
import { BackupService, type BackupFile } from './engine.js';
import type { BackupStorage } from './storage.js';

const repository = 'a'.repeat(32);
const header = 'repository.json';
const files = [
  { source: 'global', path: 'QWEN.md', data: Buffer.from('synthetic secret') },
  { source: 'memory', path: 'mem/笔记', data: Buffer.from([0, 255]) },
  { source: 'memory', path: 'mem/empty', data: Buffer.alloc(0) },
];

function memory() {
  const values = new Map<string, Buffer>();
  const store: BackupStorage = {
    async putIfAbsent(key, bytes) {
      expect(key).toMatch(
        /^(repository\.json|objects\/[a-f0-9]{32}\/[a-f0-9]{32}|snapshots\/[a-f0-9]{32}\.enc)$/,
      );
      if (values.has(key)) return false;
      values.set(key, Buffer.from(bytes));
      return true;
    },
    async get(key, maxBytes) {
      return values.get(key)?.subarray(0, maxBytes);
    },
    async list(prefix, cursor) {
      expect(prefix).toBe('snapshots/');
      const keys = [...values.keys()].filter((key) => key.startsWith(prefix));
      const index = Number(cursor ?? 0);
      return {
        keys: keys.slice(index, index + 1),
        nextCursor: index + 1 < keys.length ? String(index + 1) : undefined,
      };
    },
  };
  return { values, store, recovery: randomBytes(32) };
}

async function setup() {
  const fixture = memory();
  const service = await BackupService.initialize(
    fixture.store,
    repository,
    fixture.recovery,
  );
  return { ...fixture, service };
}

async function* input(size: number, chunks: AsyncIterable<Uint8Array>) {
  yield { source: 'test', path: 'file', size, chunks };
}

const mib = 1024 * 1024;

const protectedRun = { protectAgainstLoss: true };

async function* stream(entries: BackupFile[]) {
  for (const { source, path, data } of entries) {
    yield {
      source,
      path,
      size: data.length,
      chunks: (async function* () {
        yield data;
      })(),
    };
  }
}

function sample(count: number, bytes: number, source = 'global') {
  return Array.from({ length: count }, (_, i) => ({
    source,
    path: `${source}/${i}`,
    data: Buffer.alloc(i ? 0 : bytes),
  }));
}

describe('logical space', () => {
  it('reads only manifests across pages and fails on a missing one', async () => {
    const { service, store, values } = await setup();
    expect(await service.listStats()).toEqual({
      snapshotCount: 0,
      totalLogicalBytes: 0,
      dataBlocksVerified: false,
      snapshots: [],
    });
    const a = await service.create(files);
    const b = await service.createStream(stream(files));
    const keys = [a, b].map((s) => `snapshots/${s.snapshotId}.enc`);
    const get = vi.spyOn(store, 'get');
    const put = vi.spyOn(store, 'putIfAbsent');
    const report = await service.listStats();
    expect(report.totalLogicalBytes).toBe(36);
    expect(report.snapshots.map((s) => s.logicalBytes)).toEqual([18, 18]);
    expect(get.mock.calls.map(([key]) => key)).toEqual(keys);
    expect(put).not.toHaveBeenCalled();
    values.set(keys[1], Buffer.alloc(0));
    await expect(service.listStats()).rejects.toThrow('Truncated backup');
    get.mockImplementation(async (key) =>
      key === keys[1] ? undefined : values.get(key),
    );
    await expect(service.listStats()).rejects.toThrow('Missing backup data');
  });
});

describe('scheduled backup loss protection', () => {
  it.each(['global', 'user-memory', 'project-memory'])(
    'rejects disappearance of %s even below the size threshold',
    async (source) => {
      const { service } = await setup();
      const other = sample(
        2,
        100,
        source === 'global' ? 'user-memory' : 'global',
      );
      const baseline = await service.create([
        ...other,
        ...sample(1, 1, source),
      ]);
      await expect(
        service.createStream(stream(other), protectedRun),
      ).rejects.toThrow(/loss/);
      expect(await service.list()).toEqual([baseline]);
    },
  );

  it('keeps the last healthy snapshot across empty and reduced streams after reopen', async () => {
    const { service, store, recovery } = await setup();
    const original = sample(1, 100);
    const first = await service.createStream(stream(original), protectedRun);
    await expect(
      service.createStream(stream([]), protectedRun),
    ).rejects.toThrow(/Invalid backup manifest/);
    for (const size of [10, 20]) {
      const reopened = await BackupService.open(store, repository, recovery);
      await expect(
        reopened.createStream(stream(sample(1, size)), protectedRun),
      ).rejects.toThrow(/loss/);
    }
    expect(await service.list()).toEqual([first]);
    expect(await service.restore(first.snapshotId)).toEqual(original);
    const second = await service.createStream(
      stream(sample(1, 120)),
      protectedRun,
    );
    expect(await service.list()).toEqual([first, second]);
  });

  it('allows exact thresholds and leaves manual publication unrestricted', async () => {
    const { service } = await setup();
    await service.create(sample(4, 100));
    for (const entries of [sample(1, 100), sample(4, 29)]) {
      await expect(
        service.createStream(stream(entries), protectedRun),
      ).rejects.toThrow(/loss/);
    }
    await service.createStream(stream(sample(2, 30)), protectedRun);
    await service.createStream(stream(sample(1, 1)));
    expect(await service.list()).toHaveLength(3);
  });

  it('isolates managed snapshots and checks core data across session changes', async () => {
    const { service } = await setup();
    const core = sample(1, 100);
    const sessions = sample(1, 1000, 'sessions');
    await service.create(sample(1, 5000, 'managed'));
    await service.createStream(stream([...core, ...sessions]), protectedRun);
    await service.create(sample(1, 1, 'managed'));
    await expect(
      service.createStream(stream(core), {
        ...protectedRun,
        includeSessions: true,
      }),
    ).rejects.toThrow(/loss/);
    await expect(
      service.createStream(
        stream([...core, ...sample(1, 1, 'sessions')]),
        protectedRun,
      ),
    ).rejects.toThrow(/loss/);
    await service.createStream(stream(core), protectedRun);
    await expect(
      service.createStream(
        stream([...sample(1, 1), ...sessions]),
        protectedRun,
      ),
    ).rejects.toThrow(/loss/);
  });

  it('checks all tied baselines on cold start and refuses an unreadable new manifest', async () => {
    const { service, store, values, recovery } = await setup();
    vi.useFakeTimers();
    try {
      await service.create(sample(1, 1));
      await service.create(sample(1, 100));
    } finally {
      vi.useRealTimers();
    }
    vi.resetModules();
    const cold = await import('./engine.js');
    const reopened = await cold.BackupService.open(store, repository, recovery);
    await expect(
      reopened.createStream(stream(sample(1, 10)), protectedRun),
    ).rejects.toThrow(/loss/);
    values.set(`snapshots/${'f'.repeat(32)}.enc`, Buffer.alloc(1));
    await expect(
      reopened.createStream(stream(sample(1, 200)), protectedRun),
    ).rejects.toThrow(/Truncated/);
  });

  it('selects authenticated time, amortizes history across opens and rechecks the winner', async () => {
    const { service, store, values, recovery } = await setup();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-02-01'));
      const latest = await service.create(sample(1, 100));
      vi.setSystemTime(new Date('2026-01-01'));
      await service.create(sample(1, 1));
      await service.create(sample(1, 2));
      const run = async () =>
        (await BackupService.open(store, repository, recovery)).createStream(
          stream(sample(1, 10)),
          protectedRun,
        );
      await expect(run()).rejects.toThrow(/loss/);
      const get = vi.spyOn(store, 'get');
      await expect(run()).rejects.toThrow(/loss/);
      const key = `snapshots/${latest.snapshotId}.enc`;
      expect(
        get.mock.calls.filter(([k]) => k.startsWith('snapshots/')),
      ).toEqual([[key, 8 * mib + 28 + 1]]);
      values.get(key)![0] ^= 1;
      await expect(
        service.createStream(stream(sample(1, 200)), protectedRun),
      ).rejects.toThrow();
      expect(
        [...values.keys()].filter((k) => k.startsWith('snapshots/')),
      ).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('BackupService streaming', () => {
  it('honors cancellation during the final repository check', async () => {
    const { service, store, values } = await setup();
    const controller = new AbortController();
    const get = store.get;
    vi.spyOn(store, 'get').mockImplementation(async (...args) => {
      const data = await get(...args);
      if (args[0] === header && values.size === 2) controller.abort();
      return data;
    });
    await expect(
      service.createStream(stream(sample(1, 1)), {
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(await service.list()).toEqual([]);
  });

  it('bounds reads and detects trailing bytes on a one-byte file', async () => {
    const { service, store, values, recovery } = await setup();
    const get = vi.spyOn(store, 'get');
    const { snapshotId } = await service.create(sample(1, 1));
    const [, object, manifest] = [...values.keys()];
    const bytes = values.get(object)!;
    expect(get).toHaveBeenCalledWith(object, bytes.length + 1);
    expect(get).toHaveBeenCalledWith(
      manifest,
      values.get(manifest)!.length + 1,
    );
    const reopened = await BackupService.open(store, repository, recovery);
    expect(get).toHaveBeenCalledWith(header, 1025);
    values.set(object, Buffer.concat([bytes, Buffer.alloc(1024)]));
    get.mockClear();
    await expect(reopened.restore(snapshotId)).rejects.toThrow(/length/);
    expect(get.mock.calls).toEqual([
      [manifest, 8 * mib + 28 + 1],
      [object, bytes.length + 1],
    ]);
  });

  it('reads a fixed v1 repository and appends v2 alongside it', async () => {
    const { store, values } = memory();
    const snapshot = 'f8b347083289a23a8dc1c584b2f6505b';
    values.set(
      header,
      Buffer.from(
        'eyJ2ZXJzaW9uIjoxLCJyZXBvc2l0b3J5SWQiOiJhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYSIsIndyYXBwZWRLZXkiOiJhYjBkNzU3ZTc5MjU3OWM3MTE5NjdmMzMyZWQ4OWU1ZmVmZjMyZmZlZjBhZDRhMTk3NWY0MGZmMmIxYmMyOTc2NWJlMDU0ZGI1ODI5NzdhMjViZGMxMzg4ZDhkY2M3MzA0ZjA2NGFjMWY3YWQ0OWI0YzVmMTZkMTIifQ==',
        'base64',
      ),
    );
    values.set(
      `objects/${snapshot}/bc0c09dcf8665de24441ac9bf90547cc`,
      Buffer.from('S/vaFNTZgSaxbEd1h8rw4gSDV3+KqXuv74KByCdLNwUs/b0=', 'base64'),
    );
    values.set(
      `snapshots/${snapshot}.enc`,
      Buffer.from(
        'A9oWO+tx9aovBU/9nBq89cBg+q2ayGZ2FLLBrjOcUGwZPWlxTtwBdP+r+Q1ytBOIaLZ69GU7zofhS4ooxqYylfuzJGJqxyiXWWwC4ja1l2uJMjDcS4ZhmFDpVCqw1oVYpyRqxemO6dvj99GrRA5ODnlzcd+zcr3w5s7vXzdXUp+Sl5gMyIoUyCXMCTSgS8Fk4NVzFh6cIKnNGdJ6dNCDD8fcg1eGP14+ROTnDvl972FyfcyVYKNgx6d9Pg2EC+wvmtsYIyys8chCOovEv/u2t1hlLQlCknYAwZxKC97fGovQosAUIBOFF1MWkprFYt9GSSOtg0YL6uQ8PRNKAQ==',
        'base64',
      ),
    );
    const service = await BackupService.open(
      store,
      repository,
      Buffer.alloc(32, 7),
    );
    await expect(
      service.createStream(stream(sample(1, 1)), protectedRun),
    ).rejects.toThrow(/loss/);
    const copy = await service.createStream(
      service.restoreStream(snapshot),
      protectedRun,
    );
    expect(await service.list()).toEqual([
      expect.objectContaining({ snapshotId: snapshot }),
      copy,
    ]);
    for (const id of [snapshot, copy.snapshotId]) {
      expect(await service.restore(id)).toEqual([
        { path: 'v1', source: 'legacy', data: Buffer.from('fixture') },
      ]);
    }
  });

  it('rejects short, overlong, interrupted and out-of-budget streams before commit', async () => {
    const { service, values } = await setup();
    async function* source() {
      yield Buffer.alloc(1);
    }
    for (const size of [-1, 0, 2, 1.1, 1024 ** 4 + 1]) {
      await expect(
        service.createStream(input(size, source())),
      ).rejects.toThrow();
    }
    expect(values.size).toBe(1);
    async function* interrupted() {
      yield Buffer.alloc(4 * mib);
      expect(values.size).toBe(2);
      throw new Error('source interrupted');
    }
    await expect(
      service.createStream(input(4 * mib, interrupted())),
    ).rejects.toThrow(/source interrupted/);
    expect(await service.list()).toEqual([]);
    const data = Buffer.alloc(mib);
    await expect(
      service.create(
        Array.from({ length: 257 }, (_, i) => ({
          path: String(i),
          source: 'test',
          data,
        })),
      ),
    ).rejects.toThrow(/limits/);
    expect(values.size).toBe(2);
  });

  it('rejects skipping, reordering, truncation and loss within one file', async () => {
    const { service, values } = await setup();
    async function* source() {
      yield Buffer.alloc(8 * mib, 1);
    }
    const { snapshotId } = await service.createStream(input(8 * mib, source()));
    const iterator = service.restoreStream(snapshotId)[Symbol.asyncIterator]();
    expect((await iterator.next()).done).toBe(false);
    await expect(iterator.next()).rejects.toThrow(/Incomplete/);
    const [, first, second] = [...values.keys()];
    const original = values.get(second)!;
    values.set(second, values.get(first)!);
    await expect(service.restore(snapshotId)).rejects.toThrow();
    values.set(second, original.subarray(1));
    await expect(service.restore(snapshotId)).rejects.toThrow(/length/);
    values.delete(second);
    await expect(service.restore(snapshotId)).rejects.toThrow(/Missing/);
  });

  it('round trips more than 256 MiB through a reopened directory', async () => {
    const directory = await mkdtemp(
      join(await realpath(tmpdir()), 'engine-stream-'),
    );
    try {
      const options = {
        directory,
        repositoryId: repository,
        protectedRoots: [],
      };
      const recovery = randomBytes(32);
      const service = await BackupService.initialize(
        await DirectoryBackupStorage.create(options),
        repository,
        recovery,
      );
      const expected = createHash('sha256');
      const actual = createHash('sha256');
      const size = 257 * (mib + 1);
      async function* source() {
        const buffer = Buffer.alloc(mib + 1);
        for (let i = 0; i < 257; i++) {
          buffer.fill(i);
          expected.update(buffer);
          yield buffer;
        }
      }
      const info = await service.createStream(input(size, source()));
      const reopened = await BackupService.open(
        await DirectoryBackupStorage.open(options),
        repository,
        recovery,
      );
      expect(await reopened.list()).toEqual([info]);
      await expect(reopened.restore(info.snapshotId)).rejects.toThrow(
        /buffered/,
      );
      let total = 0;
      for await (const file of reopened.restoreStream(info.snapshotId)) {
        expect(file).toMatchObject({ path: 'file', source: 'test', size });
        for await (const chunk of file.chunks) {
          expect(chunk.length).toBe(Math.min(4 * mib, size - total));
          total += chunk.length;
          actual.update(chunk);
        }
      }
      expect(total).toBe(size);
      expect(actual.digest('hex')).toEqual(expected.digest('hex'));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 30000);
});

describe('BackupService', () => {
  it('opens without initialization and never overwrites a concurrent winner', async () => {
    const { store, values, recovery } = memory();
    await expect(
      BackupService.open(store, repository, recovery),
    ).rejects.toThrow(/Missing/);
    await expect(
      BackupService.initialize(store, repository, randomBytes(31)),
    ).rejects.toThrow();
    await expect(
      BackupService.initialize(store, 'A'.repeat(32), recovery),
    ).rejects.toThrow();
    expect(values.size).toBe(0);
    const results = await Promise.allSettled(
      [recovery, randomBytes(32)].map((key) =>
        BackupService.initialize(store, repository, key),
      ),
    );
    expect(results.map((result) => result.status)).toEqual([
      'fulfilled',
      'rejected',
    ]);
    await BackupService.open(store, repository, recovery);
    await expect(
      BackupService.open(store, repository, randomBytes(32)),
    ).rejects.toThrow();
    await expect(
      BackupService.open(store, 'b'.repeat(32), recovery),
    ).rejects.toThrow();
    const bytes = values.get(header)!;
    expect(bytes.toString()).not.toContain(recovery.toString('hex'));
    values.set(
      header,
      Buffer.from(bytes.toString().replace(repository, 'b'.repeat(32))),
    );
    await expect(
      BackupService.open(store, 'b'.repeat(32), recovery),
    ).rejects.toThrow();
  });

  it('reopens, paginates and restores independent full versions byte for byte', async () => {
    const { service, values, store, recovery } = await setup();
    const a = await service.create(files);
    const changed = [{ ...files[0], data: Buffer.from('changed') }];
    const b = await service.create(changed);
    expect([...values.keys()]).toEqual([
      header,
      ...files.map(() => expect.stringMatching(`^objects/${a.snapshotId}/`)),
      `snapshots/${a.snapshotId}.enc`,
      expect.stringMatching(`^objects/${b.snapshotId}/`),
      `snapshots/${b.snapshotId}.enc`,
    ]);
    for (const bytes of values.values()) {
      expect(bytes.includes('QWEN.md')).toBe(false);
      expect(bytes.includes('synthetic secret')).toBe(false);
    }
    const reopened = await BackupService.open(store, repository, recovery);
    expect(await reopened.list()).toEqual([a, b]);
    expect(a.sources).toEqual(['global', 'memory']);
    expect(await reopened.restore(a.snapshotId)).toEqual(files);
    expect(await reopened.restore(b.snapshotId)).toEqual(changed);
  });

  it('lists healthy pages past damaged manifests only by explicit request', async () => {
    const { service, values } = await setup();
    const first = await service.create(files);
    const second = await service.create(files);
    const healthy = await service.create(files);
    values.set(`snapshots/${first.snapshotId}.enc`, Buffer.alloc(1));
    values.get(`snapshots/${second.snapshotId}.enc`)![0] ^= 1;
    const report = vi.fn();
    expect(await service.list(report)).toEqual([healthy]);
    expect(report.mock.calls).toEqual([
      [first.snapshotId],
      [second.snapshotId],
    ]);
    expect(await service.restore(healthy.snapshotId)).toEqual(files);
    await expect(service.list()).rejects.toThrow(/Truncated/);
    await expect(service.restore(first.snapshotId)).rejects.toThrow(
      /Truncated/,
    );
    await expect(
      service.createStream(stream(files), protectedRun),
    ).rejects.toThrow(/Truncated/);
  });

  it('distinguishes an empty repository from all unreadable manifests', async () => {
    const { service, values } = await setup();
    const report = vi.fn();
    expect(await service.list(report)).toEqual([]);
    const { snapshotId } = await service.create(files);
    values.set(`snapshots/${snapshotId}.enc`, Buffer.alloc(0));
    await expect(service.list(report)).rejects.toThrow(/No readable/);
    expect(report.mock.calls).toEqual([[snapshotId]]);
  });

  it('propagates storage and pagination errors even with a readable snapshot', async () => {
    const { service, store } = await setup();
    const first = await service.create(files);
    await service.create(files);
    const report = vi.fn();
    const get = vi.spyOn(store, 'get');
    get.mockRejectedValueOnce(new Error('offline'));
    await expect(service.list(report)).rejects.toThrow('offline');
    get.mockResolvedValueOnce(undefined);
    await expect(service.list(report)).rejects.toThrow(/Missing/);
    vi.spyOn(store, 'list').mockResolvedValue({
      keys: [`snapshots/${first.snapshotId}.enc`],
      nextCursor: 'repeat',
    });
    await expect(service.list(report)).rejects.toThrow(/cursor/);
    expect(report).not.toHaveBeenCalled();
  });

  it('rejects renamed manifests and swapped same-size objects', async () => {
    const { service, values } = await setup();
    const { snapshotId } = await service.create([
      files[0],
      { ...files[0], path: 'other' },
    ]);
    const [, first, second, manifest] = [...values.keys()];
    expect(values.get(first)).not.toEqual(values.get(second));
    values.set(second, values.get(first)!);
    await expect(service.restore(snapshotId)).rejects.toThrow();
    values.set(`snapshots/${'c'.repeat(32)}.enc`, values.get(manifest)!);
    await expect(service.list()).rejects.toThrow();
  });

  it.each([1, 3, 4])(
    'fails closed on damage or loss at position %i',
    async (index) => {
      const { service, values } = await setup();
      const { snapshotId } = await service.create(files);
      const key = [...values.keys()][index];
      values.get(key)![0] ^= 1;
      await expect(service.restore(snapshotId)).rejects.toThrow();
      values.delete(key);
      await expect(service.restore(snapshotId)).rejects.toThrow(/Missing/);
    },
  );

  it.each([
    'conflict',
    'interrupt',
    'corrupt readback',
    'manifest conflict',
    'mount loss',
  ])('does not publish after %s', async (failure) => {
    const { service, store, values } = await setup();
    const put = store.putIfAbsent;
    vi.spyOn(store, 'putIfAbsent').mockImplementation(async (key, data) => {
      if (failure === 'manifest conflict' && key.startsWith('snapshots/'))
        return false;
      if (values.size === 2) {
        if (failure === 'conflict') return false;
        if (failure === 'interrupt') throw new Error('offline');
        if (failure === 'corrupt readback') return put(key, data.slice(1));
        if (failure === 'mount loss') values.delete(header);
      }
      return put(key, data);
    });
    await expect(service.create(files)).rejects.toThrow(
      failure === 'interrupt' ? /offline/ : /Backup|Missing/,
    );
    expect(await service.list()).toEqual([]);
    expect([...values.keys()].some((key) => key.startsWith('objects/'))).toBe(
      true,
    );
  });

  it('stops on changed source bytes and replaced repository metadata', async () => {
    const { service, values } = await setup();
    const second = { ...files[1], data: Buffer.from(files[1].data) };
    const pending = service.create([files[0], second]);
    second.data[0] ^= 1;
    await expect(pending).rejects.toThrow(/source changed/);
    expect(await service.list()).toEqual([]);
    values.set(header, (await setup()).values.get(header)!);
    await expect(service.create(files)).rejects.toThrow(/repository changed/);
    expect(values.size).toBe(2);
  });

  it('rejects unsafe or ambiguous paths before writing', async () => {
    const { service, values } = await setup();
    for (const paths of [
      [],
      [''],
      ['../x'],
      ['a/./b'],
      ['/abs'],
      ['a//b'],
      ['C:foo'],
      ['x\\y'],
      ['NUL.txt'],
      ['x\0y'],
      ['a.'],
      ['a', 'a'],
      ['A', 'a/b'],
      ['a/b', 'a'],
      ['é', 'e\u0301'],
      ['Straße.txt', 'STRAẞE.txt'],
      ['İ.txt', 'i\u0307.txt'],
      ['Straße/file', 'STRAẞE'],
      ['x'.repeat(256)],
    ]) {
      await expect(
        service.create(paths.map((path) => ({ ...files[0], path }))),
      ).rejects.toThrow();
    }
    expect([...values.keys()]).toEqual([header]);
  });

  it('rejects malformed keys before get and stops cyclic pagination', async () => {
    const { store, service } = await setup();
    const get = vi.spyOn(store, 'get');
    const list = vi
      .spyOn(store, 'list')
      .mockResolvedValueOnce({ keys: ['snapshots/../x.enc'] })
      .mockResolvedValue({ keys: [], nextCursor: 'repeat' });
    await expect(service.restore('../x')).rejects.toThrow();
    await expect(service.list()).rejects.toThrow(/key/);
    expect(get).not.toHaveBeenCalled();
    await expect(service.list()).rejects.toThrow(/cursor/);
    expect(list).toHaveBeenCalledTimes(3);
  });
});
