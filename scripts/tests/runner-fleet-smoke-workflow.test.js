/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { parse } from 'yaml';

const source = readFileSync('.github/workflows/runner-fleet-smoke.yml', 'utf8');
const workflow = parse(source);

it('keeps the managed Linux probe manual, unprivileged and checkout-free', () => {
  expect(workflow.on).toEqual({ workflow_dispatch: null });
  expect(workflow.permissions).toEqual({});
  expect(source).not.toMatch(/\b(?:secrets|github\.token)\b/i);
  expect(Object.keys(workflow.jobs)).toEqual(['smoke']);
  const job = workflow.jobs.smoke;
  expect(job.permissions).toBeUndefined();
  expect(job['runs-on']).toEqual(['self-hosted', 'Linux', 'qwen-managed']);
  expect(job['timeout-minutes']).toBe(5);
  expect(job.steps).toEqual([
    {
      name: expect.any(String),
      shell: 'bash',
      run: `test "$(uname -s)" = Linux\nnode -e 'console.log(process.version); if (parseInt(process.versions.node, 10) < 22) process.exit(1)'`,
    },
  ]);
});
