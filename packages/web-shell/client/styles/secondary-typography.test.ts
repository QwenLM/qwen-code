/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { describe, expect, it } from 'vitest';
import { splitTopLevelCommas } from './css-test-helpers';

const SCOPED_SECONDARY_STYLESHEETS = [
  '../components/messages/tools/ToolChrome.module.css',
  '../components/messages/tools/DiffView.module.css',
  '../components/messages/tools/SubAgentPanel.module.css',
  '../components/messages/tools/ParallelAgentsGroup.module.css',
  '../components/messages/EnhancedMarkdownTable.module.css',
  '../components/dialogs/DialogPrimitives.module.css',
  '../components/dialogs/DialogShell.module.css',
  '../components/dialogs/ModelDialog.module.css',
  '../components/dialogs/HelpDialog.module.css',
  '../components/dialogs/DaemonStatusDialog.module.css',
  '../components/dialogs/ApprovalModeDialog.module.css',
  '../components/dialogs/RewindDialog.module.css',
  '../components/ChatContextHeader.module.css',
  '../components/ComposerUsageStats.module.css',
  '../components/ComposerTaskChips.module.css',
  '../components/MessageTimestamp.module.css',
  '../components/TurnCollapseRow.module.css',
  '../components/artifacts/ArtifactPanel.module.css',
  '../components/artifacts/ArtifactsListPanel.module.css',
  '../components/artifacts/ContextUsagePanel.module.css',
  '../components/artifacts/TokenUsagePanel.module.css',
  '../components/artifacts/TokenUsageTrend.module.css',
  '../components/changes/UnifiedChangesPanel.module.css',
  '../components/changes/GitDiffHunks.module.css',
  '../components/panels/EnvironmentPanel.module.css',
  '../components/panels/TodoPanel.module.css',
  '../components/SessionOverviewPanel.module.css',
  '../components/dialogs/ScheduledTasksDialog.module.css',
  '../components/workflow/SessionWorkflowInspector.module.css',
  '../components/channels/ChannelEditorDialog.module.css',
  '../components/channels/ChannelsManagerPage.module.css',
  '../components/BranchPickerPopover.module.css',
  '../components/GitModePopover.module.css',
  '../components/dialogs/UsageDashboardTab.module.css',
  '../components/tasks/tasks-detail.module.css',
  '../components/dialogs/GitHubPrDetailView.module.css',
  '../components/dialogs/GitHubPrsDialog.module.css',
  '../components/dialogs/GoalsDialog.module.css',
  '../components/dialogs/GitDialog.module.css',
  '../components/dialogs/GitLogDialog.module.css',
  '../components/dialogs/worktree-cleanup/WorktreeCleanup.module.css',
  '../components/artifacts/CodeReviewArtifactDetail.module.css',
  '../components/workspace-agents/ThreadsPage.module.css',
  '../components/managed/ManagedLocalOpsCard.module.css',
] as const;

// Non-text decorative status glyphs (role="img") are exempt from the >= 12px
// text floor, but their font-size must still scale with --web-shell-font-scale.
const DECORATIVE_ICON_FONT_ALLOWLIST = new Set([
  "../components/messages/tools/ParallelAgentsGroup.module.css::.row[data-agent-status='active'] .rowStatus",
]);

const CSS_WIDE_KEYWORDS = new Set([
  'inherit',
  'initial',
  'unset',
  'revert',
  'revert-layer',
]);

type CssLength = { value: number; unit: 'px' | null };

// Evaluate the contract at the narrowest supported mobile viewport so vw-based
// sizes cannot hide sub-12px text behind a wider reference.
const CSS_REFERENCE_VIEWPORT_WIDTH_PX = 320;

const TEXT_TOKEN_BASE_PX = new Map<string, number>();
postcss
  .parse(
    readFileSync(
      fileURLToPath(new URL('./globals.css', import.meta.url)),
      'utf8',
    ),
  )
  .walkDecls(/^--web-shell-text-(?:3xs|2xs|xs|sm|base|md|lg|code)$/, (decl) => {
    const px = /\b(\d+(?:\.\d+)?)px\b/i.exec(decl.value);
    if (px) TEXT_TOKEN_BASE_PX.set(decl.prop, parseFloat(px[1]!));
  });

