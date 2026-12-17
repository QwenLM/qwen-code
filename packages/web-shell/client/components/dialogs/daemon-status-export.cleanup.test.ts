/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { formatDaemonDiagnosticsSummary } from './daemon-status-export';
import { makeDaemonStatusReport } from './daemon-status-test-fixtures';

describe('daemon-status-export cleanup summary', () => {
  it('prints runtime.cleanup status and last-run summary without leaking paths or secrets', () => {
    const report = makeDaemonStatusReport({
      runtime: {
        ...makeDaemonStatusReport().runtime,
        cleanup: {
          enabled: true,
          running: false,
          intervalMs: 86_400_000,
          lastRun: {
            reason: 'pressure',
            startedAt: '2026-12-16T23:59:00.000Z',
            finishedAt: '2026-12-17T00:00:01.000Z',
            durationMs: 61_000,
            totalRemoved: 4,
            totalReclaimedBytes: 2 * 1024 * 1024,
            totalErrors: 1,
          },
        },
      },
    });
    const text = formatDaemonDiagnosticsSummary({
      report,
      effectiveStatus: 'ok',
      issues: [],
    });
    expect(text).toContain(
      'Cleanup: enabled=yes, running=no, intervalMs=86400000',
    );
    expect(text).toContain(
      'Cleanup last run: reason=pressure | finished=2026-12-17T00:00:01.000Z | duration=1m 1s | removed=4 | reclaimed=2.0 MiB | errors=1',
    );
    expect(text).not.toContain('/home');
  });

  it('prints enabled/running/interval even when no pass has run yet', () => {
    const report = makeDaemonStatusReport({
      runtime: {
        ...makeDaemonStatusReport().runtime,
        cleanup: {
          enabled: false,
          running: true,
          intervalMs: 3_600_000,
          lastRun: null,
        },
      },
    });
    const text = formatDaemonDiagnosticsSummary({
      report,
      effectiveStatus: 'ok',
      issues: [],
    });
    expect(text).toContain(
      'Cleanup: enabled=no, running=yes, intervalMs=3600000',
    );
    expect(text).toContain('Cleanup last run: none');
  });

  it('omits cleanup lines for older daemons that do not report runtime.cleanup', () => {
    const report = makeDaemonStatusReport();
    const text = formatDaemonDiagnosticsSummary({
      report,
      effectiveStatus: 'ok',
      issues: [],
    });
    expect(text).not.toContain('Cleanup:');
    expect(text).not.toContain('Cleanup last run:');
  });
});
