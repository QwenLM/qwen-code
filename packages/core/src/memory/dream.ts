/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import type { Config } from '../config/config.js';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import {
  AUTO_MEMORY_INDEX_FILENAME,
  getAutoMemoryRoot,
  getMemoryRootTrustedAnchor,
  type ProjectMemoryOwner,
} from './paths.js';
import { listTrustedMemoryMarkdownFiles } from './trusted-memory-filesystem.js';
import { planManagedAutoMemoryDreamByAgent } from './dreamAgentPlanner.js';
import { prepareDreamBaseline } from './dream-baseline.js';
import {
  rebuildManagedAutoMemoryIndex,
  rebuildProjectMemoryIndexLocked,
} from './indexer.js';
import {
  markProjectMemoryIndexPendingLocked,
  updateProjectMemoryMetadata,
  withProjectMemoryCommit,
} from './project-commit.js';
import { ensureAutoMemoryScaffold } from './store.js';
import type { AutoMemoryType } from './types.js';
import { logMemoryDream, MemoryDreamEvent } from '../telemetry/index.js';
import * as path from 'node:path';
import {
  parseAutoMemoryTopicDocument,
  validateStructuredAutoMemoryDocument,
} from './scan.js';
import { scanMemoryMetadataMigrationCandidates } from './metadata-migration.js';
import {
  applyDreamOperations,
  type AppliedDreamOperations,
  DREAM_OPERATIONS_FILENAME,
} from './dream-operations.js';
import {
  buildDreamCompactionReport,
  countShortenedDreamEntries,
  emptyCompactionPlan,
  formatDreamCompactionSummary,
  isProtectedDreamRelativePath,
  measureDreamCompaction,
  type DreamCompactionReport,
} from './dream-compaction.js';

export interface AutoMemoryDreamResult {
  touchedTopics: AutoMemoryType[];
  createdEntries: number;
  updatedEntries: number;
  deletedEntries: number;
  dedupedEntries: number;
  splitEntries: number;
  archivedEntries?: number;
  shortenedEntries?: number;
  deferredEntries?: number;
  keywordBackfilled: number;
  compactionReport?: DreamCompactionReport;
  libraryFingerprint?: string;
  /**
   * True when the on-disk corpus changed in ways the reported counters do
   * not cover: the dream agent holds a shell, so an unreported write or
   * delete never reaches the (agent-reported) counters, and MEMORY.md is
   * excluded from the snapshots entirely. Drives the fail-closed index
   * rebuild; the counters stay agent-attributed.
   */
  hasFilesystemChanges?: boolean;
  commitBaseline?: () => Promise<void>;
  systemMessage?: string;
}

export interface DreamSnapshotEntry {
  content: string;
  bodyChars: number;
  type?: AutoMemoryType;
  keywordCount: number;
  valid: boolean;
}

export async function snapshotDreamFiles(
  memoryRoot: string,
  scope: 'project' | 'user' = 'project',
  owner?: ProjectMemoryOwner,
): Promise<Map<string, DreamSnapshotEntry>> {
  // Enumerate through the trusted helper every other memory scanner uses: a
  // directory named `*.md` or an unreadable file must not fail the whole
  // dream with EISDIR/EACCES, and a symlinked entry must never contribute
  // out-of-root bytes to the snapshot. Only the user-owned root may itself
  // be a symlink (dotfiles layout) — a symlinked in-repo project root is
  // refused, matching the scan and write paths.
  const files = await listTrustedMemoryMarkdownFiles(
    memoryRoot,
    getMemoryRootTrustedAnchor(memoryRoot, owner),
    AUTO_MEMORY_INDEX_FILENAME,
    { followRootSymlink: scope === 'user' },
  );
  const snapshot = new Map<string, DreamSnapshotEntry>();
  await Promise.all(
    files.map(async ({ relativePath, resolvedPath }) => {
      let content: string;
      try {
        content = await fs.readFile(resolvedPath, 'utf-8');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'EACCES') return;
        throw error;
      }

      let parsed: ReturnType<typeof parseAutoMemoryTopicDocument> = null;
      try {
        parsed = parseAutoMemoryTopicDocument(
          path.join(memoryRoot, relativePath),
          content,
          0,
          relativePath,
          scope,
        );
      } catch {
        parsed = null;
      }
      snapshot.set(relativePath, {
        content,
        bodyChars: parsed?.body.length ?? content.length,
        type: parsed?.type,
        keywordCount: parsed?.keywords.length ?? 0,
        valid: validateStructuredAutoMemoryDocument(content).valid,
      });
    }),
  );
  return snapshot;
}

