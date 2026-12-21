/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

  it('holds the per-PR verify queue while re-authorizing, so a queued round is authorized when it executes', () => {
    // Reading a collaborator's permission is not a read-only call, so the
    // re-check cannot follow the executor into the PAT-free job; the queue has
    // to move to the re-check instead. docs/design/2026-11-29-verify-pr-on-push.md
    // (Execution-time re-authorization).
    const preflightJob = preflightWorkflow.jobs.preflight;
    expect(preflightJob.concurrency).toEqual({
      group: '${{ inputs.verify_group }}',
      'cancel-in-progress': false,
    });
    expect(
      preflightWorkflow.on.workflow_call.inputs.verify_group,
    ).toMatchObject({ required: true, type: 'string' });

    // Both sides must name the SAME group. Two jobs queueing separately is
    // indistinguishable from no queue at all here, and the executor would go
    // back to starting on a decision taken before the wait.
    const caller = triageWorkflow.jobs['verify-preflight'];
    const verifyJob = triageWorkflow.jobs.verify;
    const norm = (s) => s.replace(/\s+/g, ' ').trim();
    const runnableGroup = (s) =>
      norm(s).match(/format\('\{0\}-verify-\{1\}', [^)]*\)/)?.[0];
    expect(runnableGroup(caller.with.verify_group)).toBeTruthy();
    expect(runnableGroup(caller.with.verify_group)).toBe(
      runnableGroup(verifyJob.concurrency.group),
    );
  });

  it('refuses to execute PR code on a pre-flight authorization from an earlier attempt', () => {
    const preflightJob = preflightWorkflow.jobs.preflight;
    const resolveStep = preflightJob.steps.find(
      (step) => step.name === 'Resolve PR and snapshot metadata',
    );
    const restoreStep = triageWorkflow.jobs.verify.steps.find(
      (step) => step.name === 'Restore verify preflight outputs',
    );

    // Pin the whole chain, not just the refusal: an unwired producer output is
    // a dead switch that reads as covered.
    expect(resolveStep.run).toContain(
      'echo "authorized_attempt=${GITHUB_RUN_ATTEMPT:-1}" >> "$GITHUB_OUTPUT"',
    );
    expect(preflightJob.outputs.authorized_attempt).toBe(
      '${{ steps.pr.outputs.authorized_attempt }}',
    );
    expect(
      preflightWorkflow.on.workflow_call.outputs.authorized_attempt.value,
    ).toBe('${{ jobs.preflight.outputs.authorized_attempt }}');
    expect(restoreStep.env.AUTHORIZED_ATTEMPT).toBe(
      '${{ needs.verify-preflight.outputs.authorized_attempt }}',
    );
    expect(restoreStep.env.RUN_ATTEMPT).toBe('${{ github.run_attempt }}');

    // Drive the real step script: re-running only failed jobs keeps the
    // pre-flight's outputs and its artifact while bumping the attempt, so the
    // executor reaches this step with a decision nobody re-checked.
    const restore = (authorizedAttempt, runAttempt) => {
      const dir = mkdtempSync(join(tmpdir(), 'verify-restore-'));
      mkdirSync(join(dir, 'verify-context'), { recursive: true });
      writeFileSync(
        join(dir, 'verify-context', 'pr.json'),
        '{"number":7999}\n',
      );
      const outputs = join(dir, 'step-outputs');
      writeFileSync(outputs, '');
      const res = spawnSync('bash', ['-c', restoreStep.run], {
        encoding: 'utf8',
        env: {
          ...process.env,
          RUNNER_TEMP: dir,
          GITHUB_OUTPUT: outputs,
          PR_NUMBER: '7999',
          HEAD_OID: 'a'.repeat(40),
          DECISION: 'run',
          EFFECTIVE_TRUST: 'trusted',
          JAVA_FLAG: '',
          WEB_SHELL_FLAG: '',
          HISTORY_SINCE: '',
          AUTHORIZED_ATTEMPT: authorizedAttempt,
          RUN_ATTEMPT: runAttempt,
        },
      });
      return {
        status: res.status,
        log: `${res.stdout}${res.stderr}`,
        outputs: readFileSync(outputs, 'utf8'),
      };
    };

    const rerun = restore('1', '2');
    expect(rerun.status).toBe(1);
    expect(rerun.log).toContain(
      're-run every job so the authorization is re-checked',
    );
    // No verdict either: a stale authorization is an operator condition, so it
    // must route to the infrastructure notice rather than read as a PR outcome.
    expect(rerun.outputs).not.toContain('decision=run');

    const fresh = restore('2', '2');
    expect(fresh.status).toBe(0);
    expect(fresh.outputs).toContain('decision=run');
    expect(fresh.outputs).toContain('pr_number=7999');
  });
});
