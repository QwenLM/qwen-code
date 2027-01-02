/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, statSync, type BigIntStats } from 'node:fs';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import yargs from 'yargs';
import {
  exportManagedBackupStream,
  importManagedBackupStream,
} from '@qwen-code/serve/backup/managed.js';
import { openManagedLocalState } from '@qwen-code/serve/managed-local-state.js';
import { backupCommand } from './backup.js';
import {
  restoreBackup,
  restoreMarker,
  restoreStagingPrefix,
} from './backup-restore.js';

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) };
});
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: vi.fn(actual.lstat),
    writeFile: vi.fn(actual.writeFile),
    rmdir: vi.fn(actual.rmdir),
  };
});

const files = [
  { source: 'global', path: 'QWEN.md', data: Buffer.from('first') },
  { source: 'user-memory', path: 'memories/a', data: Buffer.from('second') },
];
let root: string;
let target: string;

beforeEach(async () => {
  root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'restore-')),
  );
  target = path.join(root, 'new');
  vi.stubEnv('HOME', root);
  vi.stubEnv('USERPROFILE', root);
});

afterEach(async () => {
  vi.resetAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

function fallback() {
  vi.mocked(spawnSync).mockReturnValue({
    status: 77,
    signal: null,
    pid: 1,
    output: [],
    stdout: Buffer.alloc(0),
    stderr: Buffer.alloc(0),
  });
  return vi.spyOn(process.stderr, 'write').mockReturnValue(true);
}

it.each(['chunks', 'manifest'])(
  'cleans staged output on a late %s failure',
  async (phase) => {
    async function* stream() {
      yield {
        source: 'global',
        path: 'QWEN.md',
        size: 5,
        chunks: (async function* () {
          yield Buffer.from('first');
          if (phase === 'chunks') throw new Error('interrupted');
        })(),
      };
      throw new Error('interrupted');
    }
    await expect(restoreBackup(target, stream())).rejects.toThrow(
      'interrupted',
    );
    expect(await fs.readdir(root)).toEqual([]);
    expect(spawnSync).not.toHaveBeenCalled();
  },
);

async function seedManaged(source: string): Promise<void> {
  const state = await openManagedLocalState(source, {
    cliVersion: '1.0.0',
    runtimeFingerprint: 'fixture',
  });
  try {
    await fs.writeFile(path.join(source, 'database/managed.mv.db'), 'db');
    await state.markStartupReady();
  } finally {
    await state.release();
  }
}

it('reports single-pass counts for a successful non-atomic Managed restore', async () => {
  vi.stubEnv('QWEN_RUNTIME_DIR', path.join(root, 'runtime'));
  const source = path.join(root, 'source');
  await seedManaged(source);
  const keyFile = path.join(root, 'key.bin');
  await fs.writeFile(keyFile, randomBytes(32), { mode: 0o600 });
  const repoDir = path.join(root, 'repo');
  await fs.mkdir(repoDir, { mode: 0o700 });
  const repoId = 'abcdef0123456789abcdef0123456789';
  let output = '';
  vi.spyOn(process.stdout, 'write').mockImplementation(
    (chunk, _encoding, callback) => {
      output += String(chunk);
      callback?.();
      return true;
    },
  );
  async function runCli(...args: string[]) {
    output = '';
    await yargs([
      'backup',
      ...args,
      '--repository-id',
      repoId,
      '--key-file',
      keyFile,
    ])
      .command(backupCommand)
      .exitProcess(false)
      .fail((message, error) => {
        throw error ?? new Error(message);
      })
      .parseAsync();
    return JSON.parse(output);
  }

  await runCli('init', '--to', repoDir);
  const snapshot = await runCli(
    'create',
    '--to',
    repoDir,
    '--managed-data-dir',
    source,
  );
  fallback();
  const restored = await runCli(
    'restore',
    snapshot.snapshotId,
    '--from',
    repoDir,
    '--managed-data-dir',
    target,
  );
  expect(restored).toEqual({
    publication: 'exclusive-non-atomic',
    snapshotId: snapshot.snapshotId,
    fileCount: 4,
    sources: ['managed'],
  });
  expect(
    (await fs.readdir(root)).filter((name) =>
      name.startsWith(restoreStagingPrefix),
    ),
  ).toEqual([]);
  expect(
    await fs.readFile(path.join(target, 'database/managed.mv.db')),
  ).toEqual(await fs.readFile(path.join(source, 'database/managed.mv.db')));
});

it.runIf(process.platform === 'linux')(
  'publishes a Managed restore atomically without staging leftovers',
  async () => {
    const source = path.join(root, 'source');
    await seedManaged(source);
    const publication = await restoreBackup(target, {
      managed: () => exportManagedBackupStream(source),
    });
    expect(publication).toBe('atomic-no-replace');
    expect(
      (await fs.readdir(root)).filter((name) =>
        name.startsWith(restoreStagingPrefix),
      ),
    ).toEqual([]);
    expect(
      await fs.readFile(path.join(target, 'database/managed.mv.db')),
    ).toEqual(await fs.readFile(path.join(source, 'database/managed.mv.db')));
  },
);

it('rejects edge-whitespace Managed targets in shared restore entry points before writing', async () => {
  const source = path.join(root, 'source');
  await seedManaged(source);
  const before = (await fs.readdir(root)).sort();
  await expect(
    restoreBackup(path.join(root, 'inst '), {
      managed: () => exportManagedBackupStream(source),
    }),
  ).rejects.toThrow('must not have leading or trailing whitespace');
  expect((await fs.readdir(root)).sort()).toEqual(before);
  const impTarget = path.join(root, 'imp ');
  await fs.mkdir(impTarget);
  const beforeImp = (await fs.readdir(root)).sort();
  await expect(
    importManagedBackupStream(impTarget, exportManagedBackupStream(source)),
  ).rejects.toThrow('must not have leading or trailing whitespace');
  expect((await fs.readdir(root)).sort()).toEqual(beforeImp);
  expect(await fs.readdir(impTarget)).toEqual([]);
});

it('rejects Managed targets with .git segments or semicolons before publishing', async () => {
  const source = path.join(root, 'source');
  await seedManaged(source);
  const gitParent = path.join(root, 'gitseg');
  await fs.mkdir(gitParent);
  const cases: Array<[string, string]> = [
    [path.join(gitParent, '.git'), '.git metadata directory'],
    [path.join(root, 'bad;name'), 'cannot contain ";"'],
  ];
  for (const [dest, message] of cases) {
    await expect(
      restoreBackup(dest, {
        managed: () => exportManagedBackupStream(source),
      }),
    ).rejects.toThrow(message);
    expect((await fs.readdir(root)).sort()).toEqual(['gitseg', 'source']);
    expect(await fs.readdir(gitParent)).toEqual([]);
  }
});

it.runIf(process.platform !== 'win32')(
  'rejects Managed targets with path-list separators before publishing',
  async () => {
    const source = path.join(root, 'source');
    await seedManaged(source);
    const dest = path.join(root, 'restore-10:30');
    await expect(
      restoreBackup(dest, {
        managed: () => exportManagedBackupStream(source),
      }),
    ).rejects.toThrow('cannot contain ":"');
    expect(await fs.readdir(root)).toEqual(['source']);
    fallback();
    await expect(
      restoreBackup(dest, {
        managed: () => exportManagedBackupStream(source),
      }),
    ).rejects.toThrow('cannot contain ":"');
    expect(await fs.readdir(root)).toEqual(['source']);
  },
);

it('rolls back a late Managed import failure during non-atomic publication', async () => {
  const source = path.join(root, 'source');
  const state = await openManagedLocalState(source, {
    cliVersion: '1.0.0',
    runtimeFingerprint: 'fixture',
  });
  try {
    await fs.writeFile(path.join(source, 'database/managed.mv.db'), 'db');
    await state.markStartupReady();
  } finally {
    await state.release();
  }
  fallback();
  let imports = 0;
  async function* managed() {
    imports++;
    yield* exportManagedBackupStream(source);
    if (imports === 2) {
      await fs.stat(path.join(target, '.launcher.lock'));
      throw new Error('late failure');
    }
  }
  await expect(restoreBackup(target, { managed })).rejects.toThrow(
    'late failure',
  );
  expect(await fs.readdir(target)).toEqual([]);
  const staging = (await fs.readdir(root)).find((name) =>
    name.startsWith(restoreStagingPrefix),
  );
  expect(
    await fs.readFile(path.join(root, staging!, restoreMarker), 'utf8'),
  ).toContain(JSON.stringify(target));
});

it('publishes only one complete tree under contention', async () => {
  const results = await Promise.allSettled([
    restoreBackup(target, files),
    restoreBackup(target, files.slice().reverse()),
  ]);
  expect(results.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
  expect(await fs.readdir(root)).toEqual(['new']);
  for (const file of files)
    expect(await fs.readFile(path.join(target, file.path))).toEqual(file.data);
});

it.runIf(process.platform === 'linux')(
  'never replaces an empty directory created at publication',
  async () => {
    const { spawnSync: real } =
      await vi.importActual<typeof import('node:child_process')>(
        'node:child_process',
      );
    let inode: number | undefined;
    vi.mocked(spawnSync).mockImplementationOnce((command, args, options) => {
      mkdirSync(target);
      inode = statSync(target).ino;
      return real(command, args, options);
    });
    await expect(restoreBackup(target, files)).rejects.toThrow();
    expect((await fs.stat(target)).ino).toBe(inode);
    expect(await fs.readdir(target)).toEqual([]);
    expect(await fs.readdir(root)).toEqual(['new']);
  },
);

it('rejects a staged readback mismatch before publication', async () => {
  const real = await vi.importActual<typeof fs>('node:fs/promises');
  vi.mocked(fs.writeFile).mockImplementationOnce((file, _, options) =>
    real.writeFile(file, 'wrong', options),
  );
  await expect(restoreBackup(target, files)).rejects.toThrow('bytes');
  expect(await fs.readdir(root)).toEqual([]);
});

it('does not clean up a replacement staging tree', async () => {
  const real = await vi.importActual<typeof fs>('node:fs/promises');
  vi.mocked(fs.writeFile).mockImplementationOnce(async (file) => {
    const data = path.dirname(String(file));
    await fs.rename(data, path.join(root, 'moved'));
    await fs.mkdir(data);
    await real.writeFile(path.join(data, 'sentinel'), 'other');
    throw new Error('interrupted');
  });
  const warning = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  await expect(restoreBackup(target, files)).rejects.toThrow('interrupted');
  expect(warning).toHaveBeenCalledWith(
    expect.stringContaining('cleanup failed'),
  );
  const staging = (await fs.readdir(root)).find((name) =>
    name.startsWith(restoreStagingPrefix),
  )!;
  expect(
    await fs.readFile(path.join(root, staging, 'data/sentinel'), 'utf8'),
  ).toBe('other');
});

it('leaves recovery instructions and preserves a competing file on fallback failure', async () => {
  const warning = fallback();
  const real = await vi.importActual<typeof fs>('node:fs/promises');
  const sentinel = path.join(target, files[1].path);
  vi.mocked(fs.writeFile).mockImplementation(async (file, data, options) => {
    if (file === sentinel) await real.writeFile(file, 'other');
    await real.writeFile(file, data, options);
  });
  await expect(restoreBackup(target, files)).rejects.toMatchObject({
    code: 'EEXIST',
  });
  expect(warning).toHaveBeenCalledWith(expect.stringContaining('Non-atomic'));
  expect(await fs.readFile(sentinel, 'utf8')).toBe('other');
  const staging = (await fs.readdir(root)).find((name) =>
    name.startsWith(restoreStagingPrefix),
  )!;
  const marker = await fs.readFile(
    path.join(root, staging, restoreMarker),
    'utf8',
  );
  expect(marker).toContain(JSON.stringify(target));
  expect(marker).toContain('Retry into a new directory');
  await expect(restoreBackup(target, files)).rejects.toThrow();
  expect(await fs.readFile(sentinel, 'utf8')).toBe('other');
});

it('reports a published restore even if staging cleanup fails', async () => {
  const warning = fallback();
  vi.mocked(fs.rmdir).mockRejectedValueOnce(new Error('private path'));
  expect(await restoreBackup(target, files)).toBe('exclusive-non-atomic');
  expect(await fs.readFile(path.join(target, files[0].path))).toEqual(
    files[0].data,
  );
  expect(warning).toHaveBeenCalledWith(
    expect.stringContaining('cleanup failed'),
  );
});

function spawnResult(
  status: number | null,
  error?: NodeJS.ErrnoException,
  signal: NodeJS.Signals | null = null,
) {
  return {
    status,
    signal,
    pid: 1,
    output: [],
    stdout: Buffer.alloc(0),
    stderr: Buffer.alloc(0),
    ...(error ? { error } : {}),
  };
}

it.runIf(process.platform === 'linux')(
  'publishes via renameat2 on Linux and reports atomic-no-replace',
  async () => {
    expect(await restoreBackup(target, files)).toBe('atomic-no-replace');
    expect(await fs.readFile(path.join(target, files[0].path), 'utf8')).toBe(
      'first',
    );
    expect(await fs.readFile(path.join(target, files[1].path), 'utf8')).toBe(
      'second',
    );
  },
);

it.skipIf(process.platform === 'linux')(
  'uses exclusive copying without starting a helper on non-Linux systems',
  async () => {
    const warning = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    expect(await restoreBackup(target, files)).toBe('exclusive-non-atomic');
    expect(spawnSync).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('Non-atomic'));
    for (const file of files) {
      expect(await fs.readFile(path.join(target, file.path))).toEqual(
        file.data,
      );
    }
  },
);

describe.runIf(process.platform === 'linux')('Linux publication helper', () => {
  it.each(['ENOENT', 'EACCES', 'ENOEXEC'])(
    'falls back to exclusive-non-atomic when python3 cannot run (%s)',
    async (code) => {
      const warning = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      vi.mocked(spawnSync).mockReturnValue(
        spawnResult(null, Object.assign(new Error(`spawn ${code}`), { code })),
      );
      expect(await restoreBackup(target, files)).toBe('exclusive-non-atomic');
      expect(spawnSync).toHaveBeenCalledOnce();
      expect(warning).toHaveBeenCalledWith(
        expect.stringContaining('Non-atomic'),
      );
      for (const file of files) {
        expect(await fs.readFile(path.join(target, file.path), 'utf8')).toBe(
          file.data.toString(),
        );
      }
      expect(await fs.readdir(root)).toEqual(['new']);
    },
  );

  it('refuses fallback after an ambiguous child exit or signal', async () => {
    for (const result of [
      spawnResult(1),
      spawnResult(null, undefined, 'SIGKILL'),
    ]) {
      vi.mocked(spawnSync).mockReturnValueOnce(result);
      await expect(restoreBackup(target, files)).rejects.toThrow(
        'Exclusive publication failed',
      );
      expect(await fs.readdir(root)).toEqual([]);
    }
  });
});

it('refuses restore on volumes that report inode zero', async () => {
  vi.mocked(fs.lstat).mockImplementation(
    async () =>
      ({
        dev: 1n,
        ino: 0n,
        isDirectory: () => true,
      }) as unknown as BigIntStats,
  );
  await expect(restoreBackup(target, files)).rejects.toThrow(
    'verifiable directory',
  );
  expect(await fs.readdir(root)).toEqual([]);
});

it('preserves unexpected contents when the initial staging check fails', async () => {
  let sentinel = '';
  vi.mocked(fs.lstat).mockImplementationOnce(async (dir) => {
    sentinel = path.join(String(dir), 'sentinel');
    await fs.writeFile(sentinel, 'other');
    throw new Error('cannot verify staging');
  });
  await expect(restoreBackup(target, files)).rejects.toThrow(
    'cannot verify staging',
  );
  expect(await fs.readFile(sentinel, 'utf8')).toBe('other');
});
