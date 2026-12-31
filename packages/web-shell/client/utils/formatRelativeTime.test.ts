import { describe, expect, it } from 'vitest';
import { formatRelativeTime, relativeTimeLabels } from './formatRelativeTime';

describe('relativeTimeLabels', () => {
  const now = Date.parse('2026-12-13T12:00:00Z');
  const t = (key: string) => key;

  it.each([
    [0, 'time.justNow', undefined],
    [1, 'time.minutesAgo', '1m'],
    [59, 'time.minutesAgo', '59m'],
    [60, 'time.hoursAgo', '1h'],
    [1439, 'time.hoursAgo', '23h'],
    [1440, 'time.daysAgo', '1d'],
    [10079, 'time.daysAgo', '6d'],
  ] as const)(
    'formats %i minutes without changing the default label',
    (minutes, full, short) => {
      const iso = new Date(now - minutes * 60_000).toISOString();
      expect(relativeTimeLabels(iso, t, now)).toEqual({ full, short });
      expect(formatRelativeTime(iso, t, now)).toBe(full);
    },
  );

  it('does not abbreviate dates or invalid timestamps', () => {
    const date = new Date(now - 7 * 86_400_000);
    expect(relativeTimeLabels(date.toISOString(), t, now)).toEqual({
      full: date.toLocaleDateString(),
    });
    expect(relativeTimeLabels('invalid', t, now)).toEqual({ full: '' });
  });
});
