/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import {
  isUnverifiableIdentityError,
  openNoFollow,
} from '@qwen-code/qwen-code-core/noFollowOpen';

export type NoFollowRegularFileOpenResult =
  | { ok: true; handle: FileHandle; stat: Stats }
  | {
      ok: false;
      kind: 'missing' | 'symlink' | 'non-regular' | 'unverifiable';
    };

export async function openNoFollowRegularFileForRead(
  file: string,
): Promise<NoFollowRegularFileOpenResult> {
  let handle: FileHandle | undefined;
  try {
    handle = await openNoFollow(file, { nonBlocking: true });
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
    if (isUnverifiableIdentityError(error)) {
      return { ok: false, kind: 'unverifiable' };
    }
    if (code === 'EISDIR' || code === 'ENXIO') {
      return { ok: false, kind: 'non-regular' };
    }
    throw error;
  }
}
