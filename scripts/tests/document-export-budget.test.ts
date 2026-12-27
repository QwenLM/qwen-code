/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import {
  assertDocumentBudget,
  documentCaseCeilingMs,
} from '../../integration-tests/document-export-budget.js';

const MAXIMUM_DOCUMENT_TITLE =
  'opens, searches, copies, and prints the maximum document with its pinned npm runtime';

function parseGate(source: string): ts.SourceFile {
  return ts.createSourceFile(
    'chat-transcript-document.test.ts',
    source,
    ts.ScriptTarget.Latest,
    true,
  );
}

function modifierName(
  property: ts.ObjectLiteralElementLike,
): string | undefined {
  if (!('name' in property) || !property.name) return undefined;
  const name = property.name;
  return ts.isIdentifier(name) || ts.isStringLiteral(name)
    ? name.text
    : undefined;
}

function hasModifierOption(call: ts.CallExpression): boolean {
  return call.arguments.some(
    (argument) =>
      ts.isObjectLiteralExpression(argument) &&
      argument.properties.some((property) => {
        const name = modifierName(property);
        return (
          name !== undefined &&
          ['only', 'skip', 'todo', 'skipIf', 'runIf'].includes(name)
        );
      }),
  );
}

// `only` and `todo` on any sibling would also keep the maximum-document case
// from running, so they stay banned file-wide. `skip`/`skipIf`/`runIf` on a
// sibling are scoped to that sibling and are checked on the case's own chain.
function assertNoFocusOrTodo(gate: ts.SourceFile): void {
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        ['it', 'test', 'describe'].includes(callee.expression.text) &&
        (callee.name.text === 'only' || callee.name.text === 'todo')
      ) {
        throw new Error(
          `the browser gate contains ${callee.expression.text}.${callee.name.text}`,
        );
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(gate);
}

function assertNoRuntimeSkip(node: ts.Node): void {
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    if (
      ts.isPropertyAccessExpression(callee) &&
      ts.isIdentifier(callee.expression) &&
      ['ctx', 'context'].includes(callee.expression.text) &&
      callee.name.text === 'skip'
    ) {
      throw new Error('the browser gate calls ctx.skip()');
    }
  }
  ts.forEachChild(node, assertNoRuntimeSkip);
}

function findMaximumDocumentCase(gate: ts.SourceFile): ts.CallExpression {
  let maximumDocumentCase: ts.CallExpression | undefined;
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const name = node.arguments[0];
      if (
        node.expression.text === 'it' &&
        name &&
        ts.isStringLiteral(name) &&
        name.text === MAXIMUM_DOCUMENT_TITLE
      ) {
        maximumDocumentCase = node;
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(gate);
  if (!maximumDocumentCase) {
    throw new Error('Missing maximum-document browser case');
  }
  return maximumDocumentCase;
}

function assertCaseIsEnabled(gate: ts.SourceFile): ts.CallExpression {
  assertNoFocusOrTodo(gate);
  const maximumDocumentCase = findMaximumDocumentCase(gate);

  // A case registered through an alias, a conditional, or a describe with a
  // skip/only option is still found by title but never executes.
  const statement = maximumDocumentCase.parent;
  const block = statement?.parent;
  const callback = block?.parent;
  const describeCall = callback?.parent;
  if (
    !statement ||
    !ts.isExpressionStatement(statement) ||
    !block ||
    !ts.isBlock(block) ||
    !callback ||
    !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) ||
    !describeCall ||
    !ts.isCallExpression(describeCall) ||
    !ts.isIdentifier(describeCall.expression) ||
    describeCall.expression.text !== 'describe' ||
    hasModifierOption(describeCall) ||
    hasModifierOption(maximumDocumentCase)
  ) {
    throw new Error(
      'the maximum-document case is not registered by a plain describe',
    );
  }

  const caseBody = maximumDocumentCase.arguments[1];
  if (caseBody) assertNoRuntimeSkip(caseBody);
  for (const statementNode of block.statements) {
    if (
      ts.isExpressionStatement(statementNode) &&
      ts.isCallExpression(statementNode.expression) &&
      ts.isIdentifier(statementNode.expression.expression) &&
      ['beforeEach', 'beforeAll'].includes(
        statementNode.expression.expression.text,
      )
    ) {
      assertNoRuntimeSkip(statementNode.expression);
    }
  }
  return maximumDocumentCase;
}

