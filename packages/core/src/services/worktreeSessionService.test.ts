/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  onTestFinished,
  vi,
} from 'vitest';
import * as fs from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  readWorktreeSession,
  readWorktreeSessionStrict,
  writeWorktreeSession,
  createWorktreeSession,
  clearWorktreeSession,
  clearWorktreeSessionDurable,
  restoreWorktreeContext,
  getSessionRuntimeLiveness,
  inspectSessionRuntimeLiveness,
  isSessionRuntimeActive,
  WorktreeSessionReadInconclusiveError,
  WorktreeRestoreRefusedError,
  type WorktreeSession,
} from './worktreeSessionService.js';
import { readWorktreeSessionMarker } from './gitWorktreeService.js';
import { Storage } from '../config/storage.js';
import { writeRuntimeStatus } from '../utils/runtimeStatus.js';

const unlinkGate = vi.hoisted(() => ({
  active: undefined as
    | {
        filePath: string;
        reached: () => void;
        release: Promise<void>;
      }
    | undefined,
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const wrapped = {
    ...actual,
    unlink: async (...args: Parameters<typeof actual.unlink>) => {
      const gate = unlinkGate.active;
      if (
        gate &&
        (String(args[0]) === gate.filePath ||
          String(args[0]).startsWith(`${gate.filePath}.clear-`))
      ) {
        unlinkGate.active = undefined;
        gate.reached();
        await gate.release;
      }
      return actual.unlink(...args);
    },
  };
  return { ...wrapped, default: wrapped };
});

const sample: WorktreeSession = {
  slug: 'my-feature',
  worktreePath: '/repo/.qwen/worktrees/my-feature',
  worktreeBranch: 'worktree-my-feature',
  originalCwd: '/repo',
  originalBranch: 'main',
  originalHeadCommit: 'abc1234',
};

let tmpDir: string;
let filePath: string;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wt-session-test-'));
  filePath = path.join(tmpDir, 'test.worktree.json');
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

const writeRaw = (content: string) => fs.writeFile(filePath, content, 'utf-8');
const writeJson = (value: unknown) => writeRaw(JSON.stringify(value));
const strictRead = () => readWorktreeSessionStrict(filePath);
const expectStrictInvalid = () =>
  expect(strictRead()).resolves.toMatchObject({ state: 'invalid' });
const exists = () =>
  fs.stat(filePath).then(
    () => true,
    () => false,
  );

describe('readWorktreeSession', () => {
  it('propagates the caller abort reason', async () => {
    const controller = new AbortController();
    const reason = new Error('worktree sidecar read cancelled');
    controller.abort(reason);

    await expect(
      readWorktreeSession(filePath, { signal: controller.signal }),
    ).rejects.toBe(reason);
  });

  it('returns null when file does not exist', async () => {
    expect(await readWorktreeSession(filePath)).toBeNull();
  });

  it('reads back what was written', async () => {
    await writeJson(sample);
    expect(await readWorktreeSession(filePath)).toEqual(sample);
  });

  it('returns null for malformed JSON instead of throwing', async () => {
    // Robustness against partial writes / crashes / manual edits.
    // A throwing read would block --resume on every subsequent attempt.
    await writeRaw('not valid json {');
    expect(await readWorktreeSession(filePath)).toBeNull();
  });

  it('can distinguish malformed records from genuine absence', async () => {
    const onInvalid = vi.fn();
    await writeRaw('not valid json {');
    await expect(
      readWorktreeSession(filePath, { onInvalid }),
    ).resolves.toBeNull();
    expect(onInvalid).toHaveBeenCalledTimes(1);

    await fs.rm(filePath);
    await expect(
      readWorktreeSession(filePath, { onInvalid }),
    ).resolves.toBeNull();
    expect(onInvalid).toHaveBeenCalledTimes(1);

    onInvalid.mockClear();
    await writeJson(sample);
    await expect(readWorktreeSession(filePath, { onInvalid })).resolves.toEqual(
      sample,
    );
    expect(onInvalid).not.toHaveBeenCalled();
  });

  it('returns null when sidecar is missing required fields', async () => {
    // Partial write or schema drift — must not propagate undefined paths
    // to consumers (removeUserWorktree, git status, Footer rendering).
    await writeJson({ slug: 'x', worktreePath: '/p' }); // missing 4 fields
    expect(await readWorktreeSession(filePath)).toBeNull();
  });

  it('returns null when a required field has the wrong type', async () => {
    await writeJson({ ...sample, slug: 42 });
    expect(await readWorktreeSession(filePath)).toBeNull();
  });

  it('rejects an oversized sidecar without reading it into memory', async () => {
    await fs.writeFile(filePath, 'x'.repeat(64 * 1024 + 1), 'utf8');
    expect(await readWorktreeSession(filePath)).toBeNull();
  });

  it('re-reads and returns the new document when a rename lands during the read', async () => {
    // The daemon's writeWorktreeSession call sites rename a complete,
    // fsync'd document over the sidecar path. A read that observes the swap
    // must not collapse into the corrupt-sidecar null (restoreWorktreeContext
    // deletes that) — it re-reads once and returns the replacement.
    await writeWorktreeSession(filePath, sample);
    const replacement: WorktreeSession = { ...sample, slug: 'slug-b' };
    const stagedPath = path.join(tmpDir, 'staged.worktree.json');
    await writeWorktreeSession(stagedPath, replacement);

    const probe = await fs.open(filePath, 'r');
    const prototype = Object.getPrototypeOf(probe) as typeof probe;
    const originalStat = prototype.stat;
    await probe.close();
    let renamed = false;
    const statSpy = vi
      .spyOn(prototype, 'stat')
      .mockImplementation(async function (this: typeof probe) {
        const stats = await originalStat.call(this);
        if (!renamed) {
          renamed = true;
          await fs.rename(stagedPath, filePath);
        }
        return stats;
      });

    try {
      await expect(readWorktreeSession(filePath)).resolves.toEqual(replacement);
      expect(renamed).toBe(true);
    } finally {
      statSpy.mockRestore();
    }
  });

  it('continues reading a stable sidecar after a short read', async () => {
    // POSIX permits short reads on regular files (FUSE/NFS); a truncated
    // document must not be misread as corrupt JSON and deleted.
    await fs.writeFile(filePath, JSON.stringify(sample), 'utf8');
    const probe = await fs.open(filePath, 'r');
    const prototype = Object.getPrototypeOf(probe) as typeof probe;
    const originalRead = prototype.read;
    await probe.close();
    const shortRead = function (
      this: typeof probe,
      buffer: Buffer,
      offset: number,
      length: number,
      position: number,
    ) {
      return originalRead.call(this, {
        buffer,
        offset,
        length: Math.min(length, 5),
        position,
      });
    };
    const readSpy = vi
      .spyOn(prototype, 'read')
      .mockImplementation(shortRead as typeof prototype.read);

    try {
      await expect(readWorktreeSession(filePath)).resolves.toEqual(sample);
      expect(readSpy.mock.calls.length).toBeGreaterThan(1);
    } finally {
      readSpy.mockRestore();
    }
  });

  it.skipIf(process.platform === 'win32')(
    'does not follow a sidecar symlink',
    async () => {
      const target = path.join(tmpDir, 'target.json');
      await fs.writeFile(target, JSON.stringify(sample), 'utf8');
      await fs.symlink(target, filePath);

      expect(await readWorktreeSession(filePath)).toBeNull();
      expect(await fs.readFile(target, 'utf8')).toBe(JSON.stringify(sample));
    },
  );
});

describe('readWorktreeSessionStrict', () => {
  const differentIdentity = (value: number | bigint): number | bigint =>
    typeof value === 'bigint' ? (value === 1n ? 2n : 1n) : value === 1 ? 2 : 1;

  /** Restores `spy` when the current test finishes, pass or fail. */
  function restoredAfterTest<T extends { mockRestore(): void }>(spy: T): T {
    onTestFinished(() => spy.mockRestore());
    return spy;
  }

  /** Writes `sample` and returns the FileHandle prototype, for spying on. */
  async function sampleHandlePrototype(): Promise<FileHandle> {
    await writeJson(sample);
    const probe = await fs.open(filePath, 'r');
    await probe.close();
    return Object.getPrototypeOf(probe) as FileHandle;
  }

  it('distinguishes missing, valid, and malformed sidecars', async () => {
    await expect(strictRead()).resolves.toEqual({ state: 'missing' });

    await writeJson(sample);
    await expect(strictRead()).resolves.toEqual({
      state: 'valid',
      session: sample,
    });

    await writeRaw('{broken');
    await expectStrictInvalid();
  });

  it('rejects symlinked, hard-linked, and oversized sidecars', async () => {
    const target = path.join(tmpDir, 'target');
    await fs.writeFile(target, JSON.stringify(sample), 'utf8');
    await fs.symlink(target, filePath);
    await expectStrictInvalid();

    await fs.unlink(filePath);
    await fs.link(target, filePath);
    await expectStrictInvalid();

    await fs.unlink(filePath);
    await fs.writeFile(filePath, 'x'.repeat(64 * 1024 + 1));
    await expectStrictInvalid();
  });

  it('uses a bounded read for sidecar contents', async () => {
    const prototype = await sampleHandlePrototype();
    const readSpy = restoredAfterTest(vi.spyOn(prototype, 'read'));
    const readFileSpy = restoredAfterTest(vi.spyOn(prototype, 'readFile'));

    await expect(strictRead()).resolves.toMatchObject({ state: 'valid' });
    expect(readFileSpy).not.toHaveBeenCalled();
    expect(readSpy).toHaveBeenCalledWith(
      expect.any(Buffer),
      0,
      64 * 1024 + 1,
      0,
    );
  });

  it('rejects a sidecar whose opened identity differs from its path', async () => {
    const prototype = await sampleHandlePrototype();
    const originalStat = prototype.stat;
    restoredAfterTest(vi.spyOn(prototype, 'stat')).mockImplementationOnce(
      async function (this: FileHandle) {
        const stats = await originalStat.call(this, { bigint: true });
        return Object.assign(stats, {
          ino: differentIdentity(stats.ino),
        });
      },
    );

    await expect(strictRead()).resolves.toEqual({
      state: 'invalid',
      reason: 'sidecar identity changed before read',
    });
  });

  it('rejects a sidecar whose opened identity changes during the read', async () => {
    const prototype = await sampleHandlePrototype();
    const originalStat = prototype.stat;
    let statCalls = 0;
    restoredAfterTest(vi.spyOn(prototype, 'stat')).mockImplementation(
      async function (this: FileHandle) {
        const stats = await originalStat.call(this, { bigint: true });
        statCalls++;
        return statCalls === 2
          ? Object.assign(stats, {
              ino: differentIdentity(stats.ino),
            })
          : stats;
      },
    );

    await expect(strictRead()).resolves.toEqual({
      state: 'invalid',
      reason: 'sidecar identity changed during read',
    });
  });

  it('distinguishes a sidecar that disappears during the read', async () => {
    const prototype = await sampleHandlePrototype();
    const originalRead = prototype.read;
    let removed = false;
    restoredAfterTest(vi.spyOn(prototype, 'read')).mockImplementation(
      async function (
        this: FileHandle,
        buffer: Buffer,
        offset: number,
        length: number,
        position: number,
      ) {
        const result = await originalRead.call(this, {
          buffer,
          offset,
          length,
          position,
        });
        if (!removed) {
          removed = true;
          await fs.unlink(filePath);
        }
        return result;
      } as typeof prototype.read,
    );

    await expect(strictRead()).resolves.toEqual({
      state: 'invalid',
      reason: 'sidecar disappeared during read',
    });
  });

  it('continues reading a stable sidecar after a short read', async () => {
    const prototype = await sampleHandlePrototype();
    const originalRead = prototype.read;
    const shortRead = function (
      this: FileHandle,
      buffer: Buffer,
      offset: number,
      length: number,
      position: number,
    ) {
      return originalRead.call(this, {
        buffer,
        offset,
        length: Math.min(length, 5),
        position,
      });
    };
    const readSpy = restoredAfterTest(
      vi.spyOn(prototype, 'read'),
    ).mockImplementation(shortRead as typeof prototype.read);

    await expect(strictRead()).resolves.toEqual({
      state: 'valid',
      session: sample,
    });
    expect(readSpy.mock.calls.length).toBeGreaterThan(1);
  });
});

describe('writeWorktreeSession', () => {
  it('heals a hard-link residue left by interrupted sidecar publication', async () => {
    await createWorktreeSession(filePath, sample);
    const staged = `${filePath}.inflight`;
    await fs.link(filePath, staged);
    expect((await fs.stat(filePath)).nlink).toBe(2);
    await expectStrictInvalid();
    const replacement = { ...sample, slug: 'updated' };

    await writeWorktreeSession(filePath, replacement);

    expect((await fs.stat(filePath)).nlink).toBe(1);
    await expect(strictRead()).resolves.toEqual({
      state: 'valid',
      session: replacement,
    });
    expect(JSON.parse(await fs.readFile(staged, 'utf8'))).toEqual(sample);
    expect((await fs.stat(staged)).nlink).toBe(1);
  });

  it('writes a readable JSON file', async () => {
    await writeWorktreeSession(filePath, sample);
    const raw = await fs.readFile(filePath, 'utf-8');
    expect(JSON.parse(raw)).toEqual(sample);
  });

  it('overwrites existing file', async () => {
    await writeWorktreeSession(filePath, sample);
    const updated = { ...sample, slug: 'updated' };
    await writeWorktreeSession(filePath, updated);
    expect(await readWorktreeSession(filePath)).toEqual(updated);
  });

  it('creates parent directory if missing', async () => {
    const nestedPath = path.join(tmpDir, 'nested', 'deep', 'session.json');
    await writeWorktreeSession(nestedPath, sample);
    expect(await readWorktreeSession(nestedPath)).toEqual(sample);
  });

  it('round-trips the supersede link fields used by worktree reset', async () => {
    const linked: WorktreeSession = { ...sample, supersedes: 'session-old' };
    await writeWorktreeSession(filePath, linked);
    await expect(strictRead()).resolves.toEqual({
      state: 'valid',
      session: linked,
    });

    const superseded: WorktreeSession = {
      ...sample,
      supersededBy: 'session-new',
    };
    await writeWorktreeSession(filePath, superseded);
    await expect(readWorktreeSession(filePath)).resolves.toEqual(superseded);
  });

  it('rejects sidecars with non-string supersede links', async () => {
    await writeJson({ ...sample, supersededBy: 42 });
    await expectStrictInvalid();

    await writeJson({ ...sample, supersedes: null });
    await expectStrictInvalid();
  });

  it('round-trips the worktreeBase creation-base field (R5-4)', async () => {
    const withBase: WorktreeSession = {
      ...sample,
      worktreeBase: 'c'.repeat(40),
    };
    await writeWorktreeSession(filePath, withBase);
    await expect(strictRead()).resolves.toEqual({
      state: 'valid',
      session: withBase,
    });
  });

  it('rejects a sidecar with a non-string worktreeBase', async () => {
    await writeJson({ ...sample, worktreeBase: 42 });
    await expectStrictInvalid();
  });

  it('round-trips the snapshot removal binding', async () => {
    const session: WorktreeSession = {
      ...sample,
      worktreeRemoved: {
        archiveKey: 'session.1.1.worktree-snapshot.tar.gz',
      },
    };
    await writeWorktreeSession(filePath, session);
    await expect(strictRead()).resolves.toEqual({
      state: 'valid',
      session,
    });
  });

  it('rejects malformed snapshot removal bindings', async () => {
    const invalid = [
      null,
      {},
      { archiveKey: 42 },
      { archiveKey: '../escape.worktree-snapshot.tar.gz' },
      { archiveKey: 'nested/archive.worktree-snapshot.tar.gz' },
      { archiveKey: 'archive.worktree-snapshot.tar.gz', path: '/tmp/a' },
      { archiveKey: 'archive.json' },
    ];
    for (const worktreeRemoved of invalid) {
      await writeJson({ ...sample, worktreeRemoved });
      await expectStrictInvalid();
    }
  });

  it('round-trips the carriedEntries overlay field (R9-6)', async () => {
    const withOverlay: WorktreeSession = {
      ...sample,
      carriedEntries: [
        { path: 'README.md', hash: 'a'.repeat(40), executable: false },
        { path: 'sub/a.txt', hash: null, executable: false },
        { path: 'run.sh', hash: 'b'.repeat(40), executable: true },
      ],
    };
    await writeWorktreeSession(filePath, withOverlay);
    await expect(strictRead()).resolves.toEqual({
      state: 'valid',
      session: withOverlay,
    });
  });

  it('accepts a sidecar without carriedEntries (legacy back-compat, R9-6)', async () => {
    await writeWorktreeSession(filePath, sample);
    const read = await strictRead();
    expect(read.state).toBe('valid');
    if (read.state === 'valid') {
      expect(read.session.carriedEntries).toBeUndefined();
    }
  });

  it('rejects a sidecar with a wrong-typed carriedEntries (R9-6)', async () => {
    await writeJson({ ...sample, carriedEntries: 'README.md' });
    await expectStrictInvalid();

    await writeJson({ ...sample, carriedEntries: 42 });
    await expectStrictInvalid();

    await writeJson({ ...sample, carriedEntries: ['README.md', 7] });
    await expectStrictInvalid();

    await writeJson({
      ...sample,
      carriedEntries: [{ path: 'README.md', hash: 7, executable: false }],
    });
    await expectStrictInvalid();

    await writeJson({
      ...sample,
      carriedEntries: [{ path: 'README.md', hash: null }],
    });
    await expectStrictInvalid();
  });

  it('drops an oversized carriedEntries so the sidecar stays readable (R9-6)', async () => {
    const entries = Array.from({ length: 800 }, (_, i) => ({
      path: `some/long/path/file-${i}.txt`,
      hash: 'a'.repeat(40),
      executable: false,
    }));
    const big: WorktreeSession = {
      ...sample,
      carriedEntries: entries,
      worktreeRemoved: {
        archiveKey: 'session.1.1.worktree-snapshot.tar.gz',
      },
    };
    await writeWorktreeSession(filePath, big);
    const read = await strictRead();
    expect(read.state).toBe('valid');
    if (read.state === 'valid') {
      // The exemption metadata is dropped (the reaper snapshots the work),
      // but the binding itself stays readable rather than orphaned.
      expect(read.session.carriedEntries).toBeUndefined();
      expect(read.session.slug).toBe(sample.slug);
      expect(read.session.worktreeRemoved).toEqual(big.worktreeRemoved);
    }
  });

  it('round-trips the carriedFrom carry-source field (R5-14)', async () => {
    const withSource: WorktreeSession = {
      ...sample,
      carriedFrom: '/repo-sibling',
    };
    await writeWorktreeSession(filePath, withSource);
    await expect(strictRead()).resolves.toEqual({
      state: 'valid',
      session: withSource,
    });
  });

  it('rejects a sidecar with a non-string carriedFrom (R5-14)', async () => {
    await writeJson({ ...sample, carriedFrom: 42 });
    await expectStrictInvalid();

    await writeJson({ ...sample, carriedFrom: null });
    await expectStrictInvalid();
  });
});

describe('createWorktreeSession', () => {
  it('does not publish an empty or partial sidecar', async () => {
    const probe = await fs.open(path.join(tmpDir, 'probe'), 'w');
    const prototype = Object.getPrototypeOf(probe) as Pick<
      typeof probe,
      'stat' | 'writeFile' | 'sync'
    >;
    const originalStat = prototype.stat;
    const originalWriteFile = prototype.writeFile;
    const originalSync = prototype.sync;
    await probe.close();

    const sizes: Array<number | 'absent'> = [];
    const samplePath = async (): Promise<void> => {
      try {
        sizes.push((await fs.lstat(filePath)).size);
      } catch {
        sizes.push('absent');
      }
    };
    const statSpy = vi
      .spyOn(prototype, 'stat')
      .mockImplementation(async function (this: typeof prototype) {
        await samplePath();
        const result = await originalStat.call(this);
        await samplePath();
        return result;
      });
    const writeSpy = vi
      .spyOn(prototype, 'writeFile')
      .mockImplementation(async function (
        this: typeof prototype,
        ...args: Parameters<typeof originalWriteFile>
      ) {
        await samplePath();
        await originalWriteFile.apply(this, args);
        await samplePath();
      });
    const syncSpy = vi
      .spyOn(prototype, 'sync')
      .mockImplementation(async function (this: typeof prototype) {
        await samplePath();
        await originalSync.call(this);
        await samplePath();
      });
    try {
      await createWorktreeSession(filePath, sample);
    } finally {
      statSpy.mockRestore();
      writeSpy.mockRestore();
      syncSpy.mockRestore();
    }

    const fullSize = Buffer.byteLength(`${JSON.stringify(sample, null, 2)}\n`);
    expect(sizes.length).toBeGreaterThan(0);
    expect(
      sizes.filter((size) => size !== 'absent' && size !== fullSize),
    ).toEqual([]);
  });

  it('exclusively creates a durable sidecar', async () => {
    await createWorktreeSession(filePath, sample);
    expect(await readWorktreeSession(filePath)).toEqual(sample);

    await expect(createWorktreeSession(filePath, sample)).rejects.toMatchObject(
      { code: 'EEXIST' },
    );
    expect(
      (await fs.readdir(tmpDir)).filter((name) =>
        name.startsWith('test.worktree.json.'),
      ),
    ).toEqual([]);
  });

  it('drops an oversized carriedEntries overlay so the created sidecar stays readable (round-6)', async () => {
    const entries = Array.from({ length: 800 }, (_, i) => ({
      path: `some/long/path/file-${i}.txt`,
      hash: 'a'.repeat(40),
      executable: false,
    }));
    await createWorktreeSession(filePath, {
      ...sample,
      carriedEntries: entries,
    });
    const read = await readWorktreeSession(filePath);
    expect(read).not.toBeNull();
    expect(read!.carriedEntries).toBeUndefined();
    expect(read!.slug).toBe(sample.slug);
  });
});

describe('clearWorktreeSession', () => {
  it('deletes the file', async () => {
    await writeWorktreeSession(filePath, sample);
    await clearWorktreeSession(filePath);
    expect(await readWorktreeSession(filePath)).toBeNull();
  });

  it('is a no-op when file does not exist', async () => {
    await expect(clearWorktreeSession(filePath)).resolves.not.toThrow();
  });

  it('refuses ordinary clearing of a retained-removal binding', async () => {
    await writeWorktreeSession(filePath, {
      ...sample,
      worktreeRemoved: {
        archiveKey: 'session.1.1.worktree-snapshot.tar.gz',
      },
    });

    await expect(clearWorktreeSession(filePath)).rejects.toBeInstanceOf(
      WorktreeRestoreRefusedError,
    );
    await expect(readWorktreeSession(filePath)).resolves.toMatchObject({
      worktreeRemoved: {
        archiveKey: 'session.1.1.worktree-snapshot.tar.gz',
      },
    });
  });

  it('preserves a binding published during ordinary clearing', async () => {
    await writeWorktreeSession(filePath, sample);
    let reachedUnlink!: () => void;
    let allowUnlink!: () => void;
    const waiting = new Promise<void>((resolve) => {
      reachedUnlink = resolve;
    });
    const continueRemoval = new Promise<void>((resolve) => {
      allowUnlink = resolve;
    });
    unlinkGate.active = {
      filePath,
      reached: reachedUnlink,
      release: continueRemoval,
    };
    try {
      const clearing = clearWorktreeSession(filePath);
      await waiting;
      await writeWorktreeSession(filePath, {
        ...sample,
        worktreeRemoved: {
          archiveKey: 'session.race.1.worktree-snapshot.tar.gz',
        },
      });
      allowUnlink();

      await clearing;
      await expect(readWorktreeSession(filePath)).resolves.toMatchObject({
        worktreeRemoved: {
          archiveKey: 'session.race.1.worktree-snapshot.tar.gz',
        },
      });
    } finally {
      allowUnlink();
      unlinkGate.active = undefined;
    }
  });
});

describe('clearWorktreeSessionDurable', () => {
  it('deletes the sidecar idempotently', async () => {
    await createWorktreeSession(filePath, sample);
    await clearWorktreeSessionDurable(filePath);
    await expect(clearWorktreeSessionDurable(filePath)).resolves.not.toThrow();
    expect(await readWorktreeSession(filePath)).toBeNull();
  });

  it('is idempotent when the parent directory is absent', async () => {
    await expect(clearWorktreeSessionDurable(filePath)).resolves.not.toThrow();
  });

  it('preserves a retained-removal binding instead of clearing it durably', async () => {
    await createWorktreeSession(filePath, {
      ...sample,
      worktreeRemoved: {
        archiveKey: 'session.1.1.worktree-snapshot.tar.gz',
      },
    });

    await expect(clearWorktreeSessionDurable(filePath)).rejects.toBeInstanceOf(
      WorktreeRestoreRefusedError,
    );
    await expect(readWorktreeSession(filePath)).resolves.toMatchObject({
      worktreeRemoved: {
        archiveKey: 'session.1.1.worktree-snapshot.tar.gz',
      },
    });
  });

  it('restores nlink === 1 and removes the staging directory after a transient read failure', async () => {
    await createWorktreeSession(filePath, sample);
    const realOpen = fs.open.bind(fs);
    let injected = false;
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      if (!injected && String(args[0]).includes('.clear-')) {
        injected = true;
        throw Object.assign(new Error('injected transient EIO'), {
          code: 'EIO',
        });
      }
      return realOpen(...args);
    });
    try {
      await expect(clearWorktreeSessionDurable(filePath)).rejects.toThrow(
        'injected transient EIO',
      );
      expect(injected).toBe(true);
    } finally {
      openSpy.mockRestore();
    }

    const stat = await fs.lstat(filePath);
    expect(stat.nlink).toBe(1);
    await expect(readWorktreeSessionStrict(filePath)).resolves.toMatchObject({
      state: 'valid',
      session: sample,
    });
    const siblings = await fs.readdir(path.dirname(filePath));
    expect(siblings.some((entry) => entry.includes('.clear-'))).toBe(false);
  });
});

