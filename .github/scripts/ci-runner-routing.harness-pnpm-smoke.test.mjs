// Runner-routing and persistent-pool hygiene regression guards for
// harness-ci.yml and pnpm-worktree-smoke.yml. Split from
// ci-runner-routing.test.mjs to keep the main routing suite under the
// diff-scoped test file size ratchet.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const workflowsDir = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'workflows',
);

const TRUSTED = ['OWNER', 'MEMBER', 'COLLABORATOR'];
const UNTRUSTED = ['CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'NONE'];
const ECS_LABELS = ['self-hosted', 'linux', 'x64', 'ecs-qwen'];
const HOSTED_LABELS = ['ubuntu-latest'];

// Evaluates a real workflow `runs-on` expression with routing inputs
// substituted; any unmodeled GitHub/vars/matrix term fails loud.
function evalExpression(
  expression,
  {
    ecsDisabled,
    eventName,
    sameRepo,
    assoc,
    repoName = 'QwenLM/qwen-code',
    matrixOs,
  },
) {
  const substitutions = [
    ...(matrixOs !== undefined
      ? [
          [
            /matrix\.os == 'ubuntu-latest'/,
            String(matrixOs === 'ubuntu-latest'),
          ],
          [/matrix\.os\b/, JSON.stringify(matrixOs)],
        ]
      : []),
    [/vars\.MAINTAINER_ECS_RUNNER_DISABLED != 'true'/, String(!ecsDisabled)],
    [
      /github\.event_name != 'pull_request'/,
      String(eventName !== 'pull_request'),
    ],
    [
      /github\.repository == 'QwenLM\/qwen-code'/,
      String(repoName === 'QwenLM/qwen-code'),
    ],
    [
      /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/,
      String(sameRepo),
    ],
    [
      /contains\(fromJSON\('\["OWNER","MEMBER","COLLABORATOR"\]'\), github\.event\.pull_request\.author_association\)/,
      String(TRUSTED.includes(assoc)),
    ],
  ];
  let expr = expression.replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '');
  for (const [term, value] of substitutions) {
    expr = expr.replace(term, value);
  }
  expr = expr.replace(/fromJSON\('(\[[^\]]*\])'\)/g, '$1');
  assert.doesNotMatch(
    expr,
    /github\.|vars\.|matrix\.|contains\(|fromJSON\(/,
    `routing expression carries a term the matrix does not model: ${expr}`,
  );
  return new Function(`return (${expr});`)();
}

function evalRunsOn(expression, inputs) {
  const selected = evalExpression(expression, inputs);
  assert.ok(Array.isArray(selected), `no runner label selected: ${expression}`);
  return selected;
}

describe('harness-ci.yml and pnpm-worktree-smoke.yml ECS routing', () => {
  const harnessDoc = parse(
    readFileSync(join(workflowsDir, 'harness-ci.yml'), 'utf8'),
  );
  const harnessJob = harnessDoc.jobs['build-and-test'];
  const smokeDoc = parse(
    readFileSync(join(workflowsDir, 'pnpm-worktree-smoke.yml'), 'utf8'),
  );
  const smokeJob = smokeDoc.jobs.install;
  const ciDoc = parse(readFileSync(join(workflowsDir, 'ci.yml'), 'utf8'));

  it('registers this split suite in ci.yml HELPER_TESTS', () => {
    const suites = String(ciDoc.env.HELPER_TESTS).trim().split(/\s+/);
    assert.ok(
      suites.includes(
        '.github/scripts/ci-runner-routing.harness-pnpm-smoke.test.mjs',
      ),
      'ci.yml HELPER_TESTS must run the split routing suite',
    );
  });

  it('harness-ci.yml runs for the trees the new CLI is built from', () => {
    assert.deepEqual(harnessDoc.on.pull_request.paths, [
      'packages/acp-protocol/**',
      'packages/harness/**',
      'packages/qwen/**',
      'packages/serve/**',
      'packages/settings/**',
      '.github/workflows/harness-ci.yml',
      '!packages/serve/**/*.md',
      '!packages/serve/**/*.test.*',
      '!packages/serve/**/*.spec.*',
      '!packages/serve/**/__tests__/**',
      '!packages/serve/**/__snapshots__/**',
      '!packages/settings/**/*.md',
      '!packages/settings/**/*.test.*',
      '!packages/settings/**/*.spec.*',
      '!packages/settings/**/__tests__/**',
      '!packages/settings/**/__snapshots__/**',
    ]);
    // Negations must stay scoped to packages/serve and packages/settings so
    // packages/qwen tests and packages/harness tests/SKILL.md remain gated.
    const negations = harnessDoc.on.pull_request.paths.filter((p) =>
      p.startsWith('!'),
    );
    for (const pattern of negations) {
      assert.match(
        pattern,
        /^!packages\/(?:serve|settings)\//,
        `unexpected negation outside serve/settings: ${pattern}`,
      );
    }
  });

  it('harness-ci.yml routes trusted PRs and dispatches to ECS with hosted fallbacks', () => {
    const runsOn = String(harnessJob['runs-on']);
    assert.match(runsOn, /github\.repository == 'QwenLM\/qwen-code'/);

    const route = (
      eventName,
      sameRepo,
      assoc,
      ecsDisabled = false,
      repoName = 'QwenLM/qwen-code',
    ) =>
      evalRunsOn(runsOn, { ecsDisabled, eventName, sameRepo, assoc, repoName });

    assert.deepEqual(route('pull_request', true, 'NONE'), ECS_LABELS);
    for (const assoc of TRUSTED) {
      assert.deepEqual(route('pull_request', false, assoc), ECS_LABELS, assoc);
    }
    assert.deepEqual(route('workflow_dispatch', false, ''), ECS_LABELS);

    for (const assoc of UNTRUSTED) {
      assert.deepEqual(
        route('pull_request', false, assoc),
        HOSTED_LABELS,
        `untrusted fork assoc=${assoc} must stay hosted`,
      );
    }
    for (const eventName of ['pull_request', 'workflow_dispatch']) {
      assert.deepEqual(
        route(eventName, true, 'OWNER', true),
        HOSTED_LABELS,
        `kill-switch must win on ${eventName}`,
      );
      assert.deepEqual(
        route(eventName, true, 'OWNER', false, 'alice/qwen-code'),
        HOSTED_LABELS,
        `fork repo ${eventName} must stay hosted`,
      );
    }
  });

  it('harness-ci.yml isolates persistent pool state and guards checkout hygiene', () => {
    assert.doesNotMatch(JSON.stringify(harnessDoc), /secrets(?:\.|\[)/);
    assert.equal(harnessDoc.permissions.contents, 'read');

    const stepIndex = (name) =>
      harnessJob.steps.findIndex((s) => s.name === name);
    const isolate = stepIndex('Isolate runner HOME (self-hosted)');
    const heal = stepIndex('Restore workspace ownership');
    const reset = stepIndex('Recreate runner Git metadata');
    const checkout = stepIndex('Checkout');
    const hostedNode = stepIndex('Set up Node.js');
    const poolNode = stepIndex('Use pre-installed Node.js (self-hosted)');
    const disk = stepIndex('Disk floor gate (self-hosted)');
    const install = stepIndex('Install dependencies');
    const clean = stepIndex('Clean isolated HOME (self-hosted)');

    assert.ok(
      isolate >= 0 &&
        isolate < heal &&
        heal + 1 === reset &&
        reset + 1 === checkout &&
        checkout < hostedNode &&
        checkout < poolNode &&
        poolNode < disk &&
        disk < install &&
        install < clean,
      'unexpected step order in harness-ci.yml',
    );
    assert.equal(
      harnessJob.steps[isolate].if,
      "${{ runner.environment == 'self-hosted' }}",
    );
    assert.match(
      harnessJob.steps[isolate].run,
      /XDG_DATA_HOME=%s\\n' "\$\{RUNNER_TOOL_CACHE\}\/qwen-ci-data"/,
    );
    assert.match(harnessJob.steps[isolate].run, /COREPACK_HOME=/);
    assert.equal(
      harnessJob.steps[heal].if,
      "${{ runner.environment == 'self-hosted' }}",
    );
    assert.equal(harnessJob.steps[checkout].with['persist-credentials'], false);
    assert.equal(
      harnessJob.steps[hostedNode].if,
      "${{ runner.environment == 'github-hosted' }}",
    );
    assert.equal(
      harnessJob.steps[poolNode].if,
      "${{ runner.environment == 'self-hosted' }}",
    );
    assert.equal(
      harnessJob.steps[poolNode].uses,
      './.github/actions/self-hosted-node',
    );
    assert.equal(
      harnessJob.steps[disk].if,
      "${{ runner.environment == 'self-hosted' }}",
    );
    assert.match(harnessJob.steps[disk].run, /check-disk-floor\.sh/);
    assert.equal(
      harnessJob.steps[clean].if,
      "${{ always() && runner.environment == 'self-hosted' }}",
    );
    assert.match(harnessJob.steps[clean].run, /reap-isolated-home\.sh/);
  });

  it('pnpm-worktree-smoke.yml routes only trusted ubuntu-latest runs to ECS', () => {
    const runsOn = String(smokeJob['runs-on']);
    assert.match(runsOn, /github\.repository == 'QwenLM\/qwen-code'/);

    for (const os of ['macos-latest', 'windows-latest']) {
      for (const eventName of ['pull_request', 'push', 'workflow_dispatch']) {
        for (const ecsDisabled of [false, true]) {
          assert.equal(
            evalExpression(runsOn, {
              ecsDisabled,
              eventName,
              sameRepo: true,
              assoc: 'OWNER',
              matrixOs: os,
            }),
            os,
            `${os} must always stay on ${os} (${eventName}, disabled=${ecsDisabled})`,
          );
        }
      }
    }

    assert.deepEqual(
      evalExpression(runsOn, {
        ecsDisabled: false,
        eventName: 'pull_request',
        sameRepo: true,
        assoc: 'NONE',
        matrixOs: 'ubuntu-latest',
      }),
      ECS_LABELS,
    );
    for (const assoc of TRUSTED) {
      assert.deepEqual(
        evalExpression(runsOn, {
          ecsDisabled: false,
          eventName: 'pull_request',
          sameRepo: false,
          assoc,
          matrixOs: 'ubuntu-latest',
        }),
        ECS_LABELS,
        `trusted fork assoc=${assoc} ubuntu-latest must reach ECS`,
      );
    }
    for (const eventName of ['push', 'workflow_dispatch']) {
      assert.deepEqual(
        evalExpression(runsOn, {
          ecsDisabled: false,
          eventName,
          sameRepo: false,
          assoc: '',
          matrixOs: 'ubuntu-latest',
        }),
        ECS_LABELS,
        `${eventName} ubuntu-latest must reach ECS`,
      );
    }
    for (const assoc of UNTRUSTED) {
      assert.equal(
        evalExpression(runsOn, {
          ecsDisabled: false,
          eventName: 'pull_request',
          sameRepo: false,
          assoc,
          matrixOs: 'ubuntu-latest',
        }),
        'ubuntu-latest',
        `untrusted fork assoc=${assoc} must stay hosted`,
      );
    }
    for (const eventName of ['pull_request', 'push', 'workflow_dispatch']) {
      assert.equal(
        evalExpression(runsOn, {
          ecsDisabled: true,
          eventName,
          sameRepo: true,
          assoc: 'OWNER',
          matrixOs: 'ubuntu-latest',
        }),
        'ubuntu-latest',
        `kill-switch must win on ${eventName}`,
      );
      assert.equal(
        evalExpression(runsOn, {
          ecsDisabled: false,
          eventName,
          sameRepo: true,
          assoc: 'OWNER',
          repoName: 'alice/qwen-code',
          matrixOs: 'ubuntu-latest',
        }),
        'ubuntu-latest',
        `fork repo must stay hosted on ${eventName}`,
      );
    }
  });

  it('pnpm-worktree-smoke.yml guards persistent pool hygiene and cleans up Husky hooks', () => {
    assert.doesNotMatch(JSON.stringify(smokeDoc), /secrets(?:\.|\[)/);
    assert.equal(smokeDoc.permissions.contents, 'read');

    const stepIndex = (name) =>
      smokeJob.steps.findIndex((s) => s.name === name);
    const isolate = stepIndex('Isolate runner HOME (self-hosted)');
    const heal = stepIndex('Restore workspace ownership');
    const reset = stepIndex('Recreate runner Git metadata');
    const checkout = stepIndex('Checkout');
    const hostedNode = stepIndex('Set up Node.js 22.x');
    const poolNode = stepIndex('Use pre-installed Node.js (self-hosted)');
    const disk = stepIndex('Disk floor gate (self-hosted)');
    const install = stepIndex('Install frozen pnpm worktree dependencies');
    const cleanCheck = stepIndex('Ensure bootstrap keeps the worktree clean');
    const cleanup = stepIndex(
      'Clean isolated HOME and Husky hook config (self-hosted)',
    );

    assert.ok(
      isolate >= 0 &&
        isolate < heal &&
        heal + 1 === reset &&
        reset + 1 === checkout &&
        checkout < hostedNode &&
        checkout < poolNode &&
        poolNode < disk &&
        disk < install &&
        install < cleanCheck &&
        cleanCheck < cleanup,
      'unexpected step order in pnpm-worktree-smoke.yml',
    );
    // The matrix includes windows-latest with no job-level shell default, so
    // every self-hosted bash step must declare `shell: bash` explicitly.
    for (const idx of [isolate, heal, reset, disk, cleanup]) {
      assert.equal(
        smokeJob.steps[idx].shell,
        'bash',
        `${smokeJob.steps[idx].name} must declare shell: bash`,
      );
    }
    assert.equal(
      smokeJob.steps[isolate].if,
      "${{ runner.environment == 'self-hosted' }}",
    );
    assert.match(
      smokeJob.steps[isolate].run,
      /XDG_DATA_HOME=%s\\n' "\$\{RUNNER_TOOL_CACHE\}\/qwen-ci-data"/,
    );
    assert.match(smokeJob.steps[isolate].run, /COREPACK_HOME=/);
    assert.equal(
      smokeJob.steps[heal].if,
      "${{ runner.environment == 'self-hosted' }}",
    );
    assert.equal(smokeJob.steps[checkout].with['persist-credentials'], false);
    assert.equal(
      smokeJob.steps[hostedNode].if,
      "${{ runner.environment == 'github-hosted' }}",
    );
    assert.equal(
      smokeJob.steps[poolNode].if,
      "${{ runner.environment == 'self-hosted' }}",
    );
    assert.equal(
      smokeJob.steps[poolNode].uses,
      './.github/actions/self-hosted-node',
    );
    assert.equal(
      smokeJob.steps[disk].if,
      "${{ runner.environment == 'self-hosted' }}",
    );
    assert.match(smokeJob.steps[disk].run, /check-disk-floor\.sh/);
    assert.equal(
      smokeJob.steps[cleanup].if,
      "${{ always() && runner.environment == 'self-hosted' }}",
    );

    // Execute the real cleanup step against a scratch repository that mimics
    // setup-worktree.js leaving core.hooksPath=.husky/_ and .husky/_/* behind.
    const scratch = mkdtempSync(join(tmpdir(), 'pnpm-smoke-cleanup-'));
    try {
      const workspace = join(scratch, 'workspace');
      const runnerTemp = join(scratch, 'runner-temp');
      const home = join(runnerTemp, 'qwen-pnpm-smoke-home-42-1');
      mkdirSync(workspace, { recursive: true });
      mkdirSync(join(workspace, '.husky', '_'), { recursive: true });
      mkdirSync(home, { recursive: true });
      writeFileSync(
        join(workspace, '.husky', '_', 'pre-commit'),
        '#!/bin/sh\n',
      );
      writeFileSync(join(home, 'marker'), 'temp');

      const git = (...args) =>
        spawnSync('git', args, {
          cwd: workspace,
          env: {
            ...process.env,
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: '/dev/null',
          },
          encoding: 'utf8',
        });
      assert.equal(git('init', '-q').status, 0);
      assert.equal(
        git('config', '--local', 'core.hooksPath', '.husky/_').status,
        0,
      );
      assert.equal(
        git('config', '--local', '--get', 'core.hooksPath').stdout.trim(),
        '.husky/_',
      );

      const env = {
        ...process.env,
        GITHUB_WORKSPACE: workspace,
        RUNNER_TEMP: runnerTemp,
        GITHUB_RUN_ID: '42',
        GITHUB_RUN_ATTEMPT: '1',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
      };
      const runCleanup = spawnSync(
        'bash',
        ['-e', '-c', smokeJob.steps[cleanup].run],
        {
          cwd: workspace,
          env,
          encoding: 'utf8',
        },
      );
      assert.equal(runCleanup.status, 0, runCleanup.stderr);
      assert.notEqual(
        git('config', '--local', '--get', 'core.hooksPath').status,
        0,
        'cleanup must unset local core.hooksPath',
      );
      assert.equal(
        existsSync(join(workspace, '.husky', '_')),
        false,
        'cleanup must remove .husky/_',
      );
      assert.equal(
        existsSync(home),
        false,
        'cleanup fallback must remove isolated HOME even without checkout helper',
      );

      // Idempotent when checkout never ran (.git absent) and home already gone.
      rmSync(join(workspace, '.git'), { recursive: true, force: true });
      const second = spawnSync(
        'bash',
        ['-e', '-c', smokeJob.steps[cleanup].run],
        {
          cwd: workspace,
          env,
          encoding: 'utf8',
        },
      );
      assert.equal(second.status, 0, second.stderr);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
