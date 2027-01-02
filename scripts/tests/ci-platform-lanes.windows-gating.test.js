/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { TESTS_FAILED } from '../run-platform-ci-group.js';

const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));

function runTestStep(job, group, suite, installer) {
  const { run } = ci.jobs[job].steps.find(
    (step) => step.name === 'Run tests and generate reports',
  );
  const stubs = `node() { return ${suite}; }; npx() { return ${installer}; }`;
  return spawnSync(
    'bash',
    ['-c', `${stubs}\n${run.slice(run.indexOf('set +e'))}`],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        MACOS_TEST_GROUP: group,
        WINDOWS_TEST_GROUP: group,
      },
    },
  );
}

describe('Windows test step', () => {
  // The Windows suites have known failures, so failing tests only leave a
  // warning. The installer tests gate, and so does a suite that did not finish.
  it.each([
    ['core', 0, 1, 0],
    ['core', TESTS_FAILED, 1, 0],
    ['core', 1, 0, 1],
    ['scripts', TESTS_FAILED, 0, 0],
    ['scripts', TESTS_FAILED, 1, 1],
    ['scripts', 0, 1, 1],
    ['scripts', 1, 0, 1],
  ])(
    '%s group: suite exit %i and installer exit %i give %i',
    (group, suite, installer, expected) => {
      const result = runTestStep(
        'test_windows_shards',
        group,
        suite,
        installer,
      );
      expect(result.status, result.stderr).toBe(expected);
      expect(result.stdout.includes('::warning::')).toBe(
        suite === TESTS_FAILED,
      );
    },
  );
});

describe('macOS test step', () => {
  it.each([0, 1, TESTS_FAILED])('keeps suite exit %i', (suite) => {
    const result = runTestStep('test_macos_shards', 'core', suite, 0);
    expect(result.status, result.stderr).toBe(suite);
    expect(result.stdout).not.toContain('::warning::');
  });
});
