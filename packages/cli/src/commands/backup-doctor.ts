/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { constants } from 'node:fs';
import { lstat, open, opendir } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { pendingStaging } from '@qwen-code/serve/backup/directory.js';
import type { BackupService } from '@qwen-code/serve/backup/engine.js';

const objectId = /^[0-9a-f]{32}$/;

/** A scan result: counts for the arm that ran, or why no counts exist. Each
 *  arm carries only the counts it can populate, so `orphanCandidates` belongs
 *  to a publication scan and `incompleteMarkers` to a restore scan. */
type Scan =
  | {
      candidates: number;
      incompleteMarkers: number;
      orphanCandidates?: number | 'unknown';
    }
  | 'unsafe'
  | 'incomplete'
  | 'unsupported-platform';

async function scan(
  root: string,
  restore: boolean,
  seen?: ReadonlySet<string>,
): Promise<Scan> {
  let target: string;
  try {
    if (!path.isAbsolute(root) || root.split(path.sep).includes('..'))
      return 'unsafe';
    target = path.resolve(root);
    if (target === path.parse(target).root) return 'unsafe';
    // Compare the spelling before the platform gate so the guard cannot vanish
    // when HOME exists only as a string.
    if (target === path.resolve(homedir())) return 'unsafe';
  } catch {
    return 'unsafe';
  }
  // Residue scanning pins each component through /proc/self/fd and is
  // implemented and verified on Linux only. Elsewhere report it and keep the
  // snapshot verdict, which does not depend on the platform.
  if (process.platform !== 'linux') return 'unsupported-platform';
  const counts = { candidates: 0, incompleteMarkers: 0 };
  let orphanCandidates = 0;
  try {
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
        let unreferenced = kind === 'blocks' && !!seen && !seen.has(parts[0]);
        let hasBlock = false;
        for await (const entry of await opendir(dir)) {
          const { name } = entry;
          if (unreferenced) {
            if (!objectId.test(name)) {
              unreferenced = false;
            } else {
              const block = await lstat(path.join(dir, name));
              unreferenced = block.isFile() && block.nlink === 1;
              hasBlock = true;
            }
          }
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
          } else if (kind === 'objects' && objectId.test(name)) {
            await visit(dir, [name], 'blocks');
          } else if (!restore && pendingStaging.test(name)) {
            if (!entry.isFile()) throw new Error();
            counts.candidates++;
          }
        }
        if (unreferenced && hasBlock) orphanCandidates++;
      } finally {
        await handle.close();
      }
    }
    await visit(
      '/',
      target.slice(1).split('/'),
      restore ? 'parent' : 'repository',
    );
    return restore
      ? counts
      : { ...counts, orphanCandidates: seen ? orphanCandidates : 'unknown' };
  } catch {
    // The scan could not finish: an unreadable, vanished or link-bearing
    // component. A root the tool refuses to scan is reported before this.
    return 'incomplete';
  }
}

export async function diagnoseBackup(
  service: Pick<BackupService, 'snapshotIds' | 'restoreStream'>,
  repository?: string,
  restoreParent?: string,
) {
  let verified = 0;
  const failedSnapshotIds: string[] = [];
  const seen = repository ? new Set<string>() : undefined;
  let listingComplete = false;
  try {
    for await (const id of service.snapshotIds(true)) {
      seen?.add(id);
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
      : await scan(repository, false, listingComplete ? seen : undefined);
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
  // A publication scan gates on its staging candidates and orphan candidates;
  // a restore scan gates on its staging candidates, whose INCOMPLETE marker
  // count is diagnostic detail — a marker only exists inside a counted
  // directory, so gating on it again would be unreachable code.
  // An unavailable scan is disclosed, never mistaken for a finding; an unsafe
  // or incomplete scan still fails closed.
  const ok =
    integrity === 'verified' &&
    (typeof publication === 'object'
      ? !publication.candidates && publication.orphanCandidates === 0
      : publication === 'unsupported-oss' ||
        publication === 'unsupported-platform') &&
    (typeof restore === 'object'
      ? !restore.candidates
      : restore === 'not-requested' || restore === 'unsupported-platform');
  return {
    ok,
    integrity,
    verified,
    failedSnapshotIds,
    applicationRestart: 'not-checked',
    publication,
    restore,
    scope:
      'Verified every referenced byte of visible snapshots only; missing history, restore policy and application restart are not checked. Staging and orphan counts are hints that may reflect an active operation and never mean safe deletion: an object directory counts only when every entry is a single-link regular block, so empty, mixed or link-bearing residue is not reported. Residue scanning is Linux-only for directories and absent for OSS; an unavailable scan never gates the verdict.',
  };
}
