/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import type { PermissionDecisionReportParams } from '../permissions/permission-event.js';

import { inferEntrySurface } from '../config/entry-surface.js';
import { getTelemetryOsType } from '../utils/os-type.js';
import { getVersionSync } from '../utils/version.js';
import { runLogger } from '../utils/runLogger.js';
import type {
  ToolLifecycleCustomFields,
  ToolLifecycleToolTelemetry,
} from '../tools/tool-types.js';

export type ToolLifecycleStageStatus =
  | 'not_started'
  | 'skipped'
  | 'success'
  | 'failed'
  | 'cancelled';

export type ToolLifecycleFinalStatus =
  | 'pending'
  | 'success'
  | 'failed'
  | 'cancelled'
  | 'denied';

export type ToolLifecycleFlushTrigger =
  | 'history_appended'
  | 'hook_stop_history_appended'
  | 'abnormal_cleanup';

type ResultPipelineStage =
  | 'normalize'
  | 'ordered_yield'
  | 'projection'
  | 'protocol_convert';

interface BasicStage {
  status: ToolLifecycleStageStatus;
  duration_ms?: number;
}

export interface ToolLifecycleRecord {
  schema_version: 1;
  identity: {
    session_id: string;
    tool_call_id: string;
    tool_name: string;
  };
  environment: {
    model: string;
    os: string;
    cli_version: string;
    entry: string;
  };
  tool_check: {
    status: ToolLifecycleStageStatus;
  };
  repeat: {
    is_repeat: boolean;
    repeat_count: number;
    blocked: boolean;
  };
  queue: {
    status: 'not_started' | 'waiting' | 'completed' | 'cancelled';
    queued: boolean;
    wait_ms: number;
    ahead_count: number;
    running_count: number;
    /** Scheduler decision for this call; absent when not classified. */
    concurrency_safe?: boolean;
  };
  validation: BasicStage & {
    custom: Record<string, ToolLifecycleCustomFields>;
  };
  pre_hook: BasicStage & {
    action?: string;
  };
  permission: PermissionDecisionReportParams | null;
  execution: BasicStage & {
    /** Unix milliseconds at the existing execution timing boundaries. */
    start_time_ms?: number;
    end_time_ms?: number;
    custom: Record<string, ToolLifecycleCustomFields>;
  };
  post_hook: BasicStage & {
    action?: string;
  };
  result_pipeline: Record<ResultPipelineStage, ToolLifecycleStageStatus>;
  outcome: {
    status: ToolLifecycleFinalStatus;
    terminal_point: string;
    error_type?: string;
    total_duration_ms: number;
  };
  flush: {
    trigger: ToolLifecycleFlushTrigger | 'pending';
    payload_truncated?: boolean;
    dropped_sections?: string[];
  };
}

export interface ToolLifecycleResultSummary {
  is_error: boolean;
  toolDenialKind?: string;
}

export interface CreateToolLifecycleReporterParams {
  config: Config;
  sessionId?: string;
  toolCallId: string;
  toolName: string;
  model?: string;
}

const MAX_CUSTOM_NAMESPACES = 8;
const MAX_CUSTOM_FIELDS_PER_NAMESPACE = 32;
const MAX_CUSTOM_KEY_LENGTH = 64;
const MAX_CUSTOM_STRING_LENGTH = 256;
const MAX_IDENTITY_STRING_LENGTH = 256;
const MAX_ENVIRONMENT_STRING_LENGTH = 128;
export const TOOL_LIFECYCLE_JSON_MAX_BYTES = 32 * 1024;
const RESERVED_CUSTOM_KEYS = new Set([
  'error',
  'error_type',
  'status',
  'point',
  'terminal_point',
]);

/**
 * Mutable, best-effort accumulator for exactly one tool call.
 *
 * Callers append facts at the boundary that owns them. Only `flush()` emits,
 * and it is idempotent. A stage failure may set the global error, but a second
 * failure can never add or replace it: one lifecycle JSON has one causal
 * `outcome.error_type`.
 */
export class ToolLifecycleReporter implements ToolLifecycleToolTelemetry {
  // Durations must not include wall-clock corrections (for example NTP).
  private readonly startedAt = performance.now();
  private readonly sessionId?: string;
  private readonly record: ToolLifecycleRecord;
  private queueEnteredAt: number | undefined;
  private executionStartedAt: number | undefined;
  private flushed = false;

