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
//
// Never pass `ts.Node` objects or node arrays directly to `expect(...).toBe(...)`
// or `.toHaveLength(...)`: on failure vitest/chai serializes the 7,648-line AST
// reachable through `.parent` pointers and stalls the worker. Assert booleans or
// numeric counts instead.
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

function topLevelDisjuncts(
  expr: ts.Expression,
  localBindings: ReadonlyMap<string, ts.Expression> = new Map(),
): Set<string> {
  const terms = new Set<string>();
  const visit = (node: ts.Expression, canResolveLocal: boolean): void => {
    const inner = unwrapParens(node);
    if (
      ts.isBinaryExpression(inner) &&
      inner.operatorToken.kind === ts.SyntaxKind.BarBarToken
    ) {
      visit(inner.left, canResolveLocal);
      visit(inner.right, canResolveLocal);
      return;
    }
    if (canResolveLocal && ts.isIdentifier(inner)) {
      const bound = localBindings.get(inner.text);
      if (bound) {
        visit(bound, false);
        return;
      }
    }
    terms.add(canonicalExpr(inner));
  };
  visit(expr, true);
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

function isUnconditionalExit(stmt: ts.Statement): boolean {
  return (
    ts.isReturnStatement(stmt) ||
    ts.isBreakStatement(stmt) ||
    ts.isContinueStatement(stmt) ||
    ts.isThrowStatement(stmt)
  );
}

function enclosingFunction(node: ts.Node): ts.SignatureDeclaration | undefined {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (ts.isFunctionLike(cur)) {
      return cur;
    }
  }
  return undefined;
}

function enclosingWhileInFunction(
  node: ts.Node,
  fn: ts.SignatureDeclaration,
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

function containsDirectContinue(root: ts.Node): boolean {
  let found = false;
  const visit = (node: ts.Node, inNestedLoop: boolean): void => {
    if (found || ts.isFunctionLike(node)) {
      return;
    }
    if (ts.isContinueStatement(node) && (!inNestedLoop || node.label)) {
      found = true;
      return;
    }
    const nextInLoop =
      inNestedLoop ||
      ts.isForStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node);
    ts.forEachChild(node, (child) => visit(child, nextInLoop));
  };
  visit(root, false);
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

function deleteIdentifiersIn(
  root: ts.Node,
  bindings: Map<string, ts.Expression>,
): void {
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) {
      bindings.delete(node.text);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
}

function invalidateMutatedBindings(
  root: ts.Node,
  bindings: Map<string, ts.Expression>,
): void {
  if (bindings.size === 0) {
    return;
  }
  const visit = (node: ts.Node): void => {
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    ) {
      deleteIdentifiersIn(node.left, bindings);
    } else if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken ||
        node.operator === ts.SyntaxKind.MinusMinusToken)
    ) {
      deleteIdentifiersIn(node.operand, bindings);
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
}

// Collect `const`/`let` initializers from a contiguous suspension-free slice
// immediately preceding a guard, dropping any binding mutated before the guard.
// Limiting collection to the post-suspension slice ensures a local computed
// *before* an `await` cannot satisfy a post-`await` guard.
function collectSafeLocalBindings(
  statements: readonly ts.Statement[],
): Map<string, ts.Expression> {
  const bindings = new Map<string, ts.Expression>();
  for (const stmt of statements) {
    invalidateMutatedBindings(stmt, bindings);
    if (!ts.isVariableStatement(stmt)) {
      continue;
    }
    const flags = stmt.declarationList.flags;
    if ((flags & (ts.NodeFlags.Const | ts.NodeFlags.Let)) === 0) {
      continue;
    }
    for (const decl of stmt.declarationList.declarations) {
      if (decl.initializer) {
        invalidateMutatedBindings(decl.initializer, bindings);
      }
      if (!ts.isIdentifier(decl.name)) {
        continue;
      }
      if (decl.initializer && !containsDirectSuspension(decl.initializer)) {
        bindings.set(decl.name.text, decl.initializer);
      } else {
        bindings.delete(decl.name.text);
      }
    }
  }
  return bindings;
}

