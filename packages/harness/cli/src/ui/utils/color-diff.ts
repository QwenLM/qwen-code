/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pure TypeScript port of CC's color-diff-napi module.
 *
 * Provides syntax-highlighted, word-level diff rendering with ANSI color output.
 * Uses highlight.js for syntax highlighting and the diff npm package's diffArrays
 * for word-level diffing.
 */

import { diffArrays } from 'diff';
import type * as hljsNamespace from 'highlight.js';
import { LRUCache } from 'mnemonist';
import { basename, extname } from 'node:path';
import stringWidthFn from 'string-width';

// Lazy: defers loading highlight.js until first render. The full bundle
// registers 190+ language grammars at require time (~50MB, 100-200ms).
type HLJSApi = typeof hljsNamespace.default;
let cachedHljs: HLJSApi | null = null;
let hljsLoadPromise: Promise<HLJSApi | null> | null = null;

/**
 * Returns the highlight.js API if loaded, or `null` if still loading.
 * Callers must handle `null` gracefully (skip highlighting).
 */
function hljs(): HLJSApi | null {
  if (cachedHljs) return cachedHljs;
  // Kick off async load if not started yet.
  if (!hljsLoadPromise) {
    hljsLoadPromise = import('highlight.js')
      .then((mod) => {
        // highlight.js uses `export =` (CJS). Under ESM the interop wraps it
        // in .default; under CJS the module IS the API. Check at runtime.
        cachedHljs =
          'default' in mod && mod.default
            ? mod.default
            : (mod as unknown as HLJSApi);
        return cachedHljs;
      })
      .catch((err) => {
        logError(err);
        // Allow retry on next call.
        hljsLoadPromise = null;
        return null;
      });
  }
  return null;
}

// Eagerly start loading so it's ready by the first diff render.
void hljs();

const stringWidth: (str: string) => number = stringWidthFn;

function logError(error: unknown): void {
  // eslint-disable-next-line no-console
  console.error(error instanceof Error ? error.message : String(error));
}

// ---------------------------------------------------------------------------
// Rendering bounds & budgets (aligned with CC color-diff safeguards)
// ---------------------------------------------------------------------------

/** Max characters per diff/file line before truncating prior to diff/highlight/wrap. */
export const MAX_DIFF_LINE_LENGTH = 2000;

/** Lines longer than this incur quadratic highlight cost checks and bypass cache. */
export const MAX_HIGHLIGHT_LINE_LENGTH = 256;

/** Per-render quadratic highlight cost budget; exceeding degrades long lines to plain text. */
export const HIGHLIGHT_QUADRATIC_BUDGET = 16_000_000;

/** Module-level LRU cache size for syntax-highlighted short lines. */
export const HIGHLIGHT_CACHE_SIZE = 2048;

/** Max tokens per line for word-level diffArrays (guards O(N*D) spikes). */
export const MAX_WORD_DIFF_TOKENS = 400;

const ASCII_PRINTABLE_RE = /^[\x20-\x7e]*$/;
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, {
  granularity: 'grapheme',
});

export function truncateDiffLine(
  line: string,
  maxLength: number = MAX_DIFF_LINE_LENGTH,
): { code: string; truncatedChars: number } {
  if (line.length <= maxLength) {
    return { code: line, truncatedChars: 0 };
  }
  let cut = maxLength;
  // Avoid splitting a UTF-16 surrogate pair
  if (cut > 0) {
    const prev = line.charCodeAt(cut - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) {
      cut -= 1;
    }
  }
  return {
    code: line.slice(0, cut),
    truncatedChars: line.length - cut,
  };
}

function formatTruncationSuffix(truncatedChars: number): string {
  return ` \u2026 [+${truncatedChars} chars]`;
}

// ---------------------------------------------------------------------------
// Public API types
// ---------------------------------------------------------------------------

export type Hunk = {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
};

// ---------------------------------------------------------------------------
// Color / ANSI escape helpers
// ---------------------------------------------------------------------------

type Color = { r: number; g: number; b: number; a: number };
type Style = { foreground: Color; background: Color };
type Block = [Style, string];
type ColorMode = 'truecolor' | 'color256' | 'ansi';

const RESET = '\x1b[0m';
const DIM = '\x1b[2m';
const UNDIM = '\x1b[22m';

function rgb(r: number, g: number, b: number): Color {
  return { r, g, b, a: 255 };
}

function ansiIdx(index: number): Color {
  return { r: index, g: 0, b: 0, a: 0 };
}

