/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import lockfile from 'proper-lockfile';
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
  analyzeDreamCompactionSafe,
  buildDreamCompactionReport,
  countShortenedDreamEntries,
  emptyCompactionPlan,
  evaluateDreamCompactionPressure,
  formatDreamCompactionSummary,
  measureDreamCompaction,
  type DreamCompactionPlan,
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
  type UserAutoMemoryCompactionReason,
  type UserAutoMemoryDreamStatus,
  type UserAutoMemoryMetadata,
  type UserAutoMemoryPendingReason,
  type UserAutoMemorySchedulingReason,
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

const USER_DREAM_PENDING_REASONS = new Set<UserAutoMemoryPendingReason>([
  'dirty_mutations',
  'document_limit',
]);

const USER_DREAM_COMPACTION_REASONS = new Set<UserAutoMemoryCompactionReason>([
  'oversized_bodies',
  'index_omissions',
  'topic_growth',
]);

export function getUserAutoMemorySchedulingReason(
  metadata: Pick<UserAutoMemoryMetadata, 'pendingReason' | 'compactionReason'>,
): UserAutoMemorySchedulingReason | undefined {
  return metadata.pendingReason ?? metadata.compactionReason;
}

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
      !USER_DREAM_PENDING_REASONS.has(value.pendingReason)) ||
    (value.compactionReason !== undefined &&
      !USER_DREAM_COMPACTION_REASONS.has(value.compactionReason)) ||
    (value.lastDreamAt !== undefined && !isValidTimestamp(value.lastDreamAt)) ||
    (value.lastAttemptAt !== undefined &&
      !isValidTimestamp(value.lastAttemptAt)) ||
    (value.lastDreamLibraryFingerprint !== undefined &&
      typeof value.lastDreamLibraryFingerprint !== 'string') ||
    (value.lastDreamActiveTopicCount !== undefined &&
      (!Number.isSafeInteger(value.lastDreamActiveTopicCount) ||
        value.lastDreamActiveTopicCount < 0)) ||
    (value.consecutiveFailures !== undefined &&
      (!Number.isSafeInteger(value.consecutiveFailures) ||
        value.consecutiveFailures < 0)) ||
    (value.lastFailedFingerprint !== undefined &&
      typeof value.lastFailedFingerprint !== 'string')
  ) {
    const replacement = defaultUserMetadata(now);
    await atomicWriteFile(
      metadataPath,
      `${JSON.stringify(replacement, null, 2)}\n`,
      { encoding: 'utf-8' },
    );
    return replacement;
  }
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
): UserAutoMemoryPendingReason | undefined {
  if (documentCount >= DEFAULT_USER_DREAM_DOCUMENT_LIMIT) {
    return 'document_limit';
  }
  if (dirtyMutations >= DEFAULT_USER_DREAM_DIRTY_MUTATIONS) {
    return 'dirty_mutations';
  }
  return undefined;
}

function applyPendingReasons(
  metadata: UserAutoMemoryMetadata,
  dirtyMutations: number,
  documentCount: number,
  compactionPlan?: DreamCompactionPlan,
): UserAutoMemorySchedulingReason | undefined {
  const legacyReason = pendingReason(dirtyMutations, documentCount);
  if (legacyReason) {
    metadata.pendingReason = legacyReason;
    delete metadata.compactionReason;
    return legacyReason;
  }
  delete metadata.pendingReason;
  const pressure = compactionPlan
    ? evaluateDreamCompactionPressure(compactionPlan, metadata)
    : undefined;
  if (pressure) {
    metadata.compactionReason = pressure;
    return pressure;
  }
  delete metadata.compactionReason;
  return undefined;
}

