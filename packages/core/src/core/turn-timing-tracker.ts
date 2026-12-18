/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isInternalPromptId } from '../utils/internalPromptIds.js';
import type { RetryWaitEvent } from '../utils/retry-wait.js';
import {
  subagentIdentityContext,
  subagentNameContext,
} from '../utils/subagentNameContext.js';
import { recordTurnTimingMetrics } from '../telemetry/turn-timing.js';
import {
  computeCriticalPathDurations,
  joinCriticalPath,
  MAX_CRITICAL_PATH_DEPTH,
  recordWork,
  ToolBatchTiming,
  type CriticalPath,
  type IncompleteReason,
  type TurnCriticalPathReport,
  type WorkKind,
} from './turn-critical-path.js';

export const TURN_TIMING_TTL_MS = 30 * 60 * 1000;
const TURN_TIMING_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

export type TurnTimingStatus = 'ok' | 'error' | 'cancelled';

export type TurnTimingOwnerKind = 'host' | 'client';

export type TurnMilestoneName = 'ttft' | 'firstVisibleText' | 'firstToolStart';

export interface TurnTimingMilestones {
  readonly ttftMs?: number;
  readonly firstVisibleTextMs?: number;
  readonly firstToolStartMs?: number;
}

export interface TurnTimingSnapshot {
  readonly promptId: string;
  readonly status: TurnTimingStatus;
  readonly startedAtEpochMs: number;
  readonly report: TurnCriticalPathReport;
  readonly milestones: TurnTimingMilestones;
}

export interface StartTurnTimingOptions {
  readonly ownerKind?: TurnTimingOwnerKind;
  readonly now?: () => number;
  readonly epochNow?: () => number;
  readonly maxDepth?: number;
  readonly includeInternal?: boolean;
}

export interface FinishTurnTimingOptions {
  readonly expectedOwner?: TurnTimingTracker;
  readonly at?: number;
}

export interface WithTurnTimingOptions<T> extends StartTurnTimingOptions {
  readonly getOutcome?: (result: T) => TurnTimingStatus;
}

export interface TurnToolBatchHandle {
  readonly batch: ToolBatchTiming;
  commit(endAt?: number): void;
  abort(reason?: IncompleteReason, endAt?: number): void;
}

const defaultNow = (): number => performance.now();
const defaultEpochNow = (): number => Date.now();

