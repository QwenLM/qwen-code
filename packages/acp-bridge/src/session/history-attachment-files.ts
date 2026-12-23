/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs, type BigIntStats } from 'node:fs';
import * as path from 'node:path';
import {
  isSameFileIdentity,
  isUnverifiableIdentityError,
  openNoFollowWithParentIdentity,
  readRangeAsync,
} from '@qwen-code/qwen-code-core/noFollowOpen';

export class HistoryAttachmentUnsafeError extends Error {
  constructor() {
    super('Unsafe session attachment storage');
    this.name = 'HistoryAttachmentUnsafeError';
  }
}

export interface HistoryAttachmentRoot {
  root: string;
  anchor: string;
}

function assertUnchanged(before: BigIntStats, after: BigIntStats): void {
  if (
    !isSameFileIdentity(before, after) ||
    before.mode !== after.mode ||
    before.nlink !== after.nlink ||
    before.size !== after.size ||
    before.ctimeNs !== after.ctimeNs ||
    before.mtimeNs !== after.mtimeNs
  ) {
    throw new HistoryAttachmentUnsafeError();
  }
}

async function recheck(file: string): Promise<BigIntStats> {
  try {
    return await fs.lstat(file, { bigint: true });
  } catch {
    // Once observed, a vanished entry is a change, not a fallback miss.
    throw new HistoryAttachmentUnsafeError();
  }
}

async function verifyDirectories(
  chain: Map<string, BigIntStats>,
  directory: string,
): Promise<void> {
  for (const [dir, before] of chain) {
    const after = await recheck(dir);
    if (dir === path.dirname(directory) || dir === directory) {
      assertUnchanged(before, after);
    } else if (!after.isDirectory() || !isSameFileIdentity(before, after)) {
      throw new HistoryAttachmentUnsafeError();
    }
  }
}

async function withHistoryDirectory<T>(
  { root, anchor }: HistoryAttachmentRoot,
  sessionId: string,
  operation: (directory: string) => Promise<T>,
): Promise<T | undefined> {
  const suffix = path.relative(anchor, root);
  if (path.isAbsolute(suffix) || suffix.split(path.sep).includes('..')) {
    throw new HistoryAttachmentUnsafeError();
  }
  const chain = new Map<string, BigIntStats>();
  let directory = '';
  try {
    // Resolve system aliases such as macOS /var only above the trusted base.
    const parent = await fs.realpath(path.dirname(anchor));
    const base = path.join(parent, path.basename(anchor));
    directory = path.join(
      base,
      suffix,
      `session-${encodeURIComponent(sessionId)}`,
    );
    let current = parent;
    for (const part of path.relative(parent, directory).split(path.sep)) {
      current = path.join(current, part);
      const stat = await fs.lstat(current, { bigint: true });
      if (!stat.isDirectory() || !stat.ino) {
        throw new HistoryAttachmentUnsafeError();
      }
      chain.set(current, stat);
      // Recheck the configured path as well if an ancestor was an alias.
      if (current === base && anchor !== base) chain.set(anchor, stat);
    }
    const resolved = await fs.realpath(directory);
    const parentDir = path.dirname(directory);
    const expectedParent = chain.get(parentDir) ?? (await recheck(parentDir));
    const resolvedParent = await recheck(path.dirname(resolved));
    if (
      !resolvedParent.isDirectory() ||
      !isSameFileIdentity(expectedParent, resolvedParent)
    ) {
      throw new HistoryAttachmentUnsafeError();
    }
    // A case-insensitive lookup can reach the stored ID before its turn.
    if (path.basename(resolved) !== path.basename(directory)) {
      if (
        (await fs.readdir(path.dirname(directory))).includes(
          path.basename(directory),
        )
      ) {
        throw new HistoryAttachmentUnsafeError();
      }
      return undefined;
    }
    return await operation(directory);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (
      code === 'ELOOP' ||
      code === 'EAGAIN' ||
      code === 'ENOTDIR' ||
      isUnverifiableIdentityError(error)
    ) {
      throw new HistoryAttachmentUnsafeError();
    }
    throw error;
  } finally {
    await verifyDirectories(chain, directory);
  }
}

async function attachmentStat(file: string, maxBytes: number) {
  const stat = await recheck(file);
  if (
    !stat.isFile() ||
    stat.nlink !== 1n ||
    !stat.ino ||
    stat.size > maxBytes
  ) {
    throw new HistoryAttachmentUnsafeError();
  }
  return stat;
}

export async function listHistoryFiles(
  root: HistoryAttachmentRoot,
  sessionId: string,
  maxBytes: number,
  accept: (name: string) => boolean,
) {
  return withHistoryDirectory(root, sessionId, async (directory) => {
    const files = new Map<string, BigIntStats>();
    for (const name of await fs.readdir(directory)) {
      if (!accept(name)) continue;
      const file = path.join(directory, name);
      files.set(name, await attachmentStat(file, maxBytes));
    }
    for (const [name, before] of files) {
      assertUnchanged(before, await recheck(path.join(directory, name)));
    }
    return files;
  });
}

export async function readHistoryFile(
  root: HistoryAttachmentRoot,
  sessionId: string,
  name: string,
  maxBytes: number,
): Promise<Buffer | undefined> {
  return withHistoryDirectory(root, sessionId, async (directory) => {
    // Attachment IDs are case-sensitive even on case-insensitive volumes.
    if (!(await fs.readdir(directory)).includes(name)) return undefined;
    const file = path.join(directory, name);
    const before = await attachmentStat(file, maxBytes);
    try {
      const handle = await openNoFollowWithParentIdentity(file, {
        nonBlocking: true,
      });
      try {
        assertUnchanged(before, await handle.stat({ bigint: true }));
        const data = Buffer.alloc(Number(before.size));
        const count = await readRangeAsync(handle, data, data.length, 0);
        if (
          count !== data.length ||
          (await handle.read(Buffer.alloc(1), 0, 1, count)).bytesRead !== 0
        ) {
          throw new HistoryAttachmentUnsafeError();
        }
        assertUnchanged(before, await handle.stat({ bigint: true }));
        return data;
      } finally {
        await handle.close();
      }
    } catch {
      // A known primary file owns its name even if opening or reading fails.
      throw new HistoryAttachmentUnsafeError();
    } finally {
      assertUnchanged(before, await recheck(file));
    }
  });
}
