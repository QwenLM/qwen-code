/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Verifies every built-in ink theme maps onto OpenTUI: the 15 selectable
 * themes plus the NoColor theme (the 16th, activated via NO_COLOR), palette
 * values taken from the same semantic tokens the ink UI renders with, and
 * syntax styles taken from each theme's resolved hljs color map.
 */

import { describe, it, expect, vi } from 'vitest';

vi.mock('@opentui/core', () => ({
  SyntaxStyle: {
    fromStyles: (styles: Record<string, unknown>) => ({ styles }),
  },
}));

import {
  createSyntaxStyle,
  getActiveOpenTuiTheme,
  getBuiltInOpenTuiThemes,
  getOpenTuiTheme,
  HLJS_TO_SYNTAX_TOKEN,
} from './theme-parity.js';
import { themeManager } from '../themes/theme-manager.js';
import * as detection from '../themes/detect-terminal-theme.js';
import { QwenDark } from '../themes/qwen-dark.js';

const PALETTE_KEYS = [
  'text',
  'dim',
  'accent',
  'green',
  'red',
  'yellow',
  'purple',
  'hover',
] as const;

describe('getBuiltInOpenTuiThemes', () => {
  it('maps all 15 selectable ink themes', () => {
    const builtIns = getBuiltInOpenTuiThemes();
    const expected = themeManager
      .getAvailableThemes()
      .filter((theme) => !theme.isCustom);
    expect(builtIns).toHaveLength(expected.length);
    expect(builtIns.map((theme) => theme.name)).toEqual(
      expected.map((theme) => theme.name),
    );
  });

  it('produces a full palette and syntax map for every built-in theme', () => {
    for (const definition of getBuiltInOpenTuiThemes()) {
      for (const key of PALETTE_KEYS) {
        expect(
          typeof definition.palette[key],
          `${definition.name}.${key}`,
        ).toBe('string');
      }
      expect(definition.syntaxStyles['emphasis']).toMatchObject({
        italic: true,
      });
      expect(definition.syntaxStyles['strong']).toMatchObject({ bold: true });
      expect(definition.type).toMatch(/^(dark|light|ansi)$/);
    }
  });

  it('includes the Qwen pair and the ANSI themes', () => {
    const names = getBuiltInOpenTuiThemes().map((theme) => theme.name);
    for (const expected of [
      'Qwen Dark',
      'Qwen Light',
      'Dracula',
      'ANSI',
      'ANSI Light',
      'GitHub Light',
    ]) {
      expect(names).toContain(expected);
    }
  });
});

describe('palette parity (semantic tokens → opentui palette)', () => {
  it.each([
    ['Qwen Dark', '#71717A'],
    ['Qwen Light', '#71717A'],
  ])(
    'PR17541 R1-15 keeps %s symbols on its own readable dim palette',
    (name, color) => {
      expect(getOpenTuiTheme(name)!.palette.symbol).toBe(color);
    },
  );

  it('maps Qwen Dark through its semantic tokens with the hljs default text', () => {
    const definition = getOpenTuiTheme('Qwen Dark');
    expect(definition).toBeDefined();
    expect(definition!.palette.text).toBe('#E8E8EA');
    expect(definition!.palette.secondary).toBe('#A0A0A6');
    expect(definition!.palette.dim).toBe('#71717A');
    expect(definition!.palette.accent).toBe('#9E86D8');
    expect(definition!.palette.green).toBe('#5FA870');
    expect(definition!.palette.red).toBe('#CF6670');
    expect(definition!.palette.yellow).toBe('#C9A24B');
    expect(definition!.palette.purple).toBe('#9E86D8');
    expect(definition!.palette.hover).toBe('#242428');
    expect(definition!.palette.surface).toBe('#242428');
  });

  it('maps Dracula from its own color set', () => {
    const definition = getOpenTuiTheme('Dracula');
    expect(definition!.palette).toEqual({
      text: '#a3afb7',
      secondary: '#6272a4',
      dim: '#6272a4',
      accent: '#ff79c6',
      green: '#50fa7b',
      red: '#ff5555',
      yellow: '#fff783',
      warningDim: '#8B7530',
      errorDim: '#8B3A4A',
      purple: '#8be9fd',
      symbol: '#8be9fd',
      borderFocused: '#8be9fd',
      borderDefault: '#6272a4',
      hover: '#282a36',
      surface: undefined,
    });
  });

  it('keeps ANSI color names in the syntax map (palette follows semantic tokens)', () => {
    const definition = getOpenTuiTheme('ANSI');
    // The ANSI theme wires its UI palette through the dark semantic tokens
    // (exactly as the ink theme passes darkSemanticColors), so the ANSI names
    // live in the syntax styles, not the palette.
    expect(definition!.palette.text).toBe('white');
    expect(definition!.syntaxStyles['keyword']).toEqual({ fg: 'blue' });
    expect(definition!.syntaxStyles['string']).toEqual({ fg: 'yellow' });
    expect(definition!.syntaxStyles['comment']).toEqual({ fg: 'green' });
  });
});

