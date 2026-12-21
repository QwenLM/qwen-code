/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { constants, type BigIntStats } from 'node:fs';
import {
  open,
  readFile,
  readlink,
  statfs,
  type FileHandle,
} from 'node:fs/promises';
import { hasVerifiableInode } from '@qwen-code/serve/support/utils/conversation-directory-identity.js';

const OVERLAYFS_SUPER_MAGIC = 0x794c7630;
const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

function matches(stats: BigIntStats, device: number, inode: number): boolean {
  return (
    stats.isDirectory() &&
    stats.uid === BigInt(process.getuid!()) &&
    (stats.mode & 0o077n) === 0n &&
    stats.dev === BigInt(device) &&
    stats.ino === BigInt(inode)
  );
}

// fdinfo identifies the open kernel inode. OverlayFS getattr can report a
// different number, so compare each source only to observations of its kind.
async function kernelIdentity(
  handle: FileHandle,
  path: string,
): Promise<string | undefined> {
  const fd = handle.fd;
  if (fd < 0 || (await readlink(`/proc/self/fd/${fd}`)) !== path)
    return undefined;
  const info = await readFile(`/proc/self/fdinfo/${fd}`, 'utf8');
  const mount = /^mnt_id:\s*([1-9]\d*)$/m.exec(info)?.[1];
  const inode = /^ino:\s*([1-9]\d*)$/m.exec(info)?.[1];
  return mount && inode && handle.fd === fd ? `${mount}:${inode}` : undefined;
}

/** Optional Linux evidence held for the lifetime of one trusted directory binding. */
export class OverlayDirectoryPin {
  private constructor(
    private readonly handle: FileHandle,
    private readonly path: string,
    private readonly device: number,
    private readonly inode: number,
    private readonly identity: string,
  ) {}

  static async capture(
    path: string,
    { device, inode }: { device: number; inode: number },
  ): Promise<OverlayDirectoryPin | undefined> {
    if (process.platform !== 'linux' || !hasVerifiableInode(inode))
      return undefined;
    let handle: FileHandle | undefined;
    try {
      if ((await statfs(path)).type !== OVERLAYFS_SUPER_MAGIC) return undefined;
      handle = await open(path, flags);
      const identity = await kernelIdentity(handle, path);
      if (
        identity &&
        matches(await handle.stat({ bigint: true }), device, inode)
      ) {
        return new OverlayDirectoryPin(handle, path, device, inode, identity);
      }
    } catch {
      // A missing /proc or an exhausted descriptor table leaves strict checks in force.
    }
    await handle?.close().catch(() => undefined);
    return undefined;
  }

  /** The caller must still run its complete path validation against this observation. */
  async changedInode(): Promise<number | undefined> {
    let current: FileHandle | undefined;
    try {
      const stats = await this.handle.stat({ bigint: true });
      const inode = Number(stats.ino);
      if (
        inode === this.inode ||
        !hasVerifiableInode(inode) ||
        !matches(stats, this.device, inode)
      )
        return undefined;
      current = await open(this.path, flags);
      if (
        (await kernelIdentity(this.handle, this.path)) === this.identity &&
        (await kernelIdentity(current, this.path)) === this.identity &&
        matches(await current.stat({ bigint: true }), this.device, inode) &&
        matches(await this.handle.stat({ bigint: true }), this.device, inode)
      )
        return inode;
    } catch {
      // An unprovable change is never a reason to adopt the current path.
    } finally {
      await current?.close().catch(() => undefined);
    }
    return undefined;
  }

  close(): void {
    void this.handle.close().catch(() => undefined);
  }
}
