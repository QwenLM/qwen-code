/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import {
  EVENT_API_ERROR,
  EVENT_API_RESPONSE,
  EVENT_TOOL_CALL,
} from './constants.js';

import { ToolCallDecision } from './tool-call-decision.js';
import type {
  ApiErrorEvent,
  ApiResponseEvent,
  ToolCallEvent,
} from './types.js';
import type {
  ToolApiOverlapAdjustment,
  ToolApiOverlapDelta,
} from './tool-duration.js';
import { MAIN_SOURCE } from '../utils/subagentNameContext.js';
import {
  isAuxiliaryTimingPromptId,
  isInternalPromptId,
} from '../utils/internalPromptIds.js';
import { outputIncludesThoughts, outputTokenCount } from './gen-ai-usage.js';
import {
  accumulateGenerationTiming,
  classifyRequestFailureKind,
} from './request-telemetry-aggregation.js';
import {
  AutoApprovalStatsStore,
  createEmptyAutoApprovalStats,
  type AutoApprovalStats,
  type AutoApprovalStatsRecord,
} from './auto-approval-stats.js';
import type { AutoApprovalSnapshot } from '../permissions/auto-approval.js';

export { MAIN_SOURCE } from '../utils/subagentNameContext.js';

export interface UiSubagentIdentity {
  id: string;
  type: string;
  taskName?: string;
}

export type UiEvent = (
  | (ApiResponseEvent & { 'event.name': typeof EVENT_API_RESPONSE })
  | (ApiErrorEvent & { 'event.name': typeof EVENT_API_ERROR })
  | (ToolCallEvent & { 'event.name': typeof EVENT_TOOL_CALL })
) &
  Partial<{
    subagent_id: string;
    subagent_type: string;
    subagent_task_name: string;
    tool_api_overlap_adjustment: ToolApiOverlapAdjustment;
  }>;

export {
  EVENT_API_ERROR,
  EVENT_API_RESPONSE,
  EVENT_TOOL_CALL,
} from './constants.js';

export interface ToolCallStats {
  count: number;
  success: number;
  fail: number;
  durationMs: number;
  /** Measured non-overlapping and overlapping duration. The remainder is unclassified. */
  timing?: { attributedMs: number; overlapMs: number };
  decisions: {
    [ToolCallDecision.ACCEPT]: number;
    [ToolCallDecision.REJECT]: number;
    [ToolCallDecision.MODIFY]: number;
    [ToolCallDecision.AUTO_ACCEPT]: number;
  };
}

export interface SkillCallStats {
  count: number;
  success: number;
  fail: number;
}

export interface SkillMetrics {
  totalCalls: number;
  totalSuccess: number;
  totalFail: number;
  byName: Record<string, SkillCallStats>;
}

export interface GenerationTimingSample {
  model: string;
  /** From sending the request to its first visible output. */
  ttftMs: number;
  /** From the first to the last visible output. */
  generationDurationMs: number;
  /** Reasoning counted once. */
  outputTokens: number;
}

export interface GenerationMetrics {
  timedRequests: number;
  /** Summed over every timed request. */
  totalTtftMs: number;
  /**
   * Generation time of the requests whose window is at least 100 ms. Older
   * clients divide `totalThroughputOutputTokens` by it, so its meaning stays.
   */
  totalGenerationDurationMs: number;
  /** Output tokens of the same requests as `totalGenerationDurationMs`. */
  totalThroughputOutputTokens: number;
  /** Generation time summed over every timed request, like `totalTtftMs`. */
  totalTimedGenerationDurationMs: number;
  /**
   * Output tokens, reasoning counted once, of the timed requests that
   * reported any. Output speed divides them by `totalOutputSpeedDurationMs`.
   */
  totalOutputSpeedTokens: number;
  /**
   * TTFT plus generation time of the same requests as
   * `totalOutputSpeedTokens`: each one's time from sending it to its last
   * visible output.
   */
  totalOutputSpeedDurationMs: number;
  last?: GenerationTimingSample;
}

/**
 * Per-model counters without the nested source breakdown. Used both as the
 * aggregate `ModelMetrics` shape (via extension) and as the value type of the
 * `bySource` map — keeping the type non-recursive.
 */
export interface ModelMetricsCore {
  api: {
    totalRequests: number;
    totalErrors: number;
    totalLatencyMs: number;
    totalErrorLatencyMs?: number;
  };
  tokens: {
    prompt: number;
    candidates: number;
    total: number;
    cached: number;
    thoughts: number;
  };
}

export interface ModelMetrics extends ModelMetricsCore {
  /**
   * Per-source breakdown. Keys are subagent names, or `MAIN_SOURCE` ("main")
   * for calls originating from the main conversation. Every API call that
   * increments an aggregate counter also increments the matching per-source
   * record so the two views stay consistent.
   */
  bySource: Record<string, ModelMetricsCore>;
}

/** One timed, non-internal response, for the per-request speed timeline. */
export interface RequestTimingSample {
  /** Event time, epoch ms. */
  at: number;
  ttftMs: number;
  /** From the first to the last visible output. */
  generationMs: number;
  /** Reasoning counted once. */
  outputTokens: number;
  /** Subagent that issued the request; absent for the main conversation. */
  source?: string;
}

/** One failed API call. */
export interface RequestFailureSample {
  /** Event time, epoch ms. */
  at: number;
  /** HTTP status code, else error type, else `unknown`. */
  kind: string;
  source?: string;
}

/**
 * Model totals for the daemon stats route. Generation timing lives here, not
 * in `ModelMetrics`, because `models` is also written to managed usage records
 * whose model entries are validated against a closed set of keys.
 */
export interface StatsModelMetrics extends ModelMetricsCore {
  generation?: GenerationMetrics;
  /** Most recent timed responses, oldest first, capped at `MAX_TIMING_SAMPLES`. */
  timingSamples?: RequestTimingSample[];
  /** Failed calls by kind, and the most recent ones (oldest first). */
  failures?: {
    byKind: Record<string, number>;
    recent: RequestFailureSample[];
  };
}

/** Per-model response timeline length kept for the stats route. */
export const MAX_TIMING_SAMPLES = 200;
/** Per-model failure timeline length kept for the stats route. */
export const MAX_FAILURE_SAMPLES = 50;