function normalizeTimestamp(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

/**
 * Per-turn timing state machine independent of OTel SDK initialization.
 * Tracks monotonic start/end timestamps, critical-path nodes, fixed monotonic
 * milestones, and freezes its report exactly once on terminal settlement.
 */
export class TurnTimingTracker {
  readonly promptId: string;
  readonly ownerKind: TurnTimingOwnerKind;
  readonly startedAt: number;
  readonly startedAtEpochMs: number;
  readonly maxDepth: number;

  private readonly now: () => number;
  private path: CriticalPath = null;
  private segmentStart: number;
  private lastActivityAt: number;
  private activeCompactions = 0;
  private activeSamplings = 0;
  private readonly activeRetryWaits = new Set<string>();
  private readonly openToolBatches = new Set<TurnToolBatchHandle>();
  private readonly incompleteReasons = new Set<IncompleteReason>();
  private readonly milestones: {
    ttftMs?: number;
    firstVisibleTextMs?: number;
    firstToolStartMs?: number;
  } = {};
  private finalized: TurnTimingSnapshot | undefined;

  constructor(promptId: string, options: StartTurnTimingOptions = {}) {
    this.promptId = promptId;
    this.ownerKind = options.ownerKind ?? 'client';
    this.now = options.now ?? defaultNow;
    const epochNow = options.epochNow ?? defaultEpochNow;
    this.startedAt = normalizeTimestamp(this.now(), 0);
    this.startedAtEpochMs = normalizeTimestamp(epochNow(), 0);
    this.segmentStart = this.startedAt;
    this.lastActivityAt = this.startedAt;
    this.maxDepth =
      options.maxDepth !== undefined &&
      Number.isInteger(options.maxDepth) &&
      options.maxDepth >= 1
        ? options.maxDepth
        : MAX_CRITICAL_PATH_DEPTH;
  }

  private currentPhaseKind(): WorkKind | null {
    if (this.activeCompactions > 0) return 'compaction';
    if (this.activeRetryWaits.size > 0) return 'retryBackoff';
    if (this.activeSamplings > 0) return 'sampling';
    return null;
  }

  private recordUntil(at: number): void {
    if (this.finalized !== undefined || !Number.isFinite(at)) return;
    if (at <= this.segmentStart) return;
    const kind = this.currentPhaseKind();
    if (kind !== null) {
      this.path = recordWork(
        this.path,
        this.segmentStart,
        at,
        kind,
        this.maxDepth,
      );
    }
    this.segmentStart = at;
    this.touch(at);
  }

  isFinalized(): boolean {
    return this.finalized !== undefined;
  }

  getFinalizedSnapshot(): TurnTimingSnapshot | undefined {
    return this.finalized;
  }

  getLastActivityAt(): number {
    return this.lastActivityAt;
  }

  /**
   * Flushes any open phase up to `at` and returns the current critical-path
   * prefix for downstream fork/join operations.
   */
  snapshotPath(at: number = this.now()): CriticalPath {
    this.recordUntil(at);
    return this.path;
  }

  touch(at: number = this.now()): void {
    if (this.finalized !== undefined || !Number.isFinite(at)) return;
    if (at > this.lastActivityAt) {
      this.lastActivityAt = at;
    }
  }

  /**
   * Brackets context compaction. Absorbs any nested sampling or retry backoff
   * executed on behalf of compaction so it never double-counts into `sampling`.
   */
  beginCompaction(at: number = this.now()): (endAt?: number) => void {
    if (this.finalized !== undefined) return () => {};
    this.recordUntil(at);
    this.activeCompactions += 1;
    let closed = false;
    return (endAt?: number) => {
      if (closed || this.finalized !== undefined) return;
      closed = true;
      this.recordUntil(endAt ?? this.now());
      this.activeCompactions = Math.max(0, this.activeCompactions - 1);
    };
  }

  async withCompaction<T>(fn: () => Promise<T>): Promise<T> {
    const end = this.beginCompaction();
    try {
      return await fn();
    } finally {
      end();
    }
  }

  /**
   * Brackets a model sampling attempt (stream establishment + iteration).
   * Returns an idempotent closer.
   */
  beginSampling(at: number = this.now()): (endAt?: number) => void {
    if (this.finalized !== undefined) return () => {};
    this.recordUntil(at);
    this.activeSamplings += 1;
    let closed = false;
    return (endAt?: number) => {
      if (closed || this.finalized !== undefined) return;
      closed = true;
      this.recordUntil(endAt ?? this.now());
      this.activeSamplings = Math.max(0, this.activeSamplings - 1);
    };
  }

  /**
   * Handles a retry-wait lifecycle event from `retry-wait.ts`. Carves
   * `retryBackoff` out of active `sampling` (or standalone stream-retry delays),
   * while remaining absorbed inside `compaction`.
   */
  onRetryWait(event: RetryWaitEvent, at: number = this.now()): void {
    if (this.finalized !== undefined) return;
    if (event.phase === 'start') {
      if (this.activeRetryWaits.has(event.waitId)) return;
      this.recordUntil(at);
      this.activeRetryWaits.add(event.waitId);
      return;
    }
    if (!this.activeRetryWaits.has(event.waitId)) return;
    this.recordUntil(at);
    this.activeRetryWaits.delete(event.waitId);
  }

  /**
   * Opens a tool-batch timing scope anchored at the current critical-path
   * prefix. Returns `undefined` if the turn is already finalized or inside
   * compaction.
   */
  beginToolBatch(at: number = this.now()): TurnToolBatchHandle | undefined {
    if (this.finalized !== undefined || this.activeCompactions > 0) {
      return undefined;
    }
    const batchStart = normalizeTimestamp(at, this.segmentStart);
    this.recordUntil(batchStart);
    const batch = new ToolBatchTiming({
      prefix: this.path,
      startedAt: batchStart,
      now: this.now,
      maxDepth: this.maxDepth,
      onFirstToolExecutionStart: (execAt) => {
        this.markMilestone('firstToolStart', execAt);
      },
    });
    let closed = false;
    const handle: TurnToolBatchHandle = {
      batch,
      commit: (endAt: number = this.now()) => {
        if (closed) return;
        closed = true;
        this.openToolBatches.delete(handle);
        if (this.finalized !== undefined) return;
        const resolvedEnd = Number.isFinite(endAt)
          ? Math.max(batchStart, endAt)
          : Math.max(batchStart, this.segmentStart);
        const completion = batch.complete();
        if (completion.complete) {
          const workEnd = Math.max(
            batchStart,
            Math.min(resolvedEnd, completion.endedAt),
          );
          this.path = joinCriticalPath(
            this.path,
            batchStart,
            workEnd,
            completion.path,
            'tools',
            this.maxDepth,
          );
        } else {
          for (const reason of completion.reasons) {
            this.incompleteReasons.add(reason);
          }
          this.path = recordWork(
            this.path,
            batchStart,
            resolvedEnd,
            'unknown',
            this.maxDepth,
          );
        }
        this.segmentStart = Math.max(
          this.segmentStart,
          resolvedEnd,
          this.path?.end ?? resolvedEnd,
        );
        this.touch(this.segmentStart);
      },
      abort: (
        reason: IncompleteReason = 'unattributed_tool_batch',
        endAt: number = this.now(),
      ) => {
        if (closed) return;
        batch.recordIncomplete(reason);
        handle.commit(endAt);
      },
    };
    this.openToolBatches.add(handle);
    return handle;
  }

  markIncomplete(reason: IncompleteReason): void {
    if (this.finalized !== undefined) return;
    this.incompleteReasons.add(reason);
  }

  markMilestone(name: TurnMilestoneName, at: number = this.now()): void {
    if (this.finalized !== undefined || !Number.isFinite(at)) return;
    if (this.activeCompactions > 0) return;
    const key =
      name === 'ttft'
        ? 'ttftMs'
        : name === 'firstVisibleText'
          ? 'firstVisibleTextMs'
          : 'firstToolStartMs';
    if (this.milestones[key] !== undefined) return;
    const elapsedMs = Math.trunc(Math.max(0, at - this.startedAt));
    this.milestones[key] = elapsedMs;
    this.touch(at);
  }

  finish(
    status: TurnTimingStatus,
    at: number = this.now(),
  ): TurnTimingSnapshot {
    if (this.finalized !== undefined) {
      return this.finalized;
    }
    const floorAt = Math.max(
      this.startedAt,
      this.segmentStart,
      this.lastActivityAt,
      this.path?.end ?? this.startedAt,
    );
    const endedAt = Number.isFinite(at) ? Math.max(floorAt, at) : floorAt;
    this.recordUntil(endedAt);
    if (this.openToolBatches.size > 0) {
      this.incompleteReasons.add('unattributed_tool_batch');
      this.openToolBatches.clear();
    }
    this.activeCompactions = 0;
    this.activeSamplings = 0;
    this.activeRetryWaits.clear();
    const durationMs = Math.trunc(Math.max(0, endedAt - this.startedAt));

    const report: TurnCriticalPathReport =
      this.incompleteReasons.size > 0
        ? {
            status: 'incomplete',
            durationMs,
            reasons: [...this.incompleteReasons],
          }
        : {
            status: 'complete',
            durations: computeCriticalPathDurations(
              this.path,
              this.startedAt,
              endedAt,
            ),
          };

    const milestones: TurnTimingMilestones = {
      ...(this.milestones.ttftMs !== undefined
        ? { ttftMs: this.milestones.ttftMs }
        : {}),
      ...(this.milestones.firstVisibleTextMs !== undefined
        ? { firstVisibleTextMs: this.milestones.firstVisibleTextMs }
        : {}),
      ...(this.milestones.firstToolStartMs !== undefined
        ? { firstToolStartMs: this.milestones.firstToolStartMs }
        : {}),
    };

    this.finalized = {
      promptId: this.promptId,
      status,
      startedAtEpochMs: this.startedAtEpochMs,
      report,
      milestones,
    };
    return this.finalized;
  }
}

const activeTurnTimings = new Map<string, TurnTimingTracker>();
let cleanupInterval: ReturnType<typeof setInterval> | undefined;

function stopCleanupIntervalIfIdle(): void {
  if (activeTurnTimings.size === 0 && cleanupInterval !== undefined) {
    clearInterval(cleanupInterval);
    cleanupInterval = undefined;
  }
}

function ensureCleanupInterval(): void {
  if (cleanupInterval !== undefined) return;
  cleanupInterval = setInterval(() => {
    sweepExpiredTurnTimings();
  }, TURN_TIMING_SWEEP_INTERVAL_MS);
  if (typeof cleanupInterval.unref === 'function') {
    cleanupInterval.unref();
  }
}

/**
 * Evicts any leaked tracker whose last activity is older than `ttlMs`.
 */
export function sweepExpiredTurnTimings(
  now: number = defaultNow(),
  ttlMs: number = TURN_TIMING_TTL_MS,
): readonly TurnTimingSnapshot[] {
  if (!Number.isFinite(now) || !Number.isFinite(ttlMs) || ttlMs < 0) {
    return [];
  }
  const snapshots: TurnTimingSnapshot[] = [];
  for (const [promptId, tracker] of [...activeTurnTimings.entries()]) {
    if (now - tracker.getLastActivityAt() > ttlMs) {
      activeTurnTimings.delete(promptId);
      tracker.markIncomplete('forced_teardown');
      const snapshot = tracker.finish('cancelled', now);
      recordTurnTimingMetrics(snapshot);
      snapshots.push(snapshot);
    }
  }
  stopCleanupIntervalIfIdle();
  return snapshots;
}

/**
 * Starts and registers a turn timing tracker for `promptId`.
 * Returns `undefined` for empty/internal/subagent prompts.
 * When a host-owned tracker is already active for `promptId`, a client-owned
 * start preserves and returns the existing host tracker without replacing it.
 */
export function startTurnTiming(
  promptId: string | undefined,
  options: StartTurnTimingOptions = {},
): TurnTimingTracker | undefined {
  if (!promptId) return undefined;
  if (
    !options.includeInternal &&
    (isInternalPromptId(promptId) ||
      subagentIdentityContext.getStore() !== undefined ||
      subagentNameContext.getStore() !== undefined)
  ) {
    return undefined;
  }

  const ownerKind = options.ownerKind ?? 'client';
  const existing = activeTurnTimings.get(promptId);
  if (existing) {
    if (existing.ownerKind === 'host' && ownerKind === 'client') {
      existing.touch();
      return existing;
    }
    activeTurnTimings.delete(promptId);
    existing.markIncomplete('forced_teardown');
    recordTurnTimingMetrics(existing.finish('cancelled'));
  }

  const tracker = new TurnTimingTracker(promptId, { ...options, ownerKind });
  activeTurnTimings.set(promptId, tracker);
  ensureCleanupInterval();
  return tracker;
}

export function getActiveTurnTiming(
  promptId: string | undefined,
): TurnTimingTracker | undefined {
  if (!promptId) return undefined;
  return activeTurnTimings.get(promptId);
}

/**
 * Runs `fn` inside the active tracker's compaction phase when `skip` is false
 * and a tracker is registered for `promptId`.
 */
export function runWithActiveCompaction<T>(
  promptId: string | undefined,
  skip: boolean,
  fn: () => Promise<T>,
): Promise<T> {
  const tracker = skip ? undefined : getActiveTurnTiming(promptId);
  return tracker ? tracker.withCompaction(fn) : fn();
}

/**
 * Wraps opening and draining a streaming model call in the active tracker's
 * sampling phase when `skip` is false and a tracker exists for `promptId`.
 */
export async function wrapActiveSamplingStream<T>(
  promptId: string | undefined,
  skip: boolean,
  openStream: () => Promise<AsyncGenerator<T>>,
): Promise<AsyncGenerator<T>> {
  const endSampling = skip
    ? undefined
    : getActiveTurnTiming(promptId)?.beginSampling();
  let stream: AsyncGenerator<T>;
  try {
    stream = await openStream();
  } catch (error) {
    endSampling?.();
    throw error;
  }
  if (!endSampling) return stream;
  return (async function* () {
    try {
      yield* stream;
    } finally {
      endSampling();
    }
  })();
}

/**
 * Finalizes a tracker stored in a mutable ref holder (`{ current }`) when
 * present and clears the ref.
 */
export function finishHeldTurnTiming(
  holder: { current: TurnTimingTracker | undefined },
  promptId: string | undefined,
  status: TurnTimingStatus,
): void {
  if (!promptId || !holder.current) return;
  finishTurnTiming(promptId, status, { expectedOwner: holder.current });
  holder.current = undefined;
}

/**
 * Finalizes and unregisters the active tracker for `promptId`.
 * When `expectedOwner` is supplied, mismatches are ignored so a stale turn
 * cannot close a newer tracker registered under the same `promptId`.
 */
export function finishTurnTiming(
  promptId: string | undefined,
  status: TurnTimingStatus,
  options?: FinishTurnTimingOptions,
): TurnTimingSnapshot | undefined {
  if (!promptId) return undefined;
  const tracker = activeTurnTimings.get(promptId);
  if (!tracker) return undefined;
  if (options?.expectedOwner && tracker !== options.expectedOwner) {
    return undefined;
  }
  activeTurnTimings.delete(promptId);
  stopCleanupIntervalIfIdle();
  const snapshot = tracker.finish(status, options?.at);
  recordTurnTimingMetrics(snapshot);
  return snapshot;
}

/**
 * Settles a previously started tracker once `promise` resolves or rejects.
 * Useful when wrapping large existing async blocks without re-indenting them.
 */
export async function settleTurnTimingPromise<T>(
  promptId: string | undefined,
  tracker: TurnTimingTracker | undefined,
  promise: Promise<T>,
  getOutcome?: (result: T) => TurnTimingStatus,
  onSettled?: (result: T, snapshot: TurnTimingSnapshot) => T,
): Promise<T> {
  try {
    const result = await promise;
    if (tracker) {
      const snapshot = finishTurnTiming(
        promptId,
        getOutcome ? getOutcome(result) : 'ok',
        {
          expectedOwner: tracker,
        },
      );
      if (snapshot && onSettled) {
        return onSettled(result, snapshot);
      }
    }
    return result;
  } catch (error) {
    if (tracker) {
      finishTurnTiming(promptId, 'error', { expectedOwner: tracker });
    }
    throw error;
  }
}

/**
 * Runs an async turn body under a host-owned tracker and settles it exactly
 * once across normal completion, cancellation, and thrown errors.
 */
export async function withTurnTiming<T>(
  promptId: string | undefined,
  fn: (tracker: TurnTimingTracker | undefined) => Promise<T>,
  options: WithTurnTimingOptions<T> = {},
): Promise<T> {
  const tracker = startTurnTiming(promptId, {
    ...options,
    ownerKind: options.ownerKind ?? 'host',
  });
  return settleTurnTimingPromise(
    promptId,
    tracker,
    Promise.resolve().then(() => fn(tracker)),
    options.getOutcome,
  );
}

/**
 * Finalizes all active turn trackers during process shutdown.
 */
export function endAllTurnTimings(
  status: TurnTimingStatus = 'cancelled',
): readonly TurnTimingSnapshot[] {
  const snapshots: TurnTimingSnapshot[] = [];
  for (const [promptId, tracker] of [...activeTurnTimings.entries()]) {
    activeTurnTimings.delete(promptId);
    tracker.markIncomplete('forced_teardown');
    const snapshot = tracker.finish(status);
    recordTurnTimingMetrics(snapshot);
    snapshots.push(snapshot);
  }
  stopCleanupIntervalIfIdle();
  return snapshots;
}

export function clearTurnTimingsForTesting(): void {
  activeTurnTimings.clear();
  stopCleanupIntervalIfIdle();
}
