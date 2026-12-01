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

  it('uses both budget helpers in the same browser case', () => {
    const file = new URL(
      '../../integration-tests/chat-transcript-document.test.ts',
      import.meta.url,
    );
    const gate = ts.createSourceFile(
      file.pathname,
      readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
    );

    // Witness the two executable call sites. The browser run covers control
    // flow and the work between the two clock reads.
    function calls(node: ts.Node | undefined, name: string, ...args: string[]) {
      return (
        node &&
        ts.isCallExpression(node) &&
        node.expression.getText(gate) === name &&
        node.arguments.length === args.length &&
        node.arguments.every((arg, index) => arg.getText(gate) === args[index])
      );
    }

    function hasBudgetedCase(node: ts.Node): boolean {
      if (ts.isCallExpression(node) && node.expression.getText(gate) === 'it') {
        const [, body, timeout] = node.arguments;
        if (
          calls(timeout, 'documentCaseCeilingMs', 'process.env') &&
          body &&
          ts.isArrowFunction(body) &&
          ts.isBlock(body.body)
        ) {
          return body.body.statements.some(
            (statement) =>
              ts.isExpressionStatement(statement) &&
              calls(
                statement.expression,
                'assertDocumentBudget',
                'durationMs',
                'process.env',
              ),
          );
        }
      }
      return ts.forEachChild(node, hasBudgetedCase) ?? false;
    }

    expect(hasBudgetedCase(gate)).toBe(true);
  });
});
