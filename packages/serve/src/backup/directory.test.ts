/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import * as fsPromises from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DirectoryBackupStorage, pendingStaging } from './directory.js';

vi.mock(import('node:fs/promises'), async (importOriginal) => {
  const fs = await importOriginal();
  return { ...fs, link: vi.fn(fs.link) };
});

const repositoryId = 'a'.repeat(32);
const object = `objects/${'b'.repeat(32)}/${'c'.repeat(32)}`;
const snapshot = `snapshots/${'d'.repeat(32)}.enc`;
const bytes = Buffer.from([0, 255, 42]);

let base: string;
let directory: string;
let root: string;
let source: string;
let options: Parameters<typeof DirectoryBackupStorage.create>[0];

beforeEach(async () => {
  base = await mkdtemp(
    path.join(await realpath(tmpdir()), 'backup-directory-'),
  );
  directory = path.join(base, 'backup');
  source = path.join(base, 'source');
  await mkdir(directory);
  await mkdir(source);
  root = path.join(directory, 'qwen-code', repositoryId);
  options = { directory, repositoryId, protectedRoots: [source] };
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function initialize() {
  const storage = await DirectoryBackupStorage.create(options);
  expect(await storage.putIfAbsent('repository.json', bytes)).toBe(true);
  return storage;
}

describe('DirectoryBackupStorage', () => {
  it('requires explicit initialization and preserves unrelated entries', async () => {
    const sentinel = path.join(directory, 'sentinel');
    await writeFile(sentinel, bytes);
    await expect(DirectoryBackupStorage.open(options)).rejects.toThrow();
    expect(await readdir(directory)).toEqual(['sentinel']);
    const storage = await DirectoryBackupStorage.create(options);
    await expect(DirectoryBackupStorage.open(options)).rejects.toThrow();
    await expect(storage.putIfAbsent(object, bytes)).rejects.toThrow();
    expect(await storage.get('repository.json', 1024)).toBeUndefined();
    await storage.putIfAbsent('repository.json', bytes);
    await expect(DirectoryBackupStorage.create(options)).rejects.toThrow();
    const reopened = await DirectoryBackupStorage.open(options);
    expect(await reopened.putIfAbsent('repository.json', Buffer.alloc(0))).toBe(
      false,
    );
    expect(await reopened.get('repository.json', 1024)).toEqual(bytes);
    expect(await reopened.get(object, bytes.length)).toBeUndefined();
    expect(await reopened.putIfAbsent(object, bytes)).toBe(true);
    expect(await storage.get(object, bytes.length)).toEqual(bytes);
    expect(await readFile(sentinel)).toEqual(bytes);
  });

  it('reads only the requested prefix of an oversized object', async () => {
    const storage = await initialize();
    await storage.putIfAbsent(object, Buffer.alloc(65536, 42));
    expect(await storage.get(object, 30)).toEqual(Buffer.alloc(30, 42));
  });

  it('publishes exactly one complete winner across independent writers', async () => {
    const first = await initialize();
    const second = await DirectoryBackupStorage.open(options);
    const values = Array.from({ length: 12 }, (_, i) => Buffer.alloc(65536, i));
    const results = await Promise.all(
      values.map((value, i) =>
        (i % 2 ? first : second).putIfAbsent(snapshot, value),
      ),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(
      Buffer.compare(
        Buffer.from((await first.get(snapshot, 65537))!),
        values[results.indexOf(true)],
      ),
    ).toBe(0);
    expect(await readdir(path.join(root, 'snapshots'))).toEqual([
      path.basename(snapshot),
    ]);
  });

  it('fails closed without atomic publication and only cleans its own stage', async () => {
    const storage = await initialize();
    const dir = path.join(root, 'snapshots');
    const sentinel = path.join(dir, '.pending-other');
    await writeFile(sentinel, bytes);
    const unsupported = Object.assign(new Error('unsupported'), {
      code: 'ENOTSUP',
    });
    vi.mocked(link).mockImplementationOnce(async (temp, destination) => {
      expect(await readFile(temp)).toEqual(bytes);
      await expect(readFile(destination)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      throw unsupported;
    });
    await expect(storage.putIfAbsent(snapshot, bytes)).rejects.toBe(
      unsupported,
    );
    expect(await readdir(dir)).toEqual(['.pending-other']);
    expect(await readFile(sentinel)).toEqual(bytes);
  });

  it('allows a fresh create after unsupported initial publication', async () => {
    const storage = await DirectoryBackupStorage.create(options);
    const unsupported = Object.assign(new Error('unsupported'), {
      code: 'ENOTSUP',
    });
    vi.mocked(link).mockRejectedValueOnce(unsupported);
    await expect(storage.putIfAbsent('repository.json', bytes)).rejects.toBe(
      unsupported,
    );
    await expect(readdir(root)).rejects.toMatchObject({ code: 'ENOENT' });
    await initialize();
    const reopened = await DirectoryBackupStorage.open(options);
    expect(await reopened.get('repository.json', 1024)).toEqual(bytes);
  });

  it.each(['replaced', 'nonempty', 'published', 'uncertain'])(
    'preserves the initial repository when %s',
    async (state) => {
      const storage = await DirectoryBackupStorage.create(options);
      const dir = path.join(root, 'snapshots');
      const sentinel = path.join(dir, 'sentinel');
      const failure = Object.assign(new Error('failed'), {
        code: state === 'uncertain' ? 'EIO' : 'ENOTSUP',
      });
      vi.mocked(link).mockImplementationOnce(async (_, destination) => {
        if (state === 'replaced') {
          await rename(dir, path.join(base, 'original'));
          await mkdir(dir);
        }
        if (state === 'nonempty') await writeFile(sentinel, bytes);
        if (state === 'published') await writeFile(destination, bytes);
        throw failure;
      });
      await expect(storage.putIfAbsent('repository.json', bytes)).rejects.toBe(
        failure,
      );
      if (state === 'uncertain') {
        vi.mocked(link).mockRejectedValueOnce(
          Object.assign(new Error('unsupported'), { code: 'ENOTSUP' }),
        );
        await expect(
          storage.putIfAbsent('repository.json', bytes),
        ).rejects.toMatchObject({ code: 'ENOTSUP' });
      }
      expect(await readdir(path.join(root, 'objects'))).toEqual([]);
      expect(await readdir(dir)).toEqual(
        state === 'nonempty' ? ['sentinel'] : [],
      );
      if (state === 'nonempty') expect(await readFile(sentinel)).toEqual(bytes);
      if (state === 'published')
        expect(await readFile(path.join(root, 'repository.json'))).toEqual(
          bytes,
        );
      await expect(
        DirectoryBackupStorage.create(options),
      ).rejects.toMatchObject({ code: 'EEXIST' });
    },
  );

  it('never repairs a disappeared or substituted mount', async () => {
    const storage = await initialize();
    await rename(directory, path.join(base, 'detached'));
    await expect(DirectoryBackupStorage.create(options)).rejects.toThrow();
    await expect(storage.putIfAbsent(object, bytes)).rejects.toThrow();
    await expect(readdir(directory)).rejects.toMatchObject({ code: 'ENOENT' });
    await mkdir(directory);
    await expect(DirectoryBackupStorage.open(options)).rejects.toThrow();
    expect(await readdir(directory)).toEqual([]);
    const other = await initialize();
    await expect(storage.putIfAbsent(object, bytes)).rejects.toThrow();
    await expect(storage.get(snapshot, bytes.length)).rejects.toThrow();
    await expect(storage.list('snapshots/')).rejects.toThrow();
    expect(await other.get(object, bytes.length)).toBeUndefined();
  });

  it('rejects replacement of the repository marker', async () => {
    const storage = await initialize();
    const marker = path.join(root, 'repository.json');
    await rename(marker, path.join(root, 'old'));
    await writeFile(marker, bytes);
    await expect(storage.putIfAbsent(snapshot, bytes)).rejects.toThrow();
    expect(await readdir(path.join(root, 'snapshots'))).toEqual([]);
  });

  it('pages in key order and ignores staging files and unrelated data', async () => {
    const storage = await initialize();
    const keys = Array.from(
      { length: 103 },
      (_, i) => `snapshots/${i.toString(16).padStart(32, '0')}.enc`,
    );
    for (const key of [
      ...keys,
      'snapshots/.pending-x',
      'snapshots/sentinel',
    ].reverse())
      await writeFile(path.join(root, key), bytes);
    const first = await storage.list('snapshots/');
    expect(first.keys).toEqual(keys.slice(0, 100));
    expect(first.nextCursor).toBe(keys[99]);
    expect(await storage.list('snapshots/', first.nextCursor)).toEqual({
      keys: keys.slice(100),
    });
    await expect(storage.list('objects/')).rejects.toThrow();
    await expect(storage.list('snapshots/', '../')).rejects.toThrow();
  });

  it('rejects overlap in either direction, root, relative paths and malformed names', async () => {
    for (const target of [base, source, '.', path.parse(base).root]) {
      await expect(
        DirectoryBackupStorage.create({ ...options, directory: target }),
      ).rejects.toThrow();
    }
    await expect(
      DirectoryBackupStorage.create({ ...options, protectedRoots: [base] }),
    ).rejects.toThrow();
    await expect(
      DirectoryBackupStorage.create({
        ...options,
        protectedRoots: [path.join(directory, 'future')],
      }),
    ).rejects.toThrow();
    for (const id of [
      '../',
      repositoryId.toUpperCase(),
      repositoryId.slice(1),
    ]) {
      await expect(
        DirectoryBackupStorage.create({ ...options, repositoryId: id }),
      ).rejects.toThrow();
    }
    expect(await readdir(directory)).toEqual([]);
    const storage = await initialize();
    for (const key of [
      '../repository.json',
      '/repository.json',
      object.toUpperCase(),
      snapshot + '.tmp',
      'objects/../repository.json',
      'snapshots\\foo',
    ]) {
      await expect(storage.get(key, bytes.length)).rejects.toThrow();
      await expect(storage.putIfAbsent(key, bytes)).rejects.toThrow();
    }
  });

  it('rejects a target that resolves to the home directory', async () => {
    const home = await realpath(homedir());
    const spy = vi.spyOn(fsPromises, 'realpath').mockResolvedValueOnce(home);
    try {
      await expect(DirectoryBackupStorage.create(options)).rejects.toThrow(
        /Unsafe backup target/,
      );
      expect(await readdir(directory)).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it('rejects overlap with protected roots through the canonical target path', async () => {
    const spy = vi
      .spyOn(fsPromises, 'realpath')
      .mockImplementationOnce(async () => path.join(source, 'backup'));
    try {
      await expect(DirectoryBackupStorage.create(options)).rejects.toThrow(
        /overlaps protected root/,
      );
      expect(await readdir(directory)).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it('refuses linked ancestors, protected aliases, object parents and final links', async () => {
    const alias = path.join(base, 'alias');
    await symlink(base, alias, 'junction');
    await expect(
      DirectoryBackupStorage.create({
        ...options,
        directory: path.join(alias, 'backup'),
      }),
    ).rejects.toThrow();
    await expect(
      DirectoryBackupStorage.create({
        ...options,
        protectedRoots: [path.join(alias, 'backup')],
      }),
    ).rejects.toThrow();
    const storage = await initialize();
    await symlink(source, path.dirname(path.join(root, object)), 'junction');
    await expect(storage.putIfAbsent(object, bytes)).rejects.toThrow();
    await expect(storage.get(object, bytes.length)).rejects.toThrow();
    expect(await readdir(source)).toEqual([]);
    const sentinel = path.join(source, 'sentinel');
    await writeFile(sentinel, bytes);
    await link(sentinel, path.join(root, snapshot));
    await expect(storage.get(snapshot, bytes.length)).rejects.toThrow();
    await expect(
      storage.putIfAbsent(snapshot, Buffer.alloc(0)),
    ).rejects.toThrow();
    await expect(storage.list('snapshots/')).rejects.toThrow();
    expect(await readFile(sentinel)).toEqual(bytes);
  });

  it('publishes through a name the shared staging grammar matches', async () => {
    // The doctor reports residue through pendingStaging. If the writer's name
    // changed shape, residue would pass as healthy instead of failing here —
    // so this drives the real writer rather than restating the name.
    const storage = await initialize();
    vi.mocked(link).mockClear();
    await storage.putIfAbsent(object, bytes);
    // Publishing is exactly one link, and its source is the staging name.
    const [[staged]] = vi.mocked(link).mock.calls;
    expect(pendingStaging.test(path.basename(String(staged)))).toBe(true);
    // Storage accepts a wider name than randomUUID() produces, and the doctor
    // must accept exactly what storage accepts.
    expect(pendingStaging.test(`.pending-${'0'.repeat(36)}`)).toBe(true);
    expect(pendingStaging.test('.pending-short')).toBe(false);
  });
});
