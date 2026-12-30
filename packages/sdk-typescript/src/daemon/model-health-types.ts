/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type DaemonModelRouteHealthSource = 'provider' | 'local';

export type DaemonModelRouteHealthStatus =
  | 'healthy'
  | 'degraded'
  | 'unhealthy'
  | 'unknown';

export interface DaemonModelRouteHealthError {
  at: number;
  statusCode?: number;
  failureReason?: string;
  errorType?: string;
  message?: string;
}

export interface DaemonModelRouteHealthMetrics {
  source: DaemonModelRouteHealthSource;
  status: DaemonModelRouteHealthStatus;
  outputTokensPerSec?: number;
  generationTokensPerSec?: number;
  ttftP50Ms?: number;
  ttftP95Ms?: number;
  errorRate?: number;
  retryRate?: number;
  cacheReadRate?: number;
  requests?: number;
  errors?: number;
  retries?: number;
  consecutiveErrors?: number;
  sampleCount?: number;
  lastError?: DaemonModelRouteHealthError;
  updatedAt: number;
  note?: string;
}

export interface DaemonModelRouteHealthBaseline {
  windowMs: number;
  updatedAt: number;
  outputTokensPerSec?: number;
  generationTokensPerSec?: number;
  ttftP50Ms?: number;
  ttftP95Ms?: number;
  errorRate?: number;
  retryRate?: number;
  cacheReadRate?: number;
  requests: number;
  sampleCount: number;
}

export interface DaemonModelRouteHealth extends DaemonModelRouteHealthMetrics {
  routeKey: string;
  authType: string;
  modelId: string;
  endpointHost?: string;
  activeSessions: number;
  lastSuccessAt?: number;
  localFaultOverride?: boolean;
  provider?: DaemonModelRouteHealthMetrics;
  local?: DaemonModelRouteHealthMetrics;
  baseline?: DaemonModelRouteHealthBaseline;
}

export interface DaemonModelHealthResponse {
  v: 1;
  generatedAt: number;
  windowMs: number;
  activeSessionWindowMs: number;
  routes: DaemonModelRouteHealth[];
}

export interface DaemonProviderModelHealthInput {
  routeKey?: string;
  authType?: string;
  modelId?: string;
  baseUrl?: string;
  endpointHost?: string;
  status?: DaemonModelRouteHealthStatus;
  outputTokensPerSec?: number;
  generationTokensPerSec?: number;
  ttftP50Ms?: number;
  ttftP95Ms?: number;
  errorRate?: number;
  retryRate?: number;
  cacheReadRate?: number;
  requests?: number;
  errors?: number;
  retries?: number;
  consecutiveErrors?: number;
  sampleCount?: number;
  lastError?: DaemonModelRouteHealthError;
  updatedAt?: number;
  ttlMs?: number;
  note?: string;
}

export interface DaemonProviderModelHealthPushResponse {
  ok: true;
  accepted: number;
}
