/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { parse, type ParserPlugin } from '@babel/parser';
import type * as t from '@babel/types';

const SKIP_KEYS = new Set(['skip', 'todo', 'skipIf', 'runIf', 'fixme']);
const STANDARD_ROOTS = new Set([
  'it',
  'test',
  'describe',
  'suite',
  'xit',
  'xtest',
  'xdescribe',
]);
const TEST_MODULE_RE = /^(?:node:test|vitest|jest|@jest\/globals|mocha)$/;

type Binding =
  | { kind: 'testRoot' }
  | { kind: 'testNamespace' }
  | { kind: 'skipFunction' }
  | { kind: 'contextParam' }
  | { kind: 'testCollection' }
  | {
      kind: 'value';
      init: t.Expression | null;
      declLines: number[];
    }
  | { kind: 'other' };

type Resolved =
  | { kind: 'testRoot' }
  | { kind: 'testNamespace' }
  | { kind: 'skipFunction' }
  | { kind: 'contextParam' }
  | { kind: 'testCollection' }
  | { kind: 'other'; init?: t.Expression | null; declLines?: number[] };

type ValueKind =
  | 'testNamespace'
  | 'testRoot'
  | 'skipFunction'
  | 'contextParam'
  | 'other';

interface OptionState {
  skip: boolean;
  lines: Set<number>;
  hasSkipKey: boolean;
}

interface TruthyResult {
  value: boolean;
  lines: Set<number>;
}

interface DescriptorTruth {
  defined: boolean;
  truthy: boolean;
}

class SkipDetector {
  private scopes: Array<Map<string, Binding>> = [new Map()];
  private lines = new Set<number>();
  private thisContextStack: boolean[] = [false];

  constructor(private readonly addedLines?: Set<number>) {}

  detect(source: string, file: string): boolean {
    const plugins: ParserPlugin[] = [];
    if (file.endsWith('.tsx')) plugins.push('jsx', 'typescript');
    else if (/\.[cm]?ts$/.test(file)) plugins.push('typescript');
    else plugins.push('jsx');
    plugins.push('decorators-legacy');
    const parseWith = (parserPlugins: ParserPlugin[]) =>
      parse(source, {
        sourceType: 'unambiguous',
        plugins: parserPlugins,
        allowReturnOutsideFunction: true,
        allowAwaitOutsideFunction: true,
        allowSuperOutsideMethod: true,
        allowUndeclaredExports: true,
      });
    let ast: ReturnType<typeof parse>;
    try {
      ast = parseWith(plugins);
    } catch (err) {
      if (!/\.[cm]?ts$/.test(file) || file.endsWith('.tsx')) throw err;
      ast = parseWith(['jsx', 'typescript', 'decorators-legacy']);
    }
    this.walk(ast.program, false);
    if (this.lines.size === 0) return false;
    if (!this.addedLines) return true;
    for (const line of this.lines) {
      if (this.addedLines.has(line)) return true;
    }
    return false;
  }

  private mark(node: t.Node | null | undefined): void {
    if (!node?.loc) return;
    for (let line = node.loc.start.line; line <= node.loc.end.line; line++) {
      this.lines.add(line);
    }
  }

  private markLines(lines: Iterable<number>): void {
    for (const line of lines) this.lines.add(line);
  }

  private nodeLines(node: t.Node | null | undefined): number[] {
    if (!node?.loc) return [];
    const out: number[] = [];
    for (let line = node.loc.start.line; line <= node.loc.end.line; line++) {
      out.push(line);
    }
    return out;
  }

  private pushScope(): void {
    this.scopes.push(new Map());
  }

  private popScope(): void {
    this.scopes.pop();
  }

  private declare(name: string, binding: Binding): void {
    this.scopes[this.scopes.length - 1]!.set(name, binding);
  }

