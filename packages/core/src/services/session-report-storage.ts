/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import lockfile from 'proper-lockfile';

const REPORT_SESSION_ID_PATTERN = /^[0-9a-f-]{32,36}(-agent-[a-z0-9_.-]+)?$/i;

export function reportDraftPathIfAddressable(
  projectDir: string,
  id: string,
): string | undefined {
  if (!REPORT_SESSION_ID_PATTERN.test(id)) return undefined;
  const key = id.length === 36 ? id.toLowerCase() : id;
  return path.join(projectDir, 'report-drafts', `${key}.json`);
}

export function reportDraftPath(projectDir: string, id: string) {
  const file = reportDraftPathIfAddressable(projectDir, id);
  if (!file) throw new Error('Invalid report session');
  return file;
}

export function reportDirectory(file: string) {
  const dir = path.dirname(file);
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error('Invalid report directory');
  return stat;
}

function draftTempEntries(
  file: string,
  entries = fs.readdirSync(path.dirname(file), { withFileTypes: true }),
) {
  const dir = path.dirname(file);
  const prefix = `${path.basename(file)}.`;
  return entries
    .filter(
      (entry) =>
        entry.name.startsWith(prefix) &&
        /^[0-9a-f]{12}\.tmp$/.test(entry.name.slice(prefix.length)),
    )
    .map((entry) => ({
      entry,
      path: path.join(dir, entry.name),
    }));
}

export function hasReportDraftTemps(file: string) {
  try {
    return reportDirectory(file) && draftTempEntries(file).length > 0;
  } catch {
    return true;
  }
}

export function hasReportDraftState(file: string) {
  try {
    if (!reportDirectory(file)) return false;
    if (fs.lstatSync(file, { throwIfNoEntry: false })) return true;
    return draftTempEntries(file).length > 0;
  } catch {
    return true;
  }
}

export async function removeReportDraftTemps(
  file: string,
  assertCanRemove?: () => void,
) {
  const entries = await fs.promises.readdir(path.dirname(file), {
    withFileTypes: true,
  });
  for (const { entry, path: tempPath } of draftTempEntries(file, entries)) {
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    assertCanRemove?.();
    try {
      fs.unlinkSync(tempPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

async function acquireDraftLock(file: string, waitForRelease: boolean) {
  const parent = reportDirectory(file);
  if (!parent) throw new Error('Missing report directory');
  let compromised = false;
  const lockPath = `${file}.lock`;
  const release = await lockfile.lock(file, {
    realpath: false,
    retries: waitForRelease
      ? // Deletion must outlive proper-lockfile's default 10s stale window.
        { retries: 25, minTimeout: 500, maxTimeout: 500 }
      : { retries: 20, minTimeout: 10, maxTimeout: 100 },
    onCompromised: () => {
      compromised = true;
    },
  });
  const lockDirectory = fs.lstatSync(lockPath);
  const held = () => {
    if (compromised) return false;
    try {
      const current = reportDirectory(file);
      const currentLock = fs.lstatSync(lockPath, { throwIfNoEntry: false });
      return (
        current?.dev === parent.dev &&
        current.ino === parent.ino &&
        currentLock?.isDirectory() === true &&
        currentLock.dev === lockDirectory.dev &&
        currentLock.ino === lockDirectory.ino
      );
    } catch {
      return false;
    }
  };
  return {
    assertHeld() {
      if (!held()) {
        compromised = true;
        throw new Error('Report lock lost');
      }
    },
    async release() {
      if (held()) await release();
      else compromised = true;
    },
  };
}

function removeEmptyDraftDir(file: string) {
  try {
    fs.rmdirSync(path.dirname(file));
  } catch {
    // The directory is no longer empty or was already removed.
  }
}

function withReleaseDirCleanup<
  T extends Awaited<ReturnType<typeof acquireDraftLock>>,
>(file: string, lock: T) {
  return {
    assertHeld: () => lock.assertHeld(),
    async release() {
      try {
        await lock.release();
      } finally {
        removeEmptyDraftDir(file);
      }
    },
  };
}

export async function lockDraft(file: string) {
  const dir = path.dirname(file);
  let createdDir = false;
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (!reportDirectory(file)) {
        await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
        createdDir = true;
      }
      const lock = await acquireDraftLock(file, false);
      return createdDir ? withReleaseDirCleanup(file, lock) : lock;
    } catch (error) {
      lastError = error;
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        if (createdDir) removeEmptyDraftDir(file);
        throw error;
      }
    }
  }
  if (createdDir) removeEmptyDraftDir(file);
  throw lastError;
}

export async function lockDraftForCleanup(file: string) {
  // A first save uses this directory to take the same lock.
  let createdDir = false;
  try {
    if (!reportDirectory(file)) {
      createdDir =
        (await fs.promises.mkdir(path.dirname(file), {
          recursive: true,
          mode: 0o700,
        })) !== undefined;
    }
    const lock = await acquireDraftLock(file, true);
    return createdDir ? withReleaseDirCleanup(file, lock) : lock;
  } catch (error) {
    if (createdDir) removeEmptyDraftDir(file);
    throw error;
  }
}