describe('isSessionRuntimeActive', () => {
  beforeEach(() => {
    Storage.setRuntimeBaseDir(null);
  });

  afterEach(() => {
    Storage.setRuntimeBaseDir(null);
  });

  it('lets active runtime status win over a dead status found in an earlier root', async () => {
    const repoRoot = path.join(tmpDir, 'repo');
    const worktreePath = path.join(repoRoot, '.qwen', 'worktrees', 'feature');
    await fs.mkdir(worktreePath, { recursive: true });

    Storage.setRuntimeBaseDir(path.join(tmpDir, 'runtime'));
    await writeRuntimeStatus(
      new Storage(repoRoot).getRuntimeStatusPath('owner-session'),
      {
        sessionId: 'owner-session',
        workDir: repoRoot,
        pid: 2147483647,
      },
    );
    await writeRuntimeStatus(
      new Storage(worktreePath).getRuntimeStatusPath('owner-session'),
      {
        sessionId: 'owner-session',
        workDir: worktreePath,
        pid: process.pid,
      },
    );

    await expect(
      isSessionRuntimeActive('owner-session', [repoRoot, worktreePath]),
    ).resolves.toBe(true);
  });

  it('distinguishes missing evidence from confirmed inactivity', async () => {
    const repoRoot = path.join(tmpDir, 'repo');
    await fs.mkdir(repoRoot, { recursive: true });
    Storage.setRuntimeBaseDir(path.join(tmpDir, 'runtime'));

    await expect(
      getSessionRuntimeLiveness('owner-session', repoRoot),
    ).resolves.toBe('unknown');
    await expect(
      isSessionRuntimeActive('owner-session', repoRoot),
    ).resolves.toBe(true);

    await writeRuntimeStatus(
      new Storage(repoRoot).getRuntimeStatusPath('owner-session'),
      {
        sessionId: 'owner-session',
        workDir: repoRoot,
        pid: 2147483647,
      },
    );
    await expect(
      getSessionRuntimeLiveness('owner-session', repoRoot),
    ).resolves.toBe('inactive');
  });

  it('distinguishes missing evidence from unverifiable records across project dirs and candidate bases', async () => {
    const repoRoot = path.join(tmpDir, 'repo');
    const worktreeRoot = path.join(tmpDir, 'worktree');
    await fs.mkdir(repoRoot, { recursive: true });
    await fs.mkdir(worktreeRoot, { recursive: true });
    const runtimeBase = path.join(repoRoot, '.qwen-runtime');
    Storage.setRuntimeBaseDir(runtimeBase);

    await expect(
      inspectSessionRuntimeLiveness('owner-session', [repoRoot, worktreeRoot]),
    ).resolves.toBe('missing');
    await expect(
      getSessionRuntimeLiveness('owner-session', [repoRoot, worktreeRoot]),
    ).resolves.toBe('unknown');

    const foreignRecord = (workDir: string) =>
      JSON.stringify({
        schema_version: 1,
        pid: process.pid,
        proc_start: null,
        pid_ns: null,
        session_id: 'owner-session',
        work_dir: workDir,
        hostname: 'unverifiable-owner.invalid',
        started_at: Date.now() / 1000,
        qwen_version: null,
      });

    // A1: unverifiable record under another project directory in the same base.
    const otherProjectRecord = path.join(
      runtimeBase,
      'projects',
      'subdir-project-hash',
      'chats',
      'owner-session.runtime.json',
    );
    await fs.mkdir(path.dirname(otherProjectRecord), { recursive: true });
    await fs.writeFile(otherProjectRecord, foreignRecord(worktreeRoot));
    await expect(
      inspectSessionRuntimeLiveness('owner-session', [repoRoot, worktreeRoot]),
    ).resolves.toBe('unknown');
    await fs.rm(otherProjectRecord);

    // A2: unverifiable record under a candidate runtime base derived from roots.
    const candidateBaseRecord = path.join(
      worktreeRoot,
      '.qwen-runtime',
      'projects',
      'candidate-project-hash',
      'chats',
      'owner-session.runtime.json',
    );
    await fs.mkdir(path.dirname(candidateBaseRecord), { recursive: true });
    await fs.writeFile(candidateBaseRecord, foreignRecord(worktreeRoot));
    await expect(
      inspectSessionRuntimeLiveness('owner-session', [repoRoot, worktreeRoot]),
    ).resolves.toBe('unknown');
    await fs.rm(candidateBaseRecord);

    // Corrupt JSON, unknown schema_version, and mismatched session_id must
    // fail closed as 'unknown' rather than collapsing into 'missing'.
    const hashedPath = new Storage(repoRoot).getRuntimeStatusPath(
      'owner-session',
    );
    await fs.mkdir(path.dirname(hashedPath), { recursive: true });
    await fs.writeFile(hashedPath, '{corrupt json');
    await expect(
      inspectSessionRuntimeLiveness('owner-session', [repoRoot, worktreeRoot], {
        scanProjectRoots: false,
      }),
    ).resolves.toBe('unknown');

    await fs.writeFile(
      hashedPath,
      JSON.stringify({
        schema_version: 99,
        pid: process.pid,
        session_id: 'owner-session',
        work_dir: repoRoot,
        hostname: os.hostname(),
        started_at: Date.now() / 1000,
      }),
    );
    await expect(
      inspectSessionRuntimeLiveness('owner-session', [repoRoot, worktreeRoot], {
        scanProjectRoots: false,
      }),
    ).resolves.toBe('unknown');

    await fs.writeFile(
      hashedPath,
      JSON.stringify({
        schema_version: 1,
        pid: process.pid,
        proc_start: null,
        pid_ns: null,
        session_id: 'different-session',
        work_dir: repoRoot,
        hostname: os.hostname(),
        started_at: Date.now() / 1000,
        qwen_version: null,
      }),
    );
    await expect(
      inspectSessionRuntimeLiveness('owner-session', [repoRoot, worktreeRoot], {
        scanProjectRoots: false,
      }),
    ).resolves.toBe('unknown');
    await fs.rm(hashedPath);

    // Confirmed dead record returns inactive, not missing.
    await writeRuntimeStatus(hashedPath, {
      sessionId: 'owner-session',
      workDir: repoRoot,
      pid: 2147483647,
    });
    await expect(
      inspectSessionRuntimeLiveness('owner-session', [repoRoot, worktreeRoot], {
        scanProjectRoots: false,
      }),
    ).resolves.toBe('inactive');
  });

  it('finds active owners across symlinked repo roots inside a pinned runtime storage scope', async () => {
    const realRepo = path.join(tmpDir, 'real-repo');
    const linkRepo = path.join(tmpDir, 'link-repo');
    const worktreeRoot = path.join(realRepo, '.qwen', 'worktrees', 'wt-linked');
    await fs.mkdir(worktreeRoot, { recursive: true });
    await fs.symlink(realRepo, linkRepo);

    const pinnedBaseThroughLink = path.join(linkRepo, '.qwen-rel-rt');
    const worktreeLocalBase = path.join(worktreeRoot, '.qwen-rel-rt');
    const statusPath = new Storage(
      worktreeRoot,
      worktreeLocalBase,
    ).getRuntimeStatusPath('owner-session');
    await writeRuntimeStatus(statusPath, {
      sessionId: 'owner-session',
      workDir: worktreeRoot,
      pid: process.pid,
    });

    const liveState = await Storage.runWithResolvedRuntimeBaseDir(
      pinnedBaseThroughLink,
      () =>
        inspectSessionRuntimeLiveness(
          'owner-session',
          [realRepo, worktreeRoot],
          { scanProjectRoots: false },
        ),
    );
    expect(liveState).toBe('active');

    await fs.rm(statusPath);
    const missingState = await Storage.runWithResolvedRuntimeBaseDir(
      pinnedBaseThroughLink,
      () =>
        inspectSessionRuntimeLiveness(
          'owner-session',
          [realRepo, worktreeRoot],
          { scanProjectRoots: false },
        ),
    );
    expect(missingState).toBe('missing');
  });

  it('treats EPERM from the local pid probe as active', async () => {
    const repoRoot = path.join(tmpDir, 'repo');
    await fs.mkdir(repoRoot, { recursive: true });
    Storage.setRuntimeBaseDir(path.join(tmpDir, 'runtime'));
    await writeRuntimeStatus(
      new Storage(repoRoot).getRuntimeStatusPath('owner-session'),
      {
        sessionId: 'owner-session',
        workDir: repoRoot,
        pid: process.pid,
      },
    );
    const error = Object.assign(new Error('operation not permitted'), {
      code: 'EPERM',
    });
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw error;
    });

    try {
      await expect(
        getSessionRuntimeLiveness('owner-session', repoRoot),
      ).resolves.toBe('active');
    } finally {
      killSpy.mockRestore();
    }
  });

  /**
   * Run the runtime-status pid probe against a fake `/proc/<pid>/stat`.
   *
   * A zombie cannot be produced for real inside a Node test process: libuv
   * reaps its own children on SIGCHLD, so a spawned child that exits without
   * being waited on goes `R` and then disappears (ENOENT) within
   * milliseconds instead of parking in `Z`. `Z` is only observable through
   * the `/proc` line the probe reads, so that line is served from a fake —
   * the same technique as `withFakeProc` in `process-liveness.test.ts`. The
   * platform is forced to Linux so the parser is exercised on every CI
   * runner rather than only the Linux one.
   *
   * `state` is field 3 of `/proc/<pid>/stat`; `killImpl`, when given,
   * replaces `process.kill` so the errno branches are reachable.
   */
  async function probeWithFakeProc(
    pid: number,
    state: string,
    killImpl?: () => never,
    procStart: string | null = null,
    tokenUnreadable = false,
    recordPidNs: number | null | undefined = undefined,
    localNsIno: number | null = 100,
  ) {
    const repoRoot = path.join(tmpDir, `repo-${state}-${pid}`);
    await fs.mkdir(repoRoot, { recursive: true });

    vi.resetModules();
    vi.doMock('node:fs', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:fs')>();
      const statPath = `/proc/${pid}/stat`;
      const bootIdPath = '/proc/sys/kernel/random/boot_id';
      // Fields 4..22, so the state token sits at field 3 right after the
      // parenthesised `comm`. The parser anchors on the last ')'.
      // prettier-ignore
      const fields = [
        '1', '2', '3', '4', '-1', '4194304', '100', '0', '200',
        '0', '10', '20', '30', '40', '20', '0', '1', '0', '1000',
      ];
      const statLine = `4242 (node) ${state} ${fields.join(' ')} 1000 2000 3000\n`;
      const readFileSync = ((p: unknown, ...rest: unknown[]) => {
        if (tokenUnreadable && String(p) === statPath) {
          throw Object.assign(new Error('permission denied'), {
            code: 'EACCES',
          });
        }
        if (String(p) === statPath) return statLine;
        if (String(p) === bootIdPath) return 'deadbeef\n';
        return (
          actual.readFileSync as (a: unknown, ...r: unknown[]) => unknown
        )(p, ...rest);
      }) as typeof actual.readFileSync;
      // readPidNamespaceId stats /proc/self/ns/pid; pin the local namespace so
      // the cross-namespace guard is deterministic on every CI platform.
      const statSync = ((p: unknown, ...rest: unknown[]) => {
        if (String(p) === '/proc/self/ns/pid') {
          if (localNsIno === null) {
            throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
          }
          return { ino: localNsIno };
        }
        return (actual.statSync as (a: unknown, ...r: unknown[]) => unknown)(
          p,
          ...rest,
        );
      }) as typeof actual.statSync;
      return { ...actual, readFileSync, statSync };
    });
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    if (killImpl) {
      vi.spyOn(process, 'kill').mockImplementation(killImpl);
    }
    onTestFinished(() => {
      vi.doUnmock('node:fs');
      vi.resetModules();
      vi.restoreAllMocks();
    });

    // The service must come from the same fresh module graph as the mocked
    // `node:fs`, and so must `Storage`: its runtime base dir is per-class
    // static state that the statically imported copy does not share.
    const { Storage: ScopedStorage } = await import('../config/storage.js');
    const service = await import('./worktreeSessionService.js');
    ScopedStorage.setRuntimeBaseDir(path.join(tmpDir, 'runtime'));
    onTestFinished(() => ScopedStorage.setRuntimeBaseDir(null));

    // The writer needs the same module graph for the same reason: the
    // statically imported copy stats the real `/proc/self/ns/pid`, so on a
    // Linux runner it would record the runner's own namespace while the mocked
    // reader sees `localNsIno`, making every record look foreign.
    const { writeRuntimeStatus: writeScopedRuntimeStatus } = await import(
      '../utils/runtimeStatus.js'
    );

    await writeScopedRuntimeStatus(
      new ScopedStorage(repoRoot).getRuntimeStatusPath('owner-session'),
      {
        sessionId: 'owner-session',
        workDir: repoRoot,
        pid,
        procStart,
        pidNs: recordPidNs,
      },
    );

    return {
      liveness: () =>
        service.getSessionRuntimeLiveness('owner-session', repoRoot),
      isActive: () => service.isSessionRuntimeActive('owner-session', repoRoot),
    };
  }

  it('reports a defunct (zombie) pid as inactive instead of active', async () => {
    // `process.kill(pid, 0)` succeeds for a zombie — the pid still occupies a
    // process-table slot — so the recorded pid has to be a live one for the
    // probe to reach the state check at all. This is the shape reported in
    // #14288: a 48-day-old `[node] <defunct>` child under a still-live parent
    // read back as a live session.
    const probe = await probeWithFakeProc(process.pid, 'Z');

    await expect(probe.liveness()).resolves.toBe('inactive');
    await expect(probe.isActive()).resolves.toBe(false);
  });

  it('still reports a running pid as active', async () => {
    // Guards the harness itself: the same fake `/proc`, one field different.
    const probe = await probeWithFakeProc(process.pid, 'S');

    await expect(probe.liveness()).resolves.toBe('active');
    await expect(probe.isActive()).resolves.toBe(true);
  });

  it('reports a recycled pid as inactive when proc_start differs', async () => {
    // Same boot prefix, different start ticks: a same-boot PID reuse. Using a
    // different boot here would let a ticks-only comparison pass too, so the
    // boot-id segment of the token must be pinned by a separate case below.
    const probe = await probeWithFakeProc(
      process.pid,
      'S',
      undefined,
      'deadbeef:9999',
    );

    await expect(probe.liveness()).resolves.toBe('inactive');
    await expect(probe.isActive()).resolves.toBe(false);
  });

  it('reports a cross-boot pid as inactive when the boot prefix differs', async () => {
    const probe = await probeWithFakeProc(
      process.pid,
      'S',
      undefined,
      'previous-boot:1000',
    );

    await expect(probe.liveness()).resolves.toBe('inactive');
    await expect(probe.isActive()).resolves.toBe(false);
  });

  it('still reports a running pid active when proc_start matches', async () => {
    const probe = await probeWithFakeProc(
      process.pid,
      'S',
      undefined,
      'deadbeef:1000',
    );

    await expect(probe.liveness()).resolves.toBe('active');
    await expect(probe.isActive()).resolves.toBe(true);
  });

  it('treats a record from a different PID namespace as unknown, not dead', async () => {
    // The recorded token would match if compared, but the record was written
    // in namespace 200 while the reader lives in 100: its PID names a different
    // process here, so the guard must short-circuit to the safe 'unknown'
    // (active) instead of judging the foreign session dead (#16128 review).
    const probe = await probeWithFakeProc(
      process.pid,
      'S',
      undefined,
      'deadbeef:1000',
      false,
      200,
      100,
    );

    await expect(probe.liveness()).resolves.toBe('unknown');
    await expect(probe.isActive()).resolves.toBe(true);
  });

  it('treats a namespaced record as unknown when the local namespace is unreadable', async () => {
    const probe = await probeWithFakeProc(
      process.pid,
      'S',
      undefined,
      'deadbeef:1000',
      false,
      200,
      null,
    );

    await expect(probe.liveness()).resolves.toBe('unknown');
    await expect(probe.isActive()).resolves.toBe(true);
  });

  it('still judges a same-namespace recycled pid as inactive', async () => {
    const probe = await probeWithFakeProc(
      process.pid,
      'S',
      undefined,
      'deadbeef:9999',
      false,
      100,
      100,
    );

    await expect(probe.liveness()).resolves.toBe('inactive');
    await expect(probe.isActive()).resolves.toBe(false);
  });

  it('falls back to proc_start for a legacy record without pid_ns', async () => {
    const probe = await probeWithFakeProc(
      process.pid,
      'S',
      undefined,
      'deadbeef:9999',
      false,
      null,
      100,
    );

    await expect(probe.liveness()).resolves.toBe('inactive');
    await expect(probe.isActive()).resolves.toBe(false);
  });

  it('degrades to plain liveness when the identity token is unreadable', async () => {
    // A record written with a real token can be read back where `/proc` is no
    // longer readable (hidepid=2, EIO). Only a readable mismatch proves reuse,
    // so this must stay active instead of declaring a live session dead.
    const probe = await probeWithFakeProc(
      process.pid,
      'S',
      undefined,
      'deadbeef:1000',
      true,
    );

    await expect(probe.liveness()).resolves.toBe('active');
    await expect(probe.isActive()).resolves.toBe(true);
  });

  it('reports a defunct pid owned by another user as inactive', async () => {
    // The kernel permission-checks signal 0 regardless of the target's state,
    // so a cross-user zombie reaches the EPERM branch too.
    const probe = await probeWithFakeProc(2147483647, 'Z', () => {
      throw Object.assign(new Error('operation not permitted'), {
        code: 'EPERM',
      });
    });

    await expect(probe.liveness()).resolves.toBe('inactive');
  });

  it('keeps an unexpected errno unknown rather than reporting the session dead', async () => {
    // `unknown` must not collapse into `dead`. That is the direction which
    // declares a live session inactive, so the tri-state answer has to
    // survive the zombie check.
    const probe = await probeWithFakeProc(2147483647, 'S', () => {
      throw Object.assign(new Error('input/output error'), { code: 'EIO' });
    });

    await expect(probe.liveness()).resolves.toBe('unknown');
    await expect(probe.isActive()).resolves.toBe(true);
  });

  it('does not trust repo-contained dead runtime status as proof of inactivity', async () => {
    const repoRoot = path.join(tmpDir, 'repo');
    const fakeRuntimeBase = path.join(repoRoot, 'src');
    await fs.mkdir(fakeRuntimeBase, { recursive: true });
    Storage.setRuntimeBaseDir(path.join(tmpDir, 'external-runtime'));
    await writeRuntimeStatus(
      path.join(
        fakeRuntimeBase,
        'projects',
        'fake-project',
        'chats',
        'owner-session.runtime.json',
      ),
      {
        sessionId: 'owner-session',
        workDir: repoRoot,
        pid: 2147483647,
      },
    );

    await expect(
      isSessionRuntimeActive('owner-session', repoRoot),
    ).resolves.toBe(true);
  });
});

