/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));

describe('Windows test step', () => {
  // The Windows suites have known failures, so only the installer tests gate.
  it.each([
    ['core', 1, 1, 0],
    ['scripts', 1, 0, 0],
    ['scripts', 0, 1, 1],
  ])(
    '%s group: suite exit %i and installer exit %i give %i',
    (group, suite, installer, expected) => {
      const { run } = ci.jobs.test_windows_shards.steps.find(
        (step) => step.name === 'Run tests and generate reports',
      );
      const stubs = `node() { return ${suite}; }; npx() { return ${installer}; }`;
      const result = spawnSync(
        'bash',
        ['-c', `${stubs}\n${run.slice(run.indexOf('set +e'))}`],
        {
          encoding: 'utf8',
          env: { ...process.env, WINDOWS_TEST_GROUP: group },
        },
      );
      expect(result.status, result.stderr).toBe(expected);
      expect(result.stdout.includes('::warning::')).toBe(suite !== 0);
    },
  );
});
