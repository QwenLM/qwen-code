/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonStatusReport } from '@qwen-code/sdk/daemon';
import { formatDaemonDiagnosticsSummary } from './daemon-status-export';
import { makeDaemonStatusReport } from './daemon-status-test-fixtures';

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

describe('formatDaemonDiagnosticsSummary (treePressure & runtime.perf)', () => {
  it('includes process-tree memory pressure with complete and partial coverage details', () => {
    const completeReport = makeDaemonStatusReport({
      runtime: {
        ...makeDaemonStatusReport().runtime,
        memory: {
          registeredWorkspaces: 2,
          activeAcpChildren: 2,
          childRssCoverage: 'active_children',
          children: {
            rssBytes: 400 * MiB,
            sampled: 2,
            oldestReadingAgeMs: 1_000,
          },
          modeled: {
            recommendedShareAtRegisteredMb: 1024,
            recommendedShareAtActiveMb: 1024,
          },
          pressure: {
            mode: 'observe',
            level: 'normal',
            source: 'rss',
            ratio: 0.2,
            rssBytes: 200 * MiB,
            rssRatio: 0.2,
            availableBytes: 1 * GiB,
            heapUsedBytes: 50 * MiB,
            heapRatio: 0.1,
            heapLimitBytes: 512 * MiB,
          },
          treePressure: {
            level: 'hard',
            ratio: 0.68,
            source: 'rss',
            treeRssBytes: 600 * MiB,
            rootRssBytes: 200 * MiB,
            childrenRssBytes: 400 * MiB,
            treeRssRatio: 0.68,
            availableBytes: 1 * GiB,
            availableMemorySource: 'constrained',
            childrenSampled: 2,
            activeAcpChildren: 2,
            coverageComplete: true,
          },
        },
      },
    });

    const completeText = formatDaemonDiagnosticsSummary({
      report: completeReport,
      effectiveStatus: 'warning',
      issues: [],
    });

    expect(completeText).toContain(
      'Tree pressure: level=hard (source=rss, ratio=0.68, treeRss=600.0 MiB, rootRss=200.0 MiB, childrenRss=400.0 MiB, available=1.00 GiB, availableSource=constrained, sampled=2/2, coverage=complete)',
    );

    const partialReport: DaemonStatusReport = {
      ...completeReport,
      runtime: {
        ...completeReport.runtime,
        memory: {
          ...completeReport.runtime.memory!,
          treePressure: {
            ...completeReport.runtime.memory!.treePressure!,
            level: 'normal',
            source: 'unknown',
            ratio: 0,
            availableMemorySource: 'host',
            childrenSampled: 1,
            activeAcpChildren: 3,
            coverageComplete: false,
          },
        },
      },
    };

    const partialText = formatDaemonDiagnosticsSummary({
      report: partialReport,
      effectiveStatus: 'ok',
      issues: [],
    });

    expect(partialText).toContain(
      'Tree pressure: level=normal (source=unknown, ratio=n/a, treeRss=600.0 MiB, rootRss=200.0 MiB, childrenRss=400.0 MiB, available=1.00 GiB, availableSource=host, sampled=1/3, coverage=partial)',
    );
  });

  it('includes runtime.perf event loop, prompt queue wait (including null lastMs), and ACP pipe stats', () => {
    const report = makeDaemonStatusReport({
      runtime: {
        ...makeDaemonStatusReport().runtime,
        perf: {
          eventLoop: {
            p50Ms: 1.5,
            p99Ms: 22.4,
            maxMs: 48.7,
            meanMs: 3.2,
          },
          promptQueueWait: {
            count: 5,
            meanMs: 14.2,
            maxMs: 60.8,
            lastMs: null,
          },
          pipe: {
            inbound: { count: 40, totalBytes: 80 * 1024, maxBytes: 4096 },
            outbound: { count: 25, totalBytes: 32 * 1024, maxBytes: 2048 },
          },
        },
      },
    });

    const text = formatDaemonDiagnosticsSummary({
      report,
      effectiveStatus: 'ok',
      issues: [],
    });

    expect(text).toContain('Performance:');
    expect(text).toContain(
      'Event loop lag: p50=1.5ms, p99=22ms, max=49ms, mean=3.2ms',
    );
    expect(text).toContain(
      'Prompt queue wait: count=5, mean=14ms, max=61ms, last=none',
    );
    expect(text).toContain(
      'ACP pipe inbound: count=40, total=80.0 KiB, max=4.0 KiB',
    );
    expect(text).toContain(
      'ACP pipe outbound: count=25, total=32.0 KiB, max=2.0 KiB',
    );
  });

  it('omits Tree pressure and Performance sections when absent on older daemons', () => {
    const report = makeDaemonStatusReport();
    const text = formatDaemonDiagnosticsSummary({
      report,
      effectiveStatus: 'ok',
      issues: [],
    });

    expect(text).not.toContain('Tree pressure:');
    expect(text).not.toContain('Performance:');
  });

  it('uses fresher fullReport treePressure and perf when fullReport is newer', () => {
    const summary = makeDaemonStatusReport({
      generatedAt: '2026-12-18T08:00:00.000Z',
    });
    const full = makeDaemonStatusReport({
      detail: 'full',
      generatedAt: '2026-12-18T08:01:00.000Z',
      runtime: {
        ...summary.runtime,
        perf: {
          eventLoop: { p50Ms: 2.5, p99Ms: 12, maxMs: 20, meanMs: 3.1 },
          pipe: {
            inbound: { count: 2, totalBytes: 512, maxBytes: 256 },
            outbound: { count: 1, totalBytes: 128, maxBytes: 128 },
          },
        },
      },
    });

    const text = formatDaemonDiagnosticsSummary({
      report: summary,
      fullReport: full,
      effectiveStatus: 'ok',
      issues: [],
    });

    expect(text).toContain(
      'Event loop lag: p50=2.5ms, p99=12ms, max=20ms, mean=3.1ms',
    );
    expect(text).not.toContain('Prompt queue wait:');
  });

  it('does not fall back to an older full report for perf or slowRoutes when the summary is fresher', () => {
    const summary = makeDaemonStatusReport({
      generatedAt: '2026-12-18T08:05:00.000Z',
    });
    const full = makeDaemonStatusReport({
      detail: 'full',
      generatedAt: '2026-12-18T08:00:00.000Z',
      runtime: {
        ...summary.runtime,
        perf: {
          eventLoop: { p50Ms: 2.0, p99Ms: 20, maxMs: 40, meanMs: 4.0 },
          pipe: {
            inbound: { count: 1, totalBytes: 64, maxBytes: 64 },
            outbound: { count: 1, totalBytes: 64, maxBytes: 64 },
          },
        },
        metrics: {
          series: [],
          slowRoutes: [
            {
              route: '/stale/slow',
              count: 3,
              maxMs: 900,
              avgMs: 600,
              slowCount: 2,
              lastSeenAtMs: 1,
            },
          ],
        },
      },
    });

    const text = formatDaemonDiagnosticsSummary({
      report: summary,
      fullReport: full,
      effectiveStatus: 'ok',
      issues: [],
    });

    expect(text).not.toContain('Performance:');
    expect(text).not.toContain('/stale/slow');
    expect(text).toContain('Slow routes (recent 60s):\n  not reported');
  });
});