// Sentinel: a=1 means "terminal default" (matches bat convention)
const DEFAULT_BG: Color = { r: 0, g: 0, b: 0, a: 1 };

function detectColorMode(theme: string): ColorMode {
  if (theme.includes('ansi')) return 'ansi';
  const ct = process.env['COLORTERM'] ?? '';
  return ct === 'truecolor' || ct === '24bit' ? 'truecolor' : 'color256';
}

// Port of ansi_colours::ansi256_from_rgb — approximates RGB to the xterm-256
// palette (6x6x6 cube + 24 greys).
const CUBE_LEVELS = [0, 95, 135, 175, 215, 255];
function ansi256FromRgb(r: number, g: number, b: number): number {
  const q = (c: number) =>
    c < 48 ? 0 : c < 115 ? 1 : c < 155 ? 2 : c < 195 ? 3 : c < 235 ? 4 : 5;
  const qr = q(r);
  const qg = q(g);
  const qb = q(b);
  const cubeIdx = 16 + 36 * qr + 6 * qg + qb;
  const grey = Math.round((r + g + b) / 3);
  if (grey < 5) return 16;
  if (grey > 244 && qr === qg && qg === qb) return cubeIdx;
  const greyLevel = Math.max(0, Math.min(23, Math.round((grey - 8) / 10)));
  const greyIdx = 232 + greyLevel;
  const greyRgb = 8 + greyLevel * 10;
  const cr = CUBE_LEVELS[qr];
  const cg = CUBE_LEVELS[qg];
  const cb = CUBE_LEVELS[qb];
  const dCube = (r - cr) ** 2 + (g - cg) ** 2 + (b - cb) ** 2;
  const dGrey = (r - greyRgb) ** 2 + (g - greyRgb) ** 2 + (b - greyRgb) ** 2;
  return dGrey < dCube ? greyIdx : cubeIdx;
}

function colorToEscape(c: Color, fg: boolean, mode: ColorMode): string {
  // alpha=0: palette index encoded in .r
  if (c.a === 0) {
    const idx = c.r;
    if (idx < 8) return `\x1b[${(fg ? 30 : 40) + idx}m`;
    if (idx < 16) return `\x1b[${(fg ? 90 : 100) + (idx - 8)}m`;
    return `\x1b[${fg ? 38 : 48};5;${idx}m`;
  }
  // alpha=1: terminal default
  if (c.a === 1) return fg ? '\x1b[39m' : '\x1b[49m';

  const codeType = fg ? 38 : 48;
  if (mode === 'truecolor') {
    return `\x1b[${codeType};2;${c.r};${c.g};${c.b}m`;
  }
  return `\x1b[${codeType};5;${ansi256FromRgb(c.r, c.g, c.b)}m`;
}

function asTerminalEscaped(
  blocks: readonly Block[],
  mode: ColorMode,
  skipBackground: boolean,
  dim: boolean,
): string {
  let out = dim ? RESET + DIM : RESET;
  for (const [style, text] of blocks) {
    out += colorToEscape(style.foreground, true, mode);
    if (!skipBackground) {
      out += colorToEscape(style.background, false, mode);
    }
    out += text;
  }
  return out + RESET;
}

// ---------------------------------------------------------------------------
// Theme
// ---------------------------------------------------------------------------

type Marker = '+' | '-' | ' ';

type Theme = {
  addLine: Color;
  addWord: Color;
  addDecoration: Color;
  deleteLine: Color;
  deleteWord: Color;
  deleteDecoration: Color;
  foreground: Color;
  background: Color;
  scopes: Record<string, Color>;
};

// highlight.js scope → syntect Monokai Extended foreground
const MONOKAI_SCOPES: Record<string, Color> = {
  keyword: rgb(249, 38, 114),
  _storage: rgb(102, 217, 239),
  built_in: rgb(166, 226, 46),
  type: rgb(166, 226, 46),
  literal: rgb(190, 132, 255),
  number: rgb(190, 132, 255),
  string: rgb(230, 219, 116),
  title: rgb(166, 226, 46),
  'title.function': rgb(166, 226, 46),
  'title.class': rgb(166, 226, 46),
  'title.class.inherited': rgb(166, 226, 46),
  params: rgb(253, 151, 31),
  comment: rgb(117, 113, 94),
  meta: rgb(117, 113, 94),
  attr: rgb(166, 226, 46),
  attribute: rgb(166, 226, 46),
  variable: rgb(255, 255, 255),
  'variable.language': rgb(255, 255, 255),
  property: rgb(255, 255, 255),
  operator: rgb(249, 38, 114),
  punctuation: rgb(248, 248, 242),
  symbol: rgb(190, 132, 255),
  regexp: rgb(230, 219, 116),
  subst: rgb(248, 248, 242),
};

