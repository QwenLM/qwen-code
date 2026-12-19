/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { describe, expect, it } from 'vitest';

const SCOPED_INTERACTIVE_CARD_STYLESHEETS = [
  '../components/messages/ToolApproval.module.css',
  '../components/messages/AskUserQuestion.module.css',
  '../components/messages/PlanExecutionView.module.css',
  '../components/messages/WorkflowExecutionView.module.css',
  '../components/event-inbox/EventInboxPanel.module.css',
  '../components/overview/SubSessionsOverview.module.css',
  '../components/SplitView.module.css',
  '../components/Editor.module.css',
] as const;

const CSS_WIDE_KEYWORDS = new Set([
  'inherit',
  'initial',
  'unset',
  'revert',
  'revert-layer',
]);

type CssLength = { value: number; unit: 'px' | null };

function splitTopLevelArgs(input: string): string[] {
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
      const args = splitTopLevelArgs(call.body);
      const varName = args[0]?.trim();
      if (!varName || !/^--[\w-]+$/.test(varName)) {
        throw new Error(`Unsupported var() syntax: ${value}`);
      }
      if (varName === '--web-shell-font-scale') {
        return { value: scale, unit: null };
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
      const args = splitTopLevelArgs(call.body).map((arg) =>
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
  const number = /^(\d+(?:\.\d+)?)(px)?$/i.exec(value);
  if (!number) throw new Error(`Unsupported CSS length value: ${value}`);
  return {
    value: parseFloat(number[1]!),
    unit: number[2] ? 'px' : null,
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
    if (
      src.slice(index, index + 2).toLowerCase() === 'px' &&
      !/[a-zA-Z%]/.test(src[index + 2] ?? '')
    ) {
      unit = 'px';
      index += 2;
    } else if (/[a-zA-Z%]/.test(src[index] ?? '')) {
      throw new Error(`Unsupported unit in calc(${src}) at ${index}`);
    }
    return { value: parseFloat(numberMatch[0]), unit };
  }

  const result = parseAddSub();
  skipWhitespace();
  if (index !== src.length) {
    throw new Error(`Unexpected trailing calc input: ${src.slice(index)}`);
  }
  return result;
}

function assertScaledFontSize(
  relPath: string,
  selectorText: string,
  rawValue: string,
): number {
  const value = rawValue.replace(/\s+/g, ' ').trim();
  if (!value.includes('--web-shell-font-scale')) {
    throw new Error(
      `Unscaled font-size (${value}) found in ${relPath} (${selectorText})`,
    );
  }
  const base = evaluateCssLength(value, 1);
  const scaled = evaluateCssLength(value, 1.5);
  if (base.unit !== 'px' || scaled.unit !== 'px') {
    throw new Error(
      `font-size (${value}) in ${relPath} (${selectorText}) must resolve to px`,
    );
  }
  if (base.value < 12) {
    throw new Error(
      `Sub-12px effective font-size (${base.value}px from ${value}) found in ${relPath} (${selectorText})`,
    );
  }
  if (scaled.value <= base.value) {
    throw new Error(
      `font-size (${value}) in ${relPath} (${selectorText}) must grow with --web-shell-font-scale`,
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
    `Non-keyword font shorthand (${rawValue}) found in ${relPath} (${selectorText})`,
  );
}

function readCss(relPath: string): string {
  return readFileSync(fileURLToPath(new URL(relPath, import.meta.url)), 'utf8');
}

function getTopLevelRuleDecls(
  relPath: string,
  selector: string,
): Map<string, string> {
  const decls = new Map<string, string>();
  postcss.parse(readCss(relPath)).walkRules((rule) => {
    if (rule.parent?.type !== 'root') return;
    const normalized = rule.selectors.map((s) => s.replace(/\s+/g, ' ').trim());
    if (!normalized.includes(selector)) return;
    rule.walkDecls((decl) => {
      decls.set(decl.prop, decl.value.replace(/\s+/g, ' ').trim());
    });
  });
  return decls;
}

describe('core interactive cards typography scaling and anti-clipping contracts', () => {
  it('enforces zero hardcoded px font-size, >= 12px floor, and --web-shell-font-scale growth across all 8 modules', () => {
    let checkedDeclarations = 0;
    for (const relPath of SCOPED_INTERACTIVE_CARD_STYLESHEETS) {
      const root = postcss.parse(readCss(relPath));
      root.walkRules((rule) => {
        const selectorText = rule.selector.replace(/\s+/g, ' ').trim();
        rule.walkDecls('font-size', (decl) => {
          assertScaledFontSize(relPath, selectorText, decl.value);
          checkedDeclarations += 1;
        });
        rule.walkDecls('font', (decl) => {
          assertFontShorthand(relPath, selectorText, decl.value);
        });
      });
    }
    expect(checkedDeclarations).toBeGreaterThanOrEqual(90);
  });

  it('replaces fixed pixel line-heights and clipping heights with scalable bounds across interactive cards', () => {
    // ToolApproval: proportional line-heights and auto-height option button
    for (const selector of [
      '.name',
      '.desc',
      '.localOnly',
      'button.option',
      '.approvalMenu .approvalMenuItem',
      '.goalHint',
      '.goalFeedback',
    ]) {
      const decls = getTopLevelRuleDecls(
        '../components/messages/ToolApproval.module.css',
        selector,
      );
      expect(decls.get('line-height'), `${selector} line-height`).toBeDefined();
      expect(decls.get('line-height'), `${selector} line-height`).not.toMatch(
        /px$/,
      );
    }
    const approvalOption = getTopLevelRuleDecls(
      '../components/messages/ToolApproval.module.css',
      'button.option',
    );
    expect(approvalOption.get('min-height')).toBeDefined();
    expect(approvalOption.get('height')).toBe('auto');

    // AskUserQuestion: removes sub-12px sizes and fixed clipping heights
    for (const selector of [
      '.collapseButton',
      '.customInput',
      '.button',
      '.actions > [data-shortcut]::after',
      '.ignoreButton',
    ]) {
      const decls = getTopLevelRuleDecls(
        '../components/messages/AskUserQuestion.module.css',
        selector,
      );
      expect(decls.get('min-height'), `${selector} min-height`).toBeDefined();
      expect(decls.get('height'), `${selector} height`).toBe('auto');
      expect(decls.get('line-height'), `${selector} line-height`).toBeDefined();
      expect(decls.get('line-height'), `${selector} line-height`).not.toMatch(
        /px$/,
      );
    }

    // EventInboxPanel: search input & workspace select grow with font scale
    for (const selector of ['.searchInput', '.workspaceSelect']) {
      const decls = getTopLevelRuleDecls(
        '../components/event-inbox/EventInboxPanel.module.css',
        selector,
      );
      expect(decls.get('min-height'), `${selector} min-height`).toContain(
        '--web-shell-font-scale',
      );
      expect(decls.get('height'), `${selector} height`).toBe('auto');
    }

    // SplitView: maximized tab never clips large text
    const maximizedTab = getTopLevelRuleDecls(
      '../components/SplitView.module.css',
      '.maximizedTab',
    );
    expect(maximizedTab.get('min-height')).toBeDefined();
    expect(maximizedTab.get('height')).toBe('auto');

    // Editor: tag/image remove buttons expand with scale and avoid px line-height
    for (const selector of ['.tagRemove', '.imageRemove']) {
      const decls = getTopLevelRuleDecls(
        '../components/Editor.module.css',
        selector,
      );
      expect(decls.get('min-height'), `${selector} min-height`).toContain(
        '--web-shell-font-scale',
      );
      expect(decls.get('height'), `${selector} height`).toBe('auto');
      expect(decls.get('line-height'), `${selector} line-height`).toBeDefined();
      expect(decls.get('line-height'), `${selector} line-height`).not.toMatch(
        /px$/,
      );
    }

    // WorkflowExecutionView: history run ledger columns expand for scaled numbers
    const historyRunSelect = getTopLevelRuleDecls(
      '../components/messages/WorkflowExecutionView.module.css',
      '.historyRunSelect',
    );
    expect(historyRunSelect.get('grid-template-columns')).toContain(
      'minmax(68px, auto)',
    );
  });
});