  private lookup(name: string): Binding | undefined {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const binding = this.scopes[i]!.get(name);
      if (binding) return binding;
    }
    return undefined;
  }

  private updateBinding(name: string, binding: Binding): void {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      if (this.scopes[i]!.has(name)) {
        this.scopes[i]!.set(name, binding);
        return;
      }
    }
    this.scopes[0]!.set(name, binding);
  }

  private unwrap(node: t.Node | null | undefined): t.Node | null {
    let current = node ?? null;
    while (current) {
      if (
        current.type === 'TSAsExpression' ||
        current.type === 'TSSatisfiesExpression' ||
        current.type === 'TSNonNullExpression' ||
        current.type === 'TSTypeAssertion' ||
        current.type === 'ParenthesizedExpression'
      ) {
        current = current.expression as t.Node;
        continue;
      }
      break;
    }
    return current;
  }

  private staticKeyName(
    key: t.Node | null | undefined,
    computed: boolean | undefined,
  ): string | null {
    const unwrapped = this.unwrap(key);
    if (!unwrapped) return null;
    if (!computed && unwrapped.type === 'Identifier') return unwrapped.name;
    return this.constantString(unwrapped);
  }

  private constantString(
    expr: t.Node | null | undefined,
    visiting = new Set<t.Node>(),
    memo = new Map<t.Node, string | null>(),
  ): string | null {
    const node = this.unwrap(expr);
    if (!node) return null;
    if (memo.has(node)) return memo.get(node) ?? null;
    if (visiting.has(node)) return null;
    visiting.add(node);
    let result: string | null = null;
    if (node.type === 'StringLiteral') {
      result = node.value;
    } else if (node.type === 'TemplateLiteral') {
      if (node.expressions.length === 0) {
        const quasi = node.quasis[0]?.value;
        if (quasi) {
          result =
            typeof quasi.cooked === 'string'
              ? quasi.cooked
              : (quasi.raw ?? null);
        }
      }
    } else if (node.type === 'BinaryExpression' && node.operator === '+') {
      const left = this.constantString(node.left, visiting, memo);
      const right = this.constantString(node.right, visiting, memo);
      result = left !== null && right !== null ? left + right : null;
    } else if (node.type === 'Identifier') {
      const binding = this.lookup(node.name);
      if (binding?.kind === 'value' && binding.init) {
        result = this.constantString(binding.init, visiting, memo);
      }
    }
    visiting.delete(node);
    memo.set(node, result);
    return result;
  }

  private resolveExpr(
    expr: t.Node | null | undefined,
    seen = new Set<t.Node>(),
  ): Resolved {
    const node = this.unwrap(expr);
    if (!node || seen.has(node)) return { kind: 'other' };
    seen.add(node);
    if (node.type === 'ThisExpression') {
      return this.thisContextStack[this.thisContextStack.length - 1]
        ? { kind: 'contextParam' }
        : { kind: 'other' };
    }
    if (node.type === 'AwaitExpression') {
      return this.resolveExpr(node.argument, seen);
    }
    if (node.type === 'ImportExpression') {
      const source = this.unwrap(node.source);
      return source?.type === 'StringLiteral' &&
        TEST_MODULE_RE.test(source.value)
        ? { kind: 'testNamespace' }
        : { kind: 'other' };
    }
    if (node.type === 'Identifier') {
      if (STANDARD_ROOTS.has(node.name)) return { kind: 'testRoot' };
      const binding = this.lookup(node.name);
      if (!binding) return { kind: 'other' };
      switch (binding.kind) {
        case 'testRoot':
          return { kind: 'testRoot' };
        case 'testNamespace':
          return { kind: 'testNamespace' };
        case 'skipFunction':
          return { kind: 'skipFunction' };
        case 'contextParam':
          return { kind: 'contextParam' };
        case 'testCollection':
          return { kind: 'testCollection' };
        case 'other':
          return { kind: 'other' };
        case 'value': {
          if (!binding.init) return { kind: 'other' };
          const resolved = this.resolveExpr(binding.init, seen);
          if (resolved.kind === 'other') {
            return {
              kind: 'other',
              init: binding.init,
              declLines: binding.declLines,
            };
          }
          return resolved;
        }
        default:
          return { kind: 'other' };
      }
    }
    if (
      node.type === 'MemberExpression' ||
      node.type === 'OptionalMemberExpression'
    ) {
      const object = this.resolveExpr(node.object, seen);
      const key = this.staticKeyName(node.property, node.computed);
      if (object.kind === 'testNamespace' && key) {
        if (STANDARD_ROOTS.has(key)) return { kind: 'testRoot' };
        if (SKIP_KEYS.has(key)) return { kind: 'skipFunction' };
      }
      if (
        key &&
        SKIP_KEYS.has(key) &&
        (object.kind === 'testRoot' || object.kind === 'contextParam')
      ) {
        return { kind: 'skipFunction' };
      }
      if (object.kind === 'testRoot' && key !== null && !SKIP_KEYS.has(key)) {
        return { kind: 'testRoot' };
      }
      if (object.kind === 'skipFunction' && key !== null) {
        return { kind: 'skipFunction' };
      }
      return { kind: 'other' };
    }
    if (node.type === 'CallExpression') {
      const requiredModule = this.requireModuleName(node);
      if (requiredModule && TEST_MODULE_RE.test(requiredModule)) {
        return { kind: 'testNamespace' };
      }
      const callee = this.unwrap(node.callee);
      if (callee?.type === 'Import') {
        const arg = node.arguments[0];
        return arg?.type === 'StringLiteral' && TEST_MODULE_RE.test(arg.value)
          ? { kind: 'testNamespace' }
          : { kind: 'other' };
      }
      if (
        callee?.type === 'MemberExpression' ||
        callee?.type === 'OptionalMemberExpression'
      ) {
        const object = this.resolveExpr(callee.object, seen);
        const key = this.staticKeyName(callee.property, callee.computed);
        if (object.kind === 'testRoot' && key === 'extend') {
          return { kind: 'testRoot' };
        }
      }
      return { kind: 'other' };
    }
    if (node.type === 'ArrayExpression') {
      const hasRoot = node.elements.some((el) => {
        if (!el || el.type === 'SpreadElement') return false;
        const resolved = this.resolveExpr(el, seen);
        return (
          resolved.kind === 'testRoot' || resolved.kind === 'testCollection'
        );
      });
      return hasRoot ? { kind: 'testCollection' } : { kind: 'other' };
    }
    return { kind: 'other' };
  }

  private truthiness(
    expr: t.Node | null | undefined,
    lines: Set<number>,
    visiting = new Set<t.Node>(),
    memo = new Map<t.Node, TruthyResult>(),
  ): boolean {
    const result = this.evaluateTruthiness(expr, visiting, memo);
    for (const line of result.lines) lines.add(line);
    return result.value;
  }

  private evaluateTruthiness(
    expr: t.Node | null | undefined,
    visiting: Set<t.Node>,
    memo: Map<t.Node, TruthyResult>,
  ): TruthyResult {
    const node = this.unwrap(expr);
    if (!node) return { value: false, lines: new Set() };
    const cached = memo.get(node);
    if (cached) return cached;
    if (visiting.has(node)) return { value: false, lines: new Set() };
    visiting.add(node);
    let result: TruthyResult = { value: false, lines: new Set() };
    switch (node.type) {
      case 'BooleanLiteral':
        result = { value: node.value, lines: new Set() };
        break;
      case 'NumericLiteral':
        result = { value: node.value !== 0, lines: new Set() };
        break;
      case 'StringLiteral':
        result = { value: node.value.length > 0, lines: new Set() };
        break;
      case 'NullLiteral':
        break;
      case 'ObjectExpression':
      case 'ArrayExpression':
      case 'ArrowFunctionExpression':
      case 'FunctionExpression':
      case 'NewExpression':
        result = { value: true, lines: new Set() };
        break;
      case 'Identifier': {
        if (node.name === 'undefined' || node.name === 'NaN') break;
        if (node.name === 'Infinity') {
          result = { value: true, lines: new Set() };
          break;
        }
        const binding = this.lookup(node.name);
        if (binding?.kind === 'value' && binding.init) {
          const inner = this.evaluateTruthiness(binding.init, visiting, memo);
          const lines = new Set(inner.lines);
          if (inner.value) {
            for (const line of binding.declLines) lines.add(line);
          }
          result = { value: inner.value, lines };
        } else {
          result = { value: binding === undefined, lines: new Set() };
        }
        break;
      }
      case 'UnaryExpression': {
        const arg = node.argument;
        if (node.operator === '!') {
          const inner = this.evaluateTruthiness(arg, visiting, memo);
          result = { value: !inner.value, lines: new Set(inner.lines) };
        } else if (node.operator === '+' || node.operator === '-') {
          const unwrapped = this.unwrap(arg);
          result = {
            value:
              unwrapped?.type === 'NumericLiteral' && unwrapped.value !== 0,
            lines: new Set(),
          };
        } else if (node.operator === '~') {
          const unwrapped = this.unwrap(arg);
          result = {
            value:
              unwrapped?.type === 'NumericLiteral' && ~unwrapped.value !== 0,
            lines: new Set(),
          };
        }
        break;
      }
      case 'LogicalExpression': {
        const left = this.evaluateTruthiness(node.left, visiting, memo);
        if (node.operator === '&&') {
          if (!left.value) {
            result = { value: false, lines: new Set(left.lines) };
          } else {
            const right = this.evaluateTruthiness(node.right, visiting, memo);
            result = {
              value: right.value,
              lines: new Set([...left.lines, ...right.lines]),
            };
          }
        } else if (left.value) {
          result = { value: true, lines: new Set(left.lines) };
        } else {
          const right = this.evaluateTruthiness(node.right, visiting, memo);
          result = {
            value: right.value,
            lines: new Set([...left.lines, ...right.lines]),
          };
        }
        break;
      }
      case 'ConditionalExpression': {
        const consequent = this.evaluateTruthiness(
          node.consequent,
          visiting,
          memo,
        );
        if (consequent.value) {
          result = consequent;
        } else {
          const alternate = this.evaluateTruthiness(
            node.alternate,
            visiting,
            memo,
          );
          result = {
            value: alternate.value,
            lines: new Set([...consequent.lines, ...alternate.lines]),
          };
        }
        break;
      }
      default: {
        const resolved = this.resolveExpr(node);
        result = {
          value:
            resolved.kind === 'testRoot' || resolved.kind === 'skipFunction',
          lines: new Set(),
        };
        break;
      }
    }
    visiting.delete(node);
    memo.set(node, result);
    return result;
  }

  private combineLines(...sets: Array<Iterable<number>>): Set<number> {
    const out = new Set<number>();
    for (const set of sets) {
      for (const line of set) out.add(line);
    }
    return out;
  }

  private resolveOption(
    expr: t.Node | null | undefined,
    visiting = new Set<t.Node>(),
    memo = new Map<t.Node, OptionState>(),
  ): OptionState {
    const node = this.unwrap(expr);
    if (!node) return this.emptyOptionState();
    const cached = memo.get(node);
    if (cached) return cached;
    if (visiting.has(node)) return this.emptyOptionState();
    visiting.add(node);
    let result: OptionState;
    try {
      result = this.resolveOptionNode(node, visiting, memo);
    } finally {
      visiting.delete(node);
    }
    memo.set(node, result);
    return result;
  }

  private emptyOptionState(): OptionState {
    return { skip: false, lines: new Set(), hasSkipKey: false };
  }

  private resolveObjectExpressionAlias(
    expr: t.Node | null | undefined,
    visiting: Set<t.Node>,
    declLines: number[] = [],
  ): { node: t.ObjectExpression; declLines: number[] } | null {
    const node = this.unwrap(expr);
    if (!node || visiting.has(node)) return null;
    if (node.type === 'ObjectExpression') return { node, declLines };
    if (node.type === 'Identifier') {
      const binding = this.lookup(node.name);
      if (binding?.kind === 'value' && binding.init) {
        visiting.add(node);
        try {
          return this.resolveObjectExpressionAlias(binding.init, visiting, [
            ...declLines,
            ...binding.declLines,
          ]);
        } finally {
          visiting.delete(node);
        }
      }
    }
    return null;
  }

  private getterReturnTruth(node: t.Node | null | undefined): boolean | null {
    const fn = this.unwrap(node);
    if (!fn) return null;
    if (
      fn.type !== 'ArrowFunctionExpression' &&
      fn.type !== 'FunctionExpression' &&
      fn.type !== 'ObjectMethod'
    ) {
      return null;
    }
    const body = fn.body;
    if (body.type !== 'BlockStatement') {
      return this.truthiness(body, new Set());
    }
    if (body.body.length === 0) return false;
    if (body.body.length === 1 && body.body[0]!.type === 'ReturnStatement') {
      const arg = body.body[0]!.argument;
      return arg ? this.truthiness(arg, new Set()) : false;
    }
    return null;
  }

  private descriptorValueTruth(
    expr: t.Node | null | undefined,
    visiting = new Set<t.Node>(),
    memo = new Map<t.Node, DescriptorTruth>(),
  ): DescriptorTruth {
    const node = this.unwrap(expr);
    const empty: DescriptorTruth = { defined: false, truthy: false };
    if (!node) return empty;
    const cached = memo.get(node);
    if (cached) return cached;
    if (visiting.has(node)) return empty;
    visiting.add(node);
    let result: DescriptorTruth = empty;
    if (node.type === 'ObjectExpression') {
      let defined = false;
      let truthy = false;
      for (const prop of node.properties) {
        if (prop.type === 'SpreadElement') {
          const spread = this.descriptorValueTruth(
            prop.argument,
            visiting,
            memo,
          );
          if (spread.defined) {
            defined = true;
            truthy = spread.truthy;
          }
          continue;
        }
        if (prop.type === 'ObjectMethod') {
          const key = this.staticKeyName(prop.key, prop.computed);
          if (key === 'value' || key === 'get' || key === 'set') {
            defined = true;
            truthy =
              key === 'get' ? this.getterReturnTruth(prop) !== false : true;
          }
          continue;
        }
        if (prop.type !== 'ObjectProperty') continue;
        const key = this.staticKeyName(prop.key, prop.computed);
        if (key === 'value') {
          const lines = new Set<number>();
          defined = true;
          truthy = this.truthiness(prop.value, lines);
        } else if (key === 'get') {
          defined = true;
          truthy = this.getterReturnTruth(prop.value) !== false;
        } else if (key === 'set') {
          defined = true;
          truthy = true;
        }
      }
      result = { defined, truthy };
    } else if (node.type === 'Identifier') {
      const binding = this.lookup(node.name);
      if (binding?.kind === 'value' && binding.init) {
        result = this.descriptorValueTruth(binding.init, visiting, memo);
      } else {
        const lines = new Set<number>();
        result = { defined: true, truthy: this.truthiness(node, lines) };
      }
    } else {
      const lines = new Set<number>();
      result = { defined: true, truthy: this.truthiness(node, lines) };
    }
    visiting.delete(node);
    memo.set(node, result);
    return result;
  }

  private resolveOptionNode(
    node: t.Node,
    visiting: Set<t.Node>,
    memo: Map<t.Node, OptionState>,
  ): OptionState {
    const empty: OptionState = {
      skip: false,
      lines: new Set(),
      hasSkipKey: false,
    };
    switch (node.type) {
      case 'ObjectExpression': {
        let skip = false;
        let hasSkipKey = false;
        let lines = new Set<number>();
        for (const prop of node.properties) {
          if (prop.type === 'SpreadElement') {
            const spread = this.resolveOption(prop.argument, visiting, memo);
            if (spread.hasSkipKey) {
              skip = spread.skip;
              hasSkipKey = true;
              lines = spread.skip
                ? new Set([...lines, ...spread.lines])
                : new Set();
            }
            continue;
          }
          if (prop.type !== 'ObjectProperty') continue;
          const key = this.staticKeyName(prop.key, prop.computed);
          if (!key || !SKIP_KEYS.has(key)) continue;
          hasSkipKey = true;
          const valueLines = new Set<number>();
          const truthy = this.truthiness(prop.value, valueLines);
          skip = truthy;
          if (truthy) {
            lines = new Set([...lines, ...this.nodeLines(prop), ...valueLines]);
          } else {
            const propLines = new Set(this.nodeLines(prop));
            lines = new Set([...lines].filter((line) => !propLines.has(line)));
          }
        }
        return { skip, lines, hasSkipKey };
      }
      case 'Identifier': {
        const binding = this.lookup(node.name);
        if (binding?.kind === 'value' && binding.init) {
          const inner = this.resolveOption(binding.init, visiting, memo);
          if (inner.skip) {
            return {
              ...inner,
              lines: this.combineLines(inner.lines, binding.declLines),
            };
          }
          return inner;
        }
        return empty;
      }
      case 'MemberExpression':
      case 'OptionalMemberExpression': {
        const key = this.staticKeyName(node.property, node.computed);
        if (!key) return empty;
        const alias = this.resolveObjectExpressionAlias(node.object, visiting);
        if (alias) {
          for (const prop of alias.node.properties) {
            if (prop.type !== 'ObjectProperty') continue;
            const propKey = this.staticKeyName(prop.key, prop.computed);
            if (propKey !== key) continue;
            if (SKIP_KEYS.has(key)) {
              const valueLines = new Set<number>();
              const truthy = this.truthiness(prop.value, valueLines);
              return {
                skip: truthy,
                hasSkipKey: true,
                lines: truthy
                  ? new Set([
                      ...this.nodeLines(prop),
                      ...valueLines,
                      ...alias.declLines,
                    ])
                  : new Set(),
              };
            }
            const inner = this.resolveOption(prop.value, visiting, memo);
            if (inner.skip) {
              return {
                ...inner,
                lines: this.combineLines(inner.lines, alias.declLines),
              };
            }
            return inner;
          }
        }
        return empty;
      }
      case 'CallExpression': {
        const callee = this.unwrap(node.callee);
        if (
          callee?.type === 'MemberExpression' ||
          callee?.type === 'OptionalMemberExpression'
        ) {
          const object = this.unwrap(callee.object);
          const key = this.staticKeyName(callee.property, callee.computed);
          if (object?.type === 'Identifier' && key === 'freeze') {
            return node.arguments[0]
              ? this.resolveOption(node.arguments[0], visiting, memo)
              : empty;
          }
          if (object?.type === 'Identifier' && key === 'assign') {
            let aggregate: OptionState = {
              skip: false,
              lines: new Set(),
              hasSkipKey: false,
            };
            for (const arg of node.arguments) {
              if (arg.type === 'SpreadElement') continue;
              const item = this.resolveOption(arg, visiting, memo);
              if (item.hasSkipKey) {
                aggregate = {
                  skip: item.skip,
                  lines:
                    item.skip && aggregate.skip
                      ? this.combineLines(aggregate.lines, item.lines)
                      : item.skip
                        ? item.lines
                        : new Set(),
                  hasSkipKey: true,
                };
              }
            }
            return aggregate;
          }
          if (object?.type === 'Identifier' && key === 'defineProperty') {
            const target = node.arguments[0];
            const property = node.arguments[1];
            const descriptor = node.arguments[2];
            if (!target || target.type === 'SpreadElement') return empty;
            const base = this.resolveOption(target, visiting, memo);
            const propKey = property
              ? this.staticKeyName(property, true)
              : null;
            if (!propKey || !SKIP_KEYS.has(propKey)) return base;
            const truthy = this.descriptorValueTruth(descriptor).truthy;
            return {
              skip: truthy,
              hasSkipKey: true,
              lines: truthy
                ? new Set([...base.lines, ...this.nodeLines(node)])
                : new Set(),
            };
          }
          if (object?.type === 'Identifier' && key === 'defineProperties') {
            const target = node.arguments[0];
            const descriptors = node.arguments[1];
            if (!target || target.type === 'SpreadElement') return empty;
            const base = this.resolveOption(target, visiting, memo);
            const descriptorAlias = this.resolveObjectExpressionAlias(
              descriptors,
              visiting,
            );
            if (!descriptorAlias) return base;
            const truthyKeys = new Set<string>();
            const keyLines = new Map<string, Set<number>>();
            const addTruthyKey = (name: string, lines: Set<number>) => {
              truthyKeys.add(name);
              keyLines.set(name, lines);
            };
            if (base.skip) {
              const baseAlias = this.resolveObjectExpressionAlias(
                target,
                visiting,
              );
              if (baseAlias) {
                let sawSkipKey = false;
                for (const prop of baseAlias.node.properties) {
                  if (prop.type === 'SpreadElement') {
                    truthyKeys.add('*');
                    continue;
                  }
                  if (prop.type !== 'ObjectProperty') continue;
                  const baseKey = this.staticKeyName(prop.key, prop.computed);
                  if (!baseKey || !SKIP_KEYS.has(baseKey)) continue;
                  const valueLines = new Set<number>();
                  if (this.truthiness(prop.value, valueLines)) {
                    sawSkipKey = true;
                    addTruthyKey(
                      baseKey,
                      this.combineLines(
                        baseAlias.declLines,
                        this.nodeLines(prop),
                        valueLines,
                      ),
                    );
                  }
                }
                if (!sawSkipKey && truthyKeys.size === 0) {
                  truthyKeys.add('*');
                }
              } else {
                truthyKeys.add('*');
              }
            }
            let hasSkipKey = base.hasSkipKey;
            const descriptorEntries: Array<{
              key: string;
              value: t.Node;
              lines: Set<number>;
            }> = [];
            const seenDescriptorObjects = new Set<t.Node>();
            const collectDescriptorEntries = (
              object: t.ObjectExpression,
              declLines: number[],
            ): void => {
              if (seenDescriptorObjects.has(object)) return;
              seenDescriptorObjects.add(object);
              for (const prop of object.properties) {
                if (prop.type === 'SpreadElement') {
                  const spreadAlias = this.resolveObjectExpressionAlias(
                    prop.argument,
                    visiting,
                  );
                  if (spreadAlias) {
                    collectDescriptorEntries(
                      spreadAlias.node,
                      spreadAlias.declLines,
                    );
                  }
                  continue;
                }
                if (prop.type !== 'ObjectProperty') continue;
                const key = this.staticKeyName(prop.key, prop.computed);
                if (!key || !SKIP_KEYS.has(key)) continue;
                descriptorEntries.push({
                  key,
                  value: prop.value,
                  lines: this.combineLines(declLines, this.nodeLines(prop)),
                });
              }
            };
            collectDescriptorEntries(
              descriptorAlias.node,
              descriptorAlias.declLines,
            );
            for (const entry of descriptorEntries) {
              hasSkipKey = true;
              const truth = this.descriptorValueTruth(entry.value);
              if (truth.truthy) {
                addTruthyKey(entry.key, entry.lines);
              } else {
                truthyKeys.delete(entry.key);
                keyLines.delete(entry.key);
              }
            }
            if (truthyKeys.size > 0) {
              const lines = new Set<number>(base.skip ? base.lines : []);
              for (const lineSet of keyLines.values()) {
                for (const line of lineSet) lines.add(line);
              }
              return { skip: true, lines, hasSkipKey: true };
            }
            return { skip: false, lines: new Set(), hasSkipKey };
          }
        }
        for (const arg of node.arguments) {
          if (arg.type === 'SpreadElement') continue;
          const item = this.resolveOption(arg, visiting, memo);
          if (item.skip) return item;
        }
        return empty;
      }
      case 'LogicalExpression': {
        const left = this.resolveOption(node.left, visiting, memo);
        const right = this.resolveOption(node.right, visiting, memo);
        if (node.operator === '&&') {
          return right.skip
            ? {
                skip: true,
                lines: this.combineLines(left.lines, right.lines),
                hasSkipKey: left.hasSkipKey || right.hasSkipKey,
              }
            : empty;
        }
        if (left.skip || right.skip) {
          return {
            skip: true,
            lines: this.combineLines(left.lines, right.lines),
            hasSkipKey: left.hasSkipKey || right.hasSkipKey,
          };
        }
        return {
          skip: false,
          lines: this.combineLines(left.lines, right.lines),
          hasSkipKey: left.hasSkipKey || right.hasSkipKey,
        };
      }
      case 'ConditionalExpression': {
        const consequent = this.resolveOption(node.consequent, visiting, memo);
        const alternate = this.resolveOption(node.alternate, visiting, memo);
        if (consequent.skip || alternate.skip) {
          return {
            skip: true,
            lines: this.combineLines(consequent.lines, alternate.lines),
            hasSkipKey: consequent.hasSkipKey || alternate.hasSkipKey,
          };
        }
        return {
          skip: false,
          lines: this.combineLines(consequent.lines, alternate.lines),
          hasSkipKey: consequent.hasSkipKey || alternate.hasSkipKey,
        };
      }
      case 'SequenceExpression': {
        const last = node.expressions[node.expressions.length - 1];
        return last ? this.resolveOption(last, visiting, memo) : empty;
      }
      default:
        return empty;
    }
  }

  private testCollectionRight(
    expr: t.Node | null | undefined,
    seen = new Set<t.Node>(),
  ): boolean {
    const node = this.unwrap(expr);
    if (!node || seen.has(node)) return false;
    seen.add(node);
    if (node.type === 'ArrayExpression') {
      return node.elements.some((el) => {
        if (!el || el.type === 'SpreadElement') return false;
        const resolved = this.resolveExpr(el);
        return (
          resolved.kind === 'testRoot' || resolved.kind === 'testCollection'
        );
      });
    }
    if (node.type === 'Identifier') {
      const resolved = this.resolveExpr(node);
      if (resolved.kind === 'testCollection') return true;
      const binding = this.lookup(node.name);
      if (binding?.kind === 'value' && binding.init) {
        return this.testCollectionRight(binding.init, seen);
      }
    }
    return false;
  }

  private isTestRootExpression(expr: t.Node | null | undefined): boolean {
    const resolved = this.resolveExpr(expr);
    return resolved.kind === 'testRoot';
  }

  private classifyCallee(callee: t.Node): {
    kind: 'testCall' | 'skipCall' | 'constructor' | 'other';
    testRoot: boolean;
  } {
    const node = this.unwrap(callee);
    if (!node) return { kind: 'other', testRoot: false };
    if (
      node.type === 'Identifier' ||
      node.type === 'MemberExpression' ||
      node.type === 'OptionalMemberExpression'
    ) {
      const resolved = this.resolveExpr(node);
      if (resolved.kind === 'testRoot') {
        return { kind: 'testCall', testRoot: true };
      }
      if (resolved.kind === 'skipFunction') {
        if (
          node.type === 'MemberExpression' ||
          node.type === 'OptionalMemberExpression'
        ) {
          const key = this.staticKeyName(node.property, node.computed);
          if (key && SKIP_KEYS.has(key)) {
            return { kind: 'skipCall', testRoot: false };
          }
        }
        return { kind: 'skipCall', testRoot: false };
      }
      return { kind: 'other', testRoot: false };
    }
    if (node.type === 'CallExpression') {
      const innerCallee = this.unwrap(node.callee);
      if (
        innerCallee?.type === 'MemberExpression' ||
        innerCallee?.type === 'OptionalMemberExpression'
      ) {
        const objectRoot = this.isTestRootExpression(innerCallee.object);
        const key = this.staticKeyName(
          innerCallee.property,
          innerCallee.computed,
        );
        const memberResolved = this.resolveExpr(innerCallee);
        if (memberResolved.kind === 'skipFunction') {
          return { kind: 'skipCall', testRoot: false };
        }
        if (objectRoot && (key === 'each' || key === 'for')) {
          return { kind: 'testCall', testRoot: true };
        }
      }
    }
    return { kind: 'other', testRoot: false };
  }

  private declarePattern(pattern: t.Node, isCallback: boolean): void {
    switch (pattern.type) {
      case 'Identifier':
        this.declare(
          pattern.name,
          isCallback ? { kind: 'contextParam' } : { kind: 'other' },
        );
        return;
      case 'AssignmentPattern':
        this.declarePattern(pattern.left, isCallback);
        return;
      case 'RestElement':
        this.declarePattern(pattern.argument, isCallback);
        return;
      case 'TSParameterProperty':
        this.declarePattern(pattern.parameter, isCallback);
        return;
      case 'ObjectPattern':
        for (const prop of pattern.properties) {
          if (prop.type === 'RestElement') {
            this.declarePattern(prop.argument, isCallback);
            continue;
          }
          const key = this.staticKeyName(prop.key, false);
          if (
            isCallback &&
            key &&
            SKIP_KEYS.has(key) &&
            prop.value.type === 'Identifier'
          ) {
            this.declare(prop.value.name, { kind: 'skipFunction' });
          } else {
            this.declarePattern(prop.value, isCallback);
          }
        }
        return;
      case 'ArrayPattern':
        for (const el of pattern.elements) {
          if (el) this.declarePattern(el, isCallback);
        }
        return;
      default:
        return;
    }
  }

  private declareDestructured(pattern: t.Node, sourceKind: ValueKind): void {
    switch (pattern.type) {
      case 'Identifier':
        this.declare(pattern.name, { kind: sourceKind });
        return;
      case 'AssignmentPattern':
        this.declareDestructured(pattern.left, sourceKind);
        return;
      case 'RestElement':
        this.declarePattern(pattern.argument, false);
        return;
      case 'ObjectPattern':
        for (const prop of pattern.properties) {
          if (prop.type === 'RestElement') {
            this.declarePattern(prop.argument, false);
            continue;
          }
          const key = this.staticKeyName(prop.key, false);
          let childKind: ValueKind = 'other';
          if (sourceKind === 'testNamespace') {
            if (key && STANDARD_ROOTS.has(key)) childKind = 'testRoot';
            else if (key && SKIP_KEYS.has(key)) childKind = 'skipFunction';
          } else if (sourceKind === 'testRoot') {
            childKind = key && SKIP_KEYS.has(key) ? 'skipFunction' : 'testRoot';
          } else if (sourceKind === 'skipFunction') {
            childKind = 'skipFunction';
          } else if (
            sourceKind === 'contextParam' &&
            key &&
            SKIP_KEYS.has(key)
          ) {
            childKind = 'skipFunction';
          }
          const value = prop.value;
          if (value.type === 'Identifier') {
            this.declare(value.name, { kind: childKind });
          } else if (
            value.type === 'AssignmentPattern' &&
            value.left.type === 'Identifier'
          ) {
            this.declare(value.left.name, { kind: childKind });
          } else {
            this.declareDestructured(value, childKind);
          }
        }
        return;
      case 'ArrayPattern':
        for (const el of pattern.elements) {
          if (el) this.declarePattern(el, false);
        }
        return;
      default:
        this.declarePattern(pattern, false);
        return;
    }
  }

  private bindParams(
    params: Array<
      t.Identifier | t.Pattern | t.RestElement | t.TSParameterProperty
    >,
    isCallback: boolean,
  ): void {
    for (const param of params) {
      const target = param.type === 'AssignmentPattern' ? param.left : param;
      this.declarePattern(target as t.Node, isCallback);
    }
  }

  private collectPatternNames(pattern: t.Node, out: Set<string>): void {
    switch (pattern.type) {
      case 'Identifier':
        out.add(pattern.name);
        return;
      case 'AssignmentPattern':
        this.collectPatternNames(pattern.left, out);
        return;
      case 'RestElement':
        this.collectPatternNames(pattern.argument, out);
        return;
      case 'TSParameterProperty':
        this.collectPatternNames(pattern.parameter, out);
        return;
      case 'ObjectPattern':
        for (const prop of pattern.properties) {
          if (prop.type === 'RestElement') {
            this.collectPatternNames(prop.argument, out);
          } else {
            this.collectPatternNames(prop.value, out);
          }
        }
        return;
      case 'ArrayPattern':
        for (const el of pattern.elements) {
          if (el) this.collectPatternNames(el, out);
        }
        return;
      default:
        return;
    }
  }

  private collectHoistedNames(
    node: t.Node | null | undefined,
    out: Set<string>,
  ): void {
    if (!node) return;
    if (
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression' ||
      node.type === 'ClassDeclaration' ||
      node.type === 'ClassExpression'
    ) {
      return;
    }
    if (node.type === 'VariableDeclaration' && node.kind === 'var') {
      for (const decl of node.declarations) {
        this.collectPatternNames(decl.id, out);
      }
    }
    for (const key of Object.keys(node)) {
      if (
        key === 'loc' ||
        key === 'start' ||
        key === 'end' ||
        key === 'extra' ||
        key === 'leadingComments' ||
        key === 'trailingComments' ||
        key === 'innerComments'
      ) {
        continue;
      }
      const value = (node as unknown as Record<string, unknown>)[key];
      if (Array.isArray(value)) {
        for (const item of value) {
          if (
            item &&
            typeof item === 'object' &&
            'type' in item &&
            typeof (item as { type?: unknown }).type === 'string'
          ) {
            this.collectHoistedNames(item as t.Node, out);
          }
        }
      } else if (
        value &&
        typeof value === 'object' &&
        'type' in value &&
        typeof (value as { type?: unknown }).type === 'string'
      ) {
        this.collectHoistedNames(value as t.Node, out);
      }
    }
  }

  private hoistFunctionScope(body: t.BlockStatement | t.Expression): void {
    const names = new Set<string>();
    this.collectHoistedNames(body, names);
    const current = this.scopes[this.scopes.length - 1]!;
    for (const name of names) {
      if (!current.has(name)) current.set(name, { kind: 'other' });
    }
  }

  private walkFunction(
    node:
      | t.FunctionDeclaration
      | t.FunctionExpression
      | t.ArrowFunctionExpression,
    isCallback: boolean,
  ): void {
    this.pushScope();
    const inherited = this.thisContextStack[this.thisContextStack.length - 1];
    this.thisContextStack.push(
      isCallback || (node.type === 'ArrowFunctionExpression' && inherited),
    );
    this.bindParams(node.params, isCallback);
    const body = node.body;
    this.hoistFunctionScope(body);
    if (body.type === 'BlockStatement') {
      this.walkStatements(body.body);
    } else {
      this.walk(body, false);
    }
    this.thisContextStack.pop();
    this.popScope();
  }

  private walkMethod(
    node: t.ClassMethod | t.ClassPrivateMethod | t.ObjectMethod,
  ): void {
    this.pushScope();
    this.thisContextStack.push(false);
    const params = node.params as Array<
      t.Identifier | t.Pattern | t.RestElement | t.TSParameterProperty
    >;
    this.bindParams(params, false);
    this.hoistFunctionScope(node.body);
    this.walkStatements(node.body.body);
    this.thisContextStack.pop();
    this.popScope();
  }

  private requireModuleName(
    expr: t.Expression | null | undefined,
  ): string | null {
    const node = this.unwrap(expr);
    if (!node || node.type !== 'CallExpression') return null;
    const callee = this.unwrap(node.callee);
    if (callee?.type !== 'Identifier' || callee.name !== 'require') {
      return null;
    }
    const arg = node.arguments[0];
    if (arg?.type === 'StringLiteral') return arg.value;
    return null;
  }

  private handleVariableDeclaration(node: t.VariableDeclaration): void {
    for (const decl of node.declarations) {
      const init = decl.init;
      const declLines = this.nodeLines(decl);
      if (decl.id.type === 'ObjectPattern') {
        const resolved = this.resolveExpr(init);
        const sourceKind: ValueKind =
          resolved.kind === 'testNamespace' ||
          resolved.kind === 'testRoot' ||
          resolved.kind === 'skipFunction' ||
          resolved.kind === 'contextParam'
            ? resolved.kind
            : 'other';
        this.declareDestructured(decl.id, sourceKind);
        if (init) this.walk(init, false);
        continue;
      }
      if (decl.id.type !== 'Identifier') {
        if (init) this.walk(init, false);
        continue;
      }
      const name = decl.id.name;
      if (SKIP_KEYS.has(name) && init) {
        const lines = new Set<number>();
        if (
          this.unwrap(init)?.type !== 'NumericLiteral' &&
          this.truthiness(init, lines)
        ) {
          this.mark(decl);
          this.markLines(lines);
        }
      }
      if (init) {
        const requiredModule = this.requireModuleName(init);
        if (requiredModule && TEST_MODULE_RE.test(requiredModule)) {
          this.declare(name, { kind: 'testNamespace' });
        } else {
          const resolved = this.resolveExpr(init);
          if (resolved.kind === 'testRoot') {
            this.declare(name, { kind: 'testRoot' });
          } else if (resolved.kind === 'testNamespace') {
            this.declare(name, { kind: 'testNamespace' });
          } else if (resolved.kind === 'skipFunction') {
            this.declare(name, { kind: 'skipFunction' });
            this.mark(init);
          } else if (resolved.kind === 'contextParam') {
            this.declare(name, { kind: 'contextParam' });
          } else if (resolved.kind === 'testCollection') {
            this.declare(name, { kind: 'testCollection' });
          } else {
            this.declare(name, {
              kind: 'value',
              init,
              declLines,
            });
          }
        }
        this.walk(init, false);
      } else {
        this.declare(name, { kind: 'value', init: null, declLines });
      }
    }
  }

  private handleFor(
    node: t.ForStatement | t.ForOfStatement | t.ForInStatement,
  ): void {
    this.pushScope();
    if (node.type === 'ForStatement') {
      if (node.init) {
        if (node.init.type === 'VariableDeclaration') {
          this.handleVariableDeclaration(node.init);
        } else {
          this.walk(node.init, false);
        }
      }
      if (node.test) this.walk(node.test, false);
      if (node.update) this.walk(node.update, false);
    } else {
      const right = node.type === 'ForOfStatement' ? node.right : null;
      const isCollection = right ? this.testCollectionRight(right) : false;
      const left = node.left;
      if (left.type === 'VariableDeclaration') {
        for (const decl of left.declarations) {
          if (decl.id.type === 'Identifier') {
            this.declare(decl.id.name, {
              kind: isCollection ? 'testRoot' : 'other',
            });
          } else if (decl.id.type === 'ObjectPattern') {
            for (const prop of decl.id.properties) {
              if (
                prop.type === 'ObjectProperty' &&
                prop.value.type === 'Identifier'
              ) {
                this.declare(prop.value.name, { kind: 'other' });
              }
            }
          }
          if (decl.init) this.walk(decl.init, false);
        }
      } else {
        this.walk(left, false);
      }
      if (right) this.walk(right, false);
    }
    this.walk(node.body, false);
    this.popScope();
  }

  private walkStatements(statements: t.Statement[]): void {
    for (const stmt of statements) this.walk(stmt, false);
  }

  private walk(node: t.Node | null | undefined, isTestCallback: boolean): void {
    if (!node) return;
    switch (node.type) {
      case 'Program': {
        this.pushScope();
        for (const stmt of node.body) {
          if (stmt.type === 'ImportDeclaration') this.walk(stmt, false);
          else if (stmt.type === 'FunctionDeclaration' && stmt.id) {
            this.declare(stmt.id.name, { kind: 'other' });
          }
        }
        const names = new Set<string>();
        for (const stmt of node.body) this.collectHoistedNames(stmt, names);
        const scope = this.scopes[this.scopes.length - 1]!;
        for (const name of names) {
          if (!scope.has(name)) scope.set(name, { kind: 'other' });
        }
        for (const stmt of node.body) {
          if (stmt.type !== 'ImportDeclaration') this.walk(stmt, false);
        }
        this.popScope();
        return;
      }
      case 'ClassMethod':
      case 'ClassPrivateMethod':
      case 'ObjectMethod':
        this.walkMethod(node);
        return;
      case 'CatchClause': {
        this.pushScope();
        if (node.param) this.declarePattern(node.param, false);
        this.walk(node.body, false);
        this.popScope();
        return;
      }
      case 'ImportDeclaration': {
        const sourceName = node.source.value;
        for (const spec of node.specifiers) {
          if (
            spec.type === 'ImportSpecifier' &&
            spec.imported.type === 'Identifier' &&
            STANDARD_ROOTS.has(spec.imported.name)
          ) {
            this.declare(spec.local.name, { kind: 'testRoot' });
          } else if (
            spec.type === 'ImportNamespaceSpecifier' &&
            TEST_MODULE_RE.test(sourceName)
          ) {
            this.declare(spec.local.name, { kind: 'testNamespace' });
          } else if (
            spec.type === 'ImportDefaultSpecifier' &&
            TEST_MODULE_RE.test(sourceName)
          ) {
            this.declare(spec.local.name, { kind: 'testRoot' });
          }
        }
        return;
      }
      case 'VariableDeclaration':
        this.handleVariableDeclaration(node);
        return;
      case 'BlockStatement': {
        this.pushScope();
        this.walkStatements(node.body);
        this.popScope();
        return;
      }
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        this.walkFunction(node, isTestCallback);
        return;
      case 'ForStatement':
      case 'ForOfStatement':
      case 'ForInStatement':
        this.handleFor(node);
        return;
      case 'MemberExpression':
      case 'OptionalMemberExpression': {
        this.walk(node.object, false);
        if (node.computed) this.walk(node.property, false);
        return;
      }
      case 'AssignmentExpression': {
        const left = this.unwrap(node.left);
        if (
          left &&
          (left.type === 'MemberExpression' ||
            left.type === 'OptionalMemberExpression')
        ) {
          const resolved = this.resolveExpr(left.object);
          const key = this.staticKeyName(left.property, left.computed);
          if (
            key &&
            SKIP_KEYS.has(key) &&
            (resolved.kind === 'testRoot' || resolved.kind === 'contextParam')
          ) {
            const truthy = this.truthiness(node.right, new Set());
            if (truthy) this.mark(left);
            this.walk(node.right, false);
            this.walk(left.object, false);
            return;
          }
        }
        if (left?.type === 'Identifier') {
          const rhs = node.right;
          if (
            SKIP_KEYS.has(left.name) &&
            (node.operator === '=' ||
              node.operator === '||=' ||
              node.operator === '??=' ||
              node.operator === '&&=')
          ) {
            const lines = new Set<number>();
            if (
              this.unwrap(rhs)?.type !== 'NumericLiteral' &&
              this.truthiness(rhs, lines)
            ) {
              this.mark(node);
              this.markLines(lines);
            }
          }
          const requiredModule = this.requireModuleName(rhs);
          const resolved = this.resolveExpr(rhs);
          if (
            requiredModule &&
            TEST_MODULE_RE.test(requiredModule) &&
            (node.operator === '=' ||
              node.operator === '??=' ||
              node.operator === '||=')
          ) {
            this.updateBinding(left.name, { kind: 'testNamespace' });
          } else if (resolved.kind === 'testRoot') {
            this.updateBinding(left.name, { kind: 'testRoot' });
          } else if (resolved.kind === 'testNamespace') {
            this.updateBinding(left.name, { kind: 'testNamespace' });
          } else if (resolved.kind === 'skipFunction') {
            this.updateBinding(left.name, { kind: 'skipFunction' });
            this.mark(node);
          } else if (resolved.kind === 'contextParam') {
            this.updateBinding(left.name, { kind: 'contextParam' });
          } else if (node.operator === '=' || node.operator === '??=') {
            this.updateBinding(left.name, {
              kind: 'value',
              init: rhs as t.Expression,
              declLines: this.nodeLines(left),
            });
          }
          this.walk(rhs, false);
          return;
        }
        this.walk(node.left, false);
        this.walk(node.right, false);
        return;
      }
      case 'CallExpression':
      case 'OptionalCallExpression': {
        const callee = this.unwrap(node.callee);
        if (!callee) return;
        if (
          callee.type === 'MemberExpression' ||
          callee.type === 'OptionalMemberExpression'
        ) {
          const defineTarget = this.unwrap(callee.object);
          const defineKey = this.staticKeyName(
            callee.property,
            callee.computed,
          );
          if (
            defineTarget?.type === 'Identifier' &&
            defineKey === 'defineProperty'
          ) {
            const property = node.arguments[1];
            const descriptor = node.arguments[2];
            const propKey = property
              ? this.staticKeyName(property, true)
              : null;
            if (
              propKey &&
              SKIP_KEYS.has(propKey) &&
              this.descriptorValueTruth(descriptor).truthy
            ) {
              this.mark(node);
            }
          }
        }
        const classification = this.classifyCallee(callee);
        if (classification.kind === 'skipCall') {
          this.mark(callee);
          for (const arg of node.arguments) {
            const value = arg.type === 'SpreadElement' ? arg.argument : arg;
            if (
              value.type === 'ArrowFunctionExpression' ||
              value.type === 'FunctionExpression'
            ) {
              if (value.loc && value.body?.loc) {
                for (
                  let line = value.loc.start.line;
                  line < value.body.loc.start.line;
                  line++
                ) {
                  this.lines.add(line);
                }
              }
            } else {
              this.mark(value);
            }
          }
          this.walk(callee, false);
          for (const arg of node.arguments) {
            if (arg.type === 'SpreadElement') this.walk(arg.argument, false);
            else this.walk(arg, false);
          }
          return;
        }
        if (classification.kind === 'testCall') {
          this.walk(callee, false);
          let optionFound = false;
          for (let i = 0; i < node.arguments.length; i++) {
            const arg = node.arguments[i]!;
            if (arg.type === 'SpreadElement') {
              this.walk(arg.argument, false);
              continue;
            }
            if (
              arg.type === 'ArrowFunctionExpression' ||
              arg.type === 'FunctionExpression'
            ) {
              this.walkFunction(arg, true);
              continue;
            }
            if (i > 0) {
              const option = this.resolveOption(arg);
              if (option.skip) {
                this.markLines(option.lines);
                if (arg.type !== 'ObjectExpression') {
                  this.mark(arg);
                }
                optionFound = true;
              }
            }
            this.walk(arg, false);
          }
          void optionFound;
          return;
        }
        this.walk(callee, false);
        for (const arg of node.arguments) {
          if (arg.type === 'SpreadElement') this.walk(arg.argument, false);
          else this.walk(arg, false);
        }
        return;
      }
      case 'ObjectProperty': {
        this.walk(node.value, false);
        if (node.computed) this.walk(node.key, false);
        return;
      }
      case 'ObjectExpression': {
        for (const prop of node.properties) {
          if (prop.type === 'SpreadElement') this.walk(prop.argument, false);
          else if (prop.type === 'ObjectProperty') {
            if (prop.computed) this.walk(prop.key, false);
            this.walk(prop.value, false);
          }
        }
        return;
      }
      default: {
        for (const key of Object.keys(node)) {
          if (
            key === 'loc' ||
            key === 'start' ||
            key === 'end' ||
            key === 'extra' ||
            key === 'leadingComments' ||
            key === 'trailingComments' ||
            key === 'innerComments'
          ) {
            continue;
          }
          const value = (node as unknown as Record<string, unknown>)[key];
          if (Array.isArray(value)) {
            for (const item of value) {
              if (
                item &&
                typeof item === 'object' &&
                'type' in item &&
                typeof (item as { type?: unknown }).type === 'string'
              ) {
                this.walk(item as t.Node, false);
              }
            }
          } else if (
            value &&
            typeof value === 'object' &&
            'type' in value &&
            typeof (value as { type?: unknown }).type === 'string'
          ) {
            this.walk(value as t.Node, false);
          }
        }
        return;
      }
    }
  }
}

export function detectJsTestSkipsAst(
  source: string,
  file: string,
  addedLines?: Set<number>,
): boolean {
  try {
    return new SkipDetector(addedLines).detect(source, file);
  } catch {
    return false;
  }
}
