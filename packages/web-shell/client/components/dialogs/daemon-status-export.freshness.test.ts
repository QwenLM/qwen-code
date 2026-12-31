/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  DaemonDiskSpaceMountSnapshot,
  DaemonDiskSpaceSnapshot,
} from '@qwen-code/web-shell';
import { formatDaemonDiagnosticsSummary } from './daemon-status-export';
import {
  ENGLISH_FRESHNESS_LABELS,
  formatDiskDiagnosticsText,
} from './daemon-disk-copy';
import { healthyMount } from './daemon-status-freshness-fixtures';
import { makeDaemonStatusReport } from './daemon-status-test-fixtures';

const makeSummaryReport = makeDaemonStatusReport;

describe('daemon-status-export disk freshness', () => {
  it('annotates carried disk readings so the export agrees with the card about freshness', () => {
    const GIB = 1024 ** 3;
    const base = makeSummaryReport();
    const mount = {
      deviceKey: 'dev:1',
      probePath: '/home/dev',
      paths: ['/home/dev/.qwen'],
      roles: ['qwen_home'],
      level: 'warning' as const,
      reason: 'bytes' as const,
      freeBytes: 2 * GIB,
      totalBytes: 100 * GIB,
      freeRatio: 0.02,
      freeInodes: 400_000,
      totalInodes: 2_000_000,
      freeInodeRatio: 0.2,
      warnEnterBytes: 5 * GIB,
      warnExitBytes: 6 * GIB,
      critEnterBytes: 1 * GIB,
      critExitBytes: 1.5 * GIB,
      warnEnterInodes: 50_000,
      warnExitInodes: 60_000,
      critEnterInodes: 10_000,
      critExitInodes: 15_000,
      sampledAtMs: Date.parse('2026-12-10T09:59:59.000Z'),
      inodesSampledAtMs: Date.parse('2026-12-10T09:59:59.000Z'),
    };
    const withDisk = (disk: Record<string, unknown>) =>
      makeSummaryReport({
        runtime: { ...base.runtime, diskSpace: disk as never },
      });
    const render = (disk: Record<string, unknown>) =>
      formatDaemonDiagnosticsSummary({
        report: withDisk(disk),
        effectiveStatus: 'warning',
        issues: [],
      });

    // A tick after a completed sample where this device's probe failed.
    const carried = render({
      enabled: true,
      level: 'warning',
      sampledAtMs: Date.parse('2026-12-10T09:59:59.000Z'),
      tickSampledAtMs: Date.parse('2026-12-10T10:00:29.000Z'),
      mounts: [mount],
    });
    expect(carried).toContain(
      'Level: warning | mounts=1 (no reading since 2026-12-10T09:59:59.000Z; last attempt 2026-12-10T10:00:29.000Z)',
    );
    expect(carried).toContain(
      '/home/dev [warning] [last real reading 2026-12-10T09:59:59.000Z]',
    );

    // Bytes re-read, inode figures carried: only the inode segment is stale.
    const inodeCarried = render({
      enabled: true,
      level: 'warning',
      sampledAtMs: Date.parse('2026-12-10T10:00:29.000Z'),
      tickSampledAtMs: Date.parse('2026-12-10T10:00:29.000Z'),
      mounts: [
        {
          ...mount,
          sampledAtMs: Date.parse('2026-12-10T10:00:29.000Z'),
        },
      ],
    });
    expect(inodeCarried).toContain(
      '[inodes last read 2026-12-10T09:59:59.000Z]',
    );
    expect(inodeCarried).not.toContain('last real reading');
    expect(inodeCarried).toContain('Level: warning | mounts=1\n');
  });

  it('keeps IEC binary units for disk figures while the card copy stays compact', () => {
    const GIB = 1024 ** 3;
    const base = makeSummaryReport();
    const snapshot = {
      enabled: true,
      level: 'warning' as const,
      sampledAtMs: Date.parse('2026-12-10T09:59:59.000Z'),
      mounts: [
        {
          deviceKey: 'dev:1',
          probePath: '/home/dev',
          paths: ['/home/dev/.qwen'],
          roles: ['qwen_home'],
          level: 'warning' as const,
          reason: 'bytes' as const,
          freeBytes: 2.1 * GIB,
          totalBytes: 100 * GIB,
          freeRatio: 0.021,
          freeInodes: null,
          totalInodes: null,
          freeInodeRatio: null,
          warnEnterBytes: 5 * GIB,
          warnExitBytes: 6 * GIB,
          critEnterBytes: 1 * GIB,
          critExitBytes: 1.5 * GIB,
          warnEnterInodes: null,
          warnExitInodes: null,
          critEnterInodes: null,
          critExitInodes: null,
        },
      ],
    };
    const exported = formatDaemonDiagnosticsSummary({
      report: makeSummaryReport({
        runtime: { ...base.runtime, diskSpace: snapshot },
      }),
      effectiveStatus: 'warning',
      issues: [],
    });
    // Deliberate divergence: the toolbar export prints IEC units for every
    // figure, the card copy prints the compact alert presentation.
    expect(exported).toContain('free=2.10 GiB / 100.00 GiB');
    expect(formatDiskDiagnosticsText(snapshot)).toContain('2.1 GB / 100.0 GB');
    expect(exported).not.toContain('2.1 GB / 100.0 GB');
  });

  it('pins the partial-after-complete header branch', () => {
    const GIB = 1024 ** 3;
    const t1 = Date.parse('2026-12-10T09:59:59.000Z');
    const t2 = Date.parse('2026-12-10T10:00:29.000Z');
    const mount = {
      deviceKey: 'dev:1',
      probePath: '/home/dev',
      paths: ['/home/dev/.qwen'],
      roles: ['qwen_home'],
      level: 'warning' as const,
      reason: 'bytes' as const,
      freeBytes: 2 * GIB,
      totalBytes: 100 * GIB,
      freeRatio: 0.02,
      freeInodes: null,
      totalInodes: null,
      freeInodeRatio: null,
      warnEnterBytes: 5 * GIB,
      warnExitBytes: 6 * GIB,
      critEnterBytes: 1 * GIB,
      critExitBytes: 1.5 * GIB,
      warnEnterInodes: null,
      warnExitInodes: null,
      critEnterInodes: null,
      critExitInodes: null,
    };
    const base = makeSummaryReport();
    const text = formatDaemonDiagnosticsSummary({
      report: makeSummaryReport({
        runtime: {
          ...base.runtime,
          diskSpace: {
            enabled: true,
            level: 'warning',
            sampledAtMs: t1,
            tickSampledAtMs: t2,
            mounts: [
              { ...mount, sampledAtMs: t1 },
              {
                ...mount,
                deviceKey: 'dev:2',
                probePath: '/tmp',
                paths: ['/tmp'],
                roles: ['tmpdir'],
                level: 'ok',
                reason: null,
                sampledAtMs: t2,
              },
            ],
          },
        },
      }),
      effectiveStatus: 'warning',
      issues: [],
    });
    expect(text).toContain(
      'Level: warning | mounts=2 (sampled 2026-12-10T10:00:29.000Z; last complete: 2026-12-10T09:59:59.000Z)',
    );
    expect(text).toContain(
      '/home/dev [warning] [last real reading 2026-12-10T09:59:59.000Z]',
    );
    expect(text).not.toContain('/tmp [ok] [last real reading');
    // The re-read mount's stamp equals the tick, so its row carries no age
    // clause; the header is the only place the newest reading can appear.
    expect(text).toContain('2026-12-10T10:00:29.000Z');
  });

  it('mirrors the pending attempt clock and the stalled partial qualifier', () => {
    const base = makeSummaryReport();
    const t0 = Date.parse('2026-12-10T09:59:59.000Z');
    const render = (disk: Record<string, unknown>) =>
      formatDaemonDiagnosticsSummary({
        report: makeSummaryReport({
          runtime: { ...base.runtime, diskSpace: disk as never },
        }),
        effectiveStatus: 'ok',
        issues: [],
      });

    const never = render({
      enabled: true,
      level: 'ok',
      sampledAtMs: 0,
      mounts: [],
    });
    expect(never).toContain('Level: not yet sampled');
    const broken = render({
      enabled: true,
      level: 'ok',
      sampledAtMs: 0,
      tickSampledAtMs: t0,
      mounts: [],
    });
    expect(broken).toContain(
      'Level: not yet sampled (last attempt 2026-12-10T09:59:59.000Z)',
    );
    expect(broken).not.toBe(never);

    const stalledPartial = render({
      enabled: true,
      level: 'ok',
      sampledAtMs: 0,
      tickSampledAtMs: t0 + 30_000,
      mounts: [
        {
          deviceKey: 'dev:1',
          probePath: '/tmp',
          paths: ['/tmp'],
          roles: ['tmpdir'],
          level: 'ok',
          reason: null,
          freeBytes: 1,
          totalBytes: 2,
          freeRatio: 0.5,
          freeInodes: null,
          totalInodes: null,
          freeInodeRatio: null,
          warnEnterBytes: 1,
          warnExitBytes: 1,
          critEnterBytes: 1,
          critExitBytes: 1,
          warnEnterInodes: null,
          warnExitInodes: null,
          critEnterInodes: null,
          critExitInodes: null,
          sampledAtMs: t0,
        },
      ],
    });
    // Both instants are pinned with distinct values: the reading is t0 and the
    // attempt is t0+30s, so swapping the two interpolations cannot ship green.
    expect(stalledPartial).toContain(
      '(partial sample; no reading since 2026-12-10T09:59:59.000Z; last attempt 2026-12-10T10:00:29.000Z)',
    );
  });

  it('reads every shared freshness phrase in the export from the table, not a local literal', () => {
    // The rendered strings are identical either way, so only a table edit can
    // tell the wirings apart: re-inlining any phrase the export reads must fail
    // here. The table is also the English card table, so every assertion below
    // reads the export's own output.
    const base = makeSummaryReport();
    const t0 = Date.parse('2026-12-10T09:59:59.000Z');
    const t1 = t0 + 30_000;
    const iso0 = '2026-12-10T09:59:59.000Z';
    const iso1 = '2026-12-10T10:00:29.000Z';
    const render = (disk: DaemonDiskSpaceSnapshot) =>
      formatDaemonDiagnosticsSummary({
        report: makeSummaryReport({
          runtime: { ...base.runtime, diskSpace: disk },
        }),
        effectiveStatus: 'ok',
        issues: [],
      });
    // The shared fixture carries no per-mount stamp; newestReading is the max
    // of the snapshot stamp and every mount stamp, so the reading needs one.
    const mount: DaemonDiskSpaceMountSnapshot = {
      ...healthyMount,
      sampledAtMs: t0,
    };
    const l = ENGLISH_FRESHNESS_LABELS;
    const original = {
      lastAttempt: l.lastAttempt,
      noReadingSince: l.noReadingSince,
      partial: l.partial,
      lastComplete: l.lastComplete,
    };
    l.lastAttempt = (iso) => `ATTEMPT-TAG ${iso}`;
    l.noReadingSince = (iso) => `SINCE-TAG ${iso}`;
    l.partial = 'PARTIAL-TAG';
    l.lastComplete = (iso) => `COMPLETE-TAG ${iso}`;
    try {
      // Pending: only the attempt clock has advanced.
      expect(
        render({
          enabled: true,
          level: 'ok',
          sampledAtMs: 0,
          tickSampledAtMs: t0,
          mounts: [],
        }),
      ).toContain(`Level: not yet sampled (ATTEMPT-TAG ${iso0})`);

      // A completed sample at t0 with a later attempt clock: the stalled arm.
      expect(
        render({
          enabled: true,
          level: 'ok',
          sampledAtMs: t0,
          tickSampledAtMs: t1,
          mounts: [mount],
        }),
      ).toContain(`(SINCE-TAG ${iso0}; ATTEMPT-TAG ${iso1})`);

      // Never completed, one mount read at t0: the stalled-partial arm.
      expect(
        render({
          enabled: true,
          level: 'ok',
          sampledAtMs: 0,
          tickSampledAtMs: t1,
          mounts: [mount],
        }),
      ).toContain(`(PARTIAL-TAG; SINCE-TAG ${iso0}; ATTEMPT-TAG ${iso1})`);

      // A first tick that stamped its mount: the timed partial arm.
      expect(
        render({
          enabled: true,
          level: 'ok',
          sampledAtMs: 0,
          tickSampledAtMs: t0,
          mounts: [mount],
        }),
      ).toContain(`(PARTIAL-TAG; sampled ${iso0})`);

      // Older daemons omit per-mount stamps: the bare partial arm.
      expect(
        render({
          enabled: true,
          level: 'ok',
          sampledAtMs: 0,
          tickSampledAtMs: 0,
          mounts: [healthyMount],
        }),
      ).toContain('(PARTIAL-TAG)');

      // A mount re-read after the last complete sample: partialAfterComplete.
      expect(
        render({
          enabled: true,
          level: 'ok',
          sampledAtMs: t0,
          tickSampledAtMs: t1,
          mounts: [{ ...mount, sampledAtMs: t1 }],
        }),
      ).toContain(`(sampled ${iso1}; COMPLETE-TAG ${iso0})`);
    } finally {
      l.lastAttempt = original.lastAttempt;
      l.noReadingSince = original.noReadingSince;
      l.partial = original.partial;
      l.lastComplete = original.lastComplete;
    }
  });

  it('uses one spelling of each reading-age clause across both paste surfaces', () => {
    const base = makeSummaryReport();
    const t0 = Date.parse('2026-12-10T09:59:59.000Z');
    const snapshot = {
      enabled: true,
      level: 'warning' as const,
      sampledAtMs: t0,
      tickSampledAtMs: t0 + 30_000,
      mounts: [
        {
          deviceKey: 'dev:1',
          probePath: '/home/dev',
          paths: ['/home/dev/.qwen'],
          roles: ['qwen_home'],
          level: 'warning' as const,
          reason: 'bytes' as const,
          freeBytes: 2 * 1024 ** 3,
          totalBytes: 100 * 1024 ** 3,
          freeRatio: 0.02,
          freeInodes: 400_000,
          totalInodes: 2_000_000,
          freeInodeRatio: 0.2,
          warnEnterBytes: 5 * 1024 ** 3,
          warnExitBytes: 6 * 1024 ** 3,
          critEnterBytes: 1024 ** 3,
          critExitBytes: 1.5 * 1024 ** 3,
          warnEnterInodes: 50_000,
          warnExitInodes: 60_000,
          critEnterInodes: 10_000,
          critExitInodes: 15_000,
          // Both clauses fire: the row was carried, and its inode figures are
          // older still than the byte reading it carries.
          sampledAtMs: t0,
          inodesSampledAtMs: t0 - 60_000,
        },
      ],
    };
    const exportText = formatDaemonDiagnosticsSummary({
      report: makeSummaryReport({
        runtime: { ...base.runtime, diskSpace: snapshot as never },
      }),
      effectiveStatus: 'warning',
      issues: [],
    });
    const cardText = formatDiskDiagnosticsText(snapshot as never);
    const clauses = /\[(?:last real reading|inodes last read)[^\]]*\]/g;
    const fromExport = exportText.match(clauses) ?? [];
    const fromCard = cardText.match(clauses) ?? [];
    // Non-vacuous: both surfaces really printed both ages.
    expect(fromExport).toHaveLength(2);
    expect(fromCard).toEqual(fromExport);
  });

  it('calls an untimed legacy cold-start tick partial on both surfaces', () => {
    // Older daemons omit per-mount stamps and the attempt clock. Mounts with
    // figures mean a sample happened, so neither surface may call it pending.
    const base = makeSummaryReport();
    const snapshot = {
      enabled: true,
      level: 'warning' as const,
      sampledAtMs: 0,
      mounts: [
        {
          deviceKey: 'dev:1',
          probePath: '/home/dev',
          paths: ['/home/dev/.qwen'],
          roles: ['qwen_home'],
          level: 'warning' as const,
          reason: 'bytes' as const,
          freeBytes: 2 * 1024 ** 3,
          totalBytes: 100 * 1024 ** 3,
          freeRatio: 0.02,
          freeInodes: null,
          totalInodes: null,
          freeInodeRatio: null,
          warnEnterBytes: 5 * 1024 ** 3,
          warnExitBytes: 6 * 1024 ** 3,
          critEnterBytes: 1024 ** 3,
          critExitBytes: 1.5 * 1024 ** 3,
          warnEnterInodes: null,
          warnExitInodes: null,
          critEnterInodes: null,
          critExitInodes: null,
        },
      ],
    };
    const exportText = formatDaemonDiagnosticsSummary({
      report: makeSummaryReport({
        runtime: { ...base.runtime, diskSpace: snapshot as never },
      }),
      effectiveStatus: 'warning',
      issues: [],
    });
    const cardText = formatDiskDiagnosticsText(snapshot as never);
    expect(cardText).toContain('Sampled at: partial sample');
    expect(exportText).toContain('(partial sample)');
    expect(cardText).not.toContain('pending');
    expect(exportText).not.toContain('not yet sampled');
  });

  it('keeps the reading time a timed first partial tick already has', () => {
    // The aggregate sentinel is still 0 because no complete sample landed, but
    // this mount was stamped on the current tick. The card prints that time;
    // the export must not drop evidence the client holds.
    const base = makeSummaryReport();
    const t0 = Date.parse('2026-12-10T09:59:59.000Z');
    const snapshot = {
      enabled: true,
      level: 'warning' as const,
      sampledAtMs: 0,
      tickSampledAtMs: t0,
      mounts: [
        {
          deviceKey: 'dev:1',
          probePath: '/home/dev',
          paths: ['/home/dev/.qwen'],
          roles: ['qwen_home'],
          level: 'warning' as const,
          reason: 'bytes' as const,
          freeBytes: 2 * 1024 ** 3,
          totalBytes: 100 * 1024 ** 3,
          freeRatio: 0.02,
          freeInodes: null,
          totalInodes: null,
          freeInodeRatio: null,
          warnEnterBytes: 5 * 1024 ** 3,
          warnExitBytes: 6 * 1024 ** 3,
          critEnterBytes: 1024 ** 3,
          critExitBytes: 1.5 * 1024 ** 3,
          warnEnterInodes: null,
          warnExitInodes: null,
          critEnterInodes: null,
          critExitInodes: null,
          sampledAtMs: t0,
        },
      ],
    };
    const exportText = formatDaemonDiagnosticsSummary({
      report: makeSummaryReport({
        runtime: { ...base.runtime, diskSpace: snapshot as never },
      }),
      effectiveStatus: 'warning',
      issues: [],
    });
    const cardText = formatDiskDiagnosticsText(snapshot as never);
    expect(cardText).toContain(
      'Sampled at: 2026-12-10T09:59:59.000Z (partial sample)',
    );
    expect(exportText).toContain(
      '(partial sample; sampled 2026-12-10T09:59:59.000Z)',
    );
  });
});
