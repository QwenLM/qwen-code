/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  lstat,
  mkdir,
  mkdtemp,
  rm,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { hasVerifiableInode } from '@qwen-code/qwen-code-core/utils/file-identity.js';
import type {
  BackupFile,
  BackupStreamFile,
} from '@qwen-code/serve/backup/engine.js';
import { importManagedBackupStream } from '@qwen-code/serve/backup/managed.js';
import { validateManagedLocalH2RestorePath } from '@qwen-code/serve/managed-local-state.js';
import { openNoFollowRegularFileForRead } from '@qwen-code/serve/no-follow-open.js';

export const restoreStagingPrefix = '.qwen-restore-';

/** Written inside a staging directory until the restore publishes and cleans
 *  up. The doctor counts it, so the name is shared rather than restated. */
export const restoreMarker = 'INCOMPLETE';

/** A restore stages here, beside its destination. mkdtemp appends exactly six
 *  characters drawn from [0-9A-Za-z]. The read-only doctor counts staging
 *  directories through this pattern, so a prefix change that left the doctor
 *  behind would hide residue as a healthy repository. */
export const restoreStaging = new RegExp(
  `^\\${restoreStagingPrefix}[0-9A-Za-z]{6}$`,
);

export const restoreAdvice =
  'If interrupted, do not use the destination or .qwen-restore-* staging directories. Retry into a new directory and inspect leftovers before manual removal';

// Node rename can replace an empty directory. Only a known unsupported
// operation or a spawn error before the child ran permits fallback; an
// ambiguous child exit may mean it committed.
function publish(staged: string, target: string) {
  if (process.platform !== 'linux') return false;
  const result = spawnSync(
    '/usr/bin/python3',
    [
      '-I',
      '-S',
      '-c',
      `import ctypes, errno, os, sys
rename = getattr(ctypes.CDLL(None, use_errno=True), 'renameat2', None)
if rename is None:
    sys.exit(77)
if rename(-100, os.fsencode(sys.argv[1]), -100, os.fsencode(sys.argv[2]), 1):
    sys.exit(77 if ctypes.get_errno() in (errno.ENOSYS, errno.EINVAL, errno.EOPNOTSUPP) else 1)`,
      staged,
      target,
    ],
    { env: {}, cwd: '/', stdio: 'ignore' },
  );
  if (result.error || result.status === 77) return false;
  if (result.status !== 0) throw new Error('Exclusive publication failed');
  return true;
}

async function directoryGuard(dir: string) {
  const identity = await lstat(dir, { bigint: true });
  if (!identity.isDirectory() || !hasVerifiableInode(identity.ino))
    throw new Error('Expected a verifiable directory');
  return async () => {
    const stat = await lstat(dir, { bigint: true });
    if (
      !hasVerifiableInode(stat.ino) ||
      stat.dev !== identity.dev ||
      stat.ino !== identity.ino
    )
      throw new Error('Restore directory changed');
  };
}

async function* readRestoredFile(name: string): AsyncGenerator<Uint8Array> {
  const opened = await openNoFollowRegularFileForRead(name);
  if (!opened.ok) throw new Error('Expected regular restore file');
  try {
    if (opened.stat.nlink !== 1) throw new Error('Linked restore file');
    yield* opened.handle.createReadStream({ autoClose: false });
  } finally {
    await opened.handle.close();
  }
}

type RestoredFile = { path: string; digest: string };

async function restoreFiles(
  root: string,
  files: AsyncIterable<BackupStreamFile> | BackupFile[] | RestoredFile[],
  staged: string,
) {
  const checkRoot = await directoryGuard(root);
  const directories = new Map<string, typeof checkRoot>();
  const verified: RestoredFile[] = [];
  for await (const file of files) {
    const parts = file.path.split('/');
    const name = parts.pop()!;
    let dir = root;
    await checkRoot();
    for (const part of parts) {
      dir = path.join(dir, part);
      const check = directories.get(dir);
      if (check) {
        await check();
      } else {
        await mkdir(dir, { mode: 0o700 });
        directories.set(dir, await directoryGuard(dir));
      }
    }
    const output = path.join(dir, name);
    const hash = createHash('sha256');
    async function* contents() {
      if ('digest' in file) {
        yield* readRestoredFile(path.join(staged, file.path));
      } else if ('data' in file) {
        hash.update(file.data);
        yield file.data;
      } else {
        for await (const chunk of file.chunks) {
          hash.update(chunk);
          yield chunk;
        }
      }
    }
    await writeFile(output, contents(), { flag: 'wx', mode: 0o600 });
    const digest = 'digest' in file ? file.digest : hash.digest('hex');
    const readback = createHash('sha256');
    for await (const chunk of readRestoredFile(output)) readback.update(chunk);
    if (readback.digest('hex') !== digest)
      throw new Error('Restored bytes differ from snapshot');
    verified.push({ path: file.path, digest });
  }
  return verified;
}

export async function restoreBackup(
  destination: string,
  files:
    | AsyncIterable<BackupStreamFile>
    | BackupFile[]
    | { managed: () => AsyncIterable<BackupStreamFile> },
) {
  const target = path.resolve(destination);
  // The importer checks the staging path, not the final H2 JDBC path.
  if ('managed' in files) await validateManagedLocalH2RestorePath(target);
  const staging = await mkdtemp(
    path.join(path.dirname(target), restoreStagingPrefix),
  );
  const staged = path.join(staging, 'data');
  let checkStaging: Awaited<ReturnType<typeof directoryGuard>>;
  try {
    checkStaging = await directoryGuard(staging);
  } catch (error) {
    // No files have been staged yet. Only remove an empty directory if
    // its identity could not be established.
    await rmdir(staging).catch(() => {});
    throw error;
  }
  const marker = path.join(staging, restoreMarker);
  let markerCreated = false;
  let incomplete = false;
  let published = false;
  let checkData;
  try {
    await mkdir(staged, { mode: 0o700 });
    checkData = await directoryGuard(staged);
    let fallback: () => Promise<unknown>;
    if ('managed' in files) {
      await importManagedBackupStream(staged, files.managed());
      fallback = () => importManagedBackupStream(target, files.managed());
    } else {
      const verified = await restoreFiles(staged, files, staged);
      fallback = () => restoreFiles(target, verified, staged);
    }
    await checkStaging();
    await checkData();
    if (publish(staged, target)) {
      checkData = undefined;
      published = true;
      return 'atomic-no-replace';
    }

    await writeFile(marker, `${JSON.stringify(target)}\n${restoreAdvice}.\n`, {
      flag: 'wx',
      mode: 0o600,
    });
    markerCreated = true;
    await mkdir(target, { mode: 0o700 });
    incomplete = true;
    const checkTarget = await directoryGuard(target);
    process.stderr.write(`Non-atomic restore in progress. ${restoreAdvice}.\n`);
    await fallback();
    await checkTarget();
    incomplete = false;
    published = true;
    return 'exclusive-non-atomic';
  } finally {
    try {
      await checkStaging();
      if (checkData) {
        await checkData();
        await rm(staged, { recursive: true });
      }
      if (!incomplete) {
        if (markerCreated) await unlink(marker);
        await rmdir(staging);
      }
    } catch {
      process.stderr.write(
        `Restore ${published ? 'completed' : 'failed'}; staging cleanup failed. Inspect .qwen-restore-* directories.\n`,
      );
    }
  }
}