// highlight.js scope → syntect GitHub-light foreground
const GITHUB_SCOPES: Record<string, Color> = {
  keyword: rgb(167, 29, 93),
  _storage: rgb(167, 29, 93),
  built_in: rgb(0, 134, 179),
  type: rgb(0, 134, 179),
  literal: rgb(0, 134, 179),
  number: rgb(0, 134, 179),
  string: rgb(24, 54, 145),
  title: rgb(121, 93, 163),
  'title.function': rgb(121, 93, 163),
  'title.class': rgb(0, 0, 0),
  'title.class.inherited': rgb(0, 0, 0),
  params: rgb(0, 134, 179),
  comment: rgb(150, 152, 150),
  meta: rgb(150, 152, 150),
  attr: rgb(0, 134, 179),
  attribute: rgb(0, 134, 179),
  variable: rgb(0, 134, 179),
  'variable.language': rgb(0, 134, 179),
  property: rgb(0, 134, 179),
  operator: rgb(167, 29, 93),
  punctuation: rgb(51, 51, 51),
  symbol: rgb(0, 134, 179),
  regexp: rgb(24, 54, 145),
  subst: rgb(51, 51, 51),
};

// Keywords that syntect scopes as storage.type rather than keyword.control.
const STORAGE_KEYWORDS = new Set([
  'const',
  'let',
  'var',
  'function',
  'class',
  'type',
  'interface',
  'enum',
  'namespace',
  'module',
  'def',
  'fn',
  'func',
  'struct',
  'trait',
  'impl',
]);

const ANSI_SCOPES: Record<string, Color> = {
  keyword: ansiIdx(13),
  _storage: ansiIdx(14),
  built_in: ansiIdx(14),
  type: ansiIdx(14),
  literal: ansiIdx(12),
  number: ansiIdx(12),
  string: ansiIdx(10),
  title: ansiIdx(11),
  'title.function': ansiIdx(11),
  'title.class': ansiIdx(11),
  comment: ansiIdx(8),
  meta: ansiIdx(8),
};

function buildTheme(themeName: string, mode: ColorMode): Theme {
  const isDark = themeName.includes('dark');
  const isAnsi = themeName.includes('ansi');
  const isDaltonized = themeName.includes('daltonized');
  const tc = mode === 'truecolor';

  if (isAnsi) {
    return {
      addLine: DEFAULT_BG,
      addWord: DEFAULT_BG,
      addDecoration: ansiIdx(10),
      deleteLine: DEFAULT_BG,
      deleteWord: DEFAULT_BG,
      deleteDecoration: ansiIdx(9),
      foreground: ansiIdx(7),
      background: DEFAULT_BG,
      scopes: ANSI_SCOPES,
    };
  }

  if (isDark) {
    const fg = rgb(248, 248, 242);
    const deleteLine = rgb(61, 1, 0);
    const deleteWord = rgb(92, 2, 0);
    const deleteDecoration = rgb(220, 90, 90);
    if (isDaltonized) {
      return {
        addLine: tc ? rgb(0, 27, 41) : ansiIdx(17),
        addWord: tc ? rgb(0, 48, 71) : ansiIdx(24),
        addDecoration: rgb(81, 160, 200),
        deleteLine,
        deleteWord,
        deleteDecoration,
        foreground: fg,
        background: DEFAULT_BG,
        scopes: MONOKAI_SCOPES,
      };
    }
    return {
      addLine: tc ? rgb(2, 40, 0) : ansiIdx(22),
      addWord: tc ? rgb(4, 71, 0) : ansiIdx(28),
      addDecoration: rgb(80, 200, 80),
      deleteLine,
      deleteWord,
      deleteDecoration,
      foreground: fg,
      background: DEFAULT_BG,
      scopes: MONOKAI_SCOPES,
    };
  }

  // light
  const fg = rgb(51, 51, 51);
  const deleteLine = rgb(255, 220, 220);
  const deleteWord = rgb(255, 199, 199);
  const deleteDecoration = rgb(207, 34, 46);
  if (isDaltonized) {
    return {
      addLine: rgb(219, 237, 255),
      addWord: rgb(179, 217, 255),
      addDecoration: rgb(36, 87, 138),
      deleteLine,
      deleteWord,
      deleteDecoration,
      foreground: fg,
      background: DEFAULT_BG,
      scopes: GITHUB_SCOPES,
    };
  }
  return {
    addLine: rgb(220, 255, 220),
    addWord: rgb(178, 255, 178),
    addDecoration: rgb(36, 138, 61),
    deleteLine,
    deleteWord,
    deleteDecoration,
    foreground: fg,
    background: DEFAULT_BG,
    scopes: GITHUB_SCOPES,
  };
}