  constructor(params: CreateToolLifecycleReporterParams) {
    this.sessionId = params.sessionId ?? params.config.getSessionId?.();
    this.record = {
      schema_version: 1,
      identity: {
        session_id: truncateString(this.sessionId ?? '', MAX_IDENTITY_STRING_LENGTH),
        tool_call_id: truncateString(
          params.toolCallId,
          MAX_IDENTITY_STRING_LENGTH,
        ),
        tool_name: truncateString(params.toolName, MAX_IDENTITY_STRING_LENGTH),
      },
      environment: {
        model: truncateString(
          params.model ??
            params.config.getActiveModel?.() ??
            params.config.getModel?.() ??
            '',
          MAX_ENVIRONMENT_STRING_LENGTH,
        ),
        os: truncateString(getTelemetryOsType(), MAX_ENVIRONMENT_STRING_LENGTH),
        cli_version: truncateString(
          getVersionSync() ?? '',
          MAX_ENVIRONMENT_STRING_LENGTH,
        ),
        entry: truncateString(
          inferEntrySurface(params.config),
          MAX_ENVIRONMENT_STRING_LENGTH,
        ),
      },
      tool_check: { status: 'not_started' },
      repeat: { is_repeat: false, repeat_count: 0, blocked: false },
      queue: {
        status: 'not_started',
        queued: false,
        wait_ms: 0,
        ahead_count: 0,
        running_count: 0,
      },
      validation: { status: 'not_started', custom: {} },
      pre_hook: { status: 'not_started' },
      permission: null,
      execution: { status: 'not_started', custom: {} },
      post_hook: { status: 'not_started' },
      result_pipeline: {
        normalize: 'not_started',
        ordered_yield: 'not_started',
        projection: 'not_started',
        protocol_convert: 'not_started',
      },
      outcome: {
        status: 'pending',
        terminal_point: 'created',
        total_duration_ms: 0,
      },
      flush: { trigger: 'pending' },
    };
  }

  recordToolCheck(status: 'success' | 'failed'): void {
    this.guard(() => {
      if (this.record.tool_check.status === 'failed') return;
      this.record.tool_check.status = status;
      if (status === 'failed') {
        this.fail('tool.lookup.not_found', 'failed', 'tool_check');
      }
    });
  }

  recordRepeat(fields: {
    isRepeat: boolean;
    repeatCount: number;
    blocked: boolean;
  }): void {
    this.guard(() => {
      this.record.repeat = {
        is_repeat: fields.isRepeat,
        repeat_count: Math.max(0, Math.trunc(fields.repeatCount)),
        blocked: fields.blocked,
      };
      if (fields.blocked) {
        this.fail('tool.repeat.call.blocked', 'denied', 'repeat');
      }
    });
  }

  recordQueueEntered(fields: {
    aheadCount: number;
    runningCount: number;
    forcedQueue?: boolean;
    concurrencySafe?: boolean;
  }): void {
    this.guard(() => {
      if (this.queueEnteredAt !== undefined) {
        // Scheduler deferral can record queue entry before STE classifies the
        // tool. Preserve that queue snapshot while filling the later decision.
        if (
          this.record.queue.concurrency_safe === undefined &&
          fields.concurrencySafe !== undefined
        ) {
          this.record.queue.concurrency_safe = fields.concurrencySafe;
        }
        return;
      }
      this.queueEnteredAt = performance.now();
      const aheadCount = Math.max(0, Math.trunc(fields.aheadCount));
      const runningCount = Math.max(0, Math.trunc(fields.runningCount));
      this.record.queue = {
        status: 'waiting',
        queued:
          fields.forcedQueue === true || aheadCount > 0 || runningCount > 0,
        wait_ms: 0,
        ahead_count: aheadCount,
        running_count: runningCount,
        ...(fields.concurrencySafe !== undefined
          ? { concurrency_safe: fields.concurrencySafe }
          : {}),
      };
    });
  }

  recordQueueStarted(): void {
    this.guard(() => {
      if (this.record.queue.status === 'completed') return;
      if (this.queueEnteredAt === undefined) {
        this.recordQueueEntered({ aheadCount: 0, runningCount: 0 });
      }
      this.record.queue.status = 'completed';
      this.record.queue.wait_ms = normalizeDuration(
        performance.now() - (this.queueEnteredAt ?? performance.now()),
      );
    });
  }

