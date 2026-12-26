/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Structured model failure category. Mirrors core's `ModelFailureReason`. */
export type DaemonUsageFailureReason =
  | 'authentication_failed'
  | 'permission_denied'
  | 'payment_required'
  | 'rate_limited'
  | 'quota_exceeded'
  | 'timeout'
  | 'network_error'
  | 'context_length_exceeded'
  | 'overloaded'
  | 'service_unavailable'
  | 'server_error'
  | 'invalid_request'
  | 'invalid_response'
  | 'content_filtered'
  | 'not_found'
  | 'cancelled'
  | 'unknown'
  | (string & {});

/** One failure-reason bucket over the range. Mirrors `UsageDashboardErrorReason`. */
export interface DaemonUsageErrorReason {
  reason: DaemonUsageFailureReason;
  count: number;
  /** Fraction of failed requests in [0, 1]. */
  share: number;
}

/** One day's failure count and failure rate. Mirrors `UsageDashboardErrorDay`. */
export interface DaemonUsageErrorDay {
  date: string;
  failed: number;
  requests: number;
  /** failed / requests in [0, 1] (0 when requests is 0). */
  errorRate: number;
}

/** Per-model failure breakdown. Mirrors `UsageDashboardErrorModel`. */
export interface DaemonUsageErrorModel {
  model: string;
  failed: number;
  requests: number;
  /** failed / requests in [0, 1]. */
  errorRate: number;
  topReason: DaemonUsageFailureReason;
}

/** Aggregated model failure metrics over the range. Mirrors `UsageDashboardErrors`. */
export interface DaemonUsageErrors {
  totalRequests: number;
  totalFailed: number;
  /** totalFailed / totalRequests in [0, 1]. */
  errorRate: number;
  byReason: DaemonUsageErrorReason[];
  daily: DaemonUsageErrorDay[];
  byModel: DaemonUsageErrorModel[];
}

export type DaemonUsageQuotaWindowStatus =
  | 'normal'
  | 'warning'
  | 'critical'
  | 'exhausted'
  | 'throttled';

export type DaemonUsageQuotaWindowSource =
  | 'subscription_quota'
  | 'quota_error_message'
  | 'ratelimit_headers'
  | 'retry_after';

/** One active observed rate-limit or quota window. Mirrors `UsageQuotaWindow`. */
export interface DaemonUsageQuotaWindow {
  id: string;
  provider: string;
  model?: string;
  tier?: string;
  window: string;
  label?: string;
  /** Real utilization ratio in [0, 1], omitted when only a cooldown reset is known. */
  utilization?: number;
  remaining?: number;
  limit?: number;
  unit?: 'requests' | 'tokens';
  status: DaemonUsageQuotaWindowStatus;
  /** ISO 8601 timestamp when the window resets or cooldown expires. */
  resetAt?: string;
  observedAt: string;
  source: DaemonUsageQuotaWindowSource;
}
