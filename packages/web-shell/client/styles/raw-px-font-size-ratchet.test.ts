/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import postcss, { type Declaration } from 'postcss';
import { describe, expect, it } from 'vitest';

const CLIENT_ROOT = fileURLToPath(new URL('..', import.meta.url));
const RATCHET_PATH = fileURLToPath(
  new URL('./raw-px-font-size-ratchet.json', import.meta.url),
);

/**
 * Infrastructure stylesheets with explicit root/media-query font-size rules:
 * - `styles/preflight.css`: binds root font-size to `--web-shell-text-base` and
 *   resets descendants via `font: inherit`.
 * - `styles/globals.css`: defines `--web-shell-text-*` tokens and the iOS
 *   Safari 16px anti-zoom rule `max(16px, var(--web-shell-text-base, 14px))`.
 */
const EXEMPT_ROOT_STYLESHEETS = new Set([
  'styles/preflight.css',
  'styles/globals.css',
]);

const CSS_WIDE_KEYWORDS = new Set([
  'inherit',
  'initial',
  'unset',
  'revert',
  'revert-layer',
]);

interface RawPxViolation {
  line: number;
  selector: string;
  prop: string;
  value: string;
}

interface RatchetFile {
  description: string;
  files: Record<string, number>;
}

function listClientCssFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) {
      continue;
    }
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listClientCssFiles(fullPath));
    } else if (entry.name.endsWith('.css')) {
      results.push(fullPath);
    }
  }
  return results.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

const LIVE_SCALE_TEXT_TOKEN =
  /^--web-shell-text-(?:3xs|2xs|xs|sm|base|md|lg|code)$/;

function isLiveScaleIdentifier(ident: string, relPath: string): boolean {
  return (
    ident === '--web-shell-font-scale' ||
    LIVE_SCALE_TEXT_TOKEN.test(ident) ||
    (relPath === 'care-mode/care-mode.css' &&
      ident === '--web-shell-care-font-scale')
  );
}

type CalcToken =
  | { kind: 'num'; value: number }
  | { kind: 'ident'; value: string }
  | { kind: 'symbol'; value: string };

type CalcNode =
  | { kind: 'num'; value: number }
  | { kind: 'ident'; value: string }
  | { kind: 'call'; name: string; args: CalcNode[] }
  | { kind: 'group'; node: CalcNode }
  | { kind: 'neg'; node: CalcNode }
  | { kind: 'add'; items: CalcNode[] }
  | { kind: 'mul'; items: CalcNode[] }
  | { kind: 'unknown' };

function tokenizeCalcExpression(value: string): CalcToken[] {
  const tokens: CalcToken[] = [];
  let index = 0;
  while (index < value.length) {
    const ch = value[index]!;
    if (/\s/.test(ch)) {
      index += 1;
      continue;
    }
    if ('(),*/+'.includes(ch)) {
      tokens.push({ kind: 'symbol', value: ch });
      index += 1;
      continue;
    }
    if (ch === '.' || /\d/.test(ch)) {
      const match = /^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/i.exec(
        value.slice(index),
      );
      if (match) {
        index += match[0].length;
        while (index < value.length && /[a-zA-Z%]/.test(value[index]!)) {
          index += 1;
        }
        tokens.push({ kind: 'num', value: Number(match[0]) });
        continue;
      }
    }
    if (ch === '-' || /[a-zA-Z_]/.test(ch)) {
      const match = /^-?[a-zA-Z_-][a-zA-Z0-9_-]*/.exec(value.slice(index));
      if (match && (ch !== '-' || match[0].length > 1)) {
        tokens.push({ kind: 'ident', value: match[0] });
        index += match[0].length;
        continue;
      }
    }
    tokens.push({ kind: 'symbol', value: ch });
    index += 1;
  }
  return tokens;
}

interface CalcParserState {
  index: number;
}

