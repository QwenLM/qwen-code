/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { themeManager } from '../themes/theme-manager.js';
import { QwenLight } from '../themes/qwen-light.js';
import { getEffectiveTerminalBackground } from './theme-background.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('native terminal background', () => {
  it.each([
    ['dark', '#000000'],
    ['light', '#ffffff'],
  ] as const)(
    'returns a representative color for %s terminals',
    (terminal, expected) => {
      vi.spyOn(themeManager, 'getTerminalBackgroundType').mockReturnValue(
        terminal,
      );
      expect(getEffectiveTerminalBackground()).toBe(expected);
    },
  );

  it('uses the native background even when the active theme differs', () => {
    vi.spyOn(themeManager, 'getTerminalBackgroundType').mockReturnValue('dark');
    vi.spyOn(themeManager, 'getActiveTheme').mockReturnValue(QwenLight);
    expect(getEffectiveTerminalBackground()).toBe('#000000');
  });
});
