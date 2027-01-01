/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Theme support: detect the terminal's light/dark mode via OSC 10/11
 * (opentui `waitForThemeMode`), subscribe to live changes (`theme_mode`),
 * and swap the palette. POC previously hard-coded a dark palette, which is
 * invisible on light terminal themes (Warp light, etc.).
 *
 * Named-theme support (settings `ui.theme` / `/theme`) layers on top through
 * `applyOpenTuiTheme`, which maps one of the ink themes (via theme-parity)
 * onto the mutable `C` palette and `SYNTAX` token map.
 */
import { RGBA, SyntaxStyle, type StyleDefinitionInput } from '@opentui/core';
import type { OpenTuiThemeDefinition } from './theme-parity.js';
import { toHex } from '../themes/color-utils.js';

export interface Palette {
  text: string;
  /** Secondary text tier (subtitles, summaries, lower logo shade). */
  secondary?: string;
  dim: string;
  accent: string;
  green: string;
  red: string;
  yellow: string;
  /** ink `status.warningDim` / `status.errorDim` — the approval-mode chrome. */
  warningDim: string;
  errorDim: string;
  purple: string;
  /** ink `ui.symbol` — the shell-mode status color. */
  symbol: string;
  /** ink `border.focused` / `border.default` — the composer outline. */
  borderFocused: string;
  borderDefault: string;
  hover: string;
  surface?: string;
  /** Mode background; lets selection colors keep contrast on light themes. */
  bg?: string;
  selectionBg?: string;
  selectionFg?: string;
}

// Quiet-luxury dark/light palettes — pure neutral charcoal grays aligned with
// Qwen Dark / Qwen Light. Main background stays transparent; subtle neutral
// `hover` tints support interactive focus without cool blue-gray seams.
const DARK: Palette = {
  text: '#ECECEF',
  secondary: '#A0A0A6',
  dim: '#71717A',
  accent: '#8B7CF6',
  green: '#5FA870',
  red: '#CF6670',
  yellow: '#C9A24B',
  warningDim: '#8A7238',
  errorDim: '#8A454C',
  purple: '#8B7CF6',
  symbol: '#71717A',
  borderFocused: '#8B7CF6',
  borderDefault: '#3A3A3F',
  hover: '#242428',
  surface: '#242428',
  // No bg on dark: keeps terminal background transparency.
  selectionBg: '#3A3A40',
  selectionFg: '#FFFFFF',
};

const LIGHT: Palette = {
  text: '#18181B',
  secondary: '#52525B',
  dim: '#71717A',
  accent: '#6351D4',
  green: '#2F7D4A',
  red: '#B83B46',
  yellow: '#9A6B16',
  warningDim: '#7A5612',
  errorDim: '#8C323B',
  purple: '#6351D4',
  symbol: '#71717A',
  borderFocused: '#6351D4',
  borderDefault: '#D4D4D8',
  hover: '#EFEFF2',
  surface: '#EFEFF2',
  // Light: paint the markdown block with the light theme's Background so
  // opentui's invert-selection (fg→bg swap) stays readable.
  bg: '#FAFAFA',
  selectionBg: '#D4D4D8',
  selectionFg: '#18181B',
};

/** Mutable palette object — components read `C.x` at render time;
 *  `applyThemeMode` mutates it and a React re-render picks it up. */
export const C: Palette & { markdownFg?: StyleDefinitionInput['fg'] } = {
  ...DARK,
};

/**
 * Opaque background for floating modal overlays: uses the active light
 * surface when set, otherwise `@opentui/core`'s native terminal-default
 * background (`\x1b[49m`) so the modal occludes underlying cells cleanly
 * without a color seam against any terminal theme.
 */
export function getModalBackground(): string | RGBA | undefined {
  if (C.bg) return C.bg;
  try {
    return typeof RGBA?.defaultBackground === 'function'
      ? RGBA.defaultBackground()
      : undefined;
  } catch {
    return undefined;
  }
}

