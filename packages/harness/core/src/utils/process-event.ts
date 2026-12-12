/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';

import { getErrorType } from './errors.js';

import { getCliSessionTelemetryCounts } from '../core/session-statistics.js';

export interface DaemonOperationReportParams extends Record<string, unknown> {
  operation: string;
  duration_ms: number;
  status: string;
  agent_sdk_language?: string;
  agent_sdk_version?: string;
  error_class?: string;
  error_code?: string;
  failure_reason?: string;
}

export interface CliEndedReportParams {
  exit_id?: string;
  exit_code: number;
  exit_reason:
    | 'user_quit'
    | 'signal_int'
    | 'signal_term'
    | 'error'
    | 'natural_end'
    | 'idle_timeout';
  duration_sec: number;
  task_count?: number;
  command_count?: number;
  total_tool_calls?: number;
  total_input_tokens?: number;
  total_output_tokens?: number;
  cleanup_duration_ms?: number;
  exit_cleanup_completed?: boolean;
}

export interface CliExitStartedReportParams extends Record<string, unknown> {
  exit_id: string;
  exit_reason: CliEndedReportParams['exit_reason'];
  exit_code?: number;
}

export function buildCliEndedAttributes(
  params: CliEndedReportParams,
): Record<string, unknown> {
  const counts = getCliSessionTelemetryCounts();
  return {
    ...params,
    task_count: params.task_count ?? counts.task_count,
    command_count: params.command_count ?? counts.command_count,
    total_tool_calls: params.total_tool_calls ?? counts.total_tool_calls,
    total_input_tokens: params.total_input_tokens ?? counts.total_input_tokens,
    total_output_tokens:
      params.total_output_tokens ?? counts.total_output_tokens,
  };
}

export interface CliErrorReportParams {
  error: unknown;
  errorCode?: string;
  errorOrigin: 'cli' | 'core' | 'tool' | 'model' | 'mcp' | 'unknown';
  fatal: boolean;
  inTask: boolean;
  taskId?: string;
  handlingStage?:
    | 'uncaught_exception_observed'
    | 'unhandled_rejection_observed'
    | 'background_network_rejection_observed';
}

export function buildCliErrorAttributes(
  params: CliErrorReportParams,
): Record<string, unknown> | undefined {
  try {
    const error = normalizeError(params.error);
    return {
      error_class: error.errorClass,
      error_code: params.errorCode,
      error_origin: params.errorOrigin,
      stack_hash: error.stackHash,
      fatal: params.fatal,
      in_task: params.inTask,
      task_id: params.taskId,
      error_handling_stage: params.handlingStage,
    };
  } catch {
    // Error reporting is used from process-level exception handlers and must
    // never throw while attempting to inspect an already-hostile error value.
    return undefined;
  }
}

export interface CliCrashReportParams {
  crashType:
    | 'panic'
    | 'uncaught_exception'
    | 'unhandled_rejection'
    | 'oom'
    | 'signal';
  error?: unknown;
  errorOrigin: 'cli' | 'core' | 'tool' | 'model' | 'mcp' | 'unknown';
  errorLocation: string;
  exitCode: number;
  exitReason: 'error' | 'signal_term';
}

export function buildCliCrashAttributes(
  params: CliCrashReportParams,
): Record<string, unknown> | undefined {
  try {
    const error = normalizeError(params.error);
    return {
      crash_type: params.crashType,
      error_class: error.errorClass,
      error_origin: params.errorOrigin,
      error_location: params.errorLocation,
      error_observed_at: new Date().toISOString(),
      exit_code: params.exitCode,
      exit_reason: params.exitReason,
      stack_hash: error.stackHash,
    };
  } catch {
    // Crash reporting runs on a terminal error path and must never replace the
    // original exception or block bounded shutdown.
    return undefined;
  }
}

export interface PreviousSessionUncleanExitDetectedReportParams {
  previousProcessInstanceId: string;
  previousSessionId?: string;
  previousStartedAt: string;
  markerAgeMs: number;
  markerSchemaVersion: number;
  errorClass?: string;
  errorLocation?: string;
  errorHandlingStage?:
    | 'uncaught_exception_observed'
    | 'unhandled_rejection_observed';
  errorObservedAt?: string;
}

export function buildPreviousSessionUncleanExitDetectedAttributes(
  params: PreviousSessionUncleanExitDetectedReportParams,
): Record<string, unknown> | undefined {
  try {
    return {
      previous_process_instance_id: params.previousProcessInstanceId,
      previous_session_id: params.previousSessionId,
      previous_started_at: params.previousStartedAt,
      marker_age_ms: params.markerAgeMs,
      marker_schema_version: params.markerSchemaVersion,
      detection_source: 'stale_run_marker',
      detection_confidence: 'suspected',
      ...(params.errorClass ? { error_class: params.errorClass } : {}),
      ...(params.errorLocation ? { error_location: params.errorLocation } : {}),
      ...(params.errorHandlingStage
        ? { error_handling_stage: params.errorHandlingStage }
        : {}),
      ...(params.errorObservedAt
        ? { error_observed_at: params.errorObservedAt }
        : {}),
    };
  } catch {
    return undefined;
  }
}

function normalizeError(error: unknown): {
  errorClass: string;
  stackHash: string;
} {
  if (error instanceof Error) {
    return {
      errorClass: getErrorType(error),
      stackHash: hashStack(error.stack ?? error.message),
    };
  }

  return {
    errorClass: getErrorType(error),
    stackHash: hashStack(String(error)),
  };
}

function hashStack(stack: string): string {
  return createHash('sha256')
    .update(stack.replace(/:\d+:\d+/g, ':<line>:<col>'))
    .digest('hex');
}
