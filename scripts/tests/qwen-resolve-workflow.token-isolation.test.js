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
    path.join(repoRoot, '.github/workflows/qwen-code-pr-review.yml'),
    'utf8',
  ),
);

describe('qwen-code-pr-review.yml resolve-pr credential isolation', () => {
  const authorizeJob = workflow.jobs['authorize'];
  const resolveJob = workflow.jobs['resolve-pr'];
  const publishJob = workflow.jobs['publish-resolution'];

  it('removes CI_BOT_PAT and all GitHub write tokens from resolve-pr', () => {
    expect(JSON.stringify(resolveJob)).not.toContain('CI_BOT_PAT');
    expect(JSON.stringify(resolveJob)).not.toContain('CI_DEV_BOT_PAT');
    expect(resolveJob.permissions).toEqual({
      contents: 'read',
      'pull-requests': 'read',
    });

    const prepareStep = resolveJob.steps.find(
      (s) => s.name === 'Prepare pull request branch',
    );
    expect(prepareStep?.env?.GH_TOKEN).toBe('${{ secrets.GITHUB_TOKEN }}');
    expect(
      resolveJob.steps.some((s) => s.name === 'Acknowledge resolve request'),
    ).toBe(false);
    expect(
      resolveJob.steps.some((s) => s.name === 'Report skipped request'),
    ).toBe(false);
  });

  it('acknowledges /resolve comments in the checkout-free authorize job with gh config hardening', () => {
    const authStep = authorizeJob.steps.find(
      (s) => s.id === 'principal_permission',
    );
    expect(authStep).toBeDefined();
    expect(authStep.uses).toBeUndefined();
    expect(authStep.env?.GH_TOKEN).toBe('${{ secrets.CI_BOT_PAT }}');
    expect(authStep.env?.COMMENT_ID).toBe('${{ github.event.comment.id }}');
    expect(String(authStep.env?.RESOLVE_ACK_ELIGIBLE)).toContain(
      "github.event_name == 'issue_comment'",
    );
    expect(String(authStep.env?.RESOLVE_ACK_ELIGIBLE)).toContain(
      '@qwen-code /resolve',
    );
    expect(authStep.run).toContain('export GH_HOST=github.com');
    expect(authStep.run).toContain('GH_CONFIG_DIR="$(mktemp -d');
    expect(authStep.run).toContain('RESOLVE_ACK_ELIGIBLE');
    expect(authStep.run).toContain(
      'repos/${GITHUB_REPOSITORY}/issues/comments/${COMMENT_ID}/reactions',
    );
    expect(authStep.run).not.toContain('${{');
  });

  it('routes skip/unsupported/failed /resolve comments through publish-resolution', () => {
    expect(resolveJob.outputs?.skip_reason).toBe(
      '${{ steps.prepare.outputs.skip_reason }}',
    );
    const skipStep = publishJob.steps.find(
      (s) => s.name === 'Report skipped request',
    );
    expect(skipStep).toBeDefined();
    expect(skipStep.env?.GH_TOKEN).toBe('${{ secrets.CI_BOT_PAT }}');
    expect(skipStep.env?.SKIP_REASON).toBe(
      '${{ needs.resolve-pr.outputs.skip_reason }}',
    );
    expect(String(skipStep.if)).toContain('always()');
    expect(String(skipStep.if)).toContain(
      "needs.resolve-pr.outputs.decision == 'skip'",
    );
    expect(String(skipStep.if)).toContain(
      "needs.resolve-pr.outputs.decision == 'unsupported'",
    );
    expect(String(skipStep.if)).toContain(
      "needs.resolve-pr.outputs.decision == 'failed'",
    );
    expect(skipStep.run).toContain('mkdir -p "${WORKDIR}"');

    for (const runOnlyName of [
      'Checkout base branch',
      'Download run artifacts',
      'Resolution check',
      'Report result',
      'Upload pushed tree',
    ]) {
      const s = publishJob.steps.find((step) => step.name === runOnlyName);
      expect(
        s,
        `${runOnlyName} must exist in publish-resolution`,
      ).toBeDefined();
      expect(String(s.if)).toContain(
        "needs.resolve-pr.outputs.decision == 'run'",
      );
    }
  });

  it('stages trusted proxy script before PR checkout and isolates REVIEW_OPENAI_API_KEY behind a root-owned loopback proxy', () => {
    const steps = resolveJob.steps;
    const checkoutIdx = steps.findIndex(
      (s) => s.name === 'Checkout base branch',
    );
    const stageScriptIdx = steps.findIndex(
      (s) => s.name === 'Stage trusted loopback proxy script',
    );
    const prepareIdx = steps.findIndex(
      (s) => s.name === 'Prepare pull request branch',
    );
    const stageCredIdx = steps.findIndex(
      (s) => s.name === 'Stage model credential for loopback proxy',
    );
    const agentIdx = steps.findIndex((s) => s.id === 'resolve_conflicts');
    const discardIdx = steps.findIndex(
      (s) => s.name === 'Discard staged model credential',
    );

    expect(checkoutIdx).toBeGreaterThan(-1);
    expect(stageScriptIdx).toBeGreaterThan(checkoutIdx);
    expect(stageScriptIdx).toBeLessThan(prepareIdx);
    expect(stageCredIdx).toBeGreaterThan(prepareIdx);
    expect(stageCredIdx).toBeLessThan(agentIdx);
    expect(discardIdx).toBeGreaterThan(agentIdx);

    const stageScriptStep = steps[stageScriptIdx];
    expect(stageScriptStep.run).toContain(
      '.github/scripts/ci/review-openai-proxy.cjs',
    );
    expect(stageScriptStep.run).toContain('chmod 0700');
    expect(stageScriptStep.run).toContain('-m 0600 -o root -g root');

    const stageCredStep = steps[stageCredIdx];
    expect(stageCredStep.if).toBe("steps.prepare.outputs.decision == 'run'");
    expect(stageCredStep.env?.UPSTREAM_OPENAI_API_KEY).toBe(
      '${{ secrets.REVIEW_OPENAI_API_KEY }}',
    );
    expect(stageCredStep.env?.UPSTREAM_OPENAI_BASE_URL).toBe(
      '${{ secrets.REVIEW_OPENAI_BASE_URL }}',
    );
    expect(stageCredStep.run).toContain('sudo -n chmod 0700');
    expect(stageCredStep.run).toContain('sudo -n chmod 0600');

    const agentStep = steps[agentIdx];
    expect(JSON.stringify(agentStep.env ?? {})).not.toContain('secrets.');
    expect(agentStep.env?.OPENAI_API_KEY).toBeUndefined();
    expect(agentStep.env?.OPENAI_BASE_URL).toBeUndefined();
    expect(agentStep.run).toContain('useradd --system --create-home');
    expect(agentStep.run).toContain('resolve-agent must not have sudo');
    expect(agentStep.run).toContain('NODE_USE_ENV_PROXY=1');
    expect(agentStep.run).toContain('http://127.0.0.1:${proxy_port}/__health');
    expect(agentStep.run).toContain('sudo -n rm -f -- "${proxy_key}"');
    expect(agentStep.run).toContain(
      'sudo -n /usr/sbin/runuser -u resolve-agent -- env -i',
    );
    expect(agentStep.run).toContain('OPENAI_API_KEY="$proxy_token"');
    expect(agentStep.run).toContain(
      'OPENAI_BASE_URL="http://127.0.0.1:${proxy_port}"',
    );
    expect(agentStep.run).toContain(
      '> "${agent_log_dir}/agent.stream-json.log" 2> "${agent_log_dir}/agent.stderr.log"',
    );
    expect(agentStep.run).not.toContain('> "${WORKDIR}/agent.stream-json.log"');
    expect(agentStep.run).toContain(
      'cp -f "${agent_log_dir}/agent.stream-json.log" "${WORKDIR}/agent.stream-json.log"',
    );
    expect(agentStep.run).toContain(
      'sudo -n chmod -R u+rwX "$GITHUB_WORKSPACE" "${WORKDIR}"',
    );

    const discardStep = steps[discardIdx];
    expect(discardStep.if).toBe('always()');
    expect(discardStep.run).toContain('qwen-resolve-proxy.');
    expect(discardStep.run).toContain('qwen-resolve-proxy-script.');
  });

  it('scopes resolve-agent ancestor traversal to its UID and revokes it in cleanup', () => {
    const agentStep = resolveJob.steps.find(
      (s) => s.id === 'resolve_conflicts',
    );
    const run = agentStep.run;
    const cleanupStart = run.indexOf('cleanup() {');
    const trapIdx = run.indexOf('trap cleanup EXIT');
    expect(cleanupStart).toBeGreaterThan(-1);
    expect(trapIdx).toBeGreaterThan(cleanupStart);
    const cleanup = run.slice(cleanupStart, trapIdx);

    expect(run).toContain('setfacl -m u:resolve-agent:x');
    expect(run).toContain('acl_ancestors+=("$ancestor")');
    expect(cleanup).toContain('setfacl -x u:resolve-agent');
    expect(cleanup).toContain('"${acl_ancestors[@]}"');
    expect(
      run,
      'ancestor traversal must stay UID-scoped (ACL), not a world mode bit',
    ).not.toContain('chmod o+x');
  });
});
