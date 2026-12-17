/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Maximum node depth retained in a single {@link CriticalPath} chain before
 * folding the prefix into one `unknown` node so long turns stay bounded.
 */
export const MAX_CRITICAL_PATH_DEPTH = 4096;

export type WorkKind =
  | 'sampling'
  | 'retryBackoff'
  | 'compaction'
  | 'autoReview'
  | 'userWait'
  | 'tools'
  | 'overhead'
  | 'unknown';

export type IncompleteReason =
  | 'missing_turn_start'
  | 'unattributed_tool_batch'
  | 'streaming_dispatch_unattributed'
  | 'code_mode_nested_concurrency'
  | 'forced_teardown';

export interface CriticalPathNode {
  readonly prev: CriticalPathNode | null;
  readonly kind: WorkKind;
  readonly start: number;
  readonly end: number;
  readonly origin: number;
  readonly depth: number;
}

export type CriticalPath = CriticalPathNode | null;

/**
 * Exclusive critical-path duration totals over a turn interval, truncated to
 * whole milliseconds. Independent truncation of the eight leaf categories can
 * leave their sum up to seven milliseconds below `durationMs`, never above it.
 */
export interface TurnCriticalPathDurations {
  readonly durationMs: number;
  readonly samplingMs: number;
  readonly retryBackoffMs: number;
  readonly compactionMs: number;
  readonly autoReviewMs: number;
  readonly userWaitMs: number;
  readonly toolsMs: number;
  readonly overheadMs: number;
  readonly unknownMs: number;
}

/**
 * Final capture outcome for a turn. Missing or unattributed measurements stay
 * explicit rather than degrading into synthetic zeros.
 */
export type TurnCriticalPathReport =
  | { readonly status: 'disabled' }
  | {
      readonly status: 'incomplete';
      readonly durationMs: number;
      readonly reasons: readonly IncompleteReason[];
    }
  | {
      readonly status: 'complete';
      readonly durations: TurnCriticalPathDurations;
    };

export type ToolBatchCompletion =
  | {
      readonly complete: true;
      readonly path: CriticalPath;
      readonly endedAt: number;
    }
  | {
      readonly complete: false;
      readonly reasons: readonly IncompleteReason[];
    };

export interface ToolBatchTimingOptions {
  readonly prefix: CriticalPath;
  readonly startedAt?: number;
  readonly now?: () => number;
  readonly maxDepth?: number;
  readonly onFirstToolExecutionStart?: (at: number) => void;
}

export interface StartToolCallOptions {
  readonly prefix?: CriticalPath;
  readonly startedAt?: number;
  /**
   * Category assigned to any gap between `prefix.end` and `startedAt`
   * (for example, waiting for a concurrency slot). Defaults to `'tools'`.
   */
  readonly prefixGapKind?: WorkKind;
}

const defaultNow = (): number => performance.now();

function normalizeMaxDepth(maxDepth: number | undefined): number {
  return maxDepth !== undefined && Number.isInteger(maxDepth) && maxDepth >= 1
    ? maxDepth
    : MAX_CRITICAL_PATH_DEPTH;
}

/**
 * Appends one attributed interval to a persistent critical-path chain.
 * Clamps `start` to `path.end`, ignores empty/reversed/non-finite intervals,
 * and folds to a single `unknown` node when depth exceeds `maxDepth`.
 */
export function recordWork(
  path: CriticalPath,
  start: number,
  end: number,
  kind: WorkKind,
  maxDepth: number = MAX_CRITICAL_PATH_DEPTH,
): CriticalPath {
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return path;
  }
  const clampedStart = path ? Math.max(path.end, start) : start;
  if (clampedStart >= end) {
    return path;
  }
  const limit = normalizeMaxDepth(maxDepth);
  const depth = (path?.depth ?? 0) + 1;
  const origin = path ? path.origin : clampedStart;
  if (depth > limit) {
    return {
      prev: null,
      kind: 'unknown',
      start: origin,
      end,
      origin,
      depth: 1,
    };
  }
  return {
    prev: path,
    kind,
    start: clampedStart,
    end,
    origin,
    depth,
  };
}