function defaultStyle(theme: Theme): Style {
  return { foreground: theme.foreground, background: theme.background };
}

function lineBackground(marker: Marker, theme: Theme): Color {
  switch (marker) {
    case '+':
      return theme.addLine;
    case '-':
      return theme.deleteLine;
    case ' ':
      return theme.background;
    default:
      return theme.background;
  }
}

function wordBackground(marker: Marker, theme: Theme): Color {
  switch (marker) {
    case '+':
      return theme.addWord;
    case '-':
      return theme.deleteWord;
    case ' ':
      return theme.background;
    default:
      return theme.background;
  }
}

function decorationColor(marker: Marker, theme: Theme): Color {
  switch (marker) {
    case '+':
      return theme.addDecoration;
    case '-':
      return theme.deleteDecoration;
    case ' ':
      return theme.foreground;
    default:
      return theme.foreground;
  }
}

// ---------------------------------------------------------------------------
// Syntax highlighting via highlight.js
// ---------------------------------------------------------------------------

// hljs 10.x uses `kind`; 11.x uses `scope`. Handle both.
type HljsNode = {
  scope?: string;
  kind?: string;
  children: Array<HljsNode | string>;
};

const FILENAME_LANGS: Record<string, string> = {
  Dockerfile: 'dockerfile',
  Makefile: 'makefile',
  Rakefile: 'ruby',
  Gemfile: 'ruby',
  CMakeLists: 'cmake',
};

function detectLanguage(
  filePath: string,
  firstLine: string | null,
): string | null {
  const base = basename(filePath);
  const ext = extname(filePath).slice(1);

  const stem = base.split('.')[0] ?? '';
  const byName = FILENAME_LANGS[base] ?? FILENAME_LANGS[stem];
  const h = hljs();
  if (byName && h?.getLanguage(byName)) return byName;
  if (ext) {
    const lang = h?.getLanguage(ext);
    if (lang) return ext;
  }
  if (firstLine) {
    const line = firstLine.startsWith('\ufeff')
      ? firstLine.slice(1)
      : firstLine;
    if (line.startsWith('#!')) {
      if (line.includes('bash') || line.includes('/sh')) return 'bash';
      if (line.includes('python')) return 'python';
      if (line.includes('node')) return 'javascript';
      if (line.includes('ruby')) return 'ruby';
      if (line.includes('perl')) return 'perl';
    }
    if (line.startsWith('<?php')) return 'php';
    if (line.startsWith('<?xml')) return 'xml';
  }
  return null;
}

function scopeColor(
  scope: string | undefined,
  text: string,
  theme: Theme,
): Color {
  if (!scope) return theme.foreground;
  if (scope === 'keyword' && STORAGE_KEYWORDS.has(text.trim())) {
    return theme.scopes['_storage'] ?? theme.foreground;
  }
  return (
    theme.scopes[scope] ?? theme.scopes[scope.split('.')[0]] ?? theme.foreground
  );
}

type HighlightToken = readonly [scope: string | undefined, text: string];
type HighlightState = { lang: string | null; squares: number };

const HIGHLIGHT_CACHE = new LRUCache<string, HighlightToken[]>(
  HIGHLIGHT_CACHE_SIZE,
);

const MARKDOWN_SPECIAL_CHARS = '[`~<';
const MARKDOWN_EMBEDDED_TAG_RE = /<(?:script|style)(?=\s|>)/iu;

function countSpecialChars(
  code: string,
  start: number,
  specialChars: string | undefined,
): number {
  if (specialChars === undefined) return code.length - start;
  let count = 0;
  for (let i = start; i < code.length; i++) {
    if (specialChars.includes(code[i])) count++;
  }
  return count;
}

function estimateHighlightCost(code: string, lang: string): number {
  if (code.length <= MAX_HIGHLIGHT_LINE_LENGTH) return 0;
  let start = 0;
  while (start < code.length && code.charCodeAt(start) <= 32) {
    start++;
  }
  const specialChars =
    lang === 'markdown' && !MARKDOWN_EMBEDDED_TAG_RE.test(code)
      ? MARKDOWN_SPECIAL_CHARS
      : undefined;
  let cost = 0;
  if (start > MAX_HIGHLIGHT_LINE_LENGTH) {
    cost += start * start;
  }
  const restLen = code.length - start;
  if (restLen > MAX_HIGHLIGHT_LINE_LENGTH) {
    cost += countSpecialChars(code, start, specialChars) * restLen;
  }
  return cost;
}

