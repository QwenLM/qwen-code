/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

const workflow = parse(
  readFileSync(
    path.join(repoRoot, '.github/workflows/qwen-autofix.yml'),
    'utf8',
  ),
);

describe('qwen-autofix.yml agent credential isolation', () => {
  const issueAutofixJob = workflow.jobs['issue-autofix'];
  const reviewAddressJob = workflow.jobs['review-address'];

  it('removes CI_DEV_BOT_PAT from all agent steps and read-only issue scanning', () => {
    const scanStep = issueAutofixJob.steps.find(
      (s) => s.name === 'Find candidate issues',
    );
    expect(scanStep?.env?.GITHUB_TOKEN).toBe('${{ secrets.GITHUB_TOKEN }}');
    expect(issueAutofixJob.permissions).toEqual({
      contents: 'read',
      issues: 'read',
      'pull-requests': 'read',
    });

    const agentSteps = [
      issueAutofixJob.steps.find((s) => s.name === 'Assess candidates'),
      issueAutofixJob.steps.find((s) => s.name === 'Develop fix'),
      reviewAddressJob.steps.find((s) => s.name === 'Triage and address'),
      reviewAddressJob.steps.find(
        (s) => s.name === 'Repair deterministic rejection',
      ),
    ];

    for (const step of agentSteps) {
      expect(step).toBeDefined();
      expect(JSON.stringify(step)).not.toContain('CI_DEV_BOT_PAT');
      expect(step.env?.GITHUB_TOKEN).toBeUndefined();
      expect(step.env?.GH_TOKEN).toBeUndefined();
      expect(step.env?.OPENAI_API_KEY).toBeUndefined();
      expect(step.env?.OPENAI_BASE_URL).toBeUndefined();
    }
  });

  it('stages trusted model proxy files before PR checkout with sha256 verification', () => {
    for (const [jobName, job] of [
      ['issue-autofix', issueAutofixJob],
      ['review-address', reviewAddressJob],
    ]) {
      const stageStep = job.steps.find((s) => s.id === 'stage');
      expect(stageStep, `${jobName} stage step must exist`).toBeDefined();
      expect(stageStep.run).toContain(
        'rm -rf "${RUNNER_TEMP}/autofix-openai-proxy"',
      );
      expect(stageStep.run).toContain(
        'cp .github/scripts/ci/review-openai-proxy.cjs "${RUNNER_TEMP}/autofix-openai-proxy/review-openai-proxy.cjs"',
      );
      expect(stageStep.run).toContain(
        'cp .github/scripts/ci/run-with-openai-proxy.sh "${RUNNER_TEMP}/autofix-openai-proxy/run-with-openai-proxy.sh"',
      );
      expect(stageStep.run).toContain('openai_proxy_script_sha256=');
      expect(stageStep.run).toContain('openai_proxy_wrapper_sha256=');
    }

    const reviewStageIdx = reviewAddressJob.steps.findIndex(
      (s) => s.id === 'stage',
    );
    const reviewPrepareIdx = reviewAddressJob.steps.findIndex(
      (s) => s.id === 'prepare',
    );
    expect(reviewStageIdx).toBeGreaterThan(-1);
    expect(reviewPrepareIdx).toBeGreaterThan(reviewStageIdx);
  });

  it('routes every autofix agent step through the verified docker-bridge OpenAI proxy', () => {
    const agentSteps = [
      [
        'issue-autofix · Assess candidates',
        issueAutofixJob.steps.find((s) => s.id === 'assess'),
      ],
      [
        'issue-autofix · Develop fix',
        issueAutofixJob.steps.find((s) => s.id === 'develop'),
      ],
      [
        'review-address · Triage and address',
        reviewAddressJob.steps.find((s) => s.id === 'address'),
      ],
      [
        'review-address · Repair deterministic rejection',
        reviewAddressJob.steps.find((s) => s.id === 'repair'),
      ],
    ];

    for (const [label, step] of agentSteps) {
      expect(step, `${label} must exist`).toBeDefined();
      expect(step.env?.UPSTREAM_OPENAI_API_KEY).toBe(
        '${{ secrets.AUTOFIX_OPENAI_API_KEY }}',
      );
      expect(step.env?.UPSTREAM_OPENAI_BASE_URL).toBe(
        '${{ secrets.AUTOFIX_OPENAI_BASE_URL || secrets.OPENAI_BASE_URL }}',
      );
      expect(step.env?.OPENAI_PROXY_MODE).toBe('docker-bridge');
      expect(step.env?.OPENAI_PROXY_SCRIPT).toBe(
        '${{ runner.temp }}/autofix-openai-proxy/review-openai-proxy.cjs',
      );
      expect(step.env?.OPENAI_PROXY_SCRIPT_SHA256).toBe(
        '${{ steps.stage.outputs.openai_proxy_script_sha256 }}',
      );
      expect(step.env?.OPENAI_PROXY_WRAPPER_SHA256).toBe(
        '${{ steps.stage.outputs.openai_proxy_wrapper_sha256 }}',
      );
      expect(step.env?.NO_PROXY).toContain('host.docker.internal');
      expect(step.run).toContain(
        '/usr/bin/echo "${OPENAI_PROXY_SCRIPT_SHA256}  ${OPENAI_PROXY_SCRIPT}" | /usr/bin/sha256sum -c - > /dev/null',
      );
      expect(step.run).toContain(
        '/usr/bin/echo "${OPENAI_PROXY_WRAPPER_SHA256}  ${RUNNER_TEMP}/autofix-openai-proxy/run-with-openai-proxy.sh" | /usr/bin/sha256sum -c - > /dev/null',
      );
      expect(step.run).toContain(
        '/bin/bash --norc "${RUNNER_TEMP}/autofix-openai-proxy/run-with-openai-proxy.sh"',
      );
    }

    const repairStep = reviewAddressJob.steps.find((s) => s.id === 'repair');
    expect(repairStep.env?.RUNNER_TEMP).toBe('${{ runner.temp }}');
    expect(repairStep.env?.TRUSTED_PATH).toBe(
      '${{ steps.stage.outputs.trusted_path }}',
    );
    expect(repairStep.run).toContain(
      'PATH="${RUNNER_TEMP}/qwen-bin:${TRUSTED_PATH}"',
    );
    for (const key of [
      'BASH_ENV',
      'SHELLOPTS',
      'LD_PRELOAD',
      'LD_AUDIT',
      'LD_LIBRARY_PATH',
    ]) {
      expect(repairStep.env?.[key]).toBe('');
    }
  });
});
