/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * True iff `ino` can be used as proof of file identity.
 *
 * FAT/exFAT and some SMB-style filesystems do not expose inode numbers, and
 * Node reports `Stats.ino === 0` for every file on them. Comparing or keying
 * by `dev:ino` there collapses unrelated files onto one identity, so callers
 * that rely on inode identity for a correctness or security decision must
 * treat zero as "unverifiable" rather than as a value that can match.
 *
 * `ino` is a `bigint` under `stat(..., { bigint: true })`, and `0n !== 0` is
 * `true` in JS, so the comparison goes through `Number` to cover both shapes.
 */
export function hasVerifiableInode(ino: number | bigint): boolean {
  return Number(ino) !== 0;
}

/**
 * True iff two stats provably name the same file.
 *
 * A zero `dev` is an unavailable device value (notably Windows path-based
 * stats, where libuv reports `dev: 0` for `lstat` while `fstat` on the
 * opened handle reports the volume serial), so it cannot contradict the
 * other side. On Windows `dev` is not comparable between path and handle
 * stats at all: the same file reports `dev: 0` from `lstat` on NTFS and a
 * small non-zero value (1794 observed) on ReFS, neither equal to the
 * handle's volume serial, so the exact verifiable inode (the NTFS/ReFS
 * file index) is the identity proof there. On POSIX, conflicting non-zero
 * device values never verify (#21828).
 */
export function isSameFileIdentity(
  before: { dev: number | bigint; ino: number | bigint },
  after: { dev: number | bigint; ino: number | bigint },
  platform: NodeJS.Platform = process.platform,
): boolean {
  const beforeDev = BigInt(before.dev);
  const afterDev = BigInt(after.dev);
  return (
    hasVerifiableInode(before.ino) &&
    hasVerifiableInode(after.ino) &&
    (platform === 'win32' ||
      beforeDev === 0n ||
      afterDev === 0n ||
      beforeDev === afterDev) &&
    BigInt(before.ino) === BigInt(after.ino)
  );
}
