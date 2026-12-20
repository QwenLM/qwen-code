/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

describe('main CI failure issue workflow — zero jobs', () => {
  const { jobs } = parse(
    readFileSync('.github/workflows/main-ci-failure-issue.yml', 'utf8'),
  );

  it('keeps certified zero-job PR failures on the PR while still filing main failures', () => {
    const fileIssue = new Function(
      'steps',
      `return (${jobs.analyze.outputs.file_issue.slice(3, -2)});`,
    );
    const route = (pr, zero) =>
      fileIssue({
        destination: { outputs: { file_issue: 'true', pr_number: pr } },
        download: { outputs: { zero_jobs: zero } },
      });
    expect(route('14064', 'true')).toBe(false);
    expect(route('', 'true')).toBe(true);
    expect(route('14064', '')).toBe(true);
    expect(route('14064', 'false')).toBe(true);
  });

  it('prepares the failure summary without looking up an issue', () => {
    const summary = jobs.analyze.steps.find((step) => step.id === 'summary');
    expect(jobs.analyze.outputs.comment_body).toBe(
      '${{ steps.summary.outputs.body }}',
    );
    expect(jobs.report_pr.steps[0].env.COMMENT_BODY).toBe(
      '${{ needs.analyze.outputs.comment_body }}',
    );
    const tmp = mkdtempSync(join(tmpdir(), 'java-ci-summary-'));
    try {
      writeFileSync(join(tmp, 'gh'), '#!/bin/sh\nexit 1\n');
      chmodSync(join(tmp, 'gh'), 0o755);
      writeFileSync(
        join(tmp, 'failed-jobs.tsv'),
        'Hosted processes\tRun tests\n',
      );
      expect(summary.env.ZERO_JOBS).toBe(
        '${{ steps.download.outputs.zero_jobs }}',
      );
      writeFileSync(
        join(tmp, 'report-jobs.json'),
        JSON.stringify({ jobs: [] }),
      );
      const output = join(tmp, 'output');
      const env = {
        ...process.env,
        PATH: `${tmp}:${process.env.PATH}`,
        RUNNER_TEMP: tmp,
        GITHUB_OUTPUT: output,
        REPO: 'QwenLM/qwen-code',
        INFRA_ONLY: 'true',
        JOBS_COMPLETE: 'true',
        ZERO_JOBS: 'true',
        WORKFLOW_NAME: 'Managed Agent gate',
        WORKFLOW_RUN_ID: '39045740099',
        WORKFLOW_RUN_URL:
          'https://github.com/QwenLM/qwen-code/actions/runs/39045740099',
        WORKFLOW_RUN_AT: '2026-10-18T00:00:00Z',
        HEAD_SHA: 'abc123456789',
      };
      const prepared = spawnSync(
        'bash',
        ['-eo', 'pipefail', '-c', summary.run],
        { env, encoding: 'utf8' },
      );
      expect(prepared.status, prepared.stderr).toBe(0);
      const body = readFileSync(output, 'utf8');
      const delimiter = body.split('\n')[0].slice('body<<'.length);
      // The body heredoc is followed by the signature-routing outputs; its
      // closing delimiter must still land on its own line, and a run with no
      // identified test emits an empty title and an empty marker list.
      expect(body).toContain(`\n${delimiter}\n`);
      expect(body).toContain('\nsignature_title=\n');
      expect(body).toMatch(
        /test_markers<<QWEN_TEST_MARKERS_[0-9a-f]+\nQWEN_TEST_MARKERS_[0-9a-f]+\n$/,
      );
      expect(body).toContain('### `Managed Agent gate` failed');
      expect(body).toContain('GitHub returned zero jobs');
      expect(body).not.toContain('No test identifier');
      expect(body).toContain(
        'CI infrastructure failed; this result does not identify a test regression.',
      );
      // A certified job list must not carry the degradation sentence.
      expect(body).not.toContain('could not be read in full');

      // Cancelled siblings can leave an empty report even when jobs ran.
      const filteredOut = join(tmp, 'output-filtered');
      const filtered = spawnSync(
        'bash',
        ['-eo', 'pipefail', '-c', summary.run],
        {
          env: { ...env, GITHUB_OUTPUT: filteredOut, ZERO_JOBS: 'false' },
          encoding: 'utf8',
        },
      );
      expect(filtered.status, filtered.stderr).toBe(0);
      expect(readFileSync(filteredOut, 'utf8')).not.toContain(
        'GitHub returned zero jobs',
      );

      // An unread list leaves the same body looking like a run with no
      // identifiable failure, so the reader has to be told. This body is also
      // what the issue record publishes, so one flag covers both surfaces.
      const degradedOut = join(tmp, 'output-degraded');
      const degraded = spawnSync(
        'bash',
        ['-eo', 'pipefail', '-c', summary.run],
        {
          env: {
            ...env,
            GITHUB_OUTPUT: degradedOut,
            JOBS_COMPLETE: 'false',
            ZERO_JOBS: '',
          },
          encoding: 'utf8',
        },
      );
      expect(degraded.status, degraded.stderr).toBe(0);
      expect(readFileSync(degradedOut, 'utf8')).not.toContain(
        'GitHub returned zero jobs',
      );
      expect(readFileSync(degradedOut, 'utf8')).toContain(
        'The job list could not be read in full',
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
