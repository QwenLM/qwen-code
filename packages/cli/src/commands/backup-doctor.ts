/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { pendingStaging } from '@qwen-code/serve/backup/directory.js';
import type { BackupService } from '@qwen-code/serve/backup/engine.js';
import { restoreMarker, restoreStagingPrefix } from './backup-restore.js';

const objectId = /^[0-9a-f]{32}$/u;

/** What each scan can report about itself. A publication scan counts staging
 *  names, stray entries shaped like snapshot IDs, and orphan object
 *  directories; a restore scan counts staging directories and how many carry
 *  an INCOMPLETE marker. Neither reports a count it could not have produced. */
type PublicationScan = {
  candidates: number;
  orphanCandidates: number | 'unknown';
};
type RestoreScan = { candidates: number; incompleteMarkers: number };
type ScanStopped = 'unsafe' | 'incomplete' | 'unsupported-platform';
type Layer =
  | 'parent'
  | 'staging'
  | 'repository'
  | 'objects'
  | 'snapshots'
  | 'blocks';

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
  if (!path.isAbsolute(root) || root.split(path.sep).includes('..'))
    return 'unsafe';
  const target = path.resolve(root);
  if (target === path.parse(target).root) return 'unsafe';
  // Absent, or a component that is not a directory: an argument to fix, not a
  // run to repeat. Reached only through the module boundary for a root the
  // command layer has already statted, so it needs no separate errno handling.
  if (!(await lstat(target).catch(() => undefined))?.isDirectory())
    return 'unsafe';
  // Refuse HOME, compared by resolved form. homedir() throws when HOME is unset
  // and the uid has no passwd entry, and returns an empty string for HOME="",
  // which is not a directory and must not be resolved against the working
  // directory. A relative spelling is resolved first, so it refuses the
  // directory the process would actually treat as home.
  let home: string | undefined;
  try {
    home = homedir();
  } catch {
    home = undefined;
  }
  // Comparing spellings as well would add no testable scope: a root that equals
  // an unresolvable HOME is absent, and absent roots are refused above, while
  // the symlinked-HOME case below needs the resolved form to see at all.
  if (
    home &&
    (await realpath(path.resolve(home)).catch(() => undefined)) === target
  )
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
      kind: Layer,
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
            // Prefix, not an exact shape: this is what the restore advice, the
            // cleanup warning and the user documentation all tell operators to
            // look for, so a leftover renamed by hand still counts.
            if (!name.startsWith(restoreStagingPrefix)) continue;
            counts.candidates++;
            // A marker can only live in a directory; a residue-shaped file has
            // none, and descending into it would abort the whole scan.
            if ((await lstat(path.join(dir, name))).isDirectory())
              await visit(dir, [name], 'staging');
          } else if (kind === 'staging') {
            if (name !== restoreMarker) continue;
            counts.incompleteMarkers++;
          } else if (
            kind === 'repository' &&
            (name === 'objects' || name === 'snapshots')
          ) {
            await visit(dir, [name], name);
          } else if (kind === 'objects' && objectId.test(name)) {
            // Storage never stats an object directory no manifest references,
            // so a stray entry here is invisible to it and only this scan can
            // see it. Descend into a real directory; count anything else, since
            // skipping it would silently clear a residue signal.
            if ((await lstat(path.join(dir, name))).isDirectory())
              await visit(dir, [name], 'blocks');
            else counts.candidates++;
          } else if (pendingStaging.test(name)) {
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
    // The scan could not finish: a component is unreadable, vanished, or is a
    // link where a directory was expected. A root the operator should not have
    // named is refused above, before any counting.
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
  const publicationResidue =
    repository === undefined
      ? 'unsupported-oss'
      : await scan(repository, false, listingComplete ? seen : undefined);
  const restoreResidue =
    restoreParent === undefined
      ? 'not-requested'
      : await scan(restoreParent, true);
  // Both refusals fail the verdict but ask for different things of the
  // operator: "unsafe" means fix the argument, "incomplete" means a component
  // could not be read. The listing has its own line above, because
  // "incomplete" there would collide with integrity's own use of the word.
  for (const [arm, value] of [
    ['publication', publicationResidue],
    ['restore parent', restoreResidue],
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
    (typeof publicationResidue === 'object'
      ? !publicationResidue.candidates &&
        publicationResidue.orphanCandidates === 0
      : publicationResidue === 'unsupported-oss' ||
        publicationResidue === 'unsupported-platform') &&
    (typeof restoreResidue === 'object'
      ? !restoreResidue.candidates
      : restoreResidue === 'not-requested' ||
        restoreResidue === 'unsupported-platform');
  return {
    ok,
    integrity,
    verified,
    failedSnapshotIds,
    applicationRestart: 'not-checked',
    // Named apart from `publication`, which in this command family means the
    // publish mode of a restore: these two arms are residue scans.
    publicationResidue,
    restoreResidue,
    scope:
      'Read-only check of visible snapshots; missing history, restore policy and application restart are not covered, so a verified snapshot can still hold entries the current restore refuses. Residue counts are hints that may reflect an active operation and never mean safe deletion: publicationResidue.candidates counts staging names the publisher may still own plus any objects/ entry shaped like a snapshot ID that is not a directory, and an object directory counts as an orphan only when every entry is a single-link regular block, so empty, mixed or link-bearing residue is not reported. Each residue arm is either an object of counts or a string. Off Linux an arm that would otherwise scan reports "unsupported-platform", but a refused root is still "unsafe" on every platform, and an OSS repository\'s publication arm is still "unsupported-oss" on every platform. Publication residue additionally requires a directory repository; restoreResidue reports "not-requested" until --restore-parent is given and then counts its own `candidates` and `incompleteMarkers`, scanning any location kind, directory or OSS, because that scan never touches the provider. A refused root is "unsafe" and an unfinished scan "incomplete", both with no counts. Compare counts to zero rather than with greater-than: orphanCandidates is the string "unknown" when the snapshot listing stopped early, and "unknown" > 0 is false. A refused or unfinished arm fails the verdict; an unavailable one is disclosed without gating it. An unfinished arm discards the counts it collected, and stderr names only which arm stopped — not why, so an unreadable component, a vanished one and a symbolic link this tool refuses to follow all read as "did not finish" and have to be told apart by inspecting the tree.',
  };
}
