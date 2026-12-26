/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

// Java-only CI selects suites by module path. Both packages/sdk-java/qwencode
// and packages/managed-agent-server share the same migration baseline.
describe('SDK Java Flyway migration version guard', () => {
  it('fetches the pull request or merge queue baseline before enforcing migration ordering', () => {
    const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
    const steps = ci.jobs.lint_and_static.steps;
    const fetchIndex = steps.findIndex(
      (step) => step.name === 'Fetch base branch for version checks',
    );
    const checkIndex = steps.findIndex(
      (step) => step.name === 'Check Flyway migration versions are unique',
    );
    expect(fetchIndex).toBeGreaterThan(
      steps.findIndex((step) => step.name === 'Checkout'),
    );
    expect(fetchIndex).toBeLessThan(checkIndex);
    expect(steps[fetchIndex].if).toBe(
      "${{ needs.classify_pr.outputs.skip_ci != 'true' && (github.event_name == 'pull_request' || github.event_name == 'merge_group') && steps.ci_profile.outputs.ci_profile != 'docs_only' }}",
    );
    expect(steps[fetchIndex].env.BASE_REF).toBe(
      '${{ github.event.pull_request.base.ref }}',
    );
    expect(steps[fetchIndex].env.QUEUE_BASE_SHA).toBe(
      '${{ github.event.merge_group.base_sha }}',
    );
    expect(steps[fetchIndex].id).toBe('version_base');
    expect(steps[fetchIndex].run).toContain(
      'git fetch --quiet --depth=1 --filter=blob:none origin "${QUEUE_BASE_SHA:-refs/heads/${BASE_REF}}"',
    );
    expect(steps[fetchIndex].run).toContain('git rev-parse FETCH_HEAD');
    expect(steps[fetchIndex].run).toContain(
      'echo "sha=${BASE_SHA}" >> "${GITHUB_OUTPUT}"',
    );
    expect(steps[checkIndex].env.FLYWAY_BASE_REF).toBe(
      '${{ steps.version_base.outputs.sha }}',
    );
  });
});