export function diffDreamSnapshots(
  before: Map<string, DreamSnapshotEntry>,
  after: Map<string, DreamSnapshotEntry>,
  includedPaths?: ReadonlySet<string>,
): {
  touchedTopics: AutoMemoryType[];
  createdEntries: number;
  updatedEntries: number;
  deletedEntries: number;
  keywordBackfilled: number;
} {
  let createdEntries = 0;
  let updatedEntries = 0;
  let deletedEntries = 0;
  let keywordBackfilled = 0;
  const touchedTopics = new Set<AutoMemoryType>();

  for (const [relativePath, entry] of after) {
    if (includedPaths && !includedPaths.has(relativePath)) continue;
    const previous = before.get(relativePath);
    if (!previous) {
      createdEntries += 1;
      if (entry.type) touchedTopics.add(entry.type);
    } else if (previous.content !== entry.content) {
      updatedEntries += 1;
      if (entry.type) touchedTopics.add(entry.type);
      if (previous.keywordCount === 0 && entry.keywordCount > 0) {
        keywordBackfilled += 1;
      }
    }
  }
  for (const [relativePath, entry] of before) {
    if (includedPaths && !includedPaths.has(relativePath)) continue;
    if (!after.has(relativePath)) {
      deletedEntries += 1;
      if (entry.type) touchedTopics.add(entry.type);
    }
  }

  return {
    touchedTopics: [...touchedTopics],
    createdEntries,
    updatedEntries,
    deletedEntries,
    keywordBackfilled,
  };
}

type DreamViolation = {
  relativePath: string;
  reason: 'invalid' | 'protected' | 'protected-deleted';
};

function collectInvalidOrProtectedDreamChanges(
  before: Map<string, DreamSnapshotEntry>,
  after: Map<string, DreamSnapshotEntry>,
  includedPaths?: ReadonlySet<string>,
  options: { skipPreviouslyInvalid?: boolean } = {},
): DreamViolation[] {
  const violations: DreamViolation[] = [];
  for (const [relativePath, entry] of after) {
    if (includedPaths && !includedPaths.has(relativePath)) continue;
    const previous = before.get(relativePath);
    if (
      isProtectedDreamRelativePath(relativePath) &&
      previous?.content !== entry.content
    ) {
      violations.push({ relativePath, reason: 'protected' });
      continue;
    }
    // A document already invalid before the run is not this run's failure —
    // skipping it keeps pre-existing junk (or a concurrent writer's
    // half-saved file) from failing every dream. Only the unfiltered pass
    // skips: a path the agent reported writing is held to the strict guard,
    // because repairing invalid documents is the dream's job.
    if (options.skipPreviouslyInvalid && previous && !previous.valid) {
      continue;
    }
    if (previous?.content !== entry.content && !entry.valid) {
      violations.push({ relativePath, reason: 'invalid' });
    }
  }
  // The loop above only sees files that survived, so a protected file this run
  // removed would escape the guard: sweep the pre-run snapshot as well.
  for (const relativePath of before.keys()) {
    if (after.has(relativePath)) continue;
    if (includedPaths && !includedPaths.has(relativePath)) continue;
    if (isProtectedDreamRelativePath(relativePath)) {
      violations.push({ relativePath, reason: 'protected-deleted' });
    }
  }
  return violations;
}

export function validateDreamSnapshotChanges(
  before: Map<string, DreamSnapshotEntry>,
  after: Map<string, DreamSnapshotEntry>,
  includedPaths?: ReadonlySet<string>,
  options: { skipPreviouslyInvalid?: boolean } = {},
): void {
  const [first] = collectInvalidOrProtectedDreamChanges(
    before,
    after,
    includedPaths,
    options,
  );
  if (!first) return;
  if (first.reason === 'protected-deleted') {
    throw new Error(
      `Dream attempted to delete protected memory: ${first.relativePath}`,
    );
  }
  if (first.reason === 'protected') {
    throw new Error(
      `Dream attempted to modify protected memory: ${first.relativePath}`,
    );
  }
  throw new Error(
    `Dream produced an invalid memory document: ${first.relativePath}`,
  );
}

