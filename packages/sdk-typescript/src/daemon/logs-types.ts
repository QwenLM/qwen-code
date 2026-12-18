/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonLogHealth, DaemonLogMode } from './types.js';

export type DaemonLogLevelFilter = 'INFO' | 'WARN' | 'ERROR';

export type DaemonLogEntryLevel = DaemonLogLevelFilter | 'UNKNOWN';

export type DaemonLogsUnavailableReason = 'stderr_only' | 'log_unavailable';

export interface DaemonLogEntry {
  timestamp: string | null;
  level: DaemonLogEntryLevel;
  message: string;
  raw: string;
}

export interface DaemonLogsQuery {
  tailLines?: number;
  level?: DaemonLogLevelFilter;
  search?: string;
}

export interface DaemonLogsResponse {
  available: boolean;
  reason?: DaemonLogsUnavailableReason;
  mode: DaemonLogMode;
  health: DaemonLogHealth;
  logPath?: string;
  truncated: boolean;
  totalMatched: number;
  returnedCount: number;
  fileSizeBytes: number;
  generatedAt: string;
  entries: DaemonLogEntry[];
}
