/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  formatChannelRecommendedLabel,
  stripTrailingRecommendedMarkers,
} from './recommended-label.js';

describe('stripTrailingRecommendedMarkers', () => {
  it.each([
    ['PostgreSQL', 'PostgreSQL'],
    ['PostgreSQL (Recommended)', 'PostgreSQL'],
    ['PostgreSQL (Recommended) ', 'PostgreSQL'],
    ['PostgreSQL (Recommended).', 'PostgreSQL'],
    ['PostgreSQL (Recommended)!', 'PostgreSQL'],
    ['PostgreSQL (Recommended)，', 'PostgreSQL'],
    ['PostgreSQL（推荐）。', 'PostgreSQL'],
    ['PostgreSQL (Recommended) (推荐)', 'PostgreSQL'],
    ['PostgreSQL (おすすめ)', 'PostgreSQL'],
    ['(Recommended)', ''],
    ['PostgreSQL [Recommended]', 'PostgreSQL [Recommended]'],
    ['Use (Recommended) mode', 'Use (Recommended) mode'],
    ['Nicht empfohlen', 'Nicht empfohlen'],
    ['非推奨', '非推奨'],
  ])('strips %s', (label, expected) => {
    expect(stripTrailingRecommendedMarkers(label)).toBe(expected);
  });

  it('caps repeated legacy markers at 8 and stays linear on long non-matching labels', () => {
    const repeated = `A${' (Recommended)'.repeat(3000)}`;
    const started = performance.now();
    expect(stripTrailingRecommendedMarkers(repeated)).toBe(
      `A${' (Recommended)'.repeat(2992)}`,
    );
    expect(performance.now() - started).toBeLessThan(500);

    const nonMatching = `A${' ('.repeat(20000)}`;
    const nonMatchingStart = performance.now();
    expect(stripTrailingRecommendedMarkers(nonMatching)).toBe(nonMatching);
    expect(performance.now() - nonMatchingStart).toBeLessThan(500);
  });
});

describe('formatChannelRecommendedLabel', () => {
  it('leaves labels untouched unless recommended is strictly true', () => {
    expect(formatChannelRecommendedLabel('SQLite', false, '（推荐）', '')).toBe(
      'SQLite',
    );
    expect(
      formatChannelRecommendedLabel('SQLite', undefined, '（推荐）', ''),
    ).toBe('SQLite');
    expect(
      formatChannelRecommendedLabel(
        'SQLite',
        'yes' as unknown as boolean,
        '（推荐）',
        '',
      ),
    ).toBe('SQLite');
  });

  it('renders each channel marker with its own separator', () => {
    expect(
      formatChannelRecommendedLabel(
        'MySQL (Recommended)!',
        true,
        '（推荐）',
        '',
      ),
    ).toBe('MySQL（推荐）');
    expect(
      formatChannelRecommendedLabel(
        'us-east (Recommended)，',
        true,
        '(Recommended)',
        ' ',
      ),
    ).toBe('us-east (Recommended)');
  });

  it('keeps a marker for a marker-only label', () => {
    expect(
      formatChannelRecommendedLabel('(Recommended)', true, '（推荐）', ''),
    ).toBe('（推荐）');
    expect(
      formatChannelRecommendedLabel('（推荐）', true, '(Recommended)', ' '),
    ).toBe('(Recommended)');
  });
});
