/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

const workflow = readFileSync('.github/workflows/sdk-java.yml', 'utf8');

describe('sdk-java test job runner.environment fail-closed guard', () => {
  const testSteps = parse(workflow).jobs.test.steps;
  const selfHostedIdx = testSteps.findIndex(
    (s) => s.name === 'Run Java SDK tests (self-hosted)',
  );
  const hostedIdx = testSteps.findIndex(
    (s) => s.name === 'Run Java SDK tests (hosted)',
  );
  const guardIdx = testSteps.findIndex(
    (s) => s.name === 'Require Java SDK tests to have run',
  );
  const uploadIdx = testSteps.findIndex(
    (s) => s.name === 'Upload Maven test reports on failure',
  );

  it('fails closed when neither self-hosted nor hosted Java SDK tests run', () => {
    expect(selfHostedIdx).toBeGreaterThan(-1);
    expect(hostedIdx).toBeGreaterThan(selfHostedIdx);
    expect(guardIdx).toBeGreaterThan(hostedIdx);
    expect(uploadIdx).toBeGreaterThan(guardIdx);

    const selfHosted = testSteps[selfHostedIdx];
    const hosted = testSteps[hostedIdx];
    const guard = testSteps[guardIdx];

    expect(selfHosted.id).toBe('sdk_java_tests_self_hosted');
    expect(hosted.id).toBe('sdk_java_tests_hosted');
    expect(guard.if).toBe(
      "${{ steps.sdk_java_tests_self_hosted.outcome == 'skipped' && steps.sdk_java_tests_hosted.outcome == 'skipped' }}",
    );
    expect(guard.if).not.toMatch(/\b(always|failure|cancelled)\s*\(/);
    expect(guard.shell).toBe('bash');
    expect(guard.env).toEqual({
      RUNNER_ENVIRONMENT: '${{ runner.environment }}',
    });
    expect(guard.run).not.toContain('${{');

    const evalEnvCond = (expr, runnerEnvironment) => {
      const m = /^\$\{\{\s*runner\.environment\s*==\s*'([^']+)'\s*\}\}$/.exec(
        expr,
      );
      expect(m, `unexpected condition shape: ${expr}`).not.toBeNull();
      return runnerEnvironment === m[1];
    };

    const evalGuard = (expr, outcomes) => {
      const inner = expr.replace(/^\$\{\{\s*|\s*\}\}$/g, '');
      return inner.split(/\s*&&\s*/).every((term) => {
        const m = /^steps\.([a-z0-9_]+)\.outcome\s*==\s*'([^']+)'$/.exec(term);
        expect(m, `unexpected guard term: ${term}`).not.toBeNull();
        return outcomes[m[1]] === m[2];
      });
    };

    for (const [envValue, expectSelf, expectHosted, expectGuard] of [
      ['self-hosted', true, false, false],
      ['github-hosted', false, true, false],
      ['', false, false, true],
      ['enterprise-hosted', false, false, true],
    ]) {
      const ranSelf = evalEnvCond(selfHosted.if, envValue);
      const ranHosted = evalEnvCond(hosted.if, envValue);
      expect(ranSelf, `self-hosted for ${JSON.stringify(envValue)}`).toBe(
        expectSelf,
      );
      expect(ranHosted, `hosted for ${JSON.stringify(envValue)}`).toBe(
        expectHosted,
      );
      const outcomes = {
        [selfHosted.id]: ranSelf ? 'success' : 'skipped',
        [hosted.id]: ranHosted ? 'success' : 'skipped',
      };
      expect(
        evalGuard(guard.if, outcomes),
        `guard for ${JSON.stringify(envValue)}`,
      ).toBe(expectGuard);
    }
  });

  it.skipIf(process.platform === 'win32')(
    'exits 1 with an Actions error naming the unrecognized runner.environment',
    () => {
      const guard = testSteps[guardIdx];
      expect(guard).toBeDefined();
      for (const value of ['', 'enterprise-hosted']) {
        const result = spawnSync(
          'bash',
          ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', guard.run],
          {
            encoding: 'utf8',
            env: { ...process.env, RUNNER_ENVIRONMENT: value },
          },
        );
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr).toBe(1);
        expect(result.stdout).toContain(
          `::error::Neither self-hosted nor hosted Java SDK tests ran (runner.environment='${value}')`,
        );
      }
    },
  );
});
