/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const MONITOR_DEFAULT_TIMEOUT_MS = 300_000;
export const MONITOR_MAX_TIMEOUT_MS = 1_800_000;
export const MONITOR_PRINT_MAX_TIMEOUT_MS = 600_000;
export const MONITOR_SCHEMA_MAX_TIMEOUT_MS = 3_600_000;

export function monitorDeadlineLimitMs(singleShotPrint: boolean): number {
  return singleShotPrint ? MONITOR_PRINT_MAX_TIMEOUT_MS : MONITOR_MAX_TIMEOUT_MS;
}

export function formatMonitorDuration(ms: number): string {
  if (ms < 1_000) {
    return `${Math.max(0, Math.round(ms))}ms`;
  }
  const totalSeconds = Math.round(ms / 1_000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const remSeconds = totalSeconds % 60;
  return remSeconds === 0 ? `${minutes}m` : `${minutes}m ${remSeconds}s`;
}
