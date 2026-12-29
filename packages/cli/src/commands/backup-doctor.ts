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
import { restoreMarker, restoreStaging } from './backup-restore.js';

const objectId = /^[0-9a-f]{32}$/u;

/** What each scan can report about itself. A publication scan counts staging
 *  names and orphan object directories; a restore scan counts staging
 *  directories and how many carry an INCOMPLETE marker. Neither reports a
 *  count it could not have produced. */
type PublicationScan = {
  candidates: number;
  orphanCandidates: number | 'unknown';
};
type RestoreScan = { candidates: number; incompleteMarkers: number };
type ScanStopped = 'unsafe' | 'incomplete' | 'unsupported-platform';

async function scan(
  root: string,
  restore: true,
): Promise<RestoreScan | ScanStopped>;
async function scan(
  root: string,
  restore: false,
  seen: ReadonlySet<string> | undefined,
): Promise<PublicationScan | ScanStopped>;
async function scan(
  root: string,
  restore: boolean,
  seen?: ReadonlySet<string>,
): Promise<PublicationScan | RestoreScan | ScanStopped> {
  let target: string;
  try {
    if (!path.isAbsolute(root) || root.split(path.sep).includes('..'))
      return 'unsafe';
    target = path.resolve(root);
  } catch {
    return 'unsafe';
  }
  if (target === path.parse(target).root) return 'unsafe';
  // Refuse HOME by spelling. homedir() throws when HOME is unset and the uid
  // has no passwd entry, and returns an empty string for HOME="", either of
  // which would otherwise refuse every root or compare against the cwd.
  let home: string | undefined;
  try {
    home = homedir();
  } catch {
    home = undefined;
  }
  if (home && path.isAbsolute(home) && target === path.resolve(home))
    return 'unsafe';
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
            if (!restoreStaging.test(name)) continue;
            counts.candidates++;
            await visit(dir, [name], 'staging');
          } else if (kind === 'staging') {
            if (name !== restoreMarker) continue;
            if (!entry.isFile()) throw new Error();
            counts.incompleteMarkers++;
          } else if (
            kind === 'repository' &&
            (name === 'objects' || name === 'snapshots')
          ) {
            await visit(dir, [name], name);
          } else if (kind === 'objects' && objectId.test(name)) {
            await visit(dir, [name], 'blocks');
          } else if (pendingStaging.test(name)) {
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
      ? {
          candidates: counts.candidates,
          incompleteMarkers: counts.incompleteMarkers,
        }
      : {
          candidates: counts.candidates,
          orphanCandidates: seen ? orphanCandidates : 'unknown',
        };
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
    // Provider diagnostics stay undisclosed, but a directory operator is told
    // on stderr that the snapshot set was only partly examined — the JSON
    // cannot say more than "incomplete", and this command family already
    // reports per-item problems there.
    if (repository !== undefined)
      process.stderr.write('Backup snapshot listing stopped early.\n');
  }
  const publication =
    repository === undefined
      ? 'unsupported-oss'
      : await scan(repository, false, listingComplete ? seen : undefined);
  const restore =
    restoreParent === undefined
      ? 'not-requested'
      : await scan(restoreParent, true);
  // Both refusals fail the verdict but ask for different things of the
  // operator: "unsafe" means fix the argument, "incomplete" means the
  // filesystem moved and the run is worth repeating.
  for (const [arm, value] of [
    ['publication', publication],
    ['restore parent', restore],
  ] as const)
    if (value === 'unsafe' || value === 'incomplete')
      process.stderr.write(
        `Backup ${arm} residue scan ${
          value === 'unsafe' ? 'refused its root' : 'did not finish'
        }.\n`,
      );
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
  // An unavailable scan is disclosed without gating; a refused or unfinished
  // scan fails closed.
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
      'Read-only check of visible snapshots; missing history, restore policy and application restart are not covered, so a verified snapshot can still hold entries the current restore refuses. Staging and orphan counts are hints that may reflect an active operation and never mean safe deletion; an object directory counts only when every entry is a single-link regular block, so empty, mixed or link-bearing residue is not reported. Counts exist only where a scan ran: restore staging is scanned only with --restore-parent, publication residue only on Linux directory repositories and not on OSS. A refused ("unsafe") or unfinished ("incomplete") scan fails the verdict; an unavailable one is disclosed without gating it.',
  };
}