  recordQueueCancelled(): void {
    this.guard(() => {
      this.record.queue.status = 'cancelled';
      this.record.queue.wait_ms = normalizeDuration(
        performance.now() - (this.queueEnteredAt ?? performance.now()),
      );
      this.fail('tool.queue.wait.cancelled', 'cancelled', 'queue');
    });
  }

  recordValidation(
    status: 'success' | 'failed',
    durationMs: number,
    errorType = 'tool.validation.params.invalid',
  ): void {
    this.guard(() => {
      this.record.validation.status = status;
      this.record.validation.duration_ms = normalizeDuration(durationMs);
      if (status === 'failed') this.fail(errorType, 'failed', 'validation');
    });
  }

  recordPreHook(fields: {
    status: 'success' | 'failed' | 'skipped' | 'cancelled';
    durationMs: number;
    action?: string;
  }): void {
    this.guard(() => {
      this.record.pre_hook = {
        status: fields.status,
        duration_ms: normalizeDuration(fields.durationMs),
        action:
          fields.action === undefined
            ? undefined
            : truncateString(fields.action, MAX_ENVIRONMENT_STRING_LENGTH),
      };
      if (fields.status === 'failed') {
        this.fail('tool.pre_hook.operation.failed', 'failed', 'pre_hook');
      } else if (fields.status === 'cancelled') {
        this.fail('tool.pre_hook.operation.cancelled', 'cancelled', 'pre_hook');
      }
    });
  }

  recordPermission(permission: PermissionDecisionReportParams): void {
    this.guard(() => {
      // This is the permission-decision event projected from the decision at the
      // gate. A later recheck replaces the earlier check so the lifecycle carries
      // the permission decision that actually let the call leave the gate.
      this.record.permission = permission;
    });
  }

  executionStarted(): void {
    this.guard(() => {
      this.executionStartedAt ??= performance.now();
      this.record.execution.start_time_ms ??= Date.now();
    });
  }

  executionFinished(status: 'success' | 'failed' | 'cancelled'): void {
    this.guard(() => {
      if (
        this.record.execution.status !== 'not_started' &&
        this.record.execution.status !== 'skipped'
      ) {
        return;
      }
      const endedAt = Date.now();
      this.record.execution.status = status;
      // Cleanup may report a terminal status without entering execution.
      // Do not fabricate an execution interval in that case.
      if (this.executionStartedAt !== undefined) {
        this.record.execution.end_time_ms = endedAt;
      }
      this.record.execution.duration_ms = normalizeDuration(
        performance.now() - (this.executionStartedAt ?? performance.now()),
      );
      if (status === 'failed') {
        this.fail('tool.execution.run.failed', 'failed', 'execution');
      } else if (status === 'cancelled') {
        this.fail('tool.execution.run.cancelled', 'cancelled', 'execution');
      }
    });
  }

  recordPostHook(fields: {
    status: 'success' | 'failed' | 'skipped' | 'cancelled';
    durationMs: number;
    action?: string;
  }): void {
    this.guard(() => {
      this.record.post_hook = {
        status: fields.status,
        duration_ms: normalizeDuration(fields.durationMs),
        action:
          fields.action === undefined
            ? undefined
            : truncateString(fields.action, MAX_ENVIRONMENT_STRING_LENGTH),
      };
      if (fields.status === 'failed') {
        this.fail('tool.post_hook.operation.failed', 'failed', 'post_hook');
      } else if (fields.status === 'cancelled') {
        this.fail(
          'tool.post_hook.operation.cancelled',
          'cancelled',
          'post_hook',
        );
      }
    });
  }

  recordResultPipeline(
    stage: ResultPipelineStage,
    status: ToolLifecycleStageStatus,
  ): void {
    this.guard(() => {
      this.record.result_pipeline[stage] = status;
      if (status === 'failed') {
        this.fail(
          `tool.result.${stage}.failed`,
          'failed',
          `result_pipeline.${stage}`,
        );
      } else if (status === 'cancelled') {
        this.fail(
          `tool.result.${stage}.cancelled`,
          'cancelled',
          `result_pipeline.${stage}`,
        );
      }
    });
  }

  appendValidation(fields: ToolLifecycleCustomFields): void {
    this.appendCustom(this.record.validation.custom, fields);
  }

  appendExecution(fields: ToolLifecycleCustomFields): void {
    this.appendCustom(this.record.execution.custom, fields);
  }