export async function recordUserAutoMemoryMutation(
  now = new Date(),
): Promise<UserMemoryMutationState> {
  const documentCount = await countUserDocuments();
  const compactionPlan =
    documentCount > 0 && documentCount < DEFAULT_USER_DREAM_DOCUMENT_LIMIT
      ? await analyzeDreamCompactionSafe(getUserAutoMemoryRoot(), 'user')
      : undefined;
  const metadata = await mutateUserMetadata(now, (current) => {
    current.dirtyMutations += 1;
    const activeReason = applyPendingReasons(
      current,
      current.dirtyMutations,
      documentCount,
      compactionPlan,
    );
    if (current.status !== 'running') {
      current.status = activeReason ? 'pending' : 'idle';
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
  const compactionPlan =
    documentCount > 0
      ? await measureDreamCompaction(getUserAutoMemoryRoot(), 'user')
      : undefined;
  return mutateUserMetadata(now, (metadata) => {
    metadata.dirtyMutations = Math.max(
      0,
      metadata.dirtyMutations - dirtyAtStart,
    );
    metadata.lastDreamAt = now.toISOString();
    const fingerprint =
      result.libraryFingerprint ?? compactionPlan?.fingerprint;
    if (fingerprint !== undefined) {
      metadata.lastDreamLibraryFingerprint = fingerprint;
    }
    const activeTopics =
      result.compactionReport?.after.activeTopics ??
      compactionPlan?.metrics.activeTopics;
    if (activeTopics !== undefined) {
      metadata.lastDreamActiveTopicCount = activeTopics;
    }
    metadata.consecutiveFailures = 0;
    delete metadata.lastFailedFingerprint;
    const activeReason = applyPendingReasons(
      metadata,
      metadata.dirtyMutations,
      documentCount,
      compactionPlan,
    );
    metadata.status = activeReason
      ? 'pending'
      : result.touchedTopics.length > 0
        ? 'updated'
        : 'noop';
  });
}

export async function failUserAutoMemoryDream(
  status: 'failed' | 'cancelled',
  now = new Date(),
  failedFingerprint?: string,
): Promise<UserAutoMemoryMetadata> {
  return mutateUserMetadata(now, (metadata) => {
    metadata.status = status;
    metadata.lastAttemptAt = now.toISOString();
    // A metadata write failure needs backoff but is not a failed Dream on a
    // known library. Only measured failures contribute to the retry cap.
    if (status === 'failed' && failedFingerprint !== undefined) {
      // A failure on a different library starts a fresh streak: carrying the
      // previous count over would leave the changed library a single attempt
      // before retry_limit caps it.
      metadata.consecutiveFailures =
        metadata.lastFailedFingerprint !== failedFingerprint
          ? 1
          : (metadata.consecutiveFailures ?? 0) + 1;
      metadata.lastFailedFingerprint = failedFingerprint;
    }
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
  const before = await snapshotDreamFiles(memoryRoot, 'user');
  const originalRoot = await fs.realpath(memoryRoot).catch(() => undefined);
  const beforePlan = await measureDreamCompaction(memoryRoot, 'user');
  let agent;
  try {
    agent = await planUserAutoMemoryDreamByAgent(
      config,
      projectRoot,
      abortSignal,
      // Planning tolerates an unmeasured library; reporting does not.
      { compactionPlan: beforePlan ?? emptyCompactionPlan() },
    );
  } catch (error) {
    const partial = await snapshotDreamFiles(memoryRoot, 'user').catch(
      () => undefined,
    );
    if (partial) {
      await restoreFailedDreamChanges(memoryRoot, before, partial, undefined, {
        skipPreviouslyInvalid: true,
        originalRoot,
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
        { originalRoot },
      );
      await restoreFailedDreamChanges(memoryRoot, before, written, undefined, {
        skipPreviouslyInvalid: true,
        originalRoot,
      });
      throw validationError;
    }
    abortSignal?.throwIfAborted();
    operations = await applyDreamOperations(memoryRoot, before, abortSignal);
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
  // Unmeasured is not zero: never report or persist the fallback plan.
  const afterPlan = await measureDreamCompaction(memoryRoot, 'user');
  const shortenedEntries = countShortenedDreamEntries(
    before,
    after,
    writtenPaths,
  );
  const compactionReport =
    afterPlan && beforePlan
      ? buildDreamCompactionReport({
          beforePlan,
          afterPlan,
          shortenedEntries,
          mergedEntries: operations.dedupedEntries,
          archivedEntries: operations.archivedEntries,
        })
      : undefined;
  const result: AutoMemoryDreamResult = {
    ...changes,
    dedupedEntries: operations.dedupedEntries,
    splitEntries: operations.splitEntries,
    archivedEntries: operations.archivedEntries,
    shortenedEntries,
    ...(afterPlan &&
      compactionReport && {
        deferredEntries: compactionReport.deferredEntries,
        compactionReport,
        libraryFingerprint: afterPlan.fingerprint,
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