function parseCalcFactor(
  tokens: CalcToken[],
  state: CalcParserState,
): CalcNode | null {
  const token = tokens[state.index];
  if (!token) return null;
  if (token.kind === 'symbol') {
    if (token.value === '+' || token.value === '-') {
      state.index += 1;
      const inner = parseCalcFactor(tokens, state);
      return inner ? { kind: 'neg', node: inner } : null;
    }
    if (token.value === '(') {
      state.index += 1;
      const inner = parseCalcSum(tokens, state);
      if (
        tokens[state.index]?.kind === 'symbol' &&
        tokens[state.index]!.value === ')'
      ) {
        state.index += 1;
      }
      return inner ? { kind: 'group', node: inner } : { kind: 'unknown' };
    }
    return null;
  }
  if (token.kind === 'num') {
    state.index += 1;
    return { kind: 'num', value: token.value };
  }
  state.index += 1;
  const next = tokens[state.index];
  if (next && next.kind === 'symbol' && next.value === '(') {
    state.index += 1;
    const args: CalcNode[] = [];
    while (state.index < tokens.length) {
      const current = tokens[state.index]!;
      if (current.kind === 'symbol' && current.value === ')') {
        state.index += 1;
        break;
      }
      if (current.kind === 'symbol' && current.value === ',') {
        state.index += 1;
        continue;
      }
      const before = state.index;
      const arg = parseCalcSum(tokens, state);
      if (arg) args.push(arg);
      if (state.index === before) state.index += 1;
    }
    return { kind: 'call', name: token.value, args };
  }
  return { kind: 'ident', value: token.value };
}

function parseCalcProduct(
  tokens: CalcToken[],
  state: CalcParserState,
): CalcNode | null {
  const first = parseCalcFactor(tokens, state);
  if (!first) return null;
  const items: CalcNode[] = [first];
  while (true) {
    const token = tokens[state.index];
    if (
      !token ||
      token.kind !== 'symbol' ||
      (token.value !== '*' && token.value !== '/')
    ) {
      break;
    }
    state.index += 1;
    const next = parseCalcFactor(tokens, state);
    if (!next) break;
    items.push(next);
  }
  return items.length === 1 ? items[0]! : { kind: 'mul', items };
}

function parseCalcSum(
  tokens: CalcToken[],
  state: CalcParserState,
): CalcNode | null {
  const first = parseCalcProduct(tokens, state);
  if (!first) return null;
  const items: CalcNode[] = [first];
  while (true) {
    const token = tokens[state.index];
    if (
      !token ||
      token.kind !== 'symbol' ||
      (token.value !== '+' && token.value !== '-')
    ) {
      break;
    }
    state.index += 1;
    const next = parseCalcProduct(tokens, state);
    if (!next) break;
    items.push(next);
  }
  return items.length === 1 ? items[0]! : { kind: 'add', items };
}

function isZeroCalcNode(node: CalcNode): boolean {
  switch (node.kind) {
    case 'num':
      return node.value === 0;
    case 'neg':
    case 'group':
      return isZeroCalcNode(node.node);
    case 'mul':
      return node.items.some(isZeroCalcNode);
    case 'add':
      return node.items.every(isZeroCalcNode);
    case 'call':
      return (
        node.name.toLowerCase() === 'calc' &&
        node.args.length === 1 &&
        isZeroCalcNode(node.args[0]!)
      );
    default:
      return false;
  }
}

function calcNodeUsesLiveScale(node: CalcNode, relPath: string): boolean {
  switch (node.kind) {
    case 'num':
      return false;
    case 'ident':
      return isLiveScaleIdentifier(node.value, relPath);
    case 'group':
    case 'neg':
      return calcNodeUsesLiveScale(node.node, relPath);
    case 'call':
      return node.args.some((arg) => calcNodeUsesLiveScale(arg, relPath));
    case 'add':
      return node.items.some((item) => calcNodeUsesLiveScale(item, relPath));
    case 'mul':
      if (node.items.some(isZeroCalcNode)) {
        return false;
      }
      return node.items.some((item) => calcNodeUsesLiveScale(item, relPath));
    default:
      return false;
  }
}

