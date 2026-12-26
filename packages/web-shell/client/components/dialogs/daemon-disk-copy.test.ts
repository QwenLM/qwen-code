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
  getDiskFreshness,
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
        copy.runtimeStalled('2023-11-14T22:13:20.000Z'),
        copy.mountLastReading('2023-11-14T22:13:20.000Z'),
        copy.mountInodesLastReading('2023-11-14T22:13:20.000Z'),
        copy.cardFreshness({ kind: 'pending' }),
        copy.cardFreshness({
          kind: 'pending',
          attempt: '2023-11-14T22:13:20.000Z',
        }),
        copy.cardFreshness({ kind: 'partial', at: '2023-11-14T22:13:20.000Z' }),
        copy.cardFreshness({
          kind: 'complete',
          at: '2023-11-14T22:13:20.000Z',
        }),
        copy.cardFreshness({
          kind: 'partialAfterComplete',
          at: '2023-11-14T22:13:20.000Z',
          lastComplete: '2023-11-14T21:13:20.000Z',
        }),
        copy.cardFreshness({
          kind: 'stalled',
          at: '2023-11-14T22:13:20.000Z',
          attempt: '2023-11-15T04:13:20.000Z',
        }),
        copy.cardFreshness({
          kind: 'stalledPartial',
          at: '2023-11-14T22:13:20.000Z',
          attempt: '2023-11-15T04:13:20.000Z',
        }),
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
    // Partial cold-start sample (only a healthy sibling read; sampledAtMs still
    // 0) must stay on Sampling… rather than claiming Healthy beside a retained
    // critical issue, while a partial critical reading still reports Critical.
    expect(
      formatDiskRuntimeValue(
        sampleSnapshot({ level: 'ok', sampledAtMs: 0 }),
        'en',
      ),
    ).toBe('Sampling…');
    expect(
      formatDiskRuntimeValue(
        sampleSnapshot({ level: 'critical', sampledAtMs: 0 }),
        'en',
      ),
    ).toBe('Critical (2.1 GB free)');
    expect(formatDiskRuntimeValue(sampleSnapshot({ level: 'ok' }), 'en')).toBe(
      'Healthy (min 2.1 GB free)',
    );

    const text = formatDiskDiagnosticsText(sampleSnapshot());
    expect(text).toContain('Daemon disk space diagnostics (warning)');
    expect(text).toContain('[warning:bytes] /home/dev (qwen_home, workspace)');
    expect(text).toContain('paths: /home/dev/.qwen, /home/dev/repo');
  });

  it('uses one compact formatter across the strip, runtime row, and card copy', () => {
    // The strip, Runtime row, card and the card's copied text share the same
    // rounded MB / 1-decimal GB presentation. The toolbar diagnostics export is
    // deliberately NOT one of them: it prints IEC binary units for every figure
    // (pinned in daemon-status-export.test.ts).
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

  it('marks only carried readings on a real monitor-shaped incomplete tick', () => {
    const base = sampleSnapshot();
    const carriedHome = {
      ...base.mounts[0]!,
      sampledAtMs: 1_700_000_000_000,
    };
    const freshTmp = {
      ...base.mounts[0]!,
      deviceKey: 'dev:2',
      probePath: '/tmp',
      paths: ['/tmp'],
      roles: ['tmpdir' as const],
      level: 'ok' as const,
      reason: null,
      freeBytes: 100 * GIB,
      freeRatio: 0.5,
      sampledAtMs: 1_700_000_030_000,
    };
    // Matches real monitor output when /home fails statfs on tick 2: snapshot
    // sampledAtMs stays at the last complete sample (tick 1), carried /home
    // holds tick 1, and freshly read /tmp advances to tick 2.
    const partialTick: DaemonDiskSpaceSnapshot = {
      ...base,
      sampledAtMs: 1_700_000_000_000,
      mounts: [carriedHome, freshTmp],
    };
    const partialText = formatDiskDiagnosticsText(partialTick);
    const partialLines = partialText.split('\n');
    const homeLine = partialLines.find((line) => line.includes('/home/dev'));
    const tmpLine = partialLines.find((line) => line.includes(' /tmp'));
    expect(partialText).toContain(
      'Sampled at: 2023-11-14T22:13:50.000Z (last complete: 2023-11-14T22:13:20.000Z)',
    );
    expect(homeLine).toContain('last real reading 2023-11-14T22:13:20.000Z');
    expect(tmpLine).not.toContain('last real reading');

    // Cold-start partial sample (sampledAtMs 0, one mount read) marks partial.
    expect(
      formatDiskDiagnosticsText({
        ...base,
        sampledAtMs: 0,
        mounts: [carriedHome],
      }),
    ).toContain('Sampled at: 2023-11-14T22:13:20.000Z (partial sample)');

    // Complete tick: every mount shares the tick stamp, so no mount is marked.
    const completeTick: DaemonDiskSpaceSnapshot = {
      ...base,
      sampledAtMs: 1_700_000_030_000,
      mounts: [{ ...carriedHome, sampledAtMs: 1_700_000_030_000 }, freshTmp],
    };
    const completeText = formatDiskDiagnosticsText(completeTick);
    expect(completeText).toContain('Sampled at: 2023-11-14T22:13:50.000Z\n');
    expect(completeText).not.toContain('last real reading');
  });

  it('marks a tick that carried every device instead of pasting as a fresh sample', () => {
    const base = sampleSnapshot();
    const complete: DaemonDiskSpaceSnapshot = {
      ...base,
      sampledAtMs: 1_700_000_000_000,
      tickSampledAtMs: 1_700_000_000_000,
      mounts: [{ ...base.mounts[0]!, sampledAtMs: 1_700_000_000_000 }],
    };
    // Six hours later every probe fails: the sentinel and the mount stamps stay
    // put, so only the attempt clock can reveal the stall.
    const stalled: DaemonDiskSpaceSnapshot = {
      ...complete,
      tickSampledAtMs: 1_700_000_000_000 + 6 * 3600 * 1000,
    };
    const stalledText = formatDiskDiagnosticsText(stalled);
    expect(stalledText).not.toBe(formatDiskDiagnosticsText(complete));
    expect(stalledText).toContain(
      'Sampled at: 2023-11-14T22:13:20.000Z (no reading since 2023-11-14T22:13:20.000Z; last attempt 2023-11-15T04:13:20.000Z)',
    );
    // Every mount stamp equals the sentinel here, so only the attempt clock can
    // mark the row itself as carried.
    expect(stalledText).toContain(
      '/home/dev [last real reading 2023-11-14T22:13:20.000Z]',
    );
    // An older daemon without the attempt clock keeps the previous wording.
    expect(
      formatDiskDiagnosticsText({ ...stalled, tickSampledAtMs: undefined }),
    ).toBe(formatDiskDiagnosticsText(complete));
  });

  it('marks carried inode figures even when the bytes were re-read', () => {
    const base = sampleSnapshot();
    const snapshot: DaemonDiskSpaceSnapshot = {
      ...base,
      sampledAtMs: 1_700_000_030_000,
      tickSampledAtMs: 1_700_000_030_000,
      mounts: [
        {
          ...base.mounts[0]!,
          sampledAtMs: 1_700_000_030_000,
          inodesSampledAtMs: 1_700_000_000_000,
        },
      ],
    };
    const text = formatDiskDiagnosticsText(snapshot);
    expect(text).toContain(
      'inodes 400000 / 2000000 (20%) [inodes last read 2023-11-14T22:13:20.000Z]',
    );
    // The whole mount was re-read, so it must not also claim a carried row.
    expect(text).not.toContain('last real reading');

    const fresh = formatDiskDiagnosticsText({
      ...snapshot,
      mounts: [
        { ...snapshot.mounts[0]!, inodesSampledAtMs: 1_700_000_030_000 },
      ],
    });
    expect(fresh).not.toContain('inodes last read');
  });

  it('reports a stalled carried ok snapshot instead of healthy on the runtime row', () => {
    const T0 = 1_700_000_000_000;
    const stalled: DaemonDiskSpaceSnapshot = {
      ...sampleSnapshot({ level: 'ok' }),
      level: 'ok',
      sampledAtMs: T0,
      tickSampledAtMs: T0 + 6 * 3600 * 1000,
      mounts: [
        {
          ...sampleSnapshot().mounts[0]!,
          level: 'ok',
          reason: null,
          sampledAtMs: T0,
        },
      ],
    };
    const value = formatDiskRuntimeValue(stalled, 'en');
    expect(value).not.toContain('Healthy');
    expect(value).toContain('2023-11-14T22:13:20.000Z');

    // A genuinely fresh complete sample still reads Healthy.
    const fresh: DaemonDiskSpaceSnapshot = {
      ...stalled,
      tickSampledAtMs: T0,
      mounts: [{ ...stalled.mounts[0]!, sampledAtMs: T0 }],
    };
    expect(formatDiskRuntimeValue(fresh, 'en')).toContain('Healthy');

    // Alert levels still win over the stall wording (round-5 F-4 rule).
    expect(
      formatDiskRuntimeValue(
        {
          ...stalled,
          level: 'critical',
          mounts: [
            { ...stalled.mounts[0]!, level: 'critical', reason: 'bytes' },
          ],
        },
        'en',
      ),
    ).toContain('Critical');
  });

  it('keeps the attempt clock in the pending header and the partial qualifier in a stall', () => {
    const T0 = 1_700_000_000_000;
    const never = sampleSnapshot({ level: 'ok', sampledAtMs: 0, mounts: [] });
    expect(formatDiskDiagnosticsText(never)).toContain('Sampled at: pending');
    const brokenSinceBoot = { ...never, tickSampledAtMs: T0 + 6 * 3600 * 1000 };
    const brokenText = formatDiskDiagnosticsText(brokenSinceBoot);
    expect(brokenText).toContain(
      'Sampled at: pending (last attempt 2023-11-15T04:13:20.000Z)',
    );
    expect(brokenText).not.toBe(formatDiskDiagnosticsText(never));

    // Never completed a sample, then every probe failed: both qualifiers survive.
    const stalledPartial = sampleSnapshot({
      sampledAtMs: 0,
      tickSampledAtMs: T0 + 30_000,
      mounts: [{ ...sampleSnapshot().mounts[0]!, sampledAtMs: T0 }],
    });
    const text = formatDiskDiagnosticsText(stalledPartial);
    expect(text).toContain(
      '(partial sample; no reading since 2023-11-14T22:13:20.000Z; last attempt 2023-11-14T22:13:50.000Z)',
    );

    // Completed at T0 then stalled: no partial qualifier.
    const stalledComplete = { ...stalledPartial, sampledAtMs: T0 };
    expect(formatDiskDiagnosticsText(stalledComplete)).toContain(
      '(no reading since 2023-11-14T22:13:20.000Z; last attempt 2023-11-14T22:13:50.000Z)',
    );
    expect(formatDiskDiagnosticsText(stalledComplete)).not.toContain(
      'partial sample',
    );
  });

  it('isolates every timestamp in the RTL copy of all three freshness keys', () => {
    const T0 = 1_700_000_000_000;
    const iso = (ms: number) => new Date(ms).toISOString();
    const base = sampleSnapshot({ level: 'ok' });
    const mount = { ...base.mounts[0]!, level: 'ok' as const, reason: null };
    // One snapshot per freshness state the card can render.
    const states: Array<[string, DaemonDiskSpaceSnapshot]> = [
      ['pending', { ...base, sampledAtMs: 0, mounts: [] }],
      [
        'pending+attempt',
        { ...base, sampledAtMs: 0, tickSampledAtMs: T0, mounts: [] },
      ],
      [
        'partial',
        { ...base, sampledAtMs: 0, mounts: [{ ...mount, sampledAtMs: T0 }] },
      ],
      [
        'complete',
        {
          ...base,
          sampledAtMs: T0,
          tickSampledAtMs: T0,
          mounts: [{ ...mount, sampledAtMs: T0 }],
        },
      ],
      [
        'partialAfterComplete',
        {
          ...base,
          sampledAtMs: T0,
          tickSampledAtMs: T0 + 30_000,
          mounts: [
            { ...mount, sampledAtMs: T0 + 30_000 },
            { ...mount, deviceKey: 'dev:2', sampledAtMs: T0 },
          ],
        },
      ],
      [
        'stalled',
        {
          ...base,
          sampledAtMs: T0,
          tickSampledAtMs: T0 + 6 * 3600 * 1000,
          mounts: [{ ...mount, sampledAtMs: T0 }],
        },
      ],
      [
        'stalledPartial',
        {
          ...base,
          sampledAtMs: 0,
          tickSampledAtMs: T0 + 30_000,
          mounts: [{ ...mount, sampledAtMs: T0 }],
        },
      ],
      // Legacy daemon: mounts with figures but no stamps at all. Untimed
      // partial, so this state prints no timestamp in any locale.
      ['partialUntimed', { ...base, sampledAtMs: 0, mounts: [mount] }],
    ];
    const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g;
    const LRI = '\u2066';
    const PDI = '\u2069';

    for (const language of WEB_SHELL_LANGUAGES) {
      const copy = getDaemonDiskCopy(language);
      const samples: string[] = [
        copy.runtimeStalled(iso(T0)),
        copy.mountLastReading(iso(T0)),
        ...states.map(([, snapshot]) =>
          copy.cardFreshness(getDiskFreshness(snapshot).state),
        ),
      ];
      let sawStamp = false;
      for (const text of samples) {
        expect(text.length).toBeGreaterThan(0);
        const stamps = text.match(ISO) ?? [];
        if (stamps.length > 0) sawStamp = true;
        if (language === 'ar') {
          // Every stamp must be bidi-isolated, otherwise the RTL paragraph
          // re-lays it out and the date half lands right of the time half.
          for (const stamp of stamps) {
            expect(text).toContain(`${LRI}${stamp}${PDI}`);
          }
          expect(text.includes(LRI)).toBe(stamps.length > 0);
        } else {
          // LTR locales keep the bare stamp: no isolate characters at all.
          expect(text.includes(LRI)).toBe(false);
          expect(text.includes(PDI)).toBe(false);
        }
      }
      // The arm is not vacuous: this language really produced timestamps.
      expect(sawStamp).toBe(true);
      // The three keys must actually be localized, not fall back to English.
      if (language !== 'en') {
        expect(copy.runtimeStalled(iso(T0))).not.toBe(
          getDaemonDiskCopy('en').runtimeStalled(iso(T0)),
        );
        expect(copy.mountLastReading(iso(T0))).not.toBe(
          getDaemonDiskCopy('en').mountLastReading(iso(T0)),
        );
        expect(
          copy.cardFreshness(getDiskFreshness(states[3]![1]).state),
        ).not.toBe(
          getDaemonDiskCopy('en').cardFreshness(
            getDiskFreshness(states[3]![1]).state,
          ),
        );
      }
    }
  });

  it('reports a stalled partial host and a carried minimum instead of Sampling or Healthy', () => {
    const T0 = 1_700_000_000_000;
    const iso = (ms: number) => new Date(ms).toISOString();
    const base = sampleSnapshot({ level: 'ok' });
    const okMount = { ...base.mounts[0]!, level: 'ok' as const, reason: null };

    // (a) First tick read one device, then every probe failed: the sentinel is
    // still 0, but this is a stall, not a daemon that started a second ago.
    const stalledPartial: DaemonDiskSpaceSnapshot = {
      ...base,
      level: 'ok',
      sampledAtMs: 0,
      tickSampledAtMs: T0 + 30_000,
      mounts: [{ ...okMount, sampledAtMs: T0 }],
    };
    const a = formatDiskRuntimeValue(stalledPartial, 'en')!;
    expect(a).not.toContain('Sampling');
    expect(a).toContain(iso(T0));

    // A cold-start snapshot with no attempt clock still reads Sampling…
    expect(
      formatDiskRuntimeValue(
        { ...base, level: 'ok', sampledAtMs: 0, mounts: [] },
        'en',
      ),
    ).toBe('Sampling…');

    // (b) One device fresh, the lowest one carried: the printed minimum is old.
    const mixed: DaemonDiskSpaceSnapshot = {
      ...base,
      level: 'ok',
      sampledAtMs: T0,
      tickSampledAtMs: T0 + 30_000,
      mounts: [
        {
          ...okMount,
          deviceKey: 'dev:fresh',
          freeBytes: 180 * GIB,
          sampledAtMs: T0 + 30_000,
        },
        {
          ...okMount,
          deviceKey: 'dev:carried',
          freeBytes: 8 * GIB,
          sampledAtMs: T0,
        },
      ],
    };
    const b = formatDiskRuntimeValue(mixed, 'en')!;
    expect(b).not.toBe('Healthy (min 8.0 GB free)');
    expect(b).toContain(iso(T0));

    // When the lowest mount is the fresh one, Healthy stays correct.
    const mixedFreshMin: DaemonDiskSpaceSnapshot = {
      ...mixed,
      mounts: [
        {
          ...okMount,
          deviceKey: 'dev:fresh',
          freeBytes: 8 * GIB,
          sampledAtMs: T0 + 30_000,
        },
        {
          ...okMount,
          deviceKey: 'dev:carried',
          freeBytes: 180 * GIB,
          sampledAtMs: T0,
        },
      ],
    };
    expect(formatDiskRuntimeValue(mixedFreshMin, 'en')).toBe(
      'Healthy (min 8.0 GB free)',
    );
  });

  it('names the time the English stall clause refers to, matching the export', () => {
    const T0 = 1_700_000_000_000;
    const stalled = sampleSnapshot({
      sampledAtMs: T0,
      tickSampledAtMs: T0 + 6 * 3600 * 1000,
      mounts: [{ ...sampleSnapshot().mounts[0]!, sampledAtMs: T0 }],
    });
    const line = formatDiskDiagnosticsText(stalled).split('\n')[1]!;
    expect(line).toContain('no reading since 2023-11-14T22:13:20.000Z');
    expect(line).not.toContain('no reading since;');
  });
});