function eventTime(event: { 'event.timestamp'?: string }): number {
  const parsed = Date.parse(event['event.timestamp'] ?? '');
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function pushCapped<T>(list: T[], item: T, cap: number): void {
  list.push(item);
  if (list.length > cap) list.splice(0, list.length - cap);
}

export interface SessionMetrics {
  models: Record<string, ModelMetrics>;
  /** Provider-normalized model totals exposed by the daemon stats route. */
  statsModels?: Record<string, StatsModelMetrics>;
  /** Per-event output estimates; absent for models restored from raw-only history. */
  billableOutputTokens?: Record<
    string,
    { total: number; bySource: Record<string, number> }
  >;
  generation?: GenerationMetrics;
  /**
   * Per-instance subagent metadata (invocation id → business name + agent
   * type).
   */
  sourceMeta?: Record<string, { name: string; type: string }>;
  /** Per-instance subagent counters keyed by invocation id. */
  sourceMetrics?: Record<string, ModelMetricsCore>;
  tools: {
    totalCalls: number;
    totalSuccess: number;
    totalFail: number;
    totalDurationMs: number;
    totalDecisions: {
      [ToolCallDecision.ACCEPT]: number;
      [ToolCallDecision.REJECT]: number;
      [ToolCallDecision.MODIFY]: number;
      [ToolCallDecision.AUTO_ACCEPT]: number;
    };
    byName: Record<string, ToolCallStats>;
  };
  files: {
    totalLinesAdded: number;
    totalLinesRemoved: number;
  };
  skills?: SkillMetrics;
}

const createInitialModelMetricsCore = (): ModelMetricsCore => ({
  api: {
    totalRequests: 0,
    totalErrors: 0,
    totalLatencyMs: 0,
  },
  tokens: {
    prompt: 0,
    candidates: 0,
    total: 0,
    cached: 0,
    thoughts: 0,
  },
});

// `bySource` keys are user-controlled subagent names. Using a prototype-free
// map avoids crashes when a subagent is named after an inherited Object
// member (e.g. `constructor`, `toString`, `hasOwnProperty`), which would
// otherwise short-circuit `!bySource[name]` checks and return the inherited
// prototype member as the "bucket".
const createInitialModelMetrics = (): ModelMetrics => ({
  ...createInitialModelMetricsCore(),
  bySource: Object.create(null) as Record<string, ModelMetricsCore>,
});

/**
 * `structuredClone` copies own properties onto a FRESH object with
 * `Object.prototype` — it does not preserve the null prototype above, so a
 * plain clone silently re-arms the crash that comment describes, permanently,
 * for every `bySource` map it touches. Every snapshot/restore clone goes
 * through here so the guard survives a replay rollback.
 */
export const MAX_TRACKED_EXECUTION_IDS = 10_000;

const workflowOutputTokensByMetrics = new WeakMap<SessionMetrics, number>();
const executionIdsByMetrics = new WeakMap<SessionMetrics, Set<string>>();
const successfulExecutionIdsByMetrics = new WeakMap<
  SessionMetrics,
  Set<string>
>();
// Once a long-lived session exceeds MAX_TRACKED_EXECUTION_IDS distinct ids,
// drop both sets and fall back to conservative matching rather than retaining
// an unbounded set or exposing a truncated partial id list.
const executionIdsOverflowed = new WeakSet<SessionMetrics>();

export function getRequestExecutionIds(
  metrics: SessionMetrics,
): ReadonlySet<string> | undefined {
  return executionIdsByMetrics.get(metrics);
}

export function getSuccessfulRequestExecutionIds(
  metrics: SessionMetrics,
): ReadonlySet<string> | undefined {
  return successfulExecutionIdsByMetrics.get(metrics);
}

function overflowExecutionIds(metrics: SessionMetrics): void {
  executionIdsOverflowed.add(metrics);
  executionIdsByMetrics.delete(metrics);
  successfulExecutionIdsByMetrics.delete(metrics);
}

function recordRequestExecutionId(
  metrics: SessionMetrics,
  executionId: string | undefined,
  successful = false,
): void {
  if (!executionId || executionIdsOverflowed.has(metrics)) return;
  const ids = executionIdsByMetrics.get(metrics) ?? new Set<string>();
  if (!ids.has(executionId) && ids.size >= MAX_TRACKED_EXECUTION_IDS) {
    overflowExecutionIds(metrics);
    return;
  }
  ids.add(executionId);
  executionIdsByMetrics.set(metrics, ids);
  if (successful) {
    const successfulIds =
      successfulExecutionIdsByMetrics.get(metrics) ?? new Set<string>();
    if (
      !successfulIds.has(executionId) &&
      successfulIds.size >= MAX_TRACKED_EXECUTION_IDS
    ) {
      overflowExecutionIds(metrics);
      return;
    }
    successfulIds.add(executionId);
    successfulExecutionIdsByMetrics.set(metrics, successfulIds);
  }
}

const cloneSessionMetrics = (metrics: SessionMetrics): SessionMetrics => {
  const clone = structuredClone(metrics);
  const workflowOutputTokens = workflowOutputTokensByMetrics.get(metrics);
  if (workflowOutputTokens !== undefined) {
    workflowOutputTokensByMetrics.set(clone, workflowOutputTokens);
  }
  if (executionIdsOverflowed.has(metrics)) {
    executionIdsOverflowed.add(clone);
  } else {
    const executionIds = executionIdsByMetrics.get(metrics);
    if (executionIds) {
      executionIdsByMetrics.set(clone, new Set(executionIds));
    }
    const successfulExecutionIds = successfulExecutionIdsByMetrics.get(metrics);
    if (successfulExecutionIds) {
      successfulExecutionIdsByMetrics.set(
        clone,
        new Set(successfulExecutionIds),
      );
    }
  }
  clone.models = Object.assign(
    Object.create(null) as SessionMetrics['models'],
    clone.models,
  );
  for (const model of Object.values(clone.models)) {
    model.bySource = Object.assign(
      Object.create(null) as Record<string, ModelMetricsCore>,
      model.bySource,
    );
  }
  if (clone.sourceMeta) {
    clone.sourceMeta = Object.assign(
      Object.create(null) as NonNullable<SessionMetrics['sourceMeta']>,
      clone.sourceMeta,
    );
  }
  if (clone.sourceMetrics) {
    clone.sourceMetrics = Object.assign(
      Object.create(null) as NonNullable<SessionMetrics['sourceMetrics']>,
      clone.sourceMetrics,
    );
  }
  if (clone.statsModels) {
    clone.statsModels = Object.assign(
      Object.create(null) as NonNullable<SessionMetrics['statsModels']>,
      clone.statsModels,
    );
    for (const model of Object.values(clone.statsModels)) {
      if (model.failures) {
        model.failures.byKind = Object.assign(
          Object.create(null) as Record<string, number>,
          model.failures.byKind,
        );
      }
    }
  }
  if (clone.billableOutputTokens) {
    clone.billableOutputTokens = Object.assign(
      Object.create(null) as NonNullable<
        SessionMetrics['billableOutputTokens']
      >,
      clone.billableOutputTokens,
    );
    for (const model of Object.values(clone.billableOutputTokens)) {
      model.bySource = Object.assign(
        Object.create(null) as Record<string, number>,
        model.bySource,
      );
    }
  }
  return clone;
};

function isDaemonModelUsage(event: ApiResponseEvent): boolean {
  // The daemon tags both IDs with the usage source. A prompt ID alone can
  // belong to a regular model response.
  const source = event.prompt_id;
  return (
    (source === 'voice' || source === 'live') &&
    typeof event.response_id === 'string' &&
    event.response_id.startsWith(`${source}-`)
  );
}

const createInitialSkillMetrics = (): SkillMetrics => ({
  totalCalls: 0,
  totalSuccess: 0,
  totalFail: 0,
  byName: {},
});

const createInitialGenerationMetrics = (): GenerationMetrics => ({
  timedRequests: 0,
  totalTtftMs: 0,
  totalGenerationDurationMs: 0,
  totalThroughputOutputTokens: 0,
  totalTimedGenerationDurationMs: 0,
  totalOutputSpeedTokens: 0,
  totalOutputSpeedDurationMs: 0,
});

const getEventTotalTokenCount = (event: ApiResponseEvent): number => {
  if (event.total_token_count > 0) return event.total_token_count;
  const input =
    event.input_token_count > 0
      ? event.input_token_count
      : event.cached_content_token_count;
  return (
    input +
    event.output_token_count +
    (outputIncludesThoughts(event.auth_type) ? 0 : event.thoughts_token_count)
  );
};

const getEventBillableOutputTokens = (event: ApiResponseEvent): number =>
  outputTokenCount(
    {
      input: event.input_token_count,
      output: event.output_token_count,
      thoughts: event.thoughts_token_count,
      total: event.total_token_count,
    },
    event.auth_type,
  );

const getLegacySubagentId = (
  event: { prompt_id?: string; subagent_name?: string },
  sessionId?: string,
): string | undefined => {
  if (
    !sessionId ||
    !event.subagent_name ||
    !event.prompt_id ||
    isInternalPromptId(event.prompt_id)
  ) {
    return undefined;
  }

  const parts = event.prompt_id.split('#');
  if (parts.length !== 3) return undefined;

  const [promptSessionId, subagentId, round] = parts;
  return promptSessionId === sessionId && subagentId && /^\d+$/.test(round)
    ? subagentId
    : undefined;
};

const createInitialMetrics = (): SessionMetrics => ({
  models: Object.create(null) as SessionMetrics['models'],
  tools: {
    totalCalls: 0,
    totalSuccess: 0,
    totalFail: 0,
    totalDurationMs: 0,
    totalDecisions: {
      [ToolCallDecision.ACCEPT]: 0,
      [ToolCallDecision.REJECT]: 0,
      [ToolCallDecision.MODIFY]: 0,
      [ToolCallDecision.AUTO_ACCEPT]: 0,
    },
    byName: {},
  },
  files: {
    totalLinesAdded: 0,
    totalLinesRemoved: 0,
  },
  skills: createInitialSkillMetrics(),
});

/**
 * The slice of telemetry state a session-swap replay overwrites.
 *
 * `LlmClient.initialize()` takes this snapshot immediately before it
 * replays an incoming session's stored history — it is the only caller that
 * knows whether a replay is about to happen (the decision is the client's
 * private `initializedSessionId`, not the config session id). Everything
 * after that replay can still fail: the rest of initialization,
 * background-agent recovery, building the resumed history, the UI swap. The
 * `/resume` and `/branch` catch blocks roll core back to the old session,
 * but this service has no subtraction API — `resetSession` clears one bucket
 * and `reset()` would take the surviving session's live data with it — so an
 * abandoned swap would otherwise leak a full copy of the dead session's
 * history into the process-wide totals for the life of the process, and
 * `persistSessionUsage` would later write that inflated figure out (#9833).
 *
 * Callers never take or restore snapshots directly; they open a swap
 * transaction on `LlmClient` (`beginTelemetrySwap`), which owns the
 * snapshot for exactly one swap and settles or aborts it.
 * Restore overwrites rather than subtracts, so it is safe to apply after a
 * rollback has already replayed something else on top (the `/branch`
 * rollback re-initializes the parent session).
 */
export interface UiTelemetryReplaySnapshot {
  readonly metrics: SessionMetrics;
  readonly liveMetrics: SessionMetrics;
  readonly sessionStartTime: Date;
  readonly runStartTime: Date;
  readonly sessionId: string;
  /** Absent when the session had no bucket yet — restore removes it again. */
  readonly sessionMetrics: SessionMetrics | undefined;
  readonly sessionLiveMetrics: SessionMetrics | undefined;
  readonly sessionRunStartTime: Date | undefined;
  readonly sessionOutputBaseline: number | undefined;
  readonly sessionAutoApprovalRecords:
    | readonly AutoApprovalStatsRecord[]
    | undefined;
  readonly sessionWasClosed: boolean;
  /**
   * The session the process was on when the replay began — the one a failed
   * swap rolls back to. Absent when no session was initialized yet (the
   * process's first replay). The `/branch` rollback's own re-initialize
   * replays this session, and that replay's `resetSession` wipes its live
   * bucket; only what the transcript persists comes back. Restore puts the
   * captured bucket back so in-memory-only state (skill invocations are
   * never persisted) survives the round trip.
   */
  readonly outgoingSessionId?: string;
  /** Absent when the outgoing session had no bucket yet — restore removes it. */
  readonly outgoingSessionMetrics?: SessionMetrics | undefined;
  readonly outgoingSessionLiveMetrics?: SessionMetrics | undefined;
  readonly outgoingSessionRunStartTime?: Date | undefined;
  readonly outgoingSessionOutputBaseline?: number | undefined;
  readonly outgoingSessionAutoApprovalRecords?:
    | readonly AutoApprovalStatsRecord[]
    | undefined;
  readonly outgoingSessionWasClosed?: boolean;
  readonly lastPromptTokenCount: number;
  readonly lastCachedContentTokenCount: number;
}

export class UiTelemetryService extends EventEmitter {
  static readonly #MAX_CLOSED_SESSIONS = 1000;
  #metrics: SessionMetrics = createInitialMetrics();
  #liveMetrics: SessionMetrics = createInitialMetrics();
  #sessionMetrics: Map<string, SessionMetrics> = new Map();
  #sessionLiveMetrics: Map<string, SessionMetrics> = new Map();
  #sessionRunStartTimes: Map<string, Date> = new Map();
  #sessionOutputBaselines: Map<string, number> = new Map();
  #sessionAutoApprovalStats: Map<string, AutoApprovalStatsStore> = new Map();
  #closedSessions: Set<string> = new Set();
  #lastPromptTokenCount = 0;
  #lastCachedContentTokenCount = 0;
  /** Display/session lifetime. Kept intact when a new run begins. */
  #sessionStartTime: Date = new Date();
  /** Lifetime of the usage counters written for the active run. */
  #runStartTime: Date = new Date();

  addEvent(event: UiEvent, sessionId?: string) {
    this.#record(event, sessionId, true);
  }

  /**
   * Accumulates a stored event that a resume replayed. It counts toward the
   * display aggregate — a resumed session's `/stats` legitimately shows the
   * conversation's history — but not toward {@link getLiveMetrics}, because
   * those tokens were spent by an earlier run and were already persisted then.
   * Billing them again is what made a seven-minute resume of a long
   * conversation look like it spent the whole conversation's tokens.
   */
  addReplayedEvent(event: UiEvent, sessionId?: string) {
    this.#record(event, sessionId, false);
  }

  #getOrCreateSessionLiveMetrics(sessionId: string): SessionMetrics {
    let liveBucket = this.#sessionLiveMetrics.get(sessionId);
    if (!liveBucket) {
      liveBucket = createInitialMetrics();
      this.#sessionLiveMetrics.set(sessionId, liveBucket);
      this.#sessionRunStartTimes.set(sessionId, new Date());
    }
    return liveBucket;
  }

  #record(event: UiEvent, sessionId: string | undefined, live: boolean) {
    if (!this.#accumulateEvent(this.#metrics, event)) return;
    if (live) this.#accumulateEvent(this.#liveMetrics, event);

    if (sessionId && !this.#closedSessions.has(sessionId)) {
      if (!this.#sessionMetrics.has(sessionId)) {
        this.#sessionMetrics.set(sessionId, createInitialMetrics());
      }
      this.#accumulateEvent(
        this.#sessionMetrics.get(sessionId)!,
        event,
        sessionId,
      );
      if (live) {
        this.#accumulateEvent(
          this.#getOrCreateSessionLiveMetrics(sessionId),
          event,
        );
      }
    }

    this.emit('update', {
      metrics: this.#metrics,
      lastPromptTokenCount: this.#lastPromptTokenCount,
      event,
    });
  }

  getMetrics(): SessionMetrics {
    return this.#metrics;
  }

  /**
   * Usage this process produced itself, excluding history a resume replayed.
   * This is what cross-session usage history persists; with no replay it is
   * field-for-field identical to {@link getMetrics}.
   */
  getLiveMetrics(): SessionMetrics {
    return this.#liveMetrics;
  }

  /** Starts a new run without restarting the conversation's wall clock. */
  resetLiveMetrics(): void {
    this.#liveMetrics = createInitialMetrics();
    this.#runStartTime = new Date();
  }

  getMetricsForSession(sessionId: string): SessionMetrics {
    return this.#sessionMetrics.get(sessionId) ?? createInitialMetrics();
  }

  /**
   * Usage produced live for a single session in this process, excluding
   * replayed or restored transcript history. Used by multi-session daemon/ACP
   * teardown to persist only that session's own delta.
   */
  getLiveMetricsForSession(sessionId: string): SessionMetrics | undefined {
    return this.#sessionLiveMetrics.get(sessionId);
  }

  recordAutoApproval(
    sessionId: string,
    toolCallId: string,
    snapshot: AutoApprovalSnapshot,
  ): boolean {
    if (sessionId.trim().length === 0 || this.#closedSessions.has(sessionId))
      return false;
    const store =
      this.#sessionAutoApprovalStats.get(sessionId) ??
      new AutoApprovalStatsStore();
    const recorded = store.record(toolCallId, snapshot);
    if (recorded) this.#sessionAutoApprovalStats.set(sessionId, store);
    return recorded;
  }

  getAutoApprovalStatsForSession(sessionId: string): AutoApprovalStats {
    return (
      this.#sessionAutoApprovalStats.get(sessionId)?.stats() ??
      createEmptyAutoApprovalStats()
    );
  }

  getRunStartTimeForSession(sessionId: string): Date | undefined {
    return this.#sessionRunStartTimes.get(sessionId);
  }

  /**
   * Output tokens counted toward workflow budgets for this session, including
   * the main loop and subagents. Voice and Live usage still contributes to the
   * per-model session totals.
   */
  getTotalOutputTokens(sessionId: string): number {
    const metrics = this.#sessionMetrics.get(sessionId);
    const responseTokens = metrics
      ? workflowOutputTokensByMetrics.get(metrics)
      : undefined;
    return (
      (this.#sessionOutputBaselines.get(sessionId) ?? 0) + (responseTokens ?? 0)
    );
  }

  restoreSessionOutputTokensBaseline(sessionId: string, total: number): void {
    if (!Number.isFinite(total) || total < 0 || total > Number.MAX_SAFE_INTEGER)
      return;
    const current = this.getTotalOutputTokens(sessionId);
    if (total > current)
      this.#sessionOutputBaselines.set(
        sessionId,
        (this.#sessionOutputBaselines.get(sessionId) ?? 0) + total - current,
      );
    this.#closedSessions.delete(sessionId);
  }

  restoreSessionModelMetrics(
    sessionId: string,
    models: SessionMetrics['models'],
  ): void {
    const restoredTotal = Object.values(models).reduce(
      (total, model) => total + model.tokens.candidates,
      0,
    );
    // A warm owner already includes these requests. A cold owner restores
    // the Session ledger without charging historical requests to this process.
    if (this.getTotalOutputTokens(sessionId) >= restoredTotal) return;
    const metrics =
      this.#sessionMetrics.get(sessionId) ?? createInitialMetrics();
    metrics.models = cloneSessionMetrics({
      ...createInitialMetrics(),
      models,
    }).models;
    workflowOutputTokensByMetrics.set(metrics, restoredTotal);
    // Raw history has no per-event convention. Never replace its full estimate
    // with an authoritative count containing only subsequent live requests.
    delete metrics.billableOutputTokens;
    this.#sessionMetrics.set(sessionId, metrics);
    this.#closedSessions.delete(sessionId);
  }

  recordSkillInvocation(
    skillName: string,
    success: boolean,
    sessionId?: string,
  ): void {
    this.#accumulateSkillInvocation(this.#metrics, skillName, success);
    // Skill invocations are never replayed from a transcript, so every one of
    // them belongs to this run and must reach the persisted counters too.
    this.#accumulateSkillInvocation(this.#liveMetrics, skillName, success);

    if (sessionId && !this.#closedSessions.has(sessionId)) {
      if (!this.#sessionMetrics.has(sessionId)) {
        this.#sessionMetrics.set(sessionId, createInitialMetrics());
      }
      this.#accumulateSkillInvocation(
        this.#sessionMetrics.get(sessionId)!,
        skillName,
        success,
      );
      this.#accumulateSkillInvocation(
        this.#getOrCreateSessionLiveMetrics(sessionId),
        skillName,
        success,
      );
    }

    this.emit('update', {
      metrics: this.#metrics,
      lastPromptTokenCount: this.#lastPromptTokenCount,
    });
  }

  getLastPromptTokenCount(): number {
    return this.#lastPromptTokenCount;
  }

  setLastPromptTokenCount(lastPromptTokenCount: number): void {
    this.#lastPromptTokenCount = lastPromptTokenCount;
    this.emit('update', {
      metrics: this.#metrics,
      lastPromptTokenCount: this.#lastPromptTokenCount,
    });
  }

  getSessionStartTime(): Date {
    return this.#sessionStartTime;
  }

  /** Clock for the displayed conversation, independent of the current run. */
  setSessionStartTime(startTime: Date, sessionId?: string): void {
    this.#sessionStartTime = new Date(startTime);
    // The initial UI subscription can predate replay's clock binding.
    this.emit('update', {
      metrics: this.#metrics,
      lastPromptTokenCount: this.#lastPromptTokenCount,
      clockSessionId: sessionId,
    });
  }

  /** Start of the active run for persisted usage records, not the UI clock. */
  getRunStartTime(): Date {
    return this.#runStartTime;
  }

  getLastCachedContentTokenCount(): number {
    return this.#lastCachedContentTokenCount;
  }

  setLastCachedContentTokenCount(count: number): void {
    this.#lastCachedContentTokenCount = count;
  }

  /**
   * Captures everything a session replay is about to overwrite, so a session
   * swap that fails after replaying can put the state back. See
   * {@link UiTelemetryReplaySnapshot} for why a snapshot is the only
   * compensation available (no subtraction API).
   *
   * `outgoingSessionId` is the session the process was on when the replay
   * begins — the swap transaction's begin-time `outgoingHint`, falling back
   * to `LlmClient.initializedSessionId`. An earlier failed swap's abort
   * clears `initializedSessionId`, so keying on it alone would capture no
   * outgoing session and lose the live bucket (#9844 review). Its bucket and
   * closed flag are captured too: the `/branch` rollback re-initializes that
   * session, and the re-initialize's `resetSession` wipes its live bucket —
   * only what the transcript persists comes back (skill invocations never
   * do), so restore must put the captured bucket back.
   */
  snapshotForReplay(
    sessionId: string,
    outgoingSessionId?: string,
  ): UiTelemetryReplaySnapshot {
    const outgoing =
      outgoingSessionId && outgoingSessionId !== sessionId
        ? outgoingSessionId
        : undefined;
    const sessionMetrics = this.#sessionMetrics.get(sessionId);
    const sessionLiveMetrics = this.#sessionLiveMetrics.get(sessionId);
    const sessionRunStartTime = this.#sessionRunStartTimes.get(sessionId);
    const sessionAutoApprovalRecords = this.#sessionAutoApprovalStats
      .get(sessionId)
      ?.records();
    const outgoingSessionMetrics = outgoing
      ? this.#sessionMetrics.get(outgoing)
      : undefined;
    const outgoingSessionLiveMetrics = outgoing
      ? this.#sessionLiveMetrics.get(outgoing)
      : undefined;
    const outgoingSessionRunStartTime = outgoing
      ? this.#sessionRunStartTimes.get(outgoing)
      : undefined;
    const outgoingSessionAutoApprovalRecords = outgoing
      ? this.#sessionAutoApprovalStats.get(outgoing)?.records()
      : undefined;
    return {
      metrics: cloneSessionMetrics(this.#metrics),
      liveMetrics: cloneSessionMetrics(this.#liveMetrics),
      sessionStartTime: new Date(this.#sessionStartTime),
      runStartTime: new Date(this.#runStartTime),
      sessionId,
      sessionMetrics: sessionMetrics
        ? cloneSessionMetrics(sessionMetrics)
        : undefined,
      sessionLiveMetrics: sessionLiveMetrics
        ? cloneSessionMetrics(sessionLiveMetrics)
        : undefined,
      sessionRunStartTime: sessionRunStartTime
        ? new Date(sessionRunStartTime)
        : undefined,
      sessionOutputBaseline: this.#sessionOutputBaselines.get(sessionId),
      sessionAutoApprovalRecords,
      sessionWasClosed: this.#closedSessions.has(sessionId),
      outgoingSessionId: outgoing,
      outgoingSessionMetrics: outgoingSessionMetrics
        ? cloneSessionMetrics(outgoingSessionMetrics)
        : undefined,
      outgoingSessionLiveMetrics: outgoingSessionLiveMetrics
        ? cloneSessionMetrics(outgoingSessionLiveMetrics)
        : undefined,
      outgoingSessionRunStartTime: outgoingSessionRunStartTime
        ? new Date(outgoingSessionRunStartTime)
        : undefined,
      outgoingSessionOutputBaseline: outgoing
        ? this.#sessionOutputBaselines.get(outgoing)
        : undefined,
      outgoingSessionAutoApprovalRecords,
      outgoingSessionWasClosed: outgoing
        ? this.#closedSessions.has(outgoing)
        : undefined,
      lastPromptTokenCount: this.#lastPromptTokenCount,
      lastCachedContentTokenCount: this.#lastCachedContentTokenCount,
    };
  }

  /**
   * Puts back the state {@link snapshotForReplay} captured, undoing the
   * replay of an abandoned session swap. Overwrites rather than subtracts,
   * so it stays correct when applied after the rollback's own re-initialize
   * replayed something else on top. Only the snapshotted sessions' buckets
   * are touched — every other session's live data survives, which is what
   * makes this usable on a rollback path where the old session is still
   * live. Emits `update` so keyed displays re-render the restored state.
   */
  restoreFromReplaySnapshot(snapshot: UiTelemetryReplaySnapshot): void {
    this.#metrics = cloneSessionMetrics(snapshot.metrics);
    this.#liveMetrics = cloneSessionMetrics(snapshot.liveMetrics);
    this.#sessionStartTime = new Date(snapshot.sessionStartTime);
    this.#runStartTime = new Date(snapshot.runStartTime);
    this.#restoreSessionState(
      snapshot.sessionId,
      snapshot.sessionMetrics,
      snapshot.sessionLiveMetrics,
      snapshot.sessionRunStartTime,
      snapshot.sessionWasClosed,
      snapshot.sessionOutputBaseline,
      snapshot.sessionAutoApprovalRecords,
    );
    if (snapshot.outgoingSessionId) {
      this.#restoreSessionState(
        snapshot.outgoingSessionId,
        snapshot.outgoingSessionMetrics,
        snapshot.outgoingSessionLiveMetrics,
        snapshot.outgoingSessionRunStartTime,
        snapshot.outgoingSessionWasClosed,
        snapshot.outgoingSessionOutputBaseline,
        snapshot.outgoingSessionAutoApprovalRecords,
      );
    }
    this.#lastPromptTokenCount = snapshot.lastPromptTokenCount;
    this.#lastCachedContentTokenCount = snapshot.lastCachedContentTokenCount;
    this.emit('update', {
      metrics: this.#metrics,
      lastPromptTokenCount: this.#lastPromptTokenCount,
      clockSessionId: snapshot.outgoingSessionId,
    });
  }

  #restoreSessionState(
    sessionId: string,
    metrics: SessionMetrics | undefined,
    liveMetrics: SessionMetrics | undefined,
    runStartTime: Date | undefined,
    wasClosed: boolean | undefined,
    outputBaseline: number | undefined,
    autoApprovalRecords: readonly AutoApprovalStatsRecord[] | undefined,
  ): void {
    if (metrics) {
      this.#sessionMetrics.set(sessionId, cloneSessionMetrics(metrics));
    } else {
      // No bucket existed before the replay; the replay created one. Drop it
      // rather than leave an empty bucket that reads as a live session.
      this.#sessionMetrics.delete(sessionId);
    }
    if (liveMetrics) {
      this.#sessionLiveMetrics.set(sessionId, cloneSessionMetrics(liveMetrics));
    } else {
      this.#sessionLiveMetrics.delete(sessionId);
    }
    if (runStartTime) {
      this.#sessionRunStartTimes.set(sessionId, new Date(runStartTime));
    } else {
      this.#sessionRunStartTimes.delete(sessionId);
    }
    if (outputBaseline === undefined) {
      this.#sessionOutputBaselines.delete(sessionId);
    } else {
      this.#sessionOutputBaselines.set(sessionId, outputBaseline);
    }
    if (autoApprovalRecords) {
      const store = new AutoApprovalStatsStore();
      store.restore(autoApprovalRecords);
      this.#sessionAutoApprovalStats.set(sessionId, store);
    } else {
      this.#sessionAutoApprovalStats.delete(sessionId);
    }
    if (wasClosed) {
      this.#closedSessions.add(sessionId);
    } else {
      this.#closedSessions.delete(sessionId);
    }
  }

  /**
   * Resets metrics to the initial state (used when resuming a session).
   */
  reset(): void {
    this.#metrics = createInitialMetrics();
    this.#liveMetrics = createInitialMetrics();
    this.#sessionMetrics.clear();
    this.#sessionLiveMetrics.clear();
    this.#sessionRunStartTimes.clear();
    this.#sessionOutputBaselines.clear();
    this.#sessionAutoApprovalStats.clear();
    this.#closedSessions.clear();
    this.#lastPromptTokenCount = 0;
    this.#lastCachedContentTokenCount = 0;
    this.#sessionStartTime = new Date();
    this.#runStartTime = new Date();
    this.emit('update', {
      metrics: this.#metrics,
      lastPromptTokenCount: this.#lastPromptTokenCount,
      clockSessionId: undefined,
    });
  }

  resetSession(sessionId: string): void {
    this.#sessionOutputBaselines.delete(sessionId);
    this.#sessionAutoApprovalStats.delete(sessionId);
    this.#sessionMetrics.set(sessionId, createInitialMetrics());
    this.#sessionLiveMetrics.delete(sessionId);
    this.#sessionRunStartTimes.delete(sessionId);
    this.#closedSessions.delete(sessionId);
  }

  removeSession(sessionId: string): void {
    this.#sessionOutputBaselines.delete(sessionId);
    this.#sessionAutoApprovalStats.delete(sessionId);
    this.#sessionMetrics.delete(sessionId);
    this.#sessionLiveMetrics.delete(sessionId);
    this.#sessionRunStartTimes.delete(sessionId);
    this.#closedSessions.add(sessionId);
    if (this.#closedSessions.size > UiTelemetryService.#MAX_CLOSED_SESSIONS) {
      const oldest = this.#closedSessions.values().next().value;
      if (oldest) this.#closedSessions.delete(oldest);
    }
  }

  #accumulateEvent(
    metrics: SessionMetrics,
    event: UiEvent,
    sessionId?: string,
  ): boolean {
    switch (event['event.name']) {
      case EVENT_API_RESPONSE:
        this.#accumulateApiResponse(metrics, event, sessionId);
        this.#applyToolApiOverlaps(
          metrics,
          event['tool_api_overlap_adjustment'],
        );
        return true;
      case EVENT_API_ERROR:
        this.#accumulateApiError(metrics, event, sessionId);
        this.#applyToolApiOverlaps(
          metrics,
          event['tool_api_overlap_adjustment'],
        );
        return true;
      case EVENT_TOOL_CALL:
        this.#accumulateToolCall(metrics, event);
        return true;
      default:
        return false;
    }
  }

  #applyToolApiOverlaps(
    metrics: SessionMetrics,
    adjustment: ToolApiOverlapAdjustment | undefined,
  ): void {
    this.#applyToolApiOverlap(metrics, adjustment);
    if (!Array.isArray(adjustment?.additional)) return;
    for (const delta of adjustment.additional)
      this.#applyToolApiOverlap(metrics, delta);
  }

  #applyToolApiOverlap(
    metrics: SessionMetrics,
    adjustment: ToolApiOverlapDelta | undefined,
  ): void {
    if (
      !adjustment ||
      !Object.hasOwn(metrics.tools.byName, adjustment.functionName) ||
      !(adjustment.overlapMs > 0)
    )
      return;
    const tool = metrics.tools.byName[adjustment.functionName];
    const attributedMs =
      (tool.timing?.attributedMs ?? 0) + adjustment.attributedDeltaMs;
    const overlapMs = (tool.timing?.overlapMs ?? 0) + adjustment.overlapMs;
    if (
      !Number.isFinite(attributedMs + overlapMs) ||
      attributedMs < 0 ||
      attributedMs + overlapMs > tool.durationMs
    )
      return;
    tool.timing = { attributedMs, overlapMs };
  }

  #accumulateApiResponse(
    metrics: SessionMetrics,
    event: ApiResponseEvent,
    sessionId?: string,
  ): void {
    recordRequestExecutionId(metrics, event.execution_id, true);
    if (sessionId && !isDaemonModelUsage(event)) {
      workflowOutputTokensByMetrics.set(
        metrics,
        (workflowOutputTokensByMetrics.get(metrics) ?? 0) +
          event.output_token_count,
      );
    }
    const modelMetrics = this.#getOrCreateModelMetrics(metrics, event.model);
    const statsModelMetrics = sessionId
      ? this.#getOrCreateStatsModelMetrics(metrics, event.model)
      : undefined;
    const sourceMetrics = this.#getOrCreateSourceMetrics(
      modelMetrics,
      event.subagent_name ?? MAIN_SOURCE,
    );
    const invocationMetrics = sessionId
      ? this.#getOrCreateInvocationMetrics(metrics, event, sessionId)
      : undefined;
    const normalizedPromptTokens =
      event.input_token_count > 0
        ? event.input_token_count
        : event.cached_content_token_count;
    const normalizedTotalTokens = getEventTotalTokenCount(event);
    const billable = metrics.billableOutputTokens?.[event.model];
    if (billable) {
      const output = getEventBillableOutputTokens(event);
      const source = event.subagent_name ?? MAIN_SOURCE;
      billable.total += output;
      billable.bySource[source] = (billable.bySource[source] ?? 0) + output;
    }
    const accumulate = (
      bucket: ModelMetricsCore,
      prompt: number,
      total: number,
    ) => {
      bucket.api.totalRequests++;
      bucket.api.totalLatencyMs += event.duration_ms;
      bucket.tokens.prompt += prompt;
      bucket.tokens.candidates += event.output_token_count;
      bucket.tokens.total += total;
      bucket.tokens.cached += event.cached_content_token_count;
      bucket.tokens.thoughts += event.thoughts_token_count;
    };
    accumulate(modelMetrics, event.input_token_count, event.total_token_count);
    accumulate(sourceMetrics, event.input_token_count, event.total_token_count);
    if (statsModelMetrics) {
      accumulate(
        statsModelMetrics,
        normalizedPromptTokens,
        normalizedTotalTokens,
      );
    }
    if (invocationMetrics) {
      accumulate(
        invocationMetrics,
        normalizedPromptTokens,
        normalizedTotalTokens,
      );
    }

    const ttftMs = event.ttft_ms;
    const generationDurationMs = event.generation_ms;
    // Events recorded before `generation_ms` existed also predate counting
    // tool-call preparations as visible output, so their TTFT can span a
    // whole tool-call-only request. Leave them out of timing entirely.
    if (
      ttftMs === undefined ||
      !Number.isFinite(ttftMs) ||
      ttftMs < 0 ||
      generationDurationMs === undefined ||
      !Number.isFinite(generationDurationMs) ||
      generationDurationMs < 0 ||
      event.timing_excluded === true ||
      isAuxiliaryTimingPromptId(event.prompt_id)
    ) {
      return;
    }

    // Reasoning counted once: the time to the first visible output can be
    // spent on reasoning that some providers report apart from the output.
    const outputTokens = getEventBillableOutputTokens(event);
    const generationSample = {
      ttftMs,
      generationMs: generationDurationMs,
      throughputOutputTokens: event.output_token_count,
      outputSpeedTokens: outputTokens,
    };

    const generation = (metrics.generation ??=
      createInitialGenerationMetrics());
    accumulateGenerationTiming(generation, generationSample);
    if (statsModelMetrics) {
      accumulateGenerationTiming(
        (statsModelMetrics.generation ??= createInitialGenerationMetrics()),
        generationSample,
      );
      pushCapped(
        (statsModelMetrics.timingSamples ??= []),
        {
          at: eventTime(event),
          ttftMs,
          generationMs: generationDurationMs,
          outputTokens,
          ...(event.subagent_name ? { source: event.subagent_name } : {}),
        },
        MAX_TIMING_SAMPLES,
      );
    }
    generation.last = {
      model: event.model,
      ttftMs,
      generationDurationMs,
      outputTokens,
    };
  }

  #accumulateApiError(
    metrics: SessionMetrics,
    event: ApiErrorEvent,
    sessionId?: string,
  ): void {
    recordRequestExecutionId(metrics, event.execution_id);
    const modelMetrics = this.#getOrCreateModelMetrics(metrics, event.model);
    const statsModelMetrics = sessionId
      ? this.#getOrCreateStatsModelMetrics(metrics, event.model)
      : undefined;
    const sourceMetrics = this.#getOrCreateSourceMetrics(
      modelMetrics,
      event.subagent_name ?? MAIN_SOURCE,
    );
    const invocationMetrics = sessionId
      ? this.#getOrCreateInvocationMetrics(metrics, event, sessionId)
      : undefined;
    const buckets = [
      modelMetrics,
      ...(statsModelMetrics ? [statsModelMetrics] : []),
      sourceMetrics,
      ...(invocationMetrics ? [invocationMetrics] : []),
    ];

    for (const bucket of buckets) {
      bucket.api.totalRequests++;
      bucket.api.totalErrors++;
      bucket.api.totalLatencyMs += event.duration_ms;
      bucket.api.totalErrorLatencyMs =
        (bucket.api.totalErrorLatencyMs ?? 0) + event.duration_ms;
    }
    if (statsModelMetrics) {
      const kind = classifyRequestFailureKind(
        event.status_code,
        event.error_type,
      );
      const failures = (statsModelMetrics.failures ??= {
        byKind: Object.create(null) as Record<string, number>,
        recent: [],
      });
      failures.byKind[kind] = (failures.byKind[kind] ?? 0) + 1;
      pushCapped(
        failures.recent,
        {
          at: eventTime(event),
          kind,
          ...(event.subagent_name ? { source: event.subagent_name } : {}),
        },
        MAX_FAILURE_SAMPLES,
      );
    }
  }

  #getOrCreateInvocationMetrics(
    metrics: SessionMetrics,
    event: {
      subagent_name?: string;
      subagent_type?: string;
      subagent_id?: string;
      subagent_task_name?: string;
      prompt_id?: string;
    },
    sessionId?: string,
  ): ModelMetricsCore | undefined {
    const id = event.subagent_id ?? getLegacySubagentId(event, sessionId);
    if (!id) return undefined;

    const meta = (metrics.sourceMeta ??= Object.create(null) as Record<
      string,
      { name: string; type: string }
    >);
    const existingMeta = meta[id];
    meta[id] = {
      name:
        event.subagent_task_name ??
        existingMeta?.name ??
        event.subagent_name ??
        id,
      type:
        event.subagent_type ?? existingMeta?.type ?? event.subagent_name ?? '',
    };
    const sourceMetrics = (metrics.sourceMetrics ??= Object.create(
      null,
    ) as Record<string, ModelMetricsCore>);
    return (sourceMetrics[id] ??= createInitialModelMetricsCore());
  }

  #accumulateToolCall(metrics: SessionMetrics, event: ToolCallEvent): void {
    const { tools, files } = metrics;
    tools.totalCalls++;
    tools.totalDurationMs += event.duration_ms;

    if (event.success) {
      tools.totalSuccess++;
    } else {
      tools.totalFail++;
    }

    if (!tools.byName[event.function_name]) {
      tools.byName[event.function_name] = {
        count: 0,
        success: 0,
        fail: 0,
        durationMs: 0,
        decisions: {
          [ToolCallDecision.ACCEPT]: 0,
          [ToolCallDecision.REJECT]: 0,
          [ToolCallDecision.MODIFY]: 0,
          [ToolCallDecision.AUTO_ACCEPT]: 0,
        },
      };
    }

    const toolStats = tools.byName[event.function_name];
    toolStats.count++;
    toolStats.durationMs += event.duration_ms;
    const overlap = event.duration_overlap_ms ?? 0;
    const attributed =
      event.duration_attributed_ms ?? event.duration_ms - overlap;
    if (
      (event.duration_attributed_ms !== undefined ||
        event.duration_overlap_ms !== undefined) &&
      Number.isFinite(attributed + overlap) &&
      attributed >= 0 &&
      overlap >= 0 &&
      attributed + overlap <= event.duration_ms
    ) {
      const timing = (toolStats.timing ??= { attributedMs: 0, overlapMs: 0 });
      timing.attributedMs += attributed;
      timing.overlapMs += overlap;
    }
    if (event.success) {
      toolStats.success++;
    } else {
      toolStats.fail++;
    }

    if (event.decision) {
      tools.totalDecisions[event.decision]++;
      toolStats.decisions[event.decision]++;
    }

    if (event.metadata) {
      if (event.metadata['model_added_lines'] !== undefined) {
        files.totalLinesAdded += event.metadata['model_added_lines'];
      }
      if (event.metadata['model_removed_lines'] !== undefined) {
        files.totalLinesRemoved += event.metadata['model_removed_lines'];
      }
    }
  }

  #accumulateSkillInvocation(
    metrics: SessionMetrics,
    skillName: string,
    success: boolean,
  ): void {
    const skills = metrics.skills ?? createInitialSkillMetrics();
    metrics.skills = skills;

    skills.totalCalls++;
    if (success) {
      skills.totalSuccess++;
    } else {
      skills.totalFail++;
    }

    if (!Object.prototype.hasOwnProperty.call(skills.byName, skillName)) {
      Object.defineProperty(skills.byName, skillName, {
        value: {
          count: 0,
          success: 0,
          fail: 0,
        },
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }

    const skillStats = skills.byName[skillName];
    if (!skillStats) {
      return;
    }
    skillStats.count++;
    if (success) {
      skillStats.success++;
    } else {
      skillStats.fail++;
    }
  }

  #getOrCreateModelMetrics(
    metrics: SessionMetrics,
    modelName: string,
  ): ModelMetrics {
    if (!metrics.models[modelName]) {
      metrics.models[modelName] = createInitialModelMetrics();
      const billable = (metrics.billableOutputTokens ??= Object.create(
        null,
      ) as NonNullable<SessionMetrics['billableOutputTokens']>);
      billable[modelName] = {
        total: 0,
        bySource: Object.create(null) as Record<string, number>,
      };
    }
    return metrics.models[modelName];
  }

  #getOrCreateStatsModelMetrics(
    metrics: SessionMetrics,
    modelName: string,
  ): StatsModelMetrics {
    const statsModels = (metrics.statsModels ??= Object.create(null) as Record<
      string,
      StatsModelMetrics
    >);
    return (statsModels[modelName] ??= createInitialModelMetricsCore());
  }

  #getOrCreateSourceMetrics(
    modelMetrics: ModelMetrics,
    source: string,
  ): ModelMetricsCore {
    if (!modelMetrics.bySource[source]) {
      modelMetrics.bySource[source] = createInitialModelMetricsCore();
    }
    return modelMetrics.bySource[source];
  }
}

export const uiTelemetryService = new UiTelemetryService();
