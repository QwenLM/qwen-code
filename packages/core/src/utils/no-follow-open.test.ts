/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import type { BigIntStats, Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { promises as fsPromises } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  isSameFileIdentity,
  isUnverifiableIdentityError,
  openNoFollow,
  openNoFollowWithParentIdentity,
  openNoFollowWrite,
  openSyncNoFollow,
  openSyncNoFollowWrite,
  readRangeAsync,
  UNVERIFIABLE_IDENTITY_CODE,
} from './no-follow-open.js';

let tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'no-follow-open-'));
  tmpDirs.push(dir);
  return dir;
}

/** Writes `content` to data.txt in a fresh temp dir; returns its path. */
function writeTempFile(content: string): string {
  const filePath = join(makeTempDir(), 'data.txt');
  writeFileSync(filePath, content);
  return filePath;
}

/** Plants link.txt -> target.txt ('secret'); returns the link path. */
function plantSymlink(): string {
  const dir = makeTempDir();
  const targetPath = join(dir, 'target.txt');
  const linkPath = join(dir, 'link.txt');
  writeFileSync(targetPath, 'secret');
  symlinkSync(targetPath, linkPath);
  return linkPath;
}

async function readAndClose(handle: FileHandle): Promise<string> {
  try {
    const buffer = Buffer.alloc(16);
    const { bytesRead } = await handle.read(buffer, 0, 16, 0);
    return buffer.toString('utf8', 0, bytesRead);
  } finally {
    await handle.close();
  }
}

function readSyncAndClose(fd: number): string {
  try {
    // readFileSync(fd) reads from offset 0 without closing the fd, so it
    // proves the fd is a live read descriptor for the right file.
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

const expectThrowsCode = (open: () => unknown, code: string) =>
  expect(open).toThrow(expect.objectContaining({ code }));

const rejectionCode = async (promise: Promise<unknown>) =>
  ((await promise.catch((e) => e)) as NodeJS.ErrnoException).code;

function thrownBy(open: () => unknown): NodeJS.ErrnoException | undefined {
  try {
    open();
    return undefined;
  } catch (e) {
    return e as NodeJS.ErrnoException;
  }
}

afterEach(() => {
  for (const dir of tmpDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  tmpDirs = [];
  vi.restoreAllMocks();
});

// Symlink creation needs developer mode on Windows; skip there like the
// other symlink planting tests in this repo.
const itNoSymlink = process.platform === 'win32' ? it.skip : it;

// Copy a Stats object with identity fields patched, keeping the prototype
// so isSymbolicLink()/isFile() keep working on the perturbed result.
function perturbedStats<T extends BigIntStats | Stats>(
  stats: T,
  patch: Partial<Pick<T, 'dev' | 'ino'>>,
): T {
  return Object.assign(
    Object.create(Object.getPrototypeOf(stats)),
    stats,
    patch,
  );
}

function differentIdentity<T extends bigint | number>(value: T): T {
  return (
    typeof value === 'bigint' ? (value === 1n ? 2n : 1n) : value === 1 ? 2 : 1
  ) as T;
}

type FsOverrides = (
  actual: typeof import('node:fs'),
) => Record<string, unknown>;

// Install a node:fs mock with O_NOFOLLOW removed so the module under test
// takes the lstat/open/fstat fallback path. The `default` member is
// LOAD-BEARING: no-follow-open.ts binds node:fs through a DEFAULT import,
// so a mock without it hands the helper the real O_NOFOLLOW and the
// fallback tests would silently pass on the native branch.
function mockNoFollowFs(build: FsOverrides = () => ({})): void {
  vi.resetModules();
  vi.doMock('node:fs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:fs')>();
    const modified = {
      ...actual,
      ...build(actual),
      constants: { ...actual.constants, O_NOFOLLOW: undefined },
    };
    return { ...modified, default: modified };
  });
}

describe('openNoFollow (native O_NOFOLLOW available)', () => {
  it('opens a regular file for reading', async () => {
    const filePath = writeTempFile('payload');
    expect(await readAndClose(await openNoFollow(filePath))).toBe('payload');
  });

  it('opens a regular file synchronously', () => {
    const filePath = writeTempFile('sync-payload');
    expect(readSyncAndClose(openSyncNoFollow(filePath))).toBe('sync-payload');
  });

  itNoSymlink('refuses a symlinked path (async)', async () => {
    const error = await openNoFollow(plantSymlink()).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as NodeJS.ErrnoException).code).toBe('ELOOP');
  });

  itNoSymlink('refuses a symlinked path (sync)', () => {
    const linkPath = plantSymlink();
    expectThrowsCode(() => openSyncNoFollow(linkPath), 'ELOOP');
  });

  it('propagates ENOENT for missing paths', async () => {
    const dir = makeTempDir();
    expect(await rejectionCode(openNoFollow(join(dir, 'missing.txt')))).toBe(
      'ENOENT',
    );
    expectThrowsCode(
      () => openSyncNoFollow(join(dir, 'missing.txt')),
      'ENOENT',
    );
  });
});

