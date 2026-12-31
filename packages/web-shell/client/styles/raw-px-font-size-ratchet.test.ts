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
import { splitTopLevelCommas } from './css-test-helpers';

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
  | { kind: 'num'; value: number; unit: string }
  | { kind: 'ident'; value: string }
  | { kind: 'symbol'; value: string };

type CalcNode =
  | { kind: 'num'; value: number; unit: string }
  | { kind: 'ident'; value: string }
  | { kind: 'call'; name: string; args: CalcNode[] }
  | { kind: 'group'; node: CalcNode }
  | { kind: 'neg'; node: CalcNode }
  | { kind: 'add'; items: CalcNode[] }
  | { kind: 'mul'; items: CalcNode[] }
  | { kind: 'div'; left: CalcNode; right: CalcNode }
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
    const signedNumber =
      (ch === '+' || ch === '-') && /[0-9.]/.test(value[index + 1] ?? '');
    if ('(),*/+'.includes(ch) && !signedNumber) {
      tokens.push({ kind: 'symbol', value: ch });
      index += 1;
      continue;
    }
    if (ch === '.' || /\d/.test(ch) || signedNumber) {
      const match = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/i.exec(
        value.slice(index),
      );
      if (match) {
        index += match[0].length;
        const unitStart = index;
        while (index < value.length && /[a-zA-Z%]/.test(value[index]!)) {
          index += 1;
        }
        tokens.push({
          kind: 'num',
          value: Number(match[0]),
          unit: value.slice(unitStart, index).toLowerCase(),
        });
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
    if (token.value === '+') {
      state.index += 1;
      return parseCalcFactor(tokens, state);
    }
    if (token.value === '-') {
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
    return { kind: 'num', value: token.value, unit: token.unit };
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
  let node = parseCalcFactor(tokens, state);
  if (!node) return null;
  while (true) {
    const token = tokens[state.index];
    if (
      !token ||
      token.kind !== 'symbol' ||
      (token.value !== '*' && token.value !== '/')
    ) {
      break;
    }
    const op = token.value;
    state.index += 1;
    const right = parseCalcFactor(tokens, state);
    if (!right) break;
    node =
      op === '*'
        ? { kind: 'mul', items: [node, right] }
        : { kind: 'div', left: node, right };
  }
  return node;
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
    const op = token.value;
    state.index += 1;
    const next = parseCalcProduct(tokens, state);
    if (!next) break;
    items.push(op === '-' ? { kind: 'neg', node: next } : next);
  }
  return items.length === 1 ? items[0]! : { kind: 'add', items };
}

interface ConstCalcValue {
  value: number;
  unit: string;
}

function areEquivalentCalcNodes(a: CalcNode, b: CalcNode): boolean {
  if (a.kind === 'group') return areEquivalentCalcNodes(a.node, b);
  if (b.kind === 'group') return areEquivalentCalcNodes(a, b.node);
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'num':
      return b.kind === 'num' && a.value === b.value && a.unit === b.unit;
    case 'ident':
      return b.kind === 'ident' && a.value === b.value;
    case 'neg':
      return b.kind === 'neg' && areEquivalentCalcNodes(a.node, b.node);
    case 'add': {
      if (b.kind !== 'add' || a.items.length !== b.items.length) return false;
      const unmatched = [...b.items];
      for (const item of a.items) {
        const index = unmatched.findIndex((candidate) =>
          areEquivalentCalcNodes(item, candidate),
        );
        if (index === -1) return false;
        unmatched.splice(index, 1);
      }
      return true;
    }
    case 'mul': {
      if (b.kind !== 'mul' || a.items.length !== b.items.length) return false;
      const unmatched = [...b.items];
      for (const item of a.items) {
        const index = unmatched.findIndex((candidate) =>
          areEquivalentCalcNodes(item, candidate),
        );
        if (index === -1) return false;
        unmatched.splice(index, 1);
      }
      return true;
    }
    case 'div':
      return (
        b.kind === 'div' &&
        areEquivalentCalcNodes(a.left, b.left) &&
        areEquivalentCalcNodes(a.right, b.right)
      );
    case 'call':
      return (
        b.kind === 'call' &&
        a.name.toLowerCase() === b.name.toLowerCase() &&
        a.args.length === b.args.length &&
        a.args.every((arg, index) =>
          areEquivalentCalcNodes(arg, b.args[index]!),
        )
      );
    default:
      return false;
  }
}

function snapNearZero(value: number): number {
  return Math.abs(value) < 1e-12 ? 0 : value;
}

function cssAngleToRadians(value: ConstCalcValue): number | null {
  switch (value.unit) {
    case '':
    case 'rad':
      return value.value;
    case 'deg':
      return (value.value * Math.PI) / 180;
    case 'grad':
      return (value.value * Math.PI) / 200;
    case 'turn':
      return value.value * Math.PI * 2;
    default:
      return null;
  }
}

