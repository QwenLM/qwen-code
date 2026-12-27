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

function unwrapCalleeRoot(expr: ts.Expression): string | null {
  let cur: ts.Expression = expr;
  while (true) {
    if (ts.isParenthesizedExpression(cur)) cur = cur.expression;
    else if (ts.isPropertyAccessExpression(cur)) cur = cur.expression;
    else if (ts.isElementAccessExpression(cur)) cur = cur.expression;
    else if (ts.isCallExpression(cur)) cur = cur.expression;
    else if (ts.isTaggedTemplateExpression(cur)) cur = cur.tag;
    else break;
  }
  return ts.isIdentifier(cur) ? cur.text : null;
}

function isVitestRegistrationCall(node: ts.CallExpression): boolean {
  if (
    node.parent &&
    ts.isCallExpression(node.parent) &&
    node.parent.expression === node
  ) {
    return false;
  }
  const root = unwrapCalleeRoot(node.expression);
  return root === 'it' || root === 'test' || root === 'describe';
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
 * multiline) while ignoring comments and strings.
 */
export function findSetConfigTestTimeoutOverrides(
  source: string | ts.SourceFile,
  filePath = 'fixture.ts',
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
        if (
          ts.isPropertyAssignment(prop) &&
          getPropertyNameText(prop.name) === 'testTimeout'
        ) {
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          matches.push({
            line: line + 1,
            literalMs: evalConstantNumber(prop.initializer),
          });
        } else if (
          ts.isShorthandPropertyAssignment(prop) &&
          prop.name.text === 'testTimeout'
        ) {
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          matches.push({
            line: line + 1,
            literalMs: null,
          });
        }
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
  const matches: PerTestTimeoutCapMatch[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isVitestRegistrationCall(node)) {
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
