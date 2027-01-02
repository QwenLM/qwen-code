/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  nextEnabledSlashSelectionIndex,
  nextSlashSelectionIndex,
  preferredSlashSelectionIndex,
} from './slash-command-action';

describe('slash command selection', () => {
  it('wraps the next selection around the menu', () => {
    expect(nextSlashSelectionIndex(0, 3, 'down')).toBe(1);
    expect(nextSlashSelectionIndex(2, 3, 'down')).toBe(0);
    expect(nextSlashSelectionIndex(0, 3, 'up')).toBe(2);
    expect(nextSlashSelectionIndex(0, 0, 'down')).toBeNull();
  });

  it('steps over a non-selectable status row', () => {
    const items = [
      { id: 'alpha' },
      { id: 'beta' },
      { id: 'managed-status', disabled: true },
    ];
    expect(nextEnabledSlashSelectionIndex(items, 1, 'down')).toBe(0);
    expect(nextEnabledSlashSelectionIndex(items, 0, 'up')).toBe(1);
    expect(
      nextEnabledSlashSelectionIndex(
        [{ id: 'managed-status', disabled: true }],
        0,
        'down',
      ),
    ).toBeNull();
  });

  it('keeps the highlighted id across a rebuilt list', () => {
    const next = [{ id: 'alpha' }, { id: 'beta' }, { id: 'docs-east' }];
    expect(preferredSlashSelectionIndex(next, 'beta')).toBe(1);
    expect(preferredSlashSelectionIndex(next, 'docs-east')).toBe(2);
    expect(preferredSlashSelectionIndex(next, 'docs-west')).toBe(-1);
    expect(preferredSlashSelectionIndex(next, undefined)).toBeUndefined();
  });
});
