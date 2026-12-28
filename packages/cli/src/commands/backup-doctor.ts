/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { constants } from 'node:fs';
import { open, opendir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { BackupService } from '@qwen-code/serve/backup/engine.js';

const pending = /^\.pending-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

async function scan(root: string, restore: boolean) {
  if (process.platform !== 'linux') return 'unsupported';
  const counts = { candidates: 0, incompleteMarkers: 0 };
  try {
    if (!path.isAbsolute(root) || root === '/' || path.resolve(root) !== root)
      return 'unsafe';
    const home = await stat(homedir());
    async function visit(
      parent: string,
      parts: string[],
      kind: string,
    ): Promise<void> {
      // Pin each component so a concurrent rename cannot redirect the next open.
      const handle = await open(
        path.join(parent, parts[0]),
        constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY,
      );
      try {
        const dir = `/proc/self/fd/${handle.fd}`;
        if (parts.length > 1) return await visit(dir, parts.slice(1), kind);
        const current = await handle.stat();
        if (current.dev === home.dev && current.ino === home.ino)
          throw new Error();
        for await (const entry of await opendir(dir)) {
          const { name } = entry;
          if (kind === 'parent') {
            if (!/^\.qwen-restore-[a-zA-Z0-9]{6}$/.test(name)) continue;
            counts.candidates++;
            await visit(dir, [name], 'staging');
          } else if (kind === 'staging') {
            if (name !== 'INCOMPLETE') continue;
            if (!entry.isFile()) throw new Error();
            counts.incompleteMarkers++;
          } else if (
            kind === 'repository' &&
            (name === 'objects' || name === 'snapshots')
          ) {
            await visit(dir, [name], name);
          } else if (kind === 'objects' && /^[0-9a-f]{32}$/.test(name)) {
            await visit(dir, [name], 'blocks');
          } else if (kind !== 'objects' && pending.test(name)) {
            if (!entry.isFile()) throw new Error();
            counts.candidates++;
          }
        }
      } finally {
        await handle.close();
      }
    }
    await visit(
      '/',
      root.slice(1).split('/'),
      restore ? 'parent' : 'repository',
    );
    return counts;
  } catch {
    return 'incomplete';
  }
}

export async function diagnoseBackup(
  service: BackupService,
  repository?: string,
  restoreParent?: string,
) {
  let verified = 0;
  const failedSnapshotIds: string[] = [];
  let listingComplete = false;
  try {
    for await (const id of service.snapshotIds(true)) {
      try {
        for await (const file of service.restoreStream(id)) {
          for await (const chunk of file.chunks) chunk.fill(0);
        }
        verified++;
      } catch {
        failedSnapshotIds.push(id);
      }
    }
    listingComplete = true;
  } catch {
    // Preserve completed checks without exposing provider diagnostics.
  }
  const publication =
    repository === undefined
      ? 'unsupported-oss'
      : await scan(repository, false);
  const restore =
    restoreParent === undefined
      ? 'not-requested'
      : await scan(restoreParent, true);
  const integrity = !listingComplete
    ? 'incomplete'
    : failedSnapshotIds.length
      ? 'failed'
      : verified
        ? 'verified'
        : 'empty';
  const ok =
    integrity === 'verified' &&
    (typeof publication === 'object'
      ? !publication.candidates
      : publication === 'unsupported-oss') &&
    (typeof restore === 'object'
      ? !restore.candidates
      : restore === 'not-requested');
  return {
    ok,
    integrity,
    listingComplete,
    verified,
    failedSnapshotIds,
    applicationRestart: 'not-checked',
    publication,
    restore,
    scope:
      'Visible snapshots only. Orphans and missing history not checked. Staging candidates may be active; do not assume safe deletion.',
  };
}
