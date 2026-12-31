/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Sibling suite for the ci_meta_only lane's lint-job scripts/tests step,
// split out of ci-platform-lanes.test.js under the oversized-test-file gate.

import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { parse } from 'yaml';

const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));

it('runs matching scripts/tests in lint_and_static for a ci_meta_only change', () => {
  const step = (ci.jobs.lint_and_static.steps ?? []).find(
    (candidate) => candidate.name === 'Run scripts/tests for a CI-meta change',
  );
  expect(step, 'CI-meta scripts/tests step is missing').toBeDefined();
  expect(step.if).toBe(
    "${{ needs.classify_pr.outputs.skip_ci != 'true' && steps.ci_profile.outputs.ci_profile == 'ci_meta_only' }}",
  );
  expect(step.run).toContain(
    'git diff --name-only --no-renames "${LINT_BASE_SHA}...HEAD"',
  );
  expect(step.run).toContain(
    'node .github/scripts/ci/select-scripts-tests.mjs --ci-meta-for-files',
  );
  expect(step.run).toContain(
    'npm run build --workspace=@qwen-code/acp-protocol',
  );
  expect(step.run).toContain('npm run test:scripts:unit -- "${suites[@]}"');
});
