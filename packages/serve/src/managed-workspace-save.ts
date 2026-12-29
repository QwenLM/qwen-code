/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { constants, promises as fs, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { WorkspaceFileError } from './managed-workspace-files.js';

export const MAX_SAVE_BYTES = 256 * 1024;

function refuse(code: string): never {
  throw new WorkspaceFileError(`ssh_runtime_file_${code}`);
}

export function saveIdentity(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
}

function unchanged(before: BigIntStats, after: BigIntStats) {
  return (
    saveIdentity(before) === saveIdentity(after) &&
    before.size === after.size &&
    before.ctimeNs === after.ctimeNs &&
    before.mtimeNs === after.mtimeNs
  );
}

async function readOriginal(destination: string, expectedSha256: string) {
  const original = await fs.lstat(destination, { bigint: true });
  if (
    !original.isFile() ||
    original.size > MAX_SAVE_BYTES ||
    (original.mode & 0o7000n) !== 0n
  )
    refuse('changed');
  const handle = await fs.open(
    destination,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    if (!unchanged(original, await handle.stat({ bigint: true })))
      refuse('hash_mismatch');
    const data = Buffer.alloc(Number(original.size) + 1);
    let size = 0;
    while (size < data.length) {
      const { bytesRead } = await handle.read(
        data,
        size,
        data.length - size,
        size,
      );
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (
      BigInt(size) !== original.size ||
      !unchanged(original, await handle.stat({ bigint: true }))
    )
      refuse('hash_mismatch');
    const content = data.subarray(0, size);
    if (!isUtf8(content) || content.includes(0)) refuse('changed');
    if (createHash('sha256').update(content).digest('hex') !== expectedSha256)
      refuse('hash_mismatch');
    return original;
  } finally {
    await handle.close();
  }
}

// rename cannot replace a non-empty directory. The sole child belongs to
// this ID, so even two crash reconcilers cannot remove a successor's lock.
async function claim(staging: string, lock: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(staging, lock);
      return;
    } catch (error) {
      if (
        !['EEXIST', 'ENOTEMPTY'].includes(
          (error as NodeJS.ErrnoException).code ?? '',
        )
      )
        throw error;
      if (attempt >= 50) refuse('busy');
      await delay(20);
    }
  }
}

async function clean(directory: string, uploadId: string) {
  try {
    if (!(await fs.lstat(directory)).isDirectory()) refuse('changed');
    await fs
      .unlink(path.join(directory, uploadId))
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
    await fs.rmdir(directory);
  } catch (error) {
    if (
      !['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(
        (error as NodeJS.ErrnoException).code ?? '',
      )
    )
      throw error;
  }
}

export async function cleanWorkspaceSave(parent: string, uploadId: string) {
  await clean(
    path.join(parent, `.qwen-managed-save-${uploadId}.tmp`),
    uploadId,
  );
  await clean(path.join(parent, '.qwen-managed-save.lock'), uploadId);
}

export async function replaceWorkspaceFile(
  file: string,
  expectedParentIdentity: string,
  uploadId: string,
  expectedSha256: string,
  bytes: Buffer,
  verify: () => Promise<void>,
  recordIdentity: (identity: string) => Promise<void>,
) {
  const parent = path.dirname(file);
  let owned: string | undefined;
  let publishing = false;
  let directory: fs.FileHandle | undefined;
  try {
    directory = await fs.open(
      parent,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    await verify();
    const pinned = await directory.stat({ bigint: true });
    if (
      saveIdentity(pinned) !== expectedParentIdentity ||
      saveIdentity(pinned) !==
        saveIdentity(await fs.lstat(parent, { bigint: true }))
    )
      refuse('changed');
    // On Linux anchor both sides of rename to the verified directory even if
    // a concurrent checkout replaces its path after the final check.
    const base =
      process.platform === 'linux' ? `/proc/self/fd/${directory.fd}` : parent;
    const destination = path.join(base, path.basename(file));
    const staging = path.join(base, `.qwen-managed-save-${uploadId}.tmp`);
    const lock = path.join(base, '.qwen-managed-save.lock');
    const before = await fs.lstat(destination, { bigint: true });
    if (!before.isFile()) refuse('changed');
    if ((await fs.realpath(file)) !== file) refuse('changed');
    await fs.mkdir(staging, { mode: 0o700 });
    owned = staging;
    const output = await fs.open(path.join(staging, uploadId), 'wx', 0o600);
    try {
      await verify();
      await claim(staging, lock);
      owned = lock;
      await verify();
      const original = await readOriginal(destination, expectedSha256);
      if (!unchanged(before, original)) refuse('hash_mismatch');
      const staged = await output.stat({ bigint: true });
      if (
        original.uid !== staged.uid ||
        original.gid !== staged.gid ||
        staged.nlink !== 1n
      )
        refuse('unsupported_content');
      await output.writeFile(bytes);
      await output.chmod(Number(original.mode & 0o777n));
      await output.sync();
      const ready = await output.stat({ bigint: true });
      await recordIdentity(saveIdentity(ready));
      await verify();
      const source = path.join(lock, uploadId);
      if (
        !(await fs.lstat(lock)).isDirectory() ||
        !unchanged(ready, await fs.lstat(source, { bigint: true }))
      )
        refuse('changed');
      if (!unchanged(original, await fs.lstat(destination, { bigint: true })))
        refuse('hash_mismatch');
      if ((await fs.realpath(file)) !== file) refuse('changed');
      publishing = true;
      await fs.rename(source, destination);
    } finally {
      await output.close();
    }
    await directory.sync();
    await verify();
    return undefined;
  } catch (error) {
    // From rename onward only reconciliation can distinguish a lost reply
    // from a failed write. Cleanup failures must not produce a receipt either.
    if (publishing) throw error;
    if (error instanceof WorkspaceFileError) return error.code;
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code && ['ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP'].includes(code)
      ? 'ssh_runtime_file_changed'
      : 'ssh_runtime_file_unavailable';
  } finally {
    try {
      if (owned) {
        if (process.platform !== 'linux') await verify();
        await clean(owned, uploadId);
      }
    } finally {
      await directory?.close();
    }
  }
}
