/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The macOS and Windows lanes, and the gate that decides when they run.
//
// They were gated on `merge_group` alone while no merge queue was enabled, so
// they had not run since 2026-07-02: reported as "skipped" on every pull
// request — which reads as agreement — and never reached afterwards. The
// repository's only non-Linux, non-GNU signal was silently off, and a macOS
// failure shipped and sat in `main` (#9220). Nothing here can prove a lane
// ran; what these tests hold is the wiring that lets it: the triggers, the
// nightly's blast radius, and the alerting that makes a nightly failure
// visible.
//
// The pull-request trigger and its platform-sensitivity classifier are OFF
// while the standing Windows failures are being fixed (see the note above
// test_macos in ci.yml): on pull requests the Windows lane was reporting
// failures on every PR for defects no PR caused, and neither lane gates a
// merge. That leaves the nightly as the lanes' ONLY live trigger, so the
// assertions here are the wiring that keeps it alive — the schedule exists,
// both lanes accept it, nothing else rides it, and its failure files an
// issue. Restoring the pull-request path means reverting the commit that
// carried this change; the classifier script and its tests were left in
// place so that stays a revert.

import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { PRETTIER_CACHE_LOCATION } from '../lint.js';

const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
const failureIssue = parse(
  readFileSync('.github/workflows/main-ci-failure-issue.yml', 'utf8'),
);
// `on:` parses as the boolean true in YAML 1.1.
const triggers = ci[true] ?? ci['on'];
const LANES = ['test_macos_shards', 'test_windows'];
const PUSH_JOBS = [
  'classify_pr',
  'test_build',
  'test',
  'test_ubuntu',
  'lint_and_static',
];
const condOf = (job) => String(ci.jobs[job].if ?? '');

describe('complete macOS test groups', () => {
  it('partitions both heavy suites and retains every remaining test group', () => {
    const job = ci.jobs.test_macos_shards;
    expect(job.strategy['fail-fast']).toBe(false);
    expect(job.strategy.matrix.include).toEqual([
      { group: 'cli', shard: '1/3' },
      { group: 'cli', shard: '2/3' },
      { group: 'cli', shard: '3/3' },
      { group: 'core', shard: '1/2' },
      { group: 'core', shard: '2/2' },
      { group: 'rest', shard: '' },
      { group: 'scripts', shard: '' },
    ]);
    const step = job.steps.find(
      (candidate) => candidate.name === 'Run tests and generate reports',
    );
    expect(step.env.MACOS_TEST_GROUP).toBe('${{ matrix.group }}');
    expect(step.env.MACOS_TEST_SHARD).toBe('${{ matrix.shard }}');
    expect(step.run).toContain(
      'node scripts/run-macos-ci-group.js "$MACOS_TEST_GROUP" "$MACOS_TEST_SHARD"',
    );
  });

  it('runs the scripts group on a bash 4 for workflow step tests', () => {
    // macOS system bash is 3.2; the scripts suite executes workflow steps
    // that rely on bash 4 expansions, so the group needs a newer one on PATH.
    const job = ci.jobs.test_macos_shards;
    const bash = job.steps.find(
      (candidate) =>
        candidate.name === 'Select a bash 4 for workflow step tests',
    );
    expect(bash).toBeDefined();
    expect(bash.run).toContain('brew install bash');
    // A prefix that holds no bash still appends cleanly, so the step must
    // probe the interpreter it selected; without this it exits 0 and the
    // only bash-4 case reports skipped instead of failed.
    expect(bash.run).toContain(
      '"$bash_bin" -c \'test "${BASH_VERSINFO[0]}" -ge 4\'',
    );
    expect(bash.run).toContain(
      'echo "$RUNNER_TEMP/bash4-bin" >> "$GITHUB_PATH"',
    );
    // Promoting the whole Homebrew prefix would put its Node 24 ahead of the
    // 22.x this job pins for every later step.
    expect(bash.run).not.toContain("echo '/opt/homebrew/bin'");
    expect(bash.if).toContain("matrix.group == 'scripts'");
    expect(job.steps.indexOf(bash)).toBeLessThan(
      job.steps.findIndex(
        (candidate) => candidate.name === 'Run tests and generate reports',
      ),
    );
  });

  it('keeps the original check name and rejects incomplete matrix results', () => {
    const aggregate = ci.jobs.test_macos;
    expect(aggregate.name).toBe('Test (macos-latest, Node 22.x)');
    expect(aggregate.needs).toBe('test_macos_shards');
    expect(aggregate.if).toContain('always()');
    const [step] = aggregate.steps;
    expect(step.env.MACOS_RESULT).toBe('${{ needs.test_macos_shards.result }}');
    expect(step.run).toBe('test "$MACOS_RESULT" = success');
    for (const result of ['failure', 'cancelled', 'skipped', '']) {
      expect(() =>
        execFileSync('bash', ['-c', step.run], {
          env: { ...process.env, MACOS_RESULT: result },
          stdio: 'pipe',
        }),
      ).toThrow();
    }
  });

  it('keeps the aggregate gate on exactly the events the shards run on', () => {
    // The aggregate only reads `needs.test_macos_shards.result`, so a gate
    // that drifts from the shards' makes the preserved check name report
    // `skipped` while the seven legs run and fail.
    for (const event of ['merge_group', 'schedule', 'workflow_dispatch']) {
      expect(gateRunsOn(condOf('test_macos'), event)).toBe(
        gateRunsOn(condOf('test_macos_shards'), event),
      );
    }
    expect(gateRunsOn(condOf('test_macos'), 'pull_request')).toBe(false);
  });
});

