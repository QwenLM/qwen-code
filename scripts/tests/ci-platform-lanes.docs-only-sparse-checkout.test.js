/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Sibling suite for the docs_only sparse-checkout handoff in lint_and_static,
// split out of ci-platform-lanes.test.js under the oversized-test-file gate.

import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { parse } from 'yaml';

const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
const stepOf = (job, name) =>
  (ci.jobs[job].steps ?? []).find((s) => s.name === name);

it('diverges the lint Checkout only in `if`, handing docs_only PRs to the sparse step', () => {
  // Every other profile and non-PR event fails closed onto the full Checkout.
  const testCheckout = stepOf('test', 'Checkout');
  const lintCheckout = stepOf('lint_and_static', 'Checkout');
  const { if: _testIf, ...testRest } = testCheckout;
  const { if: _lintIf, ...lintRest } = lintCheckout;
  expect(
    lintRest,
    'Checkout drifted beyond its docs_only sparse handoff',
  ).toEqual(testRest);
  expect(String(testCheckout.if)).toBe(
    "${{ needs.classify_pr.outputs.skip_ci != 'true' }}",
  );
  expect(String(lintCheckout.if)).toBe(
    "${{ needs.classify_pr.outputs.skip_ci != 'true' && !(github.event_name == 'pull_request' && needs.classify_pr.outputs.ci_profile == 'docs_only') }}",
  );
});

it('pins the docs-only sparse checkout to the PR head and a docs-scoped allowlist', () => {
  const lintCheckout = stepOf('lint_and_static', 'Checkout');
  const sparseCheckout = stepOf(
    'lint_and_static',
    'Checkout (docs-only sparse)',
  );
  expect(sparseCheckout, 'missing Checkout (docs-only sparse)').toBeTruthy();
  expect(sparseCheckout.uses).toBe(lintCheckout.uses);
  expect(String(sparseCheckout.if)).toBe(
    "${{ needs.classify_pr.outputs.skip_ci != 'true' && github.event_name == 'pull_request' && needs.classify_pr.outputs.ci_profile == 'docs_only' }}",
  );
  expect(sparseCheckout.with.ref).toBe(
    '${{ github.event.pull_request.head.sha }}',
  );
  expect(sparseCheckout.with['fetch-depth']).toBe(1);
  expect(sparseCheckout.with.filter).toBe('blob:none');
  expect(sparseCheckout.with['sparse-checkout-cone-mode']).toBe(false);
  const patterns = String(sparseCheckout.with['sparse-checkout'] ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  for (const requiredPattern of [
    '/.github/actions/',
    '/.github/scripts/',
    '/.github/workflows/',
    '/docs/',
    '/scripts/lint*.js',
    '/scripts/check-*.js',
    '/scripts/contract-version-utils.js',
    '/.prettierrc*',
    '/.prettierignore',
    '/package.json',
    '/pnpm-lock.yaml',
    '/pnpm-workspace.yaml',
    '/packages/**/package.json',
    '/integrations/**/package.json',
    '/README*',
  ]) {
    expect(patterns).toContain(requiredPattern);
  }
  expect(patterns).not.toContain('/packages/');
  expect(patterns).not.toContain('/integrations/');
});
