/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Live model-retry backoff state exposed on a session summary. */
export interface DaemonSessionRetryStatus {
  attempt: number;
  maxRetries: number;
  delayMs: number;
  retryAt: number;
  statusCode?: number;
  phase?: 'http' | 'rate_limit';
  errorMessage?: string;
}

/** Wire payload of the daemon's `retry_status` SSE frame. */
export interface DaemonRetryStatusEventData {
  sessionId?: string;
  active: boolean;
  attempt?: number;
  maxRetries?: number;
  delayMs?: number;
  retryAt?: number;
  statusCode?: number;
  phase?: 'http' | 'rate_limit';
  errorMessage?: string;
}

export interface DaemonRetryStatusEvent {
  v?: 1;
  type: 'retry_status';
  data: DaemonRetryStatusEventData;
}
