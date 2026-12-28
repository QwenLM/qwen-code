/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonMetricsSeriesBucket,
  DaemonStatusReport,
} from '@qwen-code/sdk/daemon';

/** Matches the daemon's 15-minute metrics ring (180 buckets at 5 s resolution). */
export const MAX_DAEMON_METRICS_SERIES_BUCKETS = 180;

export interface DaemonMetricsSeriesBuffer {
  instanceKey: string | undefined;
  buckets: DaemonMetricsSeriesBucket[];
  lastTimestamp: number | undefined;
  seeded: boolean;
}

export function createDaemonMetricsSeriesBuffer(): DaemonMetricsSeriesBuffer {
  return {
    instanceKey: undefined,
    buckets: [],
    lastTimestamp: undefined,
    seeded: false,
  };
}

export function resetDaemonMetricsSeriesBuffer(
  buffer: DaemonMetricsSeriesBuffer,
): void {
  buffer.instanceKey = undefined;
  buffer.buckets = [];
  buffer.lastTimestamp = undefined;
  buffer.seeded = false;
}

function daemonInstanceKey(report: DaemonStatusReport): string | undefined {
  if (report.daemon?.runId) return `run:${report.daemon.runId}`;
  if (typeof report.daemon?.pid === 'number') return `pid:${report.daemon.pid}`;
  return undefined;
}

export function getNextDaemonMetricsSince(
  buffer: DaemonMetricsSeriesBuffer,
): number | undefined {
  return buffer.lastTimestamp;
}

function mergeAndTrimSeries(
  existing: readonly DaemonMetricsSeriesBucket[],
  incoming: readonly DaemonMetricsSeriesBucket[],
  maxBuckets = MAX_DAEMON_METRICS_SERIES_BUCKETS,
): DaemonMetricsSeriesBucket[] {
  const byTimestamp = new Map<number, DaemonMetricsSeriesBucket>();
  for (const bucket of existing) {
    if (Number.isFinite(bucket.t)) {
      byTimestamp.set(bucket.t, bucket);
    }
  }
  for (const bucket of incoming) {
    if (Number.isFinite(bucket.t)) {
      byTimestamp.set(bucket.t, bucket);
    }
  }
  const sorted = [...byTimestamp.values()].sort((a, b) => a.t - b.t);
  return sorted.length > maxBuckets ? sorted.slice(-maxBuckets) : sorted;
}

export function applyDaemonStatusMetricsResponse(
  buffer: DaemonMetricsSeriesBuffer,
  report: DaemonStatusReport,
  sentIncremental: boolean,
  maxBuckets = MAX_DAEMON_METRICS_SERIES_BUCKETS,
): { report: DaemonStatusReport; needsFullResync: boolean } {
  const nextInstanceKey = daemonInstanceKey(report);
  const instanceChanged =
    buffer.seeded && buffer.instanceKey !== nextInstanceKey;

  if (instanceChanged) {
    resetDaemonMetricsSeriesBuffer(buffer);
    if (sentIncremental) {
      return { report, needsFullResync: true };
    }
  }

  const incomingMetrics = report.runtime?.metrics;
  if (!incomingMetrics) {
    resetDaemonMetricsSeriesBuffer(buffer);
    return { report, needsFullResync: false };
  }

  const incomingSeries = Array.isArray(incomingMetrics.series)
    ? incomingMetrics.series
    : [];

  if (!sentIncremental) {
    const normalized = mergeAndTrimSeries([], incomingSeries, maxBuckets);
    buffer.instanceKey = nextInstanceKey;
    buffer.buckets = normalized;
    buffer.lastTimestamp =
      normalized.length > 0 ? normalized[normalized.length - 1]!.t : undefined;
    buffer.seeded = true;
    return {
      report: {
        ...report,
        runtime: {
          ...report.runtime,
          metrics: {
            ...incomingMetrics,
            series: normalized,
          },
        },
      },
      needsFullResync: false,
    };
  }

  const merged =
    incomingSeries.length === 0
      ? buffer.buckets
      : mergeAndTrimSeries(buffer.buckets, incomingSeries, maxBuckets);
  buffer.instanceKey = nextInstanceKey;
  buffer.buckets = merged;
  buffer.lastTimestamp =
    merged.length > 0 ? merged[merged.length - 1]!.t : undefined;
  buffer.seeded = true;

  return {
    report: {
      ...report,
      runtime: {
        ...report.runtime,
        metrics: {
          ...incomingMetrics,
          series: merged,
        },
      },
    },
    needsFullResync: false,
  };
}
