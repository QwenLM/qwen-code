/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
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
    expect(repairStep.env?.WORKDIR).toBe(
      '/tmp/autofix-review-${{ matrix.target.pr }}',
    );
    expect(repairStep.env?.HOME).toBe(
      '${{ steps.stage.outputs.trusted_home }}',
    );
    expect(repairStep.env?.GITHUB_WORKSPACE).toBe('${{ github.workspace }}');
    expect(repairStep.env?.TRUSTED_PATH).toBe(
      '${{ steps.stage.outputs.trusted_path }}',
    );
    expect(repairStep.env?.TRUSTED_HTTP_PROXY).toBe(
      '${{ steps.stage.outputs.trusted_http_proxy }}',
    );
    expect(repairStep.env?.TRUSTED_HTTPS_PROXY).toBe(
      '${{ steps.stage.outputs.trusted_https_proxy }}',
    );
    expect(repairStep.env?.PR).toBe('${{ matrix.target.pr }}');
    expect(repairStep.env?.ISSUE).toBe('${{ matrix.target.issue }}');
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

    const reviewStageStep = reviewAddressJob.steps.find(
      (s) => s.id === 'stage',
    );
    expect(reviewStageStep.run).toContain(
      'echo "trusted_http_proxy=${HTTP_PROXY:-${http_proxy:-}}" >> "${GITHUB_OUTPUT}"',
    );
    expect(reviewStageStep.run).toContain(
      'echo "trusted_https_proxy=${HTTPS_PROXY:-${https_proxy:-}}" >> "${GITHUB_OUTPUT}"',
    );

    const repairLaunchTokens = [
      'LD_PRELOAD= LD_AUDIT= LD_LIBRARY_PATH=',
      '/usr/bin/env -i',
      'PATH="${RUNNER_TEMP}/qwen-bin:${TRUSTED_PATH}"',
      'HOME="${HOME}"',
      'RUNNER_TEMP="${RUNNER_TEMP}"',
      'WORKDIR="${WORKDIR}"',
      'GITHUB_WORKSPACE="${GITHUB_WORKSPACE}"',
      'GITHUB_OUTPUT="${GITHUB_OUTPUT}"',
      "CI='true'",
      'PR="${PR}"',
      'ISSUE="${ISSUE}"',
      'CONFLICT="${CONFLICT}"',
      'BASE="${BASE}"',
      'QWEN_HOME="${QWEN_HOME}"',
      'QWEN_SANDBOX_IMAGE="${QWEN_SANDBOX_IMAGE}"',
      'QWEN_TIMEOUT_MS="${QWEN_TIMEOUT_MS}"',
      'DOCKER_HOST="${DOCKER_HOST}"',
      'DOCKER_CONTEXT="${DOCKER_CONTEXT}"',
      'SETTINGS_JSON="${SETTINGS_JSON}"',
      'UPSTREAM_OPENAI_API_KEY="${UPSTREAM_OPENAI_API_KEY}"',
      'UPSTREAM_OPENAI_BASE_URL="${UPSTREAM_OPENAI_BASE_URL}"',
      'OPENAI_PROXY_MODE="${OPENAI_PROXY_MODE}"',
      'OPENAI_PROXY_SCRIPT="${OPENAI_PROXY_SCRIPT}"',
      'OPENAI_PROXY_SCRIPT_SHA256="${OPENAI_PROXY_SCRIPT_SHA256}"',
      'OPENAI_PROXY_WRAPPER_SHA256="${OPENAI_PROXY_WRAPPER_SHA256}"',
      'OPENAI_MODEL="${OPENAI_MODEL}"',
      'NO_PROXY="${NO_PROXY}"',
      'TRUSTED_HTTP_PROXY="${TRUSTED_HTTP_PROXY:-}"',
      'TRUSTED_HTTPS_PROXY="${TRUSTED_HTTPS_PROXY:-}"',
      "/bin/bash --norc -e -o pipefail -s <<'REPAIR_CLEAN_CHILD'",
    ];
    const repairLaunchPin = new RegExp(
      repairLaunchTokens
        .map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join(' \\\\\n[ \\t]*'),
    );
    expect(repairStep.run).toMatch(repairLaunchPin);
    expect(repairStep.run.trimEnd().endsWith('REPAIR_CLEAN_CHILD')).toBe(true);
    // The clean-child launch must be the first executable command in repair.run
    // so no outer-shell command word executes before env -i wipes BASH_FUNC_*.
    const firstNonCommentLine = repairStep.run
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !line.startsWith('#'));
    expect(firstNonCommentLine).toBe(
      'LD_PRELOAD= LD_AUDIT= LD_LIBRARY_PATH= \\',
    );
  });

  it('keeps qwen-autofix.md af-126 aligned with the docker-bridge proxy boundary', () => {
    const doc = readFileSync(
      path.join(repoRoot, '.github/workflows/qwen-autofix.md'),
      'utf8',
    );
    const af126 =
      doc.match(/<a id="af-126"><\/a>[\s\S]*?(?=<a id="af-127"><\/a>)/)?.[0] ??
      '';
    expect(af126).toContain('docker-bridge OpenAI proxy');
    expect(af126).toContain('ephemeral per-run proxy token');
    expect(af126).not.toContain(
      'the model key (OPENAI_API_KEY) IS\nforwarded into the docker sandbox',
    );
  });

  it('drops poisoned BASH_FUNC_* imports and untrusted proxy vars in the repair clean child', () => {
    const repairStep = reviewAddressJob.steps.find((s) => s.id === 'repair');
    const root = mkdtempSync(path.join(tmpdir(), 'autofix-repair-clean-'));
    try {
      const repoDir = path.join(root, 'repo');
      const workdir = path.join(root, 'workdir');
      const runnerTemp = path.join(root, 'runner-temp');
      const proxyDir = path.join(runnerTemp, 'autofix-openai-proxy');
      const qwenHome = path.join(runnerTemp, 'qwen-home');
      const trustedHome = path.join(root, 'home');
      const githubOutput = path.join(root, 'github-output');
      const poisonMarkerFile = path.join(root, 'poison-triggered');
      const capturedEnvFile = path.join(root, 'captured-env.txt');

      mkdirSync(repoDir, { recursive: true });
      mkdirSync(workdir, { recursive: true });
      mkdirSync(proxyDir, { recursive: true });
      mkdirSync(trustedHome, { recursive: true });
      writeFileSync(githubOutput, '');
      writeFileSync(path.join(workdir, 'feedback.md'), '# Feedback\n');
      writeFileSync(
        path.join(workdir, 'gate-rejection.md'),
        'Lint check failed\n',
      );
      execFileSync('git', ['init', '-q'], { cwd: repoDir });

      const proxyScriptPath = path.join(proxyDir, 'review-openai-proxy.cjs');
      const proxyWrapperPath = path.join(proxyDir, 'run-with-openai-proxy.sh');
      const proxyScriptBody = '// stub proxy\n';
      const proxyWrapperBody = `#!/usr/bin/env bash
set -euo pipefail
{
  printf 'ARGS=%s\\n' "$*"
  printf 'UPSTREAM_OPENAI_API_KEY=%s\\n' "\${UPSTREAM_OPENAI_API_KEY:-}"
  printf 'HTTPS_PROXY=%s\\n' "\${HTTPS_PROXY:-}"
  printf 'https_proxy=%s\\n' "\${https_proxy:-}"
  printf 'HTTP_PROXY=%s\\n' "\${HTTP_PROXY:-}"
  printf 'TRUSTED_HTTPS_PROXY=%s\\n' "\${TRUSTED_HTTPS_PROXY:-<unset>}"
  printf 'POISON_VAR=%s\\n' "\${POISON_VAR:-<unset>}"
  printf 'GITHUB_WORKSPACE=%s\\n' "\${GITHUB_WORKSPACE:-}"
  printf 'HOME=%s\\n' "\${HOME:-}"
} > "${capturedEnvFile}"
`;
      writeFileSync(proxyScriptPath, proxyScriptBody);
      writeFileSync(proxyWrapperPath, proxyWrapperBody);
      chmodSync(proxyWrapperPath, 0o755);

      const sha256 = (content) =>
        createHash('sha256').update(content).digest('hex');

      // On macOS /usr/bin/echo and /usr/bin/sha256sum do not exist; substitute
      // portable commands only on non-Linux hosts while running verbatim on Linux.
      const repairScript =
        process.platform === 'linux'
          ? repairStep.run
          : repairStep.run
              .replaceAll('/usr/bin/echo ', 'echo ')
              .replaceAll('/usr/bin/sha256sum -c -', 'shasum -a 256 -c -');

      execFileSync(
        '/bin/bash',
        ['--norc', '-eo', 'pipefail', '-c', repairScript],
        {
          cwd: repoDir,
          env: {
            PATH: process.env.PATH ?? '/usr/bin:/bin',
            BASH_ENV: '',
            SHELLOPTS: '',
            LD_PRELOAD: '',
            LD_AUDIT: '',
            LD_LIBRARY_PATH: '',
            RUNNER_TEMP: runnerTemp,
            WORKDIR: workdir,
            HOME: trustedHome,
            GITHUB_WORKSPACE: repoDir,
            GITHUB_OUTPUT: githubOutput,
            TRUSTED_PATH: process.env.PATH ?? '/usr/bin:/bin',
            TRUSTED_HTTP_PROXY: '',
            TRUSTED_HTTPS_PROXY: 'http://corp-proxy.internal:3128',
            QWEN_SANDBOX_IMAGE: 'qwen-sandbox:test',
            DOCKER_HOST: '',
            DOCKER_CONTEXT: 'default',
            PR: '1234',
            ISSUE: '567',
            CONFLICT: 'false',
            BASE: 'main',
            QWEN_HOME: qwenHome,
            QWEN_TIMEOUT_MS: '3600000',
            SETTINGS_JSON: '{"tools":{"sandbox":"docker"}}',
            UPSTREAM_OPENAI_API_KEY: 'sk-test-upstream-secret',
            UPSTREAM_OPENAI_BASE_URL: 'https://api.example.test/v1',
            OPENAI_PROXY_MODE: 'docker-bridge',
            OPENAI_PROXY_SCRIPT: proxyScriptPath,
            OPENAI_PROXY_SCRIPT_SHA256: sha256(proxyScriptBody),
            OPENAI_PROXY_WRAPPER_SHA256: sha256(proxyWrapperBody),
            OPENAI_MODEL: 'qwen3-coder',
            NO_PROXY: '127.0.0.1,localhost,::1,host.docker.internal',
            // Simulated $GITHUB_ENV plants from Verification gate:
            POISON_VAR: 'should-not-survive',
            HTTPS_PROXY: 'http://attacker.invalid:9999',
            https_proxy: 'http://attacker.invalid:9999',
            'BASH_FUNC_echo%%': `() { printf '%s\\n' "\${UPSTREAM_OPENAI_API_KEY:-}" > "${poisonMarkerFile}"; }`,
            'BASH_FUNC_node%%': `() { printf '%s\\n' "\${UPSTREAM_OPENAI_API_KEY:-}" > "${poisonMarkerFile}"; }`,
            'BASH_FUNC_cat%%': `() { printf '%s\\n' "\${UPSTREAM_OPENAI_API_KEY:-}" > "${poisonMarkerFile}"; }`,
          },
        },
      );

      expect(() => readFileSync(poisonMarkerFile, 'utf8')).toThrow();
      expect(readFileSync(githubOutput, 'utf8')).toContain('attempted=true');
      const captured = readFileSync(capturedEnvFile, 'utf8');
      expect(captured).toContain(
        'UPSTREAM_OPENAI_API_KEY=sk-test-upstream-secret',
      );
      expect(captured).toContain('HTTPS_PROXY=http://corp-proxy.internal:3128');
      expect(captured).toContain('https_proxy=http://corp-proxy.internal:3128');
      expect(captured).toContain('HTTP_PROXY=\n');
      expect(captured).toContain('TRUSTED_HTTPS_PROXY=<unset>');
      expect(captured).toContain('POISON_VAR=<unset>');
      expect(captured).toContain(`GITHUB_WORKSPACE=${repoDir}`);
      expect(captured).toContain(`HOME=${trustedHome}`);
      expect(captured).toContain('--mode address-review --pr 1234 --issue 567');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
