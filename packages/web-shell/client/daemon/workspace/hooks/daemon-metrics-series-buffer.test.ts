/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  DaemonMetricsSeriesBucket,
  DaemonStatusReport,
} from '@qwen-code/sdk/daemon';
import {
  MAX_DAEMON_METRICS_SERIES_BUCKETS,
  applyDaemonStatusMetricsResponse,
  createDaemonMetricsSeriesBuffer,
  getNextDaemonMetricsSince,
} from './daemon-metrics-series-buffer.js';

function bucket(t: number, requests = 1): DaemonMetricsSeriesBucket {
  return {
    t,
    activeSessions: 1,
    activePrompts: 0,
    queuedPrompts: 0,
    requests,
    errors: 0,
    latencyP50Ms: 5,
    latencyP95Ms: 10,
    promptsCompleted: 0,
    promptQueueWaitP95Ms: 0,
    promptDurationP95Ms: 0,
    llmApiP50Ms: 0,
    llmApiP95Ms: 0,
    llmApiErrors: 0,
    llmApiRetries: 0,
    cpuPercent: 0,
    rssBytes: 100,
    heapUsedBytes: 50,
    eventLoopLagP99Ms: 20,
    pipeInBytes: 0,
    pipeOutBytes: 0,
    sseConnections: 0,
    wsConnections: 0,
    acpConnections: 0,
    rateLimitRejected: 0,
    tokensIn: 0,
    tokensOut: 0,
    childCpuPercent: 0,
    childRssBytes: 0,
  };
}

function reportWith(
  runId: string | undefined,
  series: DaemonMetricsSeriesBucket[] | undefined,
): DaemonStatusReport {
  return {
    v: 1,
    detail: 'summary',
    generatedAt: '2026-12-14T00:00:00.000Z',
    status: 'ok',
    issues: [],
    daemon: {
      pid: 1,
      uptimeMs: 1000,
      mode: 'http-bridge',
      workspaceCwd: '/w',
      ...(runId !== undefined ? { runId } : {}),
    },
    runtime: {
      ...(series !== undefined ? { metrics: { series } } : {}),
    },
  } as unknown as DaemonStatusReport;
}

describe('daemon-metrics-series-buffer', () => {
  it('merges incremental buckets, handles out-of-order updates, keeps empty delta cached, and caps at 180 buckets', () => {
    const buf = createDaemonMetricsSeriesBuffer();
    expect(getNextDaemonMetricsSince(buf)).toBeUndefined();

    // Initial full load with 179 buckets.
    const initial = Array.from({ length: 179 }, (_, i) =>
      bucket((i + 1) * 5_000, 1),
    );
    const first = applyDaemonStatusMetricsResponse(
      buf,
      reportWith('run-1', initial),
      false,
    );
    expect(first.needsFullResync).toBe(false);
    expect(first.report.runtime.metrics?.series).toHaveLength(179);
    expect(getNextDaemonMetricsSince(buf)).toBe(179 * 5_000);

    // Empty delta preserves cached buckets reference.
    const empty = applyDaemonStatusMetricsResponse(
      buf,
      reportWith('run-1', []),
      true,
    );
    expect(empty.needsFullResync).toBe(false);
    expect(empty.report.runtime.metrics?.series).toBe(
      first.report.runtime.metrics?.series,
    );

    // Out-of-order + duplicate timestamp + overflow past 180 trims oldest.
    const delta = applyDaemonStatusMetricsResponse(
      buf,
      reportWith('run-1', [
        bucket(181 * 5_000, 9),
        bucket(180 * 5_000, 8),
        bucket(179 * 5_000, 7),
      ]),
      true,
    );
    expect(delta.needsFullResync).toBe(false);
    const merged = delta.report.runtime.metrics?.series ?? [];
    expect(merged).toHaveLength(MAX_DAEMON_METRICS_SERIES_BUCKETS);
    expect(merged[0]!.t).toBe(2 * 5_000);
    expect(merged[merged.length - 1]!.t).toBe(181 * 5_000);
    expect(merged.find((b) => b.t === 179 * 5_000)?.requests).toBe(7);
    expect(getNextDaemonMetricsSince(buf)).toBe(181 * 5_000);
  });

  it('requests a full resync and clears stale buckets when daemon runId changes', () => {
    const buf = createDaemonMetricsSeriesBuffer();
    applyDaemonStatusMetricsResponse(
      buf,
      reportWith('run-1', [bucket(10_000), bucket(15_000)]),
      false,
    );
    expect(getNextDaemonMetricsSince(buf)).toBe(15_000);

    const restarted = applyDaemonStatusMetricsResponse(
      buf,
      reportWith('run-2', [bucket(20_000)]),
      true,
    );
    expect(restarted.needsFullResync).toBe(true);
    expect(getNextDaemonMetricsSince(buf)).toBeUndefined();

    const resynced = applyDaemonStatusMetricsResponse(
      buf,
      reportWith('run-2', [bucket(16_000), bucket(20_000)]),
      false,
    );
    expect(resynced.needsFullResync).toBe(false);
    expect(resynced.report.runtime.metrics?.series.map((b) => b.t)).toEqual([
      16_000, 20_000,
    ]);
    expect(getNextDaemonMetricsSince(buf)).toBe(20_000);
  });

  it('detects daemon restart by pid when runId is absent', () => {
    const buf = createDaemonMetricsSeriesBuffer();
    const pid1 = reportWith(undefined, [bucket(10_000)]);
    pid1.daemon.pid = 101;
    applyDaemonStatusMetricsResponse(buf, pid1, false);

    const pid2 = reportWith(undefined, [bucket(20_000)]);
    pid2.daemon.pid = 202;
    const restarted = applyDaemonStatusMetricsResponse(buf, pid2, true);
    expect(restarted.needsFullResync).toBe(true);
    expect(getNextDaemonMetricsSince(buf)).toBeUndefined();
  });

  it('clears seeded state and cached buckets when a response omits runtime.metrics', () => {
    const buf = createDaemonMetricsSeriesBuffer();
    applyDaemonStatusMetricsResponse(
      buf,
      reportWith('run-1', [bucket(10_000), bucket(15_000)]),
      false,
    );
    expect(getNextDaemonMetricsSince(buf)).toBe(15_000);

    const metricsless = applyDaemonStatusMetricsResponse(
      buf,
      reportWith('run-1', undefined),
      true,
    );
    expect(metricsless.needsFullResync).toBe(false);
    expect('metrics' in metricsless.report.runtime).toBe(false);
    expect(getNextDaemonMetricsSince(buf)).toBeUndefined();

    // The next merge starts from an empty series rather than splices with
    // the previous collector window.
    const next = applyDaemonStatusMetricsResponse(
      buf,
      reportWith('run-1', [bucket(20_000)]),
      false,
    );
    expect(next.report.runtime.metrics?.series.map((b) => b.t)).toEqual([
      20_000,
    ]);
    expect(getNextDaemonMetricsSince(buf)).toBe(20_000);
  });
});