function buildSyntax(
  mode: 'dark' | 'light',
): Record<string, StyleDefinitionInput> {
  const styles =
    mode === 'light'
      ? {
          default: { fg: '#18181B' },
          keyword: { fg: '#6351D4', bold: true },
          string: { fg: '#2F7D4A' },
          comment: { fg: '#71717A', italic: true },
          function: { fg: '#1D4ED8', bold: true },
          type: { fg: '#0E7490' },
          number: { fg: '#B45309' },
          operator: { fg: '#52525B' },
          variable: { fg: '#18181B' },
          heading: { fg: '#3B4FC4', bold: true },
          emphasis: { italic: true },
          strong: { bold: true },
          link: { fg: '#6351D4' },
          code: { fg: '#0E7490' },
        }
      : {
          default: { fg: '#ECECEF' },
          keyword: { fg: '#B49DF8', bold: true },
          string: { fg: '#5FA870' },
          comment: { fg: '#71717A', italic: true },
          function: { fg: '#82AAFF', bold: true },
          type: { fg: '#67C5D2' },
          number: { fg: '#E5B887' },
          operator: { fg: '#A0A0A6' },
          variable: { fg: '#ECECEF' },
          heading: { fg: '#A5B4FC', bold: true },
          emphasis: { italic: true },
          strong: { bold: true },
          link: { fg: '#8B7CF6' },
          code: { fg: '#7CC4FA' },
        };
  return {
    ...styles,
    ...markdownMarkupTokens(mode),
  };
}

/**
 * The OpenTUI markdown renderable styles inline structure and headings with
 * tree-sitter `markup.*` captures (not the `emphasis`/`strong`/`code`/…
 * token names used for fenced code). Without these entries headings render
 * unstyled and inline code / emphasis / links lose their formatting, so the
 * mapped names mirror the markdown / markdown_inline `highlights.scm`
 * captures: `markup.heading[.N]`, `markup.raw`, `markup.italic`,
 * `markup.strong`, `markup.link[.url|.label]`.
 */
export function markdownMarkupTokens(
  mode: 'dark' | 'light',
  textFg?: string,
): Record<
  string,
  { fg?: string; bold?: boolean; italic?: boolean; underline?: boolean }
> {
  const text = textFg || (mode === 'light' ? '#18181B' : '#ECECEF');
  const link = mode === 'light' ? '#6351D4' : '#8B7CF6';
  const inlineCode = mode === 'light' ? '#0E7490' : '#7CC4FA';
  const h1 = mode === 'light' ? '#3B4FC4' : '#A5B4FC';
  const h2 = mode === 'light' ? '#1D4ED8' : '#93C5FD';
  const h3 = mode === 'light' ? '#27272A' : '#E4E4E7';
  return {
    'markup.heading': { fg: h1, bold: true },
    'markup.heading.1': { fg: h1, bold: true },
    'markup.heading.2': { fg: h2, bold: true },
    'markup.heading.3': { fg: h3, bold: true },
    'markup.heading.4': { fg: text, italic: true },
    'markup.heading.5': { fg: text, italic: true },
    'markup.heading.6': { fg: text, italic: true },
    'markup.raw': { fg: inlineCode },
    'markup.italic': { fg: text, italic: true },
    'markup.strong': { fg: text, bold: true },
    'markup.link': { fg: link },
    'markup.link.label': { fg: link },
    'markup.link.url': { fg: link, underline: true },
  };
}

/** Mutable syntax styles — rebuilt on theme change. */
export let SYNTAX: SyntaxStyle;

/**
 * The thought-body variant. ink renders it through MarkdownDisplay with
 * `textColor={theme.text.secondary}`, which paints its plain text *and* its
 * headings — only inline code and links keep their own colors. OpenTUI's
 * `default` token colors plain inline text and wins over the element's `fg`
 * prop, so the dimmed body needs its own token map. A theme that omits
 * `default` (NoColor) keeps it omitted, as ink leaves that text uncolored.
 */
export let SYNTAX_DIM: SyntaxStyle;

function dimThoughtTokens(
  styles: Record<string, StyleDefinitionInput>,
): Record<string, StyleDefinitionInput> {
  const dimmed = { ...styles };
  for (const token of Object.keys(dimmed)) {
    if (
      token === 'default' ||
      token === 'markup.strong' ||
      token === 'markup.italic' ||
      token.startsWith('markup.heading')
    ) {
      dimmed[token] = { ...dimmed[token], fg: C.dim };
    }
  }
  return dimmed;
}

function setSyntax(styles: Record<string, StyleDefinitionInput>): void {
  // Fenced code inherits the markdown element's fg, ignoring the default token.
  C.markdownFg = styles['default']?.fg;
  SYNTAX = SyntaxStyle.fromStyles(styles);
  SYNTAX_DIM = SyntaxStyle.fromStyles(dimThoughtTokens(styles));
}

setSyntax(buildSyntax('dark'));