/**
 * Returns whichever branch finished later. Ties preserve `a`.
 */
export function latestPath(a: CriticalPath, b: CriticalPath): CriticalPath {
  if (a === null) return b;
  if (b === null) return a;
  return b.end > a.end ? b : a;
}

/**
 * Joins an awaited dependency path across `[start, end]`.
 * When `dependency` is `undefined`, the history is unavailable and the waited
 * interval is recorded as `unknown` instead of fabricating attribution.
 */
export function joinCriticalPath(
  path: CriticalPath,
  start: number,
  end: number,
  dependency: CriticalPath | undefined,
  tailKind: WorkKind = 'tools',
  maxDepth: number = MAX_CRITICAL_PATH_DEPTH,
): CriticalPath {
  if (dependency === undefined) {
    return recordWork(path, start, end, 'unknown', maxDepth);
  }
  const picked = latestPath(dependency, path);
  const resumedAt = picked ? Math.max(picked.end, start) : start;
  return recordWork(picked, resumedAt, end, tailKind, maxDepth);
}

/**
 * Attributes `[start, end]` exclusively across the eight leaf categories by
 * walking the chain backward from its latest node. Uncovered gaps count as
 * `overhead`.
 */
export function computeCriticalPathDurations(
  path: CriticalPath,
  start: number,
  end: number,
): TurnCriticalPathDurations {
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    return {
      durationMs: 0,
      samplingMs: 0,
      retryBackoffMs: 0,
      compactionMs: 0,
      autoReviewMs: 0,
      userWaitMs: 0,
      toolsMs: 0,
      overheadMs: 0,
      unknownMs: 0,
    };
  }

  const totals: Record<WorkKind, number> = {
    sampling: 0,
    retryBackoff: 0,
    compaction: 0,
    autoReview: 0,
    userWait: 0,
    tools: 0,
    overhead: 0,
    unknown: 0,
  };

  let cursor = end;
  let node = path;
  while (node !== null && start < cursor) {
    if (node.end < cursor) {
      const gapStart = Math.max(start, node.end);
      totals.overhead += cursor - gapStart;
      cursor = gapStart;
    }
    const segEnd = Math.min(cursor, node.end);
    const segStart = Math.max(start, node.start);
    if (segStart < segEnd) {
      totals[node.kind] += segEnd - segStart;
      cursor = segStart;
    }
    node = node.prev;
  }
  if (start < cursor) {
    totals.overhead += cursor - start;
  }

  return {
    durationMs: Math.trunc(end - start),
    samplingMs: Math.trunc(totals.sampling),
    retryBackoffMs: Math.trunc(totals.retryBackoff),
    compactionMs: Math.trunc(totals.compaction),
    autoReviewMs: Math.trunc(totals.autoReview),
    userWaitMs: Math.trunc(totals.userWait),
    toolsMs: Math.trunc(totals.tools),
    overheadMs: Math.trunc(totals.overhead),
    unknownMs: Math.trunc(totals.unknown),
  };
}

interface ToolCallBatchSink {
  readonly onExecutionStart: (at: number) => void;
  readonly onIncomplete: (reason: IncompleteReason) => void;
  readonly onFinished: (
    endedAt: number,
    path: CriticalPath,
    invalidated: boolean,
  ) => void;
}

/**
 * Engine-agnostic timing handle for one tool invocation inside a
 * {@link ToolBatchTiming}. Overlap precedence is strictly
 * `userWait > autoReview > tools`.
 */
export class ToolCallTiming {
  private path: CriticalPath;
  private segmentStart: number;
  private activeUserWaits = 0;
  private activeAutoReviews = 0;
  private invalidated = false;
  private finished = false;

