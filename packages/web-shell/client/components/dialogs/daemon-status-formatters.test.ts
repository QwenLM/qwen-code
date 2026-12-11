import { describe, expect, it } from 'vitest';
import {
  formatBytes,
  formatCount,
  formatDurationMs,
  formatPercentValue,
  formatUptime,
} from './daemon-status-formatters';

describe('daemon-status-formatters', () => {
  it('clamps negative durations to 0ms for clock-skew safety', () => {
    expect(formatDurationMs(-500)).toBe('0ms');
    expect(formatDurationMs(0)).toBe('0ms');
    expect(formatDurationMs(1500)).toBe('1.5s');
    expect(formatDurationMs(65_000)).toBe('1m 5s');
  });

  it('formats 0-100 percentage values without rescaling ratios', () => {
    expect(formatPercentValue(0)).toBe('0%');
    expect(formatPercentValue(58)).toBe('58.0%');
    expect(formatPercentValue(100)).toBe('100%');
    expect(formatPercentValue(0.58)).toBe('0.6%');
  });

  it('adapts byte units below 1 MB and compacts counts above 10k', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(2 * 1024 * 1024)).toBe('2.0 MB');
    expect(formatCount(12_340)).toBe('12.3k');
    expect(formatUptime(90_061_000)).toBe('1d 1h 1m');
  });
});
