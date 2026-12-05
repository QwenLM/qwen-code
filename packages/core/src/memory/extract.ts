/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import type { Config } from '../config/config.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { partToString } from '../utils/partUtils.js';
import { getAutoMemoryRoot, type ProjectMemoryOwner } from './paths.js';
import {
  ensureAutoMemoryScaffold,
  ensureUserAutoMemoryScaffold,
} from './store.js';
import { runAutoMemoryExtractionByAgent } from './extractionAgentPlanner.js';
import {
  rebuildProjectMemoryIndexLocked,
  rebuildManagedAutoMemoryIndex,
  rebuildUserAutoMemoryIndex,
} from './indexer.js';
import { getCacheSafeParamsSessionId } from '../agents/forkedAgent.js';
import { refreshMemoryInstruction } from './refresh.js';
import {
  readProjectMemoryCursor,
  readProjectMemoryCursorLocked,
  updateProjectMemoryMetadata,
  withProjectMemoryCommit,
  writeProjectMemoryCursorLocked,
} from './project-commit.js';
import {
  type AutoMemoryExtractCursor,
  type AutoMemoryExtractWindowCursor,
  type AutoMemoryType,
} from './types.js';
import { UnreadableProjectMemoryTopicError } from './structured-scan.js';
import {
  isStableExtractionWindowEnabled,
  resolveExtractWindow,
  type ResolvedExtractWindow,
} from './extract-window.js';

const debugLogger = createDebugLogger('AUTO_MEMORY_EXTRACT');

export interface AutoMemoryExtractResult {
  touchedTopics: AutoMemoryType[];
  touchedUserScope?: boolean;
  skippedReason?:
    | 'already_running'
    | 'queued'
    | 'memory_tool'
    | 'memory_pressure'
    | 'session_mismatch'
    | 'cadence';
  systemMessage?: string;
  cursor: AutoMemoryExtractCursor;
  /** The extractor ran and used a tool (read or wrote memory files). */
  extractorEngaged?: boolean;
  /** Tool activity or a saved topic, independent of the replay cursor floor. */
  madeGenuineProgress?: boolean;
}

function getSessionMismatchResult(
  sessionId: string,
  config: Config,
  now: Date,
): AutoMemoryExtractResult | null {
  const cachedSessionId = getCacheSafeParamsSessionId();
  if (
    config.getSessionId() === sessionId &&
    (cachedSessionId === undefined || cachedSessionId === sessionId)
  ) {
    return null;
  }
  debugLogger.debug('Skipping auto-memory extract: session_mismatch.');
  return {
    touchedTopics: [],
    skippedReason: 'session_mismatch',
    cursor: {
      sessionId,
      updatedAt: now.toISOString(),
    },
  };
}

/** How many per-session window pins a cursor keeps; the rest age out. */
const EXTRACT_WINDOW_CURSOR_LIMIT = 16;

/**
 * Merge this run's window pin into the cursor's per-session map. The project
 * cursor is shared by every live session, so a run may only replace its own
 * entry, and entries age out by `updatedAt` rather than by write order.
 */
function mergeExtractWindow(
  previous: Record<string, AutoMemoryExtractWindowCursor> | undefined,
  cursor: AutoMemoryExtractCursor,
): Record<string, AutoMemoryExtractWindowCursor> | undefined {
  const sessionId = cursor.sessionId;
  const { epoch, windowStartCurated, coveredCurated, windowHeadHash } = cursor;
  if (
    sessionId === undefined ||
    epoch === undefined ||
    windowStartCurated === undefined ||
    coveredCurated === undefined ||
    windowHeadHash === undefined
  ) {
    return previous;
  }
  const merged = new Map(Object.entries(previous ?? {}));
  merged.set(sessionId, {
    epoch,
    windowStartCurated,
    coveredCurated,
    windowHeadHash,
    ...(cursor.windowEpochId !== undefined && {
      windowEpochId: cursor.windowEpochId,
    }),
    updatedAt: cursor.updatedAt,
  });
  const kept = [...merged.entries()]
    .sort(([, left], [, right]) =>
      right.updatedAt.localeCompare(left.updatedAt),
    )
    .slice(0, EXTRACT_WINDOW_CURSOR_LIMIT);
  return Object.fromEntries(kept);
}

