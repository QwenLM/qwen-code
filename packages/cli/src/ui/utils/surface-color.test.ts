/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { themeManager } from '../themes/theme-manager.js';
import * as detection from '../themes/detect-terminal-theme.js';
import {
  getInteractiveSurfaceBg,
  getUserMessageSurfaceBg,
} from './surface-color.js';

const originalTheme = themeManager.getActiveTheme().name;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  themeManager.setActiveTheme(originalTheme);
});

describe('surface-color helpers', () => {
  it('returns dark surface for UserMessage and hover on Qwen Dark when OSC 11 times out on dark macOS/fallback', async () => {
    themeManager.setActiveTheme('Qwen Dark');
    vi.spyOn(detection, 'detectTerminalThemeAsync').mockResolvedValue(
      undefined,
    );
    vi.spyOn(detection, 'detectTerminalTheme').mockReturnValue('dark');
    await themeManager.initializeTerminalTheme('Qwen Dark');

    expect(themeManager.getSemanticColors().background.surface).toBeUndefined();
    expect(getUserMessageSurfaceBg()).toBe('#242428');
    expect(getInteractiveSurfaceBg()).toBe('#242428');
  });

  it('keeps UserMessage native for Qwen Light when OSC 11 is undefined or dark', async () => {
    themeManager.setActiveTheme('Qwen Light');
    vi.spyOn(detection, 'detectTerminalThemeAsync').mockResolvedValue(
      undefined,
    );
    await themeManager.initializeTerminalTheme('Qwen Light');
    expect(getUserMessageSurfaceBg()).toBeUndefined();

    vi.spyOn(detection, 'detectTerminalThemeAsync').mockResolvedValue('dark');
    await themeManager.initializeTerminalTheme('Qwen Light');
    expect(getUserMessageSurfaceBg()).toBeUndefined();
    // Interactive hover adapts to the detected dark terminal instead of flashing light.
    expect(getInteractiveSurfaceBg()).toBe('#242428');
  });

  it('returns undefined for both helpers under NO_COLOR', () => {
    vi.stubEnv('NO_COLOR', '1');
    expect(getUserMessageSurfaceBg()).toBeUndefined();
    expect(getInteractiveSurfaceBg()).toBeUndefined();
  });
});
