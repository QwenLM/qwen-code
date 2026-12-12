import { describe, expect, it } from 'vitest';
import { formatRelativeTime } from './formatRelativeTime';

// Minimal translate stub: the key alone is enough to tell the branches apart.
const t = ((key: string, options?: { count?: number }) =>
  options?.count === undefined ? key : `${key}:${options.count}`) as never;

const DAY = 24 * 60 * 60 * 1000;

describe('formatRelativeTime', () => {
  it('renders a date older than a week as ISO, never as a system-locale date', () => {
    // toLocaleDateString() renders the same day as 10/12/2026 in Italy and
    // 12/10/2026 in the US; ISO cannot be misread.
    const older = new Date(Date.now() - 10 * DAY).toISOString();
    expect(formatRelativeTime(older, t)).toBe(older.slice(0, 10));
  });

  it('keeps the relative forms inside a week', () => {
    expect(
      formatRelativeTime(new Date(Date.now() - 30 * 1000).toISOString(), t),
    ).toBe('time.justNow');
    expect(
      formatRelativeTime(new Date(Date.now() - 5 * 60 * 1000).toISOString(), t),
    ).toBe('time.minutesAgo:5');
    expect(
      formatRelativeTime(
        new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
        t,
      ),
    ).toBe('time.hoursAgo:3');
    expect(
      formatRelativeTime(new Date(Date.now() - 2 * DAY).toISOString(), t),
    ).toBe('time.daysAgo:2');
  });

  it('renders nothing for an unparseable timestamp', () => {
    expect(formatRelativeTime('not-a-date', t)).toBe('');
  });
});