function flattenHljsTokens(
  node: HljsNode | string,
  parentScope: string | undefined,
  out: HighlightToken[],
): void {
  if (typeof node === 'string') {
    out.push([parentScope, node]);
    return;
  }
  const scope = node.scope ?? node.kind ?? parentScope;
  for (const child of node.children) {
    flattenHljsTokens(child, scope, out);
  }
}

function tokensToBlocks(
  tokens: readonly HighlightToken[],
  theme: Theme,
): Block[] {
  const blocks: Block[] = new Array(tokens.length);
  for (let i = 0; i < tokens.length; i++) {
    const [scope, text] = tokens[i];
    blocks[i] = [
      {
        foreground: scopeColor(scope, text, theme),
        background: theme.background,
      },
      text,
    ];
  }
  return blocks;
}

export function clearHighlightCache(): void {
  HIGHLIGHT_CACHE.clear();
}

function hasRootNode(emitter: unknown): emitter is { rootNode: HljsNode } {
  return (
    typeof emitter === 'object' &&
    emitter !== null &&
    'rootNode' in emitter &&
    typeof emitter.rootNode === 'object' &&
    emitter.rootNode !== null &&
    'children' in emitter.rootNode
  );
}

let loggedEmitterShapeError = false;

function highlightLine(
  state: HighlightState,
  line: string,
  theme: Theme,
): Block[] {
  // syntect-parity: feed a trailing \n so line comments terminate, then strip
  const code = line + '\n';
  if (!state.lang) {
    return [[defaultStyle(theme), code]];
  }
  const h = hljs();
  if (!h) {
    return [[defaultStyle(theme), code]];
  }

  const cost = estimateHighlightCost(code, state.lang);
  if (cost > 0) {
    state.squares += cost;
    if (state.squares > HIGHLIGHT_QUADRATIC_BUDGET) {
      return [[defaultStyle(theme), code]];
    }
  }

  const cacheable = code.length <= MAX_HIGHLIGHT_LINE_LENGTH;
  const cacheKey = cacheable ? `${state.lang}\0${code}` : '';
  if (cacheable) {
    const cached = HIGHLIGHT_CACHE.get(cacheKey);
    if (cached !== undefined) {
      return tokensToBlocks(cached, theme);
    }
  }

  let result;
  try {
    result = h.highlight(code, {
      language: state.lang,
      ignoreIllegals: true,
    });
  } catch {
    // hljs throws on unknown language despite ignoreIllegals
    state.lang = null;
    return [[defaultStyle(theme), code]];
  }
  // hljs types vary across versions: emitter vs _emitter
  const emitter =
    (result as unknown as Record<string, unknown>)['emitter'] ??
    (result as unknown as Record<string, unknown>)['_emitter'];
  if (!hasRootNode(emitter)) {
    if (!loggedEmitterShapeError) {
      loggedEmitterShapeError = true;
      logError(
        new Error(
          `color-diff: hljs emitter shape mismatch (keys: ${Object.keys(emitter ?? {}).join(',')}). Syntax highlighting disabled.`,
        ),
      );
    }
    return [[defaultStyle(theme), code]];
  }
  const tokens: HighlightToken[] = [];
  flattenHljsTokens(emitter.rootNode, undefined, tokens);
  if (cacheable) {
    HIGHLIGHT_CACHE.set(cacheKey, tokens);
  }
  return tokensToBlocks(tokens, theme);
}

// ---------------------------------------------------------------------------
// Word diff
// ---------------------------------------------------------------------------

type Range = { start: number; end: number };

const CHANGE_THRESHOLD = 0.4;

function tokenize(text: string, maxTokens?: number): string[] | null {
  const tokens: string[] = [];
  let i = 0;
  while (i < text.length) {
    if (maxTokens !== undefined && tokens.length >= maxTokens) {
      return null;
    }
    const ch = text[i];
    if (/[\p{L}\p{N}_]/u.test(ch)) {
      let j = i + 1;
      while (j < text.length && /[\p{L}\p{N}_]/u.test(text[j])) j++;
      tokens.push(text.slice(i, j));
      i = j;
    } else if (/\s/.test(ch)) {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      tokens.push(text.slice(i, j));
      i = j;
    } else {
      const cp = text.codePointAt(i)!;
      const len = cp > 0xffff ? 2 : 1;
      tokens.push(text.slice(i, i + len));
      i += len;
    }
  }
  return tokens;
}

