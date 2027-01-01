/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';

const debugLogger = createDebugLogger('ACP_SESSION_PROFILER');

export const SLOW_ACP_SESSION_START_THRESHOLD_MS = 1_000;

export type AcpSessionProfileStage =
  | 'settings_load'
  | 'live_restore'
  | 'existence_check'
  | 'config_setup'
  | 'restore_approval_mode'
  | 'restore_session_model'
  | 'auth'
  | 'file_system_setup'
  | 'session_register'
  | 'runtime_initialize'
  | 'response_build'
  | 'history_replay'
  | 'post_replay_services';

export interface AcpSessionProfileSpan {
  setAttribute(name: string, value: string | number | boolean): unknown;
}

export interface AcpSessionProfilerOptions {
  slowThresholdMs?: number;
  /**
   * Optional action tag composed into the slow-summary prefix as
   * `${attributePrefix}[${summaryLabel}]` (e.g. `session_restore[load]`).
   * Telemetry attribute keys keep the bare `attributePrefix`.
   */
  summaryLabel?: string;
  onSlowSummary?: (summary: string, totalMs: number) => void;
}

export function createAcpSessionProfiler(
  span: AcpSessionProfileSpan | undefined,
  attributePrefix: 'session_start' | 'session_restore',
  options?: AcpSessionProfilerOptions,
) {
  const startedAt = performance.now();
  const stageDurationsMs = new Map<AcpSessionProfileStage, number>();
  let failedStage: AcpSessionProfileStage | undefined;
  let sessionId: string | undefined;
  let finished = false;
  const slowThresholdMs =
    options?.slowThresholdMs ?? SLOW_ACP_SESSION_START_THRESHOLD_MS;

  const setAttribute = (
    name: string,
    value: string | number | boolean,
  ): void => {
    try {
      span?.setAttribute(name, value);
    } catch {
      // Telemetry must not affect session creation or restore.
    }
  };
  const recordStage = (stage: AcpSessionProfileStage, start: number): void => {
    const durationMs = Math.round((performance.now() - start) * 100) / 100;
    if (Number.isFinite(durationMs) && durationMs >= 0) {
      stageDurationsMs.set(
        stage,
        (stageDurationsMs.get(stage) ?? 0) + durationMs,
      );
      setAttribute(
        `qwen-code.daemon.${attributePrefix}.${stage}_ms`,
        durationMs,
      );
    }
  };
  const recordFailure = (stage: AcpSessionProfileStage): void => {
    if (failedStage !== undefined) return;
    failedStage = stage;
    setAttribute(`qwen-code.daemon.${attributePrefix}.failed_stage`, stage);
  };

  return {
    fail(stage: AcpSessionProfileStage): void {
      recordFailure(stage);
    },
    async time<T>(
      stage: AcpSessionProfileStage,
      fn: () => T | Promise<T>,
    ): Promise<T> {
      const start = performance.now();
      try {
        return await fn();
      } catch (error) {
        recordFailure(stage);
        throw error;
      } finally {
        recordStage(stage, start);
      }
    },
    timeSync<T>(stage: AcpSessionProfileStage, fn: () => T): T {
      const start = performance.now();
      try {
        return fn();
      } catch (error) {
        recordFailure(stage);
        throw error;
      } finally {
        recordStage(stage, start);
      }
    },
    setSessionId(id: string): void {
      sessionId = id;
      setAttribute('session.id', id);
    },
    finish(): void {
      if (finished) return;
      finished = true;
      const totalMs = Math.round((performance.now() - startedAt) * 100) / 100;
      setAttribute(`qwen-code.daemon.${attributePrefix}.total_ms`, totalMs);
      if (totalMs >= slowThresholdMs) {
        const stages = Array.from(stageDurationsMs.entries())
          .map(([stage, ms]) => `${stage}=${ms.toFixed(1)}ms`)
          .join(', ');
        const statusPart = failedStage ? `failed=${failedStage}` : 'status=ok';
        const sidPart = sessionId ? ` sessionId=${sessionId}` : '';
        const summaryPrefix = options?.summaryLabel
          ? `${attributePrefix}[${options.summaryLabel}]`
          : attributePrefix;
        const summary = `[ACP] Slow ${summaryPrefix} (${totalMs.toFixed(1)}ms, ${statusPart}${sidPart}): ${stages || 'no_stages'}`;
        if (options?.onSlowSummary) {
          options.onSlowSummary(summary, totalMs);
        } else {
          debugLogger.warn(summary);
        }
      }
    },
  };
}

export function createAcpSessionStartProfiler(
  span: AcpSessionProfileSpan | undefined,
  options?: AcpSessionProfilerOptions,
) {
  return createAcpSessionProfiler(span, 'session_start', options);
}

export function createAcpSessionRestoreProfiler(
  span: AcpSessionProfileSpan | undefined,
  options?: AcpSessionProfilerOptions,
) {
  return createAcpSessionProfiler(span, 'session_restore', options);
}

export type AcpSessionRestoreProfiler = ReturnType<
  typeof createAcpSessionRestoreProfiler
>;
