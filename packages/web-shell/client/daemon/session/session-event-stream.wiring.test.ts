/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// The interleaving this guard addresses is not reachable through the provider
// harness: an imperative switch re-runs the session effect, whose cleanup aborts
// the runner before the backoff timer can fire, and shortening the delay starves
// the test. Pin both guards structurally on the TypeScript AST instead so
// function ownership, top-level `||` disjunction, and suspension ordering are
// checked directly rather than approximated with regexes. This file deliberately
// runs in the node environment so `import.meta.url` is a file URL, matching the
// other source-reading tests in this package.
const providerPath = fileURLToPath(
  new URL('./DaemonSessionProvider.tsx', import.meta.url),
);
const providerSource = readFileSync(providerPath, 'utf8');
const providerAst = ts.createSourceFile(
  providerPath,
  providerSource,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
);

function unwrapParens(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (ts.isParenthesizedExpression(current)) {
    current = current.expression;
  }
  return current;
}

function canonicalExpr(expr: ts.Expression): string {
  const node = unwrapParens(expr);
  if (ts.isIdentifier(node)) {
    return node.text;
  }
  if (ts.isPropertyAccessExpression(node) && !node.questionDotToken) {
    return `${canonicalExpr(node.expression)}.${node.name.text}`;
  }
  if (ts.isCallExpression(node) && !node.questionDotToken) {
    const args = node.arguments.map(canonicalExpr).join(',');
    return `${canonicalExpr(node.expression)}(${args})`;
  }
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken
  ) {
    return `${canonicalExpr(node.left)}!==${canonicalExpr(node.right)}`;
  }
  return '<other>';
}

function topLevelDisjuncts(expr: ts.Expression): Set<string> {
  const terms = new Set<string>();
  const visit = (node: ts.Expression): void => {
    const inner = unwrapParens(node);
    if (
      ts.isBinaryExpression(inner) &&
      inner.operatorToken.kind === ts.SyntaxKind.BarBarToken
    ) {
      visit(inner.left);
      visit(inner.right);
      return;
    }
    terms.add(canonicalExpr(inner));
  };
  visit(expr);
  return terms;
}

function isDirectReturn(stmt: ts.Statement): boolean {
  if (ts.isReturnStatement(stmt)) {
    return stmt.expression === undefined;
  }
  if (ts.isBlock(stmt)) {
    return (
      stmt.statements.length === 1 &&
      ts.isReturnStatement(stmt.statements[0]) &&
      stmt.statements[0].expression === undefined
    );
  }
  return false;
}

function enclosingFunction(
  node: ts.Node,
): ts.FunctionLikeDeclaration | undefined {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (ts.isFunctionLike(cur)) {
      return cur;
    }
  }
  return undefined;
}

function enclosingWhileInFunction(
  node: ts.Node,
  fn: ts.FunctionLikeDeclaration,
): ts.WhileStatement | undefined {
  for (let cur = node.parent; cur && cur !== fn; cur = cur.parent) {
    if (ts.isFunctionLike(cur)) {
      return undefined;
    }
    if (ts.isWhileStatement(cur)) {
      return cur;
    }
  }
  return undefined;
}

function findCalls(root: ts.Node, callee: string): ts.CallExpression[] {
  const matches: ts.CallExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      !node.questionDotToken &&
      canonicalExpr(node.expression) === callee
    ) {
      matches.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return matches;
}

function containsDirectSuspension(root: ts.Node): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found || ts.isFunctionLike(node)) {
      return;
    }
    if (
      ts.isAwaitExpression(node) ||
      (ts.isForOfStatement(node) && node.awaitModifier !== undefined)
    ) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
}

function containsDirectSuspensionBefore(
  root: ts.Node,
  target: ts.CallExpression,
): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found || ts.isFunctionLike(node)) {
      return;
    }
    if (node.getStart(providerAst) >= target.end) {
      return;
    }
    if (
      ts.isAwaitExpression(node) ||
      (ts.isForOfStatement(node) &&
        node.awaitModifier !== undefined &&
        unwrapParens(node.expression) !== target)
    ) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
}

function ancestorBlocksInLoop(
  node: ts.Node,
  loopBody: ts.Block,
): Array<{ block: ts.Block; childStmtIndex: number }> {
  const chain: Array<{ block: ts.Block; childStmtIndex: number }> = [];
  for (let cur: ts.Node = node; cur.parent; cur = cur.parent) {
    if (ts.isFunctionLike(cur)) {
      return [];
    }
    if (ts.isBlock(cur.parent) && ts.isStatement(cur)) {
      const childStmtIndex = cur.parent.statements.indexOf(cur);
      if (childStmtIndex === -1) {
        return [];
      }
      chain.push({ block: cur.parent, childStmtIndex });
      if (cur.parent === loopBody) {
        return chain;
      }
    }
  }
  return [];
}

