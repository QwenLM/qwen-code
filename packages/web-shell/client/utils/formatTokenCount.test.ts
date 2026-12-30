import { describe, expect, it } from 'vitest';
import {
  cacheReadPercent,
  clampCacheReadRate,
  formatCacheReadRate,
  formatContextTokens,
} from './formatTokenCount';

describe('formatContextTokens', () => {
  it('renders k/M units with one decimal', () => {
    expect(formatContextTokens(512)).toBe('512');
    expect(formatContextTokens(47_851)).toBe('47.9k');
    expect(formatContextTokens(999_949)).toBe('999.9k');
    expect(formatContextTokens(999_950)).toBe('1.0M');
    expect(formatContextTokens(1_000_000)).toBe('1.0M');
    expect(formatContextTokens(1_234_567)).toBe('1.2M');
  });
});

describe('cache read rate formatting', () => {
  it('clamps both bounds and rounds to an integer percent', () => {
    expect([-0.2, 0, 0.5, 1.5].map(clampCacheReadRate)).toEqual([0, 0, 0.5, 1]);
    expect([-0.2, 0, 0.964, 0.967, 1, 1.5].map(cacheReadPercent)).toEqual([
      0, 0, 96, 97, 100, 100,
    ]);
  });

  it('formats missing rates as a dash and clamps present values', () => {
    expect([null, undefined].map(formatCacheReadRate)).toEqual(['—', '—']);
    expect(formatCacheReadRate(0)).toBe('0%');
    expect(formatCacheReadRate(0.96)).toBe('96%');
    expect(formatCacheReadRate(1.5)).toBe('100%');
    expect(formatCacheReadRate(-0.1)).toBe('0%');
  });
});