/**
 * The banner wordmark ramp — ink's `ui.gradient` for the active theme. Empty
 * means the logo renders uncolored, which is what ink does when a theme has
 * no two usable stops. Seeded with the built-in themes' `GradientColors` so
 * the first paint, before any theme is applied, already matches ink.
 */
const DEFAULT_DARK_GRADIENT = ['#a594e8', '#c4b5fd'];
const DEFAULT_LIGHT_GRADIENT = ['#7657aa', '#9771cf'];

export let GRADIENT: string[] = DEFAULT_DARK_GRADIENT;

/**
 * Bumped on every repaint of the mutable palette. `C` is mutated in place and
 * neither `settings` nor `config` changes identity when `/theme` writes, so a
 * colour-bearing `useMemo` needs this as a dependency to recompute.
 */
export let THEME_REVISION = 0;

export function applyThemeMode(
  mode: 'dark' | 'light' | null | undefined,
): void {
  THEME_REVISION++;
  const m = mode === 'light' ? 'light' : 'dark';
  const surface = m === 'light' ? LIGHT : DARK;
  Object.assign(C, surface);
  // The dark surface has no `bg` (terminal transparency); Object.assign
  // never deletes keys, so a previous light `bg` must be cleared explicitly.
  C.bg = surface.bg;
  C.surface = undefined;
  GRADIENT = m === 'light' ? DEFAULT_LIGHT_GRADIENT : DEFAULT_DARK_GRADIENT;
  setSyntax(buildSyntax(m));
}

/**
 * Applies one mapped ink theme (theme-parity `OpenTuiThemeDefinition`) — the
 * settings `ui.theme` / `/theme` path. The mapped palette carries the
 * semantic text/status colors but no opentui-only surface colors (bg /
 * selection / hover contrast), so those are re-derived from the built-in
 * dark/light surfaces based on the theme type to keep selection readable.
 *
 * Colors are resolved to #rrggbb first: opentui's parseColor recognizes only
 * a small named-color table, while ink themes accept the ~120 CSS names
 * ('coral', …) and *bright names — unresolved, they would silently degrade
 * to magenta. Unresolvable values stay unset (ink degrades similarly).
 */
export function applyOpenTuiTheme(definition: OpenTuiThemeDefinition): void {
  THEME_REVISION++;
  const light = definition.type === 'light';
  const surface = light ? LIGHT : DARK;
  // Missing and empty palette values stay unset like unresolvable colors.
  const palette = Object.fromEntries(
    Object.entries(definition.palette)
      .map(([key, value]) => [
        key,
        typeof value === 'string' && value !== '' ? toHex(value) : undefined,
      ])
      .filter(([, hex]) => hex !== undefined),
  ) as Partial<Palette>;
  Object.assign(C, surface, palette);
  // The dark surface intentionally has no `bg` (keeps terminal transparency);
  // Object.assign never clears keys, so reset it explicitly.
  C.bg = surface.bg;
  C.surface = palette.surface;
  // Same parseColor reason as the palette: resolve the stops to #rrggbb.
  // Fewer than two survivors means no ramp at all — ink renders the logo
  // uncolored in that case rather than painting a single stop.
  const gradient = definition.gradient
    .map((stop) => toHex(stop))
    .filter((stop): stop is string => stop !== undefined);
  GRADIENT = gradient.length >= 2 ? gradient : [];
  const syntaxStyles: Record<string, StyleDefinitionInput> = {};
  for (const [token, style] of Object.entries(definition.syntaxStyles)) {
    const resolved: StyleDefinitionInput = { ...style };
    if (typeof style.fg === 'string') {
      resolved.fg = toHex(style.fg);
      if (resolved.fg === undefined) delete resolved.fg;
    }
    if (typeof style.bg === 'string') {
      resolved.bg = toHex(style.bg);
      if (resolved.bg === undefined) delete resolved.bg;
    }
    syntaxStyles[token] = resolved;
  }
  // TextTable otherwise defaults to white. Honor Ink's native foreground
  // with the mode's text as a snapshot, leaving NO_COLOR entirely unset.
  const foreground =
    definition.palette.text === '' && palette.accent
      ? RGBA.defaultForeground(C.text)
      : palette.text;
  setSyntax({
    ...(foreground ? { default: { fg: foreground } } : {}),
    ...syntaxStyles,
    // Markdown structure tokens are not part of the ink hljs maps; keep
    // headings/inline styling alive on the theme's dark/light family.
    ...markdownMarkupTokens(light ? 'light' : 'dark', palette.text),
  });
}
