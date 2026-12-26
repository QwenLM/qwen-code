import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openManagedLocalState } from '../managed-local-state.js';
import { listManagedLocalBackups } from '../managed-local-storage-doctor.js';
import { DirectoryBackupStorage } from './directory.js';
import { BackupService } from './engine.js';
import {
  exportManagedBackup,
  exportManagedBackupStream,
  importManagedBackup,
  importManagedBackupStream,
} from './managed.js';

const fault = vi.hoisted(() => ({ target: '' }));
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return {
    ...fs,
    rename: async (from: string, to: string) => {
      if (to === fault.target) throw new Error('Injected metadata failure');
      return fs.rename(from, to);
    },
  };
});

const options = { cliVersion: '1.0.0', runtimeFingerprint: 'fixture' };
const db = 'database/managed.mv.db';
let root: string;
let source: string;
let target: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'managed-portable-')));
  source = join(root, 'source');
  target = join(root, 'target');
  await mkdir(target, { mode: 0o700 });
  const handle = await openManagedLocalState(source, options);
  try {
    await writeFile(join(source, db), randomBytes(128));
    await handle.markStartupReady();
  } finally {
    await handle.release();
  }
});

afterEach(async () => {
  fault.target = '';
  await rm(root, { recursive: true, force: true });
});

it('round-trips the complete managed stream through the directory engine', async () => {
  const repositoryId = randomBytes(16).toString('hex');
  const storage = await DirectoryBackupStorage.create({
    directory: await mkdtemp(join(root, 'repository-')),
    repositoryId,
    protectedRoots: [source, target],
  });
  const service = await BackupService.initialize(
    storage,
    repositoryId,
    randomBytes(32),
  );
  const { snapshotId } = await service.createStream(
    exportManagedBackupStream(source),
  );
  await importManagedBackupStream(target, service.restoreStream(snapshotId));
  for (const name of [db, 'state.json', 'storage-meta.json']) {
    expect(await readFile(join(target, name))).toEqual(
      await readFile(join(source, name)),
    );
  }
});

it('reopens an independent H2 fixture with the original identity and keys', async () => {
  await writeFile(join(source, 'database/managed.trace.db'), 'excluded');
  await writeFile(join(source, 'logs/debug'), 'excluded');
  const state = JSON.parse(await readFile(join(source, 'state.json'), 'utf8'));
  const files = await exportManagedBackup(source);
  expect(files.every((file) => file.source === 'managed')).toBe(true);
  expect(files.map((file) => file.path).sort()).toEqual([
    'managed/backup-manifest.json',
    `managed/${db}`,
    'managed/state.json',
    'managed/storage-meta.json',
  ]);
  expect(await listManagedLocalBackups(source)).toEqual([]);
  await rm(source, { recursive: true });
  await importManagedBackup(target, [...files].reverse());
  for (const file of files) {
    if (file.path.endsWith('backup-manifest.json')) continue;
    expect(await readFile(join(target, file.path.slice(8)))).toEqual(file.data);
  }
  const backups = await listManagedLocalBackups(target);
  expect(backups.map((b) => b.manifest.kind).sort()).toEqual([
    'portable',
    'pre-restore',
  ]);
  const handle = await openManagedLocalState(target, options);
  try {
    expect(handle.state).toEqual(state);
  } finally {
    await handle.release();
  }
});

it('refuses occupied directories and launcher or H2 locks', async () => {
  const files = await exportManagedBackup(source);
  await mkdir(join(target, '.launcher.lock'));
  await expect(importManagedBackup(target, files)).rejects.toThrow(
    /already in use/,
  );
  await expect(importManagedBackup(source, files)).rejects.toThrow(
    /empty directory/,
  );
  const handle = await openManagedLocalState(source, options);
  try {
    await expect(exportManagedBackup(source)).rejects.toThrow(/already in use/);
  } finally {
    await handle.release();
  }
  await writeFile(join(source, 'database/managed.lock.db'), 'busy');
  await expect(exportManagedBackup(source)).rejects.toThrow(/lock file/);
});