  constructor(
    private readonly sink: ToolCallBatchSink,
    prefix: CriticalPath,
    batchStartedAt: number,
    startedAt: number,
    prefixGapKind: WorkKind,
    private readonly now: () => number,
    private readonly maxDepth: number,
  ) {
    const normalizedStart = Number.isFinite(startedAt) ? startedAt : 0;
    const gapFloor = prefix
      ? Math.max(prefix.end, batchStartedAt)
      : batchStartedAt;
    this.path =
      gapFloor < normalizedStart
        ? recordWork(prefix, gapFloor, normalizedStart, prefixGapKind, maxDepth)
        : prefix;
    this.segmentStart = prefix
      ? Math.max(prefix.end, normalizedStart)
      : normalizedStart;
  }

  private currentKind(): WorkKind {
    if (this.activeUserWaits > 0) return 'userWait';
    if (this.activeAutoReviews > 0) return 'autoReview';
    return 'tools';
  }

  private recordUntil(at: number): void {
    if (this.invalidated || this.finished || !Number.isFinite(at)) {
      return;
    }
    if (at <= this.segmentStart) {
      return;
    }
    this.path = recordWork(
      this.path,
      this.segmentStart,
      at,
      this.currentKind(),
      this.maxDepth,
    );
    this.segmentStart = at;
  }

  /**
   * Brackets automated permission review work. Returns an idempotent closer.
   */
  beginAutoReview(at: number = this.now()): (endAt?: number) => void {
    if (this.finished || this.invalidated) return () => {};
    this.recordUntil(at);
    this.activeAutoReviews += 1;
    let closed = false;
    return (endAt?: number) => {
      if (closed || this.finished || this.invalidated) return;
      closed = true;
      this.recordUntil(endAt ?? this.now());
      this.activeAutoReviews = Math.max(0, this.activeAutoReviews - 1);
    };
  }

  /**
   * Brackets waiting on human confirmation. Takes precedence over `autoReview`
   * and `tools`. Returns an idempotent closer.
   */
  beginUserWait(at: number = this.now()): (endAt?: number) => void {
    if (this.finished || this.invalidated) return () => {};
    this.recordUntil(at);
    this.activeUserWaits += 1;
    let closed = false;
    return (endAt?: number) => {
      if (closed || this.finished || this.invalidated) return;
      closed = true;
      this.recordUntil(endAt ?? this.now());
      this.activeUserWaits = Math.max(0, this.activeUserWaits - 1);
    };
  }

  /**
   * Marks the moment this call actually enters tool execution (after
   * validation, auto-review, and approval).
   */
  markExecutionStart(at: number = this.now()): void {
    if (this.finished || !Number.isFinite(at)) return;
    this.sink.onExecutionStart(at);
  }

  /**
   * Joins a prerequisite dependency (such as a prior sequential sub-batch
   * barrier or a pre-dispatched streaming execution) waited on over
   * `[waitStart, waitEnd]`.
   */
  joinDependency(
    waitStart: number,
    waitEnd: number,
    dependency: CriticalPath | undefined,
  ): void {
    if (
      this.invalidated ||
      this.finished ||
      !Number.isFinite(waitStart) ||
      !Number.isFinite(waitEnd)
    ) {
      return;
    }
    const clampedEnd = Math.max(waitStart, waitEnd);
    this.recordUntil(waitStart);
    this.path = joinCriticalPath(
      this.path,
      waitStart,
      clampedEnd,
      dependency,
      'tools',
      this.maxDepth,
    );
    this.segmentStart = Math.max(
      this.segmentStart,
      clampedEnd,
      this.path?.end ?? clampedEnd,
    );
  }

  /**
   * Marks this invocation as unattributable (e.g. Code Mode nested
   * concurrency) so the enclosing batch reports an explicit incomplete reason.
   */
  markIncomplete(reason: IncompleteReason): void {
    this.invalidated = true;
    this.path = null;
    this.sink.onIncomplete(reason);
  }

  /**
   * Finalizes this invocation idempotently and reports its finished branch to
   * the enclosing batch.
   */
  finish(at: number = this.now()): CriticalPath {
    if (this.finished) {
      return this.path;
    }
    const endedAt = Number.isFinite(at)
      ? Math.max(this.segmentStart, at)
      : this.segmentStart;
    this.recordUntil(endedAt);
    this.finished = true;
    this.activeAutoReviews = 0;
    this.activeUserWaits = 0;
    this.sink.onFinished(
      endedAt,
      this.invalidated ? null : this.path,
      this.invalidated,
    );
    return this.path;
  }
}

