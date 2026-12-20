/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { expect, it } from 'vitest';
import { standaloneArchiveName } from '../create-standalone-package.js';

const workflow = parse(
  readFileSync(
    new URL('../../.github/workflows/bun-aot-candidate.yml', import.meta.url),
    'utf8',
  ),
);
const steps = workflow.jobs.candidate.steps;
const packageIndex = steps.findIndex(
  (step) => step.name === 'Package and exercise a clean installation',
);
const uploadIndex = steps.findIndex((step) =>
  step.uses?.startsWith('actions/upload-artifact@'),
);

it('only builds AOT candidates on a manual main dispatch with read-only permissions', () => {
  expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
  expect(workflow.permissions).toEqual({ contents: 'read' });
  expect(workflow.jobs.candidate.if).toBe("github.ref == 'refs/heads/main'");
  expect(packageIndex).toBeGreaterThan(-1);
  expect(uploadIndex).toBeGreaterThan(packageIndex);
  expect(steps[uploadIndex].with.overwrite).toBe(true);
  expect(steps[packageIndex].run).toContain('sha256sum -c SHA256SUMS');
  expect(steps[packageIndex].run).toContain('installed-acp.mjs');
  expect(steps[packageIndex].run).toContain(
    '--single-process | tee replay.jsonl',
  );
});

it('routes candidate builds to ECS self-hosted runners with a hosted kill-switch fallback', () => {
  const runsOn = workflow.jobs.candidate['runs-on'];
  expect(runsOn).toContain("github.repository == 'QwenLM/qwen-code'");
  expect(runsOn).toContain("vars.MAINTAINER_ECS_RUNNER_DISABLED != 'true'");
  expect(runsOn).toContain('["self-hosted", "linux", "x64", "ecs-qwen"]');
  expect(runsOn).toContain('["ubuntu-24.04"]');
  expect(
    steps.some(
      (step) =>
        step.uses === './.github/actions/self-hosted-node' &&
        step.if === "${{ runner.environment == 'self-hosted' }}",
    ),
  ).toBe(true);
  expect(
    steps.some(
      (step) =>
        step.run?.includes('check-disk-floor.sh') &&
        step.if === "${{ runner.environment == 'self-hosted' }}",
    ),
  ).toBe(true);
  expect(
    steps.some(
      (step) =>
        step.name === 'Clean isolated HOME (self-hosted)' &&
        step.if === "${{ always() && runner.environment == 'self-hosted' }}",
    ),
  ).toBe(true);
});

it('uploads only a candidate that reports the built version', () => {
  expect(steps[packageIndex].run).toContain(
    '[ "$candidate_version" = "$expected_version" ]',
  );
});

it('passes accepted AOT packager options and extracts standaloneArchiveName', () => {
  const run = steps[packageIndex].run;
  const expectedArchive = standaloneArchiveName('linux-x64', 'bun', true);
  expect(run).toContain(`tar xzf ${expectedArchive} `);

  const packager = fileURLToPath(
    new URL('../create-standalone-package.js', import.meta.url),
  );
  const probe = spawnSync(
    process.execPath,
    [
      packager,
      '--runtime',
      'bun',
      '--bun-aot',
      '--target',
      'linux-x64',
      '--node-archive',
      '/tmp/does-not-exist-bun.tgz',
      '--out-dir',
      '/tmp/qwen-probe-out',
    ],
    { encoding: 'utf8', timeout: 15_000 },
  );
  expect(probe.status).not.toBe(0);
  expect(probe.stderr).not.toContain('Unknown option:');
});