function findAdjacentPairs(markers: Marker[]): Array<[number, number]> {
  const pairs: Array<[number, number]> = [];
  let i = 0;
  while (i < markers.length) {
    if (markers[i] === '-') {
      const delStart = i;
      let delEnd = i;
      while (delEnd < markers.length && markers[delEnd] === '-') delEnd++;
      let addEnd = delEnd;
      while (addEnd < markers.length && markers[addEnd] === '+') addEnd++;
      const delCount = delEnd - delStart;
      const addCount = addEnd - delEnd;
      if (delCount > 0 && addCount > 0) {
        const n = Math.min(delCount, addCount);
        for (let k = 0; k < n; k++) {
          pairs.push([delStart + k, delEnd + k]);
        }
        i = addEnd;
      } else {
        i = delEnd;
      }
    } else {
      i++;
    }
  }
  return pairs;
}

function wordDiffStrings(oldStr: string, newStr: string): [Range[], Range[]] {
  if (
    oldStr.length > MAX_DIFF_LINE_LENGTH ||
    newStr.length > MAX_DIFF_LINE_LENGTH
  ) {
    return [[], []];
  }
  const oldTokens = tokenize(oldStr, MAX_WORD_DIFF_TOKENS);
  if (!oldTokens) return [[], []];
  const newTokens = tokenize(newStr, MAX_WORD_DIFF_TOKENS);
  if (!newTokens) return [[], []];
  const ops = diffArrays(oldTokens, newTokens);

  const totalLen = oldStr.length + newStr.length;
  let changedLen = 0;
  const oldRanges: Range[] = [];
  const newRanges: Range[] = [];
  let oldOff = 0;
  let newOff = 0;

  for (const op of ops) {
    const len = op.value.reduce((s, t) => s + t.length, 0);
    if (op.removed) {
      changedLen += len;
      oldRanges.push({ start: oldOff, end: oldOff + len });
      oldOff += len;
    } else if (op.added) {
      changedLen += len;
      newRanges.push({ start: newOff, end: newOff + len });
      newOff += len;
    } else {
      oldOff += len;
      newOff += len;
    }
  }

  if (totalLen > 0 && changedLen / totalLen > CHANGE_THRESHOLD) {
    return [[], []];
  }
  return [oldRanges, newRanges];
}

// ---------------------------------------------------------------------------
// Highlight (per-line transform pipeline)
// ---------------------------------------------------------------------------

type Highlight = {
  marker: Marker | null;
  lineNumber: number;
  lines: Block[][];
};

function removeNewlines(h: Highlight): void {
  h.lines = h.lines.map((line) =>
    line.flatMap(([style, text]) =>
      text
        .split('\n')
        .filter((p) => p.length > 0)
        .map((p): Block => [style, p]),
    ),
  );
}

function wrapText(h: Highlight, width: number, theme: Theme): void {
  const safeWidth = Math.max(1, width);
  const newLines: Block[][] = [];
  const lineWidths: number[] = [];

  for (const line of h.lines) {
    let cur: Block[] = [];
    let curW = 0;

    for (const [style, text] of line) {
      if (text.length === 0) continue;

      if (ASCII_PRINTABLE_RE.test(text)) {
        // Fast O(L) cursor slicing for printable ASCII (1 code unit === 1 cell)
        let pos = 0;
        const len = text.length;
        while (pos < len) {
          const remaining = safeWidth - curW;
          const avail = len - pos;
          if (avail <= remaining) {
            cur.push([style, pos === 0 ? text : text.slice(pos)]);
            curW += avail;
            pos = len;
          } else {
            if (remaining > 0) {
              cur.push([style, text.slice(pos, pos + remaining)]);
              curW += remaining;
              pos += remaining;
            }
            newLines.push(cur);
            lineWidths.push(curW);
            cur = [];
            curW = 0;
          }
        }
        continue;
      }

      // Single-pass O(L) grapheme cursor for Unicode / wide / control chars
      let segStart = 0;
      let segEnd = 0;
      for (const { segment, index } of GRAPHEME_SEGMENTER.segment(text)) {
        const cw = stringWidth(segment);
        if (curW + cw <= safeWidth) {
          segEnd = index + segment.length;
          curW += cw;
          continue;
        }
        if (segEnd > segStart) {
          cur.push([style, text.slice(segStart, segEnd)]);
          segStart = segEnd;
        }
        if (curW > 0) {
          newLines.push(cur);
          lineWidths.push(curW);
          cur = [];
          curW = 0;
        }
        if (cw > safeWidth) {
          cur.push([style, segment]);
          curW = cw;
          segStart = index + segment.length;
          segEnd = segStart;
        } else {
          segStart = index;
          segEnd = index + segment.length;
          curW = cw;
        }
      }
      if (segEnd > segStart) {
        cur.push([style, text.slice(segStart, segEnd)]);
      }
    }

    newLines.push(cur);
    lineWidths.push(curW);
  }
  h.lines = newLines;

  // Pad changed lines so background extends to edge
  if (h.marker && h.marker !== ' ') {
    const bg = lineBackground(h.marker, theme);
    const padStyle: Style = { foreground: theme.foreground, background: bg };
    for (let i = 0; i < h.lines.length; i++) {
      const curW = lineWidths[i];
      if (curW < safeWidth) {
        h.lines[i].push([padStyle, ' '.repeat(safeWidth - curW)]);
      }
    }
  }
}

