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
    const gate = ts.createSourceFile(
      file.pathname,
      readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
    );

    const title =
      'opens, searches, copies, and prints the maximum document with its pinned npm runtime';
    let maximumDocumentCase: ts.CallExpression | undefined;
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        if (
          ts.isPropertyAccessExpression(callee) &&
          ts.isIdentifier(callee.expression) &&
          ['it', 'test', 'describe'].includes(callee.expression.text)
        ) {
          expect(['only', 'skip', 'todo', 'skipIf', 'runIf']).not.toContain(
            callee.name.text,
          );
        }
        const name = node.arguments[0];
        if (
          ts.isIdentifier(callee) &&
          callee.text === 'it' &&
          name &&
          ts.isStringLiteral(name) &&
          name.text === title
        ) {
          maximumDocumentCase = node;
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(gate);

    const [, body, timeout] = maximumDocumentCase?.arguments ?? [];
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
});
