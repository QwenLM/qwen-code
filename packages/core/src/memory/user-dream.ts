/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import lockfile from 'proper-lockfile';
import { planUserBatch } from './dream-batch-planner.js';
import { readMemoryUsage } from './usage-ledger.js';
import type { Config } from '../config/config.js';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  diffDreamSnapshots,
  dreamRelativePaths,
  restoreFailedDreamChanges,
  snapshotDreamFiles,
  validateDreamSnapshotChanges,
  type AutoMemoryDreamResult,
  type DreamSnapshotEntry,
} from './dream.js';
import {
  buildDreamCompactionReport,
  countShortenedDreamEntries,
  emptyCompactionPlan,
  formatDreamCompactionSummary,
  measureDreamCompaction,
} from './dream-compaction.js';
import {
  applyDreamOperations,
  type AppliedDreamOperations,
  DREAM_OPERATIONS_FILENAME,
} from './dream-operations.js';
import { rebuildAutoMemoryIndexAtRoot } from './indexer.js';
import {
  getMemoryBaseDir,
  getUserAutoMemoryMetadataPath,
  getUserAutoMemoryRoot,
} from './paths.js';
import { scanUserAutoMemoryTopicDocuments } from './scan.js';
import { ensureUserAutoMemoryScaffold } from './store.js';
import {
  AUTO_MEMORY_SCHEMA_VERSION,
  type UserAutoMemoryDreamStatus,
  type UserAutoMemoryMetadata,
} from './types.js';
import { planUserAutoMemoryDreamByAgent } from './user-dream-agent-planner.js';

const debugLogger = createDebugLogger('AUTO_MEMORY_USER_DREAM');

const DEFAULT_USER_DREAM_DIRTY_MUTATIONS = 10;
export const DEFAULT_USER_DREAM_MIN_HOURS = 24;
export const DEFAULT_USER_DREAM_FAILURE_BACKOFF_HOURS = 1;
const DEFAULT_USER_DREAM_DOCUMENT_LIMIT = 120;

const METADATA_LOCK_OPTIONS: lockfile.LockOptions = {
  realpath: false,
  retries: { retries: 8, minTimeout: 25, maxTimeout: 500, factor: 2 },
  stale: 10_000,
};

interface UserMemoryMutationState {
  metadata: UserAutoMemoryMetadata;
  documentCount: number;
}

const USER_DREAM_STATUSES = new Set<UserAutoMemoryDreamStatus>([
  'idle',
  'pending',
  'running',
  'updated',
  'noop',
  'failed',
  'cancelled',
]);

function isValidTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function defaultUserMetadata(now: Date): UserAutoMemoryMetadata {
  const timestamp = now.toISOString();
  return {
    version: AUTO_MEMORY_SCHEMA_VERSION,
    createdAt: timestamp,
    updatedAt: timestamp,
    dirtyMutations: 0,
    status: 'idle',
  };
}

