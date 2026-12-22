/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { indexSessionPrs, unmatchedSessionPrs } from './session-pr-merge.js';

const a = {
  number: 42,
  url: 'https://github.com/org/a/pull/42',
  state: 'open',
} as const;
const b = { number: 42, url: 'https://github.com/org/b/pull/42' };
const c = { number: 42, url: 'https://github.com/org/c/pull/42' };
const updatedA = {
  number: 42,
  url: 'https://github.com/ORG/A/pull/42/?v=2',
  state: 'merged',
} as const;

describe('indexSessionPrs', () => {
  it('keeps the last canonical duplicate in its original position', () => {
    const other = { number: 43, url: 'https://github.com/org/a/pull/43' };
    const index = indexSessionPrs([a, other, updatedA]);

    expect([...index.byKey.values()]).toEqual([updatedA, other]);
    expect(index.soleByNumber.get(42)).toEqual(updatedA);
  });

  it('marks a number ambiguous only across distinct canonical URLs', () => {
    expect(indexSessionPrs().soleByNumber.has(42)).toBe(false);
    expect(indexSessionPrs([a]).soleByNumber.get(42)).toEqual(a);
    expect(indexSessionPrs([a, b]).soleByNumber.get(42)).toBeNull();
  });
});

describe('unmatchedSessionPrs', () => {
  it.each([
    { candidates: [a, b], preferred: [], expected: [a, b] },
    { candidates: [a, b], preferred: [updatedA], expected: [b] },
    { candidates: [a], preferred: [b], expected: [] },
    { candidates: [c], preferred: [a, b], expected: [c] },
  ])(
    'filters $candidates against $preferred',
    ({ candidates, preferred, expected }) => {
      expect(
        unmatchedSessionPrs(
          indexSessionPrs(candidates),
          indexSessionPrs(preferred),
        ),
      ).toEqual(expected);
    },
  );
});