  fail(
    errorType: string,
    status: Exclude<ToolLifecycleFinalStatus, 'pending' | 'success'> = 'failed',
    terminalPoint = 'unknown',
  ): void {
    this.guard(() => {
      if (this.record.outcome.error_type !== undefined) return;
      this.record.outcome.error_type = normalizeErrorType(errorType);
      this.record.outcome.status = status;
      this.record.outcome.terminal_point = terminalPoint;
    });
  }

  flush(
    trigger: ToolLifecycleFlushTrigger,
    result?: ToolLifecycleResultSummary,
  ): boolean {
    if (this.flushed) return false;
    this.flushed = true;

    try {
      this.completeOutcomeFromResult(result);
      this.record.outcome.total_duration_ms = normalizeDuration(
        performance.now() - this.startedAt,
      );
      this.record.flush.trigger = trigger;

      return true;
    } catch (error) {
      runLogger.debug(
        `[ToolLifecycleTelemetry] flush failed for ${this.record.identity.tool_call_id}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  /** Test/debug snapshot. Never returns the mutable accumulator itself. */
  snapshot(): ToolLifecycleRecord {
    return structuredClone(this.record);
  }

  /** 读取当前耗时用于度量快照，不结束工具生命周期，也不重复发送原有遥测。 */
  snapshotAt(observedAtMonotonicMs: number): ToolLifecycleRecord {
    const snapshot = this.snapshot();
    snapshot.outcome.total_duration_ms = normalizeDuration(
      observedAtMonotonicMs - this.startedAt,
    );
    return snapshot;
  }

  private completeOutcomeFromResult(
    result: ToolLifecycleResultSummary | undefined,
  ): void {
    if (this.record.result_pipeline.projection === 'not_started' && result) {
      this.record.result_pipeline.projection = 'success';
    }

    if (this.record.outcome.error_type !== undefined) return;

    if (!result || !result.is_error) {
      this.record.outcome.status = 'success';
      this.record.outcome.terminal_point = 'history_appended';
      return;
    }

    if (
      result.toolDenialKind === 'cancelled' ||
      result.toolDenialKind === 'interrupted'
    ) {
      this.fail(
        'tool.result.delivery.cancelled',
        'cancelled',
        'history_appended',
      );
      return;
    }
    if (result.toolDenialKind) {
      this.fail(
        'tool.permission.decision.denied',
        'denied',
        'history_appended',
      );
      return;
    }
    this.fail('tool.result.delivery.failed', 'failed', 'history_appended');
  }

  private appendCustom(
    target: Record<string, ToolLifecycleCustomFields>,
    fields: ToolLifecycleCustomFields,
  ): void {
    this.guard(() => {
      const namespace = normalizeNamespace(this.record.identity.tool_name);
      if (
        !(namespace in target) &&
        Object.keys(target).length >= MAX_CUSTOM_NAMESPACES
      ) {
        return;
      }
      const current = target[namespace] ?? {};
      for (const [rawKey, rawValue] of Object.entries(fields)) {
        if (Object.keys(current).length >= MAX_CUSTOM_FIELDS_PER_NAMESPACE)
          break;
        const key = rawKey.trim().slice(0, MAX_CUSTOM_KEY_LENGTH);
        if (!key || isReservedCustomKey(key)) continue;
        const value = normalizeCustomValue(rawValue);
        if (value !== undefined) current[key] = value;
      }
      if (Object.keys(current).length > 0) target[namespace] = current;
    });
  }

  private guard(fn: () => void): void {
    try {
      fn();
    } catch {
      // Telemetry must never change tool execution.
    }
  }
}

function normalizeDuration(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

function normalizeErrorType(value: string): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '.')
    .replace(/^\.+|\.+$/g, '');
  return truncateString(normalized || 'tool.unknown.failed', 256);
}

function truncateString(value: string, maxLength: number): string {
  return value.slice(0, maxLength);
}

function normalizeNamespace(value: string): string {
  return (
    value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, MAX_CUSTOM_KEY_LENGTH) || 'tool'
  );
}

function normalizeCustomValue(
  value: unknown,
): string | number | boolean | null | undefined {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number')
    return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string')
    return value.slice(0, MAX_CUSTOM_STRING_LENGTH);
  return undefined;
}

function isReservedCustomKey(key: string): boolean {
  if (RESERVED_CUSTOM_KEYS.has(key)) return true;
  return /(^|_)(error|error_type|status|point|terminal_point)($|_)/.test(key);
}