describe('restoreWorktreeContext', () => {
  /** `sample` relocated under `<tmpDir>/<cwdName>/.qwen/worktrees/`, with its worktree dir created. */
  async function liveSession(
    cwdName: string,
    extra: Partial<WorktreeSession> = {},
  ): Promise<WorktreeSession> {
    const originalCwd = path.join(tmpDir, cwdName);
    const worktreePath = path.join(
      originalCwd,
      '.qwen',
      'worktrees',
      'my-feature',
    );
    await fs.mkdir(worktreePath, { recursive: true });
    return { ...sample, originalCwd, worktreePath, ...extra };
  }

  async function restoreWithWarnings() {
    const warnings: unknown[] = [];
    const result = await restoreWorktreeContext(filePath, (e) =>
      warnings.push(e),
    );
    return { result, warnings };
  }

  it('returns nulls when no sidecar exists', async () => {
    const result = await restoreWorktreeContext(filePath);
    expect(result.session).toBeNull();
    expect(result.contextMessage).toBeNull();
  });

  it('returns context message + session when worktree dir is alive', async () => {
    // Build a sidecar where worktreePath sits under the structural
    // invariant `<originalCwd>/.qwen/worktrees/<slug>` enforced by
    // restoreWorktreeContext (Phase C review #3256839787).
    const live = await liveSession('repo');
    await writeWorktreeSession(filePath, live);
    await fs.writeFile(
      path.join(live.worktreePath, '.qwen-session'),
      'session-owner',
      'utf8',
    );
    const result = await restoreWorktreeContext(
      filePath,
      undefined,
      'session-owner',
    );

    expect(result.session).toEqual(live);
    expect(result.contextMessage).toContain(`"${live.slug}"`);
    expect(result.contextMessage).toContain(live.worktreePath);
    expect(result.contextMessage).toContain(live.worktreeBranch);
    // Sidecar should remain on disk so subsequent reads still see it.
    expect(await readWorktreeSession(filePath)).toEqual(live);
  });

  it('names detached HEAD in the context message when the branch is empty', async () => {
    const live = await liveSession('repo-detached', { worktreeBranch: '' });
    await writeWorktreeSession(filePath, live);
    await fs.writeFile(
      path.join(live.worktreePath, '.qwen-session'),
      'session-owner',
      'utf8',
    );
    const result = await restoreWorktreeContext(
      filePath,
      undefined,
      'session-owner',
    );

    expect(result.session).toEqual(live);
    expect(result.contextMessage).toContain('(detached HEAD)');
    expect(result.contextMessage).not.toContain('(branch:');
  });

  it('restores a sidecar caught in the link-then-unlink publish window', async () => {
    // createWorktreeSession publishes by hard-linking the staged inode onto
    // the sidecar path and only then unlinking the staged name, so a crash
    // (or a concurrent reader) can observe nlink === 2. That state carries
    // complete, fsync'd content — it must restore, not be deleted as stale.
    const liveCwd = path.join(tmpDir, 'repo-inflight');
    const liveWorktree = path.join(liveCwd, '.qwen', 'worktrees', 'inflight');
    await fs.mkdir(liveWorktree, { recursive: true });
    const live: WorktreeSession = {
      ...sample,
      slug: 'inflight',
      originalCwd: liveCwd,
      worktreePath: liveWorktree,
    };
    await createWorktreeSession(filePath, live);
    await fs.writeFile(
      path.join(live.worktreePath, '.qwen-session'),
      'session-owner',
      'utf8',
    );
    const inflight = `${filePath}.inflight`;
    await fs.link(filePath, inflight);
    try {
      const result = await restoreWorktreeContext(
        filePath,
        undefined,
        'session-owner',
      );

      expect(result.session).toEqual(live);
      expect(await readWorktreeSession(filePath)).toEqual(live);
    } finally {
      await fs.unlink(inflight);
    }
  });

  it('preserves a sidecar whose identity keeps changing across reads', async () => {
    // A concurrent atomic rewrite makes every read observe an identity swap.
    // That is not corruption: the sidecar on disk holds a complete document,
    // so restore must refuse inconclusively and leave it for the next resume
    // instead of deleting it as stale.
    const liveCwd = path.join(tmpDir, 'repo-unstable');
    const liveWorktree = path.join(liveCwd, '.qwen', 'worktrees', 'unstable');
    await fs.mkdir(liveWorktree, { recursive: true });
    const live: WorktreeSession = {
      ...sample,
      slug: 'unstable',
      originalCwd: liveCwd,
      worktreePath: liveWorktree,
    };
    await writeWorktreeSession(filePath, live);

    const probe = await fs.open(filePath, 'r');
    const prototype = Object.getPrototypeOf(probe) as typeof probe;
    const originalStat = prototype.stat;
    await probe.close();
    const statSpy = vi
      .spyOn(prototype, 'stat')
      .mockImplementation(async function (this: typeof probe) {
        const stats = await originalStat.call(this);
        return Object.assign(stats, { ino: stats.ino === 1 ? 2 : 1 });
      });

    const onWarn = vi.fn();
    let result: Awaited<ReturnType<typeof restoreWorktreeContext>>;
    try {
      result = await restoreWorktreeContext(filePath, onWarn);
    } finally {
      statSpy.mockRestore();
    }

    expect(result!).toEqual({ contextMessage: null, session: null });
    expect(onWarn).toHaveBeenCalledWith(
      expect.any(WorktreeSessionReadInconclusiveError),
    );
    expect(await readWorktreeSession(filePath)).toEqual(live);
  });

  it('restores when the marker sits at nlink 2 in the publish window', async () => {
    // createWorktreeSessionMarkerExclusive publishes by linking the staged
    // sibling onto the marker path and only then unlinking the sibling, so
    // a crash leaves the marker at nlink 2 with complete, fsync'd content
    // naming the owner. The strict reader reports that residue as invalid;
    // the resume path must read it leniently or the legitimate owner loses
    // its worktree binding on every --resume.
    const liveCwd = path.join(tmpDir, 'repo-residue');
    const liveWorktree = path.join(liveCwd, '.qwen', 'worktrees', 'residue');
    await fs.mkdir(liveWorktree, { recursive: true });
    const live: WorktreeSession = {
      ...sample,
      slug: 'residue',
      originalCwd: liveCwd,
      worktreePath: liveWorktree,
    };
    await writeWorktreeSession(filePath, live);
    const markerPath = path.join(live.worktreePath, '.qwen-session');
    const stagedPath = `${markerPath}.deadbeef.tmp`;
    await fs.writeFile(stagedPath, 'session-owner', 'utf8');
    await fs.link(stagedPath, markerPath);

    const onWarn = vi.fn();
    const result = await restoreWorktreeContext(
      filePath,
      onWarn,
      'session-owner',
    );

    expect(result.session).toEqual(live);
    expect(result.contextMessage).toContain(live.worktreePath);
    expect(onWarn).not.toHaveBeenCalled();
    expect(await readWorktreeSession(filePath)).toEqual(live);
  });

  it('rejects and preserves a sidecar when the marker has another owner', async () => {
    const liveCwd = path.join(tmpDir, 'repo');
    const liveWorktree = path.join(liveCwd, '.qwen', 'worktrees', 'reowned');
    await fs.mkdir(liveWorktree, { recursive: true });
    const live: WorktreeSession = {
      ...sample,
      slug: 'reowned',
      originalCwd: liveCwd,
      worktreePath: liveWorktree,
    };
    await writeWorktreeSession(filePath, live);
    await fs.writeFile(
      path.join(live.worktreePath, '.qwen-session'),
      'new-owner',
      'utf8',
    );

    const onWarn = vi.fn();
    const result = await restoreWorktreeContext(filePath, onWarn, 'old-owner');

    expect(result).toEqual({ contextMessage: null, session: null });
    expect(await readWorktreeSession(filePath)).toEqual(live);
    // A present marker naming another session must refuse — and through
    // the typed error, so entry points surface the lost binding as a
    // user-visible warning instead of a debug log line.
    expect(onWarn).toHaveBeenCalledWith(
      expect.any(WorktreeRestoreRefusedError),
    );
  });

  it('heals a missing marker and restores the binding', async () => {
    // A missing marker is a tolerated state (pre-guard worktree,
    // `git clean -xdf`, a failed publish), and exit_worktree's removal
    // guard treats it as "owner unknown — allow". Refusing the restore
    // would lock the legitimate owner out of its own worktree while the
    // sidecar keeps advertising the binding; instead the sidecar has
    // already passed the containment check, so the marker is re-created
    // for the resuming session and the restore proceeds.
    const liveCwd = path.join(tmpDir, 'repo-missing');
    const liveWorktree = path.join(liveCwd, '.qwen', 'worktrees', 'missing');
    await fs.mkdir(liveWorktree, { recursive: true });
    const live: WorktreeSession = {
      ...sample,
      slug: 'missing',
      originalCwd: liveCwd,
      worktreePath: liveWorktree,
    };
    await writeWorktreeSession(filePath, live);

    const onWarn = vi.fn();
    const result = await restoreWorktreeContext(
      filePath,
      onWarn,
      'session-owner',
    );

    expect(result.session).toEqual(live);
    expect(result.contextMessage).toContain(`"${live.slug}"`);
    expect(result.contextMessage).toContain(live.worktreePath);
    expect(onWarn).not.toHaveBeenCalled();
    // The healed marker re-binds the worktree to the resuming session.
    expect(await readWorktreeSessionMarker(liveWorktree)).toBe('session-owner');
    expect(await readWorktreeSession(filePath)).toEqual(live);
  });

  it('rejects and preserves a sidecar when the marker is invalid', async () => {
    const liveCwd = path.join(tmpDir, 'repo-invalid');
    const liveWorktree = path.join(liveCwd, '.qwen', 'worktrees', 'invalid');
    await fs.mkdir(liveWorktree, { recursive: true });
    const live: WorktreeSession = {
      ...sample,
      slug: 'invalid',
      originalCwd: liveCwd,
      worktreePath: liveWorktree,
    };
    await writeWorktreeSession(filePath, live);
    await fs.mkdir(path.join(live.worktreePath, '.qwen-session'));

    const result = await restoreWorktreeContext(
      filePath,
      undefined,
      'session-owner',
    );

    expect(result).toEqual({ contextMessage: null, session: null });
    expect(await readWorktreeSession(filePath)).toEqual(live);
  });

  it('refuses to restore a live worktree whose sidecar names a replacement session', async () => {
    // A worktree reset moves ownership of the checkout to the replacement
    // session but leaves the superseded sidecar (and transcript) on disk.
    // Resuming the old id must not inject the "continue using this path"
    // notice — that would put a second live writer in the replacement's
    // worktree.
    const superseded = await liveSession('superseded-repo', {
      supersededBy: 'session-replacement',
    });
    await writeWorktreeSession(filePath, superseded);

    const { result, warnings } = await restoreWithWarnings();

    expect(result.session).toBeNull();
    expect(result.contextMessage).toBeNull();
    // Unlike the stale cases, the sidecar survives: its supersede link is the
    // daemon reset route's redirect and interrupted-transfer evidence.
    expect(await readWorktreeSession(filePath)).toEqual(superseded);
    expect(warnings).toHaveLength(1);
  });

  it('restores context when .qwen/worktrees is a symlink and sidecar stores its realpath', async () => {
    const repoDir = path.join(tmpDir, 'repo-symlink');
    const externalWorktrees = path.join(tmpDir, 'external-wt-store');
    await fs.mkdir(path.join(repoDir, '.qwen'), { recursive: true });
    await fs.mkdir(externalWorktrees, { recursive: true });
    await fs.symlink(
      externalWorktrees,
      path.join(repoDir, '.qwen', 'worktrees'),
    );
    const realWorktreePath = path.join(externalWorktrees, 'my-feature');
    await fs.mkdir(realWorktreePath, { recursive: true });
    await fs.writeFile(
      path.join(realWorktreePath, '.qwen-session'),
      'session-owner',
      'utf8',
    );
    const live: WorktreeSession = {
      ...sample,
      originalCwd: repoDir,
      worktreePath: realWorktreePath,
    };
    await writeWorktreeSession(filePath, live);

    const { result, warnings } = await restoreWithWarnings();
    expect(result.session).toEqual(live);
    expect(result.contextMessage).toContain(`"${live.slug}"`);
    expect(warnings).toEqual([]);
    expect(await readWorktreeSession(filePath)).toEqual(live);
  });

  it('rejects and clears a sidecar whose worktreePath leaf is a symlink escaping outside the managed subtree', async () => {
    const repoDir = path.join(tmpDir, 'repo-leaf-escape');
    const outsideDir = path.join(tmpDir, 'outside-secret-dir');
    await fs.mkdir(path.join(repoDir, '.qwen', 'worktrees'), {
      recursive: true,
    });
    await fs.mkdir(outsideDir, { recursive: true });
    const symlinkLeaf = path.join(repoDir, '.qwen', 'worktrees', 'my-feature');
    await fs.symlink(outsideDir, symlinkLeaf);
    await writeWorktreeSession(filePath, {
      ...sample,
      originalCwd: repoDir,
      worktreePath: symlinkLeaf,
    });

    const warnings: unknown[] = [];
    const result = await restoreWorktreeContext(
      filePath,
      (e) => warnings.push(e),
      'session-owner',
    );
    expect(result.session).toBeNull();
    expect(result.contextMessage).toBeNull();
    expect(warnings.length).toBeGreaterThan(0);
    expect(await readWorktreeSession(filePath)).toBeNull();
    await expect(
      fs.lstat(path.join(outsideDir, '.qwen-session')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects and clears a sidecar with a relative originalCwd', async () => {
    await writeWorktreeSession(filePath, {
      ...sample,
      originalCwd: '.',
      worktreePath: path.resolve('.', '.qwen', 'worktrees', 'my-feature'),
    });

    const { result, warnings } = await restoreWithWarnings();
    expect(result.session).toBeNull();
    expect(result.contextMessage).toBeNull();
    expect(warnings.length).toBeGreaterThan(0);
    expect(await readWorktreeSession(filePath)).toBeNull();
  });

  it('rejects and clears a sidecar using <symlink>/.. traversal inside worktreePath', async () => {
    const repoDir = path.join(tmpDir, 'repo-dotdot-escape');
    const outsideRoot = path.join(tmpDir, 'outside-victim');
    const outsideSub = path.join(outsideRoot, 'sub');
    const outsideTarget = path.join(outsideRoot, 'target');
    await fs.mkdir(path.join(repoDir, '.qwen', 'worktrees', 'target'), {
      recursive: true,
    });
    await fs.mkdir(outsideSub, { recursive: true });
    await fs.mkdir(outsideTarget, { recursive: true });
    await fs.symlink(
      outsideSub,
      path.join(repoDir, '.qwen', 'worktrees', 'link'),
    );
    const traversalPath = `${path.join(repoDir, '.qwen', 'worktrees', 'link')}/../target`;
    await writeWorktreeSession(filePath, {
      ...sample,
      originalCwd: repoDir,
      worktreePath: traversalPath,
    });

    const warnings: unknown[] = [];
    const result = await restoreWorktreeContext(
      filePath,
      (e) => warnings.push(e),
      'session-owner',
    );
    expect(result.session).toBeNull();
    expect(result.contextMessage).toBeNull();
    expect(warnings.length).toBeGreaterThan(0);
    expect(await readWorktreeSession(filePath)).toBeNull();
    await expect(
      fs.lstat(path.join(outsideTarget, '.qwen-session')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects and clears a sidecar whose worktreePath escapes the managed subtree', async () => {
    // A tampered sidecar pointing at /tmp itself (a real dir) but not
    // under `<originalCwd>/.qwen/worktrees/` must be treated as
    // untrusted, regardless of fs.stat success.
    const escape: WorktreeSession = {
      ...sample,
      originalCwd: tmpDir,
      worktreePath: tmpDir, // outside .qwen/worktrees/
    };
    await writeWorktreeSession(filePath, escape);

    const { result, warnings } = await restoreWithWarnings();
    expect(result.session).toBeNull();
    expect(result.contextMessage).toBeNull();
    // Sidecar should have been cleared.
    expect(await readWorktreeSession(filePath)).toBeNull();
    expect(warnings.length).toBeGreaterThan(0);
  });

  it('rejects and clears a sidecar that names the managed root itself', async () => {
    const managedRoot = path.join(tmpDir, '.qwen', 'worktrees');
    await fs.mkdir(managedRoot, { recursive: true });
    await writeWorktreeSession(filePath, {
      ...sample,
      originalCwd: tmpDir,
      worktreePath: managedRoot,
    });

    const { result, warnings } = await restoreWithWarnings();

    expect(result.session).toBeNull();
    expect(result.contextMessage).toBeNull();
    expect(await readWorktreeSession(filePath)).toBeNull();
    expect(warnings).toHaveLength(1);
  });

  it('cleans up stale sidecar when worktree dir is gone', async () => {
    // sample.worktreePath points at /repo/.qwen/... which does not exist.
    await writeWorktreeSession(filePath, sample);
    expect(await readWorktreeSession(filePath)).toEqual(sample);

    const result = await restoreWorktreeContext(filePath);
    expect(result.session).toBeNull();
    expect(result.contextMessage).toBeNull();
    // Sidecar should be deleted.
    expect(await readWorktreeSession(filePath)).toBeNull();
  });

  it.each([false, true])(
    'preserves a retained snapshot binding when its directory is present: %s',
    async (directoryPresent) => {
      const worktreePath = path.join(tmpDir, '.qwen', 'worktrees', 'removed');
      if (directoryPresent) {
        await fs.mkdir(worktreePath, { recursive: true });
        await fs.writeFile(
          path.join(worktreePath, '.qwen-session'),
          'session-1',
        );
      }
      const session: WorktreeSession = {
        ...sample,
        originalCwd: tmpDir,
        worktreePath,
        worktreeRemoved: {
          archiveKey: 'session.1.1.worktree-snapshot.tar.gz',
        },
      };
      await writeWorktreeSession(filePath, session);

      const warnings: unknown[] = [];
      const result = await restoreWorktreeContext(
        filePath,
        (error) => warnings.push(error),
        'session-1',
      );
      expect(result).toEqual({ contextMessage: null, session: null });
      expect(warnings[0]).toBeInstanceOf(WorktreeRestoreRefusedError);
      expect((warnings[0] as Error).message).toContain(
        'retained-removal binding',
      );
      await expect(strictRead()).resolves.toEqual({
        state: 'valid',
        session,
      });
    },
  );

  it('treats a regular file at worktreePath as not-a-worktree', async () => {
    const filePathTarget = path.join(tmpDir, 'pretend-worktree');
    await fs.writeFile(filePathTarget, 'not a dir', 'utf-8');
    const bogus: WorktreeSession = { ...sample, worktreePath: filePathTarget };
    await writeWorktreeSession(filePath, bogus);

    const result = await restoreWorktreeContext(filePath);
    expect(result.session).toBeNull();
    expect(await readWorktreeSession(filePath)).toBeNull();
  });

  it('cleans up malformed sidecar so subsequent --resume calls do not keep hitting it', async () => {
    // Reviewer #4174 finding 3252368651: a malformed sidecar used to be
    // returned as null without cleanup, so every --resume hit the same
    // parse error indefinitely. The clear should be best-effort and
    // not surface a warning for the benign null-return case.
    await writeRaw('not valid json {');
    expect(
      await fs
        .stat(filePath)
        .then((s) => s.isFile())
        .catch(() => false),
    ).toBe(true);

    const result = await restoreWorktreeContext(filePath);
    expect(result.session).toBeNull();
    expect(result.contextMessage).toBeNull();
    expect(await exists()).toBe(false);
  });

  it('cleans up sidecar with valid JSON but missing required fields', async () => {
    // Partial write or schema drift — same recovery as malformed JSON.
    await writeJson({ slug: 'incomplete' });
    const result = await restoreWorktreeContext(filePath);
    expect(result.session).toBeNull();
    expect(await exists()).toBe(false);
  });
});
