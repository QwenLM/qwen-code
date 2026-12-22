/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type { Config } from '../config/config.js';
import { runLogger } from '../utils/runLogger.js';
import { EVENT_NAMES } from '../telemetry/eventNames.js';

export type TurnPhase =
  | 'input_prepare'
  | 'ready_wait'
  | 'request_prepare'
  | 'model_request'
  | 'recovery_wait'
  | 'tools'
  | 'finalization'
  | 'post_result'
  | 'orchestration';
interface Interval {
  phase: TurnPhase;
  start_ms: number;
  end_ms: number;
}
type EndInterval = (endedAt: number) => void;
export interface TurnTimingSnapshot {
  readonly submittedAtMs: number;
  readonly observedAtMs: number;
  readonly durationMs?: number;
}
const MAX_INTERVALS = 256;
// Exclusive wall-time attribution. Raw intervals retain overlapping work.
const PRIORITY: TurnPhase[] = [
  'post_result',
  'model_request',
  'tools',
  'recovery_wait',
  'ready_wait',
  'finalization',
  'request_prepare',
  'input_prepare',
  'orchestration',
];

/** One submission; no process-global state, prompt text, URLs or tool arguments. */
export class TurnTiming {
  private intervals: Interval[] = [];
  private active = new Set<EndInterval>();
  private endBase?: EndInterval;
  private finished = false;
  private incomplete = false;
  private outcome = 'cancelled';
  private trigger = 'unknown';
  private resultReadyAt?: number;
  private context?: {
    config?: Config;
    sessionId: string;
    requestSetId: string;
    promptId: string;
    querySource: string;
  };

  constructor(
    private readonly submittedAt: number,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.endBase = this.beginInterval('input_prepare', submittedAt);
  }

  start(context: NonNullable<TurnTiming['context']>): void {
    if (this.context || this.finished) return;
    this.context = context;
    this.report(EVENT_NAMES.TURN_STARTED, {});
  }

  /** 从提交时刻读取当前耗时，包含准备阶段；不结束计时区间或触发原有遥测。 */
  snapshot(): TurnTimingSnapshot {
    const observedAtMs = this.now();
    return Object.freeze({
      submittedAtMs: this.submittedAt,
      observedAtMs,
      ...(Number.isFinite(this.submittedAt) &&
      this.submittedAt >= 0 &&
      Number.isFinite(observedAtMs) &&
      observedAtMs >= this.submittedAt
        ? { durationMs: Math.round(observedAtMs - this.submittedAt) }
        : {}),
    });
  }

  begin(phase: TurnPhase, startedAt = this.now()): () => void {
    const end = this.beginInterval(phase, startedAt);
    return () => end(this.now());
  }

  private beginInterval(phase: TurnPhase, startedAt: number): EndInterval {
    if (this.finished) return () => {};
    const start = startedAt;
    let ended = false;
    const end = (endAt: number) => {
      if (ended) return;
      ended = true;
      this.active.delete(end);
      if (
        !Number.isFinite(start) ||
        !Number.isFinite(endAt) ||
        start < this.submittedAt ||
        endAt < start
      ) {
        this.incomplete = true;
        return;
      }
      if (this.intervals.length >= MAX_INTERVALS) {
        this.incomplete = true;
        return;
      }
      this.intervals.push({
        phase,
        start_ms: Math.round(start - this.submittedAt),
        end_ms: Math.round(endAt - this.submittedAt),
      });
    };
    this.active.add(end);
    return end;
  }

  phase(phase: TurnPhase, at = this.now()): void {
    this.endBase?.(at);
    this.endBase = this.beginInterval(phase, at);
  }

  async during<T>(phase: TurnPhase, work: () => Promise<T>): Promise<T> {
    const end = this.begin(phase);
    try {
      return await work();
    } finally {
      end();
    }
  }

  setTrigger(trigger: 'user_prompt' | 'continuation'): void {
    this.trigger = trigger;
  }

