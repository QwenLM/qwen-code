/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

export interface SetConfigTimeoutMatch {
  line: number;
  literalMs: number | null;
}

export interface PerTestTimeoutCapMatch {
  line: number;
  timeoutMs: number;
}

function getPropertyNameText(name: ts.PropertyName): string | null {
  if (
    ts.isIdentifier(name) ||
    ts.isStringLiteral(name) ||
    ts.isNoSubstitutionTemplateLiteral(name)
  ) {
    return name.text;
  }
  return null;
}

function evalConstantNumber(expr: ts.Expression): number | null {
  if (ts.isParenthesizedExpression(expr)) {
    return evalConstantNumber(expr.expression);
  }
  if (ts.isNumericLiteral(expr)) {
    const value = Number(expr.text.replace(/_/g, ''));
    return Number.isFinite(value) ? value : null;
  }
  if (ts.isBinaryExpression(expr)) {
    const left = evalConstantNumber(expr.left);
    const right = evalConstantNumber(expr.right);
    if (left === null || right === null) return null;
    switch (expr.operatorToken.kind) {
      case ts.SyntaxKind.AsteriskToken:
        return left * right;
      case ts.SyntaxKind.PlusToken:
        return left + right;
      case ts.SyntaxKind.MinusToken:
        return left - right;
      default:
        return null;
    }
  }
  return null;
}

function isSetConfigCallee(expr: ts.Expression): boolean {
  if (ts.isParenthesizedExpression(expr)) {
    return isSetConfigCallee(expr.expression);
  }
  if (ts.isIdentifier(expr)) {
    return expr.text === 'setConfig';
  }
  if (ts.isPropertyAccessExpression(expr)) {
    return expr.name.text === 'setConfig';
  }
  if (ts.isElementAccessExpression(expr)) {
    const arg = expr.argumentExpression;
    return (
      (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) &&
      arg.text === 'setConfig'
    );
  }
  return false;
}

/**
 * Same-file `const alias = ...` bindings, so a platform-conditional helper
 * such as `const itOnUnix = onWin32 ? it.skip : it` is recognised as the
 * registration it forwards to.
 */
function collectRegistrationAliases(
  sf: ts.SourceFile,
): ReadonlyMap<string, ts.Expression> {
  const aliases = new Map<string, ts.Expression>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined
    ) {
      aliases.set(node.name.text, node.initializer);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return aliases;
}

function resolveRegistrationRoot(
  expr: ts.Expression,
  aliases: ReadonlyMap<string, ts.Expression>,
  seen: ReadonlySet<string> = new Set(),
): string | null {
  let cur: ts.Expression = expr;
  while (true) {
    if (ts.isParenthesizedExpression(cur)) cur = cur.expression;
    else if (ts.isPropertyAccessExpression(cur)) cur = cur.expression;
    else if (ts.isElementAccessExpression(cur)) cur = cur.expression;
    else if (ts.isCallExpression(cur)) cur = cur.expression;
    else if (ts.isTaggedTemplateExpression(cur)) cur = cur.tag;
    else if (ts.isConditionalExpression(cur)) {
      const whenTrue = resolveRegistrationRoot(cur.whenTrue, aliases, seen);
      const whenFalse = resolveRegistrationRoot(cur.whenFalse, aliases, seen);
      return whenTrue !== null && whenTrue === whenFalse ? whenTrue : null;
    } else break;
  }
  if (!ts.isIdentifier(cur)) return null;
  if (cur.text === 'it' || cur.text === 'test' || cur.text === 'describe') {
    return cur.text;
  }
  const initializer = aliases.get(cur.text);
  if (initializer === undefined || seen.has(cur.text)) return null;
  return resolveRegistrationRoot(
    initializer,
    aliases,
    new Set(seen).add(cur.text),
  );
}

function isVitestRegistrationCall(
  node: ts.CallExpression,
  aliases: ReadonlyMap<string, ts.Expression>,
): boolean {
  if (
    node.parent &&
    ts.isCallExpression(node.parent) &&
    node.parent.expression === node
  ) {
    return false;
  }
  return resolveRegistrationRoot(node.expression, aliases) !== null;
}