// The extended ceilings below, except the test lane's, are scoped to the
// self-hosted pool: `runs-on` falls back to ubuntu-latest when
// MAINTAINER_ECS_RUNNER_DISABLED=true (and, for the association-gated lanes,
// for untrusted fork PRs with the disposable pool disabled), so hosted paths keep the
// pre-contention ceiling. The ARM64 fleet renders
// `["self-hosted", "linux", "arm64"]` — no `ecs-qwen` label — so the scope
// cannot key on the x64 fleet's name. Evaluate the real timeout expression for
// each routing instead of pinning a bare number -- the same
// substitute-then-evaluate technique
// `.github/scripts/ci-runner-routing.test.mjs` uses on `runs-on` -- so a
// regression to an unconditional ceiling fails here instead of reading as a
// passing constant.
const ECS_RUNNER = '["self-hosted", "linux", "x64", "ecs-qwen"]';
const ARM_RUNNER = '["self-hosted", "linux", "arm64"]';
const HOSTED_RUNNER = '["ubuntu-latest"]';
// The classifier output a job's own `runs-on` reads. Deriving it is what makes
// a ceiling pointed at the OTHER output red: only this name is substituted, so
// `lint_runner` left inside a gate that runs on `ubuntu_runner` survives the
// substitution and trips the unmodelled-term throw below.
const runnerOutputOf = (job) => {
  const names = [
    ...new Set(
      [
        ...String(ci.jobs[job]['runs-on']).matchAll(
          /needs\.classify_pr\.outputs\.(\w+)/g,
        ),
      ].map((match) => match[1]),
    ),
  ];
  if (names.length !== 1) {
    throw new Error(
      `${job} runs-on names ${names.length} classifier outputs: ${names}`,
    );
  }
  return names[0];
};
const timeoutMinutesOn = (job, runner) => {
  // The same `|| '["ubuntu-latest"]'` default the runs-on expression carries:
  // a missing output (classify_pr skipped) is the hosted routing. The caller
  // passes the value of the output the job itself reads — ubuntu_runner for
  // the association-gated lanes, lint_runner for lint_and_static and
  // integration_no_ak.
  const effective = runner || HOSTED_RUNNER;
  const output = runnerOutputOf(job);
  let expr = String(ci.jobs[job]['timeout-minutes'])
    .replace(/^\$\{\{\s*/, '')
    .replace(/\s*\}\}$/, '')
    .replace(
      new RegExp(
        `contains\\(needs\\.classify_pr\\.outputs\\.${output} \\|\\| '\\["ubuntu-latest"\\]', 'self-hosted'\\)`,
        'g',
      ),
      String(effective.includes('self-hosted')),
    )
    .replace(/fromJSON\(/g, '(');
  if (/needs\.|contains\(|fromJSON\(/.test(expr)) {
    throw new Error(
      `${job} timeout carries a term this guard does not model: ${expr}`,
    );
  }
  return Number(new Function(`return (${expr});`)());
};

describe('raw JUnit report retention', () => {
  const steps = ci.jobs.test.steps;
  const upload = steps.find(
    (step) => step.name === 'Upload Test Results Artifact',
  );
  // The rule `gateRunsOn` states for itself applies here too: a context term
  // these stubs do not model must throw rather than read as `undefined`,
  // where an inequality such as `x != true` would silently evaluate true.
  const loud = (value, path) =>
    typeof value !== 'object' || value === null
      ? value
      : new Proxy(value, {
          get: (target, key) => {
            if (typeof key === 'symbol' || key in target) {
              return loud(target[key], `${path}${String(key)}.`);
            }
            throw new Error(
              `gate carries a term this guard does not model: ${path}${String(key)}`,
            );
          },
        });

  const evaluate = (expression, event, headRepo, skipCi, profile) =>
    new Function(
      'github',
      'needs',
      'steps',
      'always',
      `return (${expression.replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '')});`,
    )(
      loud(
        {
          event_name: event,
          repository: 'QwenLM/qwen-code',
          event: { pull_request: { head: { repo: { full_name: headRepo } } } },
        },
        'github.',
      ),
      loud({ classify_pr: { outputs: { skip_ci: skipCi } } }, 'needs.'),
      loud({ ci_profile: { outputs: { ci_profile: profile } } }, 'steps.'),
      () => true,
    );

  it.each([
    [
      'pull_request',
      'contributor/qwen-code',
      'test-results-fork-22.x-ubuntu-latest',
    ],
    ['pull_request', 'QwenLM/qwen-code', 'test-results-22.x-ubuntu-latest'],
    ['push', '', 'test-results-22.x-ubuntu-latest'],
  ])(
    'retains reports for %s from %s, including failed runs',
    (event, repo, name) => {
      expect(upload.if).toContain('always()');
      expect(evaluate(upload.if, event, repo, 'false', 'full')).toBe(true);
      // Each shard uploads under its own name: upload-artifact v4+ rejects
      // a duplicate within the run.
      const shardSuffix = '-shard-${{ matrix.shard }}';
      expect(upload.with.name.endsWith(shardSuffix)).toBe(true);
      const prefix = upload.with.name.slice(0, -shardSuffix.length);
      expect(evaluate(prefix, event, repo, 'false', 'full')).toBe(name);
      expect(evaluate(upload.if, event, repo, 'true', 'full')).toBe(false);
      expect(evaluate(upload.if, event, repo, 'false', 'web-shell-only')).toBe(
        false,
      );
      expect(evaluate(upload.if, event, repo, 'false', '')).toBe(false);
    },
  );

  it('uploads raw XML for seven days without requiring a report to exist', () => {
    // Pinned to the 40-hex SHA, not the bare action name: this step now runs
    // on every full-profile lane inside a job holding `checks: write`, so a
    // relaxation to a mutable tag must not pass unnoticed.
    expect(upload.uses).toMatch(/^actions\/upload-artifact@[0-9a-f]{40}$/);
    expect(upload.with['retention-days']).toBe(7);
    expect(upload.with['if-no-files-found']).toBe('ignore');
  });

  it('throws on a context term the stubs do not model', () => {
    // An inequality over an unmodelled term would otherwise read `undefined`
    // and pass: `undefined != true` is true, so all three rows above would
    // stay green while asserting nothing about the new term.
    expect(() =>
      evaluate(
        '${{ github.event.pull_request.draft != true }}',
        'push',
        '',
        'false',
        'full',
      ),
    ).toThrow(/does not model/);
  });

  it('keeps report publication advisory and unit-test failures blocking', () => {
    const publisher = steps.find(
      (step) => step.name === 'Publish Test Report (for non-forks)',
    );
    const unitTests = steps.find((step) => step.id === 'unit_tests');
    expect(publisher['continue-on-error']).toBe(true);
    expect(publisher.with['fail-on-error']).toBe('false');
    // The actions accept different separators for the same bounded paths.
    expect(upload.with.path.trim().split('\n')).toEqual(
      publisher.with.path.split(','),
    );
    expect(publisher.with.path).toBe(
      'packages/*/junit.xml,packages/channels/*/junit.xml,packages/cua-driver/typescript/junit.xml,integrations/*/junit.xml',
    );
    expect(upload['continue-on-error']).toBe(true);
    expect(unitTests['continue-on-error']).not.toBe(true);
    expect(unitTests.run).toContain('exit "$RC"');
    expect(steps.indexOf(upload)).toBeGreaterThan(steps.indexOf(publisher));
  });
});

// The smoke lane keeps the classifier's trust decision and hosted overrides
// but picks its own architecture, so its `runs-on` cannot be compared with
// another lane's. Evaluate the real expression the way
// `.github/scripts/ci-runner-routing.test.mjs` does.
const runnerOn = (job, runner) => {
  const output = runnerOutputOf(job);
  const expression = String(ci.jobs[job]['runs-on'])
    .replace(/^\$\{\{\s*/, '')
    .replace(/\s*\}\}$/, '');
  return new Function(
    'needs',
    'fromJSON',
    'contains',
    `return (${expression});`,
  )(
    { classify_pr: { outputs: { [output]: runner } } },
    JSON.parse,
    (labels, label) => labels.includes(label),
  );
};

it('gives the shared Linux test lane one ceiling on both pools', () => {
  // The unsharded suite outgrew 60 minutes on hosted runners: on 2026-10-17,
  // 17 of the 30 hosted runs that ended on their own were cancelled at 60.
  // Each shard runs half of it, beside one build of the tree. 75 is the
  // backstop for the raised test step below, not a return to the unsharded
  // ceiling: on a warm entry the shard's own step cap still fires first.
  for (const runner of [ECS_RUNNER, HOSTED_RUNNER, '']) {
    expect(timeoutMinutesOn('test_build', runner)).toBe(45);
    expect(timeoutMinutesOn('test', runner)).toBe(75);
  }
  expect(ci.jobs.test.strategy['fail-fast']).toBe(false);
  expect(ci.jobs.test.strategy.matrix.shard).toEqual([1, 2, 3]);
});

it('prices the test step above the measured lane cost on either event', () => {
  // The measurements behind these numbers are recorded in
  // docs/developers/development/ci-variables.md. The step blocks on BOTH lanes
  // (`wait "$side_pid"`), so its clock is max(main lane, side lane) plus the
  // step's own setup, inter-leg and teardown overhead; the main lane runs CLI,
  // serve and core in sequence. The 34.5min / 41.1min samples predate serve
  // joining that lane, and the four contended runs — three push, one
  // pull_request — were killed at the old flat 45 with zero assertion failures
  // (one push run printed 19 teardown ENOENTs on deleted TMPDIR 1.2s before
  // the runner's timeout error; the other three had zero failed tests). The
  // +13.0%…+26.3% factors are CLI-leg only and do not compose into a
  // whole-lane figure; the pull_request tail is priced from its observed
  // >45min breach, which is why one cap covers both events.
  const step = ci.jobs.test.steps.find(
    (s) => s.name === 'Run tests and generate reports',
  );
  expect(step['timeout-minutes']).toBe(60);
  expect(typeof step['timeout-minutes']).toBe('number');
  // 41.1min measured honest cost, so the cap must leave real headroom over
  // it rather than the sub-four-minute margin that timed out.
  expect(step['timeout-minutes']).toBeGreaterThanOrEqual(41 + 10);
  // The margin keeps the allowance the measured two-minute warm entry plus
  // the collector window needs. `stepCap < jobCap` alone would let a retune
  // to 70 under a 75-minute job stay green here with only five minutes left
  // for everything outside the step. It does not close the cold-install
  // path: `Install dependencies` in this same job carries its own 30-minute
  // cap, so no constant margin can guarantee the step cap fires first — the
  // doc records that residual as open ("The margin's derivation"). The job
  // cap stays a numeric literal: check-ci-budget.mjs counts an
  // expression-valued one as unbounded.
  const jobCap = ci.jobs.test['timeout-minutes'];
  expect(jobCap).toBe(75);
  expect(jobCap - step['timeout-minutes']).toBeGreaterThanOrEqual(15);
});

it('skips every build-consuming shard step when test_build failed', () => {
  // `!cancelled()` is true when a needed job fails, so without this term a
  // failed build still starts both shards: each pays a full install and
  // then dies at the missing artifact, and every shard reports artifact
  // plumbing as its failing step instead of the build that broke. PRs also
  // have a job-level gate, while other events rely on these step guards.
  const steps = new Map(
    (ci.jobs.test.steps ?? []).map((step) => [step.name, step]),
  );
  for (const name of [
    'Install dependencies',
    'Download the built tree',
    'Unpack the built tree',
    'Run tests and generate reports',
    'Package and scan Chrome extension artifacts',
  ]) {
    expect(String(steps.get(name)?.if ?? ''), name).toContain(
      "needs.test_build.result == 'success'",
    );
  }
});

it('keeps the Chrome package scan on shard one for full and extension builds', () => {
  const scan = ci.jobs.test.steps.find(
    (step) => step.name === 'Package and scan Chrome extension artifacts',
  );
  expect(scan.if).toContain(
    "matrix.shard == 1 && needs.classify_pr.outputs.skip_unit_tests != 'true' && (needs.classify_pr.outputs.isolated_workspace == '' || needs.classify_pr.outputs.isolated_workspace == 'packages/chrome-extension')",
  );
  expect(scan.run).toContain(
    'npm -w packages/chrome-extension run scan:artifacts',
  );
});

it('keeps every blocking test_build step under the job ceiling', () => {
  // The job cap cancels the job, and a cancelled job skips the failure-gated
  // collectors at the end — the file they upload is the reason this job has
  // them. A step cap fails only that step, so the collectors still run. Each
  // cap therefore has to fire before the job's.
  const jobCap = Number(ci.jobs.test_build['timeout-minutes']);
  const steps = new Map(
    (ci.jobs.test_build.steps ?? []).map((step) => [step.name, step]),
  );
  for (const name of [
    'Install dependencies',
    'Build',
    'Pack the build cache',
    'Archive the built tree',
  ]) {
    const minutes = steps.get(name)?.['timeout-minutes'];
    expect(typeof minutes, `${name} has no step timeout`).toBe('number');
    expect(minutes, `${name} cannot outlast the job`).toBeLessThan(jobCap);
  }
});

it('keeps every shard step cap under the job ceiling', () => {
  // Same reason as the build job: the job cap cancels the job, and a cancelled
  // job skips the failure-gated disk-pressure collector at the end. The caps
  // are pinned one by one rather than summed — they are alternatives in
  // practice, since a step only runs when the previous one left work to do,
  // and install plus the test step already add up past the ceiling by design.
  // The job cap therefore stays the outer backstop, not the sum of the parts.
  const jobCap = Number(ci.jobs.test['timeout-minutes']);
  const steps = new Map(
    (ci.jobs.test.steps ?? []).map((step) => [step.name, step]),
  );
  for (const name of [
    'Install dependencies',
    'Download the built tree',
    'Retry downloading the built tree',
    'Run tests and generate reports',
  ]) {
    const minutes = steps.get(name)?.['timeout-minutes'];
    expect(typeof minutes, `${name} has no step timeout`).toBe('number');
    expect(minutes, `${name} cannot outlast the job`).toBeLessThan(jobCap);
  }
});

it('keeps the required Linux check on the build, lint and shard results', () => {
  const gate = ci.jobs.test_ubuntu;
  expect(gate.name).toBe('Test (ubuntu-latest, Node 22.x)');
  expect(gate.needs).toEqual([
    'classify_pr',
    'lint_and_static',
    'test_build',
    'test',
  ]);
  // The gate follows the shards' fleet (the sibling aggregates' shape):
  // pinning a REQUIRED context to the manually sized disposable pool
  // parked it in an empty-runner queue for 110 minutes.
  expect(gate['runs-on']).toBe(
    '${{ fromJSON(needs.classify_pr.outputs.ubuntu_runner || \'["ubuntu-latest"]\') }}',
  );
  expect(condOf('test_ubuntu')).toBe(condOf('lint_and_static'));
  expect(gate.steps[0].env.SHARDS_RESULT).toBe('${{ needs.test.result }}');
  // The shard count in the step's --shard has to match the matrix.
  const run = ci.jobs.test.steps.find(
    (step) => step.name === 'Run tests and generate reports',
  );
  expect(run.env.UNIT_TEST_SHARD).toBe(
    `\${{ matrix.shard }}/${ci.jobs.test.strategy.matrix.shard.length}`,
  );
  // The per-shard job names publish the same denominator to the check list,
  // the developer docs and the autofix evidence lane. Derive it from the
  // matrix so a retune cannot widen the matrix while the name stays behind.
  expect(ci.jobs.test.name).toBe(
    `Linux unit tests (shard \${{ matrix.shard }}/${ci.jobs.test.strategy.matrix.shard.length})`,
  );
});

it('pins the build-to-shard artifact handoff on both ends', () => {
  const built = new Map(
    (ci.jobs.test_build.steps ?? []).map((step) => [step.name, step]),
  );
  const archive = built.get('Archive the built tree');
  expect(archive.run).toContain('node scripts/ci-build-cache.mjs paths');
  expect(archive.run).not.toContain('git ls-files');
  const upload = built.get('Upload the built tree').with;
  expect(upload.name).toBe('unit-test-tree');
  expect(upload.path).toBe('${{ runner.temp }}/unit-test-tree.tar.xz');
  expect(upload['compression-level']).toBe(0);
  for (const job of ['test', 'integration_no_ak', 'web_shell_e2e_smoke']) {
    const steps = new Map(ci.jobs[job].steps.map((s) => [s.name, s]));
    for (const step of [
      'Download the built tree',
      'Retry downloading the built tree',
    ]) {
      const download = steps.get(step);
      expect(download.with.name).toBe(upload.name);
      expect(download.with.path).toBe('${{ runner.temp }}/unit-test-tree');
      expect(download['timeout-minutes']).toBe(15);
    }
    expect(steps.get('Unpack the built tree').run).toContain(
      '${RUNNER_TEMP}/unit-test-tree/unit-test-tree.tar.xz',
    );
  }
});

it.skipIf(process.platform === 'win32').each([
  ['test', 'pull_request', true],
  ['test', 'merge_group', true],
  ['test', 'workflow_dispatch', false],
  ['test', 'push', false],
  ['web_shell_e2e_smoke', 'pull_request', false],
  ['integration_no_ak', 'pull_request', false],
])(
  'restores host assets and build timestamps in %s on %s',
  (job, event, fresh) => {
    const root = mkdtempSync(join(tmpdir(), 'ci-host-assets-'));
    try {
      mkdirSync(join(root, 'scripts'));
      mkdirSync(join(root, 'dist', 'opentui-assets'), { recursive: true });
      writeFileSync(join(root, 'package.json'), '{"type":"module"}');
      writeFileSync(
        join(root, 'scripts', 'ci-build-cache.mjs'),
        'throw new Error("usage: ci-build-cache.mjs key | build <dir> | pack <dir> | paths");',
      );
      writeFileSync(
        join(root, 'scripts', 'copy_bundle_assets.js'),
        `import { copyFileSync } from 'node:fs';
export function copyOpenTuiAssets() {
  copyFileSync('host-native.so', 'dist/opentui-assets/native.so');
}
`,
      );
      writeFileSync(join(root, 'host-native.so'), 'consumer-host');
      writeFileSync(join(root, 'dist', 'cli.js'), 'built-bundle');
      utimesSync(join(root, 'dist', 'cli.js'), 1, 1);
      writeFileSync(
        join(root, 'dist', 'opentui-assets', 'native.so'),
        'build-host',
      );
      const runnerTemp = join(root, 'runner-temp');
      const artifact = join(runnerTemp, 'unit-test-tree');
      mkdirSync(artifact, { recursive: true });
      execFileSync(
        'tar',
        ['-cJf', join(artifact, 'unit-test-tree.tar.xz'), 'dist'],
        {
          cwd: root,
        },
      );
      rmSync(join(root, 'dist'), { recursive: true });

      const unpack = ci.jobs[job].steps.find(
        (step) => step.name === 'Unpack the built tree',
      );
      execFileSync('bash', ['-e', '-o', 'pipefail', '-c', unpack.run], {
        cwd: root,
        env: {
          ...process.env,
          RUNNER_TEMP: runnerTemp,
          GITHUB_EVENT_NAME: event,
        },
      });

      expect(statSync(join(root, 'dist', 'cli.js')).mtimeMs > 1000).toBe(fresh);
      expect(readFileSync(join(root, 'dist', 'cli.js'), 'utf8')).toBe(
        'built-bundle',
      );
      expect(
        readFileSync(join(root, 'dist', 'opentui-assets', 'native.so'), 'utf8'),
      ).toBe('consumer-host');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it('keeps the no-AK gate above its dependency-install budget on ECS', () => {
  expect(timeoutMinutesOn('integration_no_ak', ECS_RUNNER)).toBe(60);
});

it('keeps the no-AK gate on its pre-contention ceiling when hosted', () => {
  expect(timeoutMinutesOn('integration_no_ak', HOSTED_RUNNER)).toBe(30);
  expect(timeoutMinutesOn('integration_no_ak', '')).toBe(30);
});

it('keeps lint_and_static sized for cold-cache pool runs', () => {
  // Both numbers are measured, not predicted: a flat 45 was tried first and
  // the lane was beheaded twice running honestly on cold-cache hk3 pool
  // runners — at 30 flat (install 892s vs the sibling Test job's 347s) and
  // again at 45 (install 940s, bundle closure 681s vs a warm 171s, every
  // step 2–4x). Routed like test's 120/60 and no_ak's 60/30 for the same
  // pool-contention reason; hosted keeps the tighter ceiling so a genuine
  // hang there does not burn the ECS allowance.
  expect(timeoutMinutesOn('lint_and_static', ECS_RUNNER)).toBe(90);
  expect(timeoutMinutesOn('lint_and_static', HOSTED_RUNNER)).toBe(45);
  expect(timeoutMinutesOn('lint_and_static', '')).toBe(45);
});

it('gives the ARM64 fleet the same contended-pool ceilings as the x64 pool', () => {
  // `LINUX_RUNNER_FLEET=arm64` renders ["self-hosted", "linux", "arm64"] — the
  // same reserved, shared hosts without the x64 fleet's `ecs-qwen` label. A
  // fleet-name scope would price them as hosted and behead lint at 45 / no_ak
  // at 30, which reads as an ARM compatibility failure.
  expect(timeoutMinutesOn('lint_and_static', ARM_RUNNER)).toBe(90);
  expect(timeoutMinutesOn('integration_no_ak', ARM_RUNNER)).toBe(60);
});

it('routes the browser smoke to ARM64 independently of the shared Linux test lane', () => {
  // The lane keeps the classifier's trust decision and hosted overrides, but
  // it no longer inherits the ordinary Linux fleet's architecture.
  expect(runnerOn('web_shell_e2e_smoke', ECS_RUNNER)).toEqual([
    'self-hosted',
    'linux',
    'arm64',
  ]);
  expect(runnerOn('web_shell_e2e_smoke', HOSTED_RUNNER)).toEqual([
    'ubuntu-latest',
  ]);
  // A missing classifier output (classify_pr skipped) is the hosted routing.
  expect(runnerOn('web_shell_e2e_smoke', '')).toEqual(['ubuntu-latest']);
  const smoke = ci.jobs.web_shell_e2e_smoke.steps.find(
    (step) => step.name === 'Run web-shell browser smoke',
  );
  // Both the hosted fallback and the isolated command must cover the full matrix.
  const shardArgs =
    '--shard=${{ matrix.shard }}/${{ strategy.job-total }} --workers=2';
  expect(smoke.run.match(/--shard=.+$/gm)).toEqual([shardArgs, shardArgs]);
  // On self-hosted runners, the smoke command runs in an isolated loopback-only
  // network namespace so sibling Docker/veth churn cannot trigger Chromium
  // net::ERR_NETWORK_CHANGED aborts. Keep the `-f` guard for open PRs whose
  // checked-out head.sha predates the script.
  expect(smoke.run).toContain(
    'if [ ! -f .github/scripts/ci/run-in-isolated-netns.sh ]; then',
  );
  expect(smoke.run).toContain(
    'bash .github/scripts/ci/run-in-isolated-netns.sh -- ',
  );
  expect(smoke.env.RUNNER_ENVIRONMENT).toBe('${{ runner.environment }}');
  expect(smoke.env.WEB_SHELL_E2E_USE_PREVIEW).toBe('1');
  expect(ci.jobs.web_shell_e2e_smoke.strategy.matrix.shard).toEqual([
    1, 2, 3, 4,
  ]);
  expect(ci.jobs.web_shell_e2e_smoke.strategy['fail-fast']).toBe(false);
  expect(ci.jobs.web_shell_e2e_smoke.name).toBe(
    'web-shell E2E Smoke (shard ${{ matrix.shard }}/${{ strategy.job-total }})',
  );
  const result = ci.jobs.web_shell_e2e_smoke_result;
  expect(result.name).toBe('web-shell E2E Smoke (ubuntu-latest, Node 22.x)');
  expect(result.needs).toEqual([
    'classify_pr',
    'test_build',
    'web_shell_e2e_smoke',
  ]);
  // The smoke tests test_build's tree instead of building its own, starts as
  // soon as lint_and_static and test_build pass (in parallel with unit and
  // integration shards), and skips drafts along with the no-AK gate.
  expect(ci.jobs.web_shell_e2e_smoke.needs).toEqual([
    'classify_pr',
    'test_build',
    'lint_and_static',
  ]);
  expect(condOf('web_shell_e2e_smoke')).toContain(
    "needs.test_build.result == 'success'",
  );
  expect(condOf('web_shell_e2e_smoke')).toContain(
    '!github.event.pull_request.draft',
  );
  const smokeSteps = ci.jobs.web_shell_e2e_smoke.steps.map((x) => x.name);
  expect(smokeSteps).not.toContain('Build');
  expect(smokeSteps).toContain('Unpack the built tree');
  expect(result['runs-on']).toBe(ci.jobs.web_shell_e2e_smoke['runs-on']);
  expect(result.steps[0].run).toBe('test "$SMOKE_RESULT" = success');
  expect(smoke.env.TMPDIR).toBe('${{ runner.temp }}');
  const transcript = ci.jobs.web_shell_e2e_smoke.steps.find(
    (step) => step.name === 'Run transcript document browser gate',
  );
  expect(transcript.env.TMPDIR).toBe('${{ runner.temp }}');
  expect(transcript.env.NODE_USE_ENV_PROXY).toBe('1');
  expect(transcript.if).toBe('${{ matrix.shard == 1 }}');
  // The transcript gate fetches the pinned legacy renderer from unpkg/npm, so
  // it must stay outside the loopback-only netns wrapper.
  expect(transcript.run).not.toContain('run-in-isolated-netns.sh');
  // Slow hosted browser installs took over 23 min, so reserve time in the
  // 75-minute job for transcript/smoke tests and artifact upload, while the
  // install step itself stays bounded.
  expect(timeoutMinutesOn('web_shell_e2e_smoke', ECS_RUNNER)).toBe(75);
  expect(timeoutMinutesOn('web_shell_e2e_smoke', HOSTED_RUNNER)).toBe(75);
  expect(timeoutMinutesOn('web_shell_e2e_smoke', '')).toBe(75);
  const hostedInstall = ci.jobs.web_shell_e2e_smoke.steps.find(
    (step) => step.name === 'Install Playwright Chromium and WebKit (hosted)',
  );
  expect(hostedInstall['timeout-minutes']).toBe(30);
});

// Evaluate the job conditions for each event and upstream result.
//
// It decides by EVALUATING each gate for the event, not by looking for tokens
// in it — the same substitute-then-evaluate technique
// `.github/scripts/ci-runner-routing.test.mjs` uses on `runs-on`. Token
// probes are connective-blind: an `&&`→`||` flip inside an excluded job, or an
// allowlisted equality paired with an event-neutral disjunct under `||`,
// changes which jobs run while every substring stays exactly where it was.
// Evaluation sees the change because it computes the answer instead of
// pattern-matching the question, and it needs no expression parser of our own.
//
// Any context term the substitutions do not model throws rather than reading
// as false, so a gate that grows a new input is re-read here instead of
// silently degrading this guard.
const gateValue = (cond, event, results = {}) => {
  if (String(cond ?? '').trim() === '') return true;
  const output = (key, fallback) => JSON.stringify(results[key] ?? fallback);
  let e = String(cond)
    .replace(/\$\{\{/g, ' ')
    .replace(/\}\}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const subs = [
    [/!cancelled\(\)/g, 'true'],
    [/cancelled\(\)/g, 'false'],
    [/always\(\)/g, 'true'],
    [/github\.event_name/g, `"${event}"`],
    [/needs\.classify_pr\.outputs\.skip_ci/g, output('skip_ci', 'false')],
    [/needs\.classify_pr\.outputs\.ci_profile/g, output('ci_profile', 'full')],
    [
      /needs\.classify_pr\.outputs\.web_shell_smoke/g,
      output('web_shell_smoke', 'true'),
    ],
    // One rule per result term: an earlier constant would consume the term
    // before `results` could override it. `?? 'success'` is a normal run.
    [
      /needs\.(test_build|classify_pr|lint_and_static|test_ubuntu|integration_no_ak_result|web_shell_e2e_smoke)\.result/g,
      (_, job) => JSON.stringify(results[job] ?? 'success'),
    ],
    [/github\.event\.pull_request\.draft/g, 'false'],
    [
      /github\.event\.pull_request\.head\.repo\.full_name/g,
      event === 'pull_request' ? '"QwenLM/qwen-code"' : '""',
    ],
    [/github\.repository/g, '"QwenLM/qwen-code"'],
  ];
  for (const [re, v] of subs) e = e.replace(re, v);
  e = e
    .replace(/!==/g, '@NE@')
    .replace(/===/g, '@EQ@')
    .replace(/!=/g, '@NE@')
    .replace(/==/g, '@EQ@')
    .replace(/@NE@/g, '!==')
    .replace(/@EQ@/g, '===');
  if (/github\.|needs\.|steps\.|vars\.|inputs\./.test(e)) {
    throw new Error(`gate carries a term this guard does not model: ${e}`);
  }
  return new Function(`return (${e});`)();
};
const gateRunsOn = (...args) => Boolean(gateValue(...args));

it.each([
  ['docs_only', {}, false, 'skipped'],
  ['github_ci_only', {}, false, 'skipped'],
  ['ci_meta_only', {}, false, 'skipped'],
  ['java_only', {}, false, 'skipped'],
  ['docs_only', { lint_and_static: 'failure' }, false, 'success'],
  ['ci_meta_only', { lint_and_static: 'failure' }, false, 'success'],
  ['java_only', { lint_and_static: 'skipped' }, false, 'success'],
  ['docs_only', { classify_pr: 'failure' }, true, 'success'],
  ['docs_only', { skip_ci: 'true' }, true, 'success'],
  ['docs_only', { skip_ci: '' }, true, 'success'],
  ['', {}, true, 'success'],
  ['unknown', {}, true, 'success'],
  ['full', {}, true, 'success'],
])(
  'checks PR build and aggregate policy for %s %j',
  (ci_profile, overrides, build, expected) => {
    const inputs = { ci_profile, ...overrides };
    const runs = (job) => gateRunsOn(condOf(job), 'pull_request', inputs);
    expect(runs('test_build')).toBe(build);
    inputs.test_build = build ? 'success' : 'skipped';
    expect(runs('test')).toBe(build);
    expect(runs('integration_no_ak')).toBe(build && !inputs.skip_ci);
    for (const job of ['test_ubuntu', 'integration_no_ak_result']) {
      expect(runs(job)).toBe(job === 'test_ubuntu' || !inputs.skip_ci);
      const expr = ci.jobs[job].steps[0].env.EXPECTED_RESULT;
      expect(gateValue(expr, 'pull_request', inputs)).toBe(expected);
    }
  },
);

it('gates PR browser smoke on lint_and_static and test_build so it runs in parallel with unit tests', () => {
  const smoke = condOf('web_shell_e2e_smoke');
  expect(gateRunsOn(smoke, 'pull_request')).toBe(true);
  for (const job of ['test_build', 'lint_and_static']) {
    expect(gateRunsOn(smoke, 'pull_request', { [job]: 'failure' })).toBe(false);
  }
  expect(
    gateRunsOn(smoke, 'workflow_dispatch', { lint_and_static: 'skipped' }),
  ).toBe(true);
  expect(gateRunsOn(smoke, 'pull_request', { web_shell_smoke: 'false' })).toBe(
    false,
  );
  expect(gateRunsOn(smoke, 'pull_request', { web_shell_smoke: '' })).toBe(true);
  expect(
    gateRunsOn(smoke, 'workflow_dispatch', { web_shell_smoke: 'false' }),
  ).toBe(true);
});

it('reports the browser smoke result only when the shards ran', () => {
  const summary = condOf('web_shell_e2e_smoke_result');
  expect(gateRunsOn(summary, 'pull_request')).toBe(true);
  expect(
    gateRunsOn(summary, 'pull_request', { web_shell_e2e_smoke: 'skipped' }),
  ).toBe(false);
  expect(
    gateRunsOn(summary, 'pull_request', { web_shell_e2e_smoke: 'failure' }),
  ).toBe(true);
  expect(gateRunsOn(summary, 'workflow_dispatch')).toBe(true);
  expect(
    gateRunsOn(summary, 'workflow_dispatch', {
      web_shell_e2e_smoke: 'skipped',
    }),
  ).toBe(false);
});

it('fails open when the web-shell smoke classifier misbehaves', () => {
  // The gate (`web_shell_e2e_smoke`) reads `web_shell_smoke || 'true'`, so the
  // only thing stopping a non-verdict classifier output (`False`, noise, a
  // mode name) or a non-zero classifier exit from silently skipping both smoke
  // shards is this guard. Execute the real extracted step against a stubbed
  // classifier: a non-`true`/`false` verdict must fall back to `true`, as must
  // a classifier that prints `false` while exiting non-zero.
  const step = ci.jobs.classify_pr.steps.find((s) => s.id === 'ci_profile');
  expect(step, 'classify_pr ci_profile step missing').toBeDefined();
  const run = String(step.run);

  const classify = (webShellOut, webShellRc) => {
    const root = mkdtempSync(join(tmpdir(), 'classify-guard-'));
    try {
      const stubDir = join(root, 'trusted-ci-classifier/.github/scripts/ci');
      mkdirSync(stubDir, { recursive: true });
      // The step calls the classifier twice: once for the profile (no mode →
      // must answer `full` so the smoke branch is reached) and once with mode
      // `web_shell_smoke` (arg 3), which feeds the controlled output here.
      writeFileSync(
        join(stubDir, 'classify-pr-profile.sh'),
        `#!/bin/bash
if [ "$3" = "web_shell_smoke" ]; then
  printf '%s' '${webShellOut}'
  exit ${webShellRc}
fi
echo full
exit 0
`,
      );
      chmodSync(join(stubDir, 'classify-pr-profile.sh'), 0o755);
      const out = join(root, 'output');
      execFileSync('bash', ['-c', run], {
        cwd: root,
        env: {
          ...process.env,
          GITHUB_EVENT_NAME: 'pull_request',
          PR_NUMBER: '42',
          GITHUB_REPOSITORY: 'o/r',
          GITHUB_OUTPUT: out,
        },
        stdio: 'pipe',
      });
      const m = readFileSync(out, 'utf8').match(/web_shell_smoke=(\S+)/);
      return m ? m[1] : null;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  expect(classify('false', 0)).toBe('false');
  expect(classify('nonsense', 0)).toBe('true');
  expect(classify('false', 3)).toBe('true');
});

// Asserts both directions: the jobs that must run on `event` do, and every
// other job does not. The positive half matters as much — a gate that stops
// admitting its own event turns the lane off with nothing else going red.
const assertEventReachesOnly = (event, allowedJobs) => {
  for (const [name, job] of Object.entries(ci.jobs)) {
    const reached = gateRunsOn(job.if, event);
    expect(
      reached,
      allowedJobs.includes(name)
        ? `${name} no longer runs on ${event}`
        : `${name} would also run on ${event}`,
    ).toBe(allowedJobs.includes(name));
  }
};

describe('platform lanes — triggers', () => {
  it('gives the workflow a scheduled trigger', () => {
    // Without it the lanes have no path to `main` at all: `ci.yml`'s push
    // trigger is accepted only by `test`, `lint_and_static`, and the
    // `classify_pr` they depend on,
    // so a merge-queue-only gate on a repository with no merge queue is an off
    // switch for these two.
    expect(triggers.schedule).toBeDefined();
    expect(Array.isArray(triggers.schedule)).toBe(true);
    expect(triggers.schedule[0].cron).toMatch(/^\S+ \S+ \S+ \S+ \S+$/);
  });

  for (const lane of LANES) {
    it(`${lane} runs on the schedule, the queue, and a dispatch`, () => {
      const cond = condOf(lane);
      // Presence AND the disjunction between clauses: an `&&` where a `||`
      // belongs leaves the gate unsatisfiable for a trigger (event_name is
      // single-valued) while a presence-only check stays green.
      expect(cond).toMatch(/event_name == 'merge_group'\s*\|\|/);
      expect(cond).toMatch(/event_name == 'schedule'\s*\|\|/);
      expect(cond).toContain("github.event_name == 'workflow_dispatch'");
    });

    it(`${lane} stays off the pull-request path while it is red there`, () => {
      // Half a restoration is worse than none: a pull_request arm put back
      // without its classifier (or the reverse) either runs the lanes on
      // every PR or consults an output no job produces. Restore the trigger
      // by reverting the commit that removed it, not by editing one side.
      const cond = condOf(lane);
      expect(cond).not.toContain("'pull_request'");
      expect(cond).not.toContain('platform_sensitive');
      expect(ci.jobs[lane].needs).not.toContain('classify_platform');
    });

    it(`${lane}'s triggers are alternatives, not requirements`, () => {
      // The clause-presence assertions above survive a connective mutation:
      // `||` → `&&` between two event clauses leaves every string in place
      // and makes the gate unsatisfiable for every trigger, silently turning
      // both lanes off again — the exact state this PR exists to end. Read
      // the event group and require it to be a disjunction.
      const cond = condOf(lane).replace(/\s+/g, ' ');
      // From the first event clause to the close of the group — not from the
      // first `(`, which belongs to `!cancelled()`.
      const group = cond.slice(
        cond.indexOf('github.event_name'),
        cond.lastIndexOf(')'),
      );
      expect(group).toContain("github.event_name == 'schedule'");
      expect(group.split('||').length).toBeGreaterThanOrEqual(3);
      for (const clause of group.split('||')) {
        expect(
          clause,
          `event clause is conjoined: ${clause.trim()}`,
        ).not.toContain('&&');
      }
    });

    it(`${lane} survives an upstream skip`, () => {
      // classify_pr is still a `needs` edge; without `!cancelled()` a skip
      // or failure there would skip the lane on the nightly too.
      expect(condOf(lane)).toContain('!cancelled()');
    });
  }

  for (const lane of LANES) {
    it(`${lane} is bounded so a hang cannot burn the 360-minute default`, () => {
      // The nightly's alert fires only when the run completes; a lane hung
      // on a host-specific prompt otherwise sits out GitHub's default
      // timeout before it fails and anyone is told.
      expect(ci.jobs[lane]['timeout-minutes'], lane).toBe(
        lane === 'test_windows' ? 120 : 60,
      );
    });
  }

  for (const lane of LANES) {
    it(`${lane}'s steps are gated for every trigger it now has`, () => {
      // The first thing the revived triggers hit was not a test failure but
      // the lane's own plumbing: a `verify-checkout-head` step written when
      // this lane ran in the merge queue alone, with `expected_sha` naming
      // only `github.event.merge_group.head_sha`. On a pull request that
      // input is empty and the step fails the lane before a single test
      // runs. A step whose inputs name one event must be gated to that
      // event — for every step in a job that now runs on four.
      for (const step of ci.jobs[lane].steps ?? []) {
        // Every place a step can read an event context, not just `with:` —
        // an interpolation in `run:` or `env:` is the same defect wearing a
        // different key.
        const inputs = JSON.stringify({
          with: step.with ?? {},
          env: step.env ?? {},
          run: step.run ?? '',
        });
        const gate = String(step.if ?? '');
        for (const [context, event] of [
          ['github.event.merge_group', "'merge_group'"],
          ['github.event.pull_request', "'pull_request'"],
        ]) {
          if (!inputs.includes(context)) continue;
          const guarded =
            inputs.includes(`github.event_name == ${event}`) ||
            gate.includes(`github.event_name == ${event}`);
          expect(
            guarded,
            `${lane} step "${step.name}" reads ${context} on every trigger`,
          ).toBe(true);
        }
      }
    });
  }

  it('keeps a nightly run to exactly the two lanes', () => {
    // A `schedule:` trigger fires the whole workflow. Every other job must
    // therefore either exclude `schedule` outright or gate on an event
    // allowlist that cannot contain it — otherwise the nightly quietly
    // becomes a full CI run every day.
    assertEventReachesOnly('schedule', [...LANES, 'test_macos']);
  });
});

// The post-merge push lane on `main`.
//
// `ci.yml` carried no push trigger while no merge queue was enabled, so
// nothing validated the merged tree before it landed and the only check after
// it was the ~40-minute E2E — a regression could sit in `main` for hours. The
// trigger is back, taken by `test`, `lint_and_static`, and the `classify_pr`
// they depend on.
//
// The runner-routing tests in `.github/scripts/ci-runner-routing.test.mjs`
// cannot reach any of this: they drive `pick_runner`'s shell directly with
// EVENT_NAME=push, bypassing the trigger and all three job gates, so they stay
// green if either loses its push arm. What is pinned here is the YAML half —
// the same class of invariant as `keeps a nightly run to exactly the two
// lanes` above, and for the same reason: every mutation below leaves the whole
// suite green while silently turning the lane off, widening it, or pointing it
// at the wrong tree.
describe('post-merge push lane', () => {
  const stepOf = (job, name) =>
    (ci.jobs[job].steps ?? []).find((s) => s.name === name);

  it('is triggered on main and nowhere else', () => {
    // Drop the trigger and the post-merge signal is gone with it; widen the
    // branch list and every dev branch push spends a pool runner.
    // The whole object, not just `branches`: a sibling `tags:` key would
    // widen the lane to every tag push while `branches` still read `['main']`.
    // That also breaks the size ratchet — on a tag-creation push
    // `github.event.before` is all zeros, so WORKFLOW_SIZE_BASE_SHA is
    // unresolvable and both enforcers take their strict arm — and
    // main-ci-failure-issue.yml's `head_branch == 'main'` filter means no
    // issue is filed for tag runs: a silent red on release day.
    expect(triggers.push).toEqual({ branches: ['main'] });
  });

  it('runs lint and the Linux verdict even when PR shards cannot start', () => {
    expect(condOf('lint_and_static')).toBe(
      "${{ !cancelled() && github.event_name != 'schedule' }}",
    );
  });

  it('routes lint_and_static through the classify_pr lint output', () => {
    // runs-on is where the contributor code this describe's other pins talk
    // about actually executes. classify_pr's pick_runner publishes TWO
    // routings: ubuntu_runner keeps the fork-trust boundary for test and
    // integration_cli, while lint_runner routes every pull request —
    // untrusted forks included — to the fleet (maintainer decision
    // 2026-10-31, shared-pool code-execution risk accepted, extended to
    // integration_no_ak 2026-11-02). A literal pool
    // label array here would bypass the classifier indirection whole (and
    // desync from timeout-minutes, which reads the same output), and reading
    // ubuntu_runner would silently restore the hosted fork lane. Whole-
    // expression match, as no-ak-integration-ci does for test_windows.
    expect(String(ci.jobs.lint_and_static['runs-on'])).toBe(
      '${{ fromJSON(needs.classify_pr.outputs.lint_runner || \'["ubuntu-latest"]\') }}',
    );
    // The needs edge is what makes every needs.classify_pr.outputs.* this
    // describe relies on non-empty at runtime. Drop it and the lane silently
    // decouples from the classifier: runs-on falls through the `|| '…'` to
    // hosted runners, skip_ci reads '' so a release-sync PR promised a no-op
    // pass runs the full battery, and `Use trusted CI profile` takes its
    // documented degraded empty→full fallback.
    expect(
      [].concat(ci.jobs.lint_and_static.needs ?? []),
      'lint_and_static must consume the classifier',
    ).toContain('classify_pr');
  });

  it('keeps test on the opt-in disposable output', () => {
    // The classifier defaults this output to ubuntu_runner, but selects the
    // disposable pool for untrusted forks only when explicitly enabled.
    expect(String(ci.jobs.test['runs-on'])).toBe(
      '${{ fromJSON(needs.classify_pr.outputs.pr_test_runner || \'["ubuntu-latest"]\') }}',
    );
  });

  it('lint_and_static keeps the minimal token its required-check role needs', () => {
    // This block overrides the workflow-level `checks: write` /
    // `statuses: write` grant. The lane runs contributor code (`npm ci`
    // executes the PR's lifecycle scripts) on same-repo PRs, merge_group,
    // dispatch and push; widening this — say by copying `test`'s block when
    // adding a reporter — hands write tokens to that code. `test`'s own
    // wider block is legitimate: dorny/test-reporter needs `checks: write`.
    // The contract guard reads the PR file list; it needs no write access.
    expect(ci.jobs.lint_and_static.permissions).toEqual({
      contents: 'read',
      'pull-requests': 'read',
    });
  });

  it('keeps every shared prelude step identical between test and lint_and_static', () => {
    // The split copied the checkout/node/install prelude into the new job,
    // and copies drift: the first merge after the split brought #10799's
    // trusted-classifier rework, which updated `test`'s copy and left the
    // lint one stale — resolved by hand that time. Field-for-field equality
    // over every same-named step turns the next drift into a red test
    // instead of a review archaeology exercise.
    // Recursive canonicalisation — NOT JSON.stringify's array replacer,
    // which is a property allowlist applied at every nesting level: with it,
    // each step's nested `with:` and `env:` serialised as `{}`, so the guard
    // was blind to drift in Checkout's ref/fetch-depth, setup-node's
    // versions, and — the consequential one — `Use trusted CI profile`'s
    // TRUSTED_CI_PROFILE binding, whose drift to a literal would skip every
    // profile-gated step while reporting green.
    const canon = (v) =>
      Array.isArray(v)
        ? v.map(canon)
        : v && typeof v === 'object'
          ? Object.fromEntries(
              Object.keys(v)
                .sort()
                .map((k) => [k, canon(v[k])]),
            )
          : v;
    // Exempt the FIELD that must differ, not the whole step: the collector's
    // artifact name is per-job (upload-artifact v4+ rejects duplicates when
    // both jobs fail in one run; ci-disk-pressure.test.mjs asserts the
    // notEqual), but a whole-step exemption left its `uses:` revision — the
    // one action pin in the job — compared by nothing.
    const byName = (job) =>
      new Map(
        (ci.jobs[job].steps ?? []).map((s) => {
          const { name: _artifactName, ...restWith } = s.with ?? {};
          // Both install without the prepare build: lint needs none, and
          // the test shards unpack the one test_build made. Their `if`s now
          // differ on purpose — a shard's install must not run when the
          // build failed, while lint has no such dependency — so it is
          // stripped here and each side is pinned explicitly below.
          if (job !== 'test_build' && s.name === 'Install dependencies') {
            if (job === 'test') {
              expect(s.env).toEqual({
                QWEN_SKIP_PREPARE: '1',
                QWEN_SKIP_NOTICE_GENERATION: '1',
                // The shards' test step overrides HOME, which would hide the
                // corepack cache install warms here; pin COREPACK_HOME to a
                // fixed path under runner.temp so the warmup hits it (the
                // install body clears that exact path first). lint_and_static
                // routes HOME and COREPACK_HOME together via GITHUB_ENV, so
                // its install needs no step-level override.
                COREPACK_HOME: '${{ runner.temp }}/qwen-ci-corepack',
              });
            } else {
              expect(s.env).toEqual({
                QWEN_SKIP_PREPARE: '1',
                QWEN_SKIP_NOTICE_GENERATION: '1',
              });
            }
            const { env: _installEnv, if: _installIf, ...install } = s;
            return [
              s.name,
              JSON.stringify(canon({ ...install, with: restWith })),
            ];
          }
          return [s.name, JSON.stringify(canon({ ...s, with: restWith }))];
        }),
      );
    const t = byName('test');
    const l = byName('lint_and_static');
    // test_build carries the test shards' whole prelude, up to the install.
    const b = byName('test_build');
    const buildShared = [...b.keys()].filter((n) => t.has(n));
    // The number is the real intersection, not a floor to drift above: with
    // 15 written here while the intersection is 16, renaming one shared step
    // in `test` alone drops it back to 15, the loop stops comparing it, and
    // `test_build`'s copy can change freely. Raise it with the membership.
    expect(buildShared.length).toBeGreaterThanOrEqual(16);
    for (const n of buildShared) {
      if (n === 'Install dependencies') continue;
      expect(b.get(n), `step "${n}" drifted between test_build and test`).toBe(
        t.get(n),
      );
    }
    // The one step pair the loop above skips is the only body duplicated
    // verbatim between the two jobs: the sampler, the kill trap and the
    // install command must stay identical, or the shards install differently
    // from how the build installed. Only `env` and `if` may differ, and each
    // difference is stated below instead of hidden by the skip.
    const install = (job) =>
      (ci.jobs[job].steps ?? []).find(
        (candidate) => candidate.name === 'Install dependencies',
      );
    const withoutVariants = (job) => {
      const { env: _env, if: _if, ...rest } = install(job);
      return JSON.stringify(canon(rest));
    };
    expect(
      withoutVariants('test_build'),
      'Install dependencies drifted between test_build and test',
    ).toBe(withoutVariants('test'));
    expect(install('test_build').env).toEqual({ QWEN_SKIP_PREPARE: '1' });
    expect(install('test').env).toEqual({
      QWEN_SKIP_PREPARE: '1',
      QWEN_SKIP_NOTICE_GENERATION: '1',
      // The test step's HOME override would hide the corepack cache install
      // warms here; pin COREPACK_HOME to a fixed path under runner.temp so
      // the warmup hits it (the install body clears that exact path first).
      COREPACK_HOME: '${{ runner.temp }}/qwen-ci-corepack',
    });
    // Observed on the fleet: the pinned cache entry existed with its pnpm
    // binary missing, corepack trusts an existing entry without re-verifying
    // its files, and Install dependencies died instantly with
    // MODULE_NOT_FOUND (main runs 41876940141, 41889761157, 41927887452).
    // What left the entry incomplete is undetermined; _work/_temp survives
    // across jobs on self-hosted runners (the lint job's isolated-HOME step
    // documents the same fact), so such state persists. Every copy of the
    // shared install body must clear the cache before corepack runs, and the
    // guard must match ONLY the shard-owned path: a runner-exported shared
    // COREPACK_HOME (test_build) and lint's run-unique home — already warmed
    // by the hosted pnpm-store step — must never be deletion targets. The
    // execution test below holds the semantics; these pins hold the spelling.
    for (const job of ['test_build', 'test', 'lint_and_static']) {
      const body = String(install(job).run ?? '');
      expect(
        body,
        `${job} must scope the reset to the shard-owned path`,
      ).toContain(
        'if [ -n "${RUNNER_TEMP:-}" ] && [ "${COREPACK_HOME:-}" = "${RUNNER_TEMP:-}/qwen-ci-corepack" ]; then',
      );
      const reset = body.indexOf('rm -rf -- "${COREPACK_HOME}"');
      expect(
        reset,
        `${job} must reset the pinned corepack cache`,
      ).toBeGreaterThanOrEqual(0);
      expect(
        body.indexOf('corepack pnpm install'),
        `${job} must reset the cache before corepack runs`,
      ).toBeGreaterThan(reset);
    }
    // The test step must keep sharing the cache install warms: a drifted
    // COREPACK_HOME sends the vitest globalSetup warmup back to the cold
    // npmjs download whose ETIMEDOUT flake #16328 removed.
    expect(
      ci.jobs.test.steps.find(
        (s) => s.name === 'Run tests and generate reports',
      ).env.COREPACK_HOME,
    ).toBe(install('test').env.COREPACK_HOME);
    const namesIn = (job) => (ci.jobs[job].steps ?? []).map((x) => x.name);
    // Values alone are order-blind, and order is load-bearing here: `steps`
    // exposes only steps that already ran, and a missing property reads as
    // ''. Moving `Use trusted CI profile` below its consumers changes no
    // serialized value while every `ci_profile == 'full'` gate reads '' and
    // the lane completes green having built and uploaded nothing.
    const buildSharedSet = new Set(buildShared);
    expect(
      namesIn('test_build').filter((n) => t.has(n)),
      'shared prelude reordered between test_build and test',
    ).toEqual(namesIn('test').filter((n) => buildSharedSet.has(n)));
    // The serializer is the guard's eyes: both sides of every comparison below
    // flow through it, so a regression that drops nested fields compares `{}`
    // to `{}` and the drift loop reports green — the exact array-replacer blind
    // spot the recursion above replaced. Pin a known nested key on the
    // serialized OUTPUT rather than on canon alone, because the regression that
    // matters is a call site swapped back to an allowlist, which a canon-only
    // fixture cannot see.
    expect(t.get('Checkout')).toContain('"fetch-depth":1');
    const shared = [...t.keys()].filter((n) => l.has(n));
    // The prelude is what is duplicated; if this floor ever drops, steps
    // were renamed apart and the guard is no longer guarding anything. 13 and
    // not 12: the collector is deliberately in both jobs, so it is in the
    // intersection, and a floor below the real count lets any one shared step
    // be deleted out of either job without turning this red.
    expect(shared.length).toBeGreaterThanOrEqual(13);
    // One deliberate divergence: lint maps java_only to its full payload
    // and adds the scripts/tests lane, where every other job skips. The
    // step must equal test's in everything else.
    const profileStep = 'Use trusted CI profile';
    const stepOf = (job, name) =>
      (ci.jobs[job].steps ?? []).find((x) => x.name === name);
    const lintProfile = stepOf('lint_and_static', profileStep);
    const testProfile = stepOf('test', profileStep);
    const { run: lintRun, ...lintRest } = lintProfile;
    const { run: testRun, ...testRest } = testProfile;
    expect(lintRest).toEqual(testRest);
    expect(lintRun).toContain(
      'java_only)\n    profile=full\n    scripts_unit=true',
    );
    expect(testRun).toContain(
      'docs_only|github_ci_only|ci_meta_only|java_only|full) ;;',
    );
    // Strip lint's java_only additions; what is left is test's step.
    const lintBase = lintRun
      .replace('scripts_unit=false\n', '')
      .replace(/\n {2}# A change confined[\s\S]*?java_only\)\n[\s\S]*?;;/, '')
      .replace(
        'docs_only|github_ci_only|ci_meta_only|full',
        'docs_only|github_ci_only|ci_meta_only|java_only|full',
      )
      .replace(
        'echo "scripts_unit=${scripts_unit}" >> "${GITHUB_OUTPUT}"\n',
        '',
      );
    expect(lintBase).toBe(testRun);
    // The lint prelude installs on docs_only and github_ci_only as well as
    // full so the Prettier lane can run there (#16872, #16899); test's prelude
    // stays full-gated because a docs_only or github_ci_only change runs no
    // test payload. The `if` is the only field that diverges for these steps —
    // pin the divergence exactly below and compare everything else here.
    // Install dependencies already strips `if` in byName (its build guard
    // differs too), so it is not in this list.
    const PRELUDE_IF_DIVERGENCE = [
      'Set up Node.js 22.x (hosted)',
      'Cache pnpm store (hosted)',
      'Use pre-installed Node.js (self-hosted)',
      'Configure persistent npm cache (self-hosted)',
      'Configure npm for rate limiting',
      'Disk floor gate (self-hosted)',
      'Report npm cache usage (self-hosted)',
    ];
    for (const n of shared) {
      if (n === profileStep || n === 'Checkout') continue;
      if (PRELUDE_IF_DIVERGENCE.includes(n)) continue;
      expect(l.get(n), `step "${n}" drifted between the two jobs`).toBe(
        t.get(n),
      );
    }
    // Checkout in lint_and_static keeps the exact same action/inputs as test
    // and diverges ONLY in `if` to hand off pull_request docs_only runs to
    // `Checkout (docs-only sparse)`. Every other profile and non-PR event
    // fails closed onto the full Checkout step.
    {
      const testCheckout = stepOf('test', 'Checkout');
      const lintCheckout = stepOf('lint_and_static', 'Checkout');
      const { if: _testIf, ...testRest } = testCheckout;
      const { if: _lintIf, ...lintRest } = lintCheckout;
      expect(
        canon(lintRest),
        'Checkout drifted beyond its docs_only sparse handoff',
      ).toEqual(canon(testRest));
      expect(String(testCheckout.if)).toBe(
        "${{ needs.classify_pr.outputs.skip_ci != 'true' }}",
      );
      expect(String(lintCheckout.if)).toBe(
        "${{ needs.classify_pr.outputs.skip_ci != 'true' && !(github.event_name == 'pull_request' && needs.classify_pr.outputs.ci_profile == 'docs_only') }}",
      );
      const sparseCheckout = stepOf(
        'lint_and_static',
        'Checkout (docs-only sparse)',
      );
      expect(
        sparseCheckout,
        'missing Checkout (docs-only sparse)',
      ).toBeTruthy();
      expect(sparseCheckout.uses).toBe(lintCheckout.uses);
      expect(String(sparseCheckout.if)).toBe(
        "${{ needs.classify_pr.outputs.skip_ci != 'true' && github.event_name == 'pull_request' && needs.classify_pr.outputs.ci_profile == 'docs_only' }}",
      );
      expect(sparseCheckout.with.ref).toBe(
        '${{ github.event.pull_request.head.sha }}',
      );
      expect(sparseCheckout.with['fetch-depth']).toBe(1);
      expect(sparseCheckout.with.filter).toBe('blob:none');
      expect(sparseCheckout.with['sparse-checkout-cone-mode']).toBe(false);
      const patterns = String(sparseCheckout.with['sparse-checkout'] ?? '')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      for (const requiredPattern of [
        '/.github/actions/',
        '/.github/scripts/',
        '/.github/workflows/',
        '/docs/',
        '/scripts/lint*.js',
        '/scripts/check-*.js',
        '/.prettierrc*',
        '/.prettierignore',
        '/package.json',
        '/pnpm-lock.yaml',
        '/pnpm-workspace.yaml',
        '/packages/**/package.json',
        '/integrations/**/package.json',
        '/README*',
      ]) {
        expect(patterns).toContain(requiredPattern);
      }
      expect(patterns).not.toContain('/packages/');
      expect(patterns).not.toContain('/integrations/');
    }
    for (const n of PRELUDE_IF_DIVERGENCE) {
      const testStep = stepOf('test', n);
      const lintStep = stepOf('lint_and_static', n);
      const { if: _testIf, ...testRest } = testStep;
      const { if: _lintIf, ...lintRest } = lintStep;
      expect(canon(lintRest), `${n} drifted beyond its gate`).toEqual(
        canon(testRest),
      );
      expect(
        String(testStep.if),
        `${n}: test prelude must stay full-gated`,
      ).toContain("steps.ci_profile.outputs.ci_profile == 'full'");
      expect(String(lintStep.if), `${n}: lint gate widened off contract`).toBe(
        String(testStep.if).replace(
          "steps.ci_profile.outputs.ci_profile == 'full'",
          "(steps.ci_profile.outputs.ci_profile == 'full' || steps.ci_profile.outputs.ci_profile == 'docs_only' || steps.ci_profile.outputs.ci_profile == 'github_ci_only' || steps.ci_profile.outputs.ci_profile == 'ci_meta_only')",
        ),
      );
    }
    // The exemption above is only for the field that must differ: the shard
    // install carries the build guard, and the lint install must not.
    expect(String(install('test')?.if ?? '')).toContain(
      "needs.test_build.result == 'success'",
    );
    expect(String(install('lint_and_static')?.if ?? '')).not.toContain(
      'needs.test_build',
    );
    // Positive pin on the widening this lane depends on: byName strips the
    // install `if` (the build guard differs) and PRELUDE_IF_DIVERGENCE excludes
    // Install, so without this assertion deleting any profile arm here would
    // pass every suite while silently dropping the install that provides
    // Prettier/ESLint/HELPER_TESTS on those profiles (#16872, #16899). When
    // demand-driven lightweight provisioning succeeds on docs_only or
    // ESLint-free github_ci_only PRs, full pnpm install skips and fails closed
    // whenever lightweight provisioning is not active or fails.
    expect(String(install('lint_and_static')?.if ?? '')).toBe(
      "${{ needs.classify_pr.outputs.skip_ci != 'true' && (steps.ci_profile.outputs.ci_profile == 'full' || steps.ci_profile.outputs.ci_profile == 'docs_only' || steps.ci_profile.outputs.ci_profile == 'github_ci_only' || steps.ci_profile.outputs.ci_profile == 'ci_meta_only') && (steps.lint_install_mode.outputs.need_node_modules != 'false' || steps.lightweight_lint_tools.outcome != 'success') }}",
    );
    // Name-keyed maps are order-blind, and order is load-bearing here: the
    // `steps` context only exposes steps that have already run, and a
    // nonexistent property reads as '' — so if `Use trusted CI profile`
    // (id: ci_profile) ever lands below its consumers, every
    // `ci_profile == 'full'` gate evaluates '' == 'full' and the lane
    // completes green having executed nothing.
    const sharedSet = new Set(shared);
    expect(
      namesIn('lint_and_static').filter((n) => sharedSet.has(n)),
      'shared prelude reordered between the two jobs',
    ).toEqual(namesIn('test').filter((n) => sharedSet.has(n)));
    const lintNames = namesIn('lint_and_static');
    expect(ci.jobs.lint_and_static.env?.QWEN_SKIP_PREPARE).toBeUndefined();
    expect(
      ci.jobs.lint_and_static.env?.QWEN_SKIP_NOTICE_GENERATION,
    ).toBeUndefined();
    expect(
      lintNames.indexOf('Check serve fast-path bundle closure'),
    ).toBeLessThan(lintNames.indexOf('Run i18n check'));
    expect(lintNames.indexOf('Use trusted CI profile')).toBeLessThan(
      lintNames.indexOf('Install dependencies'),
    );
    // The incremental opt-in is two pieces — the job-level LINT_BASE_SHA
    // binding and the history fetch — and neither was pinned: dropping the
    // env, deleting the step or reordering it left every suite green while
    // each PR quietly paid for the whole-repository scan this feature exists
    // to remove (full scanning IS the designed fallback).
    expect(String(ci.jobs.lint_and_static.env?.LINT_BASE_SHA)).toContain(
      'github.event.pull_request.base.sha',
    );
    const lintStep = (name) => {
      const index = lintNames.indexOf(name);
      expect(index, `step "${name}" is missing`).toBeGreaterThan(-1);
      return index;
    };
    // Both steps above refetch shallow history, and a depth-1 fetch of the
    // base ref grafts the very commit LINT_BASE_SHA names: `merge-base` then
    // has no ancestry to walk and lint-scope falls back to a full scan.
    for (const refetch of [
      'Check managed-schema migrations are immutable',
      'Check the API contract version advances',
      'Report test growth',
      'Check test file size',
    ]) {
      expect(
        lintStep('Fetch incremental lint history'),
        `"Fetch incremental lint history" must stay below "${refetch}"`,
      ).toBeGreaterThan(lintStep(refetch));
    }
    expect(lintStep('Fetch incremental lint history')).toBeLessThan(
      lintStep('Install linters'),
    );
    // Blobless is load-bearing, not an optimization: the job may already hold
    // a blobless merge base from `Report test growth`, and a plain fetch then
    // dies with `fatal: missing blob object` — silently, because this step is
    // continue-on-error — leaving every lane on the full scan.
    const fetchStep = (ci.jobs.lint_and_static.steps ?? []).find(
      (s) => s.name === 'Fetch incremental lint history',
    );
    // Whole literal, not a `pull_request` substring: appending
    // `&& ... != 'docs_only'` keeps that token in place while dropping the
    // fetch on docs-only PRs, which run Prettier and so need the incremental
    // history too. Benign next to the freshness guard — continue-on-error
    // fails closed to a full scan — but it silently gives back the cost this
    // step exists to remove (#16918). No profile arm, for the same reason the
    // freshness guard carries none: every profile runs a lint lane, and on a
    // skip_ci PR the profile output is empty rather than a profile name.
    expect(String(fetchStep?.if)).toBe(
      "${{ needs.classify_pr.outputs.skip_ci != 'true' && github.event_name == 'pull_request' }}",
    );
    // Comments stripped: the rationale above the command names the flag too,
    // and a pin satisfied by prose would go green with the flag deleted.
    const fetchCode = String(fetchStep?.run)
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n');
    expect(fetchCode).toContain(
      'fetch --no-tags --depth=100 --filter=blob:none',
    );
    expect(fetchCode).toContain(
      'git config --unset remote.origin.partialclonefilter',
    );
    // A fixed window is not enough: main moves 50-100 commits a day, so a
    // 100-commit depth expires in about a day and every longer-lived PR paid
    // for a full scan. The deepen retry is what keeps them incremental.
    expect(fetchCode).toContain('--deepen=');
    // Pin the mechanism, not the flag: each of these can be deleted while a
    // bare `--deepen=` substring survives.
    expect(fetchCode).toContain(
      'fetch --no-tags --deepen=300 --filter=blob:none',
    );
    expect(fetchCode).toContain('git merge-base --all "${LINT_BASE_SHA}" HEAD');
    expect(fetchCode).toContain(
      '[ "${merge_base}" != "${LINT_BASE_SHA}" ] || return 0',
    );
    expect(fetchCode).toContain('history_usable || state=$?');
    expect(fetchCode).toContain("reason='deepen fetch aborted'; break;");
    expect(fetchCode).toContain(
      'git rev-list "${merge_base}..HEAD" "${merge_base}..${LINT_BASE_SHA}"',
    );
    expect(fetchCode).toContain('grep -qxF -f "${shallow}" <<< "${above}"');
    expect(fetchCode).toMatch(/for _attempt in 1 2 3/);
    expect(fetchCode).toContain('Incremental lint history:');
  });

  it.skipIf(process.platform === 'win32')(
    'executes the shared corepack reset only against the shard-owned path',
    () => {
      // Semantic witness for the reset guard. The string pins above hold its
      // spelling, but a guard that never executes satisfies every one of
      // them (the verify-pr round on 01d2b116 survived exactly that mutant),
      // so run the shipped fragment — sliced from the real install body, not
      // a copy — and watch what it deletes. The environment is built from
      // scratch: this suite also runs inside CI shards that export their own
      // COREPACK_HOME and RUNNER_TEMP, and inheriting those would point the
      // cleanup at the running job's own directories.
      const step = ci.jobs.test.steps.find(
        (s) => s.name === 'Install dependencies',
      );
      const body = String(step.run ?? '');
      const start = body.indexOf('if [ -n "${RUNNER_TEMP:-}" ]');
      const end = body.indexOf('corepack pnpm install');
      expect(
        start,
        'reset guard is missing from the install body',
      ).toBeGreaterThanOrEqual(0);
      expect(end, 'reset must sit before the corepack install').toBeGreaterThan(
        start,
      );
      const fragment = body.slice(start, end);
      const cells = [
        {
          name: 'shard-owned cache is cleared',
          home: (temp) => join(temp, 'qwen-ci-corepack'),
          cleared: true,
        },
        {
          name: 'runner-exported shared cache survives',
          home: (_temp, root) => join(root, 'shared-corepack'),
          cleared: false,
        },
        {
          name: 'lint run-unique warmed home survives',
          home: (temp) =>
            join(temp, 'qwen-lint-home-42-1', '.cache', 'node', 'corepack'),
          cleared: false,
        },
        {
          name: 'unset variable leaves the default cache alone',
          home: null,
          cleared: false,
        },
        {
          name: 'empty variable is not a deletion target',
          home: () => '',
          cleared: false,
        },
      ];
      for (const cell of cells) {
        const root = mkdtempSync(join(tmpdir(), 'corepack-reset-'));
        try {
          const temp = join(root, 'temp');
          const home = join(root, 'home');
          mkdirSync(temp, { recursive: true });
          mkdirSync(home, { recursive: true });
          // With no COREPACK_HOME the default cache is the deletion target
          // a naive guard would reach; give every cell a marker to watch.
          const target =
            cell.home === null
              ? join(home, '.cache', 'node', 'corepack')
              : cell.home(temp, root);
          const marker = join(target, 'v1', 'pnpm', '11.24.0', '.corepack');
          if (target) {
            mkdirSync(join(target, 'v1', 'pnpm', '11.24.0'), {
              recursive: true,
            });
            writeFileSync(marker, '{}');
          }
          const bystander = join(root, 'bystander');
          mkdirSync(bystander, { recursive: true });
          writeFileSync(join(bystander, 'sentinel'), 'keep');
          const env = {
            PATH: process.env.PATH,
            HOME: home,
            RUNNER_TEMP: temp,
          };
          if (cell.home !== null) env.COREPACK_HOME = target;
          execFileSync(
            'bash',
            ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', fragment],
            { env, cwd: root },
          );
          if (cell.cleared) {
            expect(existsSync(target), cell.name).toBe(false);
          } else if (target) {
            expect(existsSync(marker), cell.name).toBe(true);
          }
          expect(existsSync(join(bystander, 'sentinel')), cell.name).toBe(true);
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      }
    },
  );

  it.each([
    ['first fetch aborts', 1, 99, 99, 1, 0, 'deepen fetch aborted', false],
    ['third fetch aborts', 3, 99, 99, 3, 2, 'deepen fetch aborted', false],
    ['cap exhausted', 0, 99, 99, 3, 3, 'deepen cap reached', false],
    ['initially ambiguous', 0, 99, 0, 0, 0, 'ambiguous merge base', false],
    [
      'ambiguous after final deepen',
      0,
      99,
      3,
      3,
      3,
      'ambiguous merge base',
      false,
    ],
    ['already usable', 0, 0, 99, 0, 0, null, false],
    ['shallow boundary recovered', 0, 1, 99, 1, 1, null, false],
    [
      'base already merged despite shallow boundary',
      0,
      99,
      99,
      0,
      0,
      null,
      true,
    ],
  ])(
    'reports incremental history: %s',
    (
      _label,
      abortAt,
      readyAfter,
      ambiguousAfter,
      attempts,
      deepens,
      reason,
      baseMerged,
    ) => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-lint-history-'));
      try {
        const summary = join(dir, 'summary');
        const shallow = join(dir, 'shallow');
        writeFileSync(summary, '');
        writeFileSync(shallow, `${'e'.repeat(40)}\n`);
        const run = ci.jobs.lint_and_static.steps.find(
          (step) => step.name === 'Fetch incremental lint history',
        ).run;
        const gitShim = String.raw`
          attempts=0
          successes=0
          git() {
            case "$*" in
              *'fetch --no-tags --depth=100'*) return 0 ;;
              *'fetch --no-tags --deepen=300'*)
                attempts=$((attempts + 1))
                [ "$attempts" -ne "$ABORT_AT" ] || return 1
                successes=$((successes + 1)) ;;
              'merge-base --all '*)
                printf '%s\n' "$MERGE_BASE"
                if [ "$successes" -ge "$AMBIGUOUS_AFTER" ]; then
                  printf '%s\n' "$LINT_BASE_SHA"
                fi ;;
              'rev-parse --is-shallow-repository')
                if [ "$successes" -ge "$READY_AFTER" ]; then
                  echo false
                else
                  echo true
                fi ;;
              'rev-parse --git-path shallow') echo "$SHALLOW_PATH" ;;
              'rev-list --count '*) echo "$((100 + 300 * successes))" ;;
              'rev-list '*) printf '%s\n' "$BOUNDARY" ;;
              'config --unset remote.origin.partialclonefilter') return 0 ;;
              *) echo "unexpected git command: $*" >&2; return 97 ;;
            esac
          }
        `;
        const output = execFileSync(
          'bash',
          [
            '--noprofile',
            '--norc',
            '-e',
            '-o',
            'pipefail',
            '-c',
            `${gitShim}\n${run}\nprintf 'attempts=%s\\n' "$attempts"`,
          ],
          {
            encoding: 'utf8',
            env: {
              ...process.env,
              LINT_BASE_SHA: 'a'.repeat(40),
              LINT_HEAD_SHA: 'b'.repeat(40),
              MERGE_BASE: (baseMerged ? 'a' : 'c').repeat(40),
              BOUNDARY: 'e'.repeat(40),
              SHALLOW_PATH: shallow,
              GITHUB_STEP_SUMMARY: summary,
              ABORT_AT: String(abortAt),
              READY_AFTER: String(readyAfter),
              AMBIGUOUS_AFTER: String(ambiguousAfter),
            },
          },
        );
        expect(output).toContain(`attempts=${attempts}\n`);
        if (reason) {
          const message = `Incremental lint history: ${deepens} deepen(s), base depth ${100 + 300 * deepens} — ${reason}`;
          expect(output).toContain(`::warning::${message}\n`);
          expect(readFileSync(summary, 'utf8')).toBe(`- ${message}\n`);
        } else {
          expect(output).not.toContain('::warning::');
          expect(readFileSync(summary, 'utf8')).toBe('');
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("pins the disk-pressure collector's upload-artifact revision", () => {
    // The equality loop above compares the two jobs to EACH OTHER, so it is
    // structurally blind to both collectors moving together — exempting only
    // `with.name` put `uses:` back in scope for the one-sided case, but a
    // coordinated re-pin leaves both serializations equal and reports green.
    // The SHA-format regex on `Upload Test Results Artifact` is not a witness
    // either: it accepts any 40-hex revision, on a different step. Pin the
    // literal revision, resolved per job rather than through a single
    // name-keyed map, because the step carries the SAME name in both jobs.
    const PIN =
      'actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a';
    for (const job of ['test', 'lint_and_static']) {
      const collector = (ci.jobs[job].steps ?? []).find(
        (s) => s.name === 'Upload disk-pressure samples',
      );
      expect(
        collector?.uses,
        `${job}: 'Upload disk-pressure samples' must stay on ${PIN}`,
      ).toBe(PIN);
      // Same coordinated-edit blindness, second field: no suite pins the
      // sample window. Literal 14, not a shared constant — the JUnit
      // `Upload Test Results Artifact` step deliberately retains 7.
      expect(
        collector?.with?.['retention-days'],
        `${job}: disk-pressure samples must stay retained for 14 days`,
      ).toBe(14);
    }
  });

  it.each([
    [
      'Check package boundaries',
      [
        'check:desktop-isolation',
        'check:tui-dep-direction',
        'check:serve-boundary',
      ],
    ],
    ['Run shellcheck and yamllint', ['--shellcheck', '--yamllint']],
  ])('joins every check in %s and propagates any failure', (name, commands) => {
    const { run } = stepOf('lint_and_static', name);
    for (const failed of ['', ...commands]) {
      const script = `npm() { echo "$2"; test "$2" != "$failed"; }
node() { npm run "$2"; }
${run}`;
      const result = spawnSync('bash', ['-eo', 'pipefail', '-c', script], {
        env: { ...process.env, failed },
        encoding: 'utf8',
      });
      expect(result.stdout.trim().split('\n').sort()).toEqual(
        [...commands].sort(),
      );
      expect(result.status, result.stderr).toBe(failed ? 1 : 0);
    }
  });

  it('keeps the moved lint/static payload present, gated, and out of test', () => {
    // The shared-prelude equality above only sees the name INTERSECTION; the
    // lint/static steps — the payload this job exists to run — were pinned
    // by nothing: deleting `Run Prettier`, flipping its gate to
    // `docs_only`, or re-adding a copy to `test` all left every suite
    // green. A required check that silently stops running ESLint or the
    // lockfile audit still reports green on every PR; pin the payload by
    // name, order and gate. Two steps outside the payload deliberately
    // carry different gates and are asserted as such below — do not
    // "normalise" them: the size gate must run on github_ci_only PRs (a PR
    // touching only the whitelisted helper/workflow files is exactly the one
    // most likely to breach the 500 KB workflow limit), and the helper-checks
    // step IS the github_ci_only fast path.
    const ratchetStep = 'Check TypeScript file sizes';
    const folderShapeStep = 'Check production folder shape';
    const FULL_PAYLOAD = [
      ratchetStep,
      folderShapeStep,
      'Audit critical runtime dependencies',
      'Check lockfile',
      'Check package boundaries',
      'Install linters',
      'Run ESLint',
      'Run actionlint',
      'Run shellcheck and yamllint',
      'Run Prettier',
      'Run sensitive keyword linter',
      'Run i18n check',
      'Generate Web Shell and VS Code companion notices',
      'Check Web Shell and VS Code companion notices are up-to-date',
      'Run .github/scripts helper tests',
    ];
    const steps = ci.jobs.lint_and_static.steps ?? [];
    const stepByName = new Map(steps.map((x) => [x.name, x]));
    // The two checks that read the built tree moved to test_build, which
    // builds it anyway; Lint & Static used to build and bundle the CLI a
    // second time for them. They stay full-gated and required through
    // `Test (ubuntu-latest, Node 22.x)`.
    const buildSteps = new Map(
      (ci.jobs.test_build.steps ?? []).map((x) => [x.name, x]),
    );
    for (const [name, command] of [
      [
        'Check serve fast-path bundle closure',
        'node scripts/check-serve-fast-path-bundle.js',
      ],
      [
        'Check core subpath exports resolve',
        'npm run check:core-subpath-exports',
      ],
      // The generator imports core's dist.
      ['Generate settings schema', 'npm run generate:settings-schema'],
      [
        'Check settings schema is up-to-date',
        'git status --porcelain packages/vscode-ide-companion/schemas/settings.schema.json',
      ],
    ]) {
      expect(stepByName.has(name), name).toBe(false);
      expect(buildSteps.get(name)?.run, name).toContain(command);
      expect(buildSteps.get(name)?.if, name).toContain("ci_profile == 'full'");
    }
    expect(buildSteps.get('Build').env?.DEV).toBe('true');
    const buildOrder = [...buildSteps.keys()];
    expect(buildOrder.indexOf('Check serve fast-path bundle closure')).toBe(
      buildOrder.indexOf('Build') + 1,
    );
    // A java_only change runs scripts/tests here instead of in the shards.
    const javaSuites = stepByName.get(
      'Run scripts/tests for a Java-only change',
    );
    expect(javaSuites.if).toBe(
      "${{ needs.classify_pr.outputs.skip_ci != 'true' && steps.ci_profile.outputs.scripts_unit == 'true' }}",
    );
    expect(javaSuites.run).toContain(
      "git grep -l -E 'managed-agent-server/|sdk-java/' -- 'scripts/tests/*.test.*'",
    );
    expect(javaSuites.run).toContain(
      'npm run test:scripts:unit -- "${suites[@]}"',
    );
    const testNames = new Set((ci.jobs.test.steps ?? []).map((x) => x.name));
    const prelude = new Set((ci.jobs.test.steps ?? []).map((x) => x.name));
    // Order and completeness in one shot: the full-gated steps that are not
    // part of the shared prelude must be exactly this list, in this order.
    expect(
      steps
        .filter(
          (x) =>
            String(x.if ?? '').includes("ci_profile == 'full'") &&
            !prelude.has(x.name),
        )
        .map((x) => x.name),
    ).toEqual(FULL_PAYLOAD);
    const ratchetOrder = [
      'Checkout',
      'Use trusted CI profile',
      'Set up Node.js 22.x (hosted)',
      'Use pre-installed Node.js (self-hosted)',
      ratchetStep,
      folderShapeStep,
      'Install dependencies',
    ];
    expect(
      [...stepByName.keys()].filter((name) => ratchetOrder.includes(name)),
    ).toEqual(ratchetOrder);
    for (const guardStepName of [ratchetStep, folderShapeStep]) {
      const guardStep = stepByName.get(guardStepName);
      // Whole literal, not a substring: the step is pull_request-only, so a
      // `github.event.before` or `merge_group.base_sha` arm here would mean a
      // post-merge run reached it with PR_NUMBER empty and the bypass label it
      // depends on unreachable.
      expect(guardStep?.env?.BASE_SHA, guardStepName).toBe(
        '${{ github.event.pull_request.base.sha }}',
      );
      expect(guardStep?.env?.HEAD_SHA, guardStepName).toBe(
        '${{ github.event.pull_request.head.sha }}',
      );
      expect(guardStep?.env?.PR_NUMBER, guardStepName).toContain(
        'pull_request.number',
      );
      expect(guardStep?.env?.GITHUB_TOKEN, guardStepName).toContain(
        'secrets.GITHUB_TOKEN',
      );
    }
    // Runner-local Prettier cache under XDG_CACHE_HOME replaces actions/cache:
    // cross-runner restores miss prettier --experimental-cli's absolute-path
    // cacheVersion and recursive hashFiles('**/...') globs cost ~34s per run.
    expect(stepByName.has('Restore Prettier cache')).toBe(false);
    expect(stepByName.has('Save Prettier cache')).toBe(false);
    expect(stepByName.has('Report Prettier cache')).toBe(false);
    const runPrettierBody = String(stepByName.get('Run Prettier')?.run ?? '');
    expect(runPrettierBody).toContain(`cache_dst="${PRETTIER_CACHE_LOCATION}"`);
    expect(runPrettierBody).toContain(
      'cache_src="${XDG_CACHE_HOME:-}/prettier-cli-cache.json"',
    );
    expect(runPrettierBody).toContain('"${GITHUB_EVENT_NAME:-}" = "push"');
    expect(runPrettierBody).toContain('mv -f "$tmp_cache" "$cache_src"');
    const copyInIdx = runPrettierBody.indexOf(
      'cp -f "$cache_src" "$cache_dst"',
    );
    const lintRunIdx = runPrettierBody.indexOf(
      'node scripts/lint.js --prettier',
    );
    const saveIdx = runPrettierBody.indexOf('mv -f "$tmp_cache" "$cache_src"');
    expect(copyInIdx).toBeGreaterThan(-1);
    expect(lintRunIdx).toBeGreaterThan(copyInIdx);
    expect(saveIdx).toBeGreaterThan(lintRunIdx);
    const generateNotices = stepByName.get(
      'Generate Web Shell and VS Code companion notices',
    ).run;
    expect(generateNotices).toContain(
      'npm run generate:notices --workspace=@qwen-code/web-shell',
    );
    expect(generateNotices).toContain(
      'npm run generate:notices --workspace=qwen-code-vscode-ide-companion',
    );
    expect(
      stepByName.get(
        'Check Web Shell and VS Code companion notices are up-to-date',
      ).run,
    ).toContain(
      'git status --porcelain packages/vscode-ide-companion/NOTICES.txt packages/web-shell/NOTICES.txt',
    );
    const checkNotices = stepByName.get(
      'Check Web Shell and VS Code companion notices are up-to-date',
    );
    expect(checkNotices['continue-on-error']).toBeUndefined();
    expect(checkNotices.run).toContain(
      'if [[ -n $(git status --porcelain packages/vscode-ide-companion/NOTICES.txt packages/web-shell/NOTICES.txt) ]]; then',
    );
    expect(checkNotices.run).toContain('exit 1');
    // Name, order and gate were pinned, but only the two notices steps had a
    // command body pinned: emptying `Run ESLint`'s `run:` or repointing it at
    // `true` left every suite green while the required check stopped running
    // the tool it is named for. Pin the load-bearing substring of each body —
    // NOT whitespace-exact text, so reformatting one of the multi-line blocks
    // stays benign. Totality is asserted below, not left to a missing key:
    // `toContain` coerces `undefined` to the literal string "undefined", so a
    // body containing that word would pass with its command unpinned.
    const LOAD_BEARING_RUN = {
      [ratchetStep]: 'node scripts/ts-file-size-ratchet.mjs',
      [folderShapeStep]: 'node scripts/check-folder-shape.mjs',
      'Audit critical runtime dependencies': 'npm run audit:runtime:critical',
      'Check lockfile': 'npm run check:lockfile',
      'Check package boundaries': 'npm run check:serve-boundary &',
      'Install linters': 'node scripts/lint.js --setup',
      'Run ESLint': 'node scripts/lint.js --eslint',
      'Run actionlint': 'node scripts/lint.js --actionlint',
      'Run shellcheck and yamllint': 'node scripts/lint.js --shellcheck &',
      'Run Prettier': 'node scripts/lint.js --prettier',
      'Run sensitive keyword linter':
        'node scripts/lint.js --sensitive-keywords',
      'Run i18n check': 'npm run check-i18n',
      'Generate Web Shell and VS Code companion notices':
        'npm run generate:notices --workspace=@qwen-code/web-shell',
      'Check Web Shell and VS Code companion notices are up-to-date':
        'git status --porcelain packages/vscode-ide-companion/NOTICES.txt',
      'Run .github/scripts helper tests':
        'node --test --test-concurrency=4 ${{ env.HELPER_TESTS }}',
    };
    expect(
      Object.keys(LOAD_BEARING_RUN).sort(),
      'LOAD_BEARING_RUN drifted from FULL_PAYLOAD',
    ).toEqual([...FULL_PAYLOAD].sort());
    // Whole literal, not the `ci_profile == 'full'` substring filtered above:
    // an appended `&&` clause still matches that substring while dropping the
    // step from the unattended post-merge lane. Most gates are identical;
    // Run Prettier also runs on docs_only and github_ci_only, because the
    // post-merge push lint checks every file with the lockfile's Prettier and
    // a profile that skips this lane lets a formatting-only break merge green
    // and redden main (#16872, #16899). Run ESLint also runs on
    // github_ci_only, for the same reason on the same whitelist: ESLint's
    // scope covers `.github/scripts/**/*.{js,mjs,cjs}`, so a PR touching only
    // a whitelisted helper used to pass this required check and redden the
    // next main push (#16958 item 3). It does NOT take docs_only — a
    // documentation-only change contains nothing ESLint opens. Both widened
    // gates still contain the `ci_profile == 'full'` substring, so both stay
    // in FULL_PAYLOAD above; only the literals differ. The TypeScript size and
    // folder-shape checks exclude Java-only changes, which use the full lint
    // profile, and both are deliberately narrowed to `pull_request`: they
    // budget growth per PR, `PR_NUMBER` (their only bypass source) exists on
    // no other event, and a post-merge push spanning two compliant PRs would
    // add their budgets together and redden main with no way to clear it.
    const FULL_GATE =
      "${{ needs.classify_pr.outputs.skip_ci != 'true' && steps.ci_profile.outputs.ci_profile == 'full' }}";
    const NON_JAVA_FULL_GATE =
      "${{ needs.classify_pr.outputs.skip_ci != 'true' && steps.ci_profile.outputs.ci_profile == 'full' && steps.ci_profile.outputs.scripts_unit != 'true' }}";
    const CI_META_LINT_GATE =
      "${{ needs.classify_pr.outputs.skip_ci != 'true' && (steps.ci_profile.outputs.ci_profile == 'full' || steps.ci_profile.outputs.ci_profile == 'ci_meta_only') }}";
    const PRETTIER_GATE =
      "${{ needs.classify_pr.outputs.skip_ci != 'true' && (steps.ci_profile.outputs.ci_profile == 'full' || steps.ci_profile.outputs.ci_profile == 'docs_only' || steps.ci_profile.outputs.ci_profile == 'github_ci_only' || steps.ci_profile.outputs.ci_profile == 'ci_meta_only') }}";
    const ESLINT_GATE =
      "${{ needs.classify_pr.outputs.skip_ci != 'true' && (steps.ci_profile.outputs.ci_profile == 'full' || steps.ci_profile.outputs.ci_profile == 'github_ci_only' || steps.ci_profile.outputs.ci_profile == 'ci_meta_only') }}";
    const PR_FULL_NON_JAVA_GATE =
      "${{ needs.classify_pr.outputs.skip_ci != 'true' && github.event_name == 'pull_request' && steps.ci_profile.outputs.ci_profile == 'full' && steps.ci_profile.outputs.scripts_unit != 'true' }}";
    const HELPER_TESTS_GATE =
      "${{ needs.classify_pr.outputs.skip_ci != 'true' && (steps.ci_profile.outputs.ci_profile == 'full' || steps.ci_profile.outputs.ci_profile == 'ci_meta_only') && steps.ci_profile.outputs.scripts_unit != 'true' && needs.classify_pr.outputs.run_ci_meta_tests != 'false' }}";
    const PROFILE_GATES = {
      [ratchetStep]: PR_FULL_NON_JAVA_GATE,
      [folderShapeStep]: PR_FULL_NON_JAVA_GATE,
      'Audit critical runtime dependencies': NON_JAVA_FULL_GATE,
      'Check lockfile': NON_JAVA_FULL_GATE,
      'Check package boundaries': NON_JAVA_FULL_GATE,
      'Install linters': CI_META_LINT_GATE,
      'Run ESLint': ESLINT_GATE,
      'Run actionlint': CI_META_LINT_GATE,
      'Run shellcheck and yamllint': CI_META_LINT_GATE,
      'Run Prettier': PRETTIER_GATE,
      'Run sensitive keyword linter': CI_META_LINT_GATE,
      'Run i18n check': NON_JAVA_FULL_GATE,
      'Generate Web Shell and VS Code companion notices': NON_JAVA_FULL_GATE,
      'Check Web Shell and VS Code companion notices are up-to-date':
        NON_JAVA_FULL_GATE,
      'Run .github/scripts helper tests': HELPER_TESTS_GATE,
    };
    for (const n of FULL_PAYLOAD) {
      const step = stepByName.get(n);
      expect(testNames.has(n), `${n} leaked back into test`).toBe(false);
      expect(String(step.if), `${n} gate drifted`).toBe(
        PROFILE_GATES[n] ?? FULL_GATE,
      );
      expect(
        String(step.run ?? ''),
        `${n} no longer runs its load-bearing command`,
      ).toContain(LOAD_BEARING_RUN[n]);
      // Containment says the command is present, not that its failure reaches
      // the job. The body guard is `|| true`/`|| :`, not a bare `||`: the
      // helper-tests retry legitimately uses `|| {`. Both stay inside this
      // loop — two non-payload steps set continue-on-error on purpose.
      expect(
        step['continue-on-error'],
        `${n} must not swallow its own failure`,
      ).toBeUndefined();
      expect(
        String(step.run ?? ''),
        `${n} swallows its exit status`,
      ).not.toMatch(/\|\|\s*(true|:)/);
    }
    expect(
      String(buildSteps.get('Check settings schema is up-to-date').run),
      'settings-schema gate lost its exit 1',
    ).toContain('exit 1');
    // The two deliberately-different gates, pinned as they are.
    expect(String(stepByName.get('Check workflow file size').if)).toBe(
      "${{ needs.classify_pr.outputs.skip_ci != 'true' }}",
    );
    expect(String(stepByName.get('GitHub CI helper checks').if)).toContain(
      "ci_profile == 'github_ci_only'",
    );
    expect(testNames.has('Check workflow file size')).toBe(false);
    expect(testNames.has('GitHub CI helper checks')).toBe(false);
  });

  it('classify_pr admits push in its event allowlist', () => {
    // `test` reads `needs.classify_pr.outputs.ubuntu_runner`. If classify_pr
    // stops accepting push, `test` still runs but that output is empty and
    // `fromJSON(... || '["ubuntu-latest"]')` silently demotes every
    // post-merge run to a scarce hosted runner.
    // Whole-literal, not a substring: `||`→`&&` anywhere in this allowlist
    // keeps every token in place while skipping classify_pr on a push. `test`
    // would still run (its own gate is `!cancelled()`-shaped), but with
    // `ubuntu_runner` empty it falls back through
    // `fromJSON(... || '["ubuntu-latest"]')` — every post-merge run silently
    // demoted to a scarce hosted runner, and `skip_ci`/`ci_profile` empty.
    expect(condOf('classify_pr')).toBe(
      "${{ github.event_name == 'pull_request' || github.event_name == 'merge_group' || github.event_name == 'workflow_dispatch' || github.event_name == 'push' }}",
    );
  });

  it('starts Linux shards on a PR only after lint and build pass', () => {
    expect(ci.jobs.test.needs).toEqual([
      'classify_pr',
      'test_build',
      'lint_and_static',
    ]);
    expect(condOf('test')).toBe(
      "${{ !cancelled() && github.event_name != 'schedule' && (github.event_name != 'pull_request' || (needs.test_build.result == 'success' && needs.lint_and_static.result == 'success')) }}",
    );
  });

  it('keeps a post-merge run to exactly its expected jobs', () => {
    // The mirror of the nightly assertion, through the same helper: a `push:`
    // trigger fires the whole workflow, so every other job must exclude push
    // outright or gate on an allowlist that cannot contain it. Otherwise a
    // merge quietly becomes a full CI run — desktop_shell's cargo build
    // included.
    assertEventReachesOnly('push', PUSH_JOBS);
  });

  it('checks out the commit the push reported, not the branch tip', () => {
    // `github.ref` resolves `refs/heads/main` at fetch time — a moving tip —
    // while the check run attaches to `github.sha`. Without a push arm the
    // lane can validate a tree it does not report on, and nothing detects it:
    // `Verify checkout includes expected head commit` is gated to
    // pull_request / merge_group, and its `merge-base --is-ancestor` check
    // passes for a newer tip regardless. Order matters as much as presence —
    // the arm has to sit before the `github.ref` fallback to ever be reached.
    for (const job of ['test', 'lint_and_static']) {
      const checkout = (ci.jobs[job].steps ?? []).find((s) =>
        String(s.uses ?? '').startsWith('actions/checkout'),
      );
      expect(checkout, job).toBeDefined();
      expect(String(checkout.with?.ref ?? ''), job).toBe(
        "${{ github.event.inputs.branch_ref || (github.event_name == 'pull_request' && github.event.pull_request.head.sha) || (github.event_name == 'merge_group' && github.event.merge_group.head_sha) || (github.event_name == 'push' && github.sha) || github.ref }}",
      );
    }
  });

  it('pins the two PR-only lanes to their whole checkout ref', () => {
    // Same order contract as above, for the two lanes that carry no push arm
    // and so cannot join that loop. Whole literal, not a substring: moving
    // `|| github.ref` ahead of the pull-request arm keeps every token in
    // place — `toContain(head.sha)` and `not.toContain('refs/pull/')` both
    // stay green — while the lane silently checks out the asynchronously
    // rebuilt merge ref this PR exists to avoid, and the ancestor guard still
    // passes because a newer merge tree contains the expected head.
    const expectedRefs = {
      web_shell_e2e_smoke:
        "${{ github.event.inputs.branch_ref || (github.event_name == 'pull_request' && github.event.pull_request.head.sha) || github.ref }}",
      integration_no_ak:
        "${{ (github.event_name == 'pull_request' && github.event.pull_request.head.sha) || (github.event_name == 'merge_group' && github.event.merge_group.head_sha) || github.ref }}",
    };
    for (const [job, ref] of Object.entries(expectedRefs)) {
      const checkout = (ci.jobs[job].steps ?? []).find((s) =>
        String(s.uses ?? '').startsWith('actions/checkout'),
      );
      expect(checkout, job).toBeDefined();
      expect(String(checkout.with?.ref ?? ''), job).toBe(ref);
    }
  });

  it('collects and uploads coverage only from the post-merge run', () => {
    // Coverage is switched on by QWEN_CI_COVERAGE, which the unit-test step
    // sets only for push (main): pull-request runs had no reader for the
    // reports and paid about a fifth of the suite's wall time collecting
    // them. The upload gate must agree with the switch, or a PR run uploads
    // an empty artifact and a push run collects reports nobody keeps.
    const run = stepOf('test', 'Run tests and generate reports');
    expect(run).toBeDefined();
    expect(String(run.env?.QWEN_CI_COVERAGE)).toBe(
      "${{ github.event_name == 'push' && '1' || '' }}",
    );
    const step = stepOf('test', 'Upload coverage reports');
    expect(step).toBeDefined();
    expect(String(step.if)).toBe(
      "${{ always() && needs.classify_pr.outputs.skip_ci != 'true' && steps.ci_profile.outputs.ci_profile == 'full' && github.event_name == 'push' }}",
    );
    // The pull-request coverage comment was the artifact's only reader; with
    // no PR-side reports it has nothing to post and must stay gone.
    expect(ci.jobs.post_coverage_comment).toBeUndefined();
  });

  it('scopes the concurrency group and keeps main uncancellable', () => {
    expect(String(ci.concurrency.group).trim()).toBe(
      "${{ github.workflow }}-${{ github.event_name }}-${{ github.event.pull_request.head.repo.full_name || github.repository }}-${{ github.event_name == 'push' && github.ref == 'refs/heads/main' && github.sha || github.head_ref || github.ref }}",
    );
    expect(String(ci.concurrency['cancel-in-progress']).trim()).toBe(
      "${{ github.ref != 'refs/heads/main' && !startsWith(github.ref, 'refs/heads/release/') }}",
    );
  });

  it.each([
    ['push', 'refs/heads/main', '', true],
    ['push', 'refs/heads/feat/e2e/example', '', false],
    ['push', 'refs/heads/release/example', '', false],
    ['schedule', 'refs/heads/main', '', false],
    ['workflow_dispatch', 'refs/heads/main', '', false],
    ['workflow_dispatch', 'refs/heads/release/example', '', false],
    ['pull_request', 'refs/pull/1/merge', 'feature', false],
    ['merge_group', 'refs/heads/gh-readonly-queue/main/pr-1', '', false],
  ])(
    'groups %s on %s without changing other events',
    (event, ref, headRef, perSha) => {
      const workflows = [ci];
      if (['push', 'schedule', 'workflow_dispatch'].includes(event)) {
        workflows.push(
          parse(readFileSync('.github/workflows/e2e.yml', 'utf8')),
        );
      }
      for (const workflow of workflows) {
        for (const sourceRepo of event === 'pull_request'
          ? ['one/fork', 'two/fork']
          : ['']) {
          for (const sha of ['a'.repeat(40), 'b'.repeat(40)]) {
            for (const attempt of [1, 2]) {
              const github = {
                workflow: workflow.name,
                repository: 'QwenLM/qwen-code',
                event_name: event,
                event: {
                  pull_request: { head: { repo: { full_name: sourceRepo } } },
                },
                ref,
                ref_name: ref.replace('refs/heads/', ''),
                head_ref: headRef,
                sha,
                run_id: attempt,
                run_attempt: attempt,
              };
              // Evaluate the actual YAML's string/boolean expressions. Exact
              // expression pins above and in e2e-workflow constrain this subset.
              const group = workflow.concurrency.group
                .trim()
                .replace(/\$\{\{(.*?)\}\}/g, (_, expression) =>
                  new Function('github', `return (${expression});`)(github),
                );
              const isCi = workflow === ci;
              const repoPart = isCi
                ? `${sourceRepo || github.repository}-`
                : '';
              const refPart = headRef || (isCi ? ref : github.ref_name);
              expect(group).toBe(
                `${workflow.name}-${event}-${repoPart}${perSha ? sha : refPart}`,
              );
            }
          }
        }
      }
    },
  );
});

describe('platform lanes — the retired sensitivity classifier', () => {
  it('is gone from the workflow, whole', () => {
    // Off with the pull-request trigger it fed: nothing consumes its output,
    // so a surviving job would spend a hosted runner per pull request on a
    // classification no gate reads — and a surviving reference would consult
    // a job that no longer exists. Deleted means deleted everywhere.
    expect(ci.jobs.classify_platform).toBeUndefined();
    expect(JSON.stringify(ci)).not.toContain('classify_platform');
  });

  it('keeps its classifier script tested for the restoration', () => {
    // The script layer stayed in place precisely so restoring the
    // pull-request trigger is a revert. A classifier that rotted untested in
    // the meantime would make that revert a regression instead.
    expect(ci.env.HELPER_TESTS).toContain(
      '.github/scripts/ci/classify-platform-sensitivity.test.mjs',
    );
    expect(ci.env.HELPER_TESTS).toContain(
      '.github/scripts/ci/classify-pr-profile.test.mjs',
    );
  });
});

describe('GitHub helper tests', () => {
  it('includes the precheck production and real-workflow suites on both lanes', () => {
    for (const suite of [
      '.github/scripts/pr-safety-precheck.test.mjs',
      '.github/scripts/pr-safety-precheck.workflow.test.mjs',
    ]) {
      expect(ci.env.HELPER_TESTS).toContain(suite);
      expect(ci.env.HELPER_TESTS_DEP_FREE).toContain(suite);
    }
  });

  it('includes the disk-pressure contract suite', () => {
    expect(ci.env.HELPER_TESTS).toContain(
      '.github/scripts/ci-disk-pressure.test.mjs',
    );
  });

  it('includes the host-load gate suite on both helper lanes', () => {
    // The gate is node-builtin-only, so the fast lane can run it too: it
    // decides whether a shard runs at all, and a gate that rotted untested
    // would refuse healthy hosts or admit the contended ones silently.
    expect(ci.env.HELPER_TESTS).toContain(
      '.github/scripts/check-host-load.test.mjs',
    );
    expect(ci.env.HELPER_TESTS_DEP_FREE).toContain(
      '.github/scripts/check-host-load.test.mjs',
    );
  });

  it('includes the isolated-netns wrapper suite on both helper lanes', () => {
    expect(ci.env.HELPER_TESTS).toContain(
      '.github/scripts/ci/run-in-isolated-netns.test.mjs',
    );
    expect(ci.env.HELPER_TESTS_DEP_FREE).toContain(
      '.github/scripts/ci/run-in-isolated-netns.test.mjs',
    );
  });

  it('bounds concurrency on every helper-test invocation', () => {
    const helperSteps = Object.values(ci.jobs)
      .flatMap((job) => job.steps ?? [])
      .filter((step) => String(step.run ?? '').includes('env.HELPER_TESTS'));
    expect(helperSteps).not.toHaveLength(0);
    for (const step of helperSteps) {
      // Split at each `node --test` occurrence, not per line: a second
      // invocation on the SAME line still gets its own segment.
      const invocations = String(step.run)
        .split(/(?=node --test)/)
        .filter((segment) => segment.startsWith('node --test'));
      expect(invocations, step.name).not.toHaveLength(0);
      for (const invocation of invocations) {
        const match = invocation.match(/--test-concurrency=(\d+)/);
        expect(match, step.name).not.toBeNull();
        const concurrency = Number(match[1]);
        expect(concurrency, step.name).toBeGreaterThanOrEqual(1);
        expect(concurrency, step.name).toBeLessThanOrEqual(4);
      }
    }
  });

  it('pins the dependency-free fast lane to concurrency 4', () => {
    // The dep-free fast lane is the path most fork PRs take, and its ~3x
    // wall-clock win is this PR's headline gain. The bound above (1..4)
    // accepts a silent revert to serial, so pin the exact value here or a
    // future edit gives the parallelization back without a red test.
    const step = Object.values(ci.jobs)
      .flatMap((job) => job.steps ?? [])
      .find((candidate) =>
        String(candidate.run ?? '').includes('env.HELPER_TESTS_DEP_FREE'),
      );
    expect(step, 'dep-free fast lane missing').toBeDefined();
    expect(String(step.run)).toContain(
      'node --test --test-concurrency=4 ${{ env.HELPER_TESTS_DEP_FREE }}',
    );
  });

  it('routes the battery tmpdir off the host /tmp tmpfs', () => {
    // #15965: e2e-build.test.mjs mkdtemps thousands of chunk files via
    // os.tmpdir(); on the ECS pool that defaulted to the shared /tmp tmpfs,
    // whose ~1M inode quota filled up and failed the lane with ENOSPC while
    // 202G of capacity stayed free. RUNNER_TEMP sits on the roomy data disk,
    // same routing the unit lanes already use (#10035).
    const step = (ci.jobs.lint_and_static.steps ?? []).find(
      (candidate) => candidate.name === 'Run .github/scripts helper tests',
    );
    expect(step, 'helper-tests step missing').toBeDefined();
    // Comments stripped: the rationale above the export names it too, so a pin
    // satisfied by prose would stay green with the routing commented out.
    const run = String(step.run)
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n');
    expect(run).toContain('export TMPDIR="${RUNNER_TEMP:-${TMPDIR:-/tmp}}"');
    expect(run.indexOf('export TMPDIR')).toBeLessThan(
      run.indexOf('node --test'),
    );
    // The routed dir is private to the run and reaped on exit: RUNNER_TEMP
    // itself is shared with every other job on the host.
    expect(run).toContain('mktemp -d "${TMPDIR}/helper-tests-XXXXXX"');
    expect(run).toContain('trap \'rm -rf "$HELPER_TMPDIR"\' EXIT');
  });

  it('retries the full-profile battery once against pool contention', () => {
    // #12772: the battery spawns real subprocess loops on the shared ECS
    // pool, and a push to main has no flaky-rerun patrol — one host hiccup
    // failed the lane on a CSS-only commit. The unit lane got VITEST_RETRY
    // for the same fleet condition (#10868); this lane retries inline. The
    // github_ci_only fast lane stays single-attempt: it runs only on PRs, so
    // a red check is visible to its author and manually re-runnable. (The
    // flaky-rerun patrol is PR-scoped but best-effort — do not rely on it.)
    const step = (ci.jobs.lint_and_static.steps ?? []).find(
      (candidate) => candidate.name === 'Run .github/scripts helper tests',
    );
    expect(step, 'helper-tests step missing').toBeDefined();
    const invocations =
      String(step.run).match(/node --test --test-concurrency=(\d+)/g) ?? [];
    expect(invocations).toHaveLength(2);
    // Retry falls back to serial execution to absorb contention flakes.
    expect(invocations[1]).toBe('node --test --test-concurrency=1');
    expect(String(step.run)).toContain('||');
    // The retry re-runs the SAME battery, not a cheaper subset.
    expect(String(step.run)).not.toContain('HELPER_TESTS_DEP_FREE');
    // The retry's exit status decides the step: nothing swallows it.
    expect(String(step.run)).not.toMatch(/\|\|\s*(true|:)/);
    expect(String(step.run).trimEnd().endsWith('}')).toBe(true);
    expect(step['continue-on-error']).toBeUndefined();
    // The warning fires only when the retry absorbed the flake, and names
    // the attempt-1 failures (the datum #12772 asked for).
    expect(String(step.run)).toMatch(/&&\s+echo "::warning::/);
    expect(String(step.run)).toMatch(
      /tee "\$\{RUNNER_TEMP\}\/helper-attempt1\.log"/,
    );
    expect(String(step.run)).toMatch(/::warning::.*\$\(/);
  });

  it('runs the dependency-free helper checks before the install prelude', () => {
    // The fast lane exists to give a github_ci_only PR actionlint/yamllint and
    // helper-test feedback without dependencies. #16899 widened the install
    // prelude to that profile too (it supplies the lockfile's Prettier), so a
    // helper step placed after the install inherits the failure mode it was
    // meant to survive: a broken install skips the checks entirely. Pin the
    // order, not just the presence — a step that exists but runs too late
    // reports nothing when it matters most.
    const steps = ci.jobs.lint_and_static.steps ?? [];
    const indexOf = (name) => steps.findIndex((step) => step.name === name);
    const helper = indexOf('GitHub CI helper checks');
    const install = indexOf('Install dependencies');
    const cacheReport = indexOf('Report npm cache usage (self-hosted)');
    expect(helper, 'GitHub CI helper checks is missing').toBeGreaterThan(-1);
    expect(install, 'Install dependencies is missing').toBeGreaterThan(-1);
    expect(cacheReport, 'npm cache report is missing').toBeGreaterThan(-1);
    expect(
      helper,
      'helper checks must run before Install dependencies',
    ).toBeLessThan(install);
    expect(
      helper,
      'helper checks must run before the npm cache report',
    ).toBeLessThan(cacheReport);
  });

  it('keeps the dependency-free fast lane off npm-package suites', () => {
    // The github_ci_only helper step stays dependency-free by contract: the
    // setup-node and install steps are gated on all three profiles (full,
    // docs_only, github_ci_only) to provide the lockfile's Prettier, but the
    // fast lane consumes nothing from that install, so every
    // suite it lists must import node: builtins only. Eleven of the suites
    // below import the `yaml` npm package, and `e2e-build.test.mjs` stays in
    // the full-profile battery for its `HELPER_TMPDIR` routing under #15965;
    // letting the fast lane run the full list made an
    // ECS-updater-only fork PR fail closed with ERR_MODULE_NOT_FOUND on a
    // fresh hosted runner (#10548 review R6-1). The full-profile helper step
    // still runs every suite after `npm ci`, and a push to main always
    // classifies `full`, so what the fast lane skips is re-checked there.
    const depFree = String(ci.env.HELPER_TESTS_DEP_FREE).trim();
    const fullSuites = String(ci.env.HELPER_TESTS).trim().split(/\s+/);
    expect(depFree).not.toBe('');
    expect(depFree).not.toBe('undefined');
    const depFreeSuites = depFree.split(/\s+/);
    for (const suite of depFreeSuites) {
      expect(fullSuites, suite).toContain(suite);
    }
    const fullOnlySuites = [
      '.github/scripts/classify-release-notes.test.mjs',
      '.github/scripts/resolve-sandbox-image.test.mjs',
      '.github/scripts/web-shell-visuals-publish.test.mjs',
      '.github/scripts/qwen-triage-workflow.test.mjs',
      '.github/scripts/assign-issue-owner.test.mjs',
      '.github/scripts/auto-minimize-spam.test.mjs',
      '.github/scripts/ci-runner-routing.test.mjs',
      '.github/scripts/ci-runner-routing.web-shell-visuals.test.mjs',
      '.github/scripts/assign-pr-owner.test.mjs',
      '.github/scripts/ci-disk-pressure.test.mjs',
      '.github/scripts/e2e-build.test.mjs',
      '.github/scripts/ecs-runner/review-scratch-cleanup.test.mjs',
    ];
    for (const suite of fullOnlySuites) {
      expect(depFreeSuites, suite).not.toContain(suite);
      expect(fullSuites, suite).toContain(suite);
    }
    // The fast lane must consume the dep-free list, not the full one. Select
    // it by its GATE, never by the list it already consumes: a step that
    // regressed back to env.HELPER_TESTS would drop out of a content-based
    // filter, and the hole the filter exists to catch would report green
    // (#10548 review R6-1 — the first version of this assertion filtered on
    // `HELPER_TESTS_DEP_FREE` and so pinned the incomplete fix in place while
    // the sibling `lint_and_static` step still ran the full list with nothing
    // installed).
    const fastLaneSteps = Object.entries(ci.jobs)
      .flatMap(([jobName, job]) =>
        (job.steps ?? []).map((step) => ({ jobName, step })),
      )
      .filter(
        ({ step }) =>
          String(step.if ?? '').includes("ci_profile == 'github_ci_only'") &&
          String(step.run ?? '').includes('node --test'),
      );
    // The fast lane has two steps of its own now, with different contracts.
    // Before the install it runs the dependency-free battery and nothing else;
    // after the install it may run suites that import npm packages, but must
    // name them rather than fall back to the whole list.
    const depFreeSteps = fastLaneSteps.filter(({ step }) =>
      String(step.run).includes('env.HELPER_TESTS_DEP_FREE'),
    );
    const installedSteps = fastLaneSteps.filter(
      ({ step }) => !String(step.run).includes('env.HELPER_TESTS_DEP_FREE'),
    );
    // One job owns the fast lane's pre-install battery; a second copy is
    // duplicated lint bootstrap and, when it shares the name, a byte-identity
    // break against the shared prelude guard above.
    expect(depFreeSteps).toHaveLength(1);
    for (const { jobName, step } of depFreeSteps) {
      const where = `${jobName}/${step.name}`;
      expect(String(step.run), where).toContain('env.HELPER_TESTS_DEP_FREE');
      // Strip the dep-free name first: `env.HELPER_TESTS` is a substring of
      // `env.HELPER_TESTS_DEP_FREE`, so an unstripped check is vacuous.
      expect(
        String(step.run).replaceAll('HELPER_TESTS_DEP_FREE', ''),
        where,
      ).not.toContain('env.HELPER_TESTS');
    }
    // The post-install additions name their suites. `check-lint-gate-freshness`
    // is one of them: it parses ci.yml with `yaml`, so it cannot run on the
    // dependency-free path, and the profile that most often selects this lane
    // is exactly the one a PR editing that script receives.
    expect(installedSteps).toHaveLength(1);
    for (const { jobName, step } of installedSteps) {
      const where = `${jobName}/${step.name}`;
      expect(String(step.run), where).toContain(
        '.github/scripts/check-lint-gate-freshness.test.mjs',
      );
      expect(String(step.run), where).not.toContain('HELPER_TESTS_DEP_FREE');
      expect(String(step.run), where).not.toContain('env.HELPER_TESTS');
      const job = ci.jobs[jobName];
      const names = job.steps.map((candidate) => candidate.name);
      expect(
        names.indexOf(step.name),
        `${where}: the suite needs the install, so it must run after it`,
      ).toBeGreaterThan(names.indexOf('Install dependencies'));
    }
  });
});

describe('platform lanes — a failing nightly is visible', () => {
  it('files an issue when the scheduled CI run fails on main', () => {
    // A nightly nobody is told about is the same silence the merge-queue gate
    // produced: the run goes red on a branch nobody watches and the lane is
    // effectively off again.
    const wr = (failureIssue[true] ?? failureIssue['on']).workflow_run;
    expect(wr.workflows).toContain('Qwen Code CI');
    // Both sides of the binding: `workflow_run.workflows` matches the watched
    // workflow's `name:`, so renaming ci.yml silently unhooks the watcher and
    // the nightly goes back to failing where nobody is told.
    expect(ci.name).toBe('Qwen Code CI');
    // `workflow_run.workflows` matches the watched workflow's `name:` key:
    // pin the coupling itself, so renaming ci.yml's name fails here instead
    // of silently stopping the nightly's workflow_run events.
    expect(wr.workflows).toContain(ci.name);
    const cond = String(failureIssue.jobs.analyze.if);
    expect(cond).toContain("workflow_run.event == 'schedule'");
    expect(cond).toContain("workflow_run.head_branch == 'main'");
    // The gate admits failure and timeout-backed cancelled runs (#16272); the
    // live step discriminates a real timeout from a concurrency supersede.
    expect(cond).toContain(
      'contains(fromJSON(\'["failure","cancelled"]\'), github.event.workflow_run.conclusion)',
    );
    expect(cond).toContain(
      "github.event.workflow.name == 'Managed Agent gate' && github.event.workflow_run.conclusion == 'failure'",
    );
  });
});

describe('run-local pnpm cache startup', () => {
  const install = ci.jobs.test.steps.find(
    (step) => step.name === 'Install dependencies',
  );
  const version = JSON.parse(
    readFileSync('package.json', 'utf8'),
  ).packageManager.match(/^pnpm@([^+]+)/)[1];
  // Exercise installation without the unrelated Linux disk sampler.
  const [, commandChain] = install.run.split(/\ntrap [^\n]*\n/);

  for (const scenario of [
    {
      name: 'recreates a broken run-local cache before installing',
      local: true,
      healthy: false,
      succeeds: true,
    },
    {
      name: 'recreates a healthy run-local cache before installing',
      local: true,
      healthy: true,
      succeeds: true,
    },
    {
      name: 'fails installation when the fresh package manager is unavailable',
      local: true,
      healthy: false,
      bootstrapFails: true,
      succeeds: false,
    },
    {
      name: 'leaves a broken shared cache untouched',
      local: false,
      healthy: false,
      succeeds: false,
    },
    {
      name: 'installs from a healthy shared cache without rewriting it',
      local: false,
      healthy: true,
      succeeds: true,
    },
  ]) {
    it(scenario.name, () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'pnpm-startup-')));
      const runnerTemp = join(root, 'runner-temp');
      const home = scenario.local
        ? `${runnerTemp}/qwen-ci-corepack`
        : join(root, 'shared-corepack');
      const cache = join(home, 'v1', 'pnpm', version);
      const entry = join(cache, 'bin', 'pnpm.mjs');
      const bin = join(root, 'bin');
      const seed = join(root, 'pnpm.mjs');
      const marker = join(root, 'installed');
      const trace = join(root, 'trace.jsonl');
      const oldEntryMarker = join(root, 'old-entry-ran');
      const sentinel = join(root, 'bystander');
      const cacheNeighbor = join(home, 'v1', 'pnpm', 'other-version');
      try {
        mkdirSync(join(cache, 'bin'), { recursive: true });
        mkdirSync(runnerTemp, { recursive: true });
        mkdirSync(bin);
        writeFileSync(
          join(cache, '.corepack'),
          '{"bin":{"pnpm":"bin/pnpm.mjs"}}',
        );
        writeFileSync(sentinel, 'keep');
        writeFileSync(cacheNeighbor, 'old-cache');
        writeFileSync(
          seed,
          String.raw`
import { appendFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(process.env.FIXTURE_TRACE, JSON.stringify({ stage: 'pnpm', args }) + '\n');
if (args.length === 1 && args[0] === '--version') {
  console.log(process.env.FIXTURE_PINNED_VERSION);
} else if (JSON.stringify(args) === JSON.stringify(['install', '--frozen-lockfile', '--prefer-offline', '--reporter=append-only'])) {
  writeFileSync(process.env.FIXTURE_INSTALL_MARKER, 'installed');
} else {
  process.exit(2);
}
`,
        );
        if (scenario.healthy) {
          writeFileSync(
            entry,
            `${readFileSync(seed, 'utf8')}\nwriteFileSync(process.env.FIXTURE_OLD_ENTRY_MARKER, 'ran');\n`,
          );
        }
        writeFileSync(
          join(bin, 'corepack'),
          String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = fs.realpathSync(process.env.FIXTURE_ROOT);
const configuredHome = path.resolve(process.env.COREPACK_HOME);
const parent = fs.realpathSync(path.dirname(configuredHome));
if (parent !== root && !parent.startsWith(root + path.sep)) throw new Error('Not a private fixture parent');
fs.mkdirSync(configuredHome, { recursive: true });
const home = fs.realpathSync(configuredHome);
if (!home.startsWith(root + path.sep)) throw new Error('Not a private fixture');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FIXTURE_TRACE, JSON.stringify({ stage: 'corepack', args }) + '\n');
if (args[0] !== 'pnpm') throw new Error('Unexpected package manager');
const cache = path.join(home, 'v1', 'pnpm', process.env.FIXTURE_PINNED_VERSION);
const entry = path.join(cache, 'bin', 'pnpm.mjs');
if (!fs.existsSync(cache)) {
  fs.appendFileSync(process.env.FIXTURE_TRACE, JSON.stringify({ stage: 'hydrate' }) + '\n');
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(path.join(cache, '.corepack'), '{"bin":{"pnpm":"bin/pnpm.mjs"}}');
  if (process.env.FIXTURE_BOOTSTRAP_FAILS !== '1') fs.copyFileSync(process.env.FIXTURE_SEED, entry);
}
const result = spawnSync(process.execPath, [entry, ...args.slice(1)], { stdio: 'inherit' });
process.exit(result.status ?? 1);
`,
        );
        chmodSync(join(bin, 'corepack'), 0o755);
        writeFileSync(
          join(bin, 'corepack.cmd'),
          `@"${process.execPath}" "%~dp0corepack" %*\r\n`,
        );
        const before = statSync(cache).ino;
        const run = () =>
          execFileSync('bash', ['-e', '-o', 'pipefail', '-c', commandChain], {
            cwd: process.cwd(),
            env: {
              ...process.env,
              PATH: `${bin}${delimiter}${process.env.PATH}`,
              COREPACK_ENABLE_NETWORK: '0',
              COREPACK_HOME: home,
              RUNNER_TEMP: runnerTemp,
              FIXTURE_ROOT: root,
              FIXTURE_TRACE: trace,
              FIXTURE_OLD_ENTRY_MARKER: oldEntryMarker,
              FIXTURE_PINNED_VERSION: version,
              FIXTURE_INSTALL_MARKER: marker,
              FIXTURE_SEED: seed,
              FIXTURE_BOOTSTRAP_FAILS: scenario.bootstrapFails ? '1' : '0',
            },
            stdio: 'pipe',
          });
        expect(commandChain).toBeTruthy();
        if (scenario.succeeds) expect(run).not.toThrow();
        else expect(run).toThrow();
        expect(existsSync(marker)).toBe(scenario.succeeds);
        expect(readFileSync(sentinel, 'utf8')).toBe('keep');
        expect(existsSync(cacheNeighbor)).toBe(!scenario.local);
        expect(existsSync(oldEntryMarker)).toBe(
          !scenario.local && scenario.healthy,
        );
        const installArgs = [
          'install',
          '--frozen-lockfile',
          '--prefer-offline',
          '--reporter=append-only',
        ];
        const events = readFileSync(trace, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
        expect(events).toEqual([
          { stage: 'corepack', args: ['pnpm', ...installArgs] },
          ...(scenario.local ? [{ stage: 'hydrate' }] : []),
          ...(scenario.succeeds ? [{ stage: 'pnpm', args: installArgs }] : []),
        ]);
        if (!scenario.local) {
          expect(statSync(cache).ino).toBe(before);
          expect(readFileSync(join(cache, '.corepack'), 'utf8')).toBe(
            '{"bin":{"pnpm":"bin/pnpm.mjs"}}',
          );
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
