/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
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

const fault = vi.hoisted(() => ({ target: '', blockDbRollback: false }));
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return {
    ...fs,
    rename: async (from: string, to: string) => {
      if (to === fault.target) throw new Error('Injected metadata failure');
      if (
        fault.blockDbRollback &&
        from.endsWith('/database') &&
        to.includes('.tmp-')
      ) {
        throw new Error('Simulated rollback failure');
      }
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

async function listen(port = 0) {
  const server = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) =>
    server.listen(port, '127.0.0.1', resolve),
  );
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing port');
  return {
    port: address.port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

afterEach(async () => {
  fault.target = '';
  fault.blockDbRollback = false;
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

it('rejects unsafe restore target directories before writing and keeps compliant ones private', async () => {
  const files = await exportManagedBackup(source);
  const repo = join(root, 'repo');
  await mkdir(repo);
  execFileSync('git', ['init', '-q', repo]);
  const inGit = join(repo, 'managed');
  await mkdir(inGit, { mode: 0o755 });
  await chmod(inGit, 0o755);
  await expect(importManagedBackup(inGit, files)).rejects.toThrow(
    /outside every Git worktree/,
  );
  expect(await readdir(inGit)).toEqual([]);
  expect((await stat(inGit)).mode & 0o777).toBe(0o755);
  await expect(
    importManagedBackupStream(inGit, streamBuffered(files)),
  ).rejects.toThrow(/outside every Git worktree/);
  expect(await readdir(inGit)).toEqual([]);

  const semicolonDir = join(root, 'managed;db');
  await mkdir(semicolonDir, { mode: 0o755 });
  await chmod(semicolonDir, 0o755);
  await expect(importManagedBackup(semicolonDir, files)).rejects.toThrow(/;/);
  expect(await readdir(semicolonDir)).toEqual([]);
  expect((await stat(semicolonDir)).mode & 0o777).toBe(0o755);

  await chmod(target, 0o777);
  await importManagedBackup(target, files);
  expect((await stat(target)).mode & 0o777).toBe(0o700);
  const handle = await openManagedLocalState(target, options);
  await handle.release();
});

it('refuses exports when only the persisted internalPort is listening, including mid-stream', async () => {
  const opened = await openManagedLocalState(source, {
    ...options,
    requireInternalPort: true,
  });
  const internalPort = opened.state.internalPort!;
  await opened.release();

  const before = await listen(internalPort);
  try {
    await expect(exportManagedBackup(source)).rejects.toThrow(
      /appears to be running/,
    );
  } finally {
    await before.close();
  }

  let midStream: Awaited<ReturnType<typeof listen>> | undefined;
  try {
    const consume = (async () => {
      for await (const file of exportManagedBackupStream(source)) {
        for await (const chunk of file.chunks) {
          void chunk;
          if (file.path === `managed/${db}` && !midStream) {
            midStream = await listen(internalPort);
          }
        }
      }
    })();
    await expect(consume).rejects.toThrow(/appears to be running/);
    expect(midStream).toBeDefined();
  } finally {
    await midStream?.close();
  }
});

it('rejects state.json with a UTF-8 BOM on export and before publishing an import', async () => {
  const files = await exportManagedBackup(source);
  const withBom = (entry: (typeof files)[number]) =>
    entry.path.endsWith('state.json')
      ? {
          ...entry,
          data: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), entry.data]),
        }
      : entry;
  const alteredState = withBom(
    files.find((f) => f.path.endsWith('state.json'))!,
  );
  const manifestEntry = files.find((f) =>
    f.path.endsWith('backup-manifest.json'),
  )!;
  const manifest = JSON.parse(Buffer.from(manifestEntry.data).toString());
  const stateMeta = manifest.files.find(
    (entry: { relativePath: string }) => entry.relativePath === 'state.json',
  );
  stateMeta.bytes = alteredState.data.byteLength;
  stateMeta.sha256 = createHash('sha256')
    .update(alteredState.data)
    .digest('hex');
  const patched = files.map((file) =>
    file.path.endsWith('state.json')
      ? alteredState
      : file.path.endsWith('backup-manifest.json')
        ? { ...file, data: Buffer.from(JSON.stringify(manifest)) }
        : file,
  );

  await expect(importManagedBackup(target, patched)).rejects.toThrow(/JSON/);
  expect(await readdir(target)).toEqual([]);
  const repositoryId = randomBytes(16).toString('hex');
  const service = await BackupService.initialize(
    await DirectoryBackupStorage.create({
      directory: await mkdtemp(join(root, 'bom-repository-')),
      repositoryId,
      protectedRoots: [source, target],
    }),
    repositoryId,
    randomBytes(32),
  );
  const { snapshotId } = await service.createStream(streamBuffered(patched));
  await expect(
    importManagedBackupStream(target, service.restoreStream(snapshotId)),
  ).rejects.toThrow(/JSON/);
  expect(await readdir(target)).toEqual([]);

  await writeFile(join(source, 'state.json'), alteredState.data);
  await expect(exportManagedBackup(source)).rejects.toThrow(
    /corrupt or unreadable/,
  );
});

async function* streamBuffered(
  files: ReadonlyArray<{ source: string; path: string; data: Uint8Array }>,
) {
  for (const file of files) {
    yield {
      source: file.source,
      path: file.path,
      size: file.data.byteLength,
      chunks: (async function* () {
        yield file.data;
      })(),
    };
  }
}

it('sweeps orphaned portable export snapshots without touching restore backups', async () => {
  const backupsDir = join(source, 'backups');
  const orphan = join(backupsDir, 'portable-20260101T000000Z-deadbeef');
  const decoy = join(
    backupsDir,
    'portable-550e8400-e29b-41d4-a716-446655440000',
  );
  await mkdir(orphan, { recursive: true, mode: 0o700 });
  await mkdir(decoy, { mode: 0o700 });
  await writeFile(join(orphan, 'stale'), 'partial', { mode: 0o600 });
  await writeFile(join(decoy, 'keep'), 'retained', { mode: 0o600 });

  await exportManagedBackup(source);
  expect(await readdir(backupsDir)).toEqual([
    decoy.slice(backupsDir.length + 1),
  ]);
  expect(await readFile(join(decoy, 'keep'), 'utf8')).toBe('retained');
});

it('rolls back a failed commit to an empty retryable directory', async () => {
  const files = await exportManagedBackup(source);
  fault.target = join(target, 'storage-meta.json');
  await expect(importManagedBackup(target, files)).rejects.toThrow(
    /Injected metadata failure/,
  );
  expect(await readdir(target)).toEqual([]);
  fault.target = '';
  await importManagedBackup(target, files);
  expect(await readFile(join(target, db))).toEqual(
    await readFile(join(source, db)),
  );
});

it('keeps recovery copies and original error when rollback fails to clear live database', async () => {
  const files = await exportManagedBackup(source);
  fault.target = join(target, 'storage-meta.json');
  fault.blockDbRollback = true;
  await expect(importManagedBackup(target, files)).rejects.toThrow(
    /Injected metadata failure/,
  );
  const names = await readdir(target);
  expect(names).toContain('backups');
  expect(names).toContain('database');
});