function evaluateConstantCalcNode(node: CalcNode): ConstCalcValue | null {
  switch (node.kind) {
    case 'num':
      return { value: node.value, unit: node.unit };
    case 'neg': {
      const value = evaluateConstantCalcNode(node.node);
      return value === null ? null : { value: -value.value, unit: value.unit };
    }
    case 'group':
      return evaluateConstantCalcNode(node.node);
    case 'mul': {
      let product = 1;
      let unit = '';
      for (const item of node.items) {
        const value = evaluateConstantCalcNode(item);
        if (value === null) return null;
        product *= value.value;
        if (value.value !== 0 && value.unit) {
          if (unit && unit !== value.unit) return null;
          unit = value.unit;
        }
      }
      return { value: product, unit };
    }
    case 'add': {
      const values: ConstCalcValue[] = [];
      for (const item of node.items) {
        const value = evaluateConstantCalcNode(item);
        if (value === null) return null;
        values.push(value);
      }
      if (values.every((value) => value.value === 0)) {
        return { value: 0, unit: '' };
      }
      const units = new Set(
        values.map((value) => value.unit).filter((unit) => unit !== ''),
      );
      if (units.size > 1) return null;
      const unit = [...units][0] ?? '';
      if (
        unit &&
        values.some((value) => value.unit === '' && value.value !== 0)
      ) {
        return null;
      }
      return {
        value: values.reduce((sum, value) => sum + value.value, 0),
        unit,
      };
    }
    case 'div': {
      const left = evaluateConstantCalcNode(node.left);
      const right = evaluateConstantCalcNode(node.right);
      if (left === null || right === null) {
        return left === null &&
          right === null &&
          areEquivalentCalcNodes(node.left, node.right)
          ? { value: 1, unit: '' }
          : null;
      }
      if (right.value === 0 || right.unit !== '') return null;
      return { value: left.value / right.value, unit: left.unit };
    }
    case 'call': {
      const name = node.name.toLowerCase();
      if (name === 'calc' && node.args.length === 1) {
        return evaluateConstantCalcNode(node.args[0]!);
      }
      if (
        (name === 'min' || name === 'max' || name === 'clamp') &&
        node.args.length > 0
      ) {
        const values = node.args.map(evaluateConstantCalcNode);
        if (values.some((value) => value === null)) return null;
        const constants = values as ConstCalcValue[];
        if (constants.every((value) => value.value === 0)) {
          return { value: 0, unit: '' };
        }
        const units = new Set(
          constants.map((value) => value.unit).filter((unit) => unit !== ''),
        );
        if (units.size > 1) return null;
        const unit = [...units][0] ?? '';
        if (
          unit &&
          constants.some((value) => value.unit === '' && value.value !== 0)
        ) {
          return null;
        }
        const numbers = constants.map((value) => value.value);
        if (name === 'min') return { value: Math.min(...numbers), unit };
        if (name === 'max') return { value: Math.max(...numbers), unit };
        if (numbers.length === 3) {
          return {
            value: Math.min(Math.max(numbers[0]!, numbers[1]!), numbers[2]!),
            unit,
          };
        }
      }
      if (name === 'abs' && node.args.length === 1) {
        const value = evaluateConstantCalcNode(node.args[0]!);
        return value === null
          ? null
          : { value: Math.abs(value.value), unit: value.unit };
      }
      if ((name === 'mod' || name === 'rem') && node.args.length === 2) {
        const dividend = evaluateConstantCalcNode(node.args[0]!);
        const divisor = evaluateConstantCalcNode(node.args[1]!);
        if (
          dividend === null ||
          divisor === null ||
          divisor.value === 0 ||
          dividend.unit !== divisor.unit
        ) {
          return null;
        }
        const quotient = dividend.value / divisor.value;
        return {
          value:
            name === 'mod'
              ? dividend.value - divisor.value * Math.floor(quotient)
              : dividend.value % divisor.value,
          unit: dividend.unit,
        };
      }
      if (name === 'round') {
        const firstArg = node.args[0];
        let rest = node.args;
        let strategy = 'nearest';
        if (firstArg?.kind === 'ident') {
          const candidate = firstArg.value.toLowerCase();
          if (!['nearest', 'up', 'down', 'to-zero'].includes(candidate)) {
            return null;
          }
          strategy = candidate;
          rest = rest.slice(1, 3);
        }
        if (rest.length < 1 || rest.length > 2) return null;
        const value = evaluateConstantCalcNode(rest[0]!);
        const step =
          rest.length === 2
            ? evaluateConstantCalcNode(rest[1]!)
            : { value: 1, unit: '' };
        if (
          value === null ||
          step === null ||
          step.value === 0 ||
          (value.unit && step.unit && value.unit !== step.unit)
        ) {
          return null;
        }
        const quotient = value.value / step.value;
        const rounded =
          strategy === 'up'
            ? Math.ceil(quotient)
            : strategy === 'down'
              ? Math.floor(quotient)
              : strategy === 'to-zero'
                ? Math.trunc(quotient)
                : Math.round(quotient);
        return { value: rounded * step.value, unit: value.unit || step.unit };
      }
      if (['sin', 'cos', 'tan'].includes(name)) {
        if (node.args.length !== 1) return null;
        const arg = evaluateConstantCalcNode(node.args[0]!);
        if (arg === null) return null;
        const radians = cssAngleToRadians(arg);
        if (radians === null) return null;
        const result =
          name === 'sin'
            ? Math.sin(radians)
            : name === 'cos'
              ? Math.cos(radians)
              : Math.tan(radians);
        return { value: snapNearZero(result), unit: '' };
      }
      if (['asin', 'acos', 'atan'].includes(name)) {
        if (node.args.length !== 1) return null;
        const arg = evaluateConstantCalcNode(node.args[0]!);
        if (arg === null || arg.unit !== '') return null;
        if ((name === 'asin' || name === 'acos') && Math.abs(arg.value) > 1) {
          return null;
        }
        const radians =
          name === 'asin'
            ? Math.asin(arg.value)
            : name === 'acos'
              ? Math.acos(arg.value)
              : Math.atan(arg.value);
        return {
          value: snapNearZero((radians * 180) / Math.PI),
          unit: 'deg',
        };
      }
      if (name === 'atan2' && node.args.length === 2) {
        const y = evaluateConstantCalcNode(node.args[0]!);
        const x = evaluateConstantCalcNode(node.args[1]!);
        if (y === null || x === null || y.unit !== x.unit) return null;
        return {
          value: snapNearZero((Math.atan2(y.value, x.value) * 180) / Math.PI),
          unit: 'deg',
        };
      }
      if (name === 'pow' && node.args.length === 2) {
        const base = evaluateConstantCalcNode(node.args[0]!);
        const exponent = evaluateConstantCalcNode(node.args[1]!);
        if (
          base === null ||
          exponent === null ||
          base.unit !== '' ||
          exponent.unit !== ''
        ) {
          return null;
        }
        const result = Math.pow(base.value, exponent.value);
        return Number.isFinite(result) ? { value: result, unit: '' } : null;
      }
      if (name === 'sqrt' && node.args.length === 1) {
        const arg = evaluateConstantCalcNode(node.args[0]!);
        if (arg === null || arg.unit !== '' || arg.value < 0) return null;
        return { value: Math.sqrt(arg.value), unit: '' };
      }
      if (name === 'hypot' && node.args.length > 0) {
        const values = node.args.map(evaluateConstantCalcNode);
        if (values.some((value) => value === null)) return null;
        const constants = values as ConstCalcValue[];
        if (constants.every((value) => value.value === 0)) {
          return { value: 0, unit: '' };
        }
        const units = new Set(
          constants.map((value) => value.unit).filter((unit) => unit !== ''),
        );
        if (units.size > 1) return null;
        const unit = [...units][0] ?? '';
        if (
          unit &&
          constants.some((value) => value.unit === '' && value.value !== 0)
        ) {
          return null;
        }
        return {
          value: Math.hypot(...constants.map((value) => value.value)),
          unit,
        };
      }
      if (
        name === 'log' &&
        (node.args.length === 1 || node.args.length === 2)
      ) {
        const value = evaluateConstantCalcNode(node.args[0]!);
        const base =
          node.args.length === 2
            ? evaluateConstantCalcNode(node.args[1]!)
            : { value: Math.E, unit: '' };
        if (
          value === null ||
          base === null ||
          value.unit !== '' ||
          base.unit !== '' ||
          value.value <= 0 ||
          base.value <= 0 ||
          base.value === 1
        ) {
          return null;
        }
        const result = Math.log(value.value) / Math.log(base.value);
        return Number.isFinite(result) ? { value: result, unit: '' } : null;
      }
      if (name === 'exp' && node.args.length === 1) {
        const arg = evaluateConstantCalcNode(node.args[0]!);
        if (arg === null || arg.unit !== '') return null;
        const result = Math.exp(arg.value);
        return Number.isFinite(result) ? { value: result, unit: '' } : null;
      }
      if (name === 'sign' && node.args.length === 1) {
        const arg = evaluateConstantCalcNode(node.args[0]!);
        return arg === null ? null : { value: Math.sign(arg.value), unit: '' };
      }
      return null;
    }
    default:
      return null;
  }
}

