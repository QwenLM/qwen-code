/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const releaseYaml = parse(
  readFileSync('.github/workflows/release.yml', 'utf8'),
);

describe('release workflow credential scoping (Batch 0)', () => {
  const secretFreeQualityJobs = [
    'quality_static',
    'quality_build',
    'quality_typecheck',
    'workspace_tests',
    'quality_scripts',
  ];

  it.each(secretFreeQualityJobs)(
    'does not inject model credentials into %s',
    (jobName) => {
      const job = releaseYaml.jobs[jobName];
      expect(job).toBeDefined();
      const jobText = JSON.stringify(job);
      expect(jobText).not.toContain('OPENAI_API_KEY');
      expect(jobText).not.toContain('OPENAI_BASE_URL');
      expect(jobText).not.toContain('OPENAI_MODEL');
    },
  );

  // Jobs inherit workflow-level env, so scanning job objects alone would miss
  // credentials re-added at the top of the file.
  it('does not inject model credentials through workflow-level env', () => {
    const workflowEnvText = JSON.stringify(releaseYaml.env ?? {});
    expect(workflowEnvText).not.toContain('OPENAI_API_KEY');
    expect(workflowEnvText).not.toContain('OPENAI_BASE_URL');
    expect(workflowEnvText).not.toContain('OPENAI_MODEL');
  });

  it.each(['integration_none', 'integration_docker'])(
    'keeps model credentials scoped to %s',
    (jobName) => {
      const job = releaseYaml.jobs[jobName];
      expect(job?.env).toMatchObject({
        OPENAI_API_KEY: '${{ secrets.OPENAI_API_KEY }}',
        OPENAI_BASE_URL: '${{ secrets.OPENAI_BASE_URL }}',
        OPENAI_MODEL: '${{ secrets.OPENAI_MODEL }}',
      });
    },
  );
});
