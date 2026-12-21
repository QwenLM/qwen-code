/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const triageWorkflow = parse(
  readFileSync('.github/workflows/qwen-triage.yml', 'utf8'),
);
const preflightWorkflow = parse(
  readFileSync('.github/workflows/qwen-verify-preflight.yml', 'utf8'),
);

describe('qwen-triage verify token isolation (Batch 2)', () => {
  it('keeps verify strictly read-only and free of write PATs', () => {
    const verifyJob = triageWorkflow.jobs.verify;
    expect(verifyJob).toBeDefined();
    expect(verifyJob.permissions).toEqual({
      contents: 'read',
    });
    expect(verifyJob.needs).toContain('verify-preflight');

    const jobText = JSON.stringify(verifyJob);
    expect(jobText).not.toContain('CI_BOT_PAT');
    expect(jobText).not.toContain('QWEN_CODE_BOT_TOKEN');

    const restoreStep = verifyJob.steps.find(
      (step) => step.name === 'Restore verify preflight outputs',
    );
    expect(restoreStep).toBeDefined();
    expect(restoreStep.id).toBe('pr');
    expect(restoreStep.env?.GH_TOKEN).toBeUndefined();
    expect(restoreStep.env?.GITHUB_TOKEN).toBeUndefined();
  });

  it('isolates pre-flight PAT reads and status registration on ephemeral ubuntu-latest without PR checkout', () => {
    const caller = triageWorkflow.jobs['verify-preflight'];
    expect(caller).toBeDefined();
    expect(caller.uses).toBe('./.github/workflows/qwen-verify-preflight.yml');
    expect(caller.permissions).toEqual({
      contents: 'read',
      'pull-requests': 'read',
    });
    expect(caller.secrets?.CI_BOT_PAT).toBe('${{ secrets.CI_BOT_PAT }}');

    const preflightJob = preflightWorkflow.jobs.preflight;
    expect(preflightJob).toBeDefined();
    expect(preflightJob['runs-on']).toBe('ubuntu-latest');
    expect(preflightJob.permissions).toEqual({
      contents: 'read',
      'pull-requests': 'read',
    });

    const preflightText = JSON.stringify(preflightJob);
    expect(preflightText).not.toContain('actions/checkout');

    const resolveStep = preflightJob.steps.find(
      (step) => step.name === 'Resolve PR and snapshot metadata',
    );
    expect(resolveStep).toBeDefined();
    expect(resolveStep.env?.GH_TOKEN).toBe('${{ secrets.CI_BOT_PAT }}');

    const uploadStep = preflightJob.steps.find(
      (step) => step.name === 'Upload verify context',
    );
    expect(uploadStep).toBeDefined();
    expect(uploadStep.if).toBe("steps.pr.outputs.decision == 'run'");
  });

  it('names the verify-context artifact on the producer attempt so a retry can find it', () => {
    // Re-running failed jobs keeps a successful verify-preflight's outputs but
    // bumps github.run_attempt, so a consumer that rebuilt the name from its own
    // attempt asked for an artifact that was never uploaded.
    const preflightJob = preflightWorkflow.jobs.preflight;
    const resolveStep = preflightJob.steps.find(
      (step) => step.name === 'Resolve PR and snapshot metadata',
    );
    const uploadStep = preflightJob.steps.find(
      (step) => step.name === 'Upload verify context',
    );
    const downloadStep = triageWorkflow.jobs.verify.steps.find(
      (step) => step.name === 'Download verify context',
    );
    expect(downloadStep).toBeDefined();

    // One composition point, in the producer's own shell, where the attempt is
    // the one the upload actually runs under.
    const emits = resolveStep.run
      .split('\n')
      .filter((line) => line.includes('context_artifact='));
    expect(emits).toHaveLength(1);
    expect(emits[0]).toContain(
      'context_artifact=verify-context-${PR_NUMBER}-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT:-1}',
    );

    // The name travels through outputs unchanged, producer to consumer.
    expect(uploadStep.with.name).toBe(
      '${{ steps.pr.outputs.context_artifact }}',
    );
    expect(preflightJob.outputs.context_artifact).toBe(
      '${{ steps.pr.outputs.context_artifact }}',
    );
    expect(
      preflightWorkflow.on.workflow_call.outputs.context_artifact.value,
    ).toBe('${{ jobs.preflight.outputs.context_artifact }}');
    expect(downloadStep.with.name).toBe(
      '${{ needs.verify-preflight.outputs.context_artifact }}',
    );
  });

  it('threads preflight and verify outcomes into publish-verify', () => {
    const publish = triageWorkflow.jobs['publish-verify'];
    expect(publish).toBeDefined();
    expect(publish.needs).toEqual(['verify-preflight', 'verify']);
    expect(publish.if).toBe(
      "always() && needs.verify-preflight.result != 'skipped'",
    );

    const postStep = publish.steps.find(
      (step) => step.name === 'Post verification report comment',
    );
    expect(postStep).toBeDefined();
    expect(postStep.env?.VERIFY_RESULT).toBe(
      "${{ needs.verify.result != 'skipped' && needs.verify.result || needs.verify-preflight.result }}",
    );
    expect(postStep.env?.VERDICT).toBe(
      '${{ needs.verify.outputs.verdict || needs.verify-preflight.outputs.verdict }}',
    );
    expect(postStep.env?.VERIFY_JOB_HEAD_OID).toBe(
      '${{ needs.verify.outputs.head_oid || needs.verify-preflight.outputs.head_oid }}',
    );
  });
});