async function resolveRollbackFilePath(
  memoryRoot: string,
  relativePath: string,
): Promise<string | undefined> {
  const realRoot = await fs.realpath(memoryRoot).catch(() => undefined);
  if (!realRoot) return undefined;
  let current = realRoot;
  for (const segment of relativePath.split('/')) {
    current = path.join(current, segment);
    const stats = await fs.lstat(current).catch(() => undefined);
    if (!stats || stats.isSymbolicLink()) return undefined;
  }
  const resolved = await fs.realpath(current).catch(() => undefined);
  if (!resolved) return undefined;
  const rel = path.relative(realRoot, resolved);
  if (
    rel === '' ||
    rel === '..' ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    return undefined;
  }
  return resolved;
}

/**
 * Recreate the directories a failed run removed along with a protected file.
 * What may be written stays `resolveRollbackFilePath`'s decision: it rejects a
 * path that is still missing, a symlink, a file, or outside the memory root.
 */
async function restoreRemovedParentDirs(
  memoryRoot: string,
  relativeDir: string,
): Promise<void> {
  const realRoot = await fs.realpath(memoryRoot).catch(() => undefined);
  if (!realRoot) return;
  let current = realRoot;
  for (const segment of relativeDir.split('/')) {
    current = path.join(current, segment);
    const stats = await fs.lstat(current).catch(() => undefined);
    if (stats && !stats.isDirectory()) return;
    if (!stats) await fs.mkdir(current).catch(() => undefined);
  }
}

/**
 * Resolve where a protected file this run removed has to be recreated. A run
 * that removed the file with its directory gets that directory back, and the
 * result still passes the same symlink and containment checks as an existing
 * rollback target.
 */
async function resolveRemovedRollbackFilePath(
  memoryRoot: string,
  relativePath: string,
): Promise<string | undefined> {
  const segments = relativePath.split('/');
  const basename = segments.pop();
  if (!basename || segments.length === 0) return undefined;
  const parent = segments.join('/');
  await restoreRemovedParentDirs(memoryRoot, parent);
  const parentDir = await resolveRollbackFilePath(memoryRoot, parent);
  return parentDir && path.join(parentDir, basename);
}

/**
 * Restore any pre-dream originals that a failed or invalid Dream rewrite
 * corrupted, and clean up newly-created invalid files. Only touches a file if
 * its on-disk bytes still match the failed snapshot, so an edit landing after
 * that snapshot is never clobbered. A protected file changed during the run is
 * reverted even though its author is unknown: no runtime writer may touch
 * `pinned/`, and reverting is the only way to keep the pre-run bytes of a rule
 * that steers later sessions.
 */
export async function restoreFailedDreamChanges(
  memoryRoot: string,
  before: Map<string, DreamSnapshotEntry>,
  after: Map<string, DreamSnapshotEntry>,
  includedPaths?: ReadonlySet<string>,
  options: { skipPreviouslyInvalid?: boolean; originalRoot?: string } = {},
): Promise<void> {
  const violations = collectInvalidOrProtectedDreamChanges(
    before,
    after,
    includedPaths,
    options,
  );
  // Only recreate a missing root under the same parent seen before planning.
  // Never follow a replacement symlink into a different memory library.
  if (violations.length && options.originalRoot) {
    const parent = await fs
      .realpath(path.dirname(memoryRoot))
      .catch(() => null);
    if (parent === path.dirname(options.originalRoot)) {
      await fs.mkdir(memoryRoot).catch(() => undefined);
    }
    if (
      (await fs.realpath(memoryRoot).catch(() => null)) !== options.originalRoot
    ) {
      return;
    }
  }
  for (const { relativePath, reason } of violations) {
    if (reason === 'protected-deleted') {
      const removed = before.get(relativePath);
      if (!removed) continue;
      const removedPath = await resolveRemovedRollbackFilePath(
        memoryRoot,
        relativePath,
      );
      if (!removedPath) continue;
      // Recreate the file only while it is still absent, so a writer that
      // already restored it keeps its own bytes.
      const existing = await fs.lstat(removedPath).catch(() => undefined);
      if (existing) continue;
      await atomicWriteFile(removedPath, removed.content, {
        encoding: 'utf-8',
        noFollow: true,
      }).catch(() => {});
      continue;
    }
    const failedEntry = after.get(relativePath);
    if (!failedEntry) continue;
    const targetPath = await resolveRollbackFilePath(memoryRoot, relativePath);
    if (!targetPath) continue;
    const current = await fs.readFile(targetPath, 'utf-8').catch(() => null);
    if (current !== failedEntry.content) {
      // A concurrent writer updated the file after the snapshot — keep theirs.
      continue;
    }
    const previous = before.get(relativePath);
    if (previous) {
      await atomicWriteFile(targetPath, previous.content, {
        encoding: 'utf-8',
        noFollow: true,
      }).catch(() => {});
    } else {
      await fs.unlink(targetPath).catch(() => {});
    }
  }
}

