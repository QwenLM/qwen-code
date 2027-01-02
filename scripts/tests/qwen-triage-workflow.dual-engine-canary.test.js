/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Dual-engine 1.x canary guards for qwen-triage.yml: the pinned prerelease
// install and QWEN_ENGINE forwarding. Split from
// .github/scripts/qwen-triage-workflow.test.mjs to keep that suite under the
// diff-scoped test file size ratchet.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const workflow = parse(
  readFileSync(
    new URL('../../.github/workflows/qwen-triage.yml', import.meta.url),
    'utf8',
  ),
);
const triageJob = workflow.jobs.triage;
const triageStep = triageJob.steps.find((step) => step.id === 'triage');
const verifyJob = workflow.jobs.verify;
const verifyRunStep = verifyJob.steps.find((step) => step.id === 'run');

describe('qwen-triage dual-engine 1.x canary', () => {
  it('pins the dual-engine 1.x canary CLI and forwards QWEN_ENGINE through env -i', () => {
    const ensureStep = triageJob.steps.find(
      (step) => step.id === 'ensure_qwen',
    );
    expect(ensureStep, 'triage job must keep ensure_qwen step').toBeDefined();
    expect(
      String(ensureStep.env?.QWEN_CLI_VERSION),
      'triage canary must resolve an exact 1.x prerelease version via vars.QWEN_NEXT_CLI_VERSION with a pinned fallback',
    ).toMatch(
      /^\$\{\{\s*vars\.QWEN_NEXT_CLI_VERSION\s*\|\|\s*'1\.\d+\.\d+-(?:beta|next|rc)\.\d+'\s*\}\}$/,
    );
    expect(
      ensureStep.run.includes('^1\\.[0-9]+\\.[0-9]+-(beta|next|rc)\\.[0-9]+$'),
      'triage install step must enforce an exact 1.x prerelease version',
    ).toBe(true);
    expect(ensureStep.env?.REPO_ENGINE).toBe(
      "${{ vars.QWEN_TRIAGE_ENGINE || 'next' }}",
    );
    expect(
      ensureStep.run.includes('npm install --prefix') &&
        ensureStep.run.includes('"@qwen-code/qwen-code@${QWEN_CLI_VERSION}"'),
      'triage CLI install must be job-local and pinned to QWEN_CLI_VERSION',
    ).toBe(true);
    expect(triageStep.env?.QWEN_ENGINE).toBe(
      '${{ steps.ensure_qwen.outputs.qwen_engine }}',
    );
    expect(
      triageStep.run.includes('"QWEN_ENGINE=${QWEN_ENGINE:-next}"'),
      'triage env -i list must forward QWEN_ENGINE into the agent process',
    ).toBe(true);
  });

  it('pins the dual-engine 1.x canary CLI for verify and forwards QWEN_ENGINE through env -i', () => {
    const installStep = verifyJob.steps.find(
      (step) => step.id === 'install_tools',
    );
    expect(
      installStep,
      'verify job must keep install_tools step',
    ).toBeDefined();
    expect(
      String(installStep.env?.QWEN_CLI_VERSION),
      'verify canary must resolve an exact 1.x prerelease version via vars.QWEN_NEXT_CLI_VERSION with a pinned fallback',
    ).toMatch(
      /^\$\{\{\s*vars\.QWEN_NEXT_CLI_VERSION\s*\|\|\s*'1\.\d+\.\d+-(?:beta|next|rc)\.\d+'\s*\}\}$/,
    );
    expect(
      installStep.run.includes('^1\\.[0-9]+\\.[0-9]+-(beta|next|rc)\\.[0-9]+$'),
      'verify install step must enforce an exact 1.x prerelease version',
    ).toBe(true);
    expect(installStep.env?.REPO_ENGINE).toBe(
      "${{ vars.QWEN_VERIFY_ENGINE || 'next' }}",
    );
    expect(
      installStep.run.includes(
        'timeout -k 30 300 npm install -g --registry=https://registry.npmjs.org "@qwen-code/qwen-code@${QWEN_CLI_VERSION}"',
      ),
      'verify CLI install must stay bounded and pinned to QWEN_CLI_VERSION',
    ).toBe(true);
    expect(
      installStep.run.includes(
        'if [[ "${qwen_engine}" != \'next\' && "${qwen_engine}" != \'legacy\' ]]; then',
      ),
      'verify install step must reject invalid QWEN_VERIFY_ENGINE values',
    ).toBe(true);
    expect(verifyRunStep.env?.QWEN_ENGINE).toBe(
      '${{ steps.install_tools.outputs.qwen_engine }}',
    );
    expect(
      verifyRunStep.run.includes('"QWEN_ENGINE=${QWEN_ENGINE:-next}"'),
      'verify env -i list must forward QWEN_ENGINE into the agent process',
    ).toBe(true);
  });
});
