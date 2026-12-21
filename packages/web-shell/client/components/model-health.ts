/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  getModelHealthMessages,
  type ModelHealthMessages,
} from './model-health-messages.js';

export type WebShellModelRouteHealthSource = 'provider' | 'local';

export type WebShellModelRouteHealthStatus =
  | 'healthy'
  | 'degraded'
  | 'unhealthy'
  | 'unknown';

export interface WebShellModelRouteHealthError {
  at: number;
  statusCode?: number;
  failureReason?: string;
  errorType?: string;
  message?: string;
}

export interface WebShellModelRouteHealthMetrics {
  source: WebShellModelRouteHealthSource;
  status: WebShellModelRouteHealthStatus;
  outputTokensPerSec?: number;
  generationTokensPerSec?: number;
  ttftP50Ms?: number;
  errorRate?: number;
  requests?: number;
  errors?: number;
  retries?: number;
  consecutiveErrors?: number;
  sampleCount?: number;
  lastError?: WebShellModelRouteHealthError;
  updatedAt: number;
  note?: string;
}

export interface WebShellModelRouteHealth
  extends WebShellModelRouteHealthMetrics {
  routeKey: string;
  authType: string;
  modelId: string;
  endpointHost?: string;
  activeSessions: number;
  lastSuccessAt?: number;
  localFaultOverride?: boolean;
  provider?: WebShellModelRouteHealthMetrics;
  local?: WebShellModelRouteHealthMetrics;
}

export type ModelPickerSortMode = 'default' | 'health';

function formatSeconds1(ms: number): number {
  return Math.round((ms / 1000) * 10) / 10;
}

function formatTps(value: number): number {
  return value >= 10 ? Math.round(value) : Math.round(value * 10) / 10;
}

function formatRelativeAgo(
  timestamp: number,
  now: number,
  m: ModelHealthMessages,
): string {
  const deltaSec = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (deltaSec < 15) return m.justNow;
  if (deltaSec < 60) return m.secondsAgo(deltaSec);
  const deltaMin = Math.floor(deltaSec / 60);
  if (deltaMin < 60) return m.minutesAgo(deltaMin);
  return m.hoursAgo(Math.floor(deltaMin / 60));
}

function formatErrorTag(
  error: WebShellModelRouteHealthError,
  m: ModelHealthMessages,
): string {
  if (error.statusCode !== undefined) {
    return String(error.statusCode);
  }
  if (error.failureReason && m.reasonLabels[error.failureReason]) {
    return m.reasonLabels[error.failureReason]!;
  }
  return error.failureReason ?? error.errorType ?? 'err';
}

function formatErrorLong(
  error: WebShellModelRouteHealthError,
  m: ModelHealthMessages,
): string {
  const parts: string[] = [];
  if (error.statusCode !== undefined) parts.push(`HTTP ${error.statusCode}`);
  if (error.failureReason) {
    parts.push(m.reasonLabels[error.failureReason] ?? error.failureReason);
  } else if (error.errorType) {
    parts.push(error.errorType);
  }
  if (error.message && parts.length === 0) {
    parts.push(error.message);
  }
  return parts.join(' · ') || 'error';
}

export function formatModelHealthMetric(
  health: WebShellModelRouteHealth,
  locale: string,
): string {
  const m = getModelHealthMessages(locale);
  if (
    health.status !== 'unhealthy' &&
    health.outputTokensPerSec !== undefined &&
    health.outputTokensPerSec > 0
  )
    return m.tokPerSec(formatTps(health.outputTokensPerSec));
  if (health.lastError && health.status !== 'healthy') {
    const count = health.localFaultOverride
      ? health.local?.errors
      : health.errors;
    const tag = formatErrorTag(health.lastError, m);
    return count && count > 1 ? `${tag}×${count}` : tag;
  }
  if (health.status === 'unhealthy') return m.statusUnhealthy;
  if (health.ttftP50Ms !== undefined)
    return m.secondsShort(formatSeconds1(health.ttftP50Ms));
  return health.status === 'healthy'
    ? m.statusHealthy
    : health.status === 'degraded'
      ? m.statusDegraded
      : '';
}

export function formatModelHealthCompact(
  health: WebShellModelRouteHealth,
  locale: string,
  now = Date.now(),
): string {
  const m = getModelHealthMessages(locale);
  const parts: string[] = [];

  if (health.status === 'unhealthy') {
    if (health.lastError) {
      const tag = formatErrorTag(health.lastError, m);
      const count =
        (health.localFaultOverride ? health.local?.errors : health.errors) ?? 0;
      parts.push(count > 1 ? `${tag}×${count}` : tag);
      parts.push(formatRelativeAgo(health.lastError.at, now, m));
    } else if (health.errorRate !== undefined && health.errorRate > 0) {
      parts.push(m.errorPctShort(Math.round(health.errorRate * 100)));
    } else {
      parts.push(m.statusUnhealthy);
    }
  } else {
    if (health.status === 'degraded' && health.lastError) {
      const tag = formatErrorTag(health.lastError, m);
      const count = health.errors ?? 1;
      parts.push(count > 1 ? `${tag}×${count}` : tag);
    } else if (
      health.status === 'degraded' &&
      health.errors !== undefined &&
      health.errors > 0
    ) {
      parts.push(m.errorCountShort(health.errors));
    }

    if (
      health.outputTokensPerSec !== undefined &&
      health.outputTokensPerSec > 0
    ) {
      parts.push(m.tokPerSec(formatTps(health.outputTokensPerSec)));
    }
    if (health.ttftP50Ms !== undefined) {
      parts.push(m.secondsShort(formatSeconds1(health.ttftP50Ms)));
    }
    if (parts.length === 0) {
      parts.push(
        health.status === 'healthy'
          ? m.statusHealthy
          : health.status === 'degraded'
            ? m.statusDegraded
            : m.statusUnknown,
      );
    }
  }

  if (health.activeSessions > 0) {
    parts.push(m.activeSessionsShort(health.activeSessions));
  }

  return parts.join(' · ');
}