async function writeExtractCursor(
  root: string,
  cursor: AutoMemoryExtractCursor,
  flushReplay = false,
  owner?: ProjectMemoryOwner,
): Promise<void> {
  await withProjectMemoryCommit(
    root,
    async () => {
      const latest = (await readProjectMemoryCursorLocked(root, owner)) ?? {
        updatedAt: cursor.updatedAt,
      };
      const sessions = new Map(Object.entries(latest.sessions ?? {}));
      if (latest.sessionId && !sessions.has(latest.sessionId)) {
        sessions.set(latest.sessionId, {
          processedOffset: latest.processedOffset,
          updatedAt: latest.updatedAt,
        });
      }
      const sessionId = cursor.sessionId!;
      const previous = sessions.get(sessionId);
      if (flushReplay && previous) {
        cursor.processedOffset = Math.max(
          cursor.processedOffset ?? 0,
          previous.processedOffset ?? 0,
        );
      }
      sessions.delete(sessionId);
      sessions.set(sessionId, {
        processedOffset: cursor.processedOffset,
        updatedAt: cursor.updatedAt,
      });
      const windows = mergeExtractWindow(latest.windows, cursor);
      await writeProjectMemoryCursorLocked(root, {
        ...cursor,
        ...(windows !== undefined && { windows }),
        sessions: Object.fromEntries([...sessions].slice(-64)),
        projectIndexRebuildPending: latest.projectIndexRebuildPending,
      });
    },
    owner,
  );
}

/**
 * The window pin persisted for one session. A cursor written before the
 * per-session map kept its pin at the top level for whichever session ran last,
 * so that pin only belongs to this session when the top-level id matches.
 */
function windowStateForSession(
  cursor: AutoMemoryExtractCursor,
  sessionId: string,
): AutoMemoryExtractWindowCursor | undefined {
  const perSession = cursor.windows?.[sessionId];
  if (perSession) return perSession;
  if (cursor.sessionId !== sessionId) return undefined;
  const { epoch, windowStartCurated, coveredCurated, windowHeadHash } = cursor;
  if (
    epoch === undefined ||
    windowStartCurated === undefined ||
    coveredCurated === undefined ||
    windowHeadHash === undefined
  ) {
    return undefined;
  }
  return {
    epoch,
    windowStartCurated,
    coveredCurated,
    windowHeadHash,
    ...(cursor.windowEpochId !== undefined && {
      windowEpochId: cursor.windowEpochId,
    }),
    updatedAt: cursor.updatedAt,
  };
}

/**
 * Cursor fields of the opt-in stable extraction window (#15493). They stay
 * absent before the experiment's first run, so a flag-OFF run writes exactly
 * the cursor main writes today and a pre-experiment cursor stays readable.
 */
function windowCursorFields(
  cursor: AutoMemoryExtractCursor,
  sessionId: string,
): {
  epoch?: number;
  windowStartCurated?: number;
  coveredCurated?: number;
  windowHeadHash?: string;
  windowEpochId?: string;
} {
  const window = windowStateForSession(cursor, sessionId);
  return {
    epoch: window?.epoch,
    windowStartCurated: window?.windowStartCurated,
    coveredCurated: window?.coveredCurated,
    windowHeadHash: window?.windowHeadHash,
    windowEpochId: window?.windowEpochId,
  };
}

interface StableExtractWindow {
  curatedHistory: Content[];
  resolved: ResolvedExtractWindow;
}

