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

function usesLiveScaleToken(value: string, relPath: string): boolean {
  if (/--web-shell-text-(?:3xs|2xs|xs|sm|base|md|lg|code)\b/.test(value)) {
    return true;
  }
  if (
    relPath === 'care-mode/care-mode.css' &&
    value.includes('--web-shell-care-font-scale')
  ) {
    return true;
  }
  if (!value.includes('--web-shell-font-scale')) {
    return false;
  }
  // Reject multiplier bypasses on either side of `*` whose numeric factor is
  // zero, including equivalent spellings such as `0px`, `0%`, `0e0`, and
  // `-0.0`, e.g. `calc(12px + 0e0 * var(--web-shell-font-scale, 1))`.
  const stripped = stripZeroScaleMultipliers(value);
  return stripped.includes('--web-shell-font-scale');
}

function isZeroFactor(token: string): boolean {
  const numeric = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/i.exec(token);
  return numeric !== null && Number(numeric[0]) === 0;
}

function stripZeroScaleMultipliers(value: string): string {
  const left =
    /([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?[a-z%]*)\s*\*\s*var\(\s*--web-shell-font-scale\b[^)]*\)/gi;
  const right =
    /var\(\s*--web-shell-font-scale\b[^)]*\)\s*\*\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?[a-z%]*)/gi;
  return value
    .replace(left, (match: string, factor: string) =>
      isZeroFactor(factor) ? '' : match,
    )
    .replace(right, (match: string, factor: string) =>
      isZeroFactor(factor) ? '' : match,
    );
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
  if (depth >= 8 || !value.includes('var(')) {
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

  let result = '';
  let cursor = 0;
  while (cursor < value.length) {
    const start = value.indexOf('var(', cursor);
    if (start === -1) {
      result += value.slice(cursor);
      break;
    }
    result += value.slice(cursor, start);
    let index = start + 4;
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
      break;
    }
    const args = splitTopLevelCommas(value.slice(start + 4, index));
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
  }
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
});