describe('document export budgets', () => {
  it.each([
    { env: {}, budget: 60_000 },
    { env: { CI: 'true' }, budget: 60_000 },
    {
      env: { CI: 'true', RUNNER_ENVIRONMENT: 'github-hosted' },
      budget: 60_000,
    },
    { env: { RUNNER_ENVIRONMENT: 'self-hosted' }, budget: 180_000 },
    { env: { CI: 'true', RUNNER_ENVIRONMENT: 'self-hosted' }, budget: 180_000 },
  ])('enforces a strict $budget ms budget for $env', ({ env, budget }) => {
    expect(() => assertDocumentBudget(budget - 1, env)).not.toThrow();
    expect(() => assertDocumentBudget(budget, env)).toThrow(`${budget}ms`);
    expect(() => assertDocumentBudget(budget + 1, env)).toThrow();
    expect(documentCaseCeilingMs(env)).toBe(budget + 30_000);
  });

  it('keeps the widest case ceiling below the default integration timeout', async () => {
    vi.stubEnv('TB_TIMEOUT_MINUTES', '');
    try {
      // The config reads TB_TIMEOUT_MINUTES during module evaluation.
      const { default: config } = await import(
        '../../integration-tests/vitest.config.js'
      );
      expect(config.test?.testTimeout).toBeGreaterThan(
        documentCaseCeilingMs({ RUNNER_ENVIRONMENT: 'self-hosted' }),
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('budgets the maximum document from loading through PDF export', () => {
    const file = new URL(
      '../../integration-tests/chat-transcript-document.test.ts',
      import.meta.url,
    );
    const gate = parseGate(readFileSync(file, 'utf8'));
    const maximumDocumentCase = assertCaseIsEnabled(gate);

    const [, body, timeout] = maximumDocumentCase.arguments;
    expect(timeout?.getText(gate)).toBe('documentCaseCeilingMs(process.env)');
    if (!body || !ts.isArrowFunction(body) || !ts.isBlock(body.body)) {
      throw new Error('Missing maximum-document browser case body');
    }

    // Check executable statements in order. The browser gate exercises the
    // intervening interactions and control flow.
    const printer = ts.createPrinter({ removeComments: true });
    const statements = body.body.statements.map((statement) =>
      printer.printNode(ts.EmitHint.Unspecified, statement, gate),
    );
    let previous = -1;
    for (const checkpoint of [
      'const startedAt = nodePerformance.now();',
      'await page.setContent(',
      'const pdf = await page.pdf(',
      'const durationMs = nodePerformance.now() - startedAt;',
      'assertDocumentBudget(durationMs, process.env);',
    ]) {
      const index = statements.findIndex((text) => text.startsWith(checkpoint));
      expect(index, checkpoint).toBeGreaterThan(previous);
      previous = index;
    }

    function returnsFromCase(node: ts.Node): boolean | undefined {
      if (ts.isReturnStatement(node)) return true;
      if (ts.isFunctionLike(node)) return;
      return ts.forEachChild(node, returnsFromCase);
    }

    expect(
      body.body.statements.slice(0, previous).some(returnsFromCase),
      'the case must reach the budget assertion before returning',
    ).toBe(false);
  });

  it('rejects a disabled maximum-document case', () => {
    const register = (extra = '', describeArgs = ''): string =>
      `describe('ExportTranscriptDocument browser gate'${describeArgs}, () => {
        ${extra}
        it('${MAXIMUM_DOCUMENT_TITLE}', async () => {});
      });`;
    const cases: Array<{ name: string; source: string; enabled: boolean }> = [
      { name: 'enabled control', source: register(), enabled: true },
      {
        name: 'describe skip option',
        source: register('', ', { skip: true }'),
        enabled: false,
      },
      {
        name: 'ctx.skip in the case',
        source: `describe('ExportTranscriptDocument browser gate', () => {
          it('${MAXIMUM_DOCUMENT_TITLE}', async (ctx) => { ctx.skip(); });
        });`,
        enabled: false,
      },
      {
        name: 'ctx.skip in beforeEach',
        source: register('beforeEach((ctx) => ctx.skip());'),
        enabled: false,
      },
      {
        name: 'aliased describe',
        source: `const gateDescribe = process.env.X ? describe.skip : describe;
          gateDescribe('ExportTranscriptDocument browser gate', () => {
            it('${MAXIMUM_DOCUMENT_TITLE}', async () => {});
          });`,
        enabled: false,
      },
      {
        name: 'sibling it.only',
        source: register("it.only('sibling', () => {});"),
        enabled: false,
      },
      {
        name: 'sibling it.skipIf',
        source: register(
          "it.skipIf(process.platform === 'win32')('sibling', () => {});",
        ),
        enabled: true,
      },
    ];

    for (const { name, source, enabled } of cases) {
      const check = () => assertCaseIsEnabled(parseGate(source));
      if (enabled) {
        expect(check, name).not.toThrow();
      } else {
        expect(check, name).toThrow();
      }
    }
  });
});
