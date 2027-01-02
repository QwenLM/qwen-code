/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  ALLOWED_COMMENT_MARKERS,
  publishPlan,
  validatePlan,
} from '../../.github/scripts/ci/issue-followup-publish.mjs';

const workflowText = readFileSync(
  '.github/workflows/qwen-issue-followup-bot.yml',
  'utf8',
);
const workflow = parse(workflowText);

describe('qwen-issue-followup-bot workflow credential isolation (Batch 3)', () => {
  it('removes write PATs and issues:write from workflow-level and planner job', () => {
    expect(workflow.env).toBeUndefined();
    expect(workflow.permissions).toEqual({
      contents: 'read',
      issues: 'read',
    });

    const planner = workflow.jobs['follow-up-issues'];
    expect(planner).toBeDefined();
    expect(planner.permissions).toEqual({
      contents: 'read',
      issues: 'read',
    });
    const plannerText = JSON.stringify(planner);
    expect(plannerText).not.toContain('CI_BOT_PAT');
    expect(plannerText).not.toContain('QWEN_CODE_BOT_TOKEN');
    expect(plannerText).not.toContain('BOT_GITHUB_TOKEN');
    expect(plannerText).not.toContain('issue edit');
    expect(plannerText).not.toContain('issue comment');
  });

  it('stages the raw model key in a step that exits before the agent runs', () => {
    const planner = workflow.jobs['follow-up-issues'];
    const steps = planner.steps;
    const stagingIndex = steps.findIndex(
      (step) => step.name === 'Stage model credential for loopback proxy',
    );
    const agentIndex = steps.findIndex(
      (step) => step.name === 'Run Qwen issue follow-up',
    );
    expect(stagingIndex).toBeGreaterThanOrEqual(0);
    expect(agentIndex).toBeGreaterThan(stagingIndex);

    const stagingStep = steps[stagingIndex];
    expect(stagingStep.env?.UPSTREAM_OPENAI_API_KEY).toBe(
      '${{ secrets.OPENAI_API_KEY }}',
    );
    expect(stagingStep.env?.UPSTREAM_OPENAI_BASE_URL).toBe(
      '${{ secrets.OPENAI_BASE_URL }}',
    );

    // The agent step must carry no raw credential at all: `unset` cannot
    // retract the exec-time block. Keep staging separate from the container.
    const agentStep = steps[agentIndex];
    expect(JSON.stringify(agentStep)).not.toContain('secrets.OPENAI_API_KEY');
    expect(JSON.stringify(agentStep)).not.toContain('secrets.OPENAI_BASE_URL');
    expect(agentStep.env?.UPSTREAM_OPENAI_API_KEY).toBeUndefined();

    // The always() sweep must not take its `rm -rf` operand from GITHUB_ENV:
    // the agent step can append to it, which would make the operand
    // agent-controlled.
    const cleanupStep = steps.find(
      (step) => step.name === 'Discard staged model credential',
    );
    expect(cleanupStep?.if).toBe('always()');
    expect(cleanupStep.run).not.toContain('PROXY_STATE_DIR');
    expect(cleanupStep.run).toContain('RUNNER_TEMP');
  });

  it('routes planner model traffic behind loopback review-openai-proxy.cjs', () => {
    const planner = workflow.jobs['follow-up-issues'];
    const runStep = planner.steps.find(
      (step) => step.name === 'Run Qwen issue follow-up',
    );
    expect(runStep).toBeDefined();
    expect(runStep.env?.GH_TOKEN).toBe('${{ secrets.GITHUB_TOKEN }}');
    expect(runStep.env?.GITHUB_TOKEN).toBe('${{ secrets.GITHUB_TOKEN }}');
    expect(runStep.env?.OPENAI_API_KEY).toBeUndefined();
    expect(runStep.env?.OPENAI_BASE_URL).toBeUndefined();

    const script = runStep.run;
    expect(planner['runs-on']).toBe('ubuntu-latest');
    expect(script).toContain(
      'docker run --rm --init --user node --cap-drop ALL',
    );
    expect(script).toContain('--security-opt no-new-privileges --read-only');
    expect(script).toContain('--workdir /work');
    expect(script).toContain('-v "${out_dir}:/work:rw"');
    expect(script).toContain('-L "${PLAN_FILE}"');
    expect(script).not.toContain('--privileged');
    expect(script).not.toContain('docker.sock');
    const upload = planner.steps.find(
      (step) => step.name === 'Upload follow-up plan',
    );
    expect(upload.if).toBeUndefined();
    expect(upload.with.path).toBe(runStep.env.PLAN_FILE);
    expect(upload.with['if-no-files-found']).toBe('error');
    expect(script).toContain('review-openai-proxy.cjs');
    expect(script).toContain('rm -f -- "${proxy_key}"');
    expect(script).toContain('OPENAI_API_KEY="${proxy_token}"');
    expect(script).toContain(
      'OPENAI_BASE_URL="http://127.0.0.1:${proxy_port}"',
    );
    // The pinned CLI infers the openai auth type only when OPENAI_API_KEY,
    // OPENAI_BASE_URL and OPENAI_MODEL/QWEN_MODEL are all present; the
    // container gets no settings auth type, so the model variable must be
    // forwarded into it as well as passed via --model.
    expect(runStep.env?.OPENAI_MODEL).toBe('${{ vars.QWEN_PR_REVIEW_MODEL }}');
    expect(script).toContain('-e OPENAI_MODEL');
    expect(script).toContain('--model "${OPENAI_MODEL}"');
    expect(script.indexOf('rm -f -- "${proxy_key}"')).toBeLessThan(
      script.indexOf('qwen --approval-mode yolo'),
    );
  });

  it('pins the dual-engine 1.x canary CLI and forwards QWEN_ENGINE into the container', () => {
    const engineInput = workflow.on?.workflow_dispatch?.inputs?.engine;
    expect(engineInput?.type).toBe('choice');
    expect(engineInput?.default).toBe('default');
    expect(engineInput?.options).toEqual(['default', 'next', 'legacy']);

    const planner = workflow.jobs['follow-up-issues'];
    const runtimeStep = planner.steps.find((step) => step.id === 'runtime');
    expect(runtimeStep?.env?.REPO_ENGINE).toBe(
      "${{ vars.QWEN_ISSUE_FOLLOWUP_ENGINE || 'next' }}",
    );
    expect(runtimeStep?.run).toContain(
      'echo "qwen_engine=${qwen_engine}" >> "${GITHUB_OUTPUT}"',
    );

    const installStep = planner.steps.find(
      (step) => step.id === 'install_qwen',
    );
    expect(String(installStep?.env?.QWEN_CLI_VERSION)).toMatch(
      /^\$\{\{\s*vars\.QWEN_NEXT_CLI_VERSION\s*\|\|\s*'1\.\d+\.\d+-(?:beta|next|rc)\.\d+'\s*\}\}$/,
    );
    expect(installStep?.run).toContain(
      '^1\\.[0-9]+\\.[0-9]+-(beta|next|rc)\\.[0-9]+$',
    );

    const runStep = planner.steps.find(
      (step) => step.name === 'Run Qwen issue follow-up',
    );
    expect(runStep?.env?.QWEN_ENGINE).toBe(
      '${{ steps.runtime.outputs.qwen_engine }}',
    );
    expect(runStep?.run).toContain('-e QWEN_ENGINE');
    expect(JSON.parse(runStep?.env?.SETTINGS_JSON ?? '{}').tools?.core).toEqual(
      ['Write', 'Bash'],
    );
  });

  it('reports the planner exit and category without printing untrusted output', () => {
    const script = workflow.jobs['follow-up-issues'].steps.find(
      (step) => step.name === 'Run Qwen issue follow-up',
    ).run;
    const dir = mkdtempSync(join(tmpdir(), 'followup-log-'));
    try {
      const result = spawnSync(
        'bash',
        [
          '-c',
          `set -eo pipefail
           docker() { echo '::warning::private text' >&2; echo 'No auth type is selected'; return 1; }
           ${script.slice(script.indexOf('planner_log='), script.indexOf('if [[ ! -f "${PLAN_FILE}"'))}`,
        ],
        { encoding: 'utf8', env: { PATH: process.env.PATH, proxy_state: dir } },
      );
      expect(result.status).toBe(1);
      expect(result.stdout).toContain(
        'CLI authentication configuration missing (exit 1)',
      );
      expect(result.stdout + result.stderr).not.toContain('private text');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('publishes validated actions in a dedicated LLM-free publisher job', () => {
    const publisher = workflow.jobs['publish-followup'];
    expect(publisher).toBeDefined();
    expect(publisher.needs).toBe('follow-up-issues');
    expect(publisher['runs-on']).toBe('ubuntu-latest');
    expect(publisher.permissions).toEqual({ contents: 'read', issues: 'read' });

    const publisherText = JSON.stringify(publisher);
    expect(publisherText).not.toContain('OPENAI_API_KEY');
    expect(publisherText).not.toContain('OPENAI_BASE_URL');
    expect(publisherText).not.toContain('qwen-code-action');

    const publishStep = publisher.steps.find(
      (step) => step.name === 'Validate and publish follow-up actions',
    );
    expect(publishStep).toBeDefined();
    expect(publishStep.env?.GH_TOKEN).toBe(
      "${{ needs.follow-up-issues.outputs.dry_run != 'false' && github.token || secrets.QWEN_CODE_BOT_TOKEN || secrets.CI_BOT_PAT }}",
    );
    expect(publishStep.run).toContain(
      'node .github/scripts/ci/issue-followup-publish.mjs',
    );
  });
});

describe('issue-followup-publish fail-closed validation', () => {
  const labels = new Set([
    'type/bug',
    'category/cli',
    'status/need-information',
  ]);

  it('rejects operational labels and comments outside the follow-up contract', () => {
    for (const action of [
      { addLabels: ['autofix/approved'] },
      { comment: '<!-- qwen-issue-bot:related -->' },
      { comment: '<!-- qwen-issue-bot:related -->\n@team' },
      { comment: '<!-- qwen-issue-bot:related -->\n<!-- extra -->' },
    ]) {
      expect(() =>
        validatePlan(
          { actions: [{ issueNumber: 42, ...action }] },
          { availableLabels: ['autofix/approved'] },
        ),
      ).toThrow(/outside follow-up scope|separate comment body/);
    }
  });

  it('accepts valid marker-prefixed comments and known labels', () => {
    for (const marker of ALLOWED_COMMENT_MARKERS) {
      const validated = validatePlan(
        {
          actions: [
            {
              issueNumber: 42,
              addLabels: ['type/bug'],
              comment: `${marker}\n\nPlease share reproduction steps.`,
            },
          ],
        },
        { scheduledLimit: 10, availableLabels: labels },
      );
      expect(validated).toHaveLength(1);
      expect(validated[0].issueNumber).toBe(42);
    }
  });

  it('rejects unknown labels, missing markers, secret leaks, and scope violations', () => {
    expect(() =>
      validatePlan(
        {
          actions: [{ issueNumber: 1, addLabels: ['nonexistent/label'] }],
        },
        { availableLabels: labels },
      ),
    ).toThrow(/unknown repository label/);

    expect(() =>
      validatePlan(
        {
          actions: [
            { issueNumber: 1, comment: 'Missing hidden marker prefix' },
          ],
        },
        { availableLabels: labels },
      ),
    ).toThrow(/allowed qwen-issue-bot marker/);

    expect(() =>
      validatePlan(
        {
          actions: [
            {
              issueNumber: 1,
              comment:
                '<!-- qwen-issue-bot:related -->\n\nLeaked ghp_1234567890secret',
            },
          ],
        },
        {
          availableLabels: labels,
          forbiddenSecrets: ['ghp_1234567890secret'],
        },
      ),
    ).toThrow(/forbidden secret/);

    expect(() =>
      validatePlan(
        {
          actions: [{ issueNumber: 99, addLabels: ['type/bug'] }],
        },
        { targetIssueNumber: 42, availableLabels: labels },
      ),
    ).toThrow(/does not match dispatched issue #42/);

    expect(() =>
      validatePlan(
        {
          actions: [
            { issueNumber: 1, addLabels: ['type/bug'] },
            { issueNumber: 2, addLabels: ['type/bug'] },
          ],
        },
        { scheduledLimit: 1, availableLabels: labels },
      ),
    ).toThrow(/exceeding scheduledLimit 1/);
  });

  it('enforces dryRun, closed-issue skips, and marker idempotency via gh argv', () => {
    const calls = [];
    const mockRunGh = (args) => {
      calls.push(args);
      if (args[0] === 'label' && args[1] === 'list') {
        return JSON.stringify([
          { name: 'type/bug' },
          { name: 'status/need-information' },
        ]);
      }
      if (args[0] === 'issue' && args[1] === 'view') {
        const num = Number(args[2]);
        if (num === 10) {
          return JSON.stringify({ state: 'CLOSED', labels: [], comments: [] });
        }
        if (num === 11) {
          return JSON.stringify({
            state: 'OPEN',
            labels: [{ name: 'type/bug' }],
            comments: [{ body: '<!-- qwen-issue-bot:related -->\nold' }],
          });
        }
        return JSON.stringify({ state: 'OPEN', labels: [], comments: [] });
      }
      return '';
    };

    const plan = {
      actions: [
        {
          issueNumber: 10,
          addLabels: ['type/bug'],
          comment: '<!-- qwen-issue-bot:invalid -->\nclosed',
        },
        {
          issueNumber: 11,
          addLabels: ['type/bug'],
          comment: '<!-- qwen-issue-bot:related -->\ndup',
        },
        {
          issueNumber: 12,
          addLabels: ['type/bug'],
          comment: '<!-- qwen-issue-bot:related -->\nSee #1.',
        },
      ],
    };

    const dryResult = publishPlan(plan, {
      repo: 'QwenLM/qwen-code',
      dryRun: true,
      runGh: mockRunGh,
    });
    expect(dryResult.results[0]).toMatchObject({
      issueNumber: 10,
      skipped: true,
    });
    expect(dryResult.results[1]).toMatchObject({
      issueNumber: 11,
      skipped: true,
    });
    expect(dryResult.results[2]).toMatchObject({
      issueNumber: 12,
      skipped: false,
      dryRun: true,
      addedLabels: ['type/bug'],
      commented: true,
    });
    expect(
      calls.filter((c) => c[1] === 'edit' || c[1] === 'comment'),
    ).toHaveLength(0);

    calls.length = 0;
    const liveResult = publishPlan(plan, {
      repo: 'QwenLM/qwen-code',
      dryRun: false,
      runGh: mockRunGh,
    });
    expect(liveResult.results[2]).toMatchObject({
      issueNumber: 12,
      skipped: false,
      dryRun: false,
    });
    expect(calls.filter((c) => c[1] === 'edit' || c[1] === 'comment')).toEqual([
      [
        'issue',
        'edit',
        '12',
        '--repo',
        'QwenLM/qwen-code',
        '--add-label',
        'type/bug',
      ],
      [
        'issue',
        'comment',
        '12',
        '--repo',
        'QwenLM/qwen-code',
        '--body',
        '<!-- qwen-issue-bot:related -->\nSee #1.',
      ],
    ]);
  });

  it('drops assigned and already-marked issues entirely, labels included', () => {
    const calls = [];
    const mockRunGh = (args) => {
      calls.push(args);
      if (args[0] === 'label' && args[1] === 'list') {
        return JSON.stringify([{ name: 'type/bug' }, { name: 'category/cli' }]);
      }
      if (args[0] === 'issue' && args[1] === 'view') {
        const num = Number(args[2]);
        if (num === 20) {
          return JSON.stringify({
            state: 'OPEN',
            assignees: [{ login: 'maintainer' }],
            labels: [],
            comments: [],
          });
        }
        if (num === 21) {
          // A label this issue does NOT have yet: an earlier revision
          // suppressed only the comment here and still applied the label.
          return JSON.stringify({
            state: 'OPEN',
            assignees: [],
            labels: [],
            comments: [{ body: '<!-- qwen-maintain:pr-intake -->\nhandled' }],
          });
        }
        return JSON.stringify({
          state: 'OPEN',
          assignees: [],
          labels: [],
          comments: [],
        });
      }
      return '';
    };

    const plan = {
      actions: [
        {
          issueNumber: 20,
          addLabels: ['type/bug'],
          comment: '<!-- qwen-issue-bot:related -->\nassigned',
        },
        {
          issueNumber: 21,
          addLabels: ['category/cli'],
          comment: '<!-- qwen-issue-bot:related -->\nmarked',
        },
        {
          issueNumber: 22,
          addLabels: ['type/bug'],
          comment: '<!-- qwen-issue-bot:related -->\nSee #1.',
        },
      ],
    };

    const result = publishPlan(plan, {
      repo: 'QwenLM/qwen-code',
      dryRun: false,
      runGh: mockRunGh,
    });
    expect(result.results[0]).toMatchObject({
      issueNumber: 20,
      skipped: true,
      reason: 'issue has assignees',
    });
    expect(result.results[1]).toMatchObject({
      issueNumber: 21,
      skipped: true,
      reason: 'already bot-marked',
    });
    expect(result.results[2]).toMatchObject({
      issueNumber: 22,
      skipped: false,
    });
    expect(calls.filter((c) => c[1] === 'edit' || c[1] === 'comment')).toEqual([
      [
        'issue',
        'edit',
        '22',
        '--repo',
        'QwenLM/qwen-code',
        '--add-label',
        'type/bug',
      ],
      [
        'issue',
        'comment',
        '22',
        '--repo',
        'QwenLM/qwen-code',
        '--body',
        '<!-- qwen-issue-bot:related -->\nSee #1.',
      ],
    ]);

    // A maintainer dispatch naming the marked issue keeps the label action but
    // still refuses a duplicate comment.
    calls.length = 0;
    const dispatched = publishPlan(
      {
        actions: [
          {
            issueNumber: 21,
            addLabels: ['category/cli'],
            comment: '<!-- qwen-issue-bot:related -->\nmarked',
          },
        ],
      },
      {
        repo: 'QwenLM/qwen-code',
        dryRun: true,
        targetIssueNumber: 21,
        runGh: mockRunGh,
      },
    );
    expect(dispatched.results[0]).toMatchObject({
      issueNumber: 21,
      skipped: false,
      addedLabels: ['category/cli'],
      commented: false,
    });
    expect(
      calls.filter((c) => c[1] === 'edit' || c[1] === 'comment'),
    ).toHaveLength(0);
  });
});
