/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { sessionLogger } from '@qwen-code/core';

const OOM_ERROR_CODES = new Set(['ENOMEM', 'ERR_WORKER_OUT_OF_MEMORY']);
const OOM_MESSAGE_PATTERN =
  /(?:javascript heap out of memory|heap allocation failed|array buffer allocation failed|cannot allocate memory)/i;
const MAX_ERROR_GRAPH_NODES = 16;

let confirmedCrashReported = false;

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

export type CliCrashType =
  | 'panic'
  | 'uncaught_exception'
  | 'unhandled_rejection'
  | 'oom'
  | 'signal';

export interface ConfirmedCliCrashReportParams {
  fallbackCrashType: CliCrashType;
  error?: unknown;
  errorOrigin: 'cli' | 'core' | 'tool' | 'model' | 'mcp' | 'unknown';
  errorLocation: string;
  exitCode: number;
  exitReason: 'error' | 'signal_term';
}

/**
 * Classify JavaScript-visible memory failures as OOM without uploading error
 * text. A V8 hard OOM or SIGKILL cannot run JavaScript and is intentionally
 * left to the stale-marker detector on the next launch.
 */
export function classifyFatalCliCrash(
  error: unknown,
  fallback: CliCrashType,
): CliCrashType {
  const pending: unknown[] = [error];
  const visited = new Set<object>();
  let inspected = 0;

  while (pending.length > 0 && inspected < MAX_ERROR_GRAPH_NODES) {
    const current = pending.shift();
    inspected += 1;

    if (typeof current === 'string') {
      if (OOM_MESSAGE_PATTERN.test(current)) return 'oom';
      continue;
    }
    if (!current || typeof current !== 'object' || visited.has(current)) {
      continue;
    }
    visited.add(current);

    try {
      const candidate = current as Record<string, unknown>;
      if (
        (isString(candidate['code']) &&
          OOM_ERROR_CODES.has(candidate['code'])) ||
        (isString(candidate['message']) &&
          OOM_MESSAGE_PATTERN.test(candidate['message']))
      ) {
        return 'oom';
      }
      if (candidate['cause'] !== undefined) pending.push(candidate['cause']);
      if (Array.isArray(candidate['errors'])) {
        pending.push(...candidate['errors']);
      }
    } catch {
      // Host errors can expose throwing accessors. Keep the original fallback
      // rather than letting crash classification replace the root failure.
    }
  }

  return fallback;
}

/** Emit at most one confirmed Crash event for this process. */
export function reportConfirmedCliCrash(
  params: ConfirmedCliCrashReportParams,
): boolean {
  if (confirmedCrashReported) return false;
  confirmedCrashReported = true;

  return (() => {
    try {
      sessionLogger.event({
        level: 'error',
        kind: 'cli',
        type: 'cli.crash',
        data: {
          crash_type: classifyFatalCliCrash(
            params.error,
            params.fallbackCrashType,
          ),
          error_origin: params.errorOrigin,
          error_location: params.errorLocation,
          exit_code: params.exitCode,
          exit_reason: params.exitReason,
        },
      });
      return true;
    } catch {
      return false;
    }
  })();
}

export function resetConfirmedCliCrashForTesting(): void {
  confirmedCrashReported = false;
}
