/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { constants as fsConstants, type Stats } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';

function noFollowOpenFlags(): number {
  return (
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0)
  );
}

export type NoFollowRegularFileOpenResult =
  | { ok: true; handle: FileHandle; stat: Stats }
  | { ok: false; kind: 'missing' | 'symlink' | 'non-regular' };

export async function openNoFollowRegularFileForRead(
  file: string,
): Promise<NoFollowRegularFileOpenResult> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(file, noFollowOpenFlags());
    const stat = await handle.stat();
    if (!stat.isFile()) {
      await handle.close().catch(() => {});
      return { ok: false, kind: 'non-regular' };
    }
    return { ok: true, handle, stat };
  } catch (error) {
    await handle?.close().catch(() => {});
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { ok: false, kind: 'missing' };
    if (code === 'ELOOP') return { ok: false, kind: 'symlink' };
    if (code === 'EISDIR' || code === 'ENXIO') {
      return { ok: false, kind: 'non-regular' };
    }
    throw error;
  }
}