function parseFunctionCall(
  input: string,
): { name: string; body: string } | null {
  const trimmed = input.trim();
  const match = /^([a-zA-Z-]+)\(([\s\S]*)\)$/.exec(trimmed);
  if (!match) return null;
  let depth = 0;
  const nameLen = match[1]!.length;
  for (let i = nameLen; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0 && i !== trimmed.length - 1) return null;
    }
  }
  if (depth !== 0) return null;
  return { name: match[1]!.toLowerCase(), body: match[2]!.trim() };
}

function evaluateCssLength(input: string, scale = 1): CssLength {
  const value = input.replace(/\s+/g, ' ').trim();
  if (!value) throw new Error('Empty CSS length value');
  const call = parseFunctionCall(value);
  if (call) {
    if (call.name === 'var') {
      const args = splitTopLevelCommas(call.body);
      const varName = args[0]?.trim();
      if (!varName || !/^--[\w-]+$/.test(varName)) {
        throw new Error(`Unsupported var() syntax: ${value}`);
      }
      if (varName === '--web-shell-font-scale') {
        return { value: scale, unit: null };
      }
      if (TEXT_TOKEN_BASE_PX.has(varName)) {
        return { value: TEXT_TOKEN_BASE_PX.get(varName)! * scale, unit: 'px' };
      }
      if (varName.startsWith('--web-shell-text-')) {
        throw new Error(`Unknown --web-shell-text-* token: ${varName}`);
      }
      if (args.length < 2) {
        throw new Error(
          `Cannot evaluate ${varName} at scale ${scale} without fallback`,
        );
      }
      return evaluateCssLength(args.slice(1).join(','), scale);
    }
    if (call.name === 'calc') {
      return evaluateCalcExpression(call.body, scale);
    }
    if (call.name === 'clamp' || call.name === 'min' || call.name === 'max') {
      const args = splitTopLevelCommas(call.body).map((arg) =>
        evaluateCssLength(arg, scale),
      );
      const unit = args[0]!.unit;
      if (args.some((arg) => arg.unit !== unit)) {
        throw new Error(`Mixed units in ${value}`);
      }
      const nums = args.map((arg) => arg.value);
      if (call.name === 'clamp') {
        if (nums.length !== 3) {
          throw new Error(`clamp() needs 3 arguments: ${value}`);
        }
        const [min, val, max] = nums as [number, number, number];
        return { value: Math.min(Math.max(val, min), max), unit };
      }
      return {
        value: call.name === 'min' ? Math.min(...nums) : Math.max(...nums),
        unit,
      };
    }
    throw new Error(`Unsupported CSS function in length: ${value}`);
  }
  const number = /^(\d+(?:\.\d+)?)(px|vw)?$/i.exec(value);
  if (!number) throw new Error(`Unsupported CSS length value: ${value}`);
  const unit = number[2]?.toLowerCase();
  return {
    value:
      parseFloat(number[1]!) *
      (unit === 'vw' ? CSS_REFERENCE_VIEWPORT_WIDTH_PX / 100 : 1),
    unit: unit ? 'px' : null,
  };
}

