/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import * as fs from 'node:fs/promises';
import {
  isHarnessSessionFilename,
  sanitizeHarnessPath,
} from '@qwen-code/acp-protocol/transcript/index.js';
import { runWithConcurrency } from '../concurrency.js';
import type {
  PersistedSessionListCache,
  PersistedSessionListScope,
  PersistedSessionListSnapshot,
} from './persisted-session-list-cache.js';

const harnessDirStampByScope = new Map<string, string>();
const harnessStampBySnapshot = new WeakMap<
  PersistedSessionListSnapshot,
  string
>();
const HARNESS_STAMP_STAT_CONCURRENCY = 16;
const DIRTY_HARNESS_STAMP = '\0dirty';

function harnessStampScopeKey(scope: PersistedSessionListScope): string {
  return `${scope.runtimeBaseDir}\0${scope.workspaceCwd}\0${scope.archiveState}`;
}

function getHarnessDirForScope(scope: PersistedSessionListScope): string {
  const projectDir = path.join(
    scope.runtimeBaseDir,
    'projects',
    sanitizeHarnessPath(path.resolve(scope.workspaceCwd)),
  );
  return scope.archiveState === 'archived'
    ? path.join(projectDir, 'archive')
    : projectDir;
}

/**
 * Pure-JS freshness stamp over top-level `<uuid>.jsonl` files in the Harness
 * project directory (`projects/<harnessBucket>/`). Skips Rust scanning and
 * subdirectories (such as `chats/`).
 */
export async function readHarnessProjectDirStamp(
  harnessDir: string,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  let names: string[];
  try {
    names = await fs.readdir(harnessDir);
  } catch (error) {
    signal?.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return 'missing';
    }
    return `err:${Date.now()}`;
  }
  signal?.throwIfAborted();
  const matching = names.filter((name) => isHarnessSessionFilename(name));
  if (matching.length === 0) {
    return 'empty';
  }
  matching.sort();
  const entries = new Array<string | undefined>(matching.length);
  await runWithConcurrency(
    matching.map((name, index) => ({ name, index })),
    HARNESS_STAMP_STAT_CONCURRENCY,
    async ({ name, index }) => {
      try {
        const stats = await fs.lstat(path.join(harnessDir, name));
        if (!stats.isFile() || stats.isSymbolicLink()) return;
        entries[index] =
          `${name}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
      } catch {
        // File vanished or unreadable; omitted from stamp so next check sees delta.
      }
    },
    { signal },
  );
  signal?.throwIfAborted();
  const stamped = entries.filter(
    (entry): entry is string => entry !== undefined,
  );
  return stamped.length === 0 ? 'empty' : stamped.join('\n');
}

export function deleteHarnessDirStampForScope(
  scope: PersistedSessionListScope,
): void {
  harnessDirStampByScope.delete(harnessStampScopeKey(scope));
}

export function markHarnessDirStampDirtyForScope(
  scope: PersistedSessionListScope,
): void {
  const scopeKey = harnessStampScopeKey(scope);
  if (harnessDirStampByScope.has(scopeKey)) {
    harnessDirStampByScope.set(scopeKey, DIRTY_HARNESS_STAMP);
  }
}

export function clearHarnessDirStampsForTest(): void {
  harnessDirStampByScope.clear();
}

export function propagateHarnessStamp(
  previous: PersistedSessionListSnapshot,
  next: PersistedSessionListSnapshot,
): void {
  const prevStamp = harnessStampBySnapshot.get(previous);
  if (prevStamp !== undefined) {
    harnessStampBySnapshot.set(next, prevStamp);
  }
}

export function attachHarnessPreScanStamp(
  snapshot: PersistedSessionListSnapshot,
  stamp: string | undefined,
): void {
  if (stamp !== undefined) {
    harnessStampBySnapshot.set(snapshot, stamp);
  }
}

export async function isHarnessScopeStampFresh(
  cache: PersistedSessionListCache,
  scope: PersistedSessionListScope,
  signal?: AbortSignal,
): Promise<boolean> {
  const scopeKey = harnessStampScopeKey(scope);
  const prevStamp = harnessDirStampByScope.get(scopeKey);
  const currentStamp = await readHarnessProjectDirStamp(
    getHarnessDirForScope(scope),
    signal,
  );
  signal?.throwIfAborted();
  if (prevStamp === undefined || prevStamp !== currentStamp) {
    harnessDirStampByScope.delete(scopeKey);
    cache.invalidate(scope);
    return false;
  }
  return true;
}

export async function prepareHarnessListLookup(
  cache: PersistedSessionListCache,
  scope: PersistedSessionListScope,
  harnessDir: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const scopeKey = harnessStampScopeKey(scope);
  const harnessStamp = await readHarnessProjectDirStamp(harnessDir, signal);
  signal?.throwIfAborted();
  const prevStamp = harnessDirStampByScope.get(scopeKey);
  if (prevStamp !== undefined && prevStamp !== harnessStamp) {
    harnessDirStampByScope.delete(scopeKey);
    cache.invalidate(scope);
  }
  return harnessStamp;
}

export function commitHarnessSnapshotStamp(
  scope: PersistedSessionListScope,
  snapshotRef: PersistedSessionListSnapshot,
  fallbackStamp: string | undefined,
): void {
  const snapshotStamp =
    harnessStampBySnapshot.get(snapshotRef) ?? fallbackStamp;
  if (snapshotStamp !== undefined) {
    harnessDirStampByScope.set(harnessStampScopeKey(scope), snapshotStamp);
  }
}