async function ensureUserMetadata(now: Date): Promise<void> {
  await fs.mkdir(getMemoryBaseDir(), { recursive: true });
  try {
    await fs.writeFile(
      getUserAutoMemoryMetadataPath(),
      `${JSON.stringify(defaultUserMetadata(now), null, 2)}\n`,
      { encoding: 'utf-8', flag: 'wx' },
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

export async function readUserAutoMemoryMetadata(
  now = new Date(),
): Promise<UserAutoMemoryMetadata> {
  await ensureUserMetadata(now);
  const metadataPath = getUserAutoMemoryMetadataPath();
  const raw = await fs.readFile(metadataPath, 'utf-8');
  let value: Partial<UserAutoMemoryMetadata>;
  try {
    const parsed = JSON.parse(raw) as unknown;
    value =
      parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Partial<UserAutoMemoryMetadata>)
        : {};
  } catch {
    value = {};
  }
  if (
    value.version !== AUTO_MEMORY_SCHEMA_VERSION ||
    !isValidTimestamp(value.createdAt) ||
    !isValidTimestamp(value.updatedAt) ||
    !Number.isSafeInteger(value.dirtyMutations) ||
    value.dirtyMutations! < 0 ||
    typeof value.status !== 'string' ||
    !USER_DREAM_STATUSES.has(value.status as UserAutoMemoryDreamStatus) ||
    (value.pendingReason !== undefined &&
      value.pendingReason !== 'dirty_mutations' &&
      value.pendingReason !== 'document_limit') ||
    (value.lastDreamAt !== undefined && !isValidTimestamp(value.lastDreamAt)) ||
    (value.lastAttemptAt !== undefined &&
      !isValidTimestamp(value.lastAttemptAt))
  ) {
    const replacement = defaultUserMetadata(now);
    await atomicWriteFile(
      metadataPath,
      `${JSON.stringify(replacement, null, 2)}\n`,
      { encoding: 'utf-8' },
    );
    return replacement;
  }
  if (
    value.batchRound !== undefined &&
    (!Number.isSafeInteger(value.batchRound) || value.batchRound < 0)
  )
    delete value.batchRound;
  return value as UserAutoMemoryMetadata;
}

async function mutateUserMetadata(
  now: Date,
  mutate: (metadata: UserAutoMemoryMetadata) => void,
): Promise<UserAutoMemoryMetadata> {
  await ensureUserMetadata(now);
  const metadataPath = getUserAutoMemoryMetadataPath();
  const release = await lockfile.lock(metadataPath, METADATA_LOCK_OPTIONS);
  try {
    const metadata = await readUserAutoMemoryMetadata(now);
    mutate(metadata);
    metadata.updatedAt = now.toISOString();
    await atomicWriteFile(
      metadataPath,
      `${JSON.stringify(metadata, null, 2)}\n`,
      { encoding: 'utf-8' },
    );
    return metadata;
  } finally {
    await release().catch(() => {});
  }
}

async function countUserDocuments(): Promise<number> {
  // Fail soft like every other caller of this scan. Both callers sit on paths
  // that must not throw: recordUserAutoMemoryMutation runs on every user
  // memory write, and completeUserAutoMemoryDream persists the throttle
  // timestamp — an unreadable subdirectory would break the write path and lose
  // the timestamp, so the next dream would not be throttled either. A count of
  // 0 is the conservative reading: it cannot claim a document_limit that was
  // never measured. Logged because the 0 is otherwise indistinguishable from
  // an empty corpus.
  return (
    await scanUserAutoMemoryTopicDocuments().catch((error: unknown) => {
      debugLogger.error('User memory document count scan failed:', error);
      return [];
    })
  ).length;
}

function pendingReason(
  dirtyMutations: number,
  documentCount: number,
): UserAutoMemoryMetadata['pendingReason'] {
  if (documentCount >= DEFAULT_USER_DREAM_DOCUMENT_LIMIT) {
    return 'document_limit';
  }
  if (dirtyMutations >= DEFAULT_USER_DREAM_DIRTY_MUTATIONS) {
    return 'dirty_mutations';
  }
  return undefined;
}

export async function recordUserAutoMemoryMutation(
  now = new Date(),
): Promise<UserMemoryMutationState> {
  const documentCount = await countUserDocuments();
  const metadata = await mutateUserMetadata(now, (current) => {
    current.dirtyMutations += 1;
    current.pendingReason = pendingReason(
      current.dirtyMutations,
      documentCount,
    );
    if (current.status !== 'running') {
      current.status = current.pendingReason ? 'pending' : 'idle';
    }
  });
  return { metadata, documentCount };
}

export async function markUserAutoMemoryDreamRunning(
  now = new Date(),
): Promise<UserAutoMemoryMetadata> {
  return mutateUserMetadata(now, (metadata) => {
    metadata.status = 'running';
  });
}

export async function completeUserAutoMemoryDream(
  dirtyAtStart: number,
  result: AutoMemoryDreamResult,
  now = new Date(),
): Promise<UserAutoMemoryMetadata> {
  const documentCount = await countUserDocuments();
  return mutateUserMetadata(now, (metadata) => {
    metadata.dirtyMutations = Math.max(
      0,
      metadata.dirtyMutations -
        Math.min(dirtyAtStart, result.reviewedUserTopics ?? dirtyAtStart),
    );
    metadata.lastDreamAt = now.toISOString();
    metadata.batchRound = (metadata.batchRound ?? 0) + 1;
    metadata.pendingReason = pendingReason(
      metadata.dirtyMutations,
      documentCount,
    );
    metadata.status = metadata.pendingReason
      ? 'pending'
      : result.touchedTopics.length > 0
        ? 'updated'
        : 'noop';
  });
}

export async function failUserAutoMemoryDream(
  status: 'failed' | 'cancelled',
  now = new Date(),
): Promise<UserAutoMemoryMetadata> {
  return mutateUserMetadata(now, (metadata) => {
    metadata.status = status;
    metadata.lastAttemptAt = now.toISOString();
  });
}

export async function runManagedUserAutoMemoryDream(
  projectRoot: string,
  config: Config,
  abortSignal?: AbortSignal,
): Promise<AutoMemoryDreamResult> {
  await ensureUserAutoMemoryScaffold();
  const memoryRoot = getUserAutoMemoryRoot();
  await fs.rm(path.join(memoryRoot, DREAM_OPERATIONS_FILENAME), {
    force: true,
  });
  const before = await snapshotDreamFiles(memoryRoot, 'user', undefined, true);
  const metadata = await readUserAutoMemoryMetadata();
  const batch = planUserBatch(
    before,
    await readMemoryUsage(memoryRoot),
    metadata.batchRound ?? 0,
    DEFAULT_USER_DREAM_DOCUMENT_LIMIT,
  );
  const beforePlan = await measureDreamCompaction(memoryRoot, 'user');
  let agent;
  try {
    agent = await planUserAutoMemoryDreamByAgent(
      config,
      projectRoot,
      abortSignal,
      {
        batch: batch.prompt,
        compactionPlan: beforePlan ?? emptyCompactionPlan(),
      },
    );
  } catch (error) {
    const partial = await snapshotDreamFiles(memoryRoot, 'user').catch(
      () => undefined,
    );
    if (partial) {
      await restoreFailedDreamChanges(memoryRoot, before, partial, undefined, {
        skipPreviouslyInvalid: true,
      });
    }
    await fs
      .rm(path.join(memoryRoot, DREAM_OPERATIONS_FILENAME), { force: true })
      .catch(() => {});
    throw error;
  }
  let operations: AppliedDreamOperations;
  let after: Map<string, DreamSnapshotEntry>;
  const writtenPaths = dreamRelativePaths(
    memoryRoot,
    agent.filesWritten ?? agent.filesTouched,
  );
  try {
    const written = await snapshotDreamFiles(memoryRoot, 'user');
    try {
      validateDreamSnapshotChanges(before, written, writtenPaths);
      validateDreamSnapshotChanges(before, written, undefined, {
        skipPreviouslyInvalid: true,
      });
    } catch (validationError) {
      await restoreFailedDreamChanges(
        memoryRoot,
        before,
        written,
        writtenPaths,
      );
      await restoreFailedDreamChanges(memoryRoot, before, written, undefined, {
        skipPreviouslyInvalid: true,
      });
      throw validationError;
    }
    abortSignal?.throwIfAborted();
    operations = await applyDreamOperations(
      memoryRoot,
      before,
      abortSignal,
      undefined,
      batch.archive,
    );
    after = await snapshotDreamFiles(memoryRoot, 'user');
    for (const deletedPath of operations.deletedPaths) {
      writtenPaths.add(deletedPath);
    }
  } catch (error) {
    await fs
      .rm(path.join(memoryRoot, DREAM_OPERATIONS_FILENAME), { force: true })
      .catch(() => {});
    throw error;
  }
  const changes = diffDreamSnapshots(before, after, writtenPaths);
  if (!abortSignal?.aborted) {
    await rebuildAutoMemoryIndexAtRoot(memoryRoot, 'user');
  }
  const reviewedCount = [
    ...dreamRelativePaths(memoryRoot, [
      ...(agent.filesRead ?? []),
      ...agent.filesTouched,
    ]),
  ].filter((key) => before.has(key) && !/^pinned\//i.test(key)).length;
  const afterPlan = await measureDreamCompaction(memoryRoot, 'user');
  const shortenedEntries = countShortenedDreamEntries(
    before,
    after,
    writtenPaths,
  );
  const compactionReport =
    beforePlan && afterPlan
      ? buildDreamCompactionReport({
          beforePlan,
          afterPlan,
          shortenedEntries,
          mergedEntries: operations.dedupedEntries,
          deletedEntries: changes.deletedEntries,
        })
      : undefined;
  const result: AutoMemoryDreamResult = {
    ...changes,
    ...(!batch.coversAll && {
      reviewedUserTopics: Math.max(reviewedCount, batch.batchSize),
    }),
    dedupedEntries: operations.dedupedEntries,
    splitEntries: operations.splitEntries,
    shortenedEntries,
    ...(compactionReport && {
      deferredEntries: compactionReport.deferredEntries,
      compactionReport,
    }),
    systemMessage: compactionReport
      ? formatDreamCompactionSummary(
          'Managed User Memory dream',
          compactionReport,
        )
      : 'Managed User Memory dream: compaction metrics unavailable.',
  };

  return result;
}