function findReconnectRunner(): {
  runnerFn: ts.FunctionLikeDeclaration;
  reconnectLoop: ts.WhileStatement;
  loopBody: ts.Block;
  eventsCall: ts.CallExpression;
} {
  const eventsCalls = findCalls(providerAst, 'activeSession.events');
  expect(eventsCalls).toHaveLength(1);
  const eventsCall = eventsCalls[0];
  const runnerFn = enclosingFunction(eventsCall);
  expect(runnerFn).toBeDefined();
  if (!runnerFn) {
    throw new Error('activeSession.events call has no enclosing function');
  }
  const reconnectLoop = enclosingWhileInFunction(eventsCall, runnerFn);
  expect(reconnectLoop).toBeDefined();
  if (!reconnectLoop || !ts.isBlock(reconnectLoop.statement)) {
    throw new Error('activeSession.events call is not in a while block');
  }
  return {
    runnerFn,
    reconnectLoop,
    loopBody: reconnectLoop.statement,
    eventsCall,
  };
}

describe('reconnect superseded wiring', () => {
  it('returns from the post-backoff guard on the superseded predicate', () => {
    const { runnerFn, reconnectLoop, loopBody, eventsCall } =
      findReconnectRunner();

    const waitCalls = findCalls(
      providerAst,
      'waitForSessionEventStreamReconnect',
    );
    expect(waitCalls).toHaveLength(1);
    const waitCall = waitCalls[0];

    // The wait call and its guard must sit directly in the reconnect loop of
    // the same runner function: hoisting either or both into an awaited helper
    // makes `return;` exit only the helper while `run()` keeps iterating.
    expect(enclosingFunction(waitCall)).toBe(runnerFn);
    expect(enclosingWhileInFunction(waitCall, runnerFn)).toBe(reconnectLoop);

    const awaitExpr = waitCall.parent;
    expect(ts.isAwaitExpression(awaitExpr)).toBe(true);
    if (!ts.isAwaitExpression(awaitExpr)) {
      return;
    }
    const waitStmt = awaitExpr.parent;
    expect(ts.isExpressionStatement(waitStmt)).toBe(true);
    if (!ts.isExpressionStatement(waitStmt)) {
      return;
    }
    expect(waitStmt.parent).toBe(loopBody);

    const waitIdx = loopBody.statements.indexOf(waitStmt);
    const eventsChain = ancestorBlocksInLoop(eventsCall, loopBody);
    const eventsLoopIdx = eventsChain[eventsChain.length - 1]?.childStmtIndex;
    expect(eventsLoopIdx).toBeDefined();
    expect(waitIdx).toBeGreaterThan(eventsLoopIdx ?? -1);

    const guardStmt = loopBody.statements[waitIdx + 1];
    expect(guardStmt && ts.isIfStatement(guardStmt)).toBe(true);
    if (!guardStmt || !ts.isIfStatement(guardStmt)) {
      return;
    }

    expect(isDirectReturn(guardStmt.thenStatement)).toBe(true);
    // Every load-bearing clause must be a top-level `||` disjunct:
    // `manualSessionClearRef.current` is not interchangeable with
    // `isReconnectSuperseded` when `session === undefined`, and rewriting
    // `||` to `&&` defeats independent bailout. Unrelated `||` clauses
    // (before or after) and braced vs unbraced `return;` remain accepted.
    const terms = topLevelDisjuncts(guardStmt.expression);
    expect(terms.has('disposed')).toBe(true);
    expect(terms.has('abort.signal.aborted')).toBe(true);
    expect(terms.has('manualSessionClearRef.current')).toBe(true);
    expect(terms.has('isReconnectSuperseded(session,sessionRef.current)')).toBe(
      true,
    );
  });

  it('keeps the pre-existing guard that actually blocks the re-subscribe', () => {
    const { loopBody, eventsCall } = findReconnectRunner();
    const chain = ancestorBlocksInLoop(eventsCall, loopBody);
    expect(chain.length).toBeGreaterThan(0);

    // The load-bearing check against a second SSE subscription is an `if (...)`
    // directly in an ancestor block of `activeSession.events(` inside the
    // reconnect loop, returning from the runner itself with no intervening
    // `await` before the subscription call. Because only ancestor blocks of the
    // subscription call are searched, guards inside state updaters, nested
    // helpers (even when hoisted together with the metadata `Promise.all`), or
    // dead-code branches cannot satisfy the pin.
    const dominatingGuards = chain.flatMap(({ block, childStmtIndex }) => {
      const targetStmt = block.statements[childStmtIndex];
      return block.statements
        .slice(0, childStmtIndex)
        .map((stmt, index) => ({ stmt, index }))
        .filter(({ stmt, index }) => {
          if (!ts.isIfStatement(stmt) || !isDirectReturn(stmt.thenStatement)) {
            return false;
          }
          const terms = topLevelDisjuncts(stmt.expression);
          const hasTakeoverCheck =
            terms.has('sessionRef.current!==activeSession') ||
            terms.has('activeSession!==sessionRef.current');
          if (
            !terms.has('disposed') ||
            !terms.has('abort.signal.aborted') ||
            !hasTakeoverCheck
          ) {
            return false;
          }
          const intervening = block.statements.slice(index + 1, childStmtIndex);
          if (intervening.some((s) => containsDirectSuspension(s))) {
            return false;
          }
          return !containsDirectSuspensionBefore(targetStmt, eventsCall);
        });
    });

    expect(dominatingGuards.length).toBeGreaterThanOrEqual(1);
  });
});
