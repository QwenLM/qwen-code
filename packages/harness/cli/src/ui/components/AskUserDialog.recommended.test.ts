/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { formatRecommendedLabel } from './AskUserDialog.js';

describe('AskUserDialog recommended label', () => {
  it('leaves labels untouched unless recommended is strictly true', () => {
    expect(formatRecommendedLabel('SQLite')).toBe('SQLite');
    expect(formatRecommendedLabel('SQLite', false)).toBe('SQLite');
    expect(formatRecommendedLabel('SQLite (Recommended)', false)).toBe(
      'SQLite (Recommended)',
    );
    expect(
      formatRecommendedLabel('SQLite', 'yes' as unknown as boolean),
    ).toBe('SQLite');
  });

  it('appends one marker to a clean label', () => {
    expect(formatRecommendedLabel('PostgreSQL', true)).toBe(
      'PostgreSQL (Recommended)',
    );
  });

  it.each([
    ['MySQL (Recommended)', 'MySQL (Recommended)'],
    ['MySQL (Recommended) ', 'MySQL (Recommended)'],
    ['MySQL (Recommended).', 'MySQL (Recommended)'],
    ['MySQL (Recommended)!', 'MySQL (Recommended)'],
    ['MySQL (Recommended)，', 'MySQL (Recommended)'],
    ['MySQL (Recommended) (推荐)', 'MySQL (Recommended)'],
    ['MySQL（推荐）。', 'MySQL (Recommended)'],
    ['(Recommended)', '(Recommended)'],
    ['（推荐）', '(Recommended)'],
  ])('dedupes the legacy marker %s', (label, expected) => {
    expect(formatRecommendedLabel(label, true)).toBe(expected);
  });

  it('does not strip a negated or mid-label marker', () => {
    expect(formatRecommendedLabel('Nicht empfohlen', true)).toBe(
      'Nicht empfohlen (Recommended)',
    );
    expect(formatRecommendedLabel('Use (Recommended) mode', true)).toBe(
      'Use (Recommended) mode (Recommended)',
    );
  });

  it('stays linear on long labels with many legacy markers', () => {
    const label = `A${' (Recommended)'.repeat(3000)}`;
    const started = performance.now();
    const out = formatRecommendedLabel(label, true);
    const elapsed = performance.now() - started;
    expect(out.endsWith('(Recommended)')).toBe(true);
    expect(elapsed).toBeLessThan(500);
  });
});