function evaluateCalcExpression(expression: string, scale = 1): CssLength {
  const src = expression;
  let index = 0;

  function skipWhitespace(): void {
    while (index < src.length && /\s/.test(src[index]!)) index += 1;
  }

  function peek(): string {
    skipWhitespace();
    return src[index] ?? '';
  }

  function parseAddSub(): CssLength {
    let left = parseMulDiv();
    for (;;) {
      const operator = peek();
      if (operator !== '+' && operator !== '-') break;
      index += 1;
      const right = parseMulDiv();
      if (left.unit !== right.unit) {
        throw new Error(`Incompatible units in calc(${src})`);
      }
      left = {
        value:
          operator === '+'
            ? left.value + right.value
            : left.value - right.value,
        unit: left.unit,
      };
    }
    return left;
  }

  function parseMulDiv(): CssLength {
    let left = parseUnary();
    for (;;) {
      const operator = peek();
      if (operator !== '*' && operator !== '/') break;
      index += 1;
      const right = parseUnary();
      if (operator === '*') {
        if (left.unit !== null && right.unit !== null) {
          throw new Error(`Unsupported length multiplication in calc(${src})`);
        }
        left = {
          value: left.value * right.value,
          unit: left.unit ?? right.unit,
        };
      } else {
        if (right.unit !== null) {
          throw new Error(`Cannot divide by a length in calc(${src})`);
        }
        if (right.value === 0) {
          throw new Error(`Division by zero in calc(${src})`);
        }
        left = { value: left.value / right.value, unit: left.unit };
      }
    }
    return left;
  }

  function parseUnary(): CssLength {
    const prefix = peek();
    if (prefix === '+' || prefix === '-') {
      index += 1;
      const operand = parseUnary();
      return {
        value: prefix === '-' ? -operand.value : operand.value,
        unit: operand.unit,
      };
    }
    return parsePrimary();
  }

  function parsePrimary(): CssLength {
    skipWhitespace();
    const ch = src[index];
    if (ch === '(') {
      index += 1;
      const inner = parseAddSub();
      skipWhitespace();
      if (src[index] !== ')') {
        throw new Error(`Unbalanced parentheses in calc(${src})`);
      }
      index += 1;
      return inner;
    }
    if (ch !== undefined && /[a-zA-Z]/.test(ch)) {
      const start = index;
      while (index < src.length && /[a-zA-Z0-9_-]/.test(src[index]!)) {
        index += 1;
      }
      if (src[index] === '(') {
        let depth = 0;
        let end = -1;
        for (let i = index; i < src.length; i += 1) {
          if (src[i] === '(') depth += 1;
          else if (src[i] === ')') {
            depth -= 1;
            if (depth === 0) {
              end = i;
              break;
            }
          }
        }
        if (end === -1) {
          throw new Error(`Unbalanced function in calc(${src})`);
        }
        const functionText = src.slice(start, end + 1);
        index = end + 1;
        return evaluateCssLength(functionText, scale);
      }
      throw new Error(`Unsupported identifier in calc(${src})`);
    }
    const numberMatch = /^\d+(?:\.\d+)?/.exec(src.slice(index));
    if (!numberMatch) {
      throw new Error(`Unrecognized calc token in calc(${src}) at ${index}`);
    }
    index += numberMatch[0].length;
    let unit: 'px' | null = null;
    let factor = 1;
    if (
      src.slice(index, index + 2).toLowerCase() === 'px' &&
      !/[a-zA-Z%]/.test(src[index + 2] ?? '')
    ) {
      unit = 'px';
      index += 2;
    } else if (
      src.slice(index, index + 2).toLowerCase() === 'vw' &&
      !/[a-zA-Z%]/.test(src[index + 2] ?? '')
    ) {
      unit = 'px';
      factor = CSS_REFERENCE_VIEWPORT_WIDTH_PX / 100;
      index += 2;
    } else if (/[a-zA-Z%]/.test(src[index] ?? '')) {
      throw new Error(`Unsupported unit in calc(${src}) at ${index}`);
    }
    return { value: parseFloat(numberMatch[0]) * factor, unit };
  }

  const result = parseAddSub();
  skipWhitespace();
  if (index !== src.length) {
    throw new Error(`Unexpected trailing calc input: ${src.slice(index)}`);
  }
  return result;
}

