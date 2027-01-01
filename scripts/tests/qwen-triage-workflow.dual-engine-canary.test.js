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

describe('qwen-triage dual-engine 1.x canary', () => {
  it('pins the dual-engine 1.x canary CLI and forwards QWEN_ENGINE through env -i', () => {
    const ensureStep = triageJob.steps.find(
      (step) => step.id === 'ensure_qwen',
    );
    expect(ensureStep, 'triage job must keep ensure_qwen step').toBeDefined();
    expect(
      String(ensureStep.env?.QWEN_CLI_VERSION),
      'triage canary must pin an exact 1.x prerelease version, not a dist-tag',
    ).toMatch(/^1\.\d+\.\d+-(?:beta|next|rc)\.\d+$/);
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
});
