/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Cross-platform "open without following symlinks".
 *
 * POSIX provides `O_NOFOLLOW`: the kernel refuses to open a path whose final
 * component is a symlink (`ELOOP`). Windows has no such flag —
 * `fs.constants.O_NOFOLLOW` is `undefined` there — so flag expressions like
 * `(flags | (O_NOFOLLOW ?? 0))` silently collapse into a plain open that
 * follows symlinks (issue #8227). Callers must therefore never OR the flag
 * in themselves; they should open through this helper instead.
 *
 * When `O_NOFOLLOW` is unavailable, the helper compensates with an
 * lstat → open → fstat identity check:
 *
 *  1. `lstat` the path and refuse it when the final component is a symlink.
 *  2. Open the path.
 *  3. `fstat` the opened handle and require dev/ino to still match the
 *     `lstat` from step 1. If the path was replaced between the two calls
 *     (for example swapped for a symlink), the identities differ and the
 *     open is rejected after closing the handle again.
 *
 * Filesystems that do not expose inode numbers (`ino === 0`: FAT/exFAT,
 * some SMB shares) make step 3 vacuous, so the helper refuses the open
 * there rather than degrade to a plain open — the same fail-closed posture
 * used for unverifiable inode identities elsewhere (#8290, #9857).
 *
 * `dev === 0` is different: on Windows, libuv reports it for path-based
 * `lstat` while `fstat` on the opened handle reports the volume serial
 * number. Zero therefore means the device half is unavailable on that side,
 * not that the file moved to another device. When both inode numbers are
 * verifiable and equal, that missing device value does not veto the proof;
 * two different non-zero device values still do (#21828).
 *
 * Symlink refusals and identity races are reported as errors with
 * `code: 'ELOOP'` — the same code POSIX `O_NOFOLLOW` produces — so
 * existing `ELOOP` handling in callers applies to the fallback path
 * unchanged. The inode-0 refusal, where identity was never provable in the
 * first place, carries {@link UNVERIFIABLE_IDENTITY_CODE} instead, so a
 * legitimate file on an inode-0 volume is not misclassified by
 * ELOOP-specific handling as a symlink escape.
 *
 * `node:fs` is bound through the DEFAULT import (not a namespace import)
 * so suites that spy the fs object — the way `sessionService.rename.test.ts`
 * spies `openSync`/`readSync` for its fabricated session paths — intercept
 * this helper's calls too: vitest hands namespace imports their own copy of
 * an externalized CJS module, which escapes those spies (#8227).
 */

import fs from 'node:fs';
import type { BigIntStats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';

import { hasVerifiableInode } from './file-identity.js';

/**
 * Error code carried by the refusal raised when the fallback cannot even
 * attempt the identity proof — the filesystem reports inode 0 (FAT/exFAT,
 * some SMB shares), so the opened file cannot be proven identical to the
 * one the pre-open check saw.
 *
 * The refusal itself is the documented fail-closed posture (#8290, #9857).
 * What must stay distinguishable is the reason: callers with ELOOP-specific
 * handling (symlink-escape flags, "not a regular file" errors, binary-row
 * collapses) would otherwise misfire on LEGITIMATE files that merely live
 * on an inode-0 volume. Genuine symlink refusals and identity races keep
 * `code: 'ELOOP'`.
 */
export const UNVERIFIABLE_IDENTITY_CODE = 'EUNVERIFIABLE';

/**
 * True iff `error` is the inode-unverifiable refusal described by
 * {@link UNVERIFIABLE_IDENTITY_CODE}.
 */
export function isUnverifiableIdentityError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as NodeJS.ErrnoException).code === UNVERIFIABLE_IDENTITY_CODE
  );
}

function noFollowRejection(
  filePath: string,
  reason: string,
  code: string = 'ELOOP',
): NodeJS.ErrnoException {
  const error = new Error(
    `Refusing to open '${filePath}' without a no-follow guarantee: ${reason}`,
  ) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

/**
 * Verify that the handle opened in step (2) still refers to the file seen by
 * the pre-open `lstat` (step 1). Throws an `ELOOP`-coded error when the
 * identity changed, and an {@link UNVERIFIABLE_IDENTITY_CODE}-coded error
 * when it was never provable (inode 0).
 */
function assertSameIdentity(
  filePath: string,
  before: { dev: number | bigint; ino: number | bigint },
  after: { dev: number | bigint; ino: number | bigint },
): void {
  if (!hasVerifiableInode(before.ino)) {
    throw noFollowRejection(
      filePath,
      'the filesystem reports inode 0, so the opened file cannot be ' +
        'proven identical to the one that was checked',
      UNVERIFIABLE_IDENTITY_CODE,
    );
  }
  if (!isSameFileIdentity(before, after)) {
    throw noFollowRejection(
      filePath,
      'the file identity changed between the pre-open check and the open ' +
        '(possible symlink race)',
    );
  }
}

/**
 * Identity retained across pathname operations; inode zero never verifies.
 *
 * A zero `dev` is an unavailable device value (notably Windows path-based
 * stats), so it cannot contradict the other side. The verifiable inode must
 * still match exactly, and conflicting non-zero device values never verify.
 */
export function isSameFileIdentity(
  before: { dev: number | bigint; ino: number | bigint },
  after: { dev: number | bigint; ino: number | bigint },
): boolean {
  const beforeDev = BigInt(before.dev);
  const afterDev = BigInt(after.dev);
  return (
    hasVerifiableInode(before.ino) &&
    hasVerifiableInode(after.ino) &&
    (beforeDev === 0n || afterDev === 0n || beforeDev === afterDev) &&
    BigInt(before.ino) === BigInt(after.ino)
  );
}

/**
 * Best-effort removal of the entry an exclusive-create fallback just created
 * when the post-create verification refused it. This branch is the only place
 * that knows THIS call created the entry (`O_EXCL`), so the cleanup lives
 * here rather than with callers that never see the fd.
 *
 * The unlink proceeds only while the path still PROVABLY names the created
 * handle: a regular, single-link entry whose verifiable inode matches
 * `created`, with no conflicting non-zero device value. A path swapped in
 * the create→verify window, a symlink, or an entry on an inode-0 volume
 * fails that proof and is left alone — a zero-byte leftover is recoverable,
 * deleting an entry whose identity could not be verified is not.
 */
function unlinkVerifiedCreatedEntry(
  filePath: string,
  created: BigIntStats,
): void {
  try {
    if (!hasVerifiableInode(created.ino)) return;
    const atPath = fs.lstatSync(filePath, { bigint: true });
    if (!atPath.isFile() || atPath.nlink !== 1n) return;
    if (!isSameFileIdentity(atPath, created)) return;
    fs.unlinkSync(filePath);
  } catch {
    // Best-effort cleanup; the refusal the caller is about to rethrow is the
    // primary error.
  }
}

async function unlinkVerifiedCreatedEntryAsync(
  filePath: string,
  created: BigIntStats,
): Promise<void> {
  try {
    if (!hasVerifiableInode(created.ino)) return;
    const atPath = await fs.promises.lstat(filePath, { bigint: true });
    if (!atPath.isFile() || atPath.nlink !== 1n) return;
    if (!isSameFileIdentity(atPath, created)) return;
    await fs.promises.unlink(filePath);
  } catch {
    // Best-effort cleanup; the refusal the caller is about to rethrow is the
    // primary error.
  }
}

/**
 * The platform's O_NOFOLLOW flag, or `undefined` when the runtime does not
 * expose it (Windows) — the caller then takes the compensating path.
 */
function getNoFollowFlag(): number | undefined {
  return fs.constants?.O_NOFOLLOW;
}

/**
 * Synchronous variant of {@link openNoFollow}. Returns a raw fd; the caller
 * owns closing it.
 *
 * `nonBlocking` adds `O_NONBLOCK` where available so a FIFO planted at the
 * path cannot block the event loop before the caller checks `fstatSync(fd)`.
 */
export function openSyncNoFollow(
  filePath: string,
  { nonBlocking = false }: { nonBlocking?: boolean } = {},
): number {
  // Optional chain so strict vitest mocks of node:fs that omit `constants`
  // degrade to plain O_RDONLY (= 0) instead of throwing at call time.
  const baseFlags =
    (fs.constants?.O_RDONLY ?? 0) |
    (nonBlocking ? (fs.constants?.O_NONBLOCK ?? 0) : 0);
  const noFollowFlag = getNoFollowFlag();
  if (typeof noFollowFlag === 'number') {
    return fs.openSync(filePath, baseFlags | noFollowFlag);
  }

  const before = fs.lstatSync(filePath, { bigint: true });
  if (before.isSymbolicLink()) {
    throw noFollowRejection(filePath, 'the path is a symlink');
  }
  const fd = fs.openSync(filePath, baseFlags);
  try {
    assertSameIdentity(filePath, before, fs.fstatSync(fd, { bigint: true }));
  } catch (error) {
    try {
      fs.closeSync(fd);
    } catch {
      // The rejection below is the primary error; closing is best-effort.
    }
    throw error;
  }
  return fd;
}

/**
 * Options for {@link openSyncNoFollowWrite}.
 *
 * Intentionally excludes `O_TRUNC` and non-exclusive `O_CREAT`: callers must
 * separate exclusive creation (`createExclusive: true`) from opening an
 * existing file (`createExclusive: false`), and verify the opened descriptor
 * before truncating via `ftruncateSync`.
 */
export interface OpenSyncNoFollowWriteOptions {
  /** `'append'` (`O_WRONLY | O_APPEND`) or `'write'` (`O_WRONLY`). */
  access: 'append' | 'write';
  /**
   * When true, creates a new file exclusively (`O_CREAT | O_EXCL`).
   * When false, opens an existing file only (no `O_CREAT`).
   */
  createExclusive?: boolean;
  /** File mode applied when creating a new file (default `0o600`). */
  mode?: number;
  /** Adds `O_NONBLOCK` where available so a FIFO cannot block the event loop. */
  nonBlocking?: boolean;
}

/**
 * Synchronous write/append counterpart to {@link openSyncNoFollow}. Returns a
 * raw fd; the caller owns closing it.
 *
 * On platforms with `O_NOFOLLOW`, the kernel enforces the no-follow guarantee
 * at open time. On platforms without it (Windows):
 * - `createExclusive: true` relies on `O_CREAT | O_EXCL` refusing any existing
 *   entry (including a symlink), then verifies that the path still names the
 *   created handle with a verifiable inode.
 * - `createExclusive: false` uses the same lstat → open → fstat identity check
 *   as {@link openSyncNoFollow}.
 */
export function openSyncNoFollowWrite(
  filePath: string,
  {
    access,
    createExclusive = false,
    mode = 0o600,
    nonBlocking = false,
  }: OpenSyncNoFollowWriteOptions,
): number {
  const accessFlags =
    (fs.constants?.O_WRONLY ?? 0) |
    (access === 'append' ? (fs.constants?.O_APPEND ?? 0) : 0) |
    (createExclusive
      ? (fs.constants?.O_CREAT ?? 0) | (fs.constants?.O_EXCL ?? 0)
      : 0) |
    (nonBlocking ? (fs.constants?.O_NONBLOCK ?? 0) : 0);
  const noFollowFlag = getNoFollowFlag();
  if (typeof noFollowFlag === 'number') {
    return createExclusive
      ? fs.openSync(filePath, accessFlags | noFollowFlag, mode)
      : fs.openSync(filePath, accessFlags | noFollowFlag);
  }

  if (createExclusive) {
    const fd = fs.openSync(filePath, accessFlags, mode);
    let created: BigIntStats | undefined;
    try {
      created = fs.fstatSync(fd, { bigint: true });
      const atPath = fs.lstatSync(filePath, { bigint: true });
      if (atPath.isSymbolicLink()) {
        throw noFollowRejection(filePath, 'the path is a symlink');
      }
      assertSameIdentity(filePath, atPath, created);
    } catch (error) {
      try {
        fs.closeSync(fd);
      } catch {
        // The rejection below is the primary error; closing is best-effort.
      }
      // This call created the entry (O_EXCL); if the refusal above means it
      // cannot be used, remove it here — but only while the path still
      // verifiably names the created handle.
      if (created !== undefined) {
        unlinkVerifiedCreatedEntry(filePath, created);
      }
      throw error;
    }
    return fd;
  }

  const before = fs.lstatSync(filePath, { bigint: true });
  if (before.isSymbolicLink()) {
    throw noFollowRejection(filePath, 'the path is a symlink');
  }
  const fd = fs.openSync(filePath, accessFlags);
  try {
    assertSameIdentity(filePath, before, fs.fstatSync(fd, { bigint: true }));
  } catch (error) {
    try {
      fs.closeSync(fd);
    } catch {
      // The rejection below is the primary error; closing is best-effort.
    }
    throw error;
  }
  return fd;
}

/** Async counterpart to {@link OpenSyncNoFollowWriteOptions}. */
export type OpenNoFollowWriteOptions = OpenSyncNoFollowWriteOptions;

/**
 * Async write/append counterpart to {@link openNoFollow}. Returns a
 * {@link FileHandle}; the caller owns closing it.
 */
export async function openNoFollowWrite(
  filePath: string,
  {
    access,
    createExclusive = false,
    mode = 0o600,
    nonBlocking = false,
  }: OpenNoFollowWriteOptions,
): Promise<FileHandle> {
  const accessFlags =
    (fs.constants?.O_WRONLY ?? 0) |
    (access === 'append' ? (fs.constants?.O_APPEND ?? 0) : 0) |
    (createExclusive
      ? (fs.constants?.O_CREAT ?? 0) | (fs.constants?.O_EXCL ?? 0)
      : 0) |
    (nonBlocking ? (fs.constants?.O_NONBLOCK ?? 0) : 0);
  const noFollowFlag = getNoFollowFlag();
  if (typeof noFollowFlag === 'number') {
    return createExclusive
      ? fs.promises.open(filePath, accessFlags | noFollowFlag, mode)
      : fs.promises.open(filePath, accessFlags | noFollowFlag);
  }

  if (createExclusive) {
    const handle = await fs.promises.open(filePath, accessFlags, mode);
    let created: BigIntStats | undefined;
    try {
      created = await handle.stat({ bigint: true });
      const atPath = await fs.promises.lstat(filePath, { bigint: true });
      if (atPath.isSymbolicLink()) {
        throw noFollowRejection(filePath, 'the path is a symlink');
      }
      assertSameIdentity(filePath, atPath, created);
    } catch (error) {
      await handle.close().catch(() => {
        // The rejection below is the primary error; closing is best-effort.
      });
      if (created !== undefined) {
        await unlinkVerifiedCreatedEntryAsync(filePath, created);
      }
      throw error;
    }
    return handle;
  }

  const before = await fs.promises.lstat(filePath, { bigint: true });
  if (before.isSymbolicLink()) {
    throw noFollowRejection(filePath, 'the path is a symlink');
  }
  const handle = await fs.promises.open(filePath, accessFlags);
  try {
    assertSameIdentity(filePath, before, await handle.stat({ bigint: true }));
  } catch (error) {
    await handle.close().catch(() => {
      // The rejection below is the primary error; closing is best-effort.
    });
    throw error;
  }
  return handle;
}

/**
 * Open `filePath` for reading without following a symlink in the final path
 * component.
 *
 * On platforms with `O_NOFOLLOW` the guarantee is enforced by the kernel at
 * open time. Elsewhere an lstat → open → fstat identity check compensates
 * (see the module docs). Symlink refusals and identity races carry
 * `code: 'ELOOP'`; an unverifiable identity carries
 * {@link UNVERIFIABLE_IDENTITY_CODE}. The caller owns closing the returned
 * handle.
 *
 * `nonBlocking` adds `O_NONBLOCK` where available so callers can check the
 * opened handle's type before reading. The helper always opens read-only.
 */
export async function openNoFollow(
  filePath: string,
  { nonBlocking = false }: { nonBlocking?: boolean } = {},
): Promise<FileHandle> {
  // Optional chain so strict vitest mocks of node:fs that omit `constants`
  // degrade to plain O_RDONLY (= 0) instead of throwing at call time.
  const baseFlags =
    (fs.constants?.O_RDONLY ?? 0) |
    (nonBlocking ? (fs.constants?.O_NONBLOCK ?? 0) : 0);
  const noFollowFlag = getNoFollowFlag();
  if (typeof noFollowFlag === 'number') {
    return fs.promises.open(filePath, baseFlags | noFollowFlag);
  }

  const before = await fs.promises.lstat(filePath, { bigint: true });
  if (before.isSymbolicLink()) {
    throw noFollowRejection(filePath, 'the path is a symlink');
  }
  const handle = await fs.promises.open(filePath, baseFlags);
  try {
    assertSameIdentity(filePath, before, await handle.stat({ bigint: true }));
  } catch (error) {
    await handle.close().catch(() => {
      // The rejection below is the primary error; closing is best-effort.
    });
    throw error;
  }
  return handle;
}

/**
 * Bounded parent consistency check, not protection against ABA restoration
 * or a parent replaced after this helper returns. Replacements observed here
 * are retryable, unlike a leaf no-follow refusal or an unverifiable inode.
 */
export async function openNoFollowWithParentIdentity(
  filePath: string,
  { nonBlocking = false }: { nonBlocking?: boolean } = {},
): Promise<FileHandle> {
  const parent = path.dirname(filePath);
  const before = await fs.promises.lstat(parent, { bigint: true });
  if (!before.isDirectory()) {
    throw noFollowRejection(parent, 'the parent is not a directory');
  }
  if (!hasVerifiableInode(before.ino)) {
    throw noFollowRejection(
      parent,
      'the parent inode is unverifiable',
      UNVERIFIABLE_IDENTITY_CODE,
    );
  }
  const handle = await openNoFollow(filePath, { nonBlocking });
  try {
    const after = await fs.promises.lstat(parent, { bigint: true });
    if (!after.isDirectory() || !isSameFileIdentity(before, after)) {
      throw noFollowRejection(
        parent,
        'the parent changed while opening the entry',
        'EAGAIN',
      );
    }
    return handle;
  } catch (error) {
    await handle.close().catch(() => {
      // The identity refusal is the primary error.
    });
    throw error;
  }
}

/**
 * Reads up to `length` bytes from `handle` starting at `position` into
 * `buffer`, looping across POSIX short reads until `length` bytes are read or
 * EOF is reached, and honoring `signal` cancellation between iterations.
 */
export async function readRangeAsync(
  handle: FileHandle,
  buffer: Buffer,
  length: number,
  position: number,
  signal?: AbortSignal,
): Promise<number> {
  signal?.throwIfAborted();
  let totalRead = 0;
  while (totalRead < length) {
    const { bytesRead } = await handle.read(
      buffer,
      totalRead,
      length - totalRead,
      position + totalRead,
    );
    signal?.throwIfAborted();
    if (bytesRead === 0) break;
    totalRead += bytesRead;
  }
  return totalRead;
}