type CalcSign = 'positive' | 'negative' | 'zero' | 'unknown';

function signOfValue(value: number): CalcSign {
  return value > 0 ? 'positive' : value < 0 ? 'negative' : 'zero';
}

function flipCalcSign(sign: CalcSign): CalcSign {
  return sign === 'positive'
    ? 'negative'
    : sign === 'negative'
      ? 'positive'
      : sign;
}

function addCalcSigns(signs: CalcSign[]): CalcSign {
  if (signs.some((sign) => sign === 'unknown')) return 'unknown';
  const nonZero = signs.filter((sign) => sign !== 'zero');
  if (nonZero.length === 0) return 'zero';
  if (nonZero.every((sign) => sign === 'positive')) return 'positive';
  if (nonZero.every((sign) => sign === 'negative')) return 'negative';
  return 'unknown';
}

function mulCalcSigns(signs: CalcSign[]): CalcSign {
  if (signs.includes('zero')) return 'zero';
  if (signs.includes('unknown')) return 'unknown';
  return signs.filter((sign) => sign === 'negative').length % 2 === 1
    ? 'negative'
    : 'positive';
}

function minCalcSigns(signs: CalcSign[]): CalcSign {
  if (signs.includes('negative')) return 'negative';
  if (signs.includes('unknown')) return 'unknown';
  if (signs.includes('zero')) return 'zero';
  return 'positive';
}

function maxCalcSigns(signs: CalcSign[]): CalcSign {
  if (signs.includes('positive')) return 'positive';
  if (signs.includes('unknown')) return 'unknown';
  if (signs.includes('zero')) return 'zero';
  return 'negative';
}

function roundValueArg(args: CalcNode[]): CalcNode | undefined {
  const first = args[0];
  if (first?.kind === 'ident') {
    const strategy = first.value.toLowerCase();
    if (['nearest', 'up', 'down', 'to-zero'].includes(strategy)) {
      return args[1];
    }
  }
  return first;
}

interface AddTerm {
  sign: 1 | -1;
  node: CalcNode;
}

function flattenAddTerms(node: CalcNode, sign: 1 | -1, out: AddTerm[]): void {
  if (node.kind === 'group') {
    flattenAddTerms(node.node, sign, out);
    return;
  }
  if (node.kind === 'neg') {
    flattenAddTerms(node.node, sign === 1 ? -1 : 1, out);
    return;
  }
  if (node.kind === 'add') {
    for (const item of node.items) flattenAddTerms(item, sign, out);
    return;
  }
  out.push({ sign, node });
}

function addCancelsToZero(node: Extract<CalcNode, { kind: 'add' }>): boolean {
  const terms: AddTerm[] = [];
  for (const item of node.items) flattenAddTerms(item, 1, terms);
  const cancelled = new Array<boolean>(terms.length).fill(false);
  let cancelledAny = false;
  for (let i = 0; i < terms.length; i += 1) {
    if (cancelled[i]) continue;
    for (let j = i + 1; j < terms.length; j += 1) {
      if (cancelled[j]) continue;
      if (
        terms[i]!.sign !== terms[j]!.sign &&
        areEquivalentCalcNodes(terms[i]!.node, terms[j]!.node)
      ) {
        cancelled[i] = true;
        cancelled[j] = true;
        cancelledAny = true;
        break;
      }
    }
  }
  if (!cancelledAny) return false;
  const remaining = terms.filter((_, index) => !cancelled[index]);
  if (remaining.length === 0) return true;
  const restNode: CalcNode = {
    kind: 'add',
    items: remaining.map(
      (term): CalcNode =>
        term.sign === 1 ? term.node : { kind: 'neg', node: term.node },
    ),
  };
  return isZeroConstant(evaluateConstantCalcNode(restNode));
}

