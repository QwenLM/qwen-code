/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  moveOrderKey,
  normalizeOrderKeys,
  reorderOrderKeys,
} from './workspace-order-utils';

describe('workspace-order-utils', () => {
  it('deduplicates keys and drops empty entries', () => {
    expect(normalizeOrderKeys(['a', '', 'b', 'a', 'c'])).toEqual([
      'a',
      'b',
      'c',
    ]);
  });

  it('reorders visible keys while preserving unseen paginated keys', () => {
    expect(
      reorderOrderKeys(
        ['a', 'b', 'c'],
        ['a', 'b', 'c', 'page2'],
        'c',
        'a',
        false,
      ),
    ).toEqual(['c', 'a', 'b', 'page2']);
    expect(
      reorderOrderKeys(
        ['a', 'b', 'c'],
        ['a', 'b', 'c', 'page2'],
        'a',
        'b',
        true,
      ),
    ).toEqual(['b', 'a', 'c', 'page2']);
    expect(
      reorderOrderKeys(['a', 'b'], ['a', 'b'], 'a', 'b', false),
    ).toBeNull();
    expect(reorderOrderKeys(['a', 'b'], ['a', 'b'], 'a', 'a', true)).toBeNull();
  });

  it('moves visible keys by one step and preserves unseen keys', () => {
    expect(
      moveOrderKey(['a', 'b'], ['hidden', 'a', 'page2', 'b'], 'b', -1),
    ).toEqual(['hidden', 'b', 'page2', 'a']);
    expect(
      moveOrderKey(['a', 'b', 'c'], ['a', 'b', 'c', 'hidden'], 'b', -1),
    ).toEqual(['b', 'a', 'c', 'hidden']);
    expect(
      moveOrderKey(['a', 'b', 'c'], ['a', 'b', 'c', 'hidden'], 'b', 1),
    ).toEqual(['a', 'c', 'b', 'hidden']);
    expect(moveOrderKey(['a', 'b'], ['a', 'b'], 'a', -1)).toBeNull();
    expect(moveOrderKey(['a', 'b'], ['a', 'b'], 'b', 1)).toBeNull();
  });

  it('keeps an unloaded key at its saved index between reordered neighbors', () => {
    // "In place" means the saved index, so the hidden key keeps slot 1 even
    // though its visible neighbors swap around it.
    expect(moveOrderKey(['a', 'b'], ['a', 'H', 'b'], 'b', -1)).toEqual([
      'b',
      'H',
      'a',
    ]);
  });
});