/**
 * Tracks a batch of concurrent and/or partitioned tool invocations and selects
 * the latest-finishing critical branch without double-counting overlapping
 * sibling work.
 */
export class ToolBatchTiming {
  private readonly now: () => number;
  private readonly maxDepth: number;
  private readonly prefix: CriticalPath;
  private readonly startedAt: number;
  private readonly onFirstToolExecutionStart?: (at: number) => void;
  private readonly callSink: ToolCallBatchSink;

  private pending = 0;
  private startedCount = 0;
  private firstExecutionMarked = false;
  private latestCompleted:
    | { readonly endedAt: number; readonly path: CriticalPath }
    | undefined;
  private readonly incompleteReasons = new Set<IncompleteReason>();

  constructor(options: ToolBatchTimingOptions) {
    this.now = options.now ?? defaultNow;
    this.maxDepth = normalizeMaxDepth(options.maxDepth);
    this.prefix = options.prefix;
    const rawStartedAt = options.startedAt ?? this.now();
    this.startedAt = Number.isFinite(rawStartedAt) ? rawStartedAt : 0;
    this.onFirstToolExecutionStart = options.onFirstToolExecutionStart;
    this.callSink = {
      onExecutionStart: (at) => {
        if (this.firstExecutionMarked) return;
        this.firstExecutionMarked = true;
        this.onFirstToolExecutionStart?.(at);
      },
      onIncomplete: (reason) => {
        this.incompleteReasons.add(reason);
      },
      onFinished: (endedAt, path, invalidated) => {
        this.pending = Math.max(0, this.pending - 1);
        if (invalidated) {
          return;
        }
        if (
          this.latestCompleted === undefined ||
          endedAt > this.latestCompleted.endedAt ||
          (endedAt === this.latestCompleted.endedAt &&
            this.latestCompleted.path === null &&
            path !== null)
        ) {
          this.latestCompleted = { endedAt, path };
        }
      },
    };
  }

  startCall(options?: StartToolCallOptions): ToolCallTiming {
    this.pending += 1;
    this.startedCount += 1;
    const prefix = options?.prefix !== undefined ? options.prefix : this.prefix;
    const startedAt = options?.startedAt ?? this.now();
    const prefixGapKind = options?.prefixGapKind ?? 'tools';
    return new ToolCallTiming(
      this.callSink,
      prefix,
      this.startedAt,
      startedAt,
      prefixGapKind,
      this.now,
      this.maxDepth,
    );
  }

  /**
   * Returns the latest completed branch observed so far, falling back to the
   * batch prefix. Useful as the barrier prefix for the next sequential
   * sub-batch after the current sub-batch drains.
   */
  snapshotLatestPath(): CriticalPath {
    return this.latestCompleted ? this.latestCompleted.path : this.prefix;
  }

  /**
   * Marks the batch incomplete without fabricating a zero-duration result.
   */
  recordIncomplete(reason: IncompleteReason): void {
    this.incompleteReasons.add(reason);
  }

  /**
   * Finalizes the batch result. Returns `complete: false` if any invocation
   * remained open or any incomplete reason was recorded.
   */
  complete(): ToolBatchCompletion {
    if (this.pending > 0 || this.incompleteReasons.size > 0) {
      const reasons = new Set<IncompleteReason>(this.incompleteReasons);
      if (this.pending > 0) {
        reasons.add('unattributed_tool_batch');
      }
      return { complete: false, reasons: [...reasons] };
    }
    if (this.startedCount === 0) {
      return {
        complete: true,
        path: this.prefix,
        endedAt: this.startedAt,
      };
    }
    if (!this.latestCompleted) {
      return { complete: false, reasons: ['unattributed_tool_batch'] };
    }
    return {
      complete: true,
      path: this.latestCompleted.path,
      endedAt: this.latestCompleted.endedAt,
    };
  }
}