it('refuses a listening loopback control plane without a launcher lock', async () => {
  const server = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('Missing port');
    const file = join(source, 'state.json');
    const state = JSON.parse(await readFile(file, 'utf8'));
    await writeFile(file, JSON.stringify({ ...state, javaPort: address.port }));
    await expect(exportManagedBackup(source)).rejects.toThrow(
      /appears to be running/,
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('rejects MySQL, incomplete state, oversized sources and linked data', async () => {
  const meta = join(source, 'storage-meta.json');
  const files = await exportManagedBackup(source);
  const mysql = Buffer.from('{"schemaVersion":1,"databaseEngine":"mysql"}');
  await writeFile(meta, mysql);
  await expect(exportManagedBackup(source)).rejects.toThrow(/MySQL/);
  await expect(
    importManagedBackup(
      target,
      files.map((f) =>
        f.path.endsWith('storage-meta.json') ? { ...f, data: mysql } : f,
      ),
    ),
  ).rejects.toThrow(/MySQL/);
  await writeFile(meta, '{"schemaVersion":1,"databaseEngine":"h2"}');
  await writeFile(join(source, 'state.json'), '{}');
  await expect(exportManagedBackup(source)).rejects.toThrow(
    /Invalid local state/,
  );
  await truncate(join(source, db), 256 * 1024 * 1024);
  await expect(exportManagedBackup(source)).rejects.toThrow(/size/);
  await rm(join(source, db));
  await symlink(meta, join(source, db));
  await expect(exportManagedBackup(source)).rejects.toThrow(/symbolic link/);
});

it('rejects unexpected paths, duplicate or missing entries and corrupted data before writes', async () => {
  const files = await exportManagedBackup(source);
  const [first, ...rest] = files;
  for (const invalid of [
    rest,
    [rest[0], ...rest],
    [{ ...first, source: 'sessions' }, ...rest],
    [{ ...first, path: 'managed/../sentinel' }, ...rest],
    [{ ...first, path: 'managed/database/other.mv.db' }, ...rest],
    [{ ...first, data: randomBytes(first.data.length) }, ...rest],
  ]) {
    await expect(importManagedBackup(target, invalid)).rejects.toThrow();
    expect(await readdir(target)).toEqual([]);
  }
  const manifest = files.find((f) => f.path.endsWith('backup-manifest.json'))!;
  const parsed = JSON.parse(Buffer.from(manifest.data).toString());
  parsed.files[0] = parsed.files[1];
  manifest.data = Buffer.from(JSON.stringify(parsed));
  await expect(importManagedBackup(target, files)).rejects.toThrow(/manifest/);
  expect(await readdir(target)).toEqual([]);
});

it('rehashes staged bytes before publishing an import', async () => {
  const files = await exportManagedBackup(source);
  const pending = importManagedBackup(target, files);
  files.find((file) => file.path === `managed/${db}`)!.data[0] ^= 1;
  await expect(pending).rejects.toThrow(/checksum/);
  expect(await readdir(target)).toEqual([]);
});

it('streams a database beyond the buffered limit and preserves the keys', async () => {
  const digest = async (dir: string) => {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(join(dir, db)))
      hash.update(chunk);
    return hash.digest('hex');
  };
  await truncate(join(source, db), 257 * 1024 * 1024);
  await writeFile(join(source, db), randomBytes(83), { flag: 'a' });
  await expect(exportManagedBackup(source)).rejects.toThrow(/size/);
  let largest = 0;
  async function* observe() {
    for await (const file of exportManagedBackupStream(source)) {
      async function* chunks() {
        for await (const chunk of file.chunks) {
          largest = Math.max(largest, chunk.length);
          yield chunk;
        }
      }
      yield { ...file, chunks: chunks() };
    }
  }
  await importManagedBackupStream(target, observe());
  expect(largest).toBeGreaterThan(0);
  expect(largest).toBeLessThanOrEqual(4 * 1024 * 1024);
  expect(await digest(target)).toBe(await digest(source));
  for (const name of ['state.json', 'storage-meta.json']) {
    expect(await readFile(join(target, name))).toEqual(
      await readFile(join(source, name)),
    );
  }
  expect(await listManagedLocalBackups(source)).toEqual([]);
}, 30000);

it('cleans both sides when interrupted inside a database chunk stream', async () => {
  async function* interrupt() {
    for await (const file of exportManagedBackupStream(source)) {
      async function* chunks() {
        for await (const chunk of file.chunks) {
          yield chunk;
          await expect(exportManagedBackup(source)).rejects.toThrow(
            /already in use/,
          );
          await expect(exportManagedBackup(target)).rejects.toThrow(
            /already in use/,
          );
          throw new Error('Interrupted chunk');
        }
      }
      yield { ...file, chunks: chunks() };
    }
  }
  await expect(importManagedBackupStream(target, interrupt())).rejects.toThrow(
    /Interrupted chunk/,
  );
  expect(await readdir(target)).toEqual([]);
  expect(await readdir(join(source, 'backups'))).toEqual([]);
  await exportManagedBackup(source);
});

it('waits for outer completion and refuses mixed sources even after four valid files', async () => {
  for (const mixed of [true, false]) {
    async function* invalid() {
      yield* exportManagedBackupStream(source);
      expect(await readdir(target)).not.toContain('database');
      if (!mixed) throw new Error('Late authentication error');
      yield {
        source: 'sessions',
        path: 'sessions/a',
        size: 1,
        chunks: (async function* () {
          yield randomBytes(1);
        })(),
      };
    }
    await expect(importManagedBackupStream(target, invalid())).rejects.toThrow(
      mixed ? /source/ : /Late authentication/,
    );
    expect(await readdir(target)).toEqual([]);
  }
});

it('rejects altered, short or oversized streams and changed sources', async () => {
  for (const delta of [-1, 0, 1]) {
    async function* invalid() {
      for await (const file of exportManagedBackupStream(source)) {
        if (file.path !== `managed/${db}`) {
          yield file;
          continue;
        }
        async function* chunks() {
          for await (const chunk of file.chunks) {
            chunk[0] ^= 1;
            yield chunk;
          }
        }
        yield { ...file, size: file.size + delta, chunks: chunks() };
      }
    }
    await expect(importManagedBackupStream(target, invalid())).rejects.toThrow(
      delta ? /chunk|Incomplete/ : /checksum/,
    );
    expect(await readdir(target)).toEqual([]);
  }
  async function* changed() {
    for await (const file of exportManagedBackupStream(source)) {
      yield file;
      if (file.path === `managed/${db}`) await truncate(join(source, db), 1);
    }
  }
  await expect(importManagedBackupStream(target, changed())).rejects.toThrow(
    /source changed/,
  );
  expect(await readdir(target)).toEqual([]);
});

it('rolls back the database and keys when the metadata commit fails', async () => {
  const files = await exportManagedBackup(source);
  fault.target = join(target, 'storage-meta.json');
  await expect(importManagedBackup(target, files)).rejects.toThrow(
    /Injected metadata failure/,
  );
  expect(await readdir(target)).toEqual(['backups']);
});
