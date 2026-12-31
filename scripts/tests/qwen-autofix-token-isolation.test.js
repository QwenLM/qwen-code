/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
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
const issueWorkflow = parse(
  readFileSync(
    path.join(repoRoot, '.github/workflows/qwen-autofix-issue.yml'),
    'utf8',
  ),
);

describe('qwen-autofix.yml agent credential isolation', () => {
  const issueAutofixCaller = workflow.jobs['issue-autofix'];
  const reviewAddressJob = workflow.jobs['review-address'];
  const issueScanJob = issueWorkflow.jobs.scan;
  const issueAssessJob = issueWorkflow.jobs.assess;
  const issueClaimJob = issueWorkflow.jobs.claim;
  const issueDevelopJob = issueWorkflow.jobs.develop;
  const issuePublishJob = issueWorkflow.jobs.publish;

  it('delegates issue-autofix to qwen-autofix-issue.yml with explicit least-privilege secrets', () => {
    expect(issueAutofixCaller.uses).toBe(
      './.github/workflows/qwen-autofix-issue.yml',
    );
    expect(issueAutofixCaller.permissions).toEqual({
      contents: 'read',
      issues: 'read',
      'pull-requests': 'read',
    });
    expect(issueAutofixCaller.secrets).toEqual({
      CI_DEV_BOT_PAT: '${{ secrets.CI_DEV_BOT_PAT }}',
      AUTOFIX_OPENAI_API_KEY: '${{ secrets.AUTOFIX_OPENAI_API_KEY }}',
      AUTOFIX_OPENAI_BASE_URL: '${{ secrets.AUTOFIX_OPENAI_BASE_URL }}',
      OPENAI_BASE_URL: '${{ secrets.OPENAI_BASE_URL }}',
    });
    expect(issueAutofixCaller.with).toEqual({
      forced_issue:
        '${{ needs.route.outputs.issue_number || github.event.issue.number }}',
      explicit_dispatch_issue: '${{ needs.route.outputs.issue_number }}',
      dry_run: '${{ needs.route.outputs.dry_run }}',
    });
  });

  it('keeps CI_DEV_BOT_PAT completely absent from issue assess and develop jobs and from all agent steps', () => {
    const scanStep = issueScanJob.steps.find(
      (s) => s.name === 'Find candidate issues',
    );
    expect(scanStep?.env?.GITHUB_TOKEN).toBe('${{ secrets.GITHUB_TOKEN }}');
    expect(issueScanJob.permissions).toEqual({
      contents: 'read',
      issues: 'read',
      'pull-requests': 'read',
    });

    for (const [name, job] of [
      ['qwen-autofix-issue · assess', issueAssessJob],
      ['qwen-autofix-issue · develop', issueDevelopJob],
    ]) {
      expect(job, `${name} must exist`).toBeDefined();
      expect(job.permissions).toEqual({ contents: 'read' });
      expect(
        JSON.stringify(job),
        `${name} must not reference CI_DEV_BOT_PAT`,
      ).not.toContain('CI_DEV_BOT_PAT');
      expect(
        JSON.stringify(job),
        `${name} must not reference CI_BOT_PAT`,
      ).not.toContain('CI_BOT_PAT');
    }

    const agentSteps = [
      issueAssessJob.steps.find((s) => s.name === 'Assess candidates'),
      issueDevelopJob.steps.find((s) => s.name === 'Develop fix'),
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

  it('isolates trusted issue scan, claim, and publish jobs onto hosted runners with zero repo checkout or code execution', () => {
    for (const [name, job] of [
      ['scan', issueScanJob],
      ['claim', issueClaimJob],
      ['publish', issuePublishJob],
    ]) {
      expect(job['runs-on'], `${name} must run on ubuntu-latest`).toBe(
        'ubuntu-latest',
      );
      const serialized = JSON.stringify(job);
      expect(serialized, `${name} must not checkout repo code`).not.toContain(
        'actions/checkout',
      );
      for (const forbidden of [
        'pnpm install',
        'npm run build',
        'npm run test',
        'vitest',
        'run-agent.mjs',
        'AUTOFIX_OPENAI_API_KEY',
      ]) {
        expect(
          serialized,
          `${name} must not reference ${forbidden}`,
        ).not.toContain(forbidden);
      }
    }

    expect(issuePublishJob.needs).toEqual(['claim', 'develop']);
    expect(issuePublishJob.if).toContain('always()');
    expect(issuePublishJob.if).toContain(
      "needs.claim.outputs.claimed == 'true'",
    );
    expect(issuePublishJob.if).toContain("inputs.dry_run != 'true'");

    const downloadStep = issuePublishJob.steps.find(
      (s) => s.name === 'Download run artifacts',
    );
    expect(downloadStep?.['continue-on-error']).toBe(true);

    const withdrawStep = issuePublishJob.steps.find(
      (s) => s.name === 'Withdraw claim on failure',
    );
    expect(withdrawStep?.if).toContain("needs.develop.result != 'success'");
    expect(withdrawStep?.if).toContain(
      "needs.develop.outputs.has_bundle != 'true'",
    );
    expect(withdrawStep?.if).toContain("steps.publish.outcome == 'failure'");
    expect(withdrawStep?.if).toContain("steps.publish.outcome == 'cancelled'");
    expect(withdrawStep?.run).toContain('[[ ! "${ISSUE}" =~ ^[1-9][0-9]*$ ]]');
    expect(withdrawStep?.run).toContain('[[ "${COMMENT_ID}" =~ ^[0-9]+$ ]]');

    const claimStep = issueClaimJob.steps.find((s) => s.id === 'claim');
    expect(claimStep?.run).toContain(
      'gh issue edit "${ISSUE}" --repo "${REPO}" --remove-label \'autofix/in-progress\' || true',
    );

    for (const job of [issueScanJob, issueAssessJob, issueDevelopJob]) {
      for (const step of job.steps) {
        if (String(step.uses ?? '').startsWith('actions/upload-artifact@')) {
          expect(step.with?.overwrite).toBe(true);
        }
      }
    }
  });

  it('exports a digest-bound git bundle in develop and validates it fail-closed in publish', () => {
    const stageStep = issueDevelopJob.steps.find((s) => s.id === 'stage');
    expect(stageStep?.run).toContain(
      'echo "base_sha=$(git rev-parse HEAD)" >> "${GITHUB_OUTPUT}"',
    );

    const bundleStep = issueDevelopJob.steps.find((s) => s.id === 'bundle');
    expect(bundleStep?.env?.BASE_SHA).toBe(
      '${{ steps.stage.outputs.base_sha }}',
    );
    expect(bundleStep?.run).toContain(
      'git bundle create "${WORKDIR}/autofix.bundle" "${BASE_SHA}..refs/heads/${BRANCH}"',
    );
    expect(bundleStep?.run).toContain(
      'git bundle verify "${WORKDIR}/autofix.bundle"',
    );
    expect(bundleStep?.run).toContain(
      'BUNDLE_SHA256="$(sha256sum "${WORKDIR}/autofix.bundle" | cut -d\' \' -f1)"',
    );

    const publishStep = issuePublishJob.steps.find((s) => s.id === 'publish');
    expect(publishStep?.env?.BASE_SHA).toBe(
      '${{ needs.develop.outputs.base_sha }}',
    );
    expect(publishStep?.env?.EXPECTED_HEAD_SHA).toBe(
      '${{ needs.develop.outputs.head_sha }}',
    );
    expect(publishStep?.env?.BUNDLE_SHA256).toBe(
      '${{ needs.develop.outputs.bundle_sha256 }}',
    );
    expect(publishStep?.run).toContain(
      'echo "${BUNDLE_SHA256}  ${WORKDIR}/autofix.bundle" | sha256sum -c - > /dev/null',
    );
    expect(publishStep?.run).toContain('git init --bare "${PUSH_DIR}"');
    expect(publishStep?.run).toContain(
      'git -C "${PUSH_DIR}" config core.hooksPath /dev/null',
    );
    expect(publishStep?.run).toContain(
      'git -C "${PUSH_DIR}" bundle verify "${WORKDIR}/autofix.bundle"',
    );
    expect(publishStep?.run).toContain(
      'if [[ "${ACTUAL_HEAD}" != "${EXPECTED_HEAD_SHA}" ]]; then',
    );
    expect(publishStep?.run).toContain(
      'git -C "${PUSH_DIR}" merge-base --is-ancestor "${BASE_SHA}" "${ACTUAL_HEAD}"',
    );
    expect(publishStep?.run).toContain('push --no-verify');
  });

  it('stages trusted model proxy files before PR checkout with sha256 verification', () => {
    for (const [jobName, job] of [
      ['qwen-autofix-issue · assess', issueAssessJob],
      ['qwen-autofix-issue · develop', issueDevelopJob],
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
        'qwen-autofix-issue · Assess candidates',
        issueAssessJob.steps.find((s) => s.id === 'assess'),
      ],
      [
        'qwen-autofix-issue · Develop fix',
        issueDevelopJob.steps.find((s) => s.id === 'develop'),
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

  it('publishes a verified issue bundle and rejects tampered digest, head mismatch, or symlinked artifacts', () => {
    const publishStep = issuePublishJob.steps.find((s) => s.id === 'publish');
    const root = mkdtempSync(path.join(tmpdir(), 'autofix-issue-bundle-'));
    try {
      const originBare = path.join(root, 'origin.git');
      const devRepo = path.join(root, 'dev');
      const stubBin = path.join(root, 'bin');
      mkdirSync(stubBin, { recursive: true });

      const cleanGitEnv = {
        ...process.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
      };
      execFileSync('git', ['init', '--bare', '-q', originBare], {
        env: cleanGitEnv,
      });
      execFileSync(
        'git',
        [
          '-C',
          originBare,
          'config',
          'uploadpack.allowReachableSHA1InWant',
          'true',
        ],
        { env: cleanGitEnv },
      );
      execFileSync('git', ['init', '-q', '-b', 'main', devRepo], {
        env: cleanGitEnv,
      });
      execFileSync('git', ['-C', devRepo, 'config', 'user.email', 'bot@test'], {
        env: cleanGitEnv,
      });
      execFileSync('git', ['-C', devRepo, 'config', 'user.name', 'bot'], {
        env: cleanGitEnv,
      });
      writeFileSync(path.join(devRepo, 'README.md'), 'root\n');
      execFileSync('git', ['-C', devRepo, 'add', 'README.md'], {
        env: cleanGitEnv,
      });
      execFileSync('git', ['-C', devRepo, 'commit', '-qm', 'root'], {
        env: cleanGitEnv,
      });
      writeFileSync(path.join(devRepo, 'README.md'), 'base\n');
      execFileSync('git', ['-C', devRepo, 'add', 'README.md'], {
        env: cleanGitEnv,
      });
      execFileSync('git', ['-C', devRepo, 'commit', '-qm', 'base'], {
        env: cleanGitEnv,
      });
      execFileSync(
        'git',
        ['-C', devRepo, 'remote', 'add', 'origin', originBare],
        { env: cleanGitEnv },
      );
      execFileSync('git', ['-C', devRepo, 'push', '-q', 'origin', 'main'], {
        env: cleanGitEnv,
      });
      const baseSha = execFileSync(
        'git',
        ['-C', devRepo, 'rev-parse', 'HEAD'],
        { encoding: 'utf8', env: cleanGitEnv },
      ).trim();

      execFileSync(
        'git',
        ['-C', devRepo, 'checkout', '-qb', 'autofix/issue-42'],
        { env: cleanGitEnv },
      );
      writeFileSync(path.join(devRepo, 'fix.txt'), 'fixed\n');
      execFileSync('git', ['-C', devRepo, 'add', 'fix.txt'], {
        env: cleanGitEnv,
      });
      execFileSync('git', ['-C', devRepo, 'commit', '-qm', 'fix issue 42'], {
        env: cleanGitEnv,
      });
      const headSha = execFileSync(
        'git',
        ['-C', devRepo, 'rev-parse', 'HEAD'],
        { encoding: 'utf8', env: cleanGitEnv },
      ).trim();

      const ghLog = path.join(root, 'gh.log');
      const ghStub = path.join(stubBin, 'gh');
      writeFileSync(
        ghStub,
        `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "${ghLog}"
if [[ "$1" == "api" && "$2" == "user" ]]; then
  echo "qwen-code-dev-bot"
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "create" ]]; then
  echo "https://github.com/QwenLM/qwen-code/pull/999"
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "comment" ]]; then
  exit 0
fi
echo "unexpected gh invocation: $*" >&2
exit 1
`,
      );
      chmodSync(ghStub, 0o755);

      // Extract the real Publish PR body and swap only the GitHub HTTPS URL
      // to a file:// bare origin (exercising real --depth=1 shallow fetch)
      // plus portable shasum on non-Linux hosts.
      const baseScript = publishStep.run
        .replaceAll(
          '"https://github.com/${REPO}.git"',
          `"file://${originBare}"`,
        )
        .replaceAll(
          'sha256sum -c -',
          process.platform === 'linux'
            ? 'sha256sum -c -'
            : 'shasum -a 256 -c -',
        );

      const runPublish = (opts = {}) => {
        const wd = mkdtempSync(path.join(root, 'wd-'));
        const runnerTemp = mkdtempSync(path.join(root, 'rt-'));
        const bundlePath = path.join(wd, 'autofix.bundle');
        execFileSync(
          'git',
          [
            '-C',
            devRepo,
            'bundle',
            'create',
            bundlePath,
            `${baseSha}..refs/heads/autofix/issue-42`,
          ],
          { env: cleanGitEnv, stdio: 'pipe' },
        );
        const digest = createHash('sha256')
          .update(readFileSync(bundlePath))
          .digest('hex');
        writeFileSync(path.join(wd, 'pr-title.txt'), 'fix: resolve #42\n');
        writeFileSync(path.join(wd, 'pr-body.md'), 'Fixes #42\n');
        writeFileSync(path.join(wd, 'e2e-report.md'), 'All checks passed\n');
        if (opts.mutate) opts.mutate(wd, bundlePath);

        return spawnSync(
          '/bin/bash',
          ['--norc', '-eo', 'pipefail', '-c', baseScript],
          {
            encoding: 'utf8',
            env: {
              PATH: `${stubBin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
              HOME: root,
              RUNNER_TEMP: runnerTemp,
              WORKDIR: wd,
              REPO: 'QwenLM/qwen-code',
              AUTOFIX_BOT: 'qwen-code-dev-bot',
              BRANCH_PREFIX: 'autofix/issue-',
              GITHUB_TOKEN: 'ghp_test_token',
              ISSUE: opts.issue ?? '42',
              BASE_SHA: opts.baseSha ?? baseSha,
              EXPECTED_HEAD_SHA: opts.headSha ?? headSha,
              BUNDLE_SHA256: opts.bundleSha256 ?? digest,
              MODEL: 'qwen3-coder',
            },
          },
        );
      };

      // 1. Happy path pushes verified commit and opens PR + comment.
      const ok = runPublish();
      expect(ok.status, ok.stderr).toBe(0);
      const pushedSha = execFileSync(
        'git',
        ['-C', originBare, 'rev-parse', 'refs/heads/autofix/issue-42'],
        { encoding: 'utf8', env: cleanGitEnv },
      ).trim();
      expect(pushedSha).toBe(headSha);
      const logged = readFileSync(ghLog, 'utf8');
      expect(logged).toContain(
        'pr create --repo QwenLM/qwen-code --base main --head autofix/issue-42',
      );
      expect(logged).toContain(
        'pr comment https://github.com/QwenLM/qwen-code/pull/999',
      );

      // 2. Tampered bundle digest fails closed before git init / push.
      const badDigest = runPublish({ bundleSha256: '0'.repeat(64) });
      expect(badDigest.status).not.toBe(0);

      // 3. Mismatched expected head SHA fails closed.
      const badHead = runPublish({ headSha: 'a'.repeat(40) });
      expect(badHead.status).not.toBe(0);
      expect(badHead.stdout + badHead.stderr).toContain(
        'does not match expected',
      );

      // 4. Symlinked artifact fails closed.
      const symlinkArtifact = runPublish({
        mutate: (wd) => {
          rmSync(path.join(wd, 'pr-title.txt'));
          symlinkSync('/etc/hosts', path.join(wd, 'pr-title.txt'));
        },
      });
      expect(symlinkArtifact.status).not.toBe(0);
      expect(symlinkArtifact.stdout + symlinkArtifact.stderr).toContain(
        'missing, symlinked, or empty',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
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