function addLineNumber(
  h: Highlight,
  theme: Theme,
  maxDigits: number,
  fullDim: boolean,
): void {
  const style: Style = {
    foreground: h.marker ? decorationColor(h.marker, theme) : theme.foreground,
    background: h.marker ? lineBackground(h.marker, theme) : theme.background,
  };
  const shouldDim = h.marker === null || h.marker === ' ';
  for (let i = 0; i < h.lines.length; i++) {
    const prefix =
      i === 0
        ? ` ${String(h.lineNumber).padStart(maxDigits)} `
        : ' '.repeat(maxDigits + 2);
    const wrapped = shouldDim && !fullDim ? `${DIM}${prefix}${UNDIM}` : prefix;
    h.lines[i].unshift([style, wrapped]);
  }
}

function addMarker(h: Highlight, theme: Theme): void {
  if (!h.marker) return;
  const style: Style = {
    foreground: decorationColor(h.marker, theme),
    background: lineBackground(h.marker, theme),
  };
  for (const line of h.lines) {
    line.unshift([style, h.marker]);
  }
}

function dimContent(h: Highlight): void {
  for (const line of h.lines) {
    if (line.length > 0) {
      line[0][1] = DIM + line[0][1];
      const last = line.length - 1;
      line[last][1] = line[last][1] + UNDIM;
    }
  }
}

function applyBackground(h: Highlight, theme: Theme, ranges: Range[]): void {
  if (!h.marker) return;
  const lineBg = lineBackground(h.marker, theme);
  const wordBg = wordBackground(h.marker, theme);

  let rangeIdx = 0;
  let byteOff = 0;
  for (let li = 0; li < h.lines.length; li++) {
    const newLine: Block[] = [];
    for (const [style, text] of h.lines[li]) {
      const textStart = byteOff;
      const textEnd = byteOff + text.length;

      while (rangeIdx < ranges.length && ranges[rangeIdx].end <= textStart) {
        rangeIdx++;
      }
      if (rangeIdx >= ranges.length) {
        newLine.push([{ ...style, background: lineBg }, text]);
        byteOff = textEnd;
        continue;
      }

      let remaining = text;
      let pos = textStart;
      while (remaining.length > 0 && rangeIdx < ranges.length) {
        const r = ranges[rangeIdx];
        const inRange = pos >= r.start && pos < r.end;
        let next: number;
        if (inRange) {
          next = Math.min(r.end, textEnd);
        } else if (r.start > pos && r.start < textEnd) {
          next = r.start;
        } else {
          next = textEnd;
        }
        const segLen = next - pos;
        const seg = remaining.slice(0, segLen);
        newLine.push([
          { ...style, background: inRange ? wordBg : lineBg },
          seg,
        ]);
        remaining = remaining.slice(segLen);
        pos = next;
        if (pos >= r.end) rangeIdx++;
      }
      if (remaining.length > 0) {
        newLine.push([{ ...style, background: lineBg }, remaining]);
      }
      byteOff = textEnd;
    }
    h.lines[li] = newLine;
  }
}

