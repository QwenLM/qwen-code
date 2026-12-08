/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi, afterEach, beforeEach } from 'vitest';
import { act } from 'react';
import { cleanup, renderWithProviders } from '../../test-utils/render.js';
import { waitFor } from '../../test-utils/async.js';
import { AskUserDialog, formatRecommendedLabel } from './AskUserDialog.js';
import type { Question } from '@qwen-code/core';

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

describe('AskUserDialog ReviewView recommended badge (mounted)', () => {
  let mockTime: number;
  beforeEach(() => {
    mockTime = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => (mockTime += 50));
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  const writeKey = (stdin: { write: (data: string) => void }, key: string) => {
    act(() => {
      stdin.write(key);
    });
  };

  it('shows the recommended badge on the Review tab for a selected recommended option', async () => {
    const questions: Question[] = [
      {
        question: 'Pick a database?',
        header: 'DB',
        options: [
          {
            label: 'PostgreSQL',
            description: 'Relational',
            recommended: true,
          },
          { label: 'SQLite', description: 'Embedded' },
        ],
        multiSelect: false,
      },
      {
        question: 'Pick a cache?',
        header: 'Cache',
        options: [
          { label: 'Redis', description: 'In-memory' },
          { label: 'Memcached', description: 'Simple' },
        ],
        multiSelect: false,
      },
    ];
    const onSubmit = vi.fn();
    const result = await renderWithProviders(
      <AskUserDialog
        questions={questions}
        onSubmit={onSubmit}
        onCancel={vi.fn()}
        width={100}
      />,
      { width: 100 },
    );
    await result.waitUntilReady();

    // Q1: select first option (PostgreSQL, recommended) → advances to Q2
    writeKey(result.stdin, '\r');
    await result.waitUntilReady();
    // Q2: select first option (Redis) → advances to Review tab
    writeKey(result.stdin, '\r');
    await result.waitUntilReady();

    const frame = result.lastFrame() ?? '';
    expect(frame).toContain('Review your answers:');
    // The recommended option must show the badge in the review row
    expect(frame).toContain('PostgreSQL (Recommended)');
    // Non-recommended option must NOT show a badge
    expect(frame).toContain('Redis');
    expect(frame).not.toContain('Redis (Recommended)');

    // Submit and verify raw labels are preserved
    writeKey(result.stdin, '\r');
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({
        'Pick a database?': 'PostgreSQL',
        'Pick a cache?': 'Redis',
      }),
    );
  });

  it('does not show a badge for a non-recommended selected option', async () => {
    const questions: Question[] = [
      {
        question: 'Pick a database?',
        header: 'DB',
        options: [
          {
            label: 'PostgreSQL',
            description: 'Relational',
            recommended: true,
          },
          { label: 'SQLite', description: 'Embedded' },
        ],
        multiSelect: false,
      },
      {
        question: 'Pick a cache?',
        header: 'Cache',
        options: [
          { label: 'Redis', description: 'In-memory' },
          { label: 'Memcached', description: 'Simple' },
        ],
        multiSelect: false,
      },
    ];
    const onSubmit = vi.fn();
    const result = await renderWithProviders(
      <AskUserDialog
        questions={questions}
        onSubmit={onSubmit}
        onCancel={vi.fn()}
        width={100}
      />,
      { width: 100 },
    );
    await result.waitUntilReady();

    // Q1: move down to SQLite (non-recommended) then select
    writeKey(result.stdin, '\x1b[B');
    await result.waitUntilReady();
    writeKey(result.stdin, '\r');
    await result.waitUntilReady();
    // Q2: select Redis
    writeKey(result.stdin, '\r');
    await result.waitUntilReady();

    const frame = result.lastFrame() ?? '';
    expect(frame).toContain('Review your answers:');
    expect(frame).toContain('SQLite');
    expect(frame).not.toContain('SQLite (Recommended)');
    expect(frame).not.toContain('PostgreSQL (Recommended)');
  });
});