describe('openNoFollow without O_NOFOLLOW (Windows flag set)', () => {
  async function importWithoutNoFollow(build?: FsOverrides) {
    mockNoFollowFs(build);
    const mockedFs = await import('node:fs');
    const { openNoFollow: openFallback, openSyncNoFollow: openSyncFallback } =
      await import('./no-follow-open.js');
    return { mockedFs, openFallback, openSyncFallback };
  }

  afterEach(() => {
    vi.doUnmock('node:fs');
    vi.resetModules();
  });

  it('opens a regular file through the lstat/open/fstat fallback', async () => {
    const filePath = writeTempFile('fallback-payload');
    const { openFallback } = await importWithoutNoFollow();
    expect(await readAndClose(await openFallback(filePath))).toBe(
      'fallback-payload',
    );
  });

  itNoSymlink('refuses a symlinked path via the pre-open lstat', async () => {
    const linkPath = plantSymlink();
    const { openFallback, openSyncFallback } = await importWithoutNoFollow();
    expect(await rejectionCode(openFallback(linkPath))).toBe('ELOOP');
    expectThrowsCode(() => openSyncFallback(linkPath), 'ELOOP');
  });

  it('refuses when the file identity changes between lstat and open', async () => {
    // Simulates the TOCTOU race the fallback exists for: the path passes
    // the lstat check, then gets swapped before the identity re-check on
    // the opened fd. A real race is impractical to schedule in a unit
    // test, so the re-check is fed a mismatched identity directly through
    // the fs mock (the async FileHandle.stat() path bypasses fs.fstatSync
    // and cannot be intercepted this way; the identity predicate is shared
    // between the two variants).
    const filePath = writeTempFile('payload');
    const closeSpy = vi.fn();
    const { openSyncFallback } = await importWithoutNoFollow((actual) => ({
      fstatSync: ((fd: number) => {
        const stats = actual.fstatSync(fd);
        return perturbedStats(stats, { ino: differentIdentity(stats.ino) });
      }) as typeof actual.fstatSync,
      // Pin the rejection-path fd close: without it every sync fallback
      // refusal leaks the raw fd it opened for the identity re-check.
      closeSync: ((fd: number) => {
        closeSpy();
        return actual.closeSync(fd);
      }) as typeof actual.closeSync,
    }));

    expectThrowsCode(() => openSyncFallback(filePath), 'ELOOP');
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('treats dev 0 as unavailable, not as a device mismatch', async () => {
    // Windows path-based lstat reports dev 0 while fstat on the opened
    // handle reports the volume serial (#21828). The verifiable inode is
    // still the identity proof; conflicting non-zero devices and inode
    // mismatches remain refusals, and inode 0 never verifies.
    expect(isSameFileIdentity({ dev: 0n, ino: 7n }, { dev: 9n, ino: 7n })).toBe(
      true,
    );
    expect(isSameFileIdentity({ dev: 9n, ino: 7n }, { dev: 0n, ino: 7n })).toBe(
      true,
    );
    expect(
      isSameFileIdentity({ dev: 8n, ino: 7n }, { dev: 9n, ino: 7n }, 'linux'),
    ).toBe(false);
    // ReFS shape: path lstat reports a small non-zero dev (1794 observed
    // on Windows Server 2025) that never equals the handle's volume
    // serial, so on win32 dev cannot contradict an exact inode match —
    // but an inode mismatch still refuses there.
    expect(
      isSameFileIdentity(
        { dev: 1794n, ino: 7n },
        { dev: 305419896n, ino: 7n },
        'win32',
      ),
    ).toBe(true);
    expect(
      isSameFileIdentity(
        { dev: 1794n, ino: 7n },
        { dev: 305419896n, ino: 8n },
        'win32',
      ),
    ).toBe(false);
    expect(isSameFileIdentity({ dev: 0n, ino: 7n }, { dev: 9n, ino: 8n })).toBe(
      false,
    );
    expect(isSameFileIdentity({ dev: 0n, ino: 0n }, { dev: 9n, ino: 0n })).toBe(
      false,
    );

    const filePath = writeTempFile('windows-dev-zero');
    const { openFallback, openSyncFallback } = await importWithoutNoFollow(
      (actual) => ({
        lstatSync: ((p: string) =>
          perturbedStats(actual.lstatSync(p, { bigint: true }), {
            dev: 0n,
          })) as typeof actual.lstatSync,
        promises: {
          ...actual.promises,
          lstat: (async (p: string) =>
            perturbedStats(await actual.promises.lstat(p, { bigint: true }), {
              dev: 0n,
            })) as typeof actual.promises.lstat,
        },
      }),
    );
    expect(readSyncAndClose(openSyncFallback(filePath))).toBe(
      'windows-dev-zero',
    );
    expect(await readAndClose(await openFallback(filePath))).toBe(
      'windows-dev-zero',
    );
  });

  it.skipIf(process.platform === 'win32')(
    'refuses when the device identity changes between lstat and open',
    async () => {
      // dev half of the dev/ino identity re-check: inode numbers are unique
      // only per-device, so a path swapped to a DIFFERENT device carrying a
      // colliding inode (attacker-controlled second mount, bind mount) must
      // still be refused. Mirrors the ino-mismatch variant with dev + 1.
      // POSIX only: on Windows path/handle dev values are incomparable
      // (0 on NTFS, 1794 on ReFS, volume serial from the handle), so the
      // exact inode is the identity proof there.
      const filePath = writeTempFile('payload');
      // Pin BOTH sides to fixed non-zero devices: on Windows the real
      // path-based lstat reports dev 0, which the predicate treats as
      // unavailable, so mocking only fstat would accept instead of refuse.
      const { openSyncFallback } = await importWithoutNoFollow((actual) => ({
        lstatSync: ((...args: Parameters<typeof actual.lstatSync>) =>
          perturbedStats(actual.lstatSync(args[0], { bigint: true }), {
            dev: 8n,
          })) as typeof actual.lstatSync,
        fstatSync: ((fd: number) =>
          perturbedStats(actual.fstatSync(fd, { bigint: true }), {
            dev: 9n,
          })) as typeof actual.fstatSync,
      }));

      expectThrowsCode(() => openSyncFallback(filePath), 'ELOOP');
    },
  );

  it('refuses an identity that differs only above 2^53 (NTFS file index)', async () => {
    // NTFS reports a 64-bit file index that Node rounds at the JS number
    // boundary, so these ids are distinct as bigints yet the SAME double. A
    // number-backed comparison waves the swap through; `{ bigint: true }` at
    // the stat call sites is the only thing keeping the re-check exact on
    // such a volume, and only this case observes it (Linux and macOS inodes
    // are small, so every other test passes with it removed).
    //
    // The offsets sit above 2^60, where double spacing is 256: both round to
    // 2^60. 2^53+1 and 2^53+2 would NOT collapse (spacing there is 2).
    //
    // The mock mirrors Node: a BigIntStats with the exact id for the bigint
    // call, a Stats with the rounded one otherwise. ELOOP (not EUNVERIFIABLE)
    // pins the mismatch branch: core's hasVerifiableInode is
    // `Number(ino) !== 0`, so this id is still verifiable and compared.
    const filePath = writeTempFile('payload');

    const PRE_OPEN_INO = 2n ** 60n + 1n;
    const SWAPPED_INO = 2n ** 60n + 2n;
    // Fixture guard: without it, editing the constants could silently turn
    // the case into a no-op (they must collapse as doubles, not as bigints).
    expect(PRE_OPEN_INO).not.toBe(SWAPPED_INO);
    expect(Number(PRE_OPEN_INO)).toBe(Number(SWAPPED_INO));

    const wantsBigint = (opts: unknown): boolean =>
      typeof opts === 'object' &&
      opts !== null &&
      (opts as { bigint?: boolean }).bigint === true;

    const { openSyncFallback } = await importWithoutNoFollow((actual) => ({
      lstatSync: ((...args: Parameters<typeof actual.lstatSync>) => {
        if (wantsBigint(args[1])) {
          return perturbedStats(actual.lstatSync(args[0], { bigint: true }), {
            ino: PRE_OPEN_INO,
          });
        }
        return perturbedStats(actual.lstatSync(args[0]), {
          ino: Number(PRE_OPEN_INO),
        });
      }) as typeof actual.lstatSync,
      fstatSync: ((...args: Parameters<typeof actual.fstatSync>) => {
        if (wantsBigint(args[1])) {
          return perturbedStats(actual.fstatSync(args[0], { bigint: true }), {
            ino: SWAPPED_INO,
          });
        }
        return perturbedStats(actual.fstatSync(args[0]), {
          ino: Number(SWAPPED_INO),
        });
      }) as typeof actual.fstatSync,
    }));

    expectThrowsCode(() => openSyncFallback(filePath), 'ELOOP');
  });

  it('refuses when the file identity changes between lstat and open (async)', async () => {
    // Async counterpart of the sync identity-change test. The opened
    // FileHandle's stat() cannot be intercepted through fs mocks, so the
    // pre-open lstat is doctored instead (same prototype trick, ino + 1).
    // This pins openNoFollow's try/assertSameIdentity/catch-and-close block:
    // the symlink tests all reject earlier at isSymbolicLink(), so deleting
    // that block keeps them green while leaking the rejection-path handle.
    const filePath = writeTempFile('payload');
    let closeSpy: ReturnType<typeof vi.spyOn> | undefined;
    const { openFallback } = await importWithoutNoFollow((actual) => ({
      promises: {
        ...actual.promises,
        lstat: (async (p: string) => {
          const stats = await actual.promises.lstat(p);
          return perturbedStats(stats, { ino: differentIdentity(stats.ino) });
        }) as typeof actual.promises.lstat,
        open: (async (...args: Parameters<typeof actual.promises.open>) => {
          const handle = await actual.promises.open(...args);
          closeSpy = vi.spyOn(handle, 'close');
          return handle;
        }) as typeof actual.promises.open,
      },
    }));

    expect(await rejectionCode(openFallback(filePath))).toBe('ELOOP');
    expect(closeSpy).toBeDefined();
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  // The identity re-check must compare the opened fd against the PRE-OPEN
  // lstat snapshot. These tests perturb every lstat AFTER the first call,
  // so an implementation re-basing the comparison on a fresh post-open
  // lstat would see the perturbed stats, mismatch the fd, and throw ELOOP;
  // the correct single-lstat implementation opens and reads the payload.
  function perturbedSnapshotFs(): FsOverrides {
    let lstatCalls = 0;
    return (actual) => {
      const snapshotStats = <T extends BigIntStats | Stats>(stats: T): T => {
        lstatCalls += 1;
        return lstatCalls === 1
          ? stats
          : perturbedStats(stats, { ino: differentIdentity(stats.ino) });
      };
      return {
        lstatSync: ((...args: Parameters<typeof actual.lstatSync>) => {
          const stats = actual.lstatSync(...args);
          return stats ? snapshotStats(stats) : stats;
        }) as typeof actual.lstatSync,
        promises: {
          ...actual.promises,
          lstat: (async (...args: Parameters<typeof actual.promises.lstat>) =>
            snapshotStats(
              await actual.promises.lstat(...args),
            )) as typeof actual.promises.lstat,
        },
      };
    };
  }

  it('compares the opened fd against the PRE-OPEN lstat snapshot (sync)', async () => {
    const filePath = writeTempFile('snapshot-payload');
    const { openSyncFallback } = await importWithoutNoFollow(
      perturbedSnapshotFs(),
    );
    expect(readSyncAndClose(openSyncFallback(filePath))).toBe(
      'snapshot-payload',
    );
  });

  it('compares the opened handle against the PRE-OPEN lstat snapshot (async)', async () => {
    const filePath = writeTempFile('snapshot-payload');
    const { openFallback } = await importWithoutNoFollow(perturbedSnapshotFs());
    expect(await readAndClose(await openFallback(filePath))).toBe(
      'snapshot-payload',
    );
  });

  it('refuses when the filesystem cannot prove identity (inode 0)', async () => {
    // FAT/exFAT/SMB volumes report ino 0 for every file; the comparison
    // would be vacuous there, so the helper fails closed (#8290 posture).
    const filePath = writeTempFile('payload');
    const closeSpy = vi.fn();
    const { openSyncFallback } = await importWithoutNoFollow((actual) => ({
      lstatSync: ((p: string) =>
        perturbedStats(actual.lstatSync(p), {
          ino: 0,
        })) as typeof actual.lstatSync,
      // Same rejection-path fd close pin as the identity-change test.
      closeSync: ((fd: number) => {
        closeSpy();
        return actual.closeSync(fd);
      }) as typeof actual.closeSync,
    }));

    // Distinct from a genuine symlink refusal: the code must NOT be
    // 'ELOOP', or consumers' ELOOP-specific handling (symlink-escape
    // flags, "not a regular file" errors, binary-row collapses) misfires
    // on legitimate files that merely live on an inode-0 volume.
    const error = thrownBy(() => openSyncFallback(filePath));
    expect(error).toBeDefined();
    expect(error?.code).toBe(UNVERIFIABLE_IDENTITY_CODE);
    expect(error?.code).not.toBe('ELOOP');
    expect(isUnverifiableIdentityError(error)).toBe(true);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('still rejects with ELOOP when the rejection-path close fails (sync)', async () => {
    // The identity-mismatch close is best-effort: if closeSync itself
    // throws, the pinned ELOOP refusal must still surface, not the close
    // error (deleting the swallow around fs.closeSync fails this test).
    const filePath = writeTempFile('payload');
    const { openSyncFallback } = await importWithoutNoFollow((actual) => ({
      fstatSync: ((fd: number) => {
        const stats = actual.fstatSync(fd);
        return perturbedStats(stats, { ino: differentIdentity(stats.ino) });
      }) as typeof actual.fstatSync,
      closeSync: (() => {
        throw Object.assign(new Error('close failed'), { code: 'EBADF' });
      }) as typeof actual.closeSync,
    }));

    expectThrowsCode(() => openSyncFallback(filePath), 'ELOOP');
  });

  it('still rejects with EUNVERIFIABLE when the rejection-path close fails (inode 0)', async () => {
    // Same best-effort-close pin for the inode-0 refusal: a throwing
    // closeSync must not mask the UNVERIFIABLE_IDENTITY_CODE error.
    const filePath = writeTempFile('payload');
    const { openSyncFallback } = await importWithoutNoFollow((actual) => ({
      lstatSync: ((p: string) =>
        perturbedStats(actual.lstatSync(p), {
          ino: 0,
        })) as typeof actual.lstatSync,
      closeSync: (() => {
        throw Object.assign(new Error('close failed'), { code: 'EBADF' });
      }) as typeof actual.closeSync,
    }));

    const error = thrownBy(() => openSyncFallback(filePath));
    expect(error).toBeDefined();
    expect(error?.code).toBe(UNVERIFIABLE_IDENTITY_CODE);
  });

  it('still rejects with ELOOP when the rejection-path close fails (async)', async () => {
    // Async best-effort-close pin: a rejecting handle.close() must not mask
    // the pinned ELOOP refusal (deleting the .catch(() => {}) on
    // handle.close() in openNoFollow fails this test with the rejection).
    const filePath = writeTempFile('payload');
    const { openFallback } = await importWithoutNoFollow((actual) => ({
      promises: {
        ...actual.promises,
        lstat: (async (p: string) => {
          const stats = await actual.promises.lstat(p);
          return perturbedStats(stats, { ino: differentIdentity(stats.ino) });
        }) as typeof actual.promises.lstat,
        open: (async (...args: Parameters<typeof actual.promises.open>) => {
          const handle = await actual.promises.open(...args);
          vi.spyOn(handle, 'close').mockRejectedValue(
            Object.assign(new Error('close failed'), { code: 'EIO' }),
          );
          return handle;
        }) as typeof actual.promises.open,
      },
    }));

    expect(await rejectionCode(openFallback(filePath))).toBe('ELOOP');
  });

  it('propagates ENOENT for missing paths', async () => {
    const dir = makeTempDir();
    const { openFallback, openSyncFallback } = await importWithoutNoFollow();
    expect(await rejectionCode(openFallback(join(dir, 'missing.txt')))).toBe(
      'ENOENT',
    );
    expectThrowsCode(
      () => openSyncFallback(join(dir, 'missing.txt')),
      'ENOENT',
    );
  });

  it.skipIf(process.platform === 'win32')(
    'opens a POSIX FIFO non-blockingly when nonBlocking is true so callers can inspect fstatSync',
    () => {
      const dir = makeTempDir();
      const fifoPath = join(dir, 'planted.fifo');
      execFileSync('mkfifo', [fifoPath]);
      const fd = openSyncNoFollow(fifoPath, { nonBlocking: true });
      try {
        expect(fstatSync(fd).isFIFO()).toBe(true);
      } finally {
        closeSync(fd);
      }
    },
  );
});

describe('openSyncNoFollowWrite', () => {
  it.skipIf(process.platform === 'win32')(
    'creates a new file exclusively with 0600 permissions',
    () => {
      // Pin the umask the exposure was reproduced under so a stricter ambient
      // umask still discriminates explicit 0600 from the default 0666 masked
      // down to 0600.
      const originalUmask = process.umask(0o022);
      try {
        const filePath = join(makeTempDir(), 'created.jsonl');
        const fd = openSyncNoFollowWrite(filePath, {
          access: 'append',
          createExclusive: true,
          mode: 0o600,
          nonBlocking: true,
        });
        try {
          expect(fstatSync(fd).mode & 0o777).toBe(0o600);
        } finally {
          closeSync(fd);
        }
      } finally {
        process.umask(originalUmask);
      }
    },
  );

  itNoSymlink('refuses to open a symlinked path for append', () => {
    const linkPath = plantSymlink();
    expectThrowsCode(
      () =>
        openSyncNoFollowWrite(linkPath, {
          access: 'append',
          createExclusive: false,
          nonBlocking: true,
        }),
      'ELOOP',
    );
  });

  it('removes the entry its exclusive-create fallback made when the post-create check refuses', async () => {
    // The fallback creates the entry with O_CREAT|O_EXCL and can then refuse
    // it in the post-create identity check, before any fd reaches the caller
    // — so the helper itself is the only place that knows this call created
    // the entry, and the cleanup must live there. Here the at-path lstat
    // fails transiently; the created zero-byte entry must not survive.
    const dir = makeTempDir();
    const filePath = join(dir, 'created.jsonl');
    mockNoFollowFs((actual) => {
      let lstatCalls = 0;
      return {
        lstatSync: ((...args: Parameters<typeof actual.lstatSync>) => {
          lstatCalls += 1;
          if (lstatCalls === 1) {
            throw Object.assign(new Error('transient stat failure'), {
              code: 'EIO',
            });
          }
          return actual.lstatSync(...args);
        }) as typeof actual.lstatSync,
      };
    });
    try {
      const { openSyncNoFollowWrite: writeFallback } = await import(
        './no-follow-open.js'
      );
      expectThrowsCode(
        () =>
          writeFallback(filePath, { access: 'write', createExclusive: true }),
        'EIO',
      );
      expect(existsSync(filePath)).toBe(false);
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
    }
  });

  it('refuses symlink and identity-changed paths on the fallback without O_NOFOLLOW', async () => {
    const filePath = writeTempFile('seed');
    mockNoFollowFs((actual) => ({
      fstatSync: ((fd: number) => {
        const stats = actual.fstatSync(fd, { bigint: true });
        return perturbedStats(stats, { ino: differentIdentity(stats.ino) });
      }) as typeof actual.fstatSync,
    }));
    try {
      const { openSyncNoFollowWrite: writeFallback } = await import(
        './no-follow-open.js'
      );
      expectThrowsCode(
        () =>
          writeFallback(filePath, {
            access: 'append',
            createExclusive: false,
          }),
        'ELOOP',
      );
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
    }
  });

  it('creates and appends when path lstat reports dev 0', async () => {
    const filePath = join(makeTempDir(), 'created.jsonl');
    mockNoFollowFs((actual) => ({
      lstatSync: ((p: string) =>
        perturbedStats(actual.lstatSync(p, { bigint: true }), {
          dev: 0n,
        })) as typeof actual.lstatSync,
    }));
    try {
      const { openSyncNoFollowWrite: writeFallback } = await import(
        './no-follow-open.js'
      );
      const created = writeFallback(filePath, {
        access: 'append',
        createExclusive: true,
      });
      writeSync(created, 'one\n');
      closeSync(created);
      const appended = writeFallback(filePath, {
        access: 'append',
        createExclusive: false,
      });
      writeSync(appended, 'two\n');
      closeSync(appended);
      expect(readFileSync(filePath, 'utf8')).toBe('one\ntwo\n');
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
    }
  });

  it('refuses an exclusive create whose post-create lstat names another inode, leaving it alone', async () => {
    // Pins assertSameIdentity in the createExclusive branch: deleting it
    // returns the handle instead of ELOOP. The mismatched entry must also
    // survive cleanup, which cannot prove it created that inode.
    const filePath = join(makeTempDir(), 'created.jsonl');
    mockNoFollowFs((actual) => ({
      lstatSync: ((...args: Parameters<typeof actual.lstatSync>) => {
        const stats = actual.lstatSync(args[0], { bigint: true });
        return perturbedStats(stats, {
          dev: 0n,
          ino: differentIdentity(stats.ino),
        });
      }) as typeof actual.lstatSync,
    }));
    try {
      const { openSyncNoFollowWrite: writeFallback } = await import(
        './no-follow-open.js'
      );
      expectThrowsCode(
        () =>
          writeFallback(filePath, { access: 'write', createExclusive: true }),
        'ELOOP',
      );
      expect(existsSync(filePath)).toBe(true);
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
    }
  });

  it('cleans up a refused exclusive create when cleanup lstat reports dev 0', async () => {
    // First lstat (post-create check) fails; the cleanup lstat then sees
    // the Windows shape (dev 0, created inode). A strict dev comparison
    // in the cleanup guard would leave the zero-byte entry behind.
    const filePath = join(makeTempDir(), 'created.jsonl');
    mockNoFollowFs((actual) => {
      let lstatCalls = 0;
      return {
        lstatSync: ((...args: Parameters<typeof actual.lstatSync>) => {
          lstatCalls += 1;
          if (lstatCalls === 1) {
            throw Object.assign(new Error('transient stat failure'), {
              code: 'EIO',
            });
          }
          return perturbedStats(actual.lstatSync(args[0], { bigint: true }), {
            dev: 0n,
          });
        }) as typeof actual.lstatSync,
      };
    });
    try {
      const { openSyncNoFollowWrite: writeFallback } = await import(
        './no-follow-open.js'
      );
      expectThrowsCode(
        () =>
          writeFallback(filePath, { access: 'write', createExclusive: true }),
        'EIO',
      );
      expect(existsSync(filePath)).toBe(false);
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
    }
  });

  it('handles a refused exclusive create when cleanup lstat reports a conflicting device', async () => {
    // POSIX: the conflicting device breaks the identity proof, so cleanup
    // leaves the entry alone. Windows: path/handle device values are
    // incomparable, the exact inode still proves identity, and cleanup
    // removes the entry this call created.
    const filePath = join(makeTempDir(), 'created.jsonl');
    mockNoFollowFs((actual) => {
      let lstatCalls = 0;
      return {
        // Pin both devices non-zero and different (Windows created-handle
        // dev is the volume serial, path lstat dev is 0, so real values
        // would not conflict there).
        fstatSync: ((fd: number) =>
          perturbedStats(actual.fstatSync(fd, { bigint: true }), {
            dev: 9n,
          })) as typeof actual.fstatSync,
        lstatSync: ((...args: Parameters<typeof actual.lstatSync>) => {
          lstatCalls += 1;
          if (lstatCalls === 1) {
            throw Object.assign(new Error('transient stat failure'), {
              code: 'EIO',
            });
          }
          return perturbedStats(actual.lstatSync(args[0], { bigint: true }), {
            dev: 8n,
          });
        }) as typeof actual.lstatSync,
      };
    });
    try {
      const { openSyncNoFollowWrite: writeFallback } = await import(
        './no-follow-open.js'
      );
      expectThrowsCode(
        () =>
          writeFallback(filePath, { access: 'write', createExclusive: true }),
        'EIO',
      );
      expect(existsSync(filePath)).toBe(process.platform !== 'win32');
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
    }
  });
});

describe('readRangeAsync', () => {
  it('loops across POSIX short reads and stops on EOF', async () => {
    const source = Buffer.from('0123456789abcdef', 'utf8');
    const calls: Array<{ offset: number; length: number; position: number }> =
      [];
    const handle = {
      read: vi.fn(
        async (
          buffer: Buffer,
          offset: number,
          length: number,
          position: number,
        ) => {
          calls.push({ offset, length, position });
          if (position >= source.length) {
            return { bytesRead: 0, buffer };
          }
          const sliceLen = Math.min(3, length, source.length - position);
          source.copy(buffer, offset, position, position + sliceLen);
          return { bytesRead: sliceLen, buffer };
        },
      ),
    } as unknown as FileHandle;

    const fullBuf = Buffer.alloc(10);
    const fullRead = await readRangeAsync(handle, fullBuf, 10, 4);
    expect(fullRead).toBe(10);
    expect(fullBuf.toString('utf8')).toBe('456789abcd');
    expect(calls).toEqual([
      { offset: 0, length: 10, position: 4 },
      { offset: 3, length: 7, position: 7 },
      { offset: 6, length: 4, position: 10 },
      { offset: 9, length: 1, position: 13 },
    ]);

    // Early EOF: asking for 10 bytes starting at offset 12 only returns 4.
    const eofBuf = Buffer.alloc(10);
    const eofRead = await readRangeAsync(handle, eofBuf, 10, 12);
    expect(eofRead).toBe(4);
    expect(eofBuf.subarray(0, eofRead).toString('utf8')).toBe('cdef');
  });

  it('returns 0 without reading when length is 0 and honors pre-aborted and mid-read signals', async () => {
    const readSpy = vi.fn();
    const handle = { read: readSpy } as unknown as FileHandle;

    expect(await readRangeAsync(handle, Buffer.alloc(0), 0, 0)).toBe(0);
    expect(readSpy).not.toHaveBeenCalled();

    const preAborted = new AbortController();
    const preReason = new Error('pre-aborted');
    preAborted.abort(preReason);
    await expect(
      readRangeAsync(handle, Buffer.alloc(8), 8, 0, preAborted.signal),
    ).rejects.toBe(preReason);
    expect(readSpy).not.toHaveBeenCalled();

    const midController = new AbortController();
    const midReason = new Error('mid-aborted');
    readSpy.mockImplementationOnce(async (buffer: Buffer, offset: number) => {
      buffer.write('abc', offset, 'utf8');
      midController.abort(midReason);
      return { bytesRead: 3, buffer };
    });
    await expect(
      readRangeAsync(handle, Buffer.alloc(8), 8, 0, midController.signal),
    ).rejects.toBe(midReason);
    expect(readSpy).toHaveBeenCalledTimes(1);
  });
});

describe('openNoFollowWrite', () => {
  it.skipIf(process.platform === 'win32')(
    'creates a new file exclusively with 0600 permissions and appends safely',
    async () => {
      const originalUmask = process.umask(0o022);
      try {
        const filePath = join(makeTempDir(), 'created.jsonl');
        const created = await openNoFollowWrite(filePath, {
          access: 'append',
          createExclusive: true,
          mode: 0o600,
          nonBlocking: true,
        });
        try {
          expect((await created.stat()).mode & 0o777).toBe(0o600);
          await created.writeFile('one\n', 'utf8');
        } finally {
          await created.close();
        }
        const appended = await openNoFollowWrite(filePath, {
          access: 'append',
          createExclusive: false,
          nonBlocking: true,
        });
        try {
          await appended.writeFile('two\n', 'utf8');
        } finally {
          await appended.close();
        }
        expect(readFileSync(filePath, 'utf8')).toBe('one\ntwo\n');
      } finally {
        process.umask(originalUmask);
      }
    },
  );

  itNoSymlink('refuses to open a symlinked path for append', async () => {
    const linkPath = plantSymlink();
    await expect(
      openNoFollowWrite(linkPath, {
        access: 'append',
        createExclusive: false,
        nonBlocking: true,
      }),
    ).rejects.toMatchObject({ code: 'ELOOP' });
  });

  it('removes the entry its exclusive-create fallback made when post-create lstat fails', async () => {
    const dir = makeTempDir();
    const filePath = join(dir, 'created.jsonl');
    mockNoFollowFs((actual) => {
      let lstatCalls = 0;
      return {
        promises: {
          ...actual.promises,
          lstat: (async (...args: Parameters<typeof actual.promises.lstat>) => {
            lstatCalls += 1;
            if (lstatCalls === 1) {
              throw Object.assign(new Error('transient stat failure'), {
                code: 'EIO',
              });
            }
            return actual.promises.lstat(...args);
          }) as typeof actual.promises.lstat,
        },
      };
    });
    try {
      const { openNoFollowWrite: writeFallback } = await import(
        './no-follow-open.js'
      );
      await expect(
        writeFallback(filePath, { access: 'write', createExclusive: true }),
      ).rejects.toMatchObject({ code: 'EIO' });
      expect(existsSync(filePath)).toBe(false);
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
    }
  });

  it('refuses symlink and identity-changed paths on the async write fallback without O_NOFOLLOW', async () => {
    const filePath = writeTempFile('seed');
    mockNoFollowFs((actual) => ({
      promises: {
        ...actual.promises,
        open: (async (...args: Parameters<typeof actual.promises.open>) => {
          const handle = await actual.promises.open(...args);
          const originalStat = handle.stat.bind(handle);
          vi.spyOn(handle, 'stat').mockImplementation((async (
            opts?: Parameters<typeof handle.stat>[0],
          ) => {
            const stats = (await originalStat(opts)) as BigIntStats;
            return perturbedStats(stats, {
              ino: differentIdentity(stats.ino),
            });
          }) as typeof handle.stat);
          return handle;
        }) as typeof actual.promises.open,
      },
    }));
    try {
      const { openNoFollowWrite: writeFallback } = await import(
        './no-follow-open.js'
      );
      await expect(
        writeFallback(filePath, {
          access: 'append',
          createExclusive: false,
        }),
      ).rejects.toMatchObject({ code: 'ELOOP' });
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
    }
  });
  it('creates and appends when path lstat reports dev 0', async () => {
    const filePath = join(makeTempDir(), 'created.jsonl');
    mockNoFollowFs((actual) => ({
      promises: {
        ...actual.promises,
        lstat: (async (...args: Parameters<typeof actual.promises.lstat>) =>
          perturbedStats(
            await actual.promises.lstat(args[0], { bigint: true }),
            { dev: 0n },
          )) as typeof actual.promises.lstat,
      },
    }));
    try {
      const { openNoFollowWrite: writeFallback } = await import(
        './no-follow-open.js'
      );
      const created = await writeFallback(filePath, {
        access: 'append',
        createExclusive: true,
      });
      await created.writeFile('one\n', 'utf8');
      await created.close();
      const appended = await writeFallback(filePath, {
        access: 'append',
        createExclusive: false,
      });
      await appended.writeFile('two\n', 'utf8');
      await appended.close();
      expect(readFileSync(filePath, 'utf8')).toBe('one\ntwo\n');
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
    }
  });

  it('refuses an exclusive create whose post-create lstat names another inode, leaving it alone', async () => {
    const filePath = join(makeTempDir(), 'created.jsonl');
    mockNoFollowFs((actual) => ({
      promises: {
        ...actual.promises,
        lstat: (async (...args: Parameters<typeof actual.promises.lstat>) => {
          const stats = await actual.promises.lstat(args[0], {
            bigint: true,
          });
          return perturbedStats(stats, {
            dev: 0n,
            ino: differentIdentity(stats.ino),
          });
        }) as typeof actual.promises.lstat,
      },
    }));
    try {
      const { openNoFollowWrite: writeFallback } = await import(
        './no-follow-open.js'
      );
      await expect(
        writeFallback(filePath, { access: 'write', createExclusive: true }),
      ).rejects.toMatchObject({ code: 'ELOOP' });
      expect(existsSync(filePath)).toBe(true);
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
    }
  });

  it('cleans up a refused exclusive create when cleanup lstat reports dev 0', async () => {
    const filePath = join(makeTempDir(), 'created.jsonl');
    mockNoFollowFs((actual) => {
      let lstatCalls = 0;
      return {
        promises: {
          ...actual.promises,
          lstat: (async (...args: Parameters<typeof actual.promises.lstat>) => {
            lstatCalls += 1;
            if (lstatCalls === 1) {
              throw Object.assign(new Error('transient stat failure'), {
                code: 'EIO',
              });
            }
            return perturbedStats(
              await actual.promises.lstat(args[0], { bigint: true }),
              { dev: 0n },
            );
          }) as typeof actual.promises.lstat,
        },
      };
    });
    try {
      const { openNoFollowWrite: writeFallback } = await import(
        './no-follow-open.js'
      );
      await expect(
        writeFallback(filePath, { access: 'write', createExclusive: true }),
      ).rejects.toMatchObject({ code: 'EIO' });
      expect(existsSync(filePath)).toBe(false);
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
    }
  });

  it('handles a refused exclusive create when cleanup lstat reports a conflicting device', async () => {
    // POSIX: the conflicting device breaks the identity proof, so cleanup
    // leaves the entry alone. Windows: path/handle device values are
    // incomparable, the exact inode still proves identity, and cleanup
    // removes the entry this call created.
    const filePath = join(makeTempDir(), 'created.jsonl');
    mockNoFollowFs((actual) => {
      let lstatCalls = 0;
      return {
        promises: {
          ...actual.promises,
          // Pin the created handle dev via open(): real Windows values
          // (serial vs path dev 0) would not conflict.
          open: (async (...args: Parameters<typeof actual.promises.open>) => {
            const handle = await actual.promises.open(...args);
            const originalStat = handle.stat.bind(handle);
            vi.spyOn(handle, 'stat').mockImplementation((async (
              opts?: Parameters<typeof handle.stat>[0],
            ) => {
              const stats = (await originalStat(opts)) as BigIntStats;
              return perturbedStats(stats, { dev: 9n });
            }) as typeof handle.stat);
            return handle;
          }) as typeof actual.promises.open,
          lstat: (async (...args: Parameters<typeof actual.promises.lstat>) => {
            lstatCalls += 1;
            if (lstatCalls === 1) {
              throw Object.assign(new Error('transient stat failure'), {
                code: 'EIO',
              });
            }
            return perturbedStats(
              await actual.promises.lstat(args[0], { bigint: true }),
              { dev: 8n },
            );
          }) as typeof actual.promises.lstat,
        },
      };
    });
    try {
      const { openNoFollowWrite: writeFallback } = await import(
        './no-follow-open.js'
      );
      await expect(
        writeFallback(filePath, { access: 'write', createExclusive: true }),
      ).rejects.toMatchObject({ code: 'EIO' });
      expect(existsSync(filePath)).toBe(process.platform !== 'win32');
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
    }
  });
});

describe('openNoFollowWithParentIdentity', () => {
  it('opens a regular file when the parent directory identity is unchanged', async () => {
    const file = writeTempFile('payload');
    const handle = await openNoFollowWithParentIdentity(file, {
      nonBlocking: true,
    });
    try {
      expect(await handle.readFile('utf8')).toBe('payload');
    } finally {
      await handle.close();
    }
  });

  itNoSymlink('refuses a symlinked parent directory with ELOOP', async () => {
    const targetDir = makeTempDir();
    writeFileSync(join(targetDir, 'data.txt'), 'secret');
    const linkParent = join(makeTempDir(), 'linked-parent');
    symlinkSync(targetDir, linkParent, 'dir');
    await expect(
      openNoFollowWithParentIdentity(join(linkParent, 'data.txt')),
    ).rejects.toMatchObject({ code: 'ELOOP' });
  });

  it('rejects with EAGAIN and closes the handle when the parent changes during open', async () => {
    const file = writeTempFile('payload');
    const parent = dirname(file);
    const originalLstat = fsPromises.lstat.bind(fsPromises);
    const originalOpen = fsPromises.open.bind(fsPromises);
    let parentLstatCalls = 0;
    let openedHandle: FileHandle | undefined;
    const lstatSpy = vi.spyOn(fsPromises, 'lstat').mockImplementation((async (
      p: Parameters<typeof fsPromises.lstat>[0],
      opts?: Parameters<typeof fsPromises.lstat>[1],
    ) => {
      const stats = await originalLstat(p, opts);
      if (String(p) === parent) {
        parentLstatCalls += 1;
        if (parentLstatCalls === 2) {
          return perturbedStats(stats as BigIntStats, {
            ino: differentIdentity((stats as BigIntStats).ino),
          });
        }
      }
      return stats;
    }) as typeof fsPromises.lstat);
    const openSpy = vi
      .spyOn(fsPromises, 'open')
      .mockImplementation(async (...args) => {
        const handle = await originalOpen(...args);
        vi.spyOn(handle, 'close');
        openedHandle = handle;
        return handle;
      });
    try {
      await expect(
        openNoFollowWithParentIdentity(file, { nonBlocking: true }),
      ).rejects.toMatchObject({ code: 'EAGAIN' });
      expect(parentLstatCalls).toBe(2);
      expect(openedHandle).toBeDefined();
      expect(openedHandle?.close).toHaveBeenCalledOnce();
    } finally {
      openSpy.mockRestore();
      lstatSpy.mockRestore();
    }
  });

  it('refuses an inode-0 parent as permanent, not retryable', async () => {
    const file = writeTempFile('payload');
    const parent = dirname(file);
    const original = fsPromises.lstat.bind(fsPromises);
    const spy = vi.spyOn(fsPromises, 'lstat').mockImplementation((async (
      p: string,
      opts?: { bigint?: boolean },
    ) => {
      if (p === parent) {
        return { isDirectory: () => true, ino: 0n, dev: 0n } as BigIntStats;
      }
      return original(p, opts);
    }) as typeof fsPromises.lstat);
    try {
      await expect(openNoFollowWithParentIdentity(file)).rejects.toMatchObject({
        code: UNVERIFIABLE_IDENTITY_CODE,
      });
    } finally {
      spy.mockRestore();
    }
  });
});