function collectBindingsSinceLastSuspension(
  block: ts.Block,
  beforeIndex: number,
): Map<string, ts.Expression> {
  let sliceStart = beforeIndex;
  for (let i = beforeIndex - 1; i >= 0; i -= 1) {
    if (containsDirectSuspension(block.statements[i])) {
      break;
    }
    sliceStart = i;
  }
  return collectSafeLocalBindings(
    block.statements.slice(sliceStart, beforeIndex),
  );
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
  runnerFn: ts.SignatureDeclaration;
  waitCall: ts.CallExpression;
  reconnectLoop: ts.WhileStatement;
  loopBody: ts.Block;
  eventsCall: ts.CallExpression;
} {
  // Select the reconnect runner among `while` loops owning an
  // `activeSession.events(...)` call by the unique-in-runner presence of
  // `waitForSessionEventStreamReconnect(...)`, the identifying trait of this
  // retry loop. Unrelated streaming runners in other loops are not candidates.
  // Uniqueness is then enforced on the selected runner rather than the whole
  // file: a duplicate subscription or backoff wait inside it still turns red.
  const candidates: Array<{
    runnerFn: ts.SignatureDeclaration;
    waitCall: ts.CallExpression;
    reconnectLoop: ts.WhileStatement;
    loopBody: ts.Block;
    eventsCall: ts.CallExpression;
  }> = [];

  for (const call of findCalls(providerAst, 'activeSession.events')) {
    const fn = enclosingFunction(call);
    if (!fn) {
      continue;
    }
    const loop = enclosingWhileInFunction(call, fn);
    if (!loop || !ts.isBlock(loop.statement)) {
      continue;
    }
    const waitCalls = findCalls(fn, 'waitForSessionEventStreamReconnect');
    if (waitCalls.length !== 1) {
      continue;
    }
    const waitCall = waitCalls[0];
    candidates.push({
      runnerFn: fn,
      waitCall,
      reconnectLoop: loop,
      loopBody: loop.statement,
      eventsCall: call,
    });
  }

  expect(candidates.length).toBe(1);
  const resolved = candidates[0];
  if (!resolved) {
    throw new Error(
      'reconnect runner (while loop with activeSession.events and waitForSessionEventStreamReconnect) not found or ambiguous',
    );
  }
  expect(findCalls(resolved.runnerFn, 'activeSession.events').length).toBe(1);
  expect(
    enclosingWhileInFunction(resolved.waitCall, resolved.runnerFn) ===
      resolved.reconnectLoop,
  ).toBe(true);
  return resolved;
}

describe('reconnect superseded wiring', () => {
  it('returns from the post-backoff guard on the superseded predicate', () => {
    const { runnerFn, reconnectLoop, loopBody, eventsCall, waitCall } =
      findReconnectRunner();

    // The wait call and its guard must sit directly in the reconnect loop of
    // the same runner function: hoisting either or both into an awaited helper
    // makes `return;` exit only the helper while `run()` keeps iterating.
    expect(enclosingFunction(waitCall) === runnerFn).toBe(true);
    expect(enclosingWhileInFunction(waitCall, runnerFn) === reconnectLoop).toBe(
      true,
    );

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
    expect(waitStmt.parent === loopBody).toBe(true);

    const waitIdx = loopBody.statements.indexOf(waitStmt);
    const eventsChain = ancestorBlocksInLoop(eventsCall, loopBody);
    const eventsLoopIdx = eventsChain[eventsChain.length - 1]?.childStmtIndex;
    expect(eventsLoopIdx !== undefined).toBe(true);
    expect(waitIdx).toBeGreaterThan(eventsLoopIdx ?? -1);

    // Walk forward past non-suspending statements (logging, local `const`/`let`
    // bindings) without crossing a suspension, a `continue`, or an
    // unconditional exit, and require a direct-return `if` carrying all four
    // load-bearing `||` disjuncts.
    let postWaitGuardFound = false;
    const betweenWaitAndGuard: ts.Statement[] = [];
    for (let i = waitIdx + 1; i < loopBody.statements.length; i += 1) {
      const stmt = loopBody.statements[i];
      if (
        ts.isIfStatement(stmt) &&
        isDirectReturn(stmt.thenStatement) &&
        !containsDirectSuspension(stmt.expression)
      ) {
        const bindings = collectSafeLocalBindings(betweenWaitAndGuard);
        const terms = topLevelDisjuncts(stmt.expression, bindings);
        if (
          terms.has('disposed') &&
          terms.has('abort.signal.aborted') &&
          terms.has('manualSessionClearRef.current') &&
          terms.has('isReconnectSuperseded(session,sessionRef.current)')
        ) {
          postWaitGuardFound = true;
          break;
        }
      }
      if (
        containsDirectSuspension(stmt) ||
        containsDirectContinue(stmt) ||
        isUnconditionalExit(stmt)
      ) {
        break;
      }
      betweenWaitAndGuard.push(stmt);
    }
    expect(postWaitGuardFound).toBe(true);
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
          if (
            !ts.isIfStatement(stmt) ||
            !isDirectReturn(stmt.thenStatement) ||
            containsDirectSuspension(stmt.expression)
          ) {
            return false;
          }
          const bindings = collectBindingsSinceLastSuspension(block, index);
          const terms = topLevelDisjuncts(stmt.expression, bindings);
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