/**
 * Resolve the opt-in stable window for this run, or `undefined` to keep the
 * legacy last-40 capture path. The curated snapshot is materialized here, at
 * extraction execution time and only when the flag is on.
 */
function resolveStableExtractWindow(
  params: ExtractParameters,
  currentCursor: AutoMemoryExtractCursor,
): StableExtractWindow | undefined {
  if (!isStableExtractionWindowEnabled()) return undefined;
  const getCuratedHistory = params.getCuratedHistory;
  if (!getCuratedHistory) return undefined;
  let curatedHistory: Content[];
  try {
    curatedHistory = getCuratedHistory();
  } catch (error) {
    debugLogger.warn(
      `Stable extraction window unavailable; falling back to the captured tail: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
  return {
    curatedHistory,
    resolved: resolveExtractWindow({
      curatedHistory,
      sessionId: params.sessionId,
      previous: currentCursor,
      epochId: params.extractWindowEpochId,
    }),
  };
}

async function bumpMetadata(
  projectRoot: string,
  now: Date,
  sessionId: string,
  touchedTopics: AutoMemoryType[],
  owner?: ProjectMemoryOwner,
): Promise<void> {
  try {
    await updateProjectMemoryMetadata(
      projectRoot,
      now,
      (metadata) => {
        const iso = now.toISOString();
        if (metadata.lastExtractionAt && metadata.lastExtractionAt > iso)
          return;
        metadata.lastExtractionAt = iso;
        metadata.lastExtractionSessionId = sessionId;
        metadata.lastExtractionTouchedTopics = touchedTopics;
        metadata.lastExtractionStatus =
          touchedTopics.length > 0 ? 'updated' : 'noop';
      },
      owner,
    );
  } catch {
    // Scaffold creation already writes metadata; ignore non-critical update errors.
  }
}

interface ExtractParameters {
  projectRoot: string;
  projectMemoryOwner?: ProjectMemoryOwner;
  sessionId: string;
  history: Content[];
  now?: Date;
  config?: Config;
  skippedHistory?: Content[];
  // Only the close-time cadence flush (#13004) sets this: an abandoned flush
  // run aborts here instead of keeping a fork alive past its boundary.
  abortSignal?: AbortSignal;
  // Only the close-time cadence flush (#13004) sets this: the replayed
  // snapshot's history can be shorter than the cursor a later run already
  // persisted, so this run's write must not move that cursor backwards.
  flushReplay?: boolean;
  /**
   * Opt-in stable extraction window (#15493): returns the parent's CURATED
   * history. Stored as a closure and called once here, at extraction execution
   * time, only while the experiment flag is on — the per-turn schedule path
   * never materializes it.
   */
  getCuratedHistory?: () => Content[];
  /**
   * Opt-in stable extraction window (#15493): process + history-generation
   * identity for the window epoch. Supplied by the manager, so a restarted
   * process or a boundary that rewrote the curated history in place rebases
   * instead of reusing a prefix the live history no longer has.
   */
  extractWindowEpochId?: string;
}

export async function runAutoMemoryExtract(
  params: ExtractParameters,
): Promise<AutoMemoryExtractResult> {
  const now = params.now ?? new Date();
  const { config } = params;
  if (!config) {
    throw new Error(
      'Managed auto-memory extraction requires config for forked-agent execution.',
    );
  }
  params.abortSignal?.throwIfAborted();
  const earlyMismatch = getSessionMismatchResult(params.sessionId, config, now);
  if (earlyMismatch) return earlyMismatch;

  const owner = params.projectMemoryOwner ?? config.getProjectMemoryOwner?.();
  const memoryRoot = getAutoMemoryRoot(params.projectRoot, owner);
  // Per-project scaffold is required (extraction cursor + metadata live
  // there). User-level scaffold is optional — a brand-new user without
  // write access to `~/.qwen/memories/` should still be able to use
  // project-level memory, so swallow the failure and continue.
  await ensureAutoMemoryScaffold(params.projectRoot, now, owner);
  try {
    await ensureUserAutoMemoryScaffold();
  } catch (error) {
    debugLogger.warn(
      `User-level auto-memory scaffold failed (non-critical, will skip user-level writes this run): ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // Read the cursor first, then scan only the unprocessed slice. The old
  // code ran partToString().replace() over EVERY message but the resulting
  // text was never read — fork agent context comes from the session-scoped
  // cache-safe params lookup.
  const { projectIndexRebuildPending, ...currentCursor } =
    (await readProjectMemoryCursor(memoryRoot, owner)) ?? {
      updatedAt: now.toISOString(),
    };
  if (projectIndexRebuildPending) {
    const repaired = await withProjectMemoryCommit(
      memoryRoot,
      async () => {
        if (
          (await readProjectMemoryCursor(memoryRoot, owner))
            ?.projectIndexRebuildPending
        ) {
          await rebuildProjectMemoryIndexLocked(memoryRoot, owner);
        }
        return true;
      },
      owner,
    ).catch((error) => {
      debugLogger.warn('Failed to repair the project memory index:', error);
      return false;
    });
    if (repaired) {
      await refreshMemoryInstruction(config, {
        logContext: 'managed auto-memory index repair',
      });
    }
  }
  const rawOffset =
    currentCursor.sessions?.[params.sessionId]?.processedOffset ??
    (currentCursor.sessionId === params.sessionId
      ? currentCursor.processedOffset
      : 0) ??
    0;
  // History may shrink between extract calls (compression). Clamp to length
  // so new messages after compression are not permanently skipped.
  const startOffset = rawOffset > params.history.length ? 0 : rawOffset;

  // Skip if there are no new, non-empty user messages in the unprocessed
  // slice. partToString runs only on this small slice and without the
  // global whitespace regex — the .trim().length check preserves the old
  // behaviour of ignoring empty-text user turns. A parked supplement
  // (#13004) counts as new content on its own: the turns it holds are owed
  // to the extractor, and an image-only live tail must not let this run
  // advance the cursor past them without a fork.
  const hasNewUserMessages =
    (params.skippedHistory?.length ?? 0) > 0 ||
    params.history
      .slice(startOffset)
      .some(
        (m) =>
          m.role === 'user' && partToString(m.parts ?? []).trim().length > 0,
      );
  if (!hasNewUserMessages) {
    const cursor: AutoMemoryExtractCursor = {
      sessionId: params.sessionId,
      processedOffset: params.history.length,
      updatedAt: now.toISOString(),
      // A no-fork run leaves this session's pinned window untouched; dropping
      // it would slide the next run's start for no reason.
      ...(isStableExtractionWindowEnabled() &&
        windowCursorFields(currentCursor, params.sessionId)),
    };
    await writeExtractCursor(memoryRoot, cursor, params.flushReplay, owner);
    return { touchedTopics: [], cursor };
  }

  const lateMismatch = getSessionMismatchResult(params.sessionId, config, now);
  if (lateMismatch) return lateMismatch;

  const stableWindow = resolveStableExtractWindow(params, currentCursor);
  if (stableWindow) {
    // Persist the pinned start before the fork. A failed or aborted run must
    // not slide the window on the next attempt, and the covered index only
    // advances after a completed run.
    await writeExtractCursor(
      memoryRoot,
      {
        sessionId: params.sessionId,
        processedOffset:
          currentCursor.sessions?.[params.sessionId]?.processedOffset ??
          (currentCursor.sessionId === params.sessionId
            ? currentCursor.processedOffset
            : undefined),
        updatedAt: now.toISOString(),
        epoch: stableWindow.resolved.epoch,
        windowStartCurated: stableWindow.resolved.windowStartCurated,
        coveredCurated: stableWindow.resolved.coveredCurated,
        windowHeadHash: stableWindow.resolved.windowHeadHash,
        windowEpochId: params.extractWindowEpochId,
      },
      params.flushReplay,
      owner,
    );
  }

  const agentResult = stableWindow
    ? await runAutoMemoryExtractionByAgent(
        config,
        params.projectRoot,
        params.skippedHistory,
        params.abortSignal,
        owner,
        {
          curatedHistory: stableWindow.curatedHistory,
          windowStart: stableWindow.resolved.windowStartCurated,
        },
      )
    : await runAutoMemoryExtractionByAgent(
        config,
        params.projectRoot,
        params.skippedHistory,
        params.abortSignal,
        owner,
      );

  const { failure, touchedTopics, touchedProjectScope, touchedUserScope } =
    agentResult;
  const rebuildProject =
    failure?.reconcileAll ||
    touchedProjectScope ||
    (touchedTopics.length > 0 && !touchedUserScope);
  const rebuildUser = failure?.reconcileAll || touchedUserScope;
  if (rebuildProject || rebuildUser) {
    const [projectResult] = await Promise.allSettled([
      rebuildProject
        ? rebuildManagedAutoMemoryIndex(params.projectRoot, owner)
        : Promise.resolve(),
      rebuildUser
        ? rebuildUserAutoMemoryIndex().catch((error: unknown) => {
            debugLogger.warn(`Auto-memory user index rebuild failed: ${error}`);
          })
        : Promise.resolve(),
    ]);

    if (projectResult.status === 'rejected') {
      if (
        !failure &&
        !(projectResult.reason instanceof UnreadableProjectMemoryTopicError)
      ) {
        throw projectResult.reason;
      }
      debugLogger.warn(
        `Auto-memory project index repair failed: ${projectResult.reason}`,
      );
    }
    await refreshMemoryInstruction(config, {
      logContext: 'managed auto-memory extraction',
    });
  }
  if (failure) throw failure.error;

  if (touchedTopics.length > 0) {
    await bumpMetadata(
      params.projectRoot,
      now,
      params.sessionId,
      touchedTopics,
      owner,
    );
  }

  const madeGenuineProgress =
    agentResult.touchedTopics.length > 0 || agentResult.hasToolActivity;

  const cursor: AutoMemoryExtractCursor = {
    sessionId: params.sessionId,
    // A flush replay runs a parked snapshot whose history a later non-forking
    // run may have already advanced the cursor past, so writing the snapshot's
    // own offset would move that project cursor backwards and make the next run
    // re-scan everything after it. Only the replay is floored: a genuine
    // post-compaction run must still be able to move the cursor down.
    processedOffset: Math.max(
      params.flushReplay ? rawOffset : 0,
      madeGenuineProgress ? params.history.length : startOffset,
    ),
    updatedAt: now.toISOString(),
    ...(stableWindow
      ? {
          epoch: stableWindow.resolved.epoch,
          windowStartCurated: stableWindow.resolved.windowStartCurated,
          // Only a run that actually covered its input may move this forward;
          // a no-op or failed extraction leaves the previous coverage intact
          // and the window is re-sent next time (at-least-once).
          coveredCurated: madeGenuineProgress
            ? stableWindow.curatedHistory.length
            : stableWindow.resolved.coveredCurated,
          windowHeadHash: stableWindow.resolved.windowHeadHash,
          windowEpochId: params.extractWindowEpochId,
        }
      : isStableExtractionWindowEnabled() &&
        windowCursorFields(currentCursor, params.sessionId)),
  };
  await writeExtractCursor(memoryRoot, cursor, params.flushReplay, owner);

  debugLogger.debug(
    `Managed auto-memory extract completed with ${agentResult.touchedTopics.length} touched topic(s).`,
  );

  return {
    touchedTopics: agentResult.touchedTopics,
    touchedUserScope: agentResult.touchedUserScope,
    cursor,
    systemMessage: agentResult.systemMessage,
    extractorEngaged: agentResult.extractorEngaged === true,
    madeGenuineProgress,
  };
}
