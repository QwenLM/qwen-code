/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { getWorkflowJob, getWorkflowStep } from './workflow-helpers.js';

it('prepares terminal fonts in the isolated unit-test HOME', () => {
  const job = getWorkflowJob(
    readFileSync(
      new URL('../../.github/workflows/ci.yml', import.meta.url),
      'utf8',
    ),
    'test',
  );
  const prepare = getWorkflowStep(job, 'Prepare terminal fonts for unit tests');
  const tests = getWorkflowStep(job, 'Run tests and generate reports');
  const isolatedHome = "HOME: '${{ runner.temp }}/qwen-ci-home'";
  expect(prepare).toContain(isolatedHome);
  expect(tests).toContain(isolatedHome);
  expect(prepare).toContain("steps.ci_profile.outputs.ci_profile == 'full'");
  expect(prepare).toContain("runner.environment == 'self-hosted'");
  expect(prepare).toContain(
    'installer=.github/scripts/ecs-runner/install-qwen-font-baseline.sh',
  );
  expect(prepare).toContain('bash "${installer}" --user-terminal');
  expect(prepare).not.toMatch(/^\s+continue-on-error:/m);
  expect(prepare).not.toContain('sudo');
  expect(job.indexOf(prepare)).toBeLessThan(job.indexOf(tests));
});
