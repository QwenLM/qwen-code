/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  contextUsageLabel,
  formatClockTime,
  formatDuration,
  formatMemoryUsage,
  formatPercentageUsed,
  formatRelativeTime,
  formatTokenCount,
} from './formatters.js';

describe('formatters', () => {
  describe('formatRelativeTime', () => {
    const NOW = 1700000000000; // Fixed timestamp for testing

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('should return "just now" for timestamps less than a minute ago', () => {
      expect(formatRelativeTime(NOW - 30 * 1000)).toBe('just now');
      expect(formatRelativeTime(NOW - 59 * 1000)).toBe('just now');
    });

    it('should return "1 minute ago" for exactly one minute', () => {
      expect(formatRelativeTime(NOW - 60 * 1000)).toBe('1 minute ago');
    });

    it('should return plural minutes for multiple minutes', () => {
      expect(formatRelativeTime(NOW - 5 * 60 * 1000)).toBe('5 minutes ago');
      expect(formatRelativeTime(NOW - 30 * 60 * 1000)).toBe('30 minutes ago');
    });

    it('should return "1 hour ago" for exactly one hour', () => {
      expect(formatRelativeTime(NOW - 60 * 60 * 1000)).toBe('1 hour ago');
    });

    it('should return plural hours for multiple hours', () => {
      expect(formatRelativeTime(NOW - 3 * 60 * 60 * 1000)).toBe('3 hours ago');
      expect(formatRelativeTime(NOW - 23 * 60 * 60 * 1000)).toBe(
        '23 hours ago',
      );
    });

    it('should return "1 day ago" for exactly one day', () => {
      expect(formatRelativeTime(NOW - 24 * 60 * 60 * 1000)).toBe('1 day ago');
    });

    it('should return plural days for multiple days', () => {
      expect(formatRelativeTime(NOW - 3 * 24 * 60 * 60 * 1000)).toBe(
        '3 days ago',
      );
      expect(formatRelativeTime(NOW - 6 * 24 * 60 * 60 * 1000)).toBe(
        '6 days ago',
      );
    });

    it('should return "1 week ago" for exactly one week', () => {
      expect(formatRelativeTime(NOW - 7 * 24 * 60 * 60 * 1000)).toBe(
        '1 week ago',
      );
    });

    it('should return plural weeks for multiple weeks', () => {
      expect(formatRelativeTime(NOW - 14 * 24 * 60 * 60 * 1000)).toBe(
        '2 weeks ago',
      );
      expect(formatRelativeTime(NOW - 21 * 24 * 60 * 60 * 1000)).toBe(
        '3 weeks ago',
      );
    });

    it('should return "1 month ago" for exactly one month (30 days)', () => {
      expect(formatRelativeTime(NOW - 30 * 24 * 60 * 60 * 1000)).toBe(
        '1 month ago',
      );
    });

    it('should return plural months for multiple months', () => {
      expect(formatRelativeTime(NOW - 60 * 24 * 60 * 60 * 1000)).toBe(
        '2 months ago',
      );
      expect(formatRelativeTime(NOW - 90 * 24 * 60 * 60 * 1000)).toBe(
        '3 months ago',
      );
    });
  });

  // The implementation and its full case table live in core
  // (`packages/core/src/utils/formatters.test.ts`); this module only
  // re-exports it. These pin the re-export itself, including the unit
  // rollover that used to differ between the copies.
  describe('formatMemoryUsage', () => {
    it.each([
      [12345, '12.1 KB'],
      [12345678, '11.8 MB'],
      [12345678901, '11.50 GB'],
      [1024 * 1024 - 1, '1.0 MB'],
      [1024 * 1024 * 1024 - 1, '1.00 GB'],
    ])('formats %d as %s', (bytes, expected) => {
      expect(formatMemoryUsage(bytes)).toBe(expected);
    });
  });

  describe('formatDuration', () => {
    it('should format milliseconds less than a second', () => {
      expect(formatDuration(500)).toBe('500ms');
    });

    it('should format a duration of 0', () => {
      expect(formatDuration(0)).toBe('0s');
    });

    it('should format an exact number of seconds', () => {
      expect(formatDuration(5000)).toBe('5.0s');
    });

    it('should format a duration in seconds with one decimal place', () => {
      expect(formatDuration(12345)).toBe('12.3s');
    });

    it('should format an exact number of minutes', () => {
      expect(formatDuration(120000)).toBe('2m');
    });

    it('should format a duration in minutes and seconds', () => {
      expect(formatDuration(123000)).toBe('2m 3s');
    });

    it('should format an exact number of hours', () => {
      expect(formatDuration(3600000)).toBe('1h');
    });

    it('should format a duration in hours and seconds', () => {
      expect(formatDuration(3605000)).toBe('1h 5s');
    });

    it('should format a duration in hours, minutes, and seconds', () => {
      expect(formatDuration(3723000)).toBe('1h 2m 3s');
    });

    it('should handle large durations', () => {
      expect(formatDuration(86400000 + 3600000 + 120000 + 1000)).toBe(
        '25h 2m 1s',
      );
    });

    it('should handle negative durations', () => {
      expect(formatDuration(-100)).toBe('0s');
    });

    it('should roll a sub-minute value up to "1m" when it rounds to 60s', () => {
      // 59.95s and up round to "60.0" at one decimal, which is not a valid
      // sub-minute reading; it should render as the minute it rounds to,
      // matching formatDuration(60000) === '1m'.
      expect(formatDuration(59949)).toBe('59.9s');
      expect(formatDuration(59950)).toBe('1m');
      expect(formatDuration(59999)).toBe('1m');
      expect(formatDuration(59950, { hideTrailingZeros: true })).toBe('1m');
    });

    describe('with hideTrailingZeros', () => {
      it('drops .0 suffix for whole seconds under a minute', () => {
        expect(formatDuration(5000, { hideTrailingZeros: true })).toBe('5s');
        expect(formatDuration(10000, { hideTrailingZeros: true })).toBe('10s');
        expect(formatDuration(30000, { hideTrailingZeros: true })).toBe('30s');
      });

      it('keeps fractional seconds under a minute', () => {
        expect(formatDuration(5500, { hideTrailingZeros: true })).toBe('5.5s');
        expect(formatDuration(12345, { hideTrailingZeros: true })).toBe(
          '12.3s',
        );
      });

      it('does not affect ms-range output', () => {
        expect(formatDuration(500, { hideTrailingZeros: true })).toBe('500ms');
      });

      it('does not affect multi-unit output', () => {
        expect(formatDuration(123000, { hideTrailingZeros: true })).toBe(
          '2m 3s',
        );
        expect(formatDuration(3600000, { hideTrailingZeros: true })).toBe('1h');
      });
    });
  });

  describe('formatTokenCount', () => {
    it('should display exact number for counts less than 1000', () => {
      expect(formatTokenCount(0)).toBe('0');
      expect(formatTokenCount(100)).toBe('100');
      expect(formatTokenCount(847)).toBe('847');
      expect(formatTokenCount(999)).toBe('999');
    });

    it('should display with k suffix and one decimal for counts 1000-9999', () => {
      expect(formatTokenCount(1000)).toBe('1.0k');
      expect(formatTokenCount(5400)).toBe('5.4k');
      expect(formatTokenCount(9999)).toBe('10.0k');
    });

    it('should display with k suffix without decimal for counts 10000 and above', () => {
      expect(formatTokenCount(10000)).toBe('10k');
      expect(formatTokenCount(15000)).toBe('15k');
      expect(formatTokenCount(100000)).toBe('100k');
      expect(formatTokenCount(999_999)).toBe('999k');
    });

    it('should display with m suffix for a million and above', () => {
      expect(formatTokenCount(1_000_000)).toBe('1.0m');
      expect(formatTokenCount(2_500_000)).toBe('2.5m');
      expect(formatTokenCount(1_960_000)).toBe('1.9m');
    });
  });

  describe('formatPercentageUsed', () => {
    it('renders the used fraction with one decimal', () => {
      expect(formatPercentageUsed(0)).toBe('0.0');
      expect(formatPercentageUsed(0.045)).toBe('4.5');
    });

    it('treats exactly 100% as in limit', () => {
      expect(formatPercentageUsed(1)).toBe('100.0');
    });

    it('reports past-limit usage as >100', () => {
      expect(formatPercentageUsed(1.5)).toBe('>100');
    });
  });

  describe('contextUsageLabel', () => {
    it('uses the full label at 100 columns and wider', () => {
      expect(contextUsageLabel(100)).toBe('% context used');
      expect(contextUsageLabel(110)).toBe('% context used');
    });

    it('drops "context" below 100 columns', () => {
      expect(contextUsageLabel(99)).toBe('% used');
      expect(contextUsageLabel(40)).toBe('% used');
    });
  });

  describe('formatClockTime', () => {
    // The label is built from the host locale clock, so pin the zone: without
    // this the same instant renders differently on a contributor's machine and
    // on CI.
    const originalTz = process.env['TZ'];

    beforeEach(() => {
      process.env['TZ'] = 'UTC';
    });

    afterEach(() => {
      if (originalTz === undefined) delete process.env['TZ'];
      else process.env['TZ'] = originalTz;
    });

    it('renders a zero-padded 24-hour [HH:MM:SS] label', () => {
      expect(formatClockTime(Date.UTC(2026, 8, 18, 7, 5, 9))).toBe(
        '[07:05:09]',
      );
    });

    it('keeps 24-hour numbering instead of a 12-hour clock', () => {
      expect(formatClockTime(Date.UTC(2026, 8, 18, 23, 0, 0))).toBe(
        '[23:00:00]',
      );
      expect(formatClockTime(Date.UTC(2026, 8, 18, 0, 0, 0))).toBe(
        '[00:00:00]',
      );
    });
  });
});
