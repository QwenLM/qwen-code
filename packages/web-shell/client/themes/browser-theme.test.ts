/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { afterEach, expect, it, vi } from 'vitest';
import {
  APPEARANCE_KEY,
  MODE_KEY,
  readAppearance,
  readMode,
  resolveMode,
} from './browser-theme';
import { editStyle, palette, resolvePreset } from './presets';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  history.replaceState(null, '', '/');
});

it('follows the browser by default and respects explicit links without replacing the saved mode', () => {
  expect(readMode()).toBeUndefined();
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  expect(resolveMode(readMode())).toBe('light');
  localStorage.setItem(MODE_KEY, 'system');
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  expect(resolveMode(readMode())).toBe('dark');
  history.replaceState(null, '', '/?theme=light');
  expect(readMode()).toBe('light');
  expect(localStorage.getItem(MODE_KEY)).toBe('system');
  history.replaceState(null, '', '/?theme=invalid');
  localStorage.setItem(MODE_KEY, 'light');
  expect(readMode()).toBe('light');
});

it('only hides the mobile brand name for an explicit opt-out', () => {
  expect(readAppearance().showMobileBrandName).not.toBe(false);
  localStorage.setItem(APPEARANCE_KEY, '{"showMobileBrandName":"false"}');
  expect(readAppearance().showMobileBrandName).not.toBe(false);
  localStorage.setItem(APPEARANCE_KEY, '{"showMobileBrandName":false}');
  expect(readAppearance().showMobileBrandName).toBe(false);
});

it('ignores corrupt and inaccessible storage without writing on read', () => {
  localStorage.setItem(APPEARANCE_KEY, '{');
  localStorage.setItem(MODE_KEY, 'missing');
  expect(readAppearance()).toEqual({});
  expect(readMode()).toBeUndefined();
  expect(localStorage.getItem(APPEARANCE_KEY)).toBe('{');
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
    throw new Error('Storage blocked');
  });
  expect(readAppearance()).toEqual({});
  expect(readMode()).toBeUndefined();
});

it('discards wrong-mode IDs and unreadable or unknown edits independently', () => {
  localStorage.setItem(
    APPEARANCE_KEY,
    JSON.stringify({
      light: 'ink-dark',
      dark: 'ink-dark',
      overrides: {
        'ink-dark': {
          background: '#FFFFFF',
          foreground: '#fafafa',
          font: 'mono',
          accent: '__proto__',
        },
        'graphite-light': {
          foreground: 'url(file)',
          background: '#fffddd',
          accent: 'violet',
          font: 'hidden',
        },
        unknown: { accent: 'blue' },
      },
    }),
  );
  expect(readAppearance()).toEqual({
    light: 'graphite-light',
    dark: 'ink-dark',
    overrides: {
      'ink-dark': { font: 'mono' },
      'graphite-light': { background: '#fffddd', accent: 'violet' },
    },
  });
  expect(resolvePreset('dark', 'unknown')).toBe('qwen-dark');
});

it('keeps the selected colors intact while care mode supplies its own colors', () => {
  const edits = {
    background: '#fffddd',
    foreground: '#131313',
    accent: 'violet',
  } as const;
  expect(editStyle('classic-light', edits, true)).toEqual({
    colorScheme: 'light',
  });
  expect(palette('classic-light', edits)).toEqual({
    background: '#fffddd',
    foreground: '#131313',
    accent: '#7247c8',
  });
});