export function dreamRelativePaths(
  memoryRoot: string,
  filePaths: readonly string[],
): Set<string> {
  const relativePaths = new Set<string>();
  for (const filePath of filePaths) {
    const relativePath = path.relative(
      memoryRoot,
      path.resolve(memoryRoot, filePath),
    );
    if (
      relativePath !== '' &&
      relativePath !== '..' &&
      !relativePath.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relativePath)
    ) {
      relativePaths.add(relativePath.split(path.sep).join('/'));
    }
  }
  return relativePaths;
}

async function runDreamByAgent(
  projectRoot: string,
  config: Config,
  abortSignal?: AbortSignal,
  options: {
    suppressChatRecording?: boolean;
    sessionIds?: readonly string[];
    projectMemoryOwner?: ProjectMemoryOwner;
    compactionDriven?: boolean;
  } = {},
): Promise<AutoMemoryDreamResult> {
  const owner = options.projectMemoryOwner;
  const memoryRoot = getAutoMemoryRoot(projectRoot, owner);
  await fs.rm(path.join(memoryRoot, DREAM_OPERATIONS_FILENAME), {
    force: true,
  });
  const before = await snapshotDreamFiles(memoryRoot, 'project', owner);
  const originalRoot = await fs.realpath(memoryRoot).catch(() => undefined);
  const baseline = options.sessionIds
    ? await prepareDreamBaseline(projectRoot, owner, before, options.sessionIds)
    : undefined;
  abortSignal?.throwIfAborted();
  const delta = baseline?.delta;
  const hasEmptyDelta =
    delta !== undefined &&
    !delta.changed.length &&
    !delta.removed.length &&
    !delta.transcripts.length;
  if (hasEmptyDelta && !options.compactionDriven) {
    return {
      ...diffDreamSnapshots(before, before),
      dedupedEntries: 0,
      splitEntries: 0,
      systemMessage: 'Project Dream skipped: no changed topics or transcripts.',
    };
  }
  // Analyzed after the no-delta skip so an early return does not pay for the
  // library scan, index build and fingerprint hash.
  const beforePlan = await measureDreamCompaction(memoryRoot, 'project', {
    owner,
  });
  let result;
  try {
    result = await planManagedAutoMemoryDreamByAgent(
      config,
      projectRoot,
      abortSignal,
      {
        suppressChatRecording: options.suppressChatRecording,
        projectMemoryOwner: owner,
        // Planning tolerates an unmeasured library; reporting does not.
        compactionPlan: beforePlan ?? emptyCompactionPlan(),
        ...(delta && !hasEmptyDelta && { delta }),
      },
    );
  } catch (error) {
    const partial = await snapshotDreamFiles(
      memoryRoot,
      'project',
      owner,
    ).catch(() => undefined);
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
  try {
    const written = await snapshotDreamFiles(memoryRoot, 'project', owner);
    const writtenPaths = dreamRelativePaths(
      memoryRoot,
      result.filesWritten ?? result.filesTouched,
    );
    try {
      validateDreamSnapshotChanges(before, written, writtenPaths);
      // Fail closed on the filesystem, not the agent's self-report: the dream
      // agent holds a shell, so a write it does not report (a heredoc with
      // broken frontmatter, an `rm`) still lands on disk. Validate every
      // document whose content changed, not only the reported paths — this
      // must fire BEFORE applyDreamOperations unlinks the merge sources.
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
    operations = await withProjectMemoryCommit(
      memoryRoot,
      async () => {
        const applied = await applyDreamOperations(
          memoryRoot,
          before,
          abortSignal,
          () => markProjectMemoryIndexPendingLocked(memoryRoot, owner),
        );
        if (applied.deletedPaths.length > 0) {
          await rebuildProjectMemoryIndexLocked(memoryRoot, owner);
        }
        return applied;
      },
      owner,
    );
    after = await snapshotDreamFiles(memoryRoot, 'project', owner);
    for (const deletedPath of operations.deletedPaths) {
      writtenPaths.add(deletedPath);
    }
    // The reported counters keep the agent-reported filter (unattributed
    // concurrent writes must not count as the dream's work), but the
    // rebuild gate needs the unfiltered diff.
    const changes = diffDreamSnapshots(before, after, writtenPaths);
    const observed = diffDreamSnapshots(before, after);
    // Unmeasured is not zero: never report or persist the fallback plan.
    const afterPlan = await measureDreamCompaction(memoryRoot, 'project', {
      owner,
    });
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
    return {
      ...changes,
      ...(baseline && {
        commitBaseline: () => baseline.commit(after, writtenPaths),
      }),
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
      hasFilesystemChanges:
        observed.createdEntries +
          observed.updatedEntries +
          observed.deletedEntries >
          0 ||
        // MEMORY.md is the snapshots' excluded filename, so the diff can
        // never see a hand-written index; its rebuild trigger comes from
        // the reported write set.
        writtenPaths.has(AUTO_MEMORY_INDEX_FILENAME),
      systemMessage: compactionReport
        ? formatDreamCompactionSummary(
            'Managed auto-memory dream (agent)',
            compactionReport,
          )
        : 'Managed auto-memory dream (agent): compaction metrics unavailable.',
    };
  } catch (error) {
    await fs
      .rm(path.join(memoryRoot, DREAM_OPERATIONS_FILENAME), { force: true })
      .catch(() => {});
    throw error;
  }
}

export async function runManagedAutoMemoryDream(
  projectRoot: string,
  now = new Date(),
  config?: Config,
  abortSignal?: AbortSignal,
  options: {
    trigger?: 'auto' | 'manual';
    sessionIds?: readonly string[];
    projectMemoryOwner?: ProjectMemoryOwner;
    recordMetadata?: boolean;
    suppressChatRecording?: boolean;
    // Manual runs pass the session so the metadata's same-session dedupe
    // (lastDreamSessionId / recentSessionIdsSinceDream) suppresses a
    // redundant auto-dream right after, matching writeDreamManualRunToMetadata.
    sessionId?: string;
    // Filled in by MemoryManager, which owns migrationStallCountByDomain. The
    // manual migration gate below has to honour the same stall exemption the
    // scheduled gates do, or a migration that gave up for this session would
    // keep refusing /dream while pointing the user at it.
    migrationStalled?: boolean;
    // Set when scheduled for compaction pressure (index omissions, oversized
    // bodies, or topic growth) so an empty incremental baseline delta does not
    // short-circuit compacting pre-existing backlog files.
    compactionDriven?: boolean;
  } = {},
): Promise<AutoMemoryDreamResult> {
  const owner = options.projectMemoryOwner ?? config?.getProjectMemoryOwner?.();
  await ensureAutoMemoryScaffold(projectRoot, now, owner);
  const t0 = Date.now();

  if (!config) {
    throw new Error(
      'Managed auto-memory dream requires config for forked-agent execution.',
    );
  }

  if (
    options.trigger === 'manual' &&
    // A stalled migration (MIGRATION_STALL_LIMIT) never drains its candidates,
    // so it must not suppress consolidation forever — the same exemption the
    // scheduled project/user gates in MemoryManager carry.
    !options.migrationStalled &&
    // In structured mode the migration this message points at can never be
    // scheduled (scheduleMetadataMigration short-circuits 'complete') and
    // the mode cannot regress to legacy inside the process, so the gate's
    // remedy would be a dead end. The sibling schedulers deliberately skip
    // this gate in structured mode too. Opting out of the structured protocol
    // is the same dead end one step earlier: the migration is never scheduled
    // at all, so pointing the user at it points at nothing.
    config.getStructuredMemoryRecallEnabled() &&
    config.getMemoryRecallMode() !== 'structured' &&
    (
      await scanMemoryMetadataMigrationCandidates(
        getAutoMemoryRoot(projectRoot, owner),
        'project',
        abortSignal,
        owner,
      )
    ).length > 0
  ) {
    return {
      touchedTopics: [],
      createdEntries: 0,
      updatedEntries: 0,
      deletedEntries: 0,
      dedupedEntries: 0,
      splitEntries: 0,
      keywordBackfilled: 0,
      systemMessage:
        'Managed auto-memory dream skipped: memory metadata migration is pending.',
    };
  }

  const agentResult = await runDreamByAgent(projectRoot, config, abortSignal, {
    suppressChatRecording: options.suppressChatRecording,
    ...(options.trigger !== 'manual' &&
      options.sessionIds && { sessionIds: options.sessionIds }),
    ...(options.compactionDriven && { compactionDriven: true }),
    projectMemoryOwner: owner,
  });
  // Cancel-aware ordering:
  //   1. If aborted before this point, return the agent's partial result
  //      WITHOUT rebuilding the index — index rebuild can be expensive
  //      and re-running a cancelled dream cycle next time will rebuild
  //      against the latest topic files anyway.
  //   2. If still alive, deterministically rebuild the generated index.
  // Scheduler-gating metadata (`lastDreamAt`, `lastDreamSessionId`,
  // `lastDreamTouchedTopics`, `lastDreamStatus`) is intentionally NOT
  // written here — `MemoryManager.runDream` owns the atomic
  // status-flip + metadata-write sequence to close the cancel race
  // window where a writeFile finishing concurrently with a cancel
  // could persist gating metadata for a record the manager is about
  // to mark `'cancelled'`.
  if (abortSignal?.aborted) return agentResult;
  // Deleting a file whose frontmatter cannot be parsed yields no touched
  // topic, so gating on touchedTopics alone would skip the rebuild and leave
  // MEMORY.md pointing at deleted files (and record the run as a noop).
  const hasChanges =
    agentResult.createdEntries +
      agentResult.updatedEntries +
      agentResult.deletedEntries >
      0 ||
    agentResult.touchedTopics.length > 0 ||
    agentResult.hasFilesystemChanges === true;
  if (hasChanges) {
    await rebuildManagedAutoMemoryIndex(projectRoot, owner);
  }
  if (options.recordMetadata) {
    await updateDreamMetadataResult(
      projectRoot,
      now,
      agentResult.touchedTopics,
      options.sessionId,
      hasChanges,
      owner,
      {
        libraryFingerprint: agentResult.libraryFingerprint,
        activeTopicCount: agentResult.compactionReport?.after.activeTopics,
      },
    );
  }

  logMemoryDream(
    config,
    new MemoryDreamEvent({
      trigger: options.trigger ?? 'auto',
      status: hasChanges ? 'updated' : 'noop',
      deduped_entries: agentResult.dedupedEntries,
      created_entries: agentResult.createdEntries,
      updated_entries: agentResult.updatedEntries,
      deleted_entries: agentResult.deletedEntries,
      split_entries: agentResult.splitEntries,
      keyword_backfilled: agentResult.keywordBackfilled,
      touched_topics: agentResult.touchedTopics,
      duration_ms: Date.now() - t0,
    }),
  );
  return agentResult;
}

async function updateDreamMetadataResult(
  projectRoot: string,
  now: Date,
  touchedTopics: AutoMemoryType[],
  sessionId?: string,
  hasChanges = touchedTopics.length > 0,
  owner?: ProjectMemoryOwner,
  compactionState?: {
    libraryFingerprint?: string;
    activeTopicCount?: number;
  },
): Promise<void> {
  try {
    await updateProjectMemoryMetadata(
      projectRoot,
      now,
      (metadata) => {
        const iso = now.toISOString();
        if (metadata.lastDreamAt && metadata.lastDreamAt > iso) return;
        metadata.lastDreamAt = iso;
        metadata.lastDreamTouchedTopics = touchedTopics;
        metadata.lastDreamStatus = hasChanges ? 'updated' : 'noop';
        if (compactionState?.libraryFingerprint !== undefined) {
          metadata.lastDreamLibraryFingerprint =
            compactionState.libraryFingerprint;
        }
        if (compactionState?.activeTopicCount !== undefined) {
          metadata.lastDreamActiveTopicCount = compactionState.activeTopicCount;
        }
        metadata.consecutiveDreamFailures = 0;
        delete metadata.lastDreamAttemptAt;
        delete metadata.lastDreamFailedFingerprint;
        if (sessionId !== undefined) {
          metadata.lastDreamSessionId = sessionId;
          metadata.recentSessionIdsSinceDream = [];
        }
      },
      owner,
    );
  } catch {
    // Best-effort metadata bump.
  }
}

/**
 * Record that the user manually ran /dream. Called from the CLI command's
 * onComplete callback after the main agent turn finishes writing memory files.
 * Writes lastDreamAt, lastDreamSessionId, and resets recentSessionIdsSinceDream
 * so that the scheduler's same-session dedupe check prevents a redundant
 * auto-dream from firing in the same session.
 */
export async function writeDreamManualRunToMetadata(
  projectRoot: string,
  sessionId: string,
  now = new Date(),
  owner?: ProjectMemoryOwner,
): Promise<void> {
  return updateDreamMetadataResult(
    projectRoot,
    now,
    [],
    sessionId,
    false,
    owner,
  );
}
