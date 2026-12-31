/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@opentui/core', () => ({
  RGBA: { defaultForeground: (snapshot: string) => ({ snapshot }) },
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));

import { computeModelDialogMaxItems } from './dialogs-model.js';
import {
  getBuiltInOpenTuiThemes,
  openTuiThemeFromInkTheme,
} from './theme-parity.js';
import { applyOpenTuiTheme, applyThemeMode, C } from './theme.js';
import { QwenLight } from '../themes/qwen-light.js';
import { QwenDark } from '../themes/qwen-dark.js';
import { NoColorTheme } from '../themes/no-color.js';
import { toHex } from '../themes/color-utils.js';

afterEach(() => applyThemeMode('dark'));

it.each([
  [12, false, 0, 7],
  [11, true, 0, 3],
  [17, false, 5, 7],
  [19, false, 5, 2],
])(
  'R2-2 mirrors compact model capacity at %i rows (descriptions=%s, errors=%i)',
  (rows, descriptions, errorRows, count) => {
    expect(
      computeModelDialogMaxItems(
        rows as number,
        descriptions as boolean,
        errorRows as number,
      ),
    ).toBe(count);
  },
);

it('R2-4 gives Qwen Light its own readable semantic text and surface colors', () => {
  expect(QwenLight.semanticColors.text).toMatchObject({
    link: '#6351D4',
    accent: '#6351D4',
    code: '#0E7490',
  });
  expect(QwenLight.semanticColors.background).toMatchObject({
    surface: '#EFEFF2',
    code: '#F4F4F6',
  });
  expect(QwenLight.semanticColors.border).toEqual({
    default: '#D4D4D8',
    focused: '#6351D4',
  });
});

it.each([
  [QwenDark, '#242428', '#18181C', '#3A3A3F', '#8B7CF6'],
  [QwenLight, '#EFEFF2', '#F4F4F6', '#D4D4D8', '#6351D4'],
] as const)(
  'pins %s surface, code and both border tokens',
  (theme, surface, code, border, focused) => {
    expect(theme.semanticColors.background).toMatchObject({ surface, code });
    expect(theme.semanticColors.border).toEqual({ default: border, focused });
  },
);

it.each([...getBuiltInOpenTuiThemes(), openTuiThemeFromInkTheme(NoColorTheme)])(
  'applies $name with its actual optional surface and gradient',
  (definition) => {
    expect(() => applyOpenTuiTheme(definition)).not.toThrow();
    expect(C.surface).toBe(
      definition.palette.surface
        ? toHex(definition.palette.surface)
        : undefined,
    );
  },
);
