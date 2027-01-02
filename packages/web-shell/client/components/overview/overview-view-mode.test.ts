// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OVERVIEW_VIEW_MODE_STORAGE_KEY,
  readOverviewViewMode,
  writeOverviewViewMode,
} from './overview-view-mode';

describe('overview view mode preference', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it('defaults to list and round-trips cards', () => {
    expect(readOverviewViewMode()).toBe('list');
    writeOverviewViewMode('cards');
    expect(window.localStorage.getItem(OVERVIEW_VIEW_MODE_STORAGE_KEY)).toBe(
      'cards',
    );
    expect(readOverviewViewMode()).toBe('cards');
    writeOverviewViewMode('list');
    expect(readOverviewViewMode()).toBe('list');
  });

  it('falls back to list for unknown stored values', () => {
    window.localStorage.setItem(OVERVIEW_VIEW_MODE_STORAGE_KEY, 'bogus');
    expect(readOverviewViewMode()).toBe('list');
  });

  it('falls back safely when localStorage access throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage denied');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage quota');
    });
    expect(readOverviewViewMode()).toBe('list');
    expect(() => writeOverviewViewMode('cards')).not.toThrow();
  });
});
