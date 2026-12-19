/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { parse } from 'yaml';

const step = parse(
  readFileSync('.github/workflows/main-ci-failure-issue.yml', 'utf8'),
).jobs.analyze.steps.find((entry) => entry.id === 'infra');

function classify(jobs, annotations, overrides = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'e2e-infra-'));
  try {
    writeFileSync(
      join(tmp, 'gh'),
      '#!/usr/bin/env bash\nfor arg; do\n  case "$arg" in\n    */check-runs/*/annotations) id="${arg##*check-runs/}"; key="ann${id%%/*}"; printf "%s\\n" "${!key}"; exit 0;;\n  esac\ndone\nexit 1\n',
      { mode: 0o755 },
    );
    writeFileSync(join(tmp, 'run-jobs.json'), JSON.stringify({ jobs }));
    const output = join(tmp, 'output');
    const result = spawnSync(
      'bash',
      ['-c', step.run.replace(/^\s*#.*$/gm, '')],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${tmp}:${process.env.PATH}`,
          RUNNER_TEMP: tmp,
          GITHUB_OUTPUT: output,
          REPO: 'QwenLM/qwen-code',
          RUN_ATTEMPT: '1',
          WORKFLOW_NAME: 'E2E Tests',
          INFRA_FAILURE_SIGNATURES: step.env.INFRA_FAILURE_SIGNATURES,
          ann9001: annotations[9001] ?? '',
          ann9002: annotations[9002] ?? '',
          ...overrides,
        },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    return readFileSync(output, 'utf8').trim();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const downloadSteps = parse(readFileSync('.github/workflows/e2e.yml', 'utf8'))
  .jobs['e2e-test-linux'].steps;
const firstDownload = downloadSteps.find(
  (entry) => entry.id === 'download-build',
);
const retry = downloadSteps.find(
  (entry) =>
    entry.uses?.startsWith('actions/download-artifact@') &&
    entry.if?.includes('steps.download-build.outcome'),
)?.name;
const timeout = (name) =>
  `The action '${name}' has timed out after 10 minutes.`;
const job = (id, checkId, retryResult, testResult) => ({
  id,
  conclusion: 'failure',
  check_run_url: `https://api.github.com/repos/QwenLM/qwen-code/check-runs/${checkId}`,
  steps: [
    { name: firstDownload.name, conclusion: 'success' },
    { name: retry, conclusion: retryResult },
    { name: 'Run E2E tests', conclusion: testResult },
  ],
});

it.skipIf(process.platform === 'win32')(
  'classifies only exhausted E2E artifact download timeouts for a first-attempt rerun',
  () => {
    const download = job(1001, 9001, 'failure', 'skipped');
    const test = job(1002, 9002, 'success', 'failure');
    const annotations = { 9001: timeout(retry) };
    expect(classify([download], annotations)).toBe('infra_only=true');
    expect(classify([download], annotations, { RUN_ATTEMPT: '2' })).toBe(
      'infra_only=false',
    );
    expect(
      classify([download], annotations, {
        WORKFLOW_NAME: 'Managed Agent gate',
      }),
    ).toBe('infra_only=false');
    expect(classify([download], { 9001: timeout(firstDownload.name) })).toBe(
      'infra_only=false',
    );
    expect(classify([test], { 9002: timeout(retry) })).toBe('infra_only=false');
    expect(
      classify([download, test], { ...annotations, 9002: 'AssertionError' }),
    ).toBe('infra_only=false');
    expect(
      classify([download, { ...test, conclusion: 'cancelled' }], annotations),
    ).toBe('infra_only=false');
    expect(
      classify([download, { ...test, conclusion: 'timed_out' }], annotations),
    ).toBe('infra_only=false');
  },
);
