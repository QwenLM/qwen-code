/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  formatCount,
  formatDurationMs,
  formatMegabytes,
  formatPathTail,
  formatPressureRatio,
  formatRelativeAge,
  resolveRelativeAnchorMs,
} from './daemon-status-format';

describe('daemon-status-format', () => {
  it('formats megabyte memory budgets across MB and GB boundaries', () => {
    expect(formatMegabytes(512)).toBe('512 MB');
    expect(formatMegabytes(1024)).toBe('1 GB');
    expect(formatMegabytes(1536)).toBe('1.5 GB');
    expect(formatMegabytes(4096)).toBe('4 GB');
    // The rounded value decides the unit: comparing the raw one printed
    // "1024 MB" for 1023.6 instead of crossing into GB.
    expect(formatMegabytes(1023.6)).toBe('1.0 GB');
    expect(formatMegabytes(1023.4)).toBe('1023 MB');
  });

  it('truncates sub-minute durations instead of rounding up to a minute', () => {
    expect(formatDurationMs(0)).toBe('0ms');
    expect(formatDurationMs(999)).toBe('999ms');
    expect(formatDurationMs(1000)).toBe('1s');
    expect(formatDurationMs(1500)).toBe('1.5s');
    // Rounding printed 59_999 as "60.0s" — a full minute on the sub-minute arm.
    expect(formatDurationMs(59_999)).toBe('59.9s');
    expect(formatDurationMs(59_949)).toBe('59.9s');
    expect(formatDurationMs(60_000)).toBe('1m 0s');
  });

  it('groups counts independently of the host locale', () => {
    expect(formatCount(0)).toBe('0');
    expect(formatCount(999)).toBe('999');
    expect(formatCount(1234)).toBe('1,234');
    expect(formatCount(9999)).toBe('9,999');
    expect(formatCount(10_000)).toBe('10k');
    expect(formatCount(12_345)).toBe('12.3k');
    // `toLocaleString()` follows the OS locale, so the same report rendered
    // "1 234" / "1.234" on other hosts while the card's other numbers use ".".
    const spy = vi.spyOn(Number.prototype, 'toLocaleString');
    try {
      formatCount(1234);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('formats pressure ratios with one decimal place and clamps negatives', () => {
    expect(formatPressureRatio(0.795)).toBe('79.5%');
    expect(formatPressureRatio(0.8)).toBe('80.0%');
    expect(formatPressureRatio(-0.1)).toBe('0.0%');
  });

  it('extracts path tails across POSIX, Windows, and trailing separators', () => {
    expect(formatPathTail('/srv/org/team/repo', 2)).toBe('team/repo');
    expect(formatPathTail('/srv/org/team/repo/', 1)).toBe('repo');
    expect(formatPathTail('C:\\work\\alpha\\beta\\', 2)).toBe('alpha/beta');
    expect(formatPathTail('/short', 2)).toBe('/short');
  });

  it('anchors relative timestamps to report.generatedAt when consistent and falls back otherwise', () => {
    const generatedAt = '2026-07-03T08:00:00.000Z';
    const generatedMs = Date.parse(generatedAt);
    const fallbackNow = Date.parse('2026-12-10T00:00:00.000Z');

    expect(
      resolveRelativeAnchorMs(generatedMs - 60_000, generatedAt, fallbackNow),
    ).toBe(generatedMs);
    // A timestamp newer than generatedAt (e.g., Date.now()-based fixture) falls back.
    expect(
      resolveRelativeAnchorMs(fallbackNow - 10_000, generatedAt, fallbackNow),
    ).toBe(fallbackNow);
    expect(
      resolveRelativeAnchorMs(generatedMs - 10_000, 'not-a-date', fallbackNow),
    ).toBe(fallbackNow);
  });

  it('formats relative age buckets and returns null for far-future skew', () => {
    const anchor = 1_000_000_000;
    expect(formatRelativeAge(anchor - 2_000, anchor)).toEqual({
      kind: 'justNow',
    });
    expect(formatRelativeAge(anchor - 45_000, anchor)).toEqual({
      kind: 'seconds',
      value: 45,
    });
    expect(formatRelativeAge(anchor - 180_000, anchor)).toEqual({
      kind: 'minutes',
      value: 3,
    });
    expect(formatRelativeAge(anchor - 7_200_000, anchor)).toEqual({
      kind: 'hours',
      value: 2,
    });
    expect(formatRelativeAge(anchor - 3 * 86_400_000, anchor)).toEqual({
      kind: 'days',
      value: 3,
    });
    expect(formatRelativeAge(anchor + 120_000, anchor)).toBeNull();
  });
});