describe('gradient parity (ui.gradient → wordmark ramp)', () => {
  it('carries the ramp ink resolves, at any stop count', () => {
    expect(getOpenTuiTheme('Dracula')!.gradient).toEqual([
      '#ff79c6',
      '#8be9fd',
    ]);
    expect(getOpenTuiTheme('Shades Of Purple')!.gradient).toEqual([
      '#4d21fc',
      '#847ace',
      '#ff628c',
    ]);
  });

  it('inherits the semantic ramp for themes that share a semantic set', () => {
    expect(getOpenTuiTheme('Qwen Dark')!.gradient).toEqual([
      '#A0A0A6',
      '#9E86D8',
      '#9E86D8',
    ]);
    expect(getOpenTuiTheme('ANSI')!.gradient).toEqual([
      '#4796E4',
      '#847ACE',
      '#C3677F',
    ]);
  });

  it('yields no ramp for NoColor, so the logo renders uncolored as in ink', () => {
    const previous = process.env['NO_COLOR'];
    process.env['NO_COLOR'] = '1';
    try {
      expect(getActiveOpenTuiTheme().gradient).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env['NO_COLOR'];
      else process.env['NO_COLOR'] = previous;
    }
  });
});

describe('syntax style parity (hljs map → opentui tokens)', () => {
  it('uses each theme’s own resolved hljs colors', () => {
    // Ink resolves hljs colors through `resolveColor`, which lowercases hex.
    const qwen = getOpenTuiTheme('Qwen Dark')!.syntaxStyles;
    expect(qwen['keyword']).toEqual({ fg: '#c9a24b' });
    expect(qwen['string']).toEqual({ fg: '#5fa870' });
    expect(qwen['comment']).toEqual({ fg: '#71717a' });
    expect(qwen['variable']).toEqual({ fg: '#e8e8ea' });
    expect(qwen['type']).toEqual({ fg: '#9e86d8' });

    const dracula = getOpenTuiTheme('Dracula')!.syntaxStyles;
    expect(dracula['keyword']).toEqual({ fg: '#8be9fd' });
    expect(dracula['string']).toEqual({ fg: '#fff783' });
    expect(dracula['comment']).toEqual({ fg: '#6272a4' });
    expect(dracula['heading']).toEqual({ fg: '#8be9fd' });
  });

  it('keeps the fixed italic/bold semantics for emphasis and strong', () => {
    const styles = getOpenTuiTheme('Dracula')!.syntaxStyles;
    expect(styles['emphasis']).toEqual({ italic: true });
    expect(styles['strong']).toEqual({ bold: true });
  });

  it('omits tokens the theme has no hljs color for (default-fg parity)', () => {
    const styles = getOpenTuiTheme('Dracula')!.syntaxStyles;
    // Dracula defines no hljs-number entry — opentui must fall back, not
    // invent a color.
    expect(styles['number']).toBeUndefined();
  });

  it('only emits token names the opentui renderer understands', () => {
    const known = new Set(HLJS_TO_SYNTAX_TOKEN.map(([, token]) => token));
    known.add('emphasis');
    known.add('strong');
    for (const definition of getBuiltInOpenTuiThemes()) {
      for (const token of Object.keys(definition.syntaxStyles)) {
        expect(
          known,
          `${definition.name}: unexpected token ${token}`,
        ).toContain(token);
      }
    }
  });
});

describe('getOpenTuiTheme / unknown themes', () => {
  it('returns undefined for unknown theme names', () => {
    expect(getOpenTuiTheme('does-not-exist')).toBeUndefined();
  });
});

describe('getActiveOpenTuiTheme (NO_COLOR parity)', () => {
  it('returns the active theme (Qwen Dark by default)', () => {
    expect(getActiveOpenTuiTheme().name).toBe(QwenDark.name);
  });

  it('switches to the empty NoColor palette under NO_COLOR', () => {
    const previous = process.env['NO_COLOR'];
    process.env['NO_COLOR'] = '1';
    try {
      const definition = getActiveOpenTuiTheme();
      expect(definition.name).toBe('NoColor');
      for (const key of PALETTE_KEYS) {
        expect(definition.palette[key]).toBe('');
      }
    } finally {
      if (previous === undefined) delete process.env['NO_COLOR'];
      else process.env['NO_COLOR'] = previous;
    }
  });
});

describe('createSyntaxStyle', () => {
  it('builds the opentui SyntaxStyle from the mapped styles', () => {
    const definition = getOpenTuiTheme('Dracula')!;
    const style = createSyntaxStyle(definition) as unknown as {
      styles: Record<string, unknown>;
    };
    expect(style.styles).toBe(definition.syntaxStyles);
  });
});

it('uses the same resolved surface, syntax and accent as Ink on a dark terminal', async () => {
  const probe = vi
    .spyOn(detection, 'detectTerminalThemeAsync')
    .mockResolvedValue('dark');
  const initial = themeManager.getActiveTheme().name;
  try {
    themeManager.setActiveTheme('Qwen Light');
    await themeManager.initializeTerminalTheme('Qwen Light');
    const active = getActiveOpenTuiTheme();
    expect(active.name).toBe('Qwen Light');
    expect(active.type).toBe('dark');
    expect(active.palette.surface).toBeUndefined();
    expect(active.palette.accent).toBe(QwenDark.semanticColors.text.accent);
    expect(active.syntaxStyles['keyword'].fg).toBe(
      QwenDark.getInkColor('hljs-keyword'),
    );
    expect(getOpenTuiTheme('Qwen Light')?.palette.surface).toBe('#EFEFF2');
  } finally {
    probe.mockRestore();
    themeManager.setActiveTheme(initial);
  }
});
