/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { theme } from '../semantic-colors.js';
import { themeManager } from '../themes/theme-manager.js';

const DARK_SURFACE_FALLBACK = '#242428';
const LIGHT_SURFACE_FALLBACK = '#EFEFF2';

/**
 * Resolves a subtle neutral surface tint for interactive hover / active row
 * highlights even when `theme.background.surface` is unset (for example,
 * built-in themes without an explicit surface token or terminals where OSC 11
 * background probing times out and `onNativeBackground` clears `surface`).
 */
export function getInteractiveSurfaceBg(): string | undefined {
  if (theme.background?.surface) {
    return theme.background.surface;
  }
  const activeTheme = themeManager.getActiveTheme();
  if (activeTheme.name === 'NoColor') {
    return undefined;
  }
  const mode =
    themeManager.getDetectedTerminalBackground() ??
    themeManager.getTerminalBackgroundType();
  return mode === 'light' ? LIGHT_SURFACE_FALLBACK : DARK_SURFACE_FALLBACK;
}

/**
 * Resolves the UserMessage highlight bar background.
 *
 * Uses `theme.background.surface` whenever present. When OSC 11 terminal
 * background detection is unavailable (`getDetectedTerminalBackground()` is
 * `undefined`, e.g. Warp, Terminal.app, or tmux without passthrough), keeps
 * the dark user-message bar when both the active theme and the OS/fallback
 * terminal appearance are dark, while keeping light or mismatched themes on
 * native terminal background so bright light bars never flash on dark screens.
 */
export function getUserMessageSurfaceBg(): string | undefined {
  if (theme.background?.surface) {
    return theme.background.surface;
  }
  const activeTheme = themeManager.getActiveTheme();
  if (activeTheme.name === 'NoColor') {
    return undefined;
  }
  if (
    activeTheme.type === 'dark' &&
    themeManager.getDetectedTerminalBackground() === undefined &&
    themeManager.getTerminalBackgroundType() === 'dark'
  ) {
    return DARK_SURFACE_FALLBACK;
  }
  return undefined;
}
