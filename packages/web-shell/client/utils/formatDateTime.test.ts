import { describe, expect, it } from 'vitest';
import { formatClockTime, formatDateTime } from './formatDateTime';

const NOW = new Date('2026-03-05T20:00:00').getTime();

describe('formatDateTime', () => {
  it('shows the wall-clock time for timestamps from the same calendar day', () => {
    expect(formatDateTime('2026-03-05T08:09:10', NOW)).toBe('08:09:10');
    expect(formatDateTime('2026-03-05T20:00:00', NOW)).toBe('20:00:00');
  });

  it('zero-pads single-digit time parts', () => {
    expect(formatDateTime('2026-03-05T01:02:03', NOW)).toBe('01:02:03');
  });

  it('shows the calendar date for any earlier calendar day', () => {
    expect(formatDateTime('2026-03-04T19:59:59', NOW)).toBe('2026-03-04');
    expect(formatDateTime('2025-12-31T23:59:59', NOW)).toBe('2025-12-31');
  });

  it('shows the date across midnight even when less than 24h elapsed', () => {
    // Yesterday 23:59 is minutes old at 00:01, but the date avoids the
    // "same wall-clock as a fresh session" ambiguity.
    const justAfterMidnight = new Date('2026-03-05T00:01:00').getTime();
    expect(formatDateTime('2026-03-04T23:59:00', justAfterMidnight)).toBe(
      '2026-03-04',
    );
  });
});

describe('formatClockTime', () => {
  it('shows the bare wall-clock time for a tick on the current calendar day', () => {
    expect(
      formatClockTime(new Date('2026-03-05T00:16:48').getTime(), NOW),
    ).toBe('00:16:48');
    expect(
      formatClockTime(new Date('2026-03-05T23:59:59').getTime(), NOW),
    ).toBe('23:59:59');
  });

  it('prefixes a later calendar day so a post-midnight tick cannot read as an already-passed time', () => {
    // A tick at 00:16:48 tomorrow renders next to same-day rows that fire
    // later today; the date prefix restores the ordering the sort implies.
    expect(
      formatClockTime(new Date('2026-03-06T00:16:48').getTime(), NOW),
    ).toBe('2026-03-06 00:16:48');
    expect(
      formatClockTime(new Date('2026-03-07T09:00:00').getTime(), NOW),
    ).toBe('2026-03-07 09:00:00');
  });

  it('honors the caller-supplied now for the same-day comparison', () => {
    const laterNow = new Date('2026-03-06T12:00:00').getTime();
    // Same calendar day as laterNow → bare time, even though it is "future"
    // relative to NOW.
    expect(
      formatClockTime(new Date('2026-03-06T12:30:00').getTime(), laterNow),
    ).toBe('12:30:00');
    // NOW is two days earlier than the tick → date prefix.
    expect(
      formatClockTime(new Date('2026-03-06T12:30:00').getTime(), NOW),
    ).toBe('2026-03-06 12:30:00');
  });
});