function assertFontSizeFloor(
  relPath: string,
  selectorText: string,
  rawValue: string,
  isDecorativeIcon = false,
): number {
  const value = rawValue.replace(/\s+/g, ' ').trim();
  if (!value.includes('--web-shell-font-scale')) {
    throw new Error(
      `Unscaled font-size (${value}) found in ${relPath} (${selectorText})`,
    );
  }
  const evaluateAt = (scale: number): CssLength => {
    try {
      return evaluateCssLength(value, scale);
    } catch (error) {
      throw new Error(
        `Unrecognized font-size expression (${value}) in ${relPath} (${selectorText}): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  };
  const base = evaluateAt(1);
  const scaled = evaluateAt(1.5);
  if (base.unit !== 'px' || scaled.unit !== 'px') {
    throw new Error(
      `font-size (${value}) in ${relPath} (${selectorText}) must resolve to px`,
    );
  }
  if (!isDecorativeIcon && base.value < 12) {
    throw new Error(
      `Sub-12px effective font-size (${base.value}px from ${value}) found in ${relPath} (${selectorText})`,
    );
  }
  if (scaled.value <= base.value) {
    throw new Error(
      `font-size (${value}) in ${relPath} (${selectorText}) must increase with --web-shell-font-scale (scale 1: ${base.value}px -> scale 1.5: ${scaled.value}px)`,
    );
  }
  return base.value;
}

function assertFontShorthand(
  relPath: string,
  selectorText: string,
  rawValue: string,
): void {
  const value = rawValue.replace(/\s+/g, ' ').trim().toLowerCase();
  if (CSS_WIDE_KEYWORDS.has(value)) return;
  throw new Error(
    `Non-keyword font shorthand (${rawValue}) found in ${relPath} (${selectorText}); use font-size with --web-shell-font-scale`,
  );
}

function readCss(relPath: string): string {
  return readFileSync(fileURLToPath(new URL(relPath, import.meta.url)), 'utf8');
}

function getRuleDecls(
  relPath: string,
  selector: string,
): Array<Map<string, string>> {
  const matches: Array<Map<string, string>> = [];
  postcss.parse(readCss(relPath)).walkRules((rule) => {
    const normalized = rule.selectors.map((s) => s.replace(/\s+/g, ' ').trim());
    if (!normalized.includes(selector)) return;
    const decls = new Map<string, string>();
    rule.walkDecls((decl) => {
      decls.set(decl.prop, decl.value.replace(/\s+/g, ' ').trim());
    });
    matches.push(decls);
  });
  return matches;
}

function getRuleDeclsInAtRule(
  relPath: string,
  atRuleParams: string,
  selector: string,
): Array<Map<string, string>> {
  const matches: Array<Map<string, string>> = [];
  postcss.parse(readCss(relPath)).walkRules((rule) => {
    const parent = rule.parent;
    if (
      parent?.type !== 'atrule' ||
      !String(parent.params).includes(atRuleParams)
    ) {
      return;
    }
    const normalized = rule.selectors.map((s) => s.replace(/\s+/g, ' ').trim());
    if (!normalized.includes(selector)) return;
    const decls = new Map<string, string>();
    rule.walkDecls((decl) => {
      decls.set(decl.prop, decl.value.replace(/\s+/g, ' ').trim());
    });
    matches.push(decls);
  });
  return matches;
}

describe('secondary typography floor, scaling, and anti-clipping contracts', () => {
  it('enforces >= 12px effective size at scale 1 and per-declaration --web-shell-font-scale adoption across all scoped modules', () => {
    for (const relPath of SCOPED_SECONDARY_STYLESHEETS) {
      const root = postcss.parse(readCss(relPath));

      root.walkRules((rule) => {
        const selectorText = rule.selector.replace(/\s+/g, ' ').trim();
        const allowKey = `${relPath}::${selectorText}`;
        const isDecorativeIcon = DECORATIVE_ICON_FONT_ALLOWLIST.has(allowKey);
        rule.walkDecls('font-size', (decl) => {
          assertFontSizeFloor(
            relPath,
            selectorText,
            decl.value,
            isDecorativeIcon,
          );
        });
        rule.walkDecls('font', (decl) => {
          assertFontShorthand(relPath, selectorText, decl.value);
        });
      });
    }
  });

  it('fails closed on scale-arithmetic bypasses and non-keyword font shorthand', () => {
    const relPath = '../components/messages/tools/ToolChrome.module.css';
    const selector = '.testSelector';
    expect(
      assertFontSizeFloor(
        relPath,
        selector,
        'var(--web-shell-text-xs, calc(12px * var(--web-shell-font-scale, 1)))',
      ),
    ).toBe(12);
    expect(
      assertFontSizeFloor(
        relPath,
        selector,
        'clamp(18px, calc(18px * var(--web-shell-font-scale, 1)), 26px)',
      ),
    ).toBe(18);
    expect(
      assertFontSizeFloor(
        relPath,
        selector,
        'calc(var(--web-shell-font-scale, 1) * 13px)',
      ),
    ).toBe(13);
    for (const subFloorVw of [
      'calc(3.6vw * var(--web-shell-font-scale, 1))',
      'calc(3.2vw * var(--web-shell-font-scale, 1))',
      'calc(3.5vw * var(--web-shell-font-scale, 1))',
    ]) {
      expect(() => assertFontSizeFloor(relPath, selector, subFloorVw)).toThrow(
        /Sub-12px effective font-size/,
      );
    }
    expect(
      assertFontSizeFloor(
        relPath,
        selector,
        'calc(3.75vw * var(--web-shell-font-scale, 1))',
      ),
    ).toBe(12);
    expect(() => assertFontSizeFloor(relPath, selector, '11px')).toThrow(
      /Unscaled font-size/,
    );
    expect(() =>
      assertFontSizeFloor(
        relPath,
        selector,
        'calc(var(--web-shell-font-scale, 1) * 8px)',
      ),
    ).toThrow(/Sub-12px effective font-size/);
    expect(() =>
      assertFontSizeFloor(
        relPath,
        selector,
        'calc(12px * var(--web-shell-font-scale, 1) / 2)',
      ),
    ).toThrow(/Sub-12px effective font-size/);
    expect(() =>
      assertFontSizeFloor(
        relPath,
        selector,
        'calc(12px * var(--web-shell-font-scale, 1) + 1em)',
      ),
    ).toThrow(/Unrecognized font-size expression/);
    expect(
      assertFontSizeFloor(
        relPath,
        selector,
        'var(--web-shell-text-xs, calc(6px * var(--web-shell-font-scale, 1)))',
      ),
    ).toBe(12);
    expect(() =>
      assertFontSizeFloor(
        relPath,
        selector,
        'var(--web-shell-text-2xs, calc(12px * var(--web-shell-font-scale, 1)))',
      ),
    ).toThrow(/Sub-12px effective font-size/);
    expect(() =>
      assertFontSizeFloor(
        relPath,
        selector,
        'var(--web-shell-text-3xs, calc(12px * var(--web-shell-font-scale, 1)))',
      ),
    ).toThrow(/Sub-12px effective font-size/);
    expect(() =>
      assertFontSizeFloor(
        relPath,
        selector,
        'clamp(10px, calc(1vw * var(--web-shell-font-scale, 1)), 30px)',
      ),
    ).toThrow(/Sub-12px effective font-size/);
    expect(() =>
      assertFontSizeFloor(
        relPath,
        selector,
        'max(10px, calc(1vw * var(--web-shell-font-scale, 1)))',
      ),
    ).toThrow(/Sub-12px effective font-size/);
    expect(() =>
      assertFontSizeFloor(
        relPath,
        selector,
        'var(--web-shell-text-fake, calc(12px * var(--web-shell-font-scale, 1)))',
      ),
    ).toThrow(/Unknown --web-shell-text-\* token/);
    for (const flatOrInverted of [
      'calc(12px + 0px * var(--web-shell-font-scale, 1))',
      'calc(12px / var(--web-shell-font-scale, 1))',
      'calc(24px - 12px * var(--web-shell-font-scale, 1))',
      'max(12px, calc(1px * var(--web-shell-font-scale, 1)))',
    ]) {
      expect(() =>
        assertFontSizeFloor(relPath, selector, flatOrInverted),
      ).toThrow(/must increase with --web-shell-font-scale/);
    }
    expect(() =>
      assertFontShorthand(relPath, selector, '11px/1.2 system-ui'),
    ).toThrow(/Non-keyword font shorthand/);
    expect(() =>
      assertFontShorthand(relPath, selector, 'inherit'),
    ).not.toThrow();
  });

  it('keeps --web-shell-text-* tokens undefined or scale-aware across production CSS', () => {
    expect(TEXT_TOKEN_BASE_PX.get('--web-shell-text-3xs')).toBe(10);
    expect(TEXT_TOKEN_BASE_PX.get('--web-shell-text-2xs')).toBe(11);
    expect(TEXT_TOKEN_BASE_PX.get('--web-shell-text-xs')).toBe(12);
    const cssRoot = fileURLToPath(new URL('..', import.meta.url));
    const listCssFiles = (dir: string): string[] => {
      const files: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) {
          continue;
        }
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
          files.push(...listCssFiles(fullPath));
        } else if (entry.name.endsWith('.css')) {
          files.push(fullPath);
        }
      }
      return files;
    };
    const cssFiles = listCssFiles(cssRoot);
    expect(cssFiles.length).toBeGreaterThan(0);
    const declaredTokens = new Set<string>();
    for (const file of cssFiles) {
      postcss.parse(readFileSync(file, 'utf8')).walkDecls((decl) => {
        if (
          !/^--web-shell-text-(3xs|2xs|xs|sm|base|md|lg|code)$/.test(decl.prop)
        )
          return;
        declaredTokens.add(decl.prop);
        expect(
          decl.value,
          `${decl.prop} in ${file} must remain undefined or scale-aware`,
        ).toContain('--web-shell-font-scale');
      });
    }
    expect([...TEXT_TOKEN_BASE_PX.keys()].sort()).toEqual(
      [...declaredTokens].sort(),
    );
    expect(declaredTokens.size).toBe(8);
  });

  it('keeps the background status surfaces on scale-aware typography tokens', () => {
    const tag = getRuleDecls(
      '../components/sidebar/WebShellSidebar.module.css',
      '.sessionBackgroundTag',
    )[0]!;
    expect(tag.get('font-size')).toBe('var(--web-shell-text-3xs, 10px)');
    expect(tag.get('height')).toContain('--web-shell-font-scale');
    for (const relPath of [
      '../components/messages/BackgroundShellCard.module.css',
      '../components/artifacts/SubagentOverviewBar.module.css',
    ]) {
      postcss.parse(readCss(relPath)).walkDecls('font-size', (decl) => {
        expect(
          decl.value,
          `${relPath} font-size must use a --web-shell-text-* token`,
        ).toMatch(/^var\(--web-shell-text-(?:3xs|2xs|xs), \d+px\)$/);
      });
    }
  });

  it('replaces fixed clipping heights and pixel line-heights on key secondary rows and pills', () => {
    // DiffView .line: unitless line-height + scaled min-height
    const diffLine = getRuleDecls(
      '../components/messages/tools/DiffView.module.css',
      '.line',
    )[0]!;
    expect(diffLine.get('line-height')).not.toMatch(/px$/);
    expect(diffLine.get('min-height')).toContain('--web-shell-font-scale');

    // EnhancedMarkdownTable toolbar and buttons: min-height + height: auto
    for (const selector of [
      '.toolbar',
      '.selectionCopyButton',
      '.toolbarControl',
    ]) {
      const decls = getRuleDecls(
        '../components/messages/EnhancedMarkdownTable.module.css',
        selector,
      )[0]!;
      expect(decls.get('min-height'), `${selector} min-height`).toBeDefined();
      expect(decls.get('height'), `${selector} height`).toBe('auto');
    }

    // EnhancedMarkdownTable merged filter pill/search: scale-aware height
    const activeFiltersClearButton = getRuleDecls(
      '../components/messages/EnhancedMarkdownTable.module.css',
      '.activeFiltersClearButton',
    )[0]!;
    expect(activeFiltersClearButton.get('height')).toBe('auto');
    expect(activeFiltersClearButton.get('min-height')).toBe(
      'calc(24px * var(--web-shell-font-scale, 1))',
    );
    const tableSearchField = getRuleDecls(
      '../components/messages/EnhancedMarkdownTable.module.css',
      '.tableSearchField',
    )[0]!;
    expect(tableSearchField.get('height')).toBe(
      'calc(26px * var(--web-shell-font-scale, 1))',
    );

    // ChatContextHeader pills: min-height + height: auto (base rules)
    for (const selector of [
      '.parentBreadcrumb',
      '.parentBreadcrumbReadOnly',
      '.stackEntry',
    ]) {
      const decls = getRuleDecls(
        '../components/ChatContextHeader.module.css',
        selector,
      )[0]!;
      expect(decls.get('min-height'), `${selector} min-height`).toBeDefined();
      expect(decls.get('height'), `${selector} height`).toBe('auto');
    }

    // ComposerTaskChips .chip & ComposerUsageStats .reading
    const chip = getRuleDecls(
      '../components/ComposerTaskChips.module.css',
      '.chip',
    )[0]!;
    expect(chip.get('min-height')).toBeDefined();
    expect(chip.get('height')).toBe('auto');

    const usageBar = getRuleDecls(
      '../components/ComposerUsageStats.module.css',
      '.bar',
    )[0]!;
    expect(usageBar.get('font-size')).toContain('--web-shell-text-xs');
    expect(usageBar.get('font-size')).toContain('--web-shell-font-scale');
    expect(usageBar.get('container-type')).toBe('inline-size');
    const usageReading = getRuleDecls(
      '../components/ComposerUsageStats.module.css',
      '.reading',
    )[0]!;
    expect(usageReading.get('line-height')).not.toMatch(/px$/);
    expect(usageReading.get('font-size')).toBeUndefined();
    for (const [query, selector, display] of [
      ['width < 13em', '.unit', 'none'],
      ['width < 18em', '.primary', 'none'],
      ['width < 18em', '.compact', 'inline'],
      ['width < 40em', '.cache', 'none'],
      ['width < 27em', '.speed', 'none'],
    ] as const) {
      const decls = getRuleDeclsInAtRule(
        '../components/ComposerUsageStats.module.css',
        query,
        selector,
      )[0]!;
      expect(decls.get('display'), `${query} ${selector}`).toBe(display);
    }
    const usageTight = getRuleDeclsInAtRule(
      '../components/ComposerUsageStats.module.css',
      'width < 21em',
      '.reading',
    )[0]!;
    expect(usageTight.get('padding-inline')).toBe('0');
    expect(usageTight.get('letter-spacing')).toBe('-0.03em');

    // DialogPrimitives .tools-status-badge & EnvironmentPanel .agentTag
    const toolsBadge = getRuleDecls(
      '../components/dialogs/DialogPrimitives.module.css',
      '.tools-status-badge',
    )[0]!;
    expect(toolsBadge.get('line-height')).not.toMatch(/px$/);

    const agentTag = getRuleDecls(
      '../components/panels/EnvironmentPanel.module.css',
      '.agentTag',
    )[0]!;
    expect(agentTag.get('line-height')).not.toMatch(/px$/);

    // ArtifactPanel .fileIcon, .treeRow, .sideTaskListTime
    for (const selector of ['.fileIcon', '.treeRow']) {
      const decls = getRuleDecls(
        '../components/artifacts/ArtifactPanel.module.css',
        selector,
      )[0]!;
      expect(decls.get('min-height'), `${selector} min-height`).toBeDefined();
      expect(decls.get('height'), `${selector} height`).toBe('auto');
    }
    const sideTaskTime = getRuleDecls(
      '../components/artifacts/ArtifactPanel.module.css',
      '.sideTaskListTime',
    )[0]!;
    expect(sideTaskTime.get('line-height')).not.toMatch(/px$/);

    // DialogShell scales title & description with unitless line-height
    const dialogTitle = getRuleDecls(
      '../components/dialogs/DialogShell.module.css',
      ".themeDark :global([data-slot='dialog-title'])",
    )[0]!;
    expect(dialogTitle.get('font-size')).toContain('--web-shell-font-scale');
    expect(Number(dialogTitle.get('line-height'))).toBeGreaterThanOrEqual(1.3);

    // TokenUsagePanel: share track expands past 48px at 150%, hero counters clamp
    const tokenRowHead = getRuleDecls(
      '../components/artifacts/TokenUsagePanel.module.css',
      '.rowHead',
    )[0]!;
    expect(tokenRowHead.get('grid-template-columns')).toBe(
      '8px minmax(0, 1fr) auto minmax(48px, auto)',
    );
    const heroMetric = getRuleDecls(
      '../components/artifacts/TokenUsagePanel.module.css',
      '.hero dd',
    )[0]!;
    expect(heroMetric.get('font-size')).toBe(
      'clamp(18px, calc(18px * var(--web-shell-font-scale, 1)), 26px)',
    );
    const heroWideCounter = getRuleDecls(
      '../components/artifacts/TokenUsagePanel.module.css',
      '.hero > div[data-wide] dd',
    )[0]!;
    expect(heroWideCounter.get('font-size')).toBe(
      'clamp(30px, calc(30px * var(--web-shell-font-scale, 1)), 42px)',
    );

    // DaemonStatusDialog .infoHintButton: scaled base hit box and coarse-pointer floor
    const infoHintBase = getRuleDecls(
      '../components/dialogs/DaemonStatusDialog.module.css',
      '.infoHintButton',
    )[0]!;
    expect(infoHintBase.get('min-width')).toBe(
      'calc(22px * var(--web-shell-font-scale, 1))',
    );
    expect(infoHintBase.get('min-height')).toBe(
      'calc(22px * var(--web-shell-font-scale, 1))',
    );
    const infoHintCoarse = getRuleDeclsInAtRule(
      '../components/dialogs/DaemonStatusDialog.module.css',
      'pointer: coarse',
      '.infoHintButton',
    )[0]!;
    expect(infoHintCoarse.get('min-width')).toBe(
      'max(28px, calc(22px * var(--web-shell-font-scale, 1)))',
    );
    expect(infoHintCoarse.get('min-height')).toBe(
      'max(28px, calc(22px * var(--web-shell-font-scale, 1)))',
    );

    // ParallelAgentsGroup status slot and decorative active glyph scale together
    const rowStatus = getRuleDecls(
      '../components/messages/tools/ParallelAgentsGroup.module.css',
      '.rowStatus',
    )[0]!;
    expect(rowStatus.get('width')).toBe(
      'calc(14px * var(--web-shell-font-scale, 1))',
    );
    expect(rowStatus.get('min-width')).toBe(
      'calc(14px * var(--web-shell-font-scale, 1))',
    );
    expect(rowStatus.get('height')).toBe(
      'calc(14px * var(--web-shell-font-scale, 1))',
    );
    const activeRowStatus = getRuleDecls(
      '../components/messages/tools/ParallelAgentsGroup.module.css',
      ".row[data-agent-status='active'] .rowStatus",
    )[0]!;
    expect(activeRowStatus.get('font-size')).toBe(
      'calc(8px * var(--web-shell-font-scale, 1))',
    );

    // Wave-2 dialog/panel anti-clipping contracts: auto-growing heights and
    // unitless line-heights so 150% text never clips inside rows or pills.
    for (const [relPath, selector] of [
      [
        '../components/workflow/SessionWorkflowInspector.module.css',
        '.expandButton',
      ],
      [
        '../components/channels/ChannelsManagerPage.module.css',
        '.runtimeBadge',
      ],
      ['../components/GitModePopover.module.css', '.chip'],
      ['../components/tasks/tasks-detail.module.css', '.filterInput'],
      ['../components/tasks/tasks-detail.module.css', '.toolbarButton'],
      [
        '../components/dialogs/GitHubPrsDialog.module.css',
        '.linkedSessionBadge',
      ],
      ['../components/dialogs/GitHubPrsDialog.module.css', '.resetFiltersBtn'],
      ['../components/dialogs/ScheduledTasksDialog.module.css', '.iconAction'],
      ['../components/dialogs/GoalsDialog.module.css', '.iconAction'],
      ['../components/workspace-agents/ThreadsPage.module.css', '.statusBadge'],
      [
        '../components/channels/ChannelsManagerPage.module.css',
        ".workspacePicker :global([data-slot='badge'])",
      ],
    ] as const) {
      const decls = getRuleDecls(relPath, selector)[0]!;
      expect(
        decls.get('min-height'),
        `${relPath} ${selector} min-height`,
      ).toBeDefined();
      expect(decls.get('height'), `${relPath} ${selector} height`).toBe('auto');
    }

    for (const [relPath, selector] of [
      ['../components/tasks/tasks-detail.module.css', '.healthPill'],
      ['../components/dialogs/GitHubPrsDialog.module.css', '.toolbarButton'],
      ['../components/dialogs/GitHubPrsDialog.module.css', '.badge'],
      ['../components/dialogs/GitLogDialog.module.css', '.refTag'],
      [
        '../components/channels/ChannelEditorDialog.module.css',
        ".platformHeaderText :global([data-slot='dialog-title'])",
      ],
    ] as const) {
      const decls = getRuleDecls(relPath, selector)[0]!;
      expect(
        decls.get('line-height'),
        `${relPath} ${selector} line-height`,
      ).toBeDefined();
      expect(
        decls.get('line-height'),
        `${relPath} ${selector} line-height`,
      ).not.toMatch(/px$/);
    }

    // UsageDashboardTab large KPI figures scale smoothly with a ceiling; the
    // hero keeps its responsive preferred size at 100% while growing at 150%.
    for (const [selector, expected] of [
      [
        '.heroNumber',
        'clamp(28px, calc(min(8vw, 44px) * var(--web-shell-font-scale, 1)), calc(44px * var(--web-shell-font-scale, 1)))',
      ],
      [
        '.statValue',
        'clamp(22px, calc(22px * var(--web-shell-font-scale, 1)), 32px)',
      ],
      [
        '.metricValue',
        'clamp(26px, calc(26px * var(--web-shell-font-scale, 1)), 36px)',
      ],
    ] as const) {
      const decls = getRuleDecls(
        '../components/dialogs/UsageDashboardTab.module.css',
        selector,
      )[0]!;
      expect(
        decls.get('font-size')!.replace(/\(\s+/g, '(').replace(/\s+\)/g, ')'),
        `${selector} font-size`,
      ).toBe(expected);
    }

    const dependencyNumber = getRuleDecls(
      '../components/workflow/SessionWorkflowInspector.module.css',
      '.dependencyNumber',
    )[0]!;
    expect(dependencyNumber.get('min-width')).toBe(
      'calc(16px * var(--web-shell-font-scale, 1))',
    );
    expect(dependencyNumber.get('min-height')).toBe(
      'calc(16px * var(--web-shell-font-scale, 1))',
    );
  });
});