function expressionUsesLiveScale(value: string, relPath: string): boolean {
  const tokens = tokenizeCalcExpression(value);
  const state: CalcParserState = { index: 0 };
  let result = false;
  while (state.index < tokens.length) {
    const before = state.index;
    const node = parseCalcSum(tokens, state);
    if (node && calcNodeUsesLiveScale(node, relPath)) {
      result = true;
    }
    if (state.index === before) state.index += 1;
  }
  return result;
}

function usesLiveScaleToken(value: string, relPath: string): boolean {
  const hasScaleReference =
    /--web-shell-(?:text-(?:3xs|2xs|xs|sm|base|md|lg|code)\b|font-scale\b)/.test(
      value,
    ) ||
    (relPath === 'care-mode/care-mode.css' &&
      value.includes('--web-shell-care-font-scale'));
  if (!hasScaleReference) {
    return false;
  }
  // Reject multiplier bypasses where a zero factor anywhere in the product
  // collapses the scale token, including parenthesized (`(0px)`) and
  // non-adjacent (`var(...) * 1px * 0`) products.
  return expressionUsesLiveScale(value, relPath);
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

function expandSameRuleCustomProperties(
  decl: Declaration,
  value: string,
  depth = 0,
): string {
  if (depth >= 8 || !/var\(/i.test(value)) {
    return value;
  }
  const parent = decl.parent;
  if (!parent || parent.type !== 'rule') {
    return value;
  }
  const customProperties = new Map<string, string>();
  for (const node of parent.nodes) {
    if (node.type === 'decl' && node !== decl && node.prop.startsWith('--')) {
      customProperties.set(node.prop, node.value);
    }
  }
  if (customProperties.size === 0) {
    return value;
  }

  // CSS function names are ASCII case-insensitive (`VAR()` is valid CSS);
  // custom property names remain case-sensitive.
  const varPattern = /var\(/gi;
  let result = '';
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = varPattern.exec(value)) !== null) {
    const start = match.index;
    result += value.slice(cursor, start);
    let index = start + match[0].length;
    let nested = 0;
    for (; index < value.length; index += 1) {
      if (value[index] === '(') {
        nested += 1;
      } else if (value[index] === ')') {
        if (nested === 0) break;
        nested -= 1;
      }
    }
    if (index >= value.length) {
      result += value.slice(start);
      cursor = value.length;
      break;
    }
    const args = splitTopLevelCommas(
      value.slice(start + match[0].length, index),
    );
    const name = args[0] ?? '';
    if (!customProperties.has(name)) {
      // Undefined in this rule (tokens, inherited variables, fallbacks): keep
      // the original `var(...)` so token/fallback px checks still see it.
      result += value.slice(start, index + 1);
    } else {
      result += expandSameRuleCustomProperties(
        decl,
        customProperties.get(name)!,
        depth + 1,
      );
    }
    cursor = index + 1;
    varPattern.lastIndex = cursor;
  }
  result += value.slice(cursor);
  return result;
}

function findRawPxFontSizeViolations(
  css: string,
  relPath: string,
): RawPxViolation[] {
  const root = postcss.parse(css);
  const violations: RawPxViolation[] = [];

  root.walkDecls((decl) => {
    const prop = decl.prop.toLowerCase();
    if (prop !== 'font-size' && prop !== 'font') {
      return;
    }
    const normalized = decl.value.replace(/\s+/g, ' ').trim();
    const resolved = expandSameRuleCustomProperties(decl, normalized);
    if (
      CSS_WIDE_KEYWORDS.has(normalized.toLowerCase()) ||
      CSS_WIDE_KEYWORDS.has(resolved.toLowerCase())
    ) {
      return;
    }
    // Same-rule custom properties may hide the px literal (`--size: 12px;
    // font-size: var(--size)`); cross-rule/inherited properties are out of
    // scope for this static guard.
    if (!/\b\d+(?:\.\d+)?px\b/i.test(resolved)) {
      return;
    }
    if (usesLiveScaleToken(resolved, relPath)) {
      return;
    }
    const parent = decl.parent;
    const selector =
      parent && parent.type === 'rule'
        ? parent.selector.replace(/\s+/g, ' ').trim()
        : '<root>';
    violations.push({
      line: decl.source?.start?.line ?? 0,
      selector,
      prop: decl.prop,
      value:
        resolved === normalized
          ? normalized
          : `${normalized} (resolved: ${resolved})`,
    });
  });

  return violations;
}

function loadRatchet(): RatchetFile {
  return JSON.parse(readFileSync(RATCHET_PATH, 'utf8')) as RatchetFile;
}

describe('raw-px font-size ratchet guard across packages/web-shell/client', () => {
  it('blocks new raw-px font-size declarations in all CSS files (upper-bound legacy ratchet)', () => {
    const ratchet = loadRatchet();
    const cssFiles = listClientCssFiles(CLIENT_ROOT);
    expect(cssFiles.length).toBeGreaterThan(0);

    const failures: string[] = [];

    for (const fullPath of cssFiles) {
      const relPath = relative(CLIENT_ROOT, fullPath).replace(/\\/g, '/');
      if (EXEMPT_ROOT_STYLESHEETS.has(relPath)) {
        continue;
      }
      const violations = findRawPxFontSizeViolations(
        readFileSync(fullPath, 'utf8'),
        relPath,
      );
      const allowedMax = ratchet.files[relPath] ?? 0;

      if (violations.length > allowedMax) {
        const samples = violations
          .slice(0, 5)
          .map((v) => `  L${v.line} ${v.selector} { ${v.prop}: ${v.value}; }`)
          .join('\n');
        const extra =
          violations.length > 5
            ? `\n  ... and ${violations.length - 5} more`
            : '';
        failures.push(
          `${relPath}: found ${violations.length} raw-px font-size declaration(s), allowed max is ${allowedMax}.\n` +
            `Use var(--web-shell-text-*, calc(<px> * var(--web-shell-font-scale, 1))) instead:\n${samples}${extra}`,
        );
      }
    }

    expect(failures.join('\n\n')).toBe('');
  });

  it('keeps exempt infrastructure stylesheets free of unscaled raw-px font-size rules', () => {
    for (const relPath of EXEMPT_ROOT_STYLESHEETS) {
      const fullPath = join(CLIENT_ROOT, relPath);
      expect(existsSync(fullPath), `${relPath} must exist`).toBe(true);
      const violations = findRawPxFontSizeViolations(
        readFileSync(fullPath, 'utf8'),
        relPath,
      );
      expect(
        violations,
        `${relPath} must not add unscaled raw-px font-size declarations`,
      ).toEqual([]);
    }
  });

  it('keeps raw-px-font-size-ratchet.json healthy (existing files, positive integer caps, sorted keys)', () => {
    const ratchet = loadRatchet();
    const keys = Object.keys(ratchet.files);
    const sorted = [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    expect(keys).toEqual(sorted);

    for (const [relPath, allowedMax] of Object.entries(ratchet.files)) {
      const fullPath = join(CLIENT_ROOT, relPath);
      expect(
        existsSync(fullPath),
        `Stale ratchet entry (file does not exist): ${relPath}`,
      ).toBe(true);
      expect(
        EXEMPT_ROOT_STYLESHEETS.has(relPath),
        `Exempt file must not appear in legacy ratchet: ${relPath}`,
      ).toBe(false);
      expect(
        Number.isInteger(allowedMax) && allowedMax > 0,
        `Ratchet cap for ${relPath} must be a positive integer (remove entry once cleaned to 0), got ${String(allowedMax)}`,
      ).toBe(true);
    }
  });

  it('detects raw-px font-size, font shorthand, zero-multiplier, and same-rule custom-property bypasses while allowing scaled tokens', () => {
    expect(
      findRawPxFontSizeViolations(
        '.a { font-size: 11px; } .b { FONT-SIZE: 13.5px; } .c { font-size: clamp(20px, 2vw, 28px); } .d { font: 600 12px/1.4 sans-serif; } .e { font-size: calc(12px + 0px * var(--web-shell-font-scale, 1)); } .f { font-size: calc(12px + var(--web-shell-font-scale, 1) * 0px); } .g { --probe-size: 12px; font-size: var(--probe-size); } .h { font-size: calc(12px + 0e0 * var(--web-shell-font-scale, 1)); } .i { font-size: calc(12px + var(--web-shell-font-scale, 1) * 0%); } .j { --nested-size: var(--probe-size); --probe-size: 12px; font-size: var(--nested-size); }',
        'components/Example.module.css',
      ).map((v) => v.selector),
    ).toEqual(['.a', '.b', '.c', '.d', '.e', '.f', '.g', '.h', '.i', '.j']);

    expect(
      findRawPxFontSizeViolations(
        '.ok1 { font-size: var(--web-shell-text-xs, calc(12px * var(--web-shell-font-scale, 1))); } .ok2 { font-size: max(16px, var(--web-shell-text-base, 14px)); } .ok3 { font-size: clamp(18px, calc(18px * var(--web-shell-font-scale, 1)), 26px); } .ok4 { font: inherit; } .ok5 { font-size: 1.2em; } .ok6 { --scaled-size: calc(12px * var(--web-shell-font-scale, 1)); font-size: var(--scaled-size); } .ok7 { font-size: calc(12px + var(--web-shell-font-scale, 1) * 1px); }',
        'components/Example.module.css',
      ),
    ).toEqual([]);

    // --web-shell-care-font-scale is allowed only inside care-mode/care-mode.css.
    expect(
      findRawPxFontSizeViolations(
        '.care { font-size: calc(14px * var(--web-shell-care-font-scale)); }',
        'care-mode/care-mode.css',
      ),
    ).toEqual([]);
    expect(
      findRawPxFontSizeViolations(
        '.leak { font-size: calc(14px * var(--web-shell-care-font-scale)); }',
        'components/Other.module.css',
      ).map((v) => v.selector),
    ).toEqual(['.leak']);
  });

  it('rejects case-insensitive VAR() and parenthesized or non-adjacent zero-multiplier bypasses', () => {
    expect(
      findRawPxFontSizeViolations(
        '.upper { --probe-size: 12px; font-size: VAR(--probe-size); } .upper-nested { --upper-nested-size: VAR(--upper-probe-size); --upper-probe-size: 12px; font-size: VAR(--upper-nested-size); } .upper-fallback { font-size: VAR(undefined-probe-size, 12px); } .paren-left { font-size: calc(12px + (0px) * var(--web-shell-font-scale, 1)); } .paren-right { font-size: calc(12px + var(--web-shell-font-scale, 1) * (0px)); } .zero-chain { font-size: calc(12px + var(--web-shell-font-scale, 1) * 1px * 0); } .zero-chain-left { font-size: calc(12px + 1px * var(--web-shell-font-scale, 1) * 0); } .token-zero { font-size: calc(var(--web-shell-text-xs, 12px) * 0); }',
        'components/Example.module.css',
      ).map((v) => v.selector),
    ).toEqual([
      '.upper',
      '.upper-nested',
      '.upper-fallback',
      '.paren-left',
      '.paren-right',
      '.zero-chain',
      '.zero-chain-left',
      '.token-zero',
    ]);

    expect(
      findRawPxFontSizeViolations(
        '.ok-upper-scaled { --probe-size: calc(12px * var(--web-shell-font-scale, 1)); font-size: VAR(--probe-size); } .ok-upper-scale-var { font-size: calc(12px * VAR(--web-shell-font-scale, 1)); } .ok-paren-nonzero { font-size: calc(12px + var(--web-shell-font-scale, 1) * (1px)); } .ok-parenthesized-sum { font-size: calc((12px + 4px) * var(--web-shell-font-scale, 1)); }',
        'components/Example.module.css',
      ),
    ).toEqual([]);
  });
});