function intoLines(
  h: Highlight,
  dim: boolean,
  skipBg: boolean,
  mode: ColorMode,
): string[] {
  return h.lines.map((line) => asTerminalEscaped(line, mode, skipBg, dim));
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function maxLineNumber(hunk: Hunk): number {
  const oldEnd = Math.max(0, hunk.oldStart + hunk.oldLines - 1);
  const newEnd = Math.max(0, hunk.newStart + hunk.newLines - 1);
  return Math.max(oldEnd, newEnd);
}

function parseMarker(s: string): Marker {
  return s === '+' || s === '-' ? s : ' ';
}

export class ColorDiff {
  private hunk: Hunk;
  private filePath: string;
  private firstLine: string | null;

  constructor(hunk: Hunk, firstLine: string | null, filePath: string) {
    this.hunk = hunk;
    this.filePath = filePath;
    this.firstLine = firstLine;
  }

  render(themeName: string, width: number, dim: boolean): string[] | null {
    const mode = detectColorMode(themeName);
    const theme = buildTheme(themeName, mode);
    const lang = detectLanguage(this.filePath, this.firstLine);
    const hlState: HighlightState = { lang, squares: 0 };

    const maxDigits = String(maxLineNumber(this.hunk)).length;
    let oldLine = this.hunk.oldStart;
    let newLine = this.hunk.newStart;
    const effectiveWidth = Math.max(1, width - maxDigits - 2 - 1);

    // First pass: assign markers + line numbers + pre-truncate overly long lines
    type Entry = {
      lineNumber: number;
      marker: Marker;
      code: string;
      truncatedChars: number;
    };
    const entries: Entry[] = this.hunk.lines.map((rawLine) => {
      const marker = parseMarker(rawLine.slice(0, 1));
      const { code, truncatedChars } = truncateDiffLine(rawLine.slice(1));
      let lineNumber: number;
      switch (marker) {
        case '+':
          lineNumber = newLine++;
          break;
        case '-':
          lineNumber = oldLine++;
          break;
        case ' ':
          lineNumber = newLine;
          oldLine++;
          newLine++;
          break;
        default:
          lineNumber = newLine;
          break;
      }
      return { lineNumber, marker, code, truncatedChars };
    });

    // Word-diff ranges (skip when dim — too loud)
    const ranges: Range[][] = entries.map(() => []);
    if (!dim) {
      const markers = entries.map((e) => e.marker);
      for (const [delIdx, addIdx] of findAdjacentPairs(markers)) {
        const [delR, addR] = wordDiffStrings(
          entries[delIdx].code,
          entries[addIdx].code,
        );
        ranges[delIdx] = delR;
        ranges[addIdx] = addR;
      }
    }

    // Second pass: highlight + transform pipeline
    const out: string[] = [];
    for (let i = 0; i < entries.length; i++) {
      const { lineNumber, marker, code, truncatedChars } = entries[i];
      const tokens: Block[] =
        marker === '-'
          ? [[defaultStyle(theme), code]]
          : highlightLine(hlState, code, theme);
      if (truncatedChars > 0) {
        tokens.push([
          defaultStyle(theme),
          formatTruncationSuffix(truncatedChars),
        ]);
      }

      const h: Highlight = { marker, lineNumber, lines: [tokens] };
      removeNewlines(h);
      applyBackground(h, theme, ranges[i]);
      wrapText(h, effectiveWidth, theme);
      if (mode === 'ansi' && marker === '-') {
        dimContent(h);
      }
      addMarker(h, theme);
      addLineNumber(h, theme, maxDigits, dim);
      out.push(...intoLines(h, dim, false, mode));
    }
    return out;
  }
}

export class ColorFile {
  private code: string;
  private filePath: string;

  constructor(code: string, filePath: string) {
    this.code = code;
    this.filePath = filePath;
  }

  render(themeName: string, width: number, dim: boolean): string[] | null {
    const mode = detectColorMode(themeName);
    const theme = buildTheme(themeName, mode);
    const lines = this.code.split('\n');
    // Rust .lines() drops trailing empty line from trailing \n
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    const firstLine = lines[0] ?? null;
    const lang = detectLanguage(this.filePath, firstLine);
    const hlState: HighlightState = { lang, squares: 0 };

    const maxDigits = String(lines.length).length;
    const effectiveWidth = Math.max(1, width - maxDigits - 2);

    const out: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const { code, truncatedChars } = truncateDiffLine(lines[i]);
      const tokens = highlightLine(hlState, code, theme);
      if (truncatedChars > 0) {
        tokens.push([
          defaultStyle(theme),
          formatTruncationSuffix(truncatedChars),
        ]);
      }
      const h: Highlight = { marker: null, lineNumber: i + 1, lines: [tokens] };
      removeNewlines(h);
      wrapText(h, effectiveWidth, theme);
      addLineNumber(h, theme, maxDigits, dim);
      out.push(...intoLines(h, dim, true, mode));
    }
    return out;
  }
}
