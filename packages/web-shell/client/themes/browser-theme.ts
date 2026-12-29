/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellTheme } from '../themeContext';
import {
  accents,
  fonts,
  isColor,
  palette,
  presetIds,
  presets,
  readable,
  resolvePreset,
  type Appearance,
  type ThemeEdits,
} from './presets';

export type ModeChoice = WebShellTheme | 'system' | undefined;
export const MODE_KEY = 'qwen-code-web-shell-theme';
export const APPEARANCE_KEY = 'qwen-code-web-shell-presets';
export const SYSTEM_DARK = '(prefers-color-scheme: dark)';

export function readMode(): ModeChoice {
  const param = new URLSearchParams(window.location.search).get('theme');
  if (param === 'light' || param === 'dark') return param;
  try {
    const value = window.localStorage.getItem(MODE_KEY);
    if (value === 'light' || value === 'dark' || value === 'system')
      return value;
  } catch {
    // Storage may be unavailable in private windows.
  }
  return undefined;
}

export function resolveMode(choice: ModeChoice) {
  if (choice === 'light' || choice === 'dark') return choice;
  return window.matchMedia?.(SYSTEM_DARK).matches === false ? 'light' : 'dark';
}

export function readAppearance(): Appearance {
  try {
    const raw = JSON.parse(window.localStorage.getItem(APPEARANCE_KEY) ?? '{}');
    const overrides: Appearance['overrides'] = {};
    for (const id of presetIds) {
      const entry = raw?.overrides?.[id];
      if (!entry) continue;
      const edits: ThemeEdits = {};
      if (
        typeof entry.accent === 'string' &&
        Object.hasOwn(accents, entry.accent)
      )
        edits.accent = entry.accent;
      if (typeof entry.font === 'string' && Object.hasOwn(fonts, entry.font))
        edits.font = entry.font;
      const preset = presets[id];
      const bg = isColor(entry.background)
        ? entry.background
        : preset.background;
      const fg = isColor(entry.foreground)
        ? entry.foreground
        : preset.foreground;
      if (readable(preset.mode, bg, fg)) {
        if (bg !== preset.background) edits.background = bg;
        if (fg !== preset.foreground) edits.foreground = fg;
      }
      if (Object.keys(edits).length) overrides[id] = edits;
    }
    return {
      light: resolvePreset('light', raw?.light),
      dark: resolvePreset('dark', raw?.dark),
      overrides,
      ...(raw?.showMobileBrandName === false && { showMobileBrandName: false }),
    };
  } catch {
    return {};
  }
}

export function paintDocument(
  mode: WebShellTheme,
  appearance: Appearance,
  careMode: boolean,
) {
  const id = resolvePreset(mode, appearance[mode]);
  const { background, foreground } = careMode
    ? mode === 'light'
      ? { background: '#ffffff', foreground: '#000000' }
      : { background: '#050507', foreground: '#ffffff' }
    : palette(id, appearance.overrides?.[id]);
  const root = document.documentElement;
  root.classList.toggle('theme-light', mode === 'light');
  root.classList.toggle('theme-dark', mode === 'dark');
  root.classList.toggle('dark', mode === 'dark');
  root.style.setProperty('--web-shell-canvas', background);
  root.style.setProperty('--web-shell-text', foreground);
  root.style.backgroundColor = background;
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute('content', background);
}