export function formatModelHealthTooltip(
  health: WebShellModelRouteHealth,
  locale: string,
  now = Date.now(),
): string {
  const m = getModelHealthMessages(locale);
  const lines: string[] = [];

  lines.push(
    health.source === 'provider' ? m.sourceProviderDetail : m.sourceLocalDetail,
  );
  if (health.localFaultOverride) {
    lines.push(m.localFaultOverrideDetail);
  }

  const speedParts: string[] = [];
  if (
    health.outputTokensPerSec !== undefined &&
    health.outputTokensPerSec > 0
  ) {
    speedParts.push(m.tokPerSec(formatTps(health.outputTokensPerSec)));
  }
  if (health.ttftP50Ms !== undefined) {
    speedParts.push(m.ttftLabel(formatSeconds1(health.ttftP50Ms)));
  }
  if (
    health.generationTokensPerSec !== undefined &&
    health.generationTokensPerSec > 0
  ) {
    speedParts.push(m.genSpeedLabel(formatTps(health.generationTokensPerSec)));
  }
  if (speedParts.length > 0) {
    lines.push(speedParts.join(' · '));
  }

  const errorSource =
    health.localFaultOverride && health.local ? health.local : health;
  if (
    errorSource.errors !== undefined &&
    errorSource.requests !== undefined &&
    errorSource.requests > 0
  ) {
    const pct = Math.round((errorSource.errors / errorSource.requests) * 100);
    lines.push(m.errorRateLabel(errorSource.errors, errorSource.requests, pct));
  } else if (errorSource.errorRate !== undefined) {
    lines.push(m.errorRatePctOnly(Math.round(errorSource.errorRate * 100)));
  }

  if (health.lastError) {
    lines.push(
      m.recentErrorDetail(
        formatErrorLong(health.lastError, m),
        formatRelativeAgo(health.lastError.at, now, m),
      ),
    );
  }

  if (health.activeSessions > 0) {
    lines.push(m.activeSessionsDetail(health.activeSessions));
  }

  if (health.note) {
    lines.push(m.noteDetail(health.note));
  }

  return lines.join('\n');
}

const STATUS_RANK: Record<WebShellModelRouteHealthStatus, number> = {
  healthy: 0,
  degraded: 1,
  unknown: 2,
  unhealthy: 3,
};

export function sortModelsByHealthFlat<
  T extends {
    id: string;
    disabled?: boolean;
    section?: string;
    flat?: boolean;
  },
>(
  items: readonly T[],
  healthById: ReadonlyMap<string, WebShellModelRouteHealth> | undefined,
): Array<T & { flat: boolean }> {
  return compareModelsByHealth(items, healthById).map((item) => ({
    ...item,
    flat: true,
  }));
}

export function compareModelsByHealth<
  T extends { id: string; disabled?: boolean },
>(
  items: readonly T[],
  healthById: ReadonlyMap<string, WebShellModelRouteHealth> | undefined,
): T[] {
  if (!healthById || healthById.size === 0) return [...items];

  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const aDisabled = a.item.disabled ? 1 : 0;
      const bDisabled = b.item.disabled ? 1 : 0;
      if (aDisabled !== bDisabled) return aDisabled - bDisabled;

      const healthA = healthById.get(a.item.id);
      const healthB = healthById.get(b.item.id);
      const rankA = healthA ? STATUS_RANK[healthA.status] : STATUS_RANK.unknown;
      const rankB = healthB ? STATUS_RANK[healthB.status] : STATUS_RANK.unknown;
      if (rankA !== rankB) return rankA - rankB;

      // Within the same health tier, prefer higher effective speed, then lower
      // TTFT, then lower error rate, then preserve original configured order.
      const speedA = healthA?.outputTokensPerSec ?? -1;
      const speedB = healthB?.outputTokensPerSec ?? -1;
      if (speedA !== speedB) return speedB - speedA;

      const ttftA = healthA?.ttftP50Ms ?? Number.POSITIVE_INFINITY;
      const ttftB = healthB?.ttftP50Ms ?? Number.POSITIVE_INFINITY;
      if (ttftA !== ttftB) return ttftA - ttftB;

      const errA = healthA?.errorRate ?? Number.POSITIVE_INFINITY;
      const errB = healthB?.errorRate ?? Number.POSITIVE_INFINITY;
      if (errA !== errB) return errA - errB;

      return a.index - b.index;
    })
    .map((entry) => entry.item);
}