function calcNum(value: number, unit = ''): CalcNode {
  return { kind: 'num', value, unit };
}

function simplifyCalcNode(node: CalcNode): CalcNode {
  switch (node.kind) {
    case 'num':
    case 'ident':
    case 'unknown':
      return node;
    case 'group':
      return simplifyCalcNode(node.node);
    case 'neg': {
      const inner = simplifyCalcNode(node.node);
      if (inner.kind === 'num') return calcNum(-inner.value, inner.unit);
      if (inner.kind === 'neg') return inner.node;
      return { kind: 'neg', node: inner };
    }
    case 'call': {
      const args = node.args.map(simplifyCalcNode);
      const name = node.name.toLowerCase();
      const exponent = args[1];
      if (
        name === 'pow' &&
        args.length === 2 &&
        exponent !== undefined &&
        exponent.kind === 'num' &&
        exponent.unit === '' &&
        exponent.value === 1
      ) {
        return args[0]!;
      }
      return { kind: 'call', name: node.name, args };
    }
    case 'mul': {
      const factors: CalcNode[] = [];
      for (const raw of node.items) {
        const item = simplifyCalcNode(raw);
        if (item.kind === 'mul') {
          factors.push(...item.items);
        } else {
          factors.push(item);
        }
      }
      let coefficient = 1;
      let sawUnitlessNumber = false;
      const rest: CalcNode[] = [];
      for (const factor of factors) {
        if (factor.kind === 'num' && factor.unit === '') {
          coefficient *= factor.value;
          sawUnitlessNumber = true;
        } else {
          rest.push(factor);
        }
      }
      if (coefficient === 0) return calcNum(0);
      const items: CalcNode[] = [];
      if (sawUnitlessNumber && (coefficient !== 1 || rest.length === 0)) {
        items.push(calcNum(coefficient));
      }
      items.push(...rest);
      if (items.length === 0) return calcNum(1);
      if (items.length === 1) return items[0]!;
      return { kind: 'mul', items };
    }
    case 'div': {
      const simplifiedLeft = simplifyCalcNode(node.left);
      const simplifiedRight = simplifyCalcNode(node.right);
      const numerator =
        simplifiedLeft.kind === 'mul'
          ? [...simplifiedLeft.items]
          : [simplifiedLeft];
      const denominator =
        simplifiedRight.kind === 'mul'
          ? [...simplifiedRight.items]
          : [simplifiedRight];
      for (let i = numerator.length - 1; i >= 0; i -= 1) {
        const factor = numerator[i];
        if (factor?.kind === 'num' && factor.value === 0) continue;
        const match = denominator.findIndex((denominatorFactor) =>
          areEquivalentCalcNodes(factor!, denominatorFactor),
        );
        if (match !== -1) {
          numerator.splice(i, 1);
          denominator.splice(match, 1);
        }
      }
      const isUnitlessOne = (value: CalcNode): boolean =>
        value.kind === 'num' && value.unit === '' && value.value === 1;
      const remainingNumerator = numerator.filter(
        (value) => !isUnitlessOne(value),
      );
      const remainingDenominator = denominator.filter(
        (value) => !isUnitlessOne(value),
      );
      const product = (items: CalcNode[]): CalcNode => {
        if (items.length === 0) return calcNum(1);
        if (items.length === 1) return items[0]!;
        return { kind: 'mul', items };
      };
      if (remainingDenominator.length === 0) {
        return product(remainingNumerator);
      }
      if (
        remainingDenominator.length === 1 &&
        remainingDenominator[0]!.kind === 'num' &&
        remainingDenominator[0]!.unit === '' &&
        remainingDenominator[0]!.value !== 0
      ) {
        const divisor = remainingDenominator[0]!.value;
        return simplifyCalcNode({
          kind: 'mul',
          items: [calcNum(1 / divisor), ...remainingNumerator],
        });
      }
      return {
        kind: 'div',
        left: product(remainingNumerator),
        right: product(remainingDenominator),
      };
    }
    case 'add': {
      const terms: AddTerm[] = [];
      for (const item of node.items) flattenAddTerms(item, 1, terms);
      const combined: Array<{ base: CalcNode; coefficient: number }> = [];
      for (const term of terms) {
        const simplified = simplifyCalcNode(term.node);
        let coefficient = term.sign;
        let base: CalcNode = simplified;
        if (simplified.kind === 'mul') {
          const index = simplified.items.findIndex(
            (item) => item.kind === 'num' && item.unit === '',
          );
          if (index !== -1) {
            const factor = simplified.items[index];
            if (factor !== undefined && factor.kind === 'num') {
              coefficient *= factor.value;
              const rest = simplified.items.filter((_, i) => i !== index);
              base =
                rest.length === 0
                  ? calcNum(1)
                  : rest.length === 1
                    ? rest[0]!
                    : { kind: 'mul', items: rest };
            }
          }
        }
        if (coefficient === 0) continue;
        const existing = combined.find((entry) =>
          areEquivalentCalcNodes(entry.base, base),
        );
        if (existing) {
          existing.coefficient += coefficient;
        } else {
          combined.push({ base, coefficient });
        }
      }
      const rebuilt: CalcNode[] = [];
      for (const entry of combined) {
        if (entry.coefficient === 0) continue;
        if (entry.coefficient === 1) {
          rebuilt.push(entry.base);
        } else if (entry.coefficient === -1) {
          rebuilt.push({ kind: 'neg', node: entry.base });
        } else {
          rebuilt.push({
            kind: 'mul',
            items: [calcNum(entry.coefficient), entry.base],
          });
        }
      }
      if (rebuilt.length === 0) return calcNum(0);
      if (rebuilt.length === 1) return rebuilt[0]!;
      return { kind: 'add', items: rebuilt };
    }
    default:
      return node;
  }
}

