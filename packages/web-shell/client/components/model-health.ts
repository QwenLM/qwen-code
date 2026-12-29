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
  ttftP95Ms?: number;
  errorRate?: number;
  retryRate?: number;
  cacheReadRate?: number;
  requests?: number;
  errors?: number;
  retries?: number;
  consecutiveErrors?: number;
  sampleCount?: number;
  lastError?: WebShellModelRouteHealthError;
  updatedAt: number;
  note?: string;
}

export interface WebShellModelRouteHealthBaseline {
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
  baseline?: WebShellModelRouteHealthBaseline;
}

export function isBaselineOnlyModelHealth(
  health: WebShellModelRouteHealth,
): boolean {
  return (
    health.status === 'unknown' &&
    health.baseline !== undefined &&
    health.outputTokensPerSec === undefined &&
    health.ttftP50Ms === undefined &&
    health.ttftP95Ms === undefined &&
    health.lastError === undefined
  );
}

export type ModelPickerSortMode = 'default' | 'health';

function formatSeconds1(ms: number): number {
  return Math.round((ms / 1000) * 10) / 10;
}

export function formatModelHealthTps(value: number): number {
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

function formatErrorParts(
  error: WebShellModelRouteHealthError,
  m: ModelHealthMessages,
): string[] {
  const parts: string[] = [];
  if (error.statusCode !== undefined) parts.push(String(error.statusCode));
  if (error.failureReason) {
    parts.push(m.reasonLabels[error.failureReason] ?? error.failureReason);
  } else if (error.errorType) {
    parts.push(error.errorType);
  } else if (error.message) {
    parts.push(error.message);
  }
  return parts;
}

export function formatModelHealthErrorHint(
  error: WebShellModelRouteHealthError,
  m: ModelHealthMessages,
): string {
  return formatErrorParts(error, m).join(' · ');
}

function formatErrorLong(
  error: WebShellModelRouteHealthError,
  m: ModelHealthMessages,
): string {
  const parts = formatErrorParts(error, m);
  if (parts.length > 0 && error.statusCode !== undefined) {
    parts[0] = `HTTP ${parts[0]}`;
  }
  return parts.join(' · ') || 'error';
}

function formatTtftDetail(
  ttftP50Ms: number | undefined,
  ttftP95Ms: number | undefined,
  sampleHint: number | undefined,
  m: ModelHealthMessages,
): string | undefined {
  if (ttftP50Ms !== undefined) {
    const showP95 =
      ttftP95Ms !== undefined &&
      (ttftP95Ms !== ttftP50Ms || (sampleHint ?? 0) >= 2);
    if (showP95) {
      return m.ttftP50P95Label(
        formatSeconds1(ttftP50Ms),
        formatSeconds1(ttftP95Ms),
      );
    }
    return m.ttftLabel(formatSeconds1(ttftP50Ms));
  }
  if (ttftP95Ms !== undefined) {
    return m.ttftP95OnlyLabel(formatSeconds1(ttftP95Ms));
  }
  return undefined;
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
    return m.tokPerSec(formatModelHealthTps(health.outputTokensPerSec));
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
  if (isBaselineOnlyModelHealth(health) && health.baseline) {
    if (
      health.baseline.outputTokensPerSec !== undefined &&
      health.baseline.outputTokensPerSec > 0
    ) {
      return `~${m.tokPerSec(formatModelHealthTps(health.baseline.outputTokensPerSec))}`;
    }
    if (health.baseline.ttftP50Ms !== undefined) {
      return `~${m.secondsShort(formatSeconds1(health.baseline.ttftP50Ms))}`;
    }
    if (health.baseline.requests > 0) {
      return m.baselineShort;
    }
  }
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
      parts.push(m.tokPerSec(formatModelHealthTps(health.outputTokensPerSec)));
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

  if (isBaselineOnlyModelHealth(health) && health.baseline) {
    const base = health.baseline;
    lines.push(m.baselineOnlyDetail);
    const speedParts: string[] = [];
    if (base.outputTokensPerSec !== undefined && base.outputTokensPerSec > 0) {
      speedParts.push(
        m.tokPerSec(formatModelHealthTps(base.outputTokensPerSec)),
      );
    }
    const ttftDetail = formatTtftDetail(
      base.ttftP50Ms,
      base.ttftP95Ms,
      base.sampleCount || base.requests,
      m,
    );
    if (ttftDetail) speedParts.push(ttftDetail);
    if (
      base.generationTokensPerSec !== undefined &&
      base.generationTokensPerSec > 0
    ) {
      speedParts.push(
        m.genSpeedLabel(formatModelHealthTps(base.generationTokensPerSec)),
      );
    }
    if (speedParts.length > 0) {
      lines.push(speedParts.join(' · '));
    }
    if (base.errorRate !== undefined) {
      lines.push(m.errorRatePctOnly(Math.round(base.errorRate * 100)));
    }
    if (base.retryRate !== undefined && base.retryRate > 0) {
      lines.push(m.retryRatePctOnly(Math.round(base.retryRate * 100)));
    }
    if (base.cacheReadRate !== undefined) {
      lines.push(m.cacheReadRateLabel(Math.round(base.cacheReadRate * 100)));
    }
    return lines.join('\n');
  }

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
    speedParts.push(
      m.tokPerSec(formatModelHealthTps(health.outputTokensPerSec)),
    );
  }
  const ttftDetail = formatTtftDetail(
    health.ttftP50Ms,
    health.ttftP95Ms,
    health.sampleCount ?? health.requests,
    m,
  );
  if (ttftDetail) {
    speedParts.push(ttftDetail);
  }
  if (
    health.generationTokensPerSec !== undefined &&
    health.generationTokensPerSec > 0
  ) {
    speedParts.push(
      m.genSpeedLabel(formatModelHealthTps(health.generationTokensPerSec)),
    );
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

  if (
    errorSource.retries !== undefined &&
    errorSource.retries > 0 &&
    errorSource.requests !== undefined &&
    errorSource.requests > 0
  ) {
    const pct = Math.round(
      (errorSource.retryRate ?? errorSource.retries / errorSource.requests) *
        100,
    );
    lines.push(
      m.retryRateLabel(errorSource.retries, errorSource.requests, pct),
    );
  } else if (errorSource.retryRate !== undefined && errorSource.retryRate > 0) {
    lines.push(m.retryRatePctOnly(Math.round(errorSource.retryRate * 100)));
  }

  if (health.cacheReadRate !== undefined) {
    lines.push(m.cacheReadRateLabel(Math.round(health.cacheReadRate * 100)));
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

export const MODEL_HEALTH_STATUS_RANK: Record<
  WebShellModelRouteHealthStatus,
  number
> = {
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
      const rankA = healthA
        ? MODEL_HEALTH_STATUS_RANK[healthA.status]
        : MODEL_HEALTH_STATUS_RANK.unknown;
      const rankB = healthB
        ? MODEL_HEALTH_STATUS_RANK[healthB.status]
        : MODEL_HEALTH_STATUS_RANK.unknown;
      if (rankA !== rankB) return rankA - rankB;

      // Within the same health tier, prefer higher effective speed, then lower
      // TTFT, then lower error rate, then preserve original configured order.
      // Only fall back to 24h baseline metrics when a route has no live data.
      const baseA =
        healthA && isBaselineOnlyModelHealth(healthA)
          ? healthA.baseline
          : undefined;
      const baseB =
        healthB && isBaselineOnlyModelHealth(healthB)
          ? healthB.baseline
          : undefined;

      const speedA =
        healthA?.outputTokensPerSec ?? baseA?.outputTokensPerSec ?? -1;
      const speedB =
        healthB?.outputTokensPerSec ?? baseB?.outputTokensPerSec ?? -1;
      if (speedA !== speedB) return speedB - speedA;

      const ttftA =
        healthA?.ttftP50Ms ?? baseA?.ttftP50Ms ?? Number.POSITIVE_INFINITY;
      const ttftB =
        healthB?.ttftP50Ms ?? baseB?.ttftP50Ms ?? Number.POSITIVE_INFINITY;
      if (ttftA !== ttftB) return ttftA - ttftB;

      const errA =
        healthA?.errorRate ?? baseA?.errorRate ?? Number.POSITIVE_INFINITY;
      const errB =
        healthB?.errorRate ?? baseB?.errorRate ?? Number.POSITIVE_INFINITY;
      if (errA !== errB) return errA - errB;

      return a.index - b.index;
    })
    .map((entry) => entry.item);
}