  /** Main result is ready in the CLI; this does not assert host receipt or paint. */
  resultReady(): void {
    if (this.finished || this.resultReadyAt !== undefined) return;
    const at = this.now();
    if (
      !Number.isFinite(this.submittedAt) ||
      this.submittedAt < 0 ||
      !Number.isFinite(at) ||
      at < this.submittedAt
    ) {
      this.incomplete = true;
      return;
    }
    this.resultReadyAt = at;
    this.phase('post_result', at);
  }

  terminal(reason: string, error?: unknown): void {
    if (this.finished) return;
    if (
      reason === 'error' &&
      error instanceof Error &&
      error.message.includes('blocked by hook')
    )
      reason = 'blocked';
    const at = this.now();
    for (const end of [...this.active]) end(at);
    this.outcome =
      reason === 'end_turn'
        ? 'completed'
        : reason === 'abort' || reason.startsWith('aborted')
          ? 'cancelled'
          : reason === 'blocked'
            ? 'blocked'
            : reason === 'no_query'
              ? 'no_query'
              : reason === 'error'
                ? 'failed'
                : 'stopped';
    this.phase(
      this.resultReadyAt === undefined ? 'finalization' : 'post_result',
      at,
    );
  }

  markIncomplete(): void {
    this.incomplete = true;
  }

  finish(): void {
    if (this.finished) return;
    const endedAt = this.now();
    for (const end of [...this.active]) end(endedAt);
    this.finished = true;
    const valid =
      Number.isFinite(this.submittedAt) &&
      this.submittedAt >= 0 &&
      Number.isFinite(endedAt) &&
      endedAt >= this.submittedAt &&
      (this.resultReadyAt === undefined || endedAt >= this.resultReadyAt);
    const duration = valid ? Math.round(endedAt - this.submittedAt) : undefined;
    const intervals = this.intervals.map((i) => ({
      ...i,
      end_ms: Math.min(i.end_ms, duration ?? 0),
    }));
    const totals: Partial<Record<TurnPhase, number>> = {};
    const points = [
      ...new Set([
        0,
        duration ?? 0,
        ...intervals.flatMap((i) => [i.start_ms, i.end_ms]),
      ]),
    ].sort((a, b) => a - b);
    for (let i = 1; i < points.length; i++) {
      const start = points[i - 1];
      const end = points[i];
      const phase = PRIORITY.find((p) =>
        intervals.some(
          (s) => s.phase === p && s.start_ms <= start && s.end_ms >= end,
        ),
      );
      if (phase) totals[phase] = (totals[phase] ?? 0) + end - start;
    }
    const covered = Object.values(totals).reduce((a, b) => a + b, 0);
    this.report(EVENT_NAMES.TURN_FINISHED, {
      outcome: this.outcome,
      duration_ms: duration,
      timing_complete: valid && !this.incomplete,
      unattributed_ms:
        duration === undefined ? undefined : Math.max(0, duration - covered),
      phase_timing_json: JSON.stringify({
        version: 1,
        clock: 'submit_relative_monotonic_ms',
        attribution:
          'post_result_model_tools_recovery_ready_finalization_request_input_orchestration',
        result_ready_ms:
          valid && this.resultReadyAt !== undefined
            ? Math.round(this.resultReadyAt - this.submittedAt)
            : undefined,
        phases_ms: totals,
        ...(this.context?.config?.getDebugMode?.() === true
          ? { intervals }
          : {}),
        truncated: this.intervals.length >= MAX_INTERVALS && this.incomplete,
      }),
    });
  }

  private report(event: string, fields: Record<string, unknown>): void {
    if (!this.context) return;
    runLogger.debug('[timing]', {
      event,
      session_id: this.context.sessionId,
      request_set_id: this.context.requestSetId,
      prompt_id: this.context.promptId,
      query_source: this.context.querySource,
      trigger: this.trigger,
      ...fields,
    });
  }
}