function calcNodeSign(node: CalcNode, relPath: string): CalcSign {
  const constant = evaluateConstantCalcNode(node);
  if (constant !== null) return signOfValue(constant.value);
  switch (node.kind) {
    case 'ident':
      return isLiveScaleIdentifier(node.value, relPath)
        ? 'positive'
        : 'unknown';
    case 'group':
      return calcNodeSign(node.node, relPath);
    case 'neg':
      return flipCalcSign(calcNodeSign(node.node, relPath));
    case 'add':
      return addCalcSigns(
        node.items.map((item) => calcNodeSign(item, relPath)),
      );
    case 'mul':
      return mulCalcSigns(
        node.items.map((item) => calcNodeSign(item, relPath)),
      );
    case 'div': {
      const left = calcNodeSign(node.left, relPath);
      const right = calcNodeSign(node.right, relPath);
      if (right === 'positive') return left;
      if (right === 'negative') return flipCalcSign(left);
      return 'unknown';
    }
    case 'call': {
      const name = node.name.toLowerCase();
      if (name === 'var') {
        const first = node.args[0];
        return first?.kind === 'ident' &&
          isLiveScaleIdentifier(first.value, relPath)
          ? 'positive'
          : 'unknown';
      }
      if (name === 'calc' && node.args.length === 1) {
        return calcNodeSign(node.args[0]!, relPath);
      }
      if (name === 'abs' && node.args.length === 1) {
        const sign = calcNodeSign(node.args[0]!, relPath);
        return sign === 'zero' || sign === 'unknown' ? sign : 'positive';
      }
      if (name === 'min' && node.args.length > 0) {
        return minCalcSigns(node.args.map((arg) => calcNodeSign(arg, relPath)));
      }
      if (name === 'max' && node.args.length > 0) {
        return maxCalcSigns(node.args.map((arg) => calcNodeSign(arg, relPath)));
      }
      if (name === 'clamp' && node.args.length === 3) {
        const [minArg, valueArg, maxArg] = node.args;
        return maxCalcSigns([
          calcNodeSign(minArg!, relPath),
          minCalcSigns([
            calcNodeSign(valueArg!, relPath),
            calcNodeSign(maxArg!, relPath),
          ]),
        ]);
      }
      if ((name === 'mod' || name === 'rem') && node.args.length === 2) {
        const dividend = calcNodeSign(node.args[0]!, relPath);
        const divisor = calcNodeSign(node.args[1]!, relPath);
        return dividend === 'zero' &&
          divisor !== 'zero' &&
          divisor !== 'unknown'
          ? 'zero'
          : 'unknown';
      }
      if (name === 'round') {
        const valueArg = roundValueArg(node.args);
        return valueArg !== undefined &&
          calcNodeSign(valueArg, relPath) === 'zero'
          ? 'zero'
          : 'unknown';
      }
      if (name === 'sign' && node.args.length === 1) {
        return calcNodeSign(node.args[0]!, relPath);
      }
      return 'unknown';
    }
    default:
      return 'unknown';
  }
}

function isZeroConstant(value: ConstCalcValue | null): boolean {
  return value !== null && value.value === 0;
}

