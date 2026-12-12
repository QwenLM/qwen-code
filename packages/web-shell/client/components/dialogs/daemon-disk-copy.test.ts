/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { WEB_SHELL_LANGUAGES, type WebShellLanguage } from '../../i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import type { DaemonDiskSpaceSnapshot } from '../../daemon/index.js';
import {
  formatDiskBytes,
  formatDiskDiagnosticsText,
  formatDiskRuntimeValue,
  formatDiskStripSummary,
  getDaemonDiskCopy,
} from './daemon-disk-copy';

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

function sampleSnapshot(
  overrides: Partial<DaemonDiskSpaceSnapshot> = {},
): DaemonDiskSpaceSnapshot {
  return {
    enabled: true,
    level: 'warning',
    sampledAtMs: 1_700_000_000_000,
    mounts: [
      {
        deviceKey: 'dev:1',
        probePath: '/home/dev',
        paths: ['/home/dev/.qwen', '/home/dev/repo'],
        roles: ['qwen_home', 'workspace'],
        level: 'warning',
        reason: 'bytes',
        freeBytes: 2.1 * GIB,
        totalBytes: 200 * GIB,
        freeRatio: 2.1 / 200,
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
      },
    ],
    ...overrides,
  };
}

describe('daemon-disk-copy', () => {
  it('provides non-empty localized copy across all 5 Web Shell languages and keeps zh-TW free of Simplified-only glyphs', () => {
    for (const language of WEB_SHELL_LANGUAGES as readonly WebShellLanguage[]) {
      const copy = getDaemonDiskCopy(language);
      const strings = [
        copy.stripLowBytes('2.1 GB', 0),
        copy.stripCriticalBytes('420 MB', 1),
        copy.stripLowInodes('12k', 0),
        copy.stripCriticalInodes('5k', 1),
        copy.stripDetail({
          mount: '/home/dev',
          bytes: copy.freeOf('2.1 GB', '200.0 GB', '1.1%'),
          inodes: copy.freeOf('400k', '2.0M', '20%'),
          extraCount: 1,
        }),
        copy.liveOnsetWarning,
        copy.liveOnsetCritical,
        copy.mobileAlertLabel({
          baseLabel: 'Menu',
          overload: true,
          diskLevel: 'critical',
        }),
        copy.cardTitle,
        copy.levelWarning,
        copy.levelCritical,
        copy.advisoryNote,
        copy.copyAction,
        copy.copied,
        copy.mountsHeading,
        copy.colMount,
        copy.colSpace,
        copy.colInodes,
        copy.colThresholds,
        copy.roleQwenHome,
        copy.roleWorkspace,
        copy.roleTmpdir,
        copy.reasonBytes,
        copy.reasonInodes,
        copy.reasonBoth,
        copy.runtimeLabel,
        copy.runtimeDisabled,
        copy.runtimeSampling,
        copy.runtimeHealthy('39.2 GB'),
        copy.runtimeLow('2.1 GB', 0),
        copy.runtimeCritical('420 MB', 1),
        copy.thresholdSummary('5.0 GB', '1.0 GB'),
      ];
      for (const s of strings) {
        expect(s.trim().length).toBeGreaterThan(0);
        if (language === 'zh-TW') {
          expect(s).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });

  it('formats byte, inode, and multi-mount strip summaries and hides when ok or disabled', () => {
    expect(
      formatDiskStripSummary(sampleSnapshot({ enabled: false }), 'en'),
    ).toBeUndefined();
    expect(
      formatDiskStripSummary(sampleSnapshot({ level: 'ok' }), 'en'),
    ).toBeUndefined();

    const warnBytes = formatDiskStripSummary(sampleSnapshot(), 'zh-CN');
    expect(warnBytes?.level).toBe('warning');
    expect(warnBytes?.label).toBe('磁盘空间不足 · 剩余 2.1 GB');

    const baseMount = sampleSnapshot().mounts[0]!;
    const critInodes = formatDiskStripSummary(
      sampleSnapshot({
        level: 'critical',
        mounts: [
          {
            ...baseMount,
            level: 'critical',
            reason: 'inodes',
            freeBytes: 50 * GIB,
            freeInodes: 8_000,
          },
          {
            ...baseMount,
            deviceKey: 'dev:2',
            probePath: '/tmp',
            level: 'warning',
          },
        ],
      }),
      'en',
    );
    expect(critInodes?.level).toBe('critical');
    expect(critInodes?.label).toBe(
      'Disk inodes almost exhausted · 8.0k free (+1)',
    );
  });

  it('formats runtime overview values and plain-text diagnostics cleanly', () => {
    expect(formatDiskBytes(420 * MIB)).toBe('420 MB');
    expect(
      formatDiskRuntimeValue(sampleSnapshot({ enabled: false }), 'en'),
    ).toBe('Disabled');
    expect(
      formatDiskRuntimeValue(
        sampleSnapshot({ level: 'ok', sampledAtMs: 0, mounts: [] }),
        'en',
      ),
    ).toBe('Sampling…');
    expect(formatDiskRuntimeValue(sampleSnapshot({ level: 'ok' }), 'en')).toBe(
      'Healthy (min 2.1 GB free)',
    );

    const text = formatDiskDiagnosticsText(sampleSnapshot());
    expect(text).toContain('Daemon disk space diagnostics (warning)');
    expect(text).toContain('[warning:bytes] /home/dev (qwen_home, workspace)');
    expect(text).toContain('paths: /home/dev/.qwen, /home/dev/repo');
  });

  it('uses one compact formatter across the strip, runtime row, and copied diagnostics', () => {
    // All disk-facing surfaces share the same rounded MB / 1-decimal GB
    // presentation; a future change must update these together rather than
    // showing two precisions for the same value on one dialog.
    const snapshot = sampleSnapshot();
    const formatted = formatDiskBytes(snapshot.mounts[0]!.freeBytes);
    expect(formatted).toBe('2.1 GB');
    expect(formatDiskStripSummary(snapshot, 'en')?.label).toContain(formatted);
    expect(formatDiskRuntimeValue(snapshot, 'en')).toContain(formatted);
    expect(formatDiskDiagnosticsText(snapshot)).toContain(formatted);

    const mbBytes = 420 * MIB + 256 * 1024;
    // Alert text deliberately rounds MB instead of the memory chart's one
    // decimal place (420.3 MB), keeping strip and copied text identical.
    expect(formatDiskBytes(mbBytes)).toBe('420 MB');
  });

  it('marks a carried reading with its original timestamp, not the carrying tick', () => {
    const snapshot = sampleSnapshot();
    const oldReading = snapshot.mounts[0]!;
    const carried = {
      ...snapshot,
      sampledAtMs: 1_700_000_030_000,
      mounts: [
        {
          ...oldReading,
          sampledAtMs: 1_700_000_000_000,
        },
      ],
    };
    expect(formatDiskDiagnosticsText(carried)).toContain(
      'last real reading: 2023-11-14T22:13:20.000Z',
    );
    expect(formatDiskDiagnosticsText(snapshot)).not.toContain(
      'last real reading:',
    );
  });
});
