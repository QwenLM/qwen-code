/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { describe, expect, it } from 'vitest';
import { presetCss } from '../../theme-build';
import { editStyle, presetIds, presets, readable } from '../themes/presets';

type Rgba = { r: number; g: number; b: number; a: number };

const APP_CSS = readFileSync(
  fileURLToPath(new URL('../App.module.css', import.meta.url)),
  'utf8',
);
const DIALOG_SHELL_CSS = readFileSync(
  fileURLToPath(
    new URL('../components/dialogs/DialogShell.module.css', import.meta.url),
  ),
  'utf8',
);
const GLOBALS_CSS = readFileSync(
  fileURLToPath(new URL('./globals.css', import.meta.url)),
  'utf8',
);

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function srgbChannelToLinear(channel255: number): number {
  const c = clamp01(channel255 / 255);
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function linearToSrgbChannel(linear: number): number {
  const c = clamp01(linear);
  const srgb =
    c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return clamp01(srgb) * 255;
}

function parseHex(value: string): Rgba | null {
  const match = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(
    value.trim(),
  );
  if (!match) return null;
  let hex = match[1]!;
  if (hex.length === 3 || hex.length === 4) {
    hex = hex
      .split('')
      .map((ch) => ch + ch)
      .join('');
  }
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
  return { r, g, b, a };
}

function parseRgb(value: string): Rgba | null {
  const match = /^rgba?\((.+)\)$/i.exec(value.trim());
  if (!match) return null;
  const raw = match[1]!.trim();
  const parts = raw.includes(',')
    ? raw.split(',').map((s) => s.trim())
    : raw
        .replace('/', ' ')
        .split(/\s+/)
        .map((s) => s.trim());
  if (parts.length !== 3 && parts.length !== 4) return null;
  const parseChan = (token: string) =>
    token.endsWith('%') ? (parseFloat(token) / 100) * 255 : parseFloat(token);
  const parseAlpha = (token: string) =>
    token.endsWith('%') ? parseFloat(token) / 100 : parseFloat(token);
  const r = parseChan(parts[0]!);
  const g = parseChan(parts[1]!);
  const b = parseChan(parts[2]!);
  const a = parts[3] === undefined ? 1 : parseAlpha(parts[3]);
  if ([r, g, b, a].some((n) => Number.isNaN(n))) return null;
  return { r, g, b, a: clamp01(a) };
}

function parseOklch(value: string): Rgba | null {
  const match = /^oklch\((.+)\)$/i.exec(value.trim());
  if (!match) return null;
  const [colorPart, alphaPart] = match[1]!.split('/').map((s) => s.trim());
  const parts = colorPart!.split(/\s+/);
  if (parts.length !== 3) return null;
  const L = parts[0]!.endsWith('%')
    ? parseFloat(parts[0]!) / 100
    : parseFloat(parts[0]!);
  const C = parseFloat(parts[1]!);
  const H = parseFloat(parts[2]!);
  const a =
    alphaPart === undefined
      ? 1
      : alphaPart.endsWith('%')
        ? parseFloat(alphaPart) / 100
        : parseFloat(alphaPart);
  if ([L, C, H, a].some((n) => Number.isNaN(n))) return null;

  const hRad = (H * Math.PI) / 180;
  const okA = C * Math.cos(hRad);
  const okB = C * Math.sin(hRad);
  const l_ = L + 0.3963377774 * okA + 0.2158037573 * okB;
  const m_ = L - 0.1055613458 * okA - 0.0638541728 * okB;
  const s_ = L - 0.0894841775 * okA - 1.291485548 * okB;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  const linR = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const linG = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const linB = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
  return {
    r: linearToSrgbChannel(linR),
    g: linearToSrgbChannel(linG),
    b: linearToSrgbChannel(linB),
    a: clamp01(a),
  };
}

function splitTopLevelCommas(input: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (ch === ',' && depth === 0) {
      parts.push(input.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(input.slice(start).trim());
  return parts;
}

function parseColorMixTerm(
  term: string,
  tokens: Map<string, string>,
  stack: Set<string>,
): { color: Rgba; weight?: number } {
  const pctMatch = /\s+(\d+(?:\.\d+)?)%$/.exec(term.trim());
  const colorExpr = pctMatch
    ? term.slice(0, pctMatch.index).trim()
    : term.trim();
  const weight = pctMatch ? parseFloat(pctMatch[1]!) / 100 : undefined;
  return { color: resolveColor(colorExpr, tokens, stack), weight };
}

function resolveColor(
  rawValue: string,
  tokens: Map<string, string>,
  stack = new Set<string>(),
): Rgba {
  const value = rawValue.replace(/\s+/g, ' ').trim();
  if (value === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };

  const varMatch = /^var\(\s*(--[\w-]+)\s*(?:,\s*(.+))?\)$/.exec(value);
  if (varMatch) {
    const varName = varMatch[1]!;
    const fallback = varMatch[2];
    if (stack.has(varName)) {
      throw new Error(`Circular CSS custom property reference: ${varName}`);
    }
    const target = tokens.get(varName);
    if (target !== undefined) {
      const next = new Set(stack);
      next.add(varName);
      return resolveColor(target, tokens, next);
    }
    if (fallback !== undefined) {
      return resolveColor(fallback, tokens, stack);
    }
    throw new Error(`Unresolved CSS custom property: ${varName}`);
  }

  const mixMatch = /^color-mix\((.+)\)$/i.exec(value);
  if (mixMatch) {
    const args = splitTopLevelCommas(mixMatch[1]!);
    if (args.length !== 3 || !/^in\s+srgb$/i.test(args[0]!)) {
      throw new Error(`Unsupported color-mix syntax: ${value}`);
    }
    const left = parseColorMixTerm(args[1]!, tokens, stack);
    const right = parseColorMixTerm(args[2]!, tokens, stack);
    let p1 = left.weight;
    let p2 = right.weight;
    if (p1 === undefined && p2 === undefined) {
      p1 = 0.5;
      p2 = 0.5;
    } else if (p1 === undefined && p2 !== undefined) {
      p1 = 1 - p2;
    } else if (p1 !== undefined && p2 === undefined) {
      p2 = 1 - p1;
    }
    const sum = (p1 ?? 0) + (p2 ?? 0);
    const alphaMultiplier = sum < 1 ? sum : 1;
    const w1 = (p1 ?? 0) / sum;
    const w2 = (p2 ?? 0) / sum;
    const a1 = left.color.a * w1;
    const a2 = right.color.a * w2;
    const mixedA = a1 + a2;
    if (mixedA === 0) return { r: 0, g: 0, b: 0, a: 0 };
    return {
      r: (left.color.r * a1 + right.color.r * a2) / mixedA,
      g: (left.color.g * a1 + right.color.g * a2) / mixedA,
      b: (left.color.b * a1 + right.color.b * a2) / mixedA,
      a: clamp01(mixedA * alphaMultiplier),
    };
  }

  const parsed = parseHex(value) ?? parseRgb(value) ?? parseOklch(value);
  if (!parsed) {
    throw new Error(`Unsupported CSS color value: ${value}`);
  }
  return parsed;
}

function compositeOver(fg: Rgba, bg: Rgba): Rgba {
  const a = fg.a + bg.a * (1 - fg.a);
  if (a === 0) return { r: 0, g: 0, b: 0, a: 0 };
  return {
    r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a,
    g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a,
    b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a,
    a,
  };
}

function relativeLuminance(color: Rgba): number {
  return (
    0.2126 * srgbChannelToLinear(color.r) +
    0.7152 * srgbChannelToLinear(color.g) +
    0.0722 * srgbChannelToLinear(color.b)
  );
}

function contrastRatio(fg: Rgba, bg: Rgba): number {
  const opaqueBg =
    bg.a < 1 ? compositeOver(bg, { r: 255, g: 255, b: 255, a: 1 }) : bg;
  const blendedFg = fg.a < 1 ? compositeOver(fg, opaqueBg) : fg;
  const l1 = relativeLuminance(blendedFg);
  const l2 = relativeLuminance(opaqueBg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function extractCustomProps(
  cssSource: string,
  selectorMatch: (selector: string) => boolean,
): Map<string, string> {
  const map = new Map<string, string>();
  postcss.parse(cssSource).walkRules((rule) => {
    const matched = rule.selectors.some((s) =>
      selectorMatch(s.replace(/\s+/g, ' ').trim()),
    );
    if (!matched) return;
    rule.walkDecls((decl) => {
      if (decl.prop.startsWith('--')) {
        map.set(decl.prop, decl.value.replace(/\s+/g, ' ').trim());
      }
    });
  });
  return map;
}

function buildThemeTokens(
  mode: 'light' | 'dark',
  overrideCss: string,
  shadcnDarkWins = false,
): Map<string, string> {
  const base = extractCustomProps(GLOBALS_CSS, (selector) => {
    const compact = selector.replace(/\(\s+/g, '(').replace(/\s+\)/g, ')');
    const isRootScope =
      compact.startsWith(
        ':is([data-web-shell-root]:where([data-web-shell-shadcn]),',
      ) && !compact.endsWith('*');
    if (!isRootScope) return false;
    return mode === 'light'
      ? !compact.endsWith('.dark')
      : compact.endsWith('.dark');
  });
  const targetClass = mode === 'light' ? '.themeLight' : '.themeDark';
  const overrides = extractCustomProps(
    overrideCss,
    (selector) => selector === targetClass,
  );
  expect(base.size).toBeGreaterThan(0);
  expect(overrides.size).toBeGreaterThan(0);
  // In dark mode on [data-web-shell-root][data-web-shell-shadcn].dark,
  // globals.css's (0,2,0) selector outranks .themeDark's (0,1,0) for shared
  // shadcn tokens while .themeDark supplies editor and status tokens.
  return shadcnDarkWins
    ? new Map([...overrides, ...base])
    : new Map([...base, ...overrides]);
}

function pairContrast(
  tokens: Map<string, string>,
  fgToken: string,
  bgToken: string,
  baseBgToken = '--background',
): number {
  const baseBg = resolveColor(`var(${baseBgToken})`, tokens);
  const rawBg = resolveColor(`var(${bgToken})`, tokens);
  const resolvedBg = rawBg.a < 1 ? compositeOver(rawBg, baseBg) : rawBg;
  const resolvedFg = resolveColor(`var(${fgToken})`, tokens);
  return contrastRatio(resolvedFg, resolvedBg);
}

describe('WCAG 2.1 color parser & contrast calculations', () => {
  it('parses hex, rgba, oklch, and color-mix accurately', () => {
    const empty = new Map<string, string>();
    expect(
      contrastRatio(
        resolveColor('#000000', empty),
        resolveColor('#ffffff', empty),
      ),
    ).toBeCloseTo(21, 2);
    // Regression sanity check: old light muted-foreground failed AA badly.
    expect(
      contrastRatio(
        resolveColor('#a3a3a5', empty),
        resolveColor('#ffffff', empty),
      ),
    ).toBeLessThan(3);
    // oklch(1 0 0) is white, oklch(0 0 0) is black.
    expect(
      contrastRatio(
        resolveColor('oklch(0 0 0)', empty),
        resolveColor('oklch(1 0 0)', empty),
      ),
    ).toBeCloseTo(21, 2);
    // color-mix in srgb between black and white produces mid-gray.
    const mid = resolveColor('color-mix(in srgb, #000000 50%, #ffffff)', empty);
    expect(mid.r).toBeCloseTo(127.5, 1);
    expect(mid.g).toBeCloseTo(127.5, 1);
    expect(mid.b).toBeCloseTo(127.5, 1);
    // Semi-transparent rgba composited over white.
    const tinted = compositeOver(
      resolveColor('rgba(138, 90, 0, 0.1)', empty),
      resolveColor('#ffffff', empty),
    );
    expect(
      contrastRatio(resolveColor('#8a5a00', empty), tinted),
    ).toBeGreaterThanOrEqual(4.5);
  });
});

describe('App.module.css theme contrast (WCAG 2.1 AA >= 4.5:1)', () => {
  it('meets AA across all core Light theme text/background combinations with clear hierarchy', () => {
    const light = buildThemeTokens('light', APP_CSS);
    const pairs: Array<[string, string]> = [
      ['--foreground', '--background'],
      ['--foreground', '--secondary'],
      ['--foreground', '--table-section-bg'],
      ['--secondary-foreground', '--background'],
      ['--secondary-foreground', '--secondary'],
      ['--secondary-foreground', '--sidebar-background'],
      ['--session-detail-foreground', '--background'],
      ['--session-detail-foreground', '--secondary'],
      ['--muted-foreground', '--background'],
      ['--muted-foreground', '--secondary'],
      ['--muted-foreground', '--muted'],
      ['--muted-foreground', '--sidebar-background'],
      ['--muted-foreground', '--table-section-bg'],
      ['--agent-gray-500', '--background'],
      ['--agent-gray-500', '--secondary'],
      ['--chat-editor-text-primary', '--chat-editor-bg-primary'],
      ['--chat-editor-text-secondary', '--chat-editor-bg-primary'],
      ['--chat-editor-text-secondary', '--chat-editor-bg-tertiary'],
      ['--chat-editor-text-dimmed', '--chat-editor-bg-primary'],
      ['--chat-editor-text-dimmed', '--chat-editor-bg-tertiary'],
      ['--success-color', '--background'],
      ['--success-color', '--secondary'],
      ['--success-color', '--success-bg'],
      ['--warning-color', '--background'],
      ['--warning-color', '--secondary'],
      ['--warning-color', '--warning-bg'],
      ['--error-color', '--background'],
      ['--error-color', '--secondary'],
      ['--error-color', '--error-bg'],
      ['--destructive', '--background'],
      ['--streaming-label-color', '--background'],
      ['--agent-blue-500', '--background'],
      ['--chat-editor-accent-color', '--chat-editor-bg-primary'],
    ];

    for (const [fg, bg] of pairs) {
      const ratio = pairContrast(light, fg, bg);
      expect(
        ratio,
        `Light ${fg} on ${bg} contrast ${ratio.toFixed(2)}:1 must be >= 4.5:1`,
      ).toBeGreaterThanOrEqual(4.5);
    }

    // Comfort floors for senior readability in light mode
    expect(
      pairContrast(light, '--muted-foreground', '--background'),
    ).toBeGreaterThanOrEqual(6.0);
    expect(
      pairContrast(light, '--muted-foreground', '--secondary'),
    ).toBeGreaterThanOrEqual(5.4);
    expect(
      pairContrast(light, '--secondary-foreground', '--secondary'),
    ).toBeGreaterThanOrEqual(6.0);

    // Distinct visual hierarchy: foreground > secondary > muted
    const fgCr = pairContrast(light, '--foreground', '--background');
    const secCr = pairContrast(light, '--secondary-foreground', '--background');
    const mutedCr = pairContrast(light, '--muted-foreground', '--background');
    expect(fgCr).toBeGreaterThan(secCr);
    expect(secCr).toBeGreaterThan(mutedCr);
  });

  it('meets AA across all core Dark theme text/background combinations with clear hierarchy', () => {
    const dark = buildThemeTokens('dark', APP_CSS);
    const pairs: Array<[string, string]> = [
      ['--foreground', '--background'],
      ['--foreground', '--card'],
      ['--foreground', '--secondary'],
      ['--secondary-foreground', '--background'],
      ['--secondary-foreground', '--card'],
      ['--secondary-foreground', '--secondary'],
      ['--muted-foreground', '--background'],
      ['--muted-foreground', '--card'],
      ['--muted-foreground', '--popover'],
      ['--muted-foreground', '--secondary'],
      ['--muted-foreground', '--chat-editor-bg-primary'],
      ['--agent-gray-500', '--secondary'],
      ['--agent-gray-500', '--chat-editor-bg-primary'],
      ['--chat-editor-text-primary', '--chat-editor-bg-primary'],
      ['--chat-editor-text-secondary', '--chat-editor-bg-primary'],
      ['--chat-editor-text-dimmed', '--chat-editor-bg-primary'],
      ['--chat-editor-text-dimmed', '--chat-editor-bg-tertiary'],
      ['--success-color', '--card'],
      ['--success-color', '--success-bg'],
      ['--warning-color', '--card'],
      ['--warning-color', '--warning-bg'],
      ['--error-color', '--card'],
      ['--error-color', '--error-bg'],
      ['--destructive', '--background'],
      ['--destructive', '--card'],
      ['--streaming-label-color', '--card'],
      ['--agent-blue-500', '--secondary'],
      ['--chat-editor-accent-color', '--chat-editor-bg-primary'],
    ];

    for (const [fg, bg] of pairs) {
      const ratio = pairContrast(dark, fg, bg);
      expect(
        ratio,
        `Dark ${fg} on ${bg} contrast ${ratio.toFixed(2)}:1 must be >= 4.5:1`,
      ).toBeGreaterThanOrEqual(4.5);
    }

    // Distinct visual hierarchy: foreground > secondary > muted
    const fgCr = pairContrast(dark, '--foreground', '--secondary');
    const secCr = pairContrast(dark, '--secondary-foreground', '--secondary');
    const mutedCr = pairContrast(dark, '--muted-foreground', '--secondary');
    expect(fgCr).toBeGreaterThan(secCr);
    expect(secCr).toBeGreaterThan(mutedCr);

    // Editor hierarchy on #2f2f2f: primary > secondary > dimmed
    const edPri = pairContrast(
      dark,
      '--chat-editor-text-primary',
      '--chat-editor-bg-primary',
    );
    const edSec = pairContrast(
      dark,
      '--chat-editor-text-secondary',
      '--chat-editor-bg-primary',
    );
    const edDim = pairContrast(
      dark,
      '--chat-editor-text-dimmed',
      '--chat-editor-bg-primary',
    );
    expect(edPri).toBeGreaterThan(edSec);
    expect(edSec).toBeGreaterThan(edDim);

    // Also verify the production [data-web-shell-shadcn].dark cascade where
    // globals.css's (0,2,0) dark tokens take precedence over .themeDark (0,1,0).
    const shadcnDark = buildThemeTokens('dark', APP_CSS, true);
    for (const [fg, bg] of pairs) {
      const ratio = pairContrast(shadcnDark, fg, bg);
      expect(
        ratio,
        `Shadcn Dark ${fg} on ${bg} contrast ${ratio.toFixed(2)}:1 must be >= 4.5:1`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe('timeline bookmark filter pill contrast', () => {
  it('keeps pill and pressed text readable in light and dark themes', () => {
    for (const tokens of [
      buildThemeTokens('light', APP_CSS),
      buildThemeTokens('dark', APP_CSS),
      buildThemeTokens('dark', APP_CSS, true),
    ]) {
      expect(
        pairContrast(
          tokens,
          '--timeline-bookmark-text',
          '--timeline-bookmark-pill-bg',
        ),
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        pairContrast(
          tokens,
          '--timeline-bookmark-pressed-text',
          '--timeline-bookmark',
        ),
      ).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe('generated Web Shell presets', () => {
  it('keeps the pre-#20883 light surfaces in Classic White', () => {
    const classic = extractCustomProps(presetCss(), (selector) =>
      selector.includes('[data-web-shell-preset="classic-light"]'),
    );
    const tokens = new Map([...buildThemeTokens('light', APP_CSS), ...classic]);
    expect(Object.fromEntries(tokens)).toMatchObject({
      '--background': '#ffffff',
      '--foreground': '#0a0a0b',
      '--sidebar-background': '#fafafa',
      '--sidebar-accent': '#f3f3f5',
      '--agent-gray-200': '#d4d7e2',
      '--chat-editor-text-primary': '#22231f',
      '--chat-editor-shadow': 'none',
    });
    expect(tokens.get('--message-user-bg') ?? tokens.get('--accent')).toBe(
      '#f3f3f5',
    );
    expect(tokens.get('--code-block-bg') ?? tokens.get('--secondary')).toBe(
      '#f3f3f5',
    );
  });

  it.each(presetIds)('keeps core text and controls readable in %s', (id) => {
    const { mode } = presets[id];
    const base = buildThemeTokens(mode, APP_CSS, mode === 'dark');
    const generated = extractCustomProps(presetCss(), (selector) =>
      selector.includes(`[data-web-shell-preset="${id}"]`),
    );
    const tokens = new Map([...base, ...generated]);
    expect(generated.get('--interactive-accent')).toBe(presets[id].accent);
    const background = mode === 'light' ? '#ededed' : '#373737';
    expect(readable(mode, background, presets[id].foreground)).toBe(true);
    const edited = new Map(tokens);
    for (const [key, value] of Object.entries(editStyle(id, { background }))) {
      if (key.startsWith('--')) edited.set(key, String(value));
    }
    for (const fg of [
      '--agent-blue-500',
      '--muted-foreground',
      '--success-color',
      '--error-color',
      '--streaming-label-color',
    ]) {
      expect(pairContrast(edited, fg, '--background')).toBeGreaterThanOrEqual(
        4.5,
      );
    }
    const codeSurface = tokens.has('--code-block-bg')
      ? '--code-block-bg'
      : '--secondary';
    for (const [fg, bg] of [
      ['--foreground', '--background'],
      [
        '--foreground',
        tokens.has('--message-user-bg') ? '--message-user-bg' : '--accent',
      ],
      ['--foreground', codeSurface],
      ['--muted-foreground', '--background'],
      ['--muted-foreground', '--secondary'],
      ['--muted-foreground', '--sidebar-background'],
      ['--chat-editor-text-primary', '--chat-editor-bg-primary'],
    ]) {
      expect(pairContrast(tokens, fg, bg)).toBeGreaterThanOrEqual(4.5);
    }
    expect(
      pairContrast(tokens, '--interactive-accent', '--background'),
    ).toBeGreaterThanOrEqual(3);
    if (mode === 'light') {
      expect(
        pairContrast(tokens, '--muted-foreground', '--background'),
      ).toBeGreaterThanOrEqual(6);
      const step = pairContrast(tokens, '--tool-card-bg', codeSurface);
      if (id === 'classic-light') expect(step).toBe(1);
      else expect(step).toBeGreaterThan(1.1);
    }
  });
});

describe('expanded tool card surface steps against its nested code block', () => {
  const TOOL_CHROME_CSS = readFileSync(
    fileURLToPath(
      new URL(
        '../components/messages/tools/ToolChrome.module.css',
        import.meta.url,
      ),
    ),
    'utf8',
  );

  it('lights the card on --card while the payload code block stays --secondary', () => {
    const light = buildThemeTokens('light', APP_CSS);
    const card = resolveColor('var(--tool-card-bg)', light);
    const code = resolveColor('var(--secondary)', light);
    expect(card).toEqual(resolveColor('var(--card)', light));
    // The whole point of the token: a visible fill step between the card and
    // the code block it wraps, not just a hairline border.
    expect(contrastRatio(card, code)).toBeGreaterThan(1.1);
    expect(
      pairContrast(light, '--muted-foreground', '--tool-card-bg'),
    ).toBeGreaterThanOrEqual(4.5);
    // DialogShell portals outside the app root and never defines --card itself,
    // so the mirror must still resolve to the same white the app card uses.
    const dialogLight = buildThemeTokens('light', DIALOG_SHELL_CSS);
    const dialogCard = resolveColor('var(--tool-card-bg)', dialogLight);
    // oklch(1 0 0) round-trips to 254.99999999999997, so compare with tolerance.
    for (const channel of ['r', 'g', 'b'] as const) {
      expect(dialogCard[channel]).toBeCloseTo(card[channel], 5);
    }
    expect(dialogCard.a).toBe(card.a);
  });

  it('leaves dark on the --secondary fallback and keeps the fallback wired', () => {
    const dark = buildThemeTokens('dark', APP_CSS);
    expect(dark.has('--tool-card-bg')).toBe(false);
    const expandedCard = postcss
      .parse(TOOL_CHROME_CSS)
      .nodes.find(
        (node): node is postcss.Rule =>
          node.type === 'rule' && node.selector === '.expandedCard',
      );
    const background = expandedCard?.nodes.find(
      (node): node is postcss.Declaration =>
        node.type === 'decl' && node.prop === 'background',
    );
    expect(background?.value).toBe('var(--tool-card-bg, var(--secondary))');
  });
});

describe('InboxCaseOutcomeCard.module.css badge contrast over composited backgrounds', () => {
  const OUTCOME_CARD_CSS = readFileSync(
    fileURLToPath(
      new URL(
        '../components/event-inbox/InboxCaseOutcomeCard.module.css',
        import.meta.url,
      ),
    ),
    'utf8',
  );

  function declarationsFor(selector: string): Map<string, string> {
    const declarations = new Map<string, string>();
    postcss.parse(OUTCOME_CARD_CSS).walkRules((rule) => {
      if (rule.selector.trim() !== selector) return;
      rule.walkDecls((decl) => {
        declarations.set(decl.prop, decl.value.replace(/\s+/g, ' ').trim());
      });
    });
    return declarations;
  }

  function badgeContrast(
    mode: 'light' | 'dark',
    cardSelector: string,
    badgeSelector: string,
  ): number {
    const tokens = buildThemeTokens(mode, APP_CSS);
    const pageBg = resolveColor('var(--background)', tokens);
    const cardDecl = declarationsFor(cardSelector);
    const badgeDecl = declarationsFor(badgeSelector);
    const rawCardBg = resolveColor(cardDecl.get('background')!, tokens);
    const cardBg =
      rawCardBg.a < 1 ? compositeOver(rawCardBg, pageBg) : rawCardBg;
    const rawBadgeBg = resolveColor(badgeDecl.get('background')!, tokens);
    const badgeBg =
      rawBadgeBg.a < 1 ? compositeOver(rawBadgeBg, cardBg) : rawBadgeBg;
    const fg = resolveColor(badgeDecl.get('color')!, tokens);
    return contrastRatio(fg, badgeBg);
  }

  for (const mode of ['light', 'dark'] as const) {
    it(`keeps ${mode} badge text >= 4.5:1 over composited card and badge backgrounds`, () => {
      for (const [cardSelector, badgeSelector] of [
        ['.ok', '.badgeOk'],
        ['.info', '.badgeInfo'],
        ['.warning', '.badgeWarning'],
        ['.error', '.badgeError'],
      ] as const) {
        const ratio = badgeContrast(mode, cardSelector, badgeSelector);
        expect(
          ratio,
          `${mode} ${badgeSelector} contrast ${ratio.toFixed(2)}:1 must be >= 4.5:1`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    });
  }
});

describe('DialogShell.module.css theme contrast and parity with App.module.css', () => {
  const sharedTokens = [
    '--background',
    '--foreground',
    '--tool-card-bg',
    '--muted',
    '--muted-foreground',
    '--secondary',
    '--secondary-foreground',
    '--border',
    '--agent-blue-500',
    '--agent-blue-400',
    '--primary',
    '--success-color',
    '--warning-color',
    '--error-color',
  ];

  for (const mode of ['light', 'dark'] as const) {
    it(`keeps ${mode} DialogShell tokens >= 4.5:1 and synchronized with App.module.css`, () => {
      const appTokens = buildThemeTokens(mode, APP_CSS);
      const dialogTokens = buildThemeTokens(mode, DIALOG_SHELL_CSS);

      for (const token of sharedTokens) {
        expect(
          dialogTokens.get(token),
          `DialogShell ${mode} ${token} must match App.module.css`,
        ).toBe(appTokens.get(token));
      }

      const pairs: Array<[string, string]> = [
        ['--foreground', '--background'],
        ['--foreground', '--secondary'],
        ['--secondary-foreground', '--background'],
        ['--secondary-foreground', '--secondary'],
        ['--muted-foreground', '--background'],
        ['--muted-foreground', '--muted'],
        ['--muted-foreground', '--secondary'],
        ['--success-color', '--background'],
        ['--warning-color', '--background'],
        ['--warning-color', '--secondary'],
        ['--error-color', '--background'],
      ];

      for (const [fg, bg] of pairs) {
        const ratio = pairContrast(dialogTokens, fg, bg);
        expect(
          ratio,
          `DialogShell ${mode} ${fg} on ${bg} contrast ${ratio.toFixed(2)}:1 must be >= 4.5:1`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    });
  }
});