function isZeroCalcNode(node: CalcNode, relPath: string): boolean {
  const simplified = simplifyCalcNode(node);
  if (!areEquivalentCalcNodes(simplified, node)) {
    return isZeroCalcNode(simplified, relPath);
  }
  switch (node.kind) {
    case 'num':
      return node.value === 0;
    case 'neg':
    case 'group':
      return isZeroCalcNode(node.node, relPath);
    case 'mul':
      return (
        node.items.some((item) => isZeroCalcNode(item, relPath)) ||
        isZeroConstant(evaluateConstantCalcNode(node))
      );
    case 'div': {
      const value = evaluateConstantCalcNode(node);
      if (value !== null) return isZeroConstant(value);
      return (
        isZeroCalcNode(node.left, relPath) &&
        !isZeroCalcNode(node.right, relPath)
      );
    }
    case 'add':
      return (
        isZeroConstant(evaluateConstantCalcNode(node)) || addCancelsToZero(node)
      );
    case 'call': {
      if (isZeroConstant(evaluateConstantCalcNode(node))) return true;
      const name = node.name.toLowerCase();
      if (
        name === 'calc' &&
        node.args.length === 1 &&
        isZeroCalcNode(node.args[0]!, relPath)
      ) {
        return true;
      }
      if (
        ['sin', 'tan', 'asin', 'atan', 'sign', 'sqrt'].includes(name) &&
        node.args.length === 1 &&
        isZeroCalcNode(node.args[0]!, relPath)
      ) {
        return true;
      }
      if (name === 'atan2' && node.args.length === 2) {
        return (
          isZeroCalcNode(node.args[0]!, relPath) &&
          calcNodeSign(node.args[1]!, relPath) === 'positive'
        );
      }
      if (name === 'pow' && node.args.length === 2) {
        return (
          isZeroCalcNode(node.args[0]!, relPath) &&
          calcNodeSign(node.args[1]!, relPath) === 'positive'
        );
      }
      if (name === 'min') {
        return node.args.some((arg) => isZeroCalcNode(arg, relPath));
      }
      if (name === 'max') {
        return (
          (node.args.length > 0 &&
            node.args.every((arg) => isZeroCalcNode(arg, relPath))) ||
          calcNodeSign(node, relPath) === 'zero'
        );
      }
      if (name === 'clamp') {
        return (
          (node.args.length === 3 &&
            isZeroCalcNode(node.args[0]!, relPath) &&
            isZeroCalcNode(node.args[2]!, relPath)) ||
          calcNodeSign(node, relPath) === 'zero'
        );
      }
      if (name === 'abs' && node.args.length === 1) {
        return isZeroCalcNode(node.args[0]!, relPath);
      }
      if ((name === 'mod' || name === 'rem') && node.args.length === 2) {
        return (
          isZeroCalcNode(node.args[0]!, relPath) &&
          !isZeroCalcNode(node.args[1]!, relPath)
        );
      }
      if (name === 'round') {
        const valueArg = roundValueArg(node.args);
        return valueArg !== undefined && isZeroCalcNode(valueArg, relPath);
      }
      return false;
    }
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
      if (isZeroCalcNode(node, relPath)) return false;
      return node.args.some((arg) => calcNodeUsesLiveScale(arg, relPath));
    case 'add':
      if (isZeroCalcNode(node, relPath)) return false;
      return node.items.some((item) => calcNodeUsesLiveScale(item, relPath));
    case 'mul':
      if (isZeroCalcNode(node, relPath)) return false;
      return node.items.some((item) => calcNodeUsesLiveScale(item, relPath));
    case 'div':
      if (isZeroCalcNode(node, relPath)) return false;
      return (
        calcNodeUsesLiveScale(node.left, relPath) &&
        !calcNodeUsesLiveScale(node.right, relPath)
      );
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

function fontSizeComponent(value: string): string {
  let depth = 0;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (ch === '/' && depth === 0) {
      return value.slice(0, i);
    }
  }
  return value;
}

function expandSameRuleCustomProperties(
  decl: Declaration,
  value: string,
  relPath: string,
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
    const fallback = args.slice(1).join(',').trim();
    if (customProperties.has(name)) {
      result += expandSameRuleCustomProperties(
        decl,
        customProperties.get(name)!,
        relPath,
        depth + 1,
      );
    } else if (isLiveScaleIdentifier(name, relPath)) {
      // Keep live scale references verbatim so the token check still sees
      // them after resolving surrounding fallback wrappers.
      result += value.slice(start, index + 1);
    } else if (fallback) {
      // For an undefined property the fallback is the value CSS uses; expand
      // it recursively so a same-rule custom property hidden inside is caught.
      result += expandSameRuleCustomProperties(
        decl,
        fallback,
        relPath,
        depth + 1,
      );
    } else {
      result += value.slice(start, index + 1);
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
    const resolved = expandSameRuleCustomProperties(decl, normalized, relPath);
    if (
      CSS_WIDE_KEYWORDS.has(normalized.toLowerCase()) ||
      CSS_WIDE_KEYWORDS.has(resolved.toLowerCase())
    ) {
      return;
    }
    // Same-rule custom properties may hide the px literal (`--size: 12px;
    // font-size: var(--size)`); cross-rule/inherited properties are out of
    // scope for this static guard.
    if (!/\b\d+(?:\.\d+)?(?:e[+-]?\d+)?px\b/i.test(resolved)) {
      return;
    }
    const scaleScope = prop === 'font' ? fontSizeComponent(resolved) : resolved;
    if (usesLiveScaleToken(scaleScope, relPath)) {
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

  it('rejects fallback-scoped custom properties, math/arithmetic zero factors, left-side % and exponent zero multipliers', () => {
    expect(
      findRawPxFontSizeViolations(
        '.fallback-prop { --probe-size: 12px; font-size: var(--missing-size, var(--probe-size)); } .fallback-upper-prop { --probe-size: 12px; font-size: VAR(--missing-size, VAR(--probe-size)); } .min-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * min(0px, 1px)); } .max-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * max(0px, 0px)); } .clamp-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * clamp(0px, 0px, 0px)); } .sub-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * 1px * (1 - 1)); } .percent-left-zero { font-size: calc(12px + 0% * var(--web-shell-font-scale, 1)); } .exp-zero { font-size: calc(12px + 0e1 * var(--web-shell-font-scale, 1)); }',
        'components/Example.module.css',
      ).map((v) => v.selector),
    ).toEqual([
      '.fallback-prop',
      '.fallback-upper-prop',
      '.min-zero',
      '.max-zero',
      '.clamp-zero',
      '.sub-zero',
      '.percent-left-zero',
      '.exp-zero',
    ]);

    expect(
      findRawPxFontSizeViolations(
        '.ok-min-nonzero { font-size: calc(12px + var(--web-shell-font-scale, 1) * min(1px, 2px)); } .ok-max-nonzero { font-size: calc(12px + var(--web-shell-font-scale, 1) * max(1px, 0px)); } .ok-clamp-nonzero { font-size: calc(12px + var(--web-shell-font-scale, 1) * clamp(1px, 2px, 3px)); } .ok-sub-nonzero { font-size: calc(12px * var(--web-shell-font-scale, 1) * (2 - 1)); } .ok-mixed-unit-sub { font-size: calc(12px + var(--web-shell-font-scale, 1) * (1vw - 1px)); } .ok-mixed-unit-min { font-size: calc(12px + var(--web-shell-font-scale, 1) * min(1vw, 2px)); } .ok-undefined-fallback-token { font-size: var(--missing-size, calc(12px * var(--web-shell-font-scale, 1))); }',
        'components/Example.module.css',
      ),
    ).toEqual([]);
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

  it('rejects zero-factor math functions, division zeros, and fake/care token fallback indirection', () => {
    expect(
      findRawPxFontSizeViolations(
        '.div-sub-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * 1px * (1 / 2 - 0.5)); } .min-var-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * min(0px, calc(1px * var(--web-shell-font-scale, 1)))); } .clamp-var-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * clamp(0px, calc(1px * var(--web-shell-font-scale, 1)), 0px)); } .min-vw-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * min(0px, 1vw)); } .min-pct-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * min(0px, 10%)); } .fake-token-fallback { --probe-size: 12px; font-size: var(--web-shell-text-fake, var(--probe-size)); } .care-outside-fallback { --probe-size: 12px; font-size: var(--web-shell-care-font-scale, var(--probe-size)); } .nested-fake-fallback { --probe-size: 12px; font-size: var(--missing-size, var(--web-shell-text-fake, var(--probe-size))); } .abs-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * abs(0px)); } .mod-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * mod(1px, 1px)); } .rem-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * rem(1px, 1px)); } .round-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * round(0px, 1px)); }',
        'components/Example.module.css',
      ).map((v) => v.selector),
    ).toEqual([
      '.div-sub-zero',
      '.min-var-zero',
      '.clamp-var-zero',
      '.min-vw-zero',
      '.min-pct-zero',
      '.fake-token-fallback',
      '.care-outside-fallback',
      '.nested-fake-fallback',
      '.abs-zero',
      '.mod-zero',
      '.rem-zero',
      '.round-zero',
    ]);

    expect(
      findRawPxFontSizeViolations(
        '.ok-real-token-fallback { --probe-size: 12px; font-size: var(--web-shell-text-xs, var(--probe-size)); } .ok-div-nonzero { font-size: calc(12px * var(--web-shell-font-scale, 1) * (3 / 2 - 0.5)); } .ok-abs-nonzero { font-size: calc(12px + var(--web-shell-font-scale, 1) * abs(-1px)); } .ok-mod-nonzero { font-size: calc(12px + var(--web-shell-font-scale, 1) * mod(2px, 3px)); } .ok-round-nonzero { font-size: calc(12px + var(--web-shell-font-scale, 1) * round(1px, 1px)); }',
        'components/Example.module.css',
      ),
    ).toEqual([]);

    // In care mode the care-scale token itself is live and its fallback is
    // not used, so the same declaration is allowed there.
    expect(
      findRawPxFontSizeViolations(
        '.care-token-fallback { --probe-size: 12px; font-size: var(--web-shell-care-font-scale, var(--probe-size)); }',
        'care-mode/care-mode.css',
      ),
    ).toEqual([]);
  });

  it('parses signed numbers, unary plus, divisor policy, exponent px, and font shorthand size scope', () => {
    expect(
      findRawPxFontSizeViolations(
        '.neg-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * -0px); } .neg-pct { font-size: calc(12px + var(--web-shell-font-scale, 1) * -0%); } .neg-chain { font-size: calc(12px + var(--web-shell-font-scale, 1) * 1px * (-1 + 1)); } .neg-left { font-size: calc(12px + -0px * var(--web-shell-font-scale, 1)); } .unary-plus { font-size: calc(12px + 1px * (+1 - 1) * var(--web-shell-font-scale, 1)); } .div-scale-denominator { font-size: calc(12px / var(--web-shell-font-scale, 1)); } .exp-px { font-size: 2e1px; } .font-line-height-scale { font: 12px/var(--web-shell-font-scale, 1) sans-serif; }',
        'components/Example.module.css',
      ).map((v) => v.selector),
    ).toEqual([
      '.neg-zero',
      '.neg-pct',
      '.neg-chain',
      '.neg-left',
      '.unary-plus',
      '.div-scale-denominator',
      '.exp-px',
      '.font-line-height-scale',
    ]);

    expect(
      findRawPxFontSizeViolations(
        '.ok-signed-scaled { font-size: calc(12px * var(--web-shell-font-scale, 1) * (+1)); } .ok-unary-plus-nonzero { font-size: calc(12px * var(--web-shell-font-scale, 1) * (+2 - 1)); } .ok-div-scale-numerator { font-size: calc(12px * var(--web-shell-font-scale, 1) / 2); } .ok-font-scale-in-size { font: calc(12px * var(--web-shell-font-scale, 1))/1.4 sans-serif; } .ok-exp-scaled { font-size: calc(2e1px * var(--web-shell-font-scale, 1)); }',
        'components/Example.module.css',
      ),
    ).toEqual([]);
  });

  it('rejects remaining CSS math functions and dynamic zero-factor bypasses', () => {
    expect(
      findRawPxFontSizeViolations(
        '.sin-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * 1px * sin(0deg)); } .cos-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * 1px * cos(90deg)); } .tan-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * 1px * tan(0deg)); } .asin-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * 1px * sin(asin(0))); } .acos-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * 1px * sin(acos(1))); } .atan-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * 1px * sin(atan(0))); } .atan2-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * 1px * sin(atan2(0, 1))); } .pow-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * 1px * pow(0, 2)); } .sqrt-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * 1px * sqrt(0)); } .hypot-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * hypot(0px, 0px)); } .log-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * 1px * log(1)); } .sign-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * 1px * sign(0)); } .exp-sub-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * 1px * (exp(0) - 1)); } .round-strategy-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * round(up, 0px, calc(1px * var(--web-shell-font-scale, 1)))); } .cos-grad-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * 1px * cos(100grad)); } .dynamic-sub-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * 1px * (var(--web-shell-font-scale, 1) - var(--web-shell-font-scale, 1))); } .dynamic-sub-reordered-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * 1px * (2 * var(--web-shell-font-scale, 1) - var(--web-shell-font-scale, 1) * 2)); } .dynamic-div-sub-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * 1px * (var(--web-shell-font-scale, 1) / var(--web-shell-font-scale, 1) - 1)); } .round-dynamic-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * round(0px, calc(1px * var(--web-shell-font-scale, 1)))); } .mod-dynamic-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * mod(0px, calc(1px * var(--web-shell-font-scale, 1)))); } .rem-dynamic-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * rem(0px, calc(1px * var(--web-shell-font-scale, 1)))); } .max-negative-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * max(0px, -1px * var(--web-shell-font-scale, 1))); }',
        'components/Example.module.css',
      ).map((v) => v.selector),
    ).toEqual([
      '.sin-zero',
      '.cos-zero',
      '.tan-zero',
      '.asin-zero',
      '.acos-zero',
      '.atan-zero',
      '.atan2-zero',
      '.pow-zero',
      '.sqrt-zero',
      '.hypot-zero',
      '.log-zero',
      '.sign-zero',
      '.exp-sub-zero',
      '.round-strategy-zero',
      '.cos-grad-zero',
      '.dynamic-sub-zero',
      '.dynamic-sub-reordered-zero',
      '.dynamic-div-sub-zero',
      '.round-dynamic-zero',
      '.mod-dynamic-zero',
      '.rem-dynamic-zero',
      '.max-negative-zero',
    ]);

    expect(
      findRawPxFontSizeViolations(
        '.ok-sin-nonzero { font-size: calc(12px * var(--web-shell-font-scale, 1) * sin(90deg)); } .ok-cos-nonzero { font-size: calc(12px * var(--web-shell-font-scale, 1) * cos(0deg)); } .ok-tan-nonzero { font-size: calc(12px * var(--web-shell-font-scale, 1) * tan(45deg)); } .ok-atan2-nonzero { font-size: calc(12px * var(--web-shell-font-scale, 1) * sin(atan2(1, 0))); } .ok-pow-nonzero { font-size: calc(12px * var(--web-shell-font-scale, 1) * pow(2, 1)); } .ok-sqrt-nonzero { font-size: calc(12px * var(--web-shell-font-scale, 1) * sqrt(4)); } .ok-hypot-nonzero { font-size: calc(12px * var(--web-shell-font-scale, 1) + hypot(3px, 4px) - 5px); } .ok-log-nonzero { font-size: calc(12px * var(--web-shell-font-scale, 1) * log(2)); } .ok-sign-nonzero { font-size: calc(12px * var(--web-shell-font-scale, 1) * sign(1)); } .ok-exp-nonzero { font-size: calc(12px + var(--web-shell-font-scale, 1) * 1px * exp(0)); } .ok-max-positive { font-size: calc(12px * var(--web-shell-font-scale, 1) + max(0px, 1px * var(--web-shell-font-scale, 1))); } .ok-mod-dynamic-nonzero { font-size: calc(12px + var(--web-shell-font-scale, 1) * mod(5px, calc(2px * var(--web-shell-font-scale, 1)))); } .ok-round-dynamic-nonzero { font-size: calc(12px + var(--web-shell-font-scale, 1) * round(2px, calc(1px * var(--web-shell-font-scale, 1)))); }',
        'components/Example.module.css',
      ),
    ).toEqual([]);
  });

  it('rejects algebraic zero cancellations with identities, coefficients, and reordered sums', () => {
    expect(
      findRawPxFontSizeViolations(
        '.mul-one-cancel-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * 1px * (var(--web-shell-font-scale, 1) * 1 - var(--web-shell-font-scale, 1))); } .div-one-cancel-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * 1px * (var(--web-shell-font-scale, 1) / 1 - var(--web-shell-font-scale, 1))); } .double-add-cancel-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * 1px * (var(--web-shell-font-scale, 1) + var(--web-shell-font-scale, 1) - 2 * var(--web-shell-font-scale, 1))); } .scaled-div-cancel-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * 1px * (2 * var(--web-shell-font-scale, 1) / var(--web-shell-font-scale, 1) - 2)); } .half-div-cancel-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * 1px * (var(--web-shell-font-scale, 1) / 2 * 2 - var(--web-shell-font-scale, 1))); } .pow-one-cancel-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * 1px * (pow(var(--web-shell-font-scale, 1), 1) - var(--web-shell-font-scale, 1))); } .atan2-symbolic-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * 1px * sin(atan2(0, var(--web-shell-font-scale, 1)))); } .reordered-nested-add-zero { font-size: calc(12px + var(--web-shell-font-scale, 1) * 1px * ((var(--web-shell-font-scale, 1) + 1) * (var(--web-shell-font-scale, 1) + 1) - (1 + var(--web-shell-font-scale, 1)) * (1 + var(--web-shell-font-scale, 1)))); }',
        'components/Example.module.css',
      ).map((v) => v.selector),
    ).toEqual([
      '.mul-one-cancel-zero',
      '.div-one-cancel-zero',
      '.double-add-cancel-zero',
      '.scaled-div-cancel-zero',
      '.half-div-cancel-zero',
      '.pow-one-cancel-zero',
      '.atan2-symbolic-zero',
      '.reordered-nested-add-zero',
    ]);

    expect(
      findRawPxFontSizeViolations(
        '.ok-mul-one-nonzero { font-size: calc(12px * var(--web-shell-font-scale, 1) * (2 * 1)); } .ok-div-one-nonzero { font-size: calc(12px * var(--web-shell-font-scale, 1) / 1); } .ok-double-add-nonzero { font-size: calc(12px * var(--web-shell-font-scale, 1) * (var(--web-shell-font-scale, 1) + var(--web-shell-font-scale, 1))); } .ok-scaled-div-nonzero { font-size: calc(12px * var(--web-shell-font-scale, 1) * (2 * var(--web-shell-font-scale, 1) / var(--web-shell-font-scale, 1))); } .ok-half-div-nonzero { font-size: calc(12px * var(--web-shell-font-scale, 1) / 2); } .ok-pow-one-nonzero { font-size: calc(12px * pow(var(--web-shell-font-scale, 1), 1)); }',
        'components/Example.module.css',
      ),
    ).toEqual([]);
  });
});