function parseScriptKind(filePath: string): ts.ScriptKind {
  if (filePath.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (filePath.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (filePath.endsWith('.ts') || filePath.endsWith('.mts')) {
    return ts.ScriptKind.TS;
  }
  return ts.ScriptKind.JS;
}

export function parseTestSource(
  source: string,
  filePath = 'fixture.ts',
): ts.SourceFile {
  return ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    parseScriptKind(filePath),
  );
}

function asSourceFile(
  source: string | ts.SourceFile,
  filePath: string,
): ts.SourceFile {
  return typeof source === 'string'
    ? parseTestSource(source, filePath)
    : source;
}

/**
 * Finds all `setConfig({ testTimeout: ... })` calls regardless of receiver
 * spelling (dot, bracket, optional chain, aliased import, destructured, or
 * multiline) while ignoring comments and strings. Pass `keys` to widen the
 * scan to sibling knobs such as `hookTimeout`.
 */
export function findSetConfigTimeoutOverrides(
  source: string | ts.SourceFile,
  filePath = 'fixture.ts',
  keys: readonly string[] = ['testTimeout'],
): SetConfigTimeoutMatch[] {
  const sf = asSourceFile(source, filePath);
  const matches: SetConfigTimeoutMatch[] = [];

  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      isSetConfigCallee(node.expression) &&
      node.arguments.length > 0 &&
      ts.isObjectLiteralExpression(node.arguments[0])
    ) {
      for (const prop of node.arguments[0].properties) {
        let key: string | null = null;
        let literalMs: number | null = null;
        if (ts.isShorthandPropertyAssignment(prop)) {
          key = prop.name.text;
        } else if (ts.isPropertyAssignment(prop)) {
          key = getPropertyNameText(prop.name);
          literalMs = evalConstantNumber(prop.initializer);
        }
        if (key === null || !keys.includes(key)) continue;
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        matches.push({ line: line + 1, literalMs });
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return matches;
}

/**
 * Finds per-test or per-describe timeout caps strictly below `ceilingMs`
 * (either trailing numeric argument or `{ timeout: <n> }` options object).
 */
export function findPerTestTimeoutCaps(
  source: string | ts.SourceFile,
  ceilingMs: number,
  filePath = 'fixture.ts',
): PerTestTimeoutCapMatch[] {
  const sf = asSourceFile(source, filePath);
  const aliases = collectRegistrationAliases(sf);
  const matches: PerTestTimeoutCapMatch[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isVitestRegistrationCall(node, aliases)) {
      const lastIndex = node.arguments.length - 1;
      for (let i = 1; i < node.arguments.length; i += 1) {
        const arg = node.arguments[i];
        if (i === lastIndex) {
          const trailingMs = evalConstantNumber(arg);
          if (trailingMs !== null && trailingMs > 0 && trailingMs < ceilingMs) {
            const { line } = sf.getLineAndCharacterOfPosition(arg.getStart(sf));
            matches.push({ line: line + 1, timeoutMs: trailingMs });
          }
        }
        if (ts.isObjectLiteralExpression(arg)) {
          for (const prop of arg.properties) {
            if (
              ts.isPropertyAssignment(prop) &&
              getPropertyNameText(prop.name) === 'timeout'
            ) {
              const optionMs = evalConstantNumber(prop.initializer);
              if (optionMs !== null && optionMs > 0 && optionMs < ceilingMs) {
                const { line } = sf.getLineAndCharacterOfPosition(
                  prop.getStart(sf),
                );
                matches.push({ line: line + 1, timeoutMs: optionMs });
              }
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return matches;
}

export function collectTestFiles(dir: string): string[] {
  const results: string[] = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'dist') continue;
        stack.push(fullPath);
      } else if (/\.test\.[jt]sx?$/.test(entry.name)) {
        results.push(fullPath);
      }
    }
  }
  return results.sort();
}
