// Runner-routing regression guards for ci.yml, serve-ab.yml, e2e.yml, the
// qwen-autofix.yml scan lane, the trusted-PR lanes of #13245, and the
// control-plane jobs that run no PR code.
//
// classify_pr's own runner is association-gated ECS (kill-switch excepted):
// a pull_request run executes the PR's own YAML, so the clause is throughput
// policy, not an enforceable trust boundary. The policy is stated once, in
// docs/design/2026-10-31-lint-static-ecs-routing.md; this file pins its shape —
// including the repository-name guard, which keeps a fork named `qwen-code`
// from being sent to a pool it cannot reach.
// The association routing for DOWNSTREAM lanes lives in the `pick_runner`
// shell step, which publishes `ubuntu_runner` (association-gated) and
// `lint_runner` (untrusted forks use the disposable ARM64 pool). The matrix below
// pins the gate's association-gated routing AND that ubuntu_runner keeps the
// association gate for the test/integration lanes.
//
// test_windows carries a deliberately different policy. A pull_request run
// executes the workflow YAML from the PR's own merge commit, so any trust
// clause a PR can read it can also rewrite. The matrix evaluates the real
// expression text and asserts the only enforceable shape: every pull request
// stays hosted, and only upstream queue, schedule and dispatch runs reach the
// persistent pool.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const workflowsDir = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'workflows',
);
const ciDoc = parse(readFileSync(join(workflowsDir, 'ci.yml'), 'utf8'));
const serveAbDoc = parse(
  readFileSync(join(workflowsDir, 'serve-ab.yml'), 'utf8'),
);

const TRUSTED = ['OWNER', 'MEMBER', 'COLLABORATOR'];
const ECS = '["self-hosted", "linux", "x64", "ecs-qwen"]';
const HOSTED = '["ubuntu-latest"]';
const WIN_ECS = ['self-hosted', 'Windows', 'X64', 'ecs-win'];
const WIN_HOSTED = ['windows-2022'];

const classifyRunsOn = String(ciDoc.jobs.classify_pr['runs-on']);
const windowsRunsOn = String(ciDoc.jobs.test_windows['runs-on']);
const pickRunner = ciDoc.jobs.classify_pr.steps.find(
  (s) => s.id === 'pick_runner',
);

// GitHub expression semantics for the runs-on expressions, restricted to
// the routing-relevant inputs: contains(list, '') is false, a missing
// pull_request (merge_group / dispatch) yields '' for both head.repo and
// author_association.

// Evaluates a real `runs-on` expression text with the routing inputs
// substituted, leaving only the &&/||/parenthesis skeleton — which matches
// GitHub's operator semantics closely enough for this fixed shape: both
// return the winning operand, and the winning operand is a fromJSON runner
// label, unwrapped here to the array it names. Any term the substitutions
// do not recognise fails loud, so an edited expression is re-read here
// instead of silently outgrowing the matrix.
// Substitutes the routing inputs into a real workflow expression and evaluates
// the remaining &&/||/parenthesis skeleton. Shared by every runs-on matrix and
// the routed `timeout-minutes` ceilings, so a lane and its ceiling are priced
// by the same terms: a ceiling that stops matching its selector fails here.
function evalExpression(
  expression,
  {
    ecsDisabled,
    eventName,
    sameRepo,
    assoc,
    repoName = 'QwenLM/qwen-code',
    dispatchRunner = 'self-hosted',
    verifiedWrite = false,
    matrixOs,
  },
) {
  const hasPullRequestPayload =
    eventName === 'pull_request' ||
    eventName === 'pull_request_target' ||
    eventName === 'pull_request_review' ||
    eventName === 'pull_request_review_comment';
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
      /github\.event_name == 'merge_group'/,
      String(eventName === 'merge_group'),
    ],
    [/github\.event_name == 'push'/, String(eventName === 'push')],
    [
      /github\.event_name == 'issue_comment'/,
      String(eventName === 'issue_comment'),
    ],
    [
      /github\.event_name == 'pull_request_review_comment'/,
      String(eventName === 'pull_request_review_comment'),
    ],
    [
      /github\.event_name == 'pull_request_review'/,
      String(eventName === 'pull_request_review'),
    ],
    [
      /github\.event_name == 'workflow_dispatch'/,
      String(eventName === 'workflow_dispatch'),
    ],
    // Longest term first as a convention; both patterns are quote-anchored
    // (the closing quote is part of each regex), so neither can match
    // inside the other and the substitution order is behaviorally inert.
    [
      /github\.event_name != 'pull_request_review'/,
      String(eventName !== 'pull_request_review'),
    ],
    [
      /github\.event_name != 'pull_request_target'/,
      String(eventName !== 'pull_request_target'),
    ],
    [
      /github\.event_name != 'pull_request'/,
      String(eventName !== 'pull_request'),
    ],
    [
      /github\.event_name == 'pull_request'/,
      String(eventName === 'pull_request'),
    ],
    [
      /github\.repository == 'QwenLM\/qwen-code'/,
      String(repoName === 'QwenLM/qwen-code'),
    ],
    [
      /github\.event\.inputs\.linux_runner != 'hosted'/,
      String(dispatchRunner !== 'hosted'),
    ],
    [
      /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/,
      String(sameRepo),
    ],
    [
      /github\.event\.pull_request\.head\.repo\.full_name != github\.repository/,
      String(!sameRepo),
    ],
    [
      /needs\.(?:precheck-pr|authorize)\.outputs\.verified_write_permission == 'true'/,
      String(verifiedWrite),
    ],
    // review-trust classifies the resolved PR head, including on comment events.
    [/needs\.review-trust\.outputs\.untrusted != 'true'/, String(sameRepo)],
    [/github\.event\.pull_request(?!\.)/, String(hasPullRequestPayload)],
    [
      /contains\(fromJSON\('\["OWNER","MEMBER","COLLABORATOR"\]'\), github\.event\.pull_request\.author_association\)/,
      String(TRUSTED.includes(assoc)),
    ],
    [
      /github\.repository == 'QwenLM\/qwen-code'/,
      String(repoName === 'QwenLM/qwen-code'),
    ],
    [
      /github\.event\.inputs\.linux_runner != 'hosted'/,
      String(dispatchRunner !== 'hosted'),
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

// Executes the real pick_runner shell with the same inputs and returns the
// selected runners exactly as CI would publish them.
function runPickRunnerOutputs({
  repoName = 'QwenLM/qwen-code',
  ecsDisabled,
  sameRepo,
  assoc,
  eventName,
  dispatch,
  fleet,
}) {
  const tmp = mkdtempSync(join(tmpdir(), 'pick-runner-'));
  const outputFile = join(tmp, 'github_output');
  const result = spawnSync('bash', ['-c', pickRunner.run], {
    env: {
      GITHUB_REPOSITORY: repoName,
      SAME_REPO: sameRepo ? 'true' : 'false',
      AUTHOR_ASSOCIATION: assoc,
      ECS_DISABLED: ecsDisabled ? 'true' : '',
      EVENT_NAME: eventName,
      LINUX_RUNNER_FLEET: fleet ?? '',
      DISPATCH_LINUX_RUNNER: dispatch ?? '',
      GITHUB_OUTPUT: outputFile,
    },
    encoding: 'utf8',
  });
  const outputs = existsSync(outputFile)
    ? readFileSync(outputFile, 'utf8')
    : '';
  rmSync(tmp, { recursive: true, force: true });
  assert.equal(result.status, 0, `pick_runner failed: ${result.stderr}`);
  const select = (prefix) => {
    const line = result.stdout.split('\n').find((l) => l.startsWith(prefix));
    assert.ok(line, `no selection in pick_runner output: ${result.stdout}`);
    return line.slice(prefix.length);
  };
  const ubuntuRunner = select('Selected Linux runner: ');
  const lintRunner = select('Selected lint runner: ');
  // The stdout echo and the published output must agree — a rename of the
  // GITHUB_OUTPUT key would otherwise pass the echo parse and break every
  // downstream runs-on at runtime.
  assert.ok(
    outputs.split('\n').includes(`ubuntu_runner=${ubuntuRunner}`),
    `ubuntu_runner not published: ${outputs}`,
  );
  assert.ok(
    outputs.split('\n').includes(`lint_runner=${lintRunner}`),
    `lint_runner not published: ${outputs}`,
  );
  const prTest = outputs
    .split('\n')
    .find((line) => line.startsWith('pr_test_runner='));
  assert.ok(prTest, 'pr_test_runner not published');
  return {
    ubuntuRunner,
    lintRunner,
    prTestRunner: prTest.slice('pr_test_runner='.length),
  };
}

function runPickRunner(inputs) {
  return runPickRunnerOutputs(inputs).ubuntuRunner;
}

const ASSOCIATIONS = [
  ...TRUSTED,
  'CONTRIBUTOR',
  'FIRST_TIME_CONTRIBUTOR',
  'FIRST_TIMER',
  'NONE',
  '',
];

describe('ci.yml classify_pr runner routing', () => {
  it('the gate routes trusted authors and same-repo to ECS; untrusted forks stay hosted', () => {
    // Pins the DEFAULT routing (the header carries the threat model): trusted
    // associations and same-repo PRs land on ECS, everything else stays hosted
    // — not a boundary a fork cannot cross. The kill-switch wins for everyone.
    for (const sameRepo of [true, false]) {
      for (const assoc of ASSOCIATIONS) {
        const isTrusted = sameRepo || TRUSTED.includes(assoc);
        assert.deepEqual(
          evalRunsOn(classifyRunsOn, {
            ecsDisabled: false,
            eventName: 'pull_request',
            sameRepo,
            assoc,
          }),
          JSON.parse(isTrusted ? ECS : HOSTED),
          `gate sameRepo=${sameRepo} assoc='${assoc}' must ${isTrusted ? 'reach ECS' : 'stay hosted'}`,
        );
        assert.deepEqual(
          evalRunsOn(classifyRunsOn, {
            ecsDisabled: true,
            eventName: 'pull_request',
            sameRepo,
            assoc,
          }),
          JSON.parse(HOSTED),
          `kill-switch must revert the gate (assoc='${assoc}')`,
        );
      }
    }
    // dispatch reaches ECS too ("the merge queue, pushes to main, and dispatch"
    // above). An earlier revision of this PR gated on the PR clauses alone, so
    // dispatch — whose github.event.pull_request is empty — fell to hosted.
    // Only users with write access can dispatch, and they already reach ECS via
    // same-repo PRs and push, so this adds no reachability (unchanged vs base).
    for (const assoc of ['', 'NONE', 'OWNER']) {
      assert.deepEqual(
        evalRunsOn(classifyRunsOn, {
          ecsDisabled: false,
          eventName: 'workflow_dispatch',
          sameRepo: false,
          assoc,
        }),
        JSON.parse(ECS),
        `dispatch (assoc='${assoc}') must reach ECS`,
      );
    }
    assert.deepEqual(
      evalRunsOn(classifyRunsOn, {
        ecsDisabled: true,
        eventName: 'workflow_dispatch',
        sameRepo: false,
        assoc: 'OWNER',
      }),
      JSON.parse(HOSTED),
      'dispatch kill-switch must revert to hosted',
    );
    // A maintainer who asks for hosted gets hosted here too: `pick_runner`
    // treats the `linux_runner` input as authoritative for the downstream
    // lanes, and a gate that ignored it would sit on the pool the maintainer
    // just drained. (The arm64 option is a residual with no bound: the gate has
    // no arm64 labels, so it asks the x64 pool, and `timeout-minutes` cannot
    // cover the wait because its clock starts only at pickup — with no x64
    // runner online, `classify_pr` queues unbounded.)
    assert.deepEqual(
      evalRunsOn(classifyRunsOn, {
        ecsDisabled: false,
        eventName: 'workflow_dispatch',
        sameRepo: false,
        assoc: '',
        dispatchRunner: 'hosted',
      }),
      JSON.parse(HOSTED),
      'dispatch with linux_runner=hosted must stay hosted',
    );
    // Only THIS repository. A fork named `qwen-code` satisfies
    // `head.repo.full_name == github.repository`, and without the name guard it
    // routes to a pool it cannot reach: classify_pr never finishes, so no lane
    // gets a verdict at all.
    assert.deepEqual(
      evalRunsOn(classifyRunsOn, {
        ecsDisabled: false,
        eventName: 'pull_request',
        sameRepo: true,
        assoc: 'OWNER',
        repoName: 'alice/qwen-code',
      }),
      JSON.parse(HOSTED),
      'a fork named qwen-code must not reach the pool',
    );
    // merge_group has an empty PR context too. Pin it against the gate's own
    // runs-on — the pick_runner shell tests below cover the downstream lanes,
    // not this expression. Without these rows, deleting the merge_group clause
    // silently demotes the queue to hosted with every test still green.
    for (const ecsDisabled of [false, true]) {
      assert.deepEqual(
        evalRunsOn(classifyRunsOn, {
          ecsDisabled,
          eventName: 'merge_group',
          sameRepo: false,
          assoc: '',
        }),
        JSON.parse(ecsDisabled ? HOSTED : ECS),
        `merge_group (ecsDisabled=${ecsDisabled})`,
      );
    }
  });

  it('only write-access associations leave the hosted pool', () => {
    for (const assoc of ['CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'NONE', '']) {
      assert.equal(
        runPickRunner({
          ecsDisabled: false,
          sameRepo: false,
          assoc,
          eventName: 'pull_request',
        }),
        HOSTED,
        `assoc '${assoc}' must stay hosted`,
      );
    }
    for (const assoc of TRUSTED) {
      assert.equal(
        runPickRunner({
          ecsDisabled: false,
          sameRepo: false,
          assoc,
          eventName: 'pull_request',
        }),
        ECS,
        `assoc '${assoc}' must route to ECS`,
      );
    }
  });

  it('merge queue and explicit dispatch still reach ECS; the kill-switch wins', () => {
    assert.equal(
      runPickRunner({
        ecsDisabled: false,
        sameRepo: false,
        assoc: '',
        eventName: 'merge_group',
      }),
      ECS,
    );
    assert.equal(
      runPickRunner({
        ecsDisabled: false,
        sameRepo: false,
        assoc: '',
        eventName: 'workflow_dispatch',
        dispatch: 'self-hosted',
      }),
      ECS,
    );
    assert.equal(
      runPickRunner({
        ecsDisabled: true,
        sameRepo: true,
        assoc: 'OWNER',
        eventName: 'pull_request',
      }),
      HOSTED,
      'kill-switch must revert even trusted runs to hosted',
    );
  });

  it('keeps all three downstream runners hosted inside a fork', () => {
    const repoName = 'alice/qwen-code';
    const arm64 = '["self-hosted", "linux", "arm64"]';
    const dispatch = 'workflow_dispatch';
    const all = (r) => ({ ubuntuRunner: r, lintRunner: r, prTestRunner: r });
    for (const [expected, inputs] of [
      [ECS, { eventName: 'pull_request', sameRepo: true, assoc: 'OWNER' }],
      [ECS, { eventName: 'push' }],
      [ECS, { eventName: 'merge_group' }],
      [ECS, { eventName: dispatch, dispatch: 'self-hosted' }],
      [arm64, { eventName: 'push', fleet: 'arm64' }],
      [arm64, { eventName: dispatch, dispatch: 'self-hosted-arm64' }],
    ]) {
      assert.deepEqual(runPickRunnerOutputs(inputs), all(expected));
      assert.deepEqual(
        runPickRunnerOutputs({ ...inputs, repoName }),
        all(HOSTED),
        inputs.eventName,
      );
    }
    const untrusted = { repoName, eventName: 'pull_request', assoc: 'NONE' };
    assert.deepEqual(runPickRunnerOutputs(untrusted), all(HOSTED));
  });

  it('routes the push classifier and downstream jobs to the same pool', () => {
    for (const ecsDisabled of [false, true]) {
      const inputs = {
        ecsDisabled,
        sameRepo: false,
        assoc: '',
        eventName: 'push',
      };
      const expected = ecsDisabled ? HOSTED : ECS;
      assert.deepEqual(
        evalRunsOn(classifyRunsOn, inputs),
        JSON.parse(expected),
      );
      assert.equal(runPickRunner(inputs), expected);
    }
  });

  it('the gate expression requires trusted author or same-repo for self-hosted', () => {
    // Structural pins for the DEFAULT routing: the gate keeps the association
    // and head-repo clauses so unreviewed forks stay off the pool by default —
    // throughput policy, not a fence (a fork can rewrite this whole YAML in the
    // same diff; see the header). The kill-switch must stay as an escape hatch.
    assert.match(classifyRunsOn, /author_association/);
    assert.match(classifyRunsOn, /head\.repo\.full_name/);
    assert.match(
      classifyRunsOn,
      /vars\.MAINTAINER_ECS_RUNNER_DISABLED != 'true'/,
    );
    assert.match(classifyRunsOn, /ecs-qwen/);
  });
});

describe('ci.yml lint_runner routing', () => {
  const ARM = '["self-hosted", "linux", "arm64"]';
  const lintRunner = (inputs) => runPickRunnerOutputs(inputs).lintRunner;

  // The disposable-pool config and the CI selectors are one contract: a label
  // rename on either side leaves every fork PR queued forever with no failed
  // check to point at. Pin them together (#16551 review).
  it('publishes exactly the labels the disposable-pool config registers', () => {
    const config = JSON.parse(
      readFileSync(
        join(
          workflowsDir,
          '..',
          '..',
          'scripts',
          'ci',
          'ephemeral-runner',
          'config.example.json',
        ),
        'utf8',
      ),
    );
    const fork = runPickRunnerOutputs({
      eventName: 'pull_request',
      sameRepo: false,
      assoc: 'NONE',
    });
    assert.deepEqual(JSON.parse(fork.prTestRunner), config.labels);
    assert.deepEqual(JSON.parse(fork.lintRunner), config.labels);
  });

  it('routes untrusted fork lint to the disposable pool without variables', () => {
    for (const sameRepo of [true, false]) {
      for (const assoc of ASSOCIATIONS) {
        assert.equal(
          lintRunner({
            ecsDisabled: false,
            sameRepo,
            assoc,
            eventName: 'pull_request',
          }),
          sameRepo || TRUSTED.includes(assoc)
            ? ECS
            : '["self-hosted", "ecs-qwen-ephemeral"]',
          `lint sameRepo=${sameRepo} assoc='${assoc}'`,
        );
      }
    }
  });

  it('keeps the kill-switch and hosted-fleet overrides', () => {
    for (const assoc of ASSOCIATIONS) {
      assert.equal(
        lintRunner({
          ecsDisabled: true,
          sameRepo: true,
          assoc,
          eventName: 'pull_request',
        }),
        HOSTED,
        'kill-switch must revert even lint to hosted',
      );
      assert.equal(
        lintRunner({
          ecsDisabled: false,
          sameRepo: false,
          assoc,
          eventName: 'pull_request',
          fleet: 'hosted',
        }),
        HOSTED,
        'LINUX_RUNNER_FLEET=hosted must keep lint hosted',
      );
    }
  });

  it('follows the arm64 fleet selector', () => {
    assert.equal(
      lintRunner({
        ecsDisabled: false,
        sameRepo: false,
        assoc: 'MEMBER',
        eventName: 'pull_request',
        fleet: 'arm64',
      }),
      ARM,
    );
  });

  it('inherits ubuntu_runner on non-PR events and dispatch inputs', () => {
    for (const eventName of ['merge_group', 'push']) {
      assert.equal(
        lintRunner({
          ecsDisabled: false,
          sameRepo: false,
          assoc: '',
          eventName,
        }),
        ECS,
      );
    }
    assert.equal(
      lintRunner({
        ecsDisabled: false,
        sameRepo: false,
        assoc: '',
        eventName: 'workflow_dispatch',
        dispatch: 'self-hosted',
      }),
      ECS,
    );
    assert.equal(
      lintRunner({
        ecsDisabled: false,
        sameRepo: false,
        assoc: '',
        eventName: 'workflow_dispatch',
        dispatch: 'hosted',
      }),
      HOSTED,
    );
    assert.equal(
      lintRunner({
        ecsDisabled: true,
        sameRepo: false,
        assoc: '',
        eventName: 'workflow_dispatch',
        dispatch: 'self-hosted',
      }),
      HOSTED,
    );
  });

  it('classify_pr publishes lint_runner from pick_runner', () => {
    assert.equal(
      ciDoc.jobs.classify_pr.outputs.lint_runner,
      '${{ steps.pick_runner.outputs.lint_runner }}',
    );
  });

  it('lint_and_static consumes lint_runner for runs-on and timeout', () => {
    assert.equal(
      String(ciDoc.jobs.lint_and_static['runs-on']),
      '${{ fromJSON(needs.classify_pr.outputs.lint_runner || \'["ubuntu-latest"]\') }}',
    );
    assert.match(
      String(ciDoc.jobs.lint_and_static['timeout-minutes']),
      /needs\.classify_pr\.outputs\.lint_runner/,
    );
  });

  it('keeps both outputs on one fleet ladder', () => {
    // The lint arm assigns from the same resolved fleet labels as
    // ubuntu_runner; a fleet value neither models must not split them when
    // the trust clause is satisfied (a second literal ladder drifts silently
    // because the timeout reads lint_runner and still reports a pool ceiling).
    for (const fleet of ['', 'x64', 'arm64', 'future-fleet']) {
      const out = runPickRunnerOutputs({
        ecsDisabled: false,
        sameRepo: true,
        assoc: 'NONE',
        eventName: 'pull_request',
        fleet,
      });
      assert.equal(out.lintRunner, out.ubuntuRunner, `fleet='${fleet}'`);
    }
  });
});

describe('ci.yml disposable runner routing', () => {
  it('selects the formal ARM64 pool when repository variables are empty', () => {
    const selected = runPickRunnerOutputs({
      eventName: 'pull_request',
      sameRepo: false,
      assoc: 'NONE',
    });
    const arm = '["self-hosted", "ecs-qwen-ephemeral"]';
    assert.equal(selected.prTestRunner, arm);
    assert.equal(selected.lintRunner, arm);
    assert.equal(selected.ubuntuRunner, HOSTED);
    const genericArm = JSON.parse(
      runPickRunnerOutputs({
        eventName: 'workflow_dispatch',
        dispatch: 'self-hosted-arm64',
      }).ubuntuRunner,
    );
    assert.equal(
      genericArm.every((label) => JSON.parse(arm).includes(label)),
      false,
      'generic ARM64 jobs must not match the disposable pool',
    );
    assert.equal(pickRunner.env.EPHEMERAL_ENABLED, undefined);
    assert.equal(pickRunner.env.EPHEMERAL_ARCH, undefined);
    assert.equal(
      existsSync(join(workflowsDir, 'ephemeral-runner-smoke.yml')),
      false,
    );
    assert.equal(
      existsSync(join(workflowsDir, 'ci-runner-routing.yml')),
      false,
    );
    const example = JSON.parse(
      readFileSync(
        join(
          dirname(fileURLToPath(import.meta.url)),
          '..',
          '..',
          'scripts',
          'ci',
          'ephemeral-runner',
          'config.example.json',
        ),
        'utf8',
      ),
    );
    assert.deepEqual(
      example.labels,
      JSON.parse(arm),
      'the example runner registration must match the fork routing selector',
    );
  });
  it('routes only untrusted fork jobs to the disposable pool', () => {
    const ephemeral = '["self-hosted", "ecs-qwen-ephemeral"]';
    for (const eventName of [
      'pull_request',
      'push',
      'merge_group',
      'workflow_dispatch',
    ]) {
      for (const sameRepo of [true, false]) {
        for (const assoc of ASSOCIATIONS) {
          for (const ecsDisabled of [true, false]) {
            for (const fleet of ['', 'hosted', 'arm64']) {
              const inputs = { eventName, sameRepo, assoc, ecsDisabled, fleet };
              const baseline = runPickRunnerOutputs(inputs);
              const selected =
                eventName === 'pull_request' &&
                !sameRepo &&
                !TRUSTED.includes(assoc) &&
                !ecsDisabled &&
                fleet !== 'hosted';
              assert.equal(
                baseline.prTestRunner,
                selected ? ephemeral : baseline.ubuntuRunner,
                JSON.stringify(inputs),
              );
              assert.equal(
                baseline.lintRunner,
                selected ? ephemeral : baseline.ubuntuRunner,
                JSON.stringify(inputs),
              );
            }
          }
        }
      }
    }
  });

  it('routes only the intended jobs through the new output', () => {
    assert.equal(
      ciDoc.jobs.classify_pr.outputs.pr_test_runner,
      '${{ steps.pick_runner.outputs.pr_test_runner }}',
    );
    for (const name of ['test_build', 'test'])
      assert.match(ciDoc.jobs[name]['runs-on'], /pr_test_runner/);
    for (const name of ['lint_and_static', 'integration_no_ak'])
      assert.match(ciDoc.jobs[name]['runs-on'], /lint_runner/);
    for (const [name, job] of Object.entries(ciDoc.jobs)) {
      if (!['classify_pr', 'test_build', 'test'].includes(name))
        assert.doesNotMatch(String(job['runs-on']), /pr_test_runner/, name);
    }
  });
});

describe('ci.yml lint HOME isolation', () => {
  // This guard lives in the routing battery (HELPER_TESTS) because it gates
  // every full-profile PR; the scripts/tests vitest suites only run after the
  // merge queue. lint_runner admits untrusted forks to a pool where
  // RUNNER_TEMP survives across jobs, so the isolated HOME must be run-unique
  // and cleared before use — a fixed path hands a fork's ~/.npmrc to the next
  // job on the registration. The ubuntu_runner lanes' association clause is
  // throughput policy, not an enforceable boundary (a pull_request run
  // executes the PR's own YAML); their pre-existing HOME properties are
  // separately owned.
  const ungated = Object.entries(ciDoc.jobs).filter(([, job]) =>
    /outputs\.lint_runner/.test(String(job['runs-on'] ?? '')),
  );

  // The one run-unique path per lane. create, the gate's QWEN_HOME and the
  // cleanup must all name it: a `home=` that drifts at one site leaves the
  // others pointing at a directory this run never cleared.
  const HOME_TEMPLATE = {
    lint_and_static: 'qwen-lint-home-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}',
    integration_no_ak: 'qwen-no-ak-home-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}',
  };

  // The `$GITHUB_ENV` writers, by value. It is last-write-wins, so an added
  // HOME/USERPROFILE writer (or a dropped `HOME=%s`) must break equality;
  // COREPACK_HOME stays inside the run-unique home (corepack does not
  // re-verify entries on cache hit — a shared home is a poisoning channel),
  // XDG_CACHE_HOME rides the SHA-256-verified linter-archive cache, and
  // XDG_DATA_HOME carries pnpm's store — shared only behind the trust gate
  // asserted separately below, because pnpm's store check is a corruption
  // check and not a trust boundary.
  const ENV_WRITES = [
    'printf \'HOME=%s\\nUSERPROFILE=%s\\n\' "$home" "$home" >> "${GITHUB_ENV}"',
    'printf \'XDG_CACHE_HOME=%s\\n\' "${RUNNER_TOOL_CACHE}/qwen-ci-cache" >> "${GITHUB_ENV}"',
    'printf \'XDG_DATA_HOME=%s\\n\' "${RUNNER_TOOL_CACHE}/qwen-ci-data" >> "${GITHUB_ENV}"',
    'printf \'COREPACK_HOME=%s\\n\' "${home}/.cache/node/corepack" >> "${GITHUB_ENV}"',
  ];

  it('scopes the ungated routing to the recorded lanes', () => {
    // The decision record scopes the boundary change to Lint & Static and
    // (2026-11-02, same trust class — PR code on the pool, zero secrets by
    // construction) the no-AK integration lane; a superset must force a
    // deliberate record update, not pass silently.
    assert.deepEqual(
      ungated.map(([id]) => id),
      ['lint_and_static', 'integration_no_ak'],
    );
  });

  it('integration_no_ak isolates from its first step, zero-secrets at the gate', () => {
    // no_ak's fork code starts at the checkout action and the install
    // (lifecycle scripts AND scripts/prepare.js — build+bundle), not at the
    // gate step, so the whole job needs lint's first-step isolation:
    // GITHUB_ENV-published run-unique HOME, COREPACK_HOME inside it (corepack
    // does not re-verify entries on cache hit — a shared home is a
    // cross-job poisoning channel), XDG_CACHE_HOME on the shared verified
    // tool cache. The gate keeps the model-key scrub.
    // The routing decision's premise is that this job carries no secrets
    // because its only grant is the read-only checkout. Nothing else pins it:
    // adding any other scope would leave every assertion below green while
    // the accepted-risk argument went stale.
    assert.deepEqual(
      ciDoc.jobs.integration_no_ak.permissions,
      { contents: 'read' },
      'no_ak must keep only the read-only checkout grant',
    );

    const steps = ciDoc.jobs.integration_no_ak.steps ?? [];
    assert.equal(
      steps[0]?.name,
      'Create isolated HOME',
      'no_ak must isolate HOME from its first step',
    );
    // The create/cleanup step text is pinned by VALUE in the two shared tests
    // below, which iterate every ungated lane; looped substring checks used to
    // survive a `-v2` path drift, a dropped `HOME=%s` and an added HOME writer.
    // Job env must stay empty of HOME (the runner context is illegal there).
    assert.equal(ciDoc.jobs.integration_no_ak.env?.HOME, undefined);

    const gate = steps.find(
      (s) => s.name === 'Run required no-AK integration gate',
    );
    assert.ok(gate, 'integration gate step missing');
    // By value, not by prefix: a drifted create path or a `-v2` suffix would
    // satisfy `startsWith` while QWEN_HOME pointed at a directory this run
    // never cleared.
    assert.equal(
      gate.env?.QWEN_HOME,
      '${{ runner.temp }}/qwen-no-ak-home-${{ github.run_id }}-${{ github.run_attempt }}/.qwen',
      'QWEN_HOME must be the run-unique home the create step built',
    );
    // Zero-secrets contract, enforced by VALUE not by name: every env key
    // outside QWEN_HOME must be the empty string, and the step must
    // reference no secrets.* anywhere. A name-based regex inherits the
    // implementation's own premise about which names are credentials, so a
    // secret under any other name (CI_BOT_PAT, *_DSN, *_BEARER) shipped
    // green — falsifying the contract that justifies routing untrusted-fork
    // PR code onto the shared pool.
    const PATH_KEYS = new Set(['QWEN_HOME']);
    for (const [key, value] of Object.entries(gate.env ?? {})) {
      if (!PATH_KEYS.has(key)) {
        assert.equal(
          value,
          '',
          `${key} must be empty in the no-AK PR-code step`,
        );
      }
    }
    assert.ok(
      !JSON.stringify(gate).includes('secrets.'),
      'the no-AK PR-code step must not reference any secrets.* context',
    );
    // The value whitelist above only iterates PRESENT keys, so a deleted
    // scrub key escapes it (verified by mutation: dropping
    // ANTHROPIC_AUTH_TOKEN left both suites green). Pin a floor on the
    // known-dangerous set — the SDK back-fills this one from env.
    assert.equal(
      gate.env?.ANTHROPIC_AUTH_TOKEN,
      '',
      'ANTHROPIC_AUTH_TOKEN must be present and empty (SDK auth-resolver ' +
        'back-fill; deleting the scrub key escapes the value whitelist)',
    );
  });

  it('publishes a run-unique HOME from the first step, not job env', () => {
    // Both ungated lanes now share lint's shape: fork code runs from early
    // steps, so the first step publishes HOME/USERPROFILE via GITHUB_ENV for
    // every later step. no_ak's specifics (gate key scrub, reclamation) are
    // covered by its own test above.
    for (const [id, job] of ungated) {
      // jobs.<job_id>.env cannot read the runner context — GitHub rejects the
      // whole workflow file (actionlint 1.7.12 witnesses it).
      assert.equal(job.env?.HOME, undefined, `${id} job-level HOME`);
      assert.equal(
        job.env?.USERPROFILE,
        undefined,
        `${id} job-level USERPROFILE`,
      );
      const steps = job.steps ?? [];
      assert.equal(steps[0]?.name, 'Create isolated HOME', id);
      const run = String(steps[0]?.run ?? '');
      const lines = run.split('\n').map((line) => line.trim());
      // The declared `home=` by value: a `-v2` suffix here leaves the gate's
      // QWEN_HOME and the cleanup aimed at a directory this run never built.
      assert.ok(
        lines.includes(`home="\${RUNNER_TEMP}/${HOME_TEMPLATE[id]}"`),
        `${id} must build its run-unique HOME from the lane template`,
      );
      assert.ok(
        run.includes('rm -rf') && run.indexOf('rm -rf') < run.indexOf('mkdir'),
        `${id} must clear the path before creating it`,
      );
      assert.deepEqual(
        lines.filter((line) => line.includes('${GITHUB_ENV}')),
        ENV_WRITES,
        `${id} must publish exactly HOME/USERPROFILE, XDG_CACHE_HOME, XDG_DATA_HOME and COREPACK_HOME via GITHUB_ENV`,
      );
      // GITHUB_ENV is last-write-wins, so the guard cannot stop at step 0: a
      // later step that republishes an isolated key silently reverts the home
      // for the steps that run PR code while step 0 still matches. The npm
      // cache step is a legitimate later writer, so only the isolated keys
      // are banned — not every later `$GITHUB_ENV` append.
      // `[^\w]`, not `\s`: the realistic form is `printf 'HOME=%s\n'` inside
      // quotes, which a whitespace-only prefix let through.
      const ISOLATED_KEY =
        /(^|[^\w])(HOME|USERPROFILE|COREPACK_HOME|XDG_CACHE_HOME|XDG_DATA_HOME)=/;
      for (const [index, step] of steps.entries()) {
        if (index === 0) continue;
        for (const line of String(step.run ?? '')
          .split('\n')
          .map((l) => l.trim())) {
          assert.ok(
            !(line.includes('${GITHUB_ENV}') && ISOLATED_KEY.test(line)),
            `${id} step ${index} (${step.name}) must not republish an isolated HOME key via GITHUB_ENV`,
          );
        }
        for (const key of Object.keys(step.env ?? {})) {
          assert.ok(
            !/^(HOME|USERPROFILE|COREPACK_HOME|XDG_CACHE_HOME|XDG_DATA_HOME)$/.test(
              key,
            ),
            `${id} step ${index} (${step.name}) must not override ${key} for a single step`,
          );
        }
      }
    }
  });

  it('shares the pnpm store only on the trusted persistent fleet', () => {
    // pnpm resolves its store through XDG_DATA_HOME. Inside the per-run home
    // the store is reclaimed with it, so every run refetched ~2300 packages;
    // the tail of that distribution overran the install step's 30-minute cap
    // (PR #18543, lint job 140553347054: 30m13s, killed two packages short).
    //
    // The store check is NOT what licenses sharing it. pnpm's verifyFile()
    // skips the digest read whenever size and mtime still match the index, so
    // an equal-length write that restores mtime is adopted silently — measured
    // on 11.24.0 with a fresh store per arm: in-place r+b, truncate and atomic
    // replace ALL landed the poisoned bytes (`reused 1, downloaded 0`), and only
    // leaving mtime bumped triggered a refetch. pnpm's own source states that
    // verification "does not make a store writable by untrusted users safe".
    // What licenses sharing is therefore the TRUST GATE: every writer must
    // already be trusted. That gate is what these assertions pin.
    for (const [id, job] of ungated) {
      const step = (job.steps ?? [])[0] ?? {};
      const run = String(step.run ?? '');
      const eligible = String(step.env?.SHARED_STORE_ELIGIBLE ?? '');
      assert.ok(eligible, `${id} must gate the shared store on an expression`);
      // Both halves by value: self-hosted (hosted has no warm store to reuse)
      // and the ephemeral exclusion (pick_runner sends untrusted forks there).
      // Dropping either one re-admits an untrusted writer to a persistent store.
      assert.ok(
        eligible.includes("runner.environment == 'self-hosted'"),
        `${id} shared store must require the persistent self-hosted fleet`,
      );
      assert.ok(
        /!contains\(needs\.classify_pr\.outputs\.lint_runner,\s*'ephemeral'\)/.test(
          eligible,
        ),
        `${id} shared store must exclude the ephemeral pool untrusted forks land on`,
      );

      const lines = run.split('\n').map((line) => line.trim());
      const guardIndex = lines.indexOf(
        'if [ "${SHARED_STORE_ELIGIBLE}" = "true" ]; then',
      );
      const endIndex = lines.indexOf('fi', guardIndex + 1);
      assert.ok(
        guardIndex >= 0,
        `${id} must guard the shared store with a shell if`,
      );
      assert.ok(endIndex > guardIndex, `${id} guard must be closed`);
      const guarded = lines.slice(guardIndex + 1, endIndex);

      // The publish AND the mkdir must both sit inside the guard: publishing
      // unconditionally is the poisoning channel, and mkdir outside it would
      // create the shared directory on untrusted runs too.
      const writer = guarded.find((line) =>
        line.startsWith("printf 'XDG_DATA_HOME=%s\\n'"),
      );
      assert.ok(writer, `${id} must publish XDG_DATA_HOME inside the guard`);
      assert.ok(
        writer.includes('"${RUNNER_TOOL_CACHE}/qwen-ci-data"'),
        `${id} pnpm store must ride the persistent tool cache, not the per-run home`,
      );
      assert.ok(
        !writer.includes('$home'),
        `${id} XDG_DATA_HOME must not resolve inside the run-unique home`,
      );
      assert.ok(
        guarded.some(
          (line) =>
            line.startsWith('mkdir -p') &&
            line.includes('"${RUNNER_TOOL_CACHE}/qwen-ci-data"'),
        ),
        `${id} must create the shared data directory inside the guard`,
      );
      // Nothing else may leak into the guarded block, and the unguarded part
      // must not create or publish the shared path at all.
      const unguarded = [
        ...lines.slice(0, guardIndex),
        ...lines.slice(endIndex + 1),
      ];
      assert.ok(
        !unguarded.some((line) => line.includes('qwen-ci-data')),
        `${id} must not touch the shared store path outside the trust gate`,
      );
      // corepack does NOT re-verify on hit, so it stays per-run unconditionally.
      assert.ok(
        unguarded.some(
          (line) =>
            line.startsWith("printf 'COREPACK_HOME=%s\\n'") &&
            line.includes('"${home}/.cache/node/corepack"'),
        ),
        `${id} COREPACK_HOME must stay inside the run-unique home, ungated`,
      );
    }

    // Turning the check off does not create the poisoning channel (mtime already
    // does), but it removes the corruption safety net the trusted fleet relies
    // on. Both config surfaces are pinned: pnpm reads verifyStoreIntegrity from
    // pnpm-workspace.yaml as well, and that one is NOT visible in .npmrc —
    // measured with `pnpm config list --json` on 11.24.0.
    const npmrc = readFileSync(
      new URL('../../.npmrc', import.meta.url),
      'utf8',
    );
    assert.ok(
      !/verify[-_]store[-_]integrity\s*=\s*false/i.test(npmrc),
      '.npmrc must not disable pnpm store integrity verification',
    );
    const workspace = readFileSync(
      new URL('../../pnpm-workspace.yaml', import.meta.url),
      'utf8',
    );
    assert.ok(
      !/verify[-_]?store[-_]?integrity\s*:\s*false/i.test(workspace),
      'pnpm-workspace.yaml must not disable pnpm store integrity verification',
    );
  });

  it('every path the lanes publish is reaper-selectable', () => {
    // reap-isolated-home.sh selects this run's daemons by the home-bearing env
    // keys it knows about, then removes the home. A published path missing from
    // that list is a daemon the reaper cannot see: `rm -rf` then races it and
    // fails with ENOTEMPTY, reddening a job whose tests all passed (the failure
    // that script exists to remove, measured on job 130495062334). The two
    // files are coupled, so pin the coupling rather than each side alone.
    const reap = readFileSync(
      new URL(
        '../../.github/scripts/ci/reap-isolated-home.sh',
        import.meta.url,
      ),
      'utf8',
    );
    const declared = reap.match(/^HOME_KEYS='([^']+)'/m);
    assert.ok(declared, 'reaper must declare HOME_KEYS');
    const known = declared[1].split(/\s+/);
    for (const writer of ENV_WRITES) {
      for (const match of writer.matchAll(/([A-Z_]+)=%s/g)) {
        assert.ok(
          known.includes(match[1]),
          `reaper HOME_KEYS must cover ${match[1]}, which the lanes publish via GITHUB_ENV`,
        );
      }
    }
  });

  it('reclaims the isolated HOME before the failure collector', () => {
    // Both ungated lanes reclaim: no_ak's cleanup is its last step (it has
    // no collector); lint's sits before the failure collector, which must
    // stay last.
    for (const [id, job] of ungated) {
      const steps = job.steps ?? [];
      const names = steps.map((s) => s.name);
      const clean = steps.find((s) => s.name === 'Clean isolated HOME');
      assert.ok(clean, `${id} cleanup step missing`);
      assert.equal(clean.if, '${{ always() }}', id);
      const collectorIndex = names.indexOf('Upload disk-pressure samples');
      if (collectorIndex !== -1) {
        assert.ok(
          names.indexOf('Clean isolated HOME') < collectorIndex,
          `${id} collector must stay last`,
        );
      } else {
        // No collector (no_ak): the cleanup itself is the last step.
        assert.equal(
          names[names.length - 1],
          'Clean isolated HOME',
          `${id} cleanup must be the final step`,
        );
      }
      // The realized removal by value, never $HOME: any `qwen-*` path passes a
      // substring check, so a retargeted `rm -rf` (or an `echo` stand-in)
      // would leave the run-unique home to accumulate on this persistent pool.
      //
      // The reap runs BEFORE the removal and in the SAME step: a daemon that
      // outlived the suite recreates entries under the home while `rm -rf`
      // unlinks them, and rmdir loses with ENOTEMPTY (job 130495062334: 223
      // tests passed, then the required check went red on the cleanup). A
      // separate step could be skipped by an `if`, and the cleanup must stay
      // this lane's last step, so the ordering is pinned inside the run body.
      //
      // The helper owns the removal so the workflow does not grow past the size
      // ratchet. The fallback matters: `always()` reaches this step with no
      // checkout, or one predating the helper, and neither may redden the job.
      assert.equal(
        String(clean.run),
        `h="\${RUNNER_TEMP}/${HOME_TEMPLATE[id]}"; ` +
          '{ [ -f .github/scripts/ci/reap-isolated-home.sh ] && ' +
          'bash .github/scripts/ci/reap-isolated-home.sh "$h"; } || ' +
          'rm -rf -- "$h" || true',
        `${id} must reap this run's daemons, then reclaim the exact run-unique HOME the create step built`,
      );
    }
  });
});

describe('credential-free jobs on the disposable pool', () => {
  // The label's single source of truth is the pool config the classifier
  // contract test already reads: a rename on either side must red this
  // suite, not leave the capture requesting a label no runner advertises.
  const EPHEMERAL = JSON.parse(
    readFileSync(
      join(
        workflowsDir,
        '..',
        '..',
        'scripts',
        'ci',
        'ephemeral-runner',
        'config.example.json',
      ),
      'utf8',
    ),
  ).labels;

  it('ci.yml test_ubuntu: the checkout-free gate follows the shards fleet', () => {
    // A REQUIRED context must not sit behind a manually sized pool: pinned
    // to ecs-qwen-ephemeral it queued 110 minutes with an empty runner_name
    // (job 128729488158) while its sibling jobs were served in ~3. It now
    // reads the classifier's ubuntu_runner, so it lands wherever the
    // shards ran and the kill-switch keeps working through the classifier
    // — including on fork runs, where repository variables arrive empty.
    const job = ciDoc.jobs.test_ubuntu;
    assert.equal(
      String(job['runs-on']),
      '${{ fromJSON(needs.classify_pr.outputs.ubuntu_runner || \'["ubuntu-latest"]\') }}',
    );
    for (const eventName of ['pull_request', 'push', 'merge_group']) {
      for (const sameRepo of [true, false]) {
        for (const assoc of ASSOCIATIONS) {
          assert.deepEqual(
            JSON.parse(
              runPickRunner({ eventName, sameRepo, assoc, ecsDisabled: true }),
            ),
            JSON.parse(HOSTED),
            `kill-switch must revert the gate on ${eventName} sameRepo=${sameRepo} assoc='${assoc}'`,
          );
        }
      }
    }
    // The gate must never queue on the disposable pool, and it must sit
    // with the shards: hosted for untrusted forks, persistent fleet for
    // trusted events.
    assert.deepEqual(
      JSON.parse(
        runPickRunner({
          eventName: 'pull_request',
          sameRepo: false,
          assoc: 'NONE',
          ecsDisabled: false,
        }),
      ),
      JSON.parse(HOSTED),
    );
    assert.deepEqual(
      JSON.parse(
        runPickRunner({
          eventName: 'push',
          sameRepo: true,
          assoc: 'OWNER',
          ecsDisabled: false,
        }),
      ),
      JSON.parse(ECS),
    );
    assert.ok(
      !job.steps.some((s) =>
        String(s.uses || '').startsWith('actions/checkout'),
      ),
      'the gate must stay checkout-free wherever it is routed',
    );
  });

  it('web-shell-visuals.yml capture: PR renders split on trust like the managed lanes', () => {
    // The capture builds and renders untrusted PR code with a read-only token
    // and no secrets on BOTH self-hosted arms, so the split is capacity, not a
    // new trust boundary. It joins the split the managed lanes took in #17279:
    // the disposable pool is sized for untrusted forks, and leaving trusted PRs
    // there made every maintainer render queue behind fork traffic. Assert the
    // effect per association rather than pinning the selector text, so flipping
    // a term and updating a literal in the same commit cannot pass.
    const doc = parse(
      readFileSync(join(workflowsDir, 'web-shell-visuals.yml'), 'utf8'),
    );
    const runsOn = String(doc.jobs.capture['runs-on']);
    assert.equal(
      doc.jobs.capture.if,
      "${{ github.repository == 'QwenLM/qwen-code' }}",
    );
    assert.match(runsOn, /github\.repository == 'QwenLM\/qwen-code'/);
    for (const sameRepo of [true, false]) {
      for (const assoc of ASSOCIATIONS) {
        const trusted = sameRepo || TRUSTED.includes(assoc);
        assert.deepEqual(
          evalRunsOn(runsOn, {
            ecsDisabled: false,
            eventName: 'pull_request',
            sameRepo,
            assoc,
          }),
          trusted ? JSON.parse(ECS) : EPHEMERAL,
          `capture PR routing sameRepo=${sameRepo} assoc='${assoc}'`,
        );
        // Where repository variables are visible the kill-switch must return
        // every PR arm to hosted, trusted or not.
        assert.deepEqual(
          evalRunsOn(runsOn, {
            ecsDisabled: true,
            eventName: 'pull_request',
            sameRepo,
            assoc,
          }),
          JSON.parse(HOSTED),
          `kill-switch must revert capture to hosted sameRepo=${sameRepo} assoc='${assoc}'`,
        );
      }
    }
    // A foreign repository must never reach either self-hosted arm: this
    // workflow is copied by forks, and the repo term is what keeps a fork's own
    // run off the upstream fleet.
    for (const sameRepo of [true, false]) {
      assert.deepEqual(
        evalRunsOn(runsOn, {
          ecsDisabled: false,
          eventName: 'pull_request',
          sameRepo,
          assoc: 'OWNER',
          repoName: 'someone/qwen-code',
        }),
        JSON.parse(HOSTED),
        `a foreign repository must stay hosted sameRepo=${sameRepo}`,
      );
    }
    // The pool image bakes Chromium and its system libraries, and it keeps the
    // tree root-owned so a job cannot rewrite a browser. A job's own
    // `playwright install` cannot even verify there: playwright writes a lock
    // and a `.links` entry into the registry before it checks what is present.
    // The pool image is what sets PLAYWRIGHT_BROWSERS_PATH, so the install step
    // must skip on it.
    const install = doc.jobs.capture.steps.find(
      (step) => step.name === 'Install Playwright Chromium',
    );
    assert.ok(install, 'the capture job must keep its browser install step');
    assert.ok(
      String(install.run).includes(
        'if [ -n "${PLAYWRIGHT_BROWSERS_PATH:-}" ]; then',
      ),
      'the browser install must skip on the pool image',
    );
    // Only the event-scoped read-only GITHUB_TOKEN may reach the disposable
    // pool through this workflow; any other secret reference breaks the
    // pool's no-long-lived-secrets boundary. Walk every parsed ${{ … }}
    // expression instead of regexing raw text: `toJSON(secrets)` and
    // bracket forms must fail too, while the header's prose ("NO
    // secrets") stays invisible. One rule: an expression may mention the
    // secrets context only as exactly `secrets.GITHUB_TOKEN`.
    const expressions = [];
    const walk = (node) => {
      if (typeof node === 'string') {
        for (const m of node.matchAll(/\$\{\{([\s\S]*?)\}\}/g)) {
          expressions.push(m[1]);
        }
      } else if (Array.isArray(node)) {
        node.forEach(walk);
      } else if (node && typeof node === 'object') {
        Object.values(node).forEach(walk);
      }
    };
    walk(doc);
    const assertNoForeignSecrets = (exprs) => {
      for (const expr of exprs) {
        if (!/\bsecrets\b/.test(expr)) continue;
        const stripped = expr.replaceAll('secrets.GITHUB_TOKEN', '');
        assert.ok(
          !/\bsecrets\b/.test(stripped),
          `expression reaches beyond the read-only event token: ${expr}`,
        );
      }
    };
    assertNoForeignSecrets(expressions);
    // Sensitivity fixtures: the forms the old raw-text regexes missed.
    for (const bad of [
      "${{ secrets['MODEL_KEY'] }}",
      '${{ secrets["MODEL_KEY"] }}',
      '${{ toJSON(secrets) }}',
    ]) {
      assert.throws(
        () => assertNoForeignSecrets([bad.slice(3, -3)]),
        /read-only event token/,
        `guard must reject ${bad}`,
      );
    }
    assertNoForeignSecrets([' secrets.GITHUB_TOKEN ']);
    assert.equal(doc.permissions.contents, 'read');
    // A job-level permissions block REPLACES the workflow-level one, so
    // workflow-level 'read' alone does not bound the capture's token.
    for (const [id, job] of Object.entries(doc.jobs)) {
      for (const scope of Object.values(job.permissions ?? {})) {
        assert.ok(
          scope === 'read' || scope === 'none',
          `job ${id} must not widen its token beyond read/none`,
        );
      }
    }
    // The pool half of the nodejs.org split (the tui-parity shape): the
    // hosted setup-node download and pnpm cache stay hosted-only, the pool
    // reuses the image's Node behind the preflight, and the disk floor
    // fails fast before two full installs on a shared host.
    const steps = doc.jobs.capture.steps;
    const hostedOnly = steps.filter(
      (s) =>
        String(s.uses || '').startsWith('actions/setup-node') ||
        s.uses === './.github/actions/pnpm-store-cache',
    );
    assert.equal(hostedOnly.length, 2);
    for (const s of hostedOnly) {
      assert.equal(s.if, "${{ runner.environment == 'github-hosted' }}");
    }
    const preflight = steps.find(
      (s) => s.uses === './.github/actions/self-hosted-node',
    );
    assert.equal(preflight?.if, "${{ runner.environment == 'self-hosted' }}");
    const diskFloor = steps.find((s) =>
      String(s.run || '').includes('check-disk-floor.sh'),
    );
    assert.equal(diskFloor?.if, "${{ runner.environment == 'self-hosted' }}");
    // The shared 2 GiB default passed a slot with 14.6 GB free / 89% used
    // and pnpm died on ENOSPC minutes later (run 42478651795). This lane
    // carries its own floor AND a percent ceiling that refuses that shape;
    // deleting either override must red this pin.
    assert.equal(diskFloor?.env?.DISK_FLOOR_MIN_FREE_KB, '8388608');
    assert.ok(
      Number(diskFloor?.env?.DISK_FLOOR_MAX_USED_PCT) < 89,
      'the ceiling must refuse the measured 89%-used failure slot',
    );
    // The pool pays two cold installs (measured: 22m18s install,
    // Chromium still downloading at 36m48s), so the hosted 45-minute cap
    // cancels the job before any render. The ceiling is routed like
    // runs-on — runner.environment is not available in timeout-minutes —
    // keyed off the same switch term: self-hosted (not disabled) 120, else 45.
    // Both attempts of run 46587695887 finished their head capture and base
    // install before cancellation during base capture at the old 90-minute cap.
    // Unlike managed-host it deliberately does NOT split on trust: only the
    // pool image bakes Chromium, so the fleet arm can pay a browser download the
    // pool skips and needs the same headroom. Splitting it here would price the
    // fleet at the hosted 45 — and the first fleet run (job 141358577155) took
    // 61m31s end to end, so that ceiling would have cancelled it.
    assert.equal(
      String(doc.jobs.capture['timeout-minutes']),
      "${{ vars.MAINTAINER_ECS_RUNNER_DISABLED != 'true' && 120 || 45 }}",
    );
    // Unpinned workers size Chromium from the HOST's cores inside a 4-CPU
    // container: the first pooled run lost its runner to CPU/memory
    // starvation mid-render (run 42494910412). Both render passes must
    // carry the smoke lane's --workers=2.
    const renders = steps.filter((s) =>
      String(s.run || '').includes('test:e2e:visuals'),
    );
    assert.equal(renders.length, 2);
    for (const s of renders) {
      assert.match(String(s.run), /--workers=2/);
    }
    const staging = steps.find(
      (step) => step.name === 'Stage new before-render visual scenarios',
    );
    assert.ok(staging?.run, 'the base-scenario staging step must remain');
    assert.equal(staging['continue-on-error'], true);
    const invocationPattern =
      /^bash --noprofile --norc -eo pipefail "\$(?:\{GITHUB_WORKSPACE\}|GITHUB_WORKSPACE)\/\.github\/scripts\/stage-web-shell-visuals\.sh"$/;
    for (const workspaceVariable of [
      '$GITHUB_WORKSPACE',
      '${GITHUB_WORKSPACE}',
    ]) {
      const invocation = `bash --noprofile --norc -eo pipefail "${workspaceVariable}/.github/scripts/stage-web-shell-visuals.sh"`;
      assert.match(invocation, invocationPattern);
      assert.doesNotMatch(`printf '%s\\n' "${invocation}"`, invocationPattern);
      assert.doesNotMatch(invocation.replaceAll('"', "'"), invocationPattern);
      assert.doesNotMatch(
        invocation.replace(workspaceVariable, '${GITHUB_WORKSPACE'),
        invocationPattern,
      );
      assert.doesNotMatch(
        invocation.replace('/.github/scripts/', '/base/.github/scripts/'),
        invocationPattern,
      );
    }
    assert.match(
      staging.run,
      invocationPattern,
      'staging must execute the head helper from the head checkout',
    );
    for (const relative of [
      '.github/scripts/stage-web-shell-visuals.sh',
      '.github/scripts/stage-web-shell-layout.awk',
      '.github/scripts/ci-runner-routing.test.mjs',
    ]) {
      assert.ok(
        doc.on.pull_request.paths.includes(relative),
        `${relative} must trigger the visual workflow`,
      );
    }
    const capture = steps.find(
      (step) => step.name === 'Capture before (base) screenshots',
    );
    assert.equal(staging.id, 'stage_visuals');
    assert.equal(staging['working-directory'], 'base');
    assert.ok(
      steps.indexOf(staging) < steps.indexOf(capture),
      'staging must produce capabilities before the base capture',
    );
    assert.equal(
      capture.env.WEB_SHELL_VISUALS_BASE_TOUCH_ACTIONS,
      '${{ steps.stage_visuals.outputs.baseTouchActions }}',
    );
    assert.equal(
      capture.env.WEB_SHELL_VISUALS_BASE_CURRENT_LAYOUT,
      '${{ steps.stage_visuals.outputs.baseCurrentLayout }}',
    );
    assert.equal(
      capture.env.WEB_SHELL_VISUALS_BASE_INCLUDE_SESSION_LIST,
      '${{ steps.stage_visuals.outputs.baseIncludeSessionList }}',
    );
    const afterCapture = steps.find((step) => step.id === 'after_capture');
    assert.ok(afterCapture, 'the unchanged after capture must remain');
    assert.equal(
      afterCapture.run,
      'npm run test:e2e:visuals --workspace=packages/web-shell -- --workers=2',
      'after capture must not inherit the before scenario filter',
    );
    assert.equal(
      afterCapture.env.WEB_SHELL_VISUALS_BASE_INCLUDE_SESSION_LIST,
      undefined,
      'before-only scenario filtering must not affect after capture',
    );
    const fixture =
      'packages/web-shell/client/e2e/visuals/mobile-session-list.spec.ts';
    const execFixture =
      'packages/web-shell/client/e2e/visuals/exec-tool-code-view.spec.ts';
    const runStaging = ({
      hasActionSheet,
      hasTouchHook,
      hasProductionDelta,
      e2eSupportChange = false,
      supportedDependencyOnly = false,
      copyFailureTarget,
      captureRecipeDelta = false,
      copyFails = false,
      headDeletesFixture = false,
      runtimeDeltaPath,
      hasBaseFixture = true,
      hasBaseDensityHelper = hasBaseFixture,
      usesRealFixture = false,
      baseHasCurrentContract = false,
      scenarioHasBaseProtocol = true,
      singleSpecChange = false,
      execChange = 'add',
      fetchFails = false,
      compareFailure,
      layoutVariant = 'canonical',
      expectedBaseLayout,
      legacyLayout = false,
      inlinePin = legacyLayout,
      inlineActionItems = inlinePin ? " ['pin'];" : ' [];',
      inlineActionDeclarationOverride = null,
      directoryTarget = false,
      danglingSymlinkTarget = false,
      label,
    }) => {
      const root = mkdtempSync(join(tmpdir(), 'visual-staging-'));
      const head = join(root, 'head');
      const base = join(head, 'base');
      try {
        mkdirSync(head, { recursive: true });
        const outputPath = join(root, 'staging-output');
        const env = {
          ...process.env,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          GITHUB_WORKSPACE: head,
          GITHUB_OUTPUT: outputPath,
        };
        delete env.GIT_CONFIG_PARAMETERS;
        delete env.GIT_DIR;
        delete env.GIT_WORK_TREE;
        delete env.GIT_INDEX_FILE;
        const run = (command, args, cwd) => {
          const result = spawnSync(command, args, {
            cwd,
            env,
            encoding: 'utf8',
            timeout: 10_000,
          });
          assert.equal(
            result.status,
            0,
            `${label}: ${command} ${args.join(' ')}: ${result.error ?? result.stderr}`,
          );
          return result.stdout.trim();
        };
        if (copyFails) {
          const faultBin = join(root, 'fault-bin');
          const faultLog = join(root, 'cp-was-called');
          mkdirSync(faultBin);
          const cp = run(
            'bash',
            ['--noprofile', '--norc', '-c', 'command -v cp'],
            head,
          );
          assert.match(cp, /^\/[\w./-]+$/);
          env.LC_ALL = 'C';
          writeFileSync(
            join(faultBin, 'cp'),
            `#!/bin/bash\nprintf 'called\\n' >> "${faultLog}"\nulimit -c 0\nulimit -f 1\nexec "${cp}" "$@"\n`,
            { mode: 0o755 },
          );
          env.PATH = `${faultBin}:${env.PATH}`;
        }
        const write = (relative, contents) => {
          const target = join(head, relative);
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(target, contents);
        };
        const commit = (message) => {
          run('git', ['add', '-A'], head);
          run(
            'git',
            [
              '-c',
              'user.name=CI Fixture',
              '-c',
              'user.email=ci@example.invalid',
              'commit',
              '--quiet',
              '-m',
              message,
            ],
            head,
          );
        };
        const baseFixtureContents = baseHasCurrentContract
          ? readFileSync(join(workflowsDir, '..', '..', fixture), 'utf8')
          : 'historical fixture';
        if (baseHasCurrentContract) {
          assert.ok(
            baseFixtureContents.includes(
              'WEB_SHELL_VISUALS_BASE_CURRENT_LAYOUT',
            ),
            'the original fixture must really support current-base capabilities',
          );
        }
        run('git', ['init', '--quiet'], head);
        if (hasBaseFixture) {
          write(fixture, baseFixtureContents);
        }
        if (
          (usesRealFixture || baseHasCurrentContract) &&
          hasBaseDensityHelper
        ) {
          write(
            'packages/web-shell/client/e2e/utils/sessionListDensityFixture.ts',
            readFileSync(
              join(
                workflowsDir,
                '..',
                '..',
                'packages/web-shell/client/e2e/utils/sessionListDensityFixture.ts',
              ),
              'utf8',
            ),
          );
        }
        if (execChange !== 'add') {
          write(execFixture, 'legacy exec fixture\n');
        }
        if (e2eSupportChange) {
          write(
            'packages/web-shell/client/e2e/utils/sessionListDensityFixture.ts',
            "export const density = 'original density helper';\n",
          );
        }
        const sidebarWidth = (factor, selector = '.sidebar.mobileOpen') =>
          `${selector} { width: calc(var(--web-shell-sidebar-container-width, 100vw) * ${factor}); }`;
        const coarseWidth = (factor) =>
          `@media (pointer: coarse) { ${sidebarWidth(factor)} }`;
        const fineWidth = (factor) =>
          `@media (pointer: fine) { ${sidebarWidth(factor)} }`;
        const layoutCssByVariant = {
          compact:
            '.sidebar.mobileOpen { width: calc(var(--web-shell-sidebar-container-width,100vw)*0.85); }',
          'production-current': readFileSync(
            join(
              workflowsDir,
              '..',
              '..',
              'packages/web-shell/client/components/sidebar/WebShellSidebar.module.css',
            ),
            'utf8',
          ),
          'fine-85-coarse-70': [
            sidebarWidth(0.7),
            fineWidth(0.85),
            coarseWidth(0.7),
          ].join('\n'),
          'default-85-coarse-70': [sidebarWidth(0.85), coarseWidth(0.7)].join(
            '\n',
          ),
          'fine-only-85': [sidebarWidth(0.7), fineWidth(0.85)].join('\n'),
          'fine-nested-coarse': [
            sidebarWidth(0.7),
            '@media (pointer: fine) {',
            '@media (pointer: coarse) {',
            sidebarWidth(0.85),
            '}',
            '}',
          ].join('\n'),
          'conditional-coarse-viewport': [
            sidebarWidth(0.7),
            '@media (min-width: 1000px) and (pointer: coarse) {',
            sidebarWidth(0.85),
            '}',
          ].join('\n'),
          'conditional-supports': [
            sidebarWidth(0.7),
            '@media (pointer: coarse) {',
            '@supports (display: grid) {',
            sidebarWidth(0.85),
            '}',
            '}',
          ].join('\n'),
          'conditional-container': [
            sidebarWidth(0.7),
            '@media (pointer: coarse) {',
            '@container (min-width: 1000px) {',
            sidebarWidth(0.85),
            '}',
            '}',
          ].join('\n'),
          'conditional-layer': [
            sidebarWidth(0.7),
            '@media (pointer: coarse) {',
            '@layer narrow {',
            sidebarWidth(0.85),
            '}',
            '}',
          ].join('\n'),
          'nested-viewport': [
            sidebarWidth(0.7),
            '@media (min-width: 1000px) {',
            '@media (pointer: coarse) {',
            sidebarWidth(0.85),
            '}',
            '}',
          ].join('\n'),
          'unrelated-selector': [
            sidebarWidth(0.7),
            '@media (pointer: coarse) {',
            '.drawerBackdrop { width: calc(var(--web-shell-sidebar-container-width, 100vw) * 0.85); }',
            '.sidebar.mobileOpen { border: calc(var(--web-shell-sidebar-container-width, 100vw) * 0.85); }',
            '}',
          ].join('\n'),
          'compact-fine': [
            '.sidebar.mobileOpen { width: 80%; }',
            '@media(pointer:fine) {',
            sidebarWidth(0.85),
            '}',
          ].join('\n'),
          'compact-coarse': coarseWidth(0.85),
          'hover-coarse-transition': [
            sidebarWidth(0.7),
            `@media (hover: none) and (pointer: coarse) { ${sidebarWidth(0.85)} }`,
          ].join('\n'),
          'coarse-hover-transition': [
            sidebarWidth(0.7),
            `@media (pointer: coarse) and (hover: none) { ${sidebarWidth(0.85)} }`,
          ].join('\n'),
          'hover-none-only': [
            sidebarWidth(0.7),
            `@media (hover: none) { ${sidebarWidth(0.85)} }`,
          ].join('\n'),
          'default-70-coarse-90': [sidebarWidth(0.7), coarseWidth(0.9)].join(
            '\n',
          ),
          'coarse-85-then-root-70': [coarseWidth(0.85), sidebarWidth(0.7)].join(
            '\n',
          ),
          'compact-brace-media':
            '.sidebar.mobileOpen{width:calc(var(--web-shell-sidebar-container-width,100vw)*0.7)}@media(pointer:coarse){.sidebar.mobileOpen{width:calc(var(--web-shell-sidebar-container-width,100vw)*0.85)}}',
          'mixed-root-unrelated-media': [
            sidebarWidth(0.7),
            sidebarWidth(0.85),
            '@media (prefers-reduced-motion: reduce) { .sessionRow { transition: none; } }',
          ].join('\n'),
          'root-85-unrelated-media': [
            sidebarWidth(0.85),
            '@media (prefers-reduced-motion: reduce) { .sessionRow { transition: none; } }',
          ].join('\n'),
          'coarse-grouped-selector': [
            '@media (pointer: coarse) {',
            sidebarWidth(0.85),
            sidebarWidth(0.7, '.sidebar.mobileOpen, .other'),
            '}',
          ].join('\n'),
          'root-grouped-selector': [
            sidebarWidth(0.7, '.sidebar, .other'),
            '@media (pointer: coarse) {',
            sidebarWidth(0.85),
            '}',
          ].join('\n'),
          'multiline-grouped-selector': [
            '@media (pointer: coarse) {',
            sidebarWidth(0.85),
            '.sidebar.mobileOpen,',
            '.other { width: calc(var(--web-shell-sidebar-container-width, 100vw) * 0.7); }',
            '}',
          ].join('\n'),
          'sidebar-nested-media': [
            '.sidebar.mobileOpen {',
            '  width: calc(var(--web-shell-sidebar-container-width, 100vw) * 0.7);',
            '  @media (min-width: 1000px) {',
            '    width: calc(var(--web-shell-sidebar-container-width, 100vw) * 0.85);',
            '  }',
            '}',
          ].join('\n'),
          'compact-mixed-widths': `@media (pointer: coarse) { ${sidebarWidth(0.85)} ${sidebarWidth(0.7)} }`,
          'legacy-unrelated-media': [
            sidebarWidth(0.7),
            '@media (prefers-reduced-motion: reduce) {',
            '.sessionRow { transition: none; }',
            '}',
          ].join('\n'),
          'coarse-nested-fine': [
            sidebarWidth(0.7),
            '@media (pointer: coarse) {',
            fineWidth(0.85),
            '}',
          ].join('\n'),
          unknown: 'width: 80%;',
          'mixed-widths': [
            '.sidebar.mobileOpen { width: calc(var(--web-shell-sidebar-container-width, 100vw) * 0.7); }',
            '@media (pointer: coarse) { .sidebar.mobileOpen { width: calc(var(--web-shell-sidebar-container-width, 100vw) * 0.85); } }',
          ].join('\n'),
          'comment-only': [
            '/* width: calc(var(--web-shell-sidebar-container-width, 100vw) * 0.85); */',
            "width: 80%; content: '/* quoted delimiter */';",
          ].join('\n'),
          'short-legacy': sidebarWidth(0.7),
        };
        const layoutCss =
          layoutCssByVariant[layoutVariant] ??
          sidebarWidth(legacyLayout ? 0.7 : 0.85);
        write(
          'packages/web-shell/client/components/sidebar/WebShellSidebar.module.css',
          layoutCss,
        );
        const inlineActionDeclaration =
          inlineActionDeclarationOverride !== null
            ? inlineActionDeclarationOverride
            : inlineActionItems === null
              ? ''
              : `DEFAULT_INLINE_ACTION_ITEMS: readonly WebShellSidebarSessionInlineActionItem[] =\n${inlineActionItems}`;
        write(
          'packages/web-shell/client/components/sidebar/WebShellSidebar.tsx',
          `${inlineActionDeclaration}\n${hasTouchHook ? 'useTouchSidebarActions(' : 'legacy actions'}`,
        );
        if (hasActionSheet) {
          write(
            'packages/web-shell/client/components/sidebar/SessionActionSheet.tsx',
            'touch action sheet',
          );
        }
        write('packages/web-shell/client/other-feature.ts', 'base UI');
        if (runtimeDeltaPath) {
          write(runtimeDeltaPath, 'base runtime input\n');
        }
        const helperRelative = '.github/scripts/stage-web-shell-visuals.sh';
        const helperSource = join(
          workflowsDir,
          '..',
          'scripts',
          'stage-web-shell-visuals.sh',
        );
        const layoutFilterRelative =
          '.github/scripts/stage-web-shell-layout.awk';
        const layoutFilterSource = join(
          workflowsDir,
          '..',
          'scripts',
          'stage-web-shell-layout.awk',
        );
        const captureRecipePaths = [
          '.github/workflows/web-shell-visuals.yml',
          '.github/scripts/ci-runner-routing.test.mjs',
          '.github/scripts/ci/classify-profile.mjs',
          helperRelative,
          layoutFilterRelative,
          'docs/design/2026-11-07-ephemeral-container-runners.md',
          'docs/design/2026-11-07-ephemeral-container-runners.zh-CN.md',
          'scripts/ci/ephemeral-runner/README.md',
        ];
        if (captureRecipeDelta) {
          for (const relative of captureRecipePaths) {
            write(relative, 'capture recipe baseline\n');
          }
        }
        commit('base');
        const baseCommit = run('git', ['rev-parse', 'HEAD'], head);
        const scenarioContents = copyFails
          ? '// The long source makes the real cp hit its write cap.\n'.repeat(
              2048,
            )
          : !scenarioHasBaseProtocol
            ? 'const expectedWidth = Math.min(Math.max(390 * 0.7, 276), 420);\n'
            : usesRealFixture || baseHasCurrentContract
              ? readFileSync(join(workflowsDir, '..', '..', fixture), 'utf8')
              : e2eSupportChange
                ? [
                    "import { density } from '../utils/sessionListDensityFixture.ts';",
                    "import { dependency } from './sessionListDependency.mjs';",
                    "if (density !== 'updated density helper') throw new Error('stale helper');",
                    "if (dependency !== 'staged') throw new Error('stale dependency');",
                    '',
                  ].join('\n')
                : 'const usesCurrentBase = process.env.WEB_SHELL_VISUALS_BASE_CURRENT_LAYOUT;\n';
        if (headDeletesFixture) {
          run('git', ['rm', '--quiet', fixture], head);
        } else {
          write(fixture, scenarioContents);
        }
        if (execChange === 'delete') {
          rmSync(join(head, execFixture), { force: true });
        } else if (!singleSpecChange) {
          write(
            execFixture,
            execChange === 'modify'
              ? 'changed exec fixture\n'
              : readFileSync(
                  join(workflowsDir, '..', '..', execFixture),
                  'utf8',
                ),
          );
        }
        if (e2eSupportChange) {
          write(
            'packages/web-shell/client/e2e/visuals/sessionListDependency.mjs',
            "export const dependency = 'staged';\n",
          );
          write(
            'packages/web-shell/client/e2e/utils/sessionListDensityFixture.ts',
            "export const density = 'updated density helper';\n",
          );
        }
        if (usesRealFixture || baseHasCurrentContract) {
          write(
            'packages/web-shell/client/e2e/utils/sessionListDensityFixture.ts',
            readFileSync(
              join(
                workflowsDir,
                '..',
                '..',
                'packages/web-shell/client/e2e/utils/sessionListDensityFixture.ts',
              ),
              'utf8',
            ),
          );
        }
        if (supportedDependencyOnly) {
          rmSync(
            join(
              head,
              'packages/web-shell/client/e2e/visuals/sessionListDependency.mjs',
            ),
            { force: true },
          );
        }
        if (hasProductionDelta) {
          write('packages/web-shell/client/other-feature.ts', 'changed UI');
        }
        if (runtimeDeltaPath) {
          write(runtimeDeltaPath, 'changed runtime input\n');
        }
        if (captureRecipeDelta) {
          for (const relative of captureRecipePaths) {
            write(relative, 'capture recipe updated\n');
          }
        }
        write(helperRelative, readFileSync(helperSource, 'utf8'));
        write(
          layoutFilterRelative,
          `${readFileSync(layoutFilterSource, 'utf8')}${captureRecipeDelta ? '# capture recipe updated\n' : ''}`,
        );
        commit('head');
        const headCommit = run('git', ['rev-parse', 'HEAD'], head);
        run('git', ['branch', 'review-base', baseCommit], head);
        run(
          'git',
          [
            'clone',
            '--quiet',
            '--no-local',
            '--depth',
            '1',
            '--branch',
            'review-base',
            head,
            base,
          ],
          head,
        );
        assert.equal(
          existsSync(join(head, helperRelative)),
          true,
          `${label}: the staged head contains the real helper`,
        );
        assert.equal(
          existsSync(join(head, execFixture)),
          !singleSpecChange && execChange !== 'delete',
          `${label}: the head exec scenario must match the declared input`,
        );
        assert.equal(
          existsSync(join(base, helperRelative)),
          captureRecipeDelta,
          `${label}: the independent base must have only the declared helper state`,
        );
        const hasHeadObject = () =>
          spawnSync('git', ['-C', base, 'cat-file', '-e', headCommit], {
            cwd: base,
            env,
            encoding: 'utf8',
          }).status === 0;
        assert.equal(
          hasHeadObject(),
          false,
          `${label}: the independent shallow base must not already contain the PR head object`,
        );
        if (directoryTarget) {
          rmSync(join(base, fixture), { recursive: true, force: true });
          mkdirSync(join(base, fixture), { recursive: true });
          writeFileSync(
            join(base, fixture, 'index.ts'),
            'legacy nested fixture\n',
          );
        }
        if (danglingSymlinkTarget) {
          const target = join(base, fixture);
          rmSync(target, { recursive: true, force: true });
          mkdirSync(dirname(target), { recursive: true });
          symlinkSync(join(root, 'missing-scenario-target.spec.ts'), target);
        }
        if (fetchFails) {
          renameSync(
            join(head, '.git', 'objects'),
            join(head, '.git', 'objects.offline'),
          );
        }
        if (compareFailure) {
          const realGit = run(
            'bash',
            ['--noprofile', '--norc', '-c', 'command -v git'],
            head,
          );
          assert.match(realGit, /^\/[\w./-]+$/, label);
          const faultGitDir = join(root, 'fault-git-bin');
          mkdirSync(faultGitDir, { recursive: true });
          const option =
            compareFailure === 'e2e-status'
              ? '--name-status'
              : compareFailure === 'e2e'
                ? '--name-only'
                : '--quiet';
          writeFileSync(
            join(faultGitDir, 'git'),
            `#!/bin/bash\nif [ "$1" = diff ] && [ "$2" = "${option}" ]; then\n  exit ${compareFailure === 'repo' ? 128 : 2}\nfi\nexec "${realGit}" "$@"\n`,
            { mode: 0o755 },
          );
          env.PATH = `${faultGitDir}:${env.PATH}`;
        }
        if (copyFailureTarget) {
          const command = copyFailureTarget;
          const realCommand = run(
            'bash',
            ['--noprofile', '--norc', '-c', `command -v ${command}`],
            head,
          );
          assert.match(realCommand, /^\/[\w./-]+$/, label);
          const faultBin = join(root, 'partial-copy-failure-bin');
          mkdirSync(faultBin, { recursive: true });
          const failureCondition =
            command === 'cp'
              ? '[[ "$2" == *sessionListDensityFixture.ts.staging-tmp ]]'
              : '[ "$4" = "packages/web-shell/client/e2e/utils/sessionListDensityFixture.ts" ]';
          writeFileSync(
            join(faultBin, command),
            `#!/bin/bash\nif ${failureCondition}; then\n  exit 42\nfi\nexec "${realCommand}" "$@"\n`,
            { mode: 0o755 },
          );
          env.PATH = `${faultBin}:${env.PATH}`;
        }
        const stagingResult = spawnSync('bash', ['-euc', staging.run], {
          cwd: base,
          env,
          encoding: 'utf8',
          timeout: 10_000,
        });
        const stagingOutput = `${stagingResult.stdout}\n${stagingResult.stderr}`;
        assert.equal(
          stagingResult.status,
          0,
          `${label}: ${stagingResult.error ?? stagingOutput}`,
        );
        assert.equal(
          hasHeadObject(),
          !fetchFails,
          `${label}: the e2e compatibility comparison imports the PR head object`,
        );
        const expectsUnknownBaseLayout =
          expectedBaseLayout === 'unknown' ||
          layoutVariant === 'unknown' ||
          layoutVariant === 'comment-only' ||
          (inlinePin && !legacyLayout);
        const shouldBackport =
          execChange === 'add' &&
          !headDeletesFixture &&
          !e2eSupportChange &&
          !expectsUnknownBaseLayout &&
          !legacyLayout &&
          !hasProductionDelta &&
          !runtimeDeltaPath &&
          !fetchFails &&
          !compareFailure &&
          !copyFailureTarget &&
          !copyFails &&
          !directoryTarget &&
          !danglingSymlinkTarget;
        const expectedCurrentCapability = shouldBackport
          ? scenarioHasBaseProtocol
          : baseHasCurrentContract;
        const resolvedBaseLayout =
          expectedBaseLayout ??
          (expectsUnknownBaseLayout ? 'unknown' : legacyLayout ? 0 : 1);
        const expectedBeforeInclusion =
          resolvedBaseLayout !== 'unknown' &&
          existsSync(join(base, fixture)) &&
          statSync(join(base, fixture)).isFile() &&
          (resolvedBaseLayout === 0 ||
            expectedCurrentCapability ||
            (!hasBaseFixture && !hasProductionDelta && scenarioHasBaseProtocol))
            ? 1
            : 0;
        assert.equal(
          readFileSync(outputPath, 'utf8').trim(),
          [
            `baseTouchActions=${hasActionSheet && hasTouchHook ? 1 : 0}`,
            `baseCurrentLayout=${resolvedBaseLayout}`,
            `baseIncludeSessionList=${expectedBeforeInclusion}`,
          ].join('\n'),
          label,
        );
        const outputFields = Object.fromEntries(
          readFileSync(outputPath, 'utf8')
            .trim()
            .split(/\r?\n/)
            .map((line) => line.split('=')),
        );
        const executeBefore = (includeSessionList) => {
          const argumentFile = join(root, 'before-arguments.txt');
          const npmBin = join(root, 'capture-npm-bin');
          mkdirSync(npmBin, { recursive: true });
          writeFileSync(
            join(npmBin, 'npm'),
            `#!/bin/sh\necho "$@" > "$PR18852_BEFORE_ARGS"\n`,
            { mode: 0o755 },
          );
          const beforeEnv = {
            ...env,
            ...capture.env,
            WEB_SHELL_VISUALS_BASE_TOUCH_ACTIONS: outputFields.baseTouchActions,
            WEB_SHELL_VISUALS_BASE_CURRENT_LAYOUT:
              outputFields.baseCurrentLayout,
            PR18852_BEFORE_ARGS: argumentFile,
          };
          if (includeSessionList === undefined) {
            delete beforeEnv.WEB_SHELL_VISUALS_BASE_INCLUDE_SESSION_LIST;
          } else {
            beforeEnv.WEB_SHELL_VISUALS_BASE_INCLUDE_SESSION_LIST =
              includeSessionList;
          }
          beforeEnv.PATH = `${npmBin}:${beforeEnv.PATH}`;
          const result = spawnSync('bash', ['-euc', capture.run], {
            cwd: base,
            env: beforeEnv,
            encoding: 'utf8',
            timeout: 10_000,
          });
          assert.equal(
            result.status,
            0,
            `${label}: ${result.error ?? result.stdout}${result.stderr}`,
          );
          const args = readFileSync(argumentFile, 'utf8').trim().split(/\s+/);
          assert.deepEqual(args.slice(0, 5), [
            'run',
            'test:e2e:visuals',
            '--workspace=packages/web-shell',
            '--',
            '--workers=2',
          ]);
          for (const spec of [
            'screenshots.spec.ts',
            'workflow-page.spec.ts',
            'git-branch-picker.spec.ts',
            'session-workflow.spec.ts',
            'collaboration.spec.ts',
            'ask-user-details.spec.ts',
            execFixture,
          ]) {
            assert.ok(
              args.includes(basename(spec)),
              `${label}: before must keep ${JSON.stringify(spec)} in ${JSON.stringify(args)}`,
            );
          }
          assert.equal(
            args.includes(basename(fixture)),
            includeSessionList === '1',
            `${label}: unsafe before scenario selection: ${args.join(' ')}`,
          );
        };

        executeBefore(String(expectedBeforeInclusion));
        if (expectedBeforeInclusion === 0) {
          executeBefore(undefined);
        }

        const stagedContents =
          existsSync(join(base, fixture)) &&
          statSync(join(base, fixture)).isFile()
            ? readFileSync(join(base, fixture), 'utf8')
            : undefined;
        if (hasProductionDelta && !hasBaseFixture) {
          for (const relative of [
            fixture,
            execFixture,
            'packages/web-shell/client/e2e/utils/sessionListDensityFixture.ts',
          ]) {
            assert.equal(
              existsSync(join(base, relative)),
              false,
              `${label}: a production delta must not inject ${relative}`,
            );
          }
        }
        if (execChange !== 'add') {
          assert.equal(stagedContents, baseFixtureContents, label);
          assert.equal(
            readFileSync(join(base, execFixture), 'utf8'),
            'legacy exec fixture\n',
            `${label}: the coupled exec fixture must preserve its base bytes`,
          );
          assert.equal(
            existsSync(
              join(
                base,
                'packages/web-shell/client/e2e/utils/sessionListDensityFixture.ts',
              ),
            ),
            false,
            `${label}: coupled exec changes must not inject a different helper`,
          );
          assert.match(
            stagingOutput,
            /coupled e2e changes preserve the available base scenario and helpers/,
            label,
          );
        }
        const expectedInjectedFixture =
          hasProductionDelta && !hasBaseFixture
            ? undefined
            : e2eSupportChange ||
                copyFailureTarget ||
                (compareFailure && compareFailure !== 'repo')
              ? hasBaseFixture
                ? baseFixtureContents
                : undefined
              : scenarioContents;
        if (directoryTarget) {
          const target = join(base, fixture);
          assert.equal(statSync(target).isDirectory(), true, label);
          assert.equal(
            readFileSync(join(target, 'index.ts'), 'utf8'),
            'legacy nested fixture\n',
            label,
          );
          assert.equal(
            existsSync(join(target, 'mobile-session-list.spec.ts.staging-tmp')),
            false,
            `${label}: a directory target must not absorb the temporary file`,
          );
          assert.equal(
            existsSync(join(base, `${fixture}.staging-tmp`)),
            false,
            label,
          );
          const warnings = stagingOutput
            .split('\n')
            .filter((line) => line.includes('could not'));
          assert.equal(
            warnings.length,
            1,
            `${label}: an invalid group must stop after one warning, not retry the failed replacement`,
          );
          assert.ok(
            stagingOutput.includes(`could not stage ${fixture}`),
            label,
          );
          assert.ok(
            !stagingOutput.includes('could not copy the corrected scenario'),
            `${label}: a failed group must not continue with a backport`,
          );
        }
        if (danglingSymlinkTarget) {
          const target = join(base, fixture);
          assert.equal(lstatSync(target).isSymbolicLink(), true, label);
          assert.equal(existsSync(target), false, label);
          for (const relative of [
            `${fixture}.staging-tmp`,
            execFixture,
            `${execFixture}.staging-tmp`,
            'packages/web-shell/client/e2e/utils/sessionListDensityFixture.ts',
            'packages/web-shell/client/e2e/utils/sessionListDensityFixture.ts.staging-tmp',
          ]) {
            assert.equal(
              existsSync(join(base, relative)),
              false,
              `${label}: a dangling symlink target must not stage or leave ${relative}`,
            );
          }
          const warnings = stagingOutput
            .split('\n')
            .filter((line) => line.includes('could not'));
          assert.equal(
            warnings.length,
            1,
            `${label}: a dangling symlink target must stop after one warning`,
          );
          assert.ok(
            stagingOutput.includes(`could not stage ${fixture}`),
            label,
          );
          assert.ok(
            !stagingOutput.includes('could not copy the corrected scenario'),
            `${label}: a dangling symlink failure must not attempt a backport`,
          );
        }
        if (copyFails) {
          assert.equal(
            existsSync(join(base, `${fixture}.staging-tmp`)),
            false,
            `${label}: failed copy must clean the scenario temporary file`,
          );
          assert.equal(
            existsSync(join(base, execFixture)),
            false,
            `${label}: a failed exec injection must not leave a partial scenario`,
          );
          assert.equal(
            existsSync(join(base, `${execFixture}.staging-tmp`)),
            false,
            `${label}: failed exec injection must clean its temporary file`,
          );
          assert.equal(
            existsSync(
              join(
                base,
                'packages/web-shell/client/e2e/utils/sessionListDensityFixture.ts.staging-tmp',
              ),
            ),
            false,
            `${label}: failed copy must clean the density helper temporary file`,
          );
          assert.equal(
            stagedContents,
            hasBaseFixture ? baseFixtureContents : undefined,
            label,
          );
          assert.match(stagingOutput, /could not (?:stage|copy)/, label);
          assert.match(
            stagingOutput,
            /File size limit exceeded/,
            `${label}: the real copy must reach its injected write limit`,
          );
          if (singleSpecChange) {
            assert.match(
              stagingOutput,
              /could not copy the corrected scenario/,
              `${label}: a failed direct backport must be reported`,
            );
          } else if (hasBaseFixture && !legacyLayout && !inlinePin) {
            assert.doesNotMatch(
              stagingOutput,
              /could not copy the corrected scenario/,
              `${label}: a failed group must not attempt a later backport either`,
            );
          }
        } else if (
          hasBaseFixture &&
          !directoryTarget &&
          !danglingSymlinkTarget
        ) {
          assert.equal(
            stagedContents,
            shouldBackport ? scenarioContents : baseFixtureContents,
            label,
          );
        } else if (!directoryTarget && !danglingSymlinkTarget) {
          if (
            usesRealFixture &&
            !hasProductionDelta &&
            expectedInjectedFixture !== undefined
          ) {
            assert.equal(
              readFileSync(
                join(
                  base,
                  'packages/web-shell/client/e2e/utils/sessionListDensityFixture.ts',
                ),
                'utf8',
              ),
              readFileSync(
                join(
                  workflowsDir,
                  '..',
                  '..',
                  'packages/web-shell/client/e2e/utils/sessionListDensityFixture.ts',
                ),
                'utf8',
              ),
              `${label}: scenario injection must include the matching density helper`,
            );
            assert.equal(
              readFileSync(join(base, execFixture), 'utf8'),
              readFileSync(join(workflowsDir, '..', '..', execFixture), 'utf8'),
              `${label}: the new exec scenario must be injected with its exact head contents`,
            );
          }
          if (expectedInjectedFixture !== undefined) {
            assert.equal(stagedContents, expectedInjectedFixture, label);
            assert.match(
              stagedContents,
              /const LEGACY_BASE_LAYOUT =\s*IS_BASE_CAPTURE &&\s*BASE_LAYOUT === '0';/,
              `${label}: injected legacy scenario must branch on observed base capability`,
            );
            assert.match(
              stagedContents,
              /LEGACY_BASE_LAYOUT\s*\?\s*Math\.min\(Math\.max\(390 \* 0\.7, 276\), 420\)/,
              `${label}: injected legacy scenario must retain its original sidebar assertion`,
            );
            assert.equal(
              [
                ...stagedContents.matchAll(
                  /if \(LEGACY_BASE_LAYOUT\) \{[\s\S]{0,400}?getByRole\('button', \{ name: 'Pin', exact: true \}\),\s*\)\.toBeVisible\(\);/g,
                ),
              ].length,
              2,
              `${label}: both mobile and desktop must preserve inline Pin on legacy bases`,
            );
            assert.match(
              stagedContents,
              /expect\(titleBox\.width\)\.toBeGreaterThan\(LEGACY_BASE_LAYOUT \? 100 : 120\);/,
              `${label}: injected scenario must keep >120 on current/after while preserving the legacy desktop-title compatibility bound`,
            );
          }
        }
        if (expectsUnknownBaseLayout && stagedContents === scenarioContents) {
          assert.match(
            stagedContents,
            /test\.skip\(\s*UNKNOWN_BASE_LAYOUT,/,
            `${label}: an unknown base layout must explicitly skip the injected incompatible before scenario`,
          );
        }
        if (
          usesRealFixture &&
          !directoryTarget &&
          !legacyLayout &&
          !hasActionSheet &&
          !hasTouchHook &&
          shouldBackport
        ) {
          assert.match(
            stagedContents,
            /if \(LEGACY_BASE_MENU\) \{\s*const menu = page\.getByRole\('menu'\);/,
            `${label}: modern layout must retain legacy menu expectations when action-sheet integration is absent`,
          );
          assert.equal(
            [
              ...stagedContents.matchAll(
                /if \(LEGACY_BASE_LAYOUT\) await expect\(pin\)\.toHaveCount\(0\);\s+else\s+await expect\(pin\)\.toBeVisible\(\);/g,
              ),
            ].length,
            2,
            `${label}: moving Pin out of the inline row must not remove it from the ordinary menu`,
          );
        }
        if (fetchFails) {
          assert.match(
            stagingOutput,
            /could not import the PR head locally/,
            `${label}: fetch failures must be explained without sinking the preview`,
          );
          assert.doesNotMatch(
            stagingOutput,
            /could not compare (?:e2e inputs|remaining runtime inputs)/,
            `${label}: failed head import must stop before comparisons`,
          );
        }
        if (headDeletesFixture) {
          assert.doesNotMatch(
            stagingOutput,
            /could not (?:stage|copy|compare)/,
            `${label}: a deleted head scenario must be skipped without trying to copy it`,
          );
        }
        if (copyFailureTarget) {
          for (const relative of [
            fixture,
            execFixture,
            'packages/web-shell/client/e2e/utils/sessionListDensityFixture.ts',
          ]) {
            assert.equal(
              existsSync(join(base, relative)),
              false,
              `${label}: a partial group failure must roll back ${relative}`,
            );
            assert.equal(
              existsSync(join(base, `${relative}.staging-tmp`)),
              false,
              `${label}: group rollback must remove ${relative}.staging-tmp`,
            );
          }
          assert.match(
            stagingOutput,
            /restored base files without mixing e2e inputs/,
            label,
          );
        }
        if (supportedDependencyOnly) {
          assert.equal(
            existsSync(
              join(
                head,
                'packages/web-shell/client/e2e/visuals/sessionListDependency.mjs',
              ),
            ),
            false,
            `${label}: the modified-supported shape must not rely on an unknown dependency`,
          );
          assert.equal(
            existsSync(join(base, execFixture)),
            false,
            `${label}: modified known e2e files must not be mistaken for safe additions`,
          );
        }
        if (e2eSupportChange) {
          assert.equal(
            readFileSync(
              join(
                base,
                'packages/web-shell/client/e2e/utils/sessionListDensityFixture.ts',
              ),
              'utf8',
            ),
            "export const density = 'original density helper';\n",
            `${label}: coupled e2e changes must preserve the base helpers`,
          );
          assert.match(
            stagingOutput,
            /coupled e2e changes/,
            `${label}: coupled inputs must explain why no head files were injected`,
          );
          if (headDeletesFixture) {
            assert.equal(
              existsSync(join(base, execFixture)),
              false,
              `${label}: a deleted target must not allow a coupled exec/helper mix into base`,
            );
          }
        }
        if (compareFailure) {
          assert.match(
            stagingOutput,
            ['e2e', 'e2e-status'].includes(compareFailure)
              ? /could not compare e2e inputs \(status 2\)/
              : /could not compare the remaining runtime inputs \(status 128\)/,
            `${label}: comparison failure must explain why the base was preserved`,
          );
          assert.equal(
            stagedContents,
            hasBaseFixture ? 'historical fixture' : undefined,
            `${label}: comparison failure must leave the base scenario present and unchanged`,
          );
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      hasProductionDelta: false,
      label: 'matching touch contract and test-only delta is backported',
    });
    runStaging({
      hasActionSheet: false,
      hasTouchHook: true,
      hasProductionDelta: false,
      legacyLayout: true,
      label:
        'legacy layout without the action-sheet component preserves the base fixture',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: false,
      hasProductionDelta: false,
      legacyLayout: true,
      label:
        'legacy layout without the touch-selection hook preserves the base fixture',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      hasProductionDelta: true,
      label:
        'a production delta with a protocol-unaware fixture goes after-only',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      hasProductionDelta: true,
      baseHasCurrentContract: true,
      label: 'a production delta retains an already capability-aware fixture',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      singleSpecChange: true,
      label: 'a real single-spec e2e change reaches the compatible backport',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      hasProductionDelta: false,
      headDeletesFixture: true,
      label: 'a deleted head scenario preserves its historical base fixture',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      hasProductionDelta: false,
      headDeletesFixture: true,
      e2eSupportChange: true,
      label:
        'deleting a scenario while changing helpers must preserve every base file',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      hasProductionDelta: false,
      e2eSupportChange: true,
      label: 'coupled e2e changes preserve the base scenario and helpers',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      hasProductionDelta: false,
      e2eSupportChange: true,
      hasBaseFixture: false,
      label:
        'coupled e2e changes must not inject a new scenario beside a stale helper',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      hasProductionDelta: false,
      e2eSupportChange: true,
      supportedDependencyOnly: true,
      label:
        'modified supported files are rejected without an unknown dependency mask',
    });
    for (const runtimeDeltaPath of [
      'package.json',
      'pnpm-lock.yaml',
      'packages/web-shell/package.json',
      'packages/web-shell/playwright.visuals.config.ts',
      'packages/web-shell/tsconfig.json',
      'packages/web-shell/vite.config.ts',
      'packages/web-shell/pierre-build.ts',
      'packages/sdk-typescript/src/daemon/standalone-sessions.ts',
    ]) {
      runStaging({
        hasActionSheet: true,
        hasTouchHook: true,
        hasProductionDelta: false,
        runtimeDeltaPath,
        label: `${runtimeDeltaPath} changes preserve the historical base runtime`,
      });
    }
    runStaging({
      hasActionSheet: false,
      hasTouchHook: false,
      hasProductionDelta: false,
      hasBaseFixture: false,
      usesRealFixture: true,
      legacyLayout: true,
      label: 'legacy base injection preserves its historical UI contract',
    });
    runStaging({
      hasActionSheet: false,
      hasTouchHook: false,
      hasProductionDelta: false,
      hasBaseFixture: true,
      usesRealFixture: true,
      layoutVariant: 'hover-coarse-transition',
      label:
        'historical hover-none plus coarse modern layout with legacy menu gets the single-file correction',
    });
    runStaging({
      hasActionSheet: false,
      hasTouchHook: false,
      hasProductionDelta: false,
      hasBaseFixture: true,
      usesRealFixture: true,
      layoutVariant: 'coarse-hover-transition',
      label:
        'reversed coarse plus hover-none modern layout with legacy menu gets the single-file correction',
    });
    runStaging({
      hasActionSheet: false,
      hasTouchHook: false,
      layoutVariant: 'hover-none-only',
      expectedBaseLayout: 'unknown',
      label: 'bare hover-none without pointer-coarse remains unknown',
    });
    runStaging({
      hasActionSheet: false,
      hasTouchHook: false,
      inlinePin: true,
      layoutVariant: 'default-70-coarse-90',
      expectedBaseLayout: 'unknown',
      label:
        'a non-85 coarse width override does not fall back to a root 70 layout',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      layoutVariant: 'coarse-85-then-root-70',
      expectedBaseLayout: 'unknown',
      label:
        'a root width declaration after a coarse 85 block does not certify current layout',
    });
    runStaging({
      hasActionSheet: false,
      hasTouchHook: false,
      inlinePin: true,
      layoutVariant: 'compact-brace-media',
      expectedBaseLayout: 'unknown',
      label:
        'compact media immediately following a closing brace is still evaluated',
    });
    runStaging({
      hasActionSheet: false,
      hasTouchHook: false,
      inlinePin: true,
      layoutVariant: 'mixed-root-unrelated-media',
      expectedBaseLayout: 'unknown',
      label:
        'mixed root 70 and 85 widths stay unknown even when unrelated media is present',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      hasProductionDelta: false,
      usesRealFixture: true,
      layoutVariant: 'root-85-unrelated-media',
      label: 'unrelated media does not hide a known root 85 width',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      hasProductionDelta: false,
      hasBaseFixture: false,
      hasBaseDensityHelper: true,
      usesRealFixture: true,
      label:
        'adding both mobile and exec specs with an existing density helper stages both cleanly',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      inlineActionDeclarationOverride: [
        'export const DEFAULT_INLINE_ACTION_ITEMS:',
        '  readonly WebShellSidebarSessionInlineActionItem[]',
        '  // legacy pin',
        "  = ['pin'];",
      ].join('\n'),
      expectedBaseLayout: 'unknown',
      label:
        'a multiline type annotation pushing = past the grep window stays unknown',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      inlineActionDeclarationOverride: [
        'export const DEFAULT_INLINE_ACTION_ITEMS: readonly Item[] =',
        '  resolveDefaultInlineItems();',
        'const UNRELATED: string[] = [];',
      ].join('\n'),
      expectedBaseLayout: 'unknown',
      label:
        'a function-call inline-action initializer does not borrow an unrelated empty array',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      inlineActionDeclarationOverride:
        'DEFAULT_INLINE_ACTION_ITEMS: readonly WebShellSidebarSessionInlineActionItem[];',
      expectedBaseLayout: 'unknown',
      label:
        'a type declaration without = does not treat type brackets as an empty list',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      inlineActionDeclarationOverride: [
        '// DEFAULT_INLINE_ACTION_ITEMS: = [];',
        "export const DEFAULT_INLINE_ACTION_ITEMS: readonly Item[] = ['pin'];",
      ].join('\n'),
      expectedBaseLayout: 'unknown',
      label:
        'duplicate inline-action matches remain unknown rather than picking one',
    });
    runStaging({
      hasActionSheet: false,
      hasTouchHook: false,
      hasProductionDelta: false,
      hasBaseFixture: true,
      usesRealFixture: true,
      label: 'modern layout with legacy menu gets the single-file correction',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      hasProductionDelta: false,
      fetchFails: true,
      label: 'local head fetch failure preserves the base and preview',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      hasProductionDelta: false,
      captureRecipeDelta: true,
      label: 'capture-recipe-only changes still get the single-file correction',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      layoutVariant: 'production-current',
      label: 'the real coarse 85 layout remains recognized and selectable',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      layoutVariant: 'fine-85-coarse-70',
      expectedBaseLayout: 'unknown',
      label: 'fine-pointer 85 does not overwrite coarse 70 recognition',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      layoutVariant: 'default-85-coarse-70',
      expectedBaseLayout: 'unknown',
      label: 'default 85 with a coarse 70 override is not current-compatible',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      layoutVariant: 'fine-only-85',
      expectedBaseLayout: 'unknown',
      label: 'a fine-only rule cannot establish coarse 85 layout',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      layoutVariant: 'fine-nested-coarse',
      expectedBaseLayout: 'unknown',
      label: 'a coarse rule nested inside fine remains unknown',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      layoutVariant: 'coarse-nested-fine',
      expectedBaseLayout: 'unknown',
      label: 'a fine rule nested inside coarse remains unknown',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      layoutVariant: 'conditional-coarse-viewport',
      expectedBaseLayout: 'unknown',
      label:
        'an unsatisfied viewport plus coarse declaration is not current-compatible',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      layoutVariant: 'conditional-supports',
      expectedBaseLayout: 'unknown',
      label:
        'an additional supports condition blocks unsupported layout claims',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      layoutVariant: 'conditional-container',
      expectedBaseLayout: 'unknown',
      label:
        'an additional container condition blocks unsupported layout claims',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      layoutVariant: 'conditional-layer',
      expectedBaseLayout: 'unknown',
      label: 'an additional layer blocks unsupported layout claims',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      layoutVariant: 'nested-viewport',
      expectedBaseLayout: 'unknown',
      label: 'an outer viewport condition cannot expose a nested coarse width',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      layoutVariant: 'unrelated-selector',
      expectedBaseLayout: 'unknown',
      label: 'another selector or property cannot establish sidebar width',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      layoutVariant: 'coarse-grouped-selector',
      expectedBaseLayout: 'unknown',
      label: 'grouped coarse selectors cannot hide a later legacy width',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      layoutVariant: 'root-grouped-selector',
      expectedBaseLayout: 'unknown',
      label: 'grouped root selectors cannot hide a legacy width',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      layoutVariant: 'multiline-grouped-selector',
      expectedBaseLayout: 'unknown',
      label: 'multiline grouped coarse selectors cannot hide a legacy width',
    });
    runStaging({
      hasActionSheet: false,
      hasTouchHook: false,
      inlinePin: true,
      layoutVariant: 'sidebar-nested-media',
      expectedBaseLayout: 'unknown',
      label: 'a media block nested inside a sidebar rule remains unknown',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      layoutVariant: 'compact-mixed-widths',
      expectedBaseLayout: 'unknown',
      label: 'separate widths in a compact coarse block must both be read',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      layoutVariant: 'compact-fine',
      expectedBaseLayout: 'unknown',
      label: 'compact fine media cannot establish current coarse selection',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      hasProductionDelta: false,
      usesRealFixture: true,
      layoutVariant: 'compact-coarse',
      label: 'a complete single-line coarse rule remains selectable',
    });
    runStaging({
      hasActionSheet: false,
      hasTouchHook: false,
      hasProductionDelta: false,
      usesRealFixture: true,
      inlinePin: true,
      layoutVariant: 'legacy-unrelated-media',
      expectedBaseLayout: 0,
      label: 'unrelated media does not erase a known root legacy width',
    });
    runStaging({
      hasActionSheet: false,
      hasTouchHook: false,
      hasBaseFixture: false,
      hasProductionDelta: true,
      usesRealFixture: true,
      legacyLayout: true,
      label: 'a production delta blocks all staging on a legacy base',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      hasProductionDelta: false,
      execChange: 'modify',
      label: 'a modified exec scenario preserves the coupled base inputs',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      hasProductionDelta: false,
      execChange: 'delete',
      label: 'a deleted exec scenario preserves the coupled base inputs',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      hasBaseFixture: false,
      usesRealFixture: true,
      hasProductionDelta: true,
      label:
        'a missing mobile spec is not injected when production code also changes',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      inlineActionItems: null,
      expectedBaseLayout: 'unknown',
      label:
        'a missing inline-action declaration cannot establish current compatibility',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      inlineActionItems: " ['pin', 'delete'];",
      expectedBaseLayout: 'unknown',
      label:
        'an unrecognized inline-action list is not treated as no inline pin',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      baseHasCurrentContract: true,
      scenarioHasBaseProtocol: false,
      singleSpecChange: true,
      label: 'copying a protocol-unaware head spec does not make it compatible',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      hasProductionDelta: false,
      usesRealFixture: true,
      layoutVariant: 'compact',
      label:
        'equivalent compact current-width syntax preserves current layout detection',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      hasProductionDelta: false,
      hasBaseFixture: true,
      usesRealFixture: true,
      layoutVariant: 'unknown',
      label:
        'an unknown base layout opts out of the incompatible before scenario',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      hasProductionDelta: false,
      hasBaseFixture: true,
      layoutVariant: 'comment-only',
      label:
        'a commented current-width example cannot establish current layout',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      hasProductionDelta: false,
      inlinePin: true,
      label:
        'ambiguous width and legacy inline Pin preserves the base fixture as unknown',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      hasProductionDelta: false,
      usesRealFixture: true,
      layoutVariant: 'mixed-widths',
      inlinePin: true,
      label:
        'both current and historical widths with inline Pin remain unknown',
    });
    runStaging({
      hasActionSheet: false,
      hasTouchHook: false,
      hasProductionDelta: false,
      usesRealFixture: true,
      legacyLayout: true,
      layoutVariant: 'short-legacy',
      label: 'the historical 0.7 shorthand keeps its legacy layout and fixture',
    });
    runStaging({
      hasActionSheet: true,
      hasTouchHook: true,
      hasProductionDelta: false,
      hasBaseFixture: false,
      usesRealFixture: true,
      layoutVariant: 'unknown',
      label:
        'an injected scenario on an unknown base keeps its skip guard and stays excluded from before',
    });
    runStaging({
      hasActionSheet: false,
      hasTouchHook: false,
      hasProductionDelta: false,
      hasBaseFixture: true,
      usesRealFixture: true,
      directoryTarget: true,
      label:
        'a directory-shaped scenario target fails without a misplaced temporary file',
    });
    // The failure injector uses a POSIX file-size limit.
    if (process.platform !== 'win32') {
      runStaging({
        hasActionSheet: true,
        hasTouchHook: true,
        hasProductionDelta: false,
        hasBaseFixture: false,
        usesRealFixture: true,
        danglingSymlinkTarget: true,
        label:
          'a dangling-symlink scenario target fails without replacing the link',
      });
      runStaging({
        hasActionSheet: true,
        hasTouchHook: true,
        hasProductionDelta: false,
        copyFails: true,
        label: 'a partial copy preserves the original base fixture',
      });
      runStaging({
        hasActionSheet: true,
        hasTouchHook: true,
        singleSpecChange: true,
        copyFails: true,
        label:
          'a failed corrected-spec backport preserves the original base content',
      });
      runStaging({
        hasActionSheet: false,
        hasTouchHook: false,
        hasProductionDelta: false,
        hasBaseFixture: false,
        usesRealFixture: true,
        legacyLayout: true,
        copyFails: true,
        label: 'a failed injection does not leave a partial base scenario',
      });
      runStaging({
        hasActionSheet: true,
        hasTouchHook: true,
        hasProductionDelta: false,
        hasBaseFixture: false,
        compareFailure: 'e2e',
        label:
          'an e2e comparison error preserves the base without injecting head files',
      });
      runStaging({
        hasActionSheet: true,
        hasTouchHook: true,
        hasProductionDelta: false,
        e2eSupportChange: true,
        supportedDependencyOnly: true,
        compareFailure: 'e2e-status',
        label:
          'a name-status comparison failure also preserves the base inputs',
      });
      runStaging({
        hasActionSheet: true,
        hasTouchHook: true,
        hasProductionDelta: false,
        hasBaseFixture: false,
        usesRealFixture: true,
        copyFailureTarget: 'cp',
        label:
          'a failed final density-helper copy rolls back the injected group',
      });
      runStaging({
        hasActionSheet: true,
        hasTouchHook: true,
        hasProductionDelta: false,
        hasBaseFixture: false,
        usesRealFixture: true,
        copyFailureTarget: 'mv',
        label: 'a failed final density-helper rename also rolls back the group',
      });
      runStaging({
        hasActionSheet: true,
        hasTouchHook: true,
        hasProductionDelta: false,
        compareFailure: 'repo',
        label: 'a runtime comparison error preserves the base and its warning',
      });
    }
    // Both passes write to FIXED paths under runner.temp, which on the
    // persistent fleet outlives the job. Derive the dir set from the captures'
    // own env rather than hardcoding a pair, so a renamed or newly added output
    // dir cannot escape the clearing step. The clear must be UNCONDITIONAL (a
    // gate reopens the hole on exactly the arm that needs it) and sit above both
    // renders: the after pass is continue-on-error, the base pass is skipped on a
    // failed merge-base/checkout/install, and compose has no `if:` — so an
    // inherited capture set would be diffed as THIS PR's baseline and uploaded
    // as its preview. serve-ab.yml carries the same step for the same reason.
    const outputDirs = new Set();
    for (const s of steps) {
      const dir = s.env?.WEB_SHELL_VISUALS_OUTPUT_DIR;
      if (dir === undefined) continue;
      const under = String(dir).match(/^\$\{\{\s*runner\.temp\s*\}\}\/(.+)$/);
      assert.ok(under, `capture output must live under runner.temp: ${dir}`);
      outputDirs.add(under[1]);
    }
    assert.equal(
      outputDirs.size,
      2,
      'expected the after and before output dirs',
    );
    const clear = steps.find((s) => {
      const run = String(s.run || '');
      return run.includes('rm -rf') && run.includes('RUNNER_TEMP');
    });
    assert.ok(
      clear,
      'the capture must clear inherited runner.temp output dirs',
    );
    assert.equal(
      clear.if,
      undefined,
      'the clear must be unconditional — gating it reopens the stale-baseline hole',
    );
    for (const dir of outputDirs) {
      assert.ok(
        String(clear.run).includes(`"\${RUNNER_TEMP:?}/${dir}"`),
        `the clear must remove ${dir}, with the :? guard against an unset variable`,
      );
    }
    for (const s of renders) {
      assert.ok(
        steps.indexOf(clear) < steps.indexOf(s),
        `the clear must precede ${s.name}`,
      );
    }
    // The slim image needs the DejaVu baseline and ffmpeg at runtime; the
    // install must stay best-effort so its own failure degrades the
    // preview instead of sinking it. Pin the WHOLE package list: the
    // warning prose also says "ffmpeg", and re-adding fonts-dejavu-mono
    // (no bookworm build) fails the entire apt transaction — a mutation
    // that survived every earlier revision of this suite.
    const fonts = steps.find((s) =>
      String(s.run || '').includes('fonts-dejavu-core'),
    );
    assert.equal(fonts?.if, "${{ runner.environment == 'self-hosted' }}");
    assert.match(
      String(fonts.run),
      /apt-get install -y --no-install-recommends fonts-dejavu-core ffmpeg; then/,
    );
    assert.ok(
      !String(fonts.run).includes('fonts-dejavu-mono'),
      'fonts-dejavu-mono has no bookworm build and sinks the transaction',
    );
    // Bounded apt calls: a blackholed mirror must land in the warning
    // branch, not hang until the job cap (Acquire::* + lock timeout, the
    // pooled-apt convention). And verify the baseline after installing —
    // a half-applied transaction otherwise renders drifted shots green.
    assert.match(String(fonts.run), /Acquire::http::Timeout/);
    assert.match(String(fonts.run), /DPkg::Lock::Timeout/);
    assert.match(String(fonts.run), /fc-match[^\n]*sans-serif/);
    assert.match(String(fonts.run), /fc-match[^\n]*monospace/);
    // The step carries no continue-on-error: what keeps a failed install from
    // sinking the job is the shell guard, and the warning has to sit in that
    // guard's failure branch (`else` today, `||` would do). Asserting only
    // /::warning:: would pin the prose, not the degradation path.
    assert.match(
      String(fonts.run),
      /(?:else\s*\n\s*|\|\|\s*)echo "::warning::/,
    );
  });

  it('web-shell-managed-host.yml build: trusted events and trusted PRs use ECS; untrusted forks stay ephemeral', () => {
    // Same credential-free boundary on both self-hosted arms, but the
    // disposable pool is sized for untrusted forks: a trusted PR or post-merge
    // push queueing there delays a fork job that has nowhere else to run.
    // Trusted repo triggers (push/dispatch/merge_group) and trusted PRs take
    // the persistent x64 fleet; only untrusted fork PRs keep the disposable
    // pool. Kill-switch and fork-repo runs revert every trigger to hosted.
    const doc = parse(
      readFileSync(join(workflowsDir, 'web-shell-managed-host.yml'), 'utf8'),
    );
    const runsOn = String(doc.jobs.build['runs-on']);
    const timeout = String(doc.jobs.build['timeout-minutes']);
    for (const eventName of ['push', 'workflow_dispatch', 'merge_group']) {
      assert.deepEqual(
        evalRunsOn(runsOn, { eventName, ecsDisabled: false, sameRepo: true }),
        JSON.parse(ECS),
        `managed-host ${eventName} must route to ECS`,
      );
      assert.deepEqual(
        evalRunsOn(runsOn, { eventName, ecsDisabled: true, sameRepo: true }),
        JSON.parse(HOSTED),
        `managed-host ${eventName} kill-switch must revert to hosted`,
      );
      assert.deepEqual(
        evalRunsOn(runsOn, {
          eventName,
          ecsDisabled: false,
          sameRepo: true,
          repoName: 'fork/qwen-code',
        }),
        JSON.parse(HOSTED),
        `managed-host ${eventName} on non-upstream repo must stay hosted`,
      );
    }
    for (const sameRepo of [true, false]) {
      for (const assoc of ASSOCIATIONS) {
        const trusted = sameRepo || TRUSTED.includes(assoc);
        assert.deepEqual(
          evalRunsOn(runsOn, {
            eventName: 'pull_request',
            ecsDisabled: false,
            sameRepo,
            assoc,
          }),
          trusted ? JSON.parse(ECS) : EPHEMERAL,
          `managed-host PR routing sameRepo=${sameRepo} assoc='${assoc}'`,
        );
        // Where repository variables are visible the kill-switch must return
        // every PR arm to hosted, trusted or not.
        assert.deepEqual(
          evalRunsOn(runsOn, {
            eventName: 'pull_request',
            ecsDisabled: true,
            sameRepo,
            assoc,
          }),
          JSON.parse(HOSTED),
          `kill-switch must revert managed-host PR builds to hosted sameRepo=${sameRepo} assoc='${assoc}'`,
        );
      }
    }
    // The ceiling must be priced by the arm actually selected: 90 buys the
    // disposable pool's cold install, while the warm persistent fleet and the
    // hosted fallback keep 20.
    for (const sameRepo of [true, false]) {
      for (const assoc of ASSOCIATIONS) {
        const trusted = sameRepo || TRUSTED.includes(assoc);
        assert.equal(
          evalExpression(timeout, {
            eventName: 'pull_request',
            ecsDisabled: false,
            sameRepo,
            assoc,
          }),
          trusted ? 20 : 90,
          `managed-host ceiling sameRepo=${sameRepo} assoc='${assoc}'`,
        );
        assert.equal(
          evalExpression(timeout, {
            eventName: 'pull_request',
            ecsDisabled: true,
            sameRepo,
            assoc,
          }),
          20,
          `kill-switch must price managed-host PR builds as hosted sameRepo=${sameRepo} assoc='${assoc}'`,
        );
      }
    }
    for (const eventName of ['push', 'workflow_dispatch', 'merge_group']) {
      for (const ecsDisabled of [false, true]) {
        for (const [sameRepo, assoc] of [
          [true, 'OWNER'],
          [false, 'NONE'],
        ]) {
          assert.equal(
            evalExpression(timeout, {
              eventName,
              ecsDisabled,
              sameRepo,
              assoc,
            }),
            20,
            `managed-host ${eventName} keeps the warm-pool ceiling sameRepo=${sameRepo} assoc='${assoc}' ecsDisabled=${ecsDisabled}`,
          );
        }
      }
    }
  });

  it('managed-agent-loop.yml managed-loop: trusted events and trusted PRs use ECS; untrusted forks stay ephemeral', () => {
    const doc = parse(
      readFileSync(join(workflowsDir, 'managed-agent-loop.yml'), 'utf8'),
    );
    const runsOn = String(doc.jobs['managed-loop']['runs-on']);
    for (const eventName of [
      'push',
      'workflow_dispatch',
      'merge_group',
      'schedule',
    ]) {
      assert.deepEqual(
        evalRunsOn(runsOn, { eventName, ecsDisabled: false, sameRepo: true }),
        JSON.parse(ECS),
        `managed-loop ${eventName} must route to ECS`,
      );
      assert.deepEqual(
        evalRunsOn(runsOn, { eventName, ecsDisabled: true, sameRepo: true }),
        JSON.parse(HOSTED),
        `managed-loop ${eventName} kill-switch must revert to hosted`,
      );
      assert.deepEqual(
        evalRunsOn(runsOn, {
          eventName,
          ecsDisabled: false,
          sameRepo: true,
          repoName: 'fork/qwen-code',
        }),
        JSON.parse(HOSTED),
        `managed-loop ${eventName} on non-upstream repo must stay hosted`,
      );
    }
    for (const sameRepo of [true, false]) {
      for (const assoc of ASSOCIATIONS) {
        const trusted = sameRepo || TRUSTED.includes(assoc);
        assert.deepEqual(
          evalRunsOn(runsOn, {
            eventName: 'pull_request',
            ecsDisabled: false,
            sameRepo,
            assoc,
          }),
          trusted ? JSON.parse(ECS) : EPHEMERAL,
          `managed-loop PR routing sameRepo=${sameRepo} assoc='${assoc}'`,
        );
        assert.deepEqual(
          evalRunsOn(runsOn, {
            eventName: 'pull_request',
            ecsDisabled: true,
            sameRepo,
            assoc,
          }),
          JSON.parse(HOSTED),
          `kill-switch must revert managed-loop to hosted sameRepo=${sameRepo} assoc='${assoc}'`,
        );
      }
    }
    // The lane must not request the generic ARM64 label: the disposable pool
    // deliberately omits it so broad ARM64 selectors cannot admit fork jobs.
    assert.doesNotMatch(runsOn, /"arm64"/);
  });
});

describe('ci.yml web_shell_e2e_smoke runner routing', () => {
  const expression = String(ciDoc.jobs.web_shell_e2e_smoke['runs-on'])
    .replace(/^\$\{\{\s*/, '')
    .replace(/\s*\}\}$/, '');
  const selectSmokeRunner = new Function(
    'needs',
    'fromJSON',
    'contains',
    `return (${expression});`,
  );

  it('uses ARM64 for self-hosted runs while preserving every hosted fallback', () => {
    for (const ecsDisabled of [false, true]) {
      for (const fleet of ['', 'x64', 'arm64', 'hosted']) {
        for (const sameRepo of [false, true]) {
          for (const assoc of ASSOCIATIONS) {
            for (const dispatch of [
              undefined,
              'self-hosted',
              'self-hosted-arm64',
              'hosted',
            ]) {
              const runner = runPickRunner({
                ecsDisabled,
                fleet,
                sameRepo,
                assoc,
                dispatch,
                eventName: dispatch ? 'workflow_dispatch' : 'pull_request',
              });
              assert.deepEqual(
                selectSmokeRunner(
                  { classify_pr: { outputs: { ubuntu_runner: runner } } },
                  JSON.parse,
                  (labels, label) => labels.includes(label),
                ),
                JSON.parse(runner).includes('self-hosted')
                  ? ['self-hosted', 'linux', 'arm64']
                  : JSON.parse(HOSTED),
                JSON.stringify({
                  ecsDisabled,
                  fleet,
                  sameRepo,
                  assoc,
                  dispatch,
                  runner,
                }),
              );
            }
          }
        }
      }
    }
  });

  it('stays hosted when the classifier output is missing', () => {
    assert.deepEqual(
      selectSmokeRunner(
        { classify_pr: { outputs: {} } },
        JSON.parse,
        (labels, label) => labels.includes(label),
      ),
      JSON.parse(HOSTED),
    );
  });
});

describe('ci.yml test_windows runner routing', () => {
  it('keeps every pull request hosted, whoever opens it', () => {
    // A pull_request run executes the workflow YAML from the PR's own merge
    // commit: any PR this lane admits could rewrite `runs-on` in the same
    // diff (editing this file is what classifies it platform-sensitive), so
    // no trust clause evaluated on that event is enforceable. The enforceable
    // shape is unconditional — pull requests never reach the persistent pool.
    for (const sameRepo of [true, false]) {
      for (const assoc of ASSOCIATIONS) {
        assert.deepEqual(
          evalRunsOn(windowsRunsOn, {
            ecsDisabled: false,
            eventName: 'pull_request',
            sameRepo,
            assoc,
          }),
          WIN_HOSTED,
          `pull_request sameRepo=${sameRepo} assoc='${assoc}' must stay hosted`,
        );
      }
    }
  });

  it('uses the Windows pool only in the upstream repository', () => {
    for (const eventName of ['merge_group', 'schedule', 'workflow_dispatch']) {
      const inputs = {
        ecsDisabled: false,
        eventName,
        sameRepo: false,
        assoc: '',
      };
      assert.deepEqual(
        evalRunsOn(windowsRunsOn, inputs),
        WIN_ECS,
        `${eventName} must keep the upstream pool`,
      );
      assert.deepEqual(
        evalRunsOn(windowsRunsOn, { ...inputs, repoName: 'alice/qwen-code' }),
        WIN_HOSTED,
        `${eventName} in a fork must stay hosted`,
      );
    }
  });

  it('the kill-switch wins on every event', () => {
    for (const eventName of [
      'pull_request',
      'merge_group',
      'schedule',
      'workflow_dispatch',
    ]) {
      assert.deepEqual(
        evalRunsOn(windowsRunsOn, {
          ecsDisabled: true,
          eventName,
          sameRepo: true,
          assoc: 'OWNER',
        }),
        WIN_HOSTED,
        `kill-switch must win on ${eventName}`,
      );
    }
  });
});

describe('serve-ab.yml runner routing', () => {
  const runsOn = String(serveAbDoc.jobs.ab['runs-on']);

  it('admits same-repo and write-access fork PRs, guarded by the kill-switch', () => {
    assert.match(runsOn, /head\.repo\.full_name == github\.repository/);
    assert.match(
      runsOn,
      /contains\(fromJSON\('\["OWNER","MEMBER","COLLABORATOR"\]'\), github\.event\.pull_request\.author_association\)/,
    );
    assert.match(runsOn, /vars\.MAINTAINER_ECS_RUNNER_DISABLED != 'true'/);
    assert.match(runsOn, /ecs-qwen/);
    assert.match(runsOn, /ubuntu-latest/);
  });

  it('wipes the reused workspace except the shared root .git before checking out PR code', () => {
    const steps = serveAbDoc.jobs.ab.steps;
    const wipeIndex = steps.findIndex(
      (s) =>
        s.name ===
        'Wipe stale workspace except the shared .git before checkout',
    );
    assert.ok(
      wipeIndex !== -1,
      'self-hosted reuse must not bleed one PR into the next',
    );
    const wipe = steps[wipeIndex];
    assert.equal(wipe.if, "${{ runner.environment == 'self-hosted' }}");
    // The script text alone does not decide whether the wipe runs: the
    // shell wrapper, continue-on-error (step and job level), and env
    // overrides (BASH_ENV, PATH, GITHUB_WORKSPACE) — at step, job, and
    // workflow level — all control whether the pinned command executes
    // and whether its failure fails the job.
    const shell =
      wipe.shell ??
      serveAbDoc.jobs.ab.defaults?.run?.shell ??
      serveAbDoc.defaults?.run?.shell;
    assert.ok(
      shell === undefined || shell === 'bash',
      'the wipe must run under the default bash wrapper',
    );
    assert.ok(
      !('continue-on-error' in wipe),
      'a failed wipe must fail the job, not bleed into the next PR',
    );
    assert.ok(
      !('continue-on-error' in serveAbDoc.jobs.ab),
      'a job-level continue-on-error would mask a failed wipe',
    );
    for (const envMap of [wipe.env, serveAbDoc.jobs.ab.env, serveAbDoc.env]) {
      assert.ok(
        !envMap ||
          (envMap.BASH_ENV === undefined &&
            envMap.PATH === undefined &&
            envMap.GITHUB_WORKSPACE === undefined),
        'BASH_ENV, PATH, or GITHUB_WORKSPACE can shadow the pinned wipe command',
      );
    }
    // The sudo-less wipe only works because ownership-restore ran first,
    // and it must precede the checkouts or it deletes the freshly
    // checked-out code instead of stale leftovers.
    const stepIndex = (name) => steps.findIndex((s) => s.name === name);
    const ownershipIndex = stepIndex('Restore workspace ownership');
    assert.ok(
      ownershipIndex !== -1,
      'the wipe depends on the ownership-restore step existing',
    );
    assert.match(
      steps[ownershipIndex].run,
      /chown -R .* "\$GITHUB_WORKSPACE"/,
      'ownership-restore must actually chown the workspace',
    );
    assert.ok(
      ownershipIndex < wipeIndex,
      'the wipe depends on ownership-restore running first',
    );
    const checkouts = steps.filter((s) =>
      String(s.uses || '').startsWith('actions/checkout'),
    );
    for (const checkout of checkouts) {
      assert.ok(
        steps.indexOf(checkout) > wipeIndex,
        'the wipe must run before every checkout it protects',
      );
    }
    assert.ok(checkouts.length >= 2, 'expected at least two checkouts');
    // Wiping the shared root .git forces the next job on this runner to
    // re-fetch the full history from github.com — on the ECS pool's slow
    // link that is the "hung runner" pathology. The checkout-heal path
    // guard (#9220, #9265) ahead of it is pinned and exec-verified by
    // scripts/tests/serve-ab-workflow.test.js; here pin that the guard is
    // present and hands off to the kept-.git tail, line by line, so any
    // change forces a deliberate test update.
    assert.match(
      wipe.run,
      /refusing to wipe suspicious workspace path/,
      'the wipe must keep the checkout-heal path guard',
    );
    const executed = wipe.run
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '' && !l.startsWith('#'));
    assert.equal(executed[0], 'set -uo pipefail');
    const tail = executed.slice(-5);
    assert.equal(
      tail[0],
      'find "$WS" -mindepth 1 -maxdepth 1 ! \\( -name \'.git\' -type d \\) -exec rm -rf {} +',
      'the wipe must keep only a REAL .git directory — a symlink or gitfile named .git can point outside the workspace — and only the guarded $WS may reach the rm',
    );
    assert.equal(
      tail[1],
      'rm -rf "$WS/.git/hooks" "$WS/.git/info/attributes"',
      'the kept .git must lose its hooks and info/attributes exec vectors',
    );
    assert.equal(
      tail[2],
      'rm -f "$(git --git-dir="$WS/.git" rev-parse --git-path config.worktree 2>/dev/null || echo /nonexistent)" 2>/dev/null || true',
      "extensions.worktreeConfig activates .git/config.worktree, a second local file that git config --local neither lists nor unsets — delete it like qwen-triage.yml's hardened config-sanitize",
    );
    assert.equal(
      tail[3],
      'git --git-dir="$WS/.git" config --local --unset-all extensions.worktreeConfig 2>/dev/null || true',
      'drop the extension that re-activates the split config file',
    );
    assert.equal(
      tail[4],
      '{ git --git-dir="$WS/.git" config --local --name-only --list 2>/dev/null || true; } | { grep -ivE \'^(core\\.(repositoryformatversion|bare|filemode|symlinks|ignorecase|precomposeunicode|logallrefupdates|worktree|hidedotfiles|protecthfs|protectntfs)|remote\\.|branch\\.|extensions\\.|gc\\.|pack\\.|fetch\\.|index\\.|safe\\.|submodule\\.[^.]+\\.(url|active|branch))\' || true; } | while IFS= read -r key; do git --git-dir="$WS/.git" config --local --unset-all "$key" 2>/dev/null || true; done',
      "the kept .git config must be scrubbed to the qwen-triage.yml config-sanitize allowlist, anchored to $WS/.git so a healed symlinked root never scrubs the link's target",
    );
  });
});

describe('e2e.yml e2e-test-linux runner routing', () => {
  // Every trigger is a trusted context (push to in-repo branches, schedule,
  // dispatch — no pull_request), so the lane routes to the persistent pool
  // whenever routing is enabled, with the kill-switch as the only fallback.
  const e2eDoc = parse(readFileSync(join(workflowsDir, 'e2e.yml'), 'utf8'));
  // evalRunsOn unwraps the winning fromJSON label to the array it names.
  const ECS_LABELS = ['self-hosted', 'linux', 'x64', 'ecs-qwen'];
  const HOSTED_LABELS = ['ubuntu-latest'];
  const job = e2eDoc.jobs['e2e-test-linux'];
  const runsOn = String(job['runs-on']);

  it('pins the repository guard clause the matrix substitutes away', () => {
    // evalRunsOn substitutes the repo clause with a constant; deleting it
    // from the workflow would leave every evaluation green while fork runs
    // queue on a label no fork registers. Pin the real text.
    assert.match(runsOn, /github\.repository == 'QwenLM\/qwen-code'/);
  });

  it('reaches the persistent pool on every trusted trigger', () => {
    for (const eventName of ['push', 'schedule', 'workflow_dispatch']) {
      assert.deepEqual(
        evalRunsOn(runsOn, {
          ecsDisabled: false,
          eventName,
          sameRepo: false,
          assoc: '',
        }),
        ECS_LABELS,
        `e2e-test-linux must run from the pool on ${eventName}`,
      );
    }
  });

  it('obeys the kill-switch', () => {
    assert.deepEqual(
      evalRunsOn(runsOn, {
        ecsDisabled: true,
        eventName: 'push',
        sameRepo: true,
        assoc: 'OWNER',
      }),
      HOSTED_LABELS,
      'kill-switch must force the lane back to hosted',
    );
  });

  it('keeps the workflow free of pull_request triggers', () => {
    // The simple repo+kill-switch expression above is only safe because no
    // lane of this workflow ever runs PR-authored workflow code. Adding a
    // pull_request trigger must force a deliberate routing rework.
    // `on:` is equally valid as a map, a sequence, or a scalar; normalize
    // before enumerating, or a non-map form enumerates indices, not names.
    const onMap = e2eDoc.on ?? e2eDoc[true] ?? {};
    const triggers = Array.isArray(onMap)
      ? onMap.map(String)
      : typeof onMap === 'string'
        ? [onMap]
        : Object.keys(onMap);
    assert.ok(triggers.length > 0, 'could not read the trigger map');
    for (const trigger of triggers) {
      assert.ok(
        !trigger.startsWith('pull_request'),
        `e2e.yml gained a ${trigger} trigger; the pool routing needs the fork-trust clause before this can land`,
      );
    }
  });

  it('carries the pool hygiene and capability steps in order', () => {
    const names = job.steps.map((s) => s.name);
    const preflight = names.indexOf('Check container runtime');
    const heal = names.indexOf('Restore workspace ownership');
    const checkout = job.steps.findIndex((s) =>
      String(s.uses || '').startsWith('actions/checkout'),
    );
    const prune = names.indexOf('Prune dangling docker images');
    // GitHub's default is 360 minutes; a wedged shard would hold a pool
    // runner for all of it. Pin the ci.yml pool precedent.
    assert.equal(job['timeout-minutes'], 60);
    // Fail-fast daemon probe (#9556) before any expensive step, only on the
    // docker leg.
    assert.ok(preflight !== -1, 'the docker preflight must exist');
    assert.match(job.steps[preflight].if, /sandbox:docker/);
    assert.match(job.steps[preflight].run, /docker info/);
    assert.match(job.steps[preflight].run, /exit 1/);
    assert.ok(
      preflight < names.indexOf('Install dependencies'),
      'the docker preflight must fail fast, before any expensive step',
    );
    assert.ok(
      !('continue-on-error' in job.steps[preflight]) &&
        !('continue-on-error' in job),
      'a failed docker probe must fail the job, not downgrade to a warning',
    );
    // Ownership heal before checkout, self-hosted only.
    assert.ok(heal !== -1, 'the ownership heal must exist');
    assert.equal(
      job.steps[heal].if,
      "${{ runner.environment == 'self-hosted' }}",
    );
    assert.match(job.steps[heal].run, /chown -R .* "\$GITHUB_WORKSPACE"/);
    assert.match(job.steps[heal].run, /chmod -R u\+rwX/);
    assert.ok(heal < checkout, 'the heal must precede the checkout');
    // Cleanup at the end: always(), docker leg, pool only. Tagged cleanup is
    // restricted to old workflow-owned images; the general cleanup remains
    // dangling-only so it cannot remove images from unrelated jobs.
    assert.ok(prune !== -1, 'the dangling prune must exist');
    assert.match(job.steps[prune].if, /always\(\)/);
    assert.match(job.steps[prune].if, /sandbox:docker/);
    assert.match(job.steps[prune].if, /runner\.environment == 'self-hosted'/);
    assert.match(
      job.steps[prune].run,
      /docker image prune --all --force --filter 'label=org\.qwen-code\.ci\.sandbox=true' --filter 'until=24h'/,
    );
    assert.match(job.steps[prune].run, /docker image prune --force/);
    assert.match(job.steps[prune].run, /until=24h/);
    // A failing prune must stay diagnosable: surface a warning instead of a
    // silent `|| true`, and keep the daemon's error out of /dev/null.
    assert.match(job.steps[prune].run, /\|\| echo "::warning::/);
    assert.doesNotMatch(job.steps[prune].run, /\/dev\/null/);
    assert.ok(
      prune === job.steps.length - 1,
      'the prune must be the final step so nothing dirties the pool after it',
    );
  });

  it('keeps setup-node off the pool', () => {
    // The action's post step uploads the npm cache to GitHub; on the
    // pool's slow egress that save ran 14+ minutes and timed out
    // security-checks' first pool run (2026-08-26). Hosted keeps the
    // action; the pool reuses the machine's Node and its persistent npm
    // cache, exactly as ci.yml does.
    const setup = job.steps.find((s) =>
      String(s.uses || '').startsWith('actions/setup-node'),
    );
    assert.ok(setup, 'the hosted setup-node step must exist');
    assert.equal(setup.if, "${{ runner.environment == 'github-hosted' }}");
    const preflight = job.steps.find(
      (s) => s.uses === './.github/actions/self-hosted-node',
    );
    assert.ok(preflight, 'the pool lane must use the pre-installed Node');
    assert.equal(preflight.if, "${{ runner.environment == 'self-hosted' }}");
  });

  it('routes e2e-interactive-opentui identically to e2e-test-linux and keeps setup-node hosted-only', () => {
    const opentui = e2eDoc.jobs['e2e-interactive-opentui'];
    const opentuiRunsOn = String(opentui['runs-on']);
    assert.equal(opentuiRunsOn, runsOn);
    for (const eventName of ['push', 'schedule', 'workflow_dispatch']) {
      assert.deepEqual(
        evalRunsOn(opentuiRunsOn, {
          ecsDisabled: false,
          eventName,
          sameRepo: false,
          assoc: '',
        }),
        ECS_LABELS,
      );
    }
    assert.deepEqual(
      evalRunsOn(opentuiRunsOn, {
        ecsDisabled: true,
        eventName: 'push',
        sameRepo: true,
        assoc: 'OWNER',
      }),
      HOSTED_LABELS,
    );
    const setup = opentui.steps.find((s) =>
      String(s.uses || '').startsWith('actions/setup-node'),
    );
    assert.ok(setup);
    assert.equal(setup.if, "${{ runner.environment == 'github-hosted' }}");
    const preflight = opentui.steps.find(
      (s) => s.uses === './.github/actions/self-hosted-node',
    );
    assert.ok(preflight);
    assert.equal(preflight.if, "${{ runner.environment == 'self-hosted' }}");
  });
});

describe('qwen-pr-safety-precheck.yml runner routing', () => {
  const precheckDoc = parse(
    readFileSync(join(workflowsDir, 'qwen-pr-safety-precheck.yml'), 'utf8'),
  );
  const runsOn = String(precheckDoc.jobs.precheck['runs-on']);

  it('routes upstream precheck runs to ECS with repo guard and kill-switch', () => {
    assert.match(runsOn, /github\.repository == 'QwenLM\/qwen-code'/);
    assert.deepEqual(
      evalRunsOn(runsOn, {
        ecsDisabled: false,
        eventName: 'pull_request_target',
        sameRepo: false,
        assoc: 'NONE',
      }),
      ['self-hosted', 'linux', 'x64', 'ecs-qwen'],
    );
    assert.deepEqual(
      evalRunsOn(runsOn, {
        ecsDisabled: true,
        eventName: 'pull_request_target',
        sameRepo: false,
        assoc: 'OWNER',
      }),
      ['ubuntu-latest'],
    );
    assert.deepEqual(
      evalRunsOn(runsOn, {
        ecsDisabled: false,
        eventName: 'pull_request_target',
        sameRepo: false,
        assoc: 'OWNER',
        repoName: 'fork/qwen-code',
      }),
      ['ubuntu-latest'],
    );
  });

  it('matches qwen-ci-flaky-rerun checkout-hardening env contract key-for-key', () => {
    const flakyDoc = parse(
      readFileSync(join(workflowsDir, 'qwen-ci-flaky-rerun.yml'), 'utf8'),
    );
    const findCheckoutEnv = (job) =>
      job.steps.find((s) =>
        String(s.uses ?? '').startsWith('actions/checkout@'),
      )?.env;
    const stripPath = (env) =>
      Object.fromEntries(Object.entries(env).filter(([k]) => k !== 'PATH'));
    const precheckEnv = findCheckoutEnv(precheckDoc.jobs.precheck);
    const classifyEnv = findCheckoutEnv(flakyDoc.jobs.classify);
    const actEnv = findCheckoutEnv(flakyDoc.jobs.act);
    assert.ok(precheckEnv && classifyEnv && actEnv);
    assert.equal(
      precheckEnv.PATH,
      '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    );
    assert.deepEqual(stripPath(precheckEnv), stripPath(classifyEnv));
    assert.deepEqual(stripPath(precheckEnv), stripPath(actEnv));
  });

  it('evaluates review and triage authorize/review-pr routing across PR, review-comment, and fork cells', () => {
    const reviewDoc = parse(
      readFileSync(join(workflowsDir, 'qwen-code-pr-review.yml'), 'utf8'),
    );
    const triageDoc = parse(
      readFileSync(join(workflowsDir, 'qwen-triage.yml'), 'utf8'),
    );
    const ECS_LABELS = ['self-hosted', 'linux', 'x64', 'ecs-qwen'];
    const REVIEW_LABELS = ['self-hosted', 'linux', 'x64', 'ecs-review'];
    const HOSTED_LABELS = ['ubuntu-latest'];

    const reviewAuth = String(reviewDoc.jobs.authorize['runs-on']);
    const reviewJob = String(reviewDoc.jobs['review-pr']['runs-on']);
    const triageAuth = String(triageDoc.jobs.authorize['runs-on']);

    // Write verification admits fork requests to authorization, but their
    // review still runs on a GitHub-hosted runner.
    assert.deepEqual(
      evalRunsOn(reviewAuth, {
        ecsDisabled: false,
        eventName: 'pull_request_target',
        sameRepo: false,
        verifiedWrite: true,
      }),
      ECS_LABELS,
    );
    assert.deepEqual(
      evalRunsOn(reviewJob, {
        ecsDisabled: false,
        eventName: 'pull_request_target',
        sameRepo: false,
        verifiedWrite: true,
      }),
      HOSTED_LABELS,
    );
    assert.deepEqual(
      evalRunsOn(triageAuth, {
        ecsDisabled: false,
        eventName: 'pull_request_target',
        sameRepo: false,
        verifiedWrite: true,
      }),
      ECS_LABELS,
    );

    // Unverified fork pull_request_target stays hosted on all three gates.
    for (const expr of [reviewAuth, reviewJob, triageAuth]) {
      assert.deepEqual(
        evalRunsOn(expr, {
          ecsDisabled: false,
          eventName: 'pull_request_target',
          sameRepo: false,
          verifiedWrite: false,
        }),
        HOSTED_LABELS,
      );
    }

    // Authorization can use ECS for these events regardless of the PR head.
    for (const eventName of [
      'issue_comment',
      'pull_request_review',
      'pull_request_review_comment',
      'workflow_dispatch',
    ]) {
      assert.deepEqual(
        evalRunsOn(reviewAuth, {
          ecsDisabled: false,
          eventName,
          sameRepo: false,
          verifiedWrite: false,
        }),
        ECS_LABELS,
        `review authorize must route ${eventName} to ECS`,
      );
      assert.deepEqual(
        evalRunsOn(reviewJob, {
          ecsDisabled: false,
          eventName,
          sameRepo: false,
          verifiedWrite: false,
        }),
        HOSTED_LABELS,
        `review-pr must isolate fork heads on ${eventName}`,
      );
      assert.deepEqual(
        evalRunsOn(reviewJob, {
          ecsDisabled: false,
          eventName,
          sameRepo: true,
          verifiedWrite: false,
        }),
        REVIEW_LABELS,
        `review-pr must route same-repository heads to ecs-review on ${eventName}`,
      );
      assert.deepEqual(
        evalRunsOn(reviewAuth, {
          ecsDisabled: true,
          eventName,
          sameRepo: true,
          verifiedWrite: true,
        }),
        HOSTED_LABELS,
        `kill-switch must revert review authorize on ${eventName}`,
      );
    }
  });
});

describe('qwen-autofix.yml scan-lane runner routing', () => {
  // route and review-scan gate the WHOLE fan-out: while they sit queued no
  // review-address leg starts. A hosted-runner backlog queued them past the
  // cron period, and the cron supersede rule then starved every scan round
  // (2026-08-25) — so pin the lane on the persistent pool, with the
  // fork-trust clause and the kill-switch intact.
  const autofixDoc = parse(
    readFileSync(join(workflowsDir, 'qwen-autofix.yml'), 'utf8'),
  );
  // evalRunsOn unwraps the winning fromJSON label to the array it names, so
  // compare against arrays, not the ECS/HOSTED string constants above.
  const ECS_LABELS = ['self-hosted', 'linux', 'x64', 'ecs-qwen'];
  const HOSTED_LABELS = ['ubuntu-latest'];

  for (const jobName of ['route', 'review-scan']) {
    const runsOn = String(autofixDoc.jobs[jobName]['runs-on']);

    it(`${jobName} reaches the persistent pool on schedule, dispatch, issue_comment, and issues`, () => {
      // issue_comment is route's /takeover and /retry lane, issues its
      // label/assign trigger lane for issue-autofix — pin both beside the
      // cron and dispatch triggers so a later event-allowlist narrowing of
      // the pool clause cannot silently demote either back to hosted.
      for (const eventName of [
        'schedule',
        'workflow_dispatch',
        'issue_comment',
        'issues',
      ]) {
        assert.deepEqual(
          evalRunsOn(runsOn, {
            ecsDisabled: false,
            eventName,
            sameRepo: false,
            assoc: '',
          }),
          ECS_LABELS,
          `${jobName} must scan from the pool on ${eventName}`,
        );
      }
    });

    it(`${jobName} keeps untrusted fork PR lanes hosted`, () => {
      for (const eventName of ['pull_request', 'pull_request_review']) {
        assert.deepEqual(
          evalRunsOn(runsOn, {
            ecsDisabled: false,
            eventName,
            sameRepo: false,
            assoc: 'NONE',
          }),
          HOSTED_LABELS,
          `${jobName} fork lane (${eventName}) must stay hosted`,
        );
        assert.deepEqual(
          evalRunsOn(runsOn, {
            ecsDisabled: false,
            eventName,
            sameRepo: true,
            assoc: 'NONE',
          }),
          ECS_LABELS,
          `${jobName} same-repo lane (${eventName}) must reach the pool`,
        );
      }
    });

    it(`${jobName} obeys the kill-switch on every event`, () => {
      for (const eventName of [
        'schedule',
        'workflow_dispatch',
        'issue_comment',
        'pull_request',
        'pull_request_review',
      ]) {
        assert.deepEqual(
          evalRunsOn(runsOn, {
            ecsDisabled: true,
            eventName,
            sameRepo: true,
            assoc: 'OWNER',
          }),
          HOSTED_LABELS,
          `kill-switch must win on ${eventName}`,
        );
      }
    });
  }
});

describe('trusted-PR lanes moved off the hosted queue (#13245)', () => {
  // Each lane reaches the pool for in-repo heads, write-access authors and
  // its non-PR triggers; an untrusted fork stays hosted (these either build
  // PR code or hold a write token), and the kill-switch wins everywhere.
  const ECS_LABELS = ['self-hosted', 'linux', 'x64', 'ecs-qwen'];
  const HOSTED_LABELS = ['ubuntu-latest'];
  const lanes = [
    ['tui-parity.yml', 'parity', 'pull_request', ['workflow_dispatch']],
    ['tui-parity.yml', 'noflicker', 'pull_request', ['workflow_dispatch']],
    [
      'sdk-java.yml',
      'flyway-migrations',
      'pull_request',
      ['push', 'workflow_dispatch'],
    ],
    // managed-agent-gate.yml calls sdk-java.yml on an approval, whose event
    // a fork PR can raise too: approving one must not put it on the pool.
    [
      'sdk-java.yml',
      'mysql-integration',
      'pull_request_review',
      ['push', 'merge_group', 'workflow_dispatch'],
    ],
    [
      'sdk-java.yml',
      'hosted-harness-mysql',
      'pull_request_review',
      ['schedule', 'workflow_dispatch'],
    ],
    [
      'sdk-java.yml',
      'hosted-failover-e2e',
      'pull_request_review',
      ['schedule', 'workflow_dispatch'],
    ],
    // The gate's own jobs report the would-be required check, so a starved
    // hosted queue must not hold them; fork PRs and fork approvals stay hosted.
    [
      'managed-agent-gate.yml',
      'scope',
      'pull_request',
      ['push', 'merge_group'],
    ],
    [
      'managed-agent-gate.yml',
      'scope',
      'pull_request_review',
      ['push', 'merge_group'],
    ],
    [
      'sdk-java.yml',
      'event-transport-broker',
      'pull_request',
      ['schedule', 'workflow_dispatch'],
    ],
    [
      'sdk-java.yml',
      'event-transport-multi-node',
      'pull_request',
      ['schedule', 'workflow_dispatch'],
    ],
    // Both gate lanes also run in the gate's approval-triggered full tier.
    [
      'sdk-java.yml',
      'event-transport-broker',
      'pull_request_review',
      ['schedule', 'workflow_dispatch'],
    ],
    [
      'sdk-java.yml',
      'event-transport-multi-node',
      'pull_request_review',
      ['schedule', 'workflow_dispatch'],
    ],
    [
      'assign-pr-owner.yml',
      'assign',
      'pull_request_target',
      ['workflow_dispatch'],
    ],
    ['harness-ci.yml', 'build-and-test', 'pull_request', ['workflow_dispatch']],
  ];

  for (const [file, jobName, prEvent, otherEvents] of lanes) {
    const doc = parse(readFileSync(join(workflowsDir, file), 'utf8'));
    const job = doc.jobs[jobName];
    const runsOn = String(job['runs-on']);
    const route = (eventName, sameRepo, assoc, ecsDisabled = false) =>
      evalRunsOn(runsOn, { ecsDisabled, eventName, sameRepo, assoc });

    it(`${file} ${jobName}: trusted PRs and non-PR triggers reach the pool`, () => {
      assert.match(runsOn, /github\.repository == 'QwenLM\/qwen-code'/);
      assert.deepEqual(route(prEvent, true, 'NONE'), ECS_LABELS);
      for (const assoc of TRUSTED) {
        assert.deepEqual(route(prEvent, false, assoc), ECS_LABELS, assoc);
      }
      for (const eventName of otherEvents) {
        assert.deepEqual(route(eventName, false, ''), ECS_LABELS, eventName);
      }
    });

    it(`${file} ${jobName}: untrusted forks stay hosted`, () => {
      for (const assoc of ['CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'NONE']) {
        assert.deepEqual(route(prEvent, false, assoc), HOSTED_LABELS, assoc);
      }
    });

    it(`${file} ${jobName}: the kill-switch wins on every event`, () => {
      for (const eventName of [prEvent, ...otherEvents]) {
        assert.deepEqual(
          route(eventName, true, 'OWNER', true),
          HOSTED_LABELS,
          eventName,
        );
      }
    });

    it(`${file} ${jobName}: restores pool workspace ownership before checkout`, () => {
      const names = job.steps.map((s) => s.name);
      const heal = names.indexOf('Restore workspace ownership');
      const checkout = job.steps.findIndex((s) =>
        String(s.uses || '').startsWith('actions/checkout'),
      );
      assert.ok(heal !== -1 && heal < checkout);
      assert.equal(
        job.steps[heal].if,
        "${{ runner.environment == 'self-hosted' }}",
      );
    });
  }

  it('release-managed-agent-reference.yml build: only trusted PR dry runs reach the pool', () => {
    const doc = parse(
      readFileSync(
        join(workflowsDir, 'release-managed-agent-reference.yml'),
        'utf8',
      ),
    );
    const runsOn = String(doc.jobs.build['runs-on']);
    const route = (eventName, sameRepo, assoc, ecsDisabled = false) =>
      evalRunsOn(runsOn, { ecsDisabled, eventName, sameRepo, assoc });
    assert.deepEqual(route('pull_request', true, 'NONE'), ECS_LABELS);
    for (const assoc of TRUSTED) {
      assert.deepEqual(route('pull_request', false, assoc), ECS_LABELS, assoc);
    }
    for (const assoc of ['CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'NONE']) {
      assert.deepEqual(route('pull_request', false, assoc), HOSTED_LABELS);
    }
    // The dispatch build produces the published assets.
    assert.deepEqual(route('workflow_dispatch', true, ''), HOSTED_LABELS);
    assert.deepEqual(route('pull_request', true, 'OWNER', true), HOSTED_LABELS);
    assert.equal(doc.jobs.publish['runs-on'], 'ubuntu-latest');
  });

  it('release-managed-agent-reference.yml tracks the seed helper for PRs', () => {
    const doc = parse(
      readFileSync(
        join(workflowsDir, 'release-managed-agent-reference.yml'),
        'utf8',
      ),
    );
    assert.ok(
      doc.on.pull_request.paths.includes('.github/scripts/maven-cache-seed.sh'),
    );
  });

  it('release-managed-agent-reference.yml build is safe on a shared pool host', () => {
    const text = readFileSync(
      join(workflowsDir, 'release-managed-agent-reference.yml'),
      'utf8',
    );
    const build = parse(text).jobs.build;
    // A service container cannot take a command, so it always reserves native
    // AIO contexts and can exhaust the pool host's fs.aio-max-nr (#14416).
    assert.equal(build.services, undefined);
    const start = build.steps.find(
      (s) => s.name === 'Start MySQL without native AIO',
    );
    assert.match(start.run, /--publish '127\.0\.0\.1::3306'/);
    assert.match(start.run, /type=tmpfs,destination=\/var\/lib\/mysql/);
    assert.match(start.run, /--innodb-use-native-aio=0/);
    assert.match(start.run, /MYSQL_PORT=.*GITHUB_ENV/);
    const remove = build.steps.find(
      (s) => s.name === 'Remove the MySQL container',
    );
    assert.match(remove.if, /always\(\)/);
    const run = (name) => build.steps.find((s) => s.name === name).run;
    const buildJava = run('Build Java components');
    assert.match(buildJava, /-Dmaven\.repo\.local=/);
    assert.ok(buildJava.includes('source "${seed_helper}"'));
    assert.doesNotMatch(buildJava, /\bcurl\b/);
    assert.ok(!buildJava.includes('mktemp'));
    assert.doesNotMatch(buildJava, /seed_mount_guard\(\) \{/);
    const seedHelper = readFileSync(
      '.github/scripts/maven-cache-seed.sh',
      'utf8',
    );
    assert.match(seedHelper, /find -P "\$\{repo\}" -xdev -depth/);
    assert.match(
      seedHelper,
      /-path '\*\/com\/alibaba\/qwencode-sdk' -o -path '\*\/com\/alibaba\/qwencode-sdk\/\*' -o -path '\*\/com\/alibaba\/qwen-managed-agent-\*' -o -path '\*\/com\/alibaba\/qwen-managed-agent-\*\/\*'/,
    );
    assert.match(seedHelper, /-delete \|\| exit 1/);
    assert.match(
      run('Assemble reference distribution'),
      /rm -rf -- "\$\{RUNNER_TEMP\}\/managed-agent-reference"\n\s*node scripts\/package-managed-agent-reference\.mjs/,
    );
    const boot = run('Verify and boot the exact archive');
    assert.match(boot, /SERVER_PORT="\$\{server_port\}"/);
    assert.doesNotMatch(boot, /:8080|:3306\//);
    const setupNode = build.steps.find((s) =>
      String(s.uses || '').startsWith('actions/setup-node'),
    );
    assert.equal(setupNode.if, "${{ runner.environment == 'github-hosted' }}");
    const setupJava = build.steps.find((s) =>
      String(s.uses || '').startsWith('actions/setup-java'),
    );
    const cache = setupJava.with.cache;
    for (const [environment, expected] of [
      ['github-hosted', 'maven'],
      ['self-hosted', ''],
    ]) {
      const actual = cache.startsWith('${{')
        ? new Function('runner', `return (${cache.slice(3, -2)});`)({
            environment,
          })
        : cache;
      assert.equal(actual, expected, environment);
    }
  });

  it('tui-parity keeps setup-node and the pnpm cache off the pool', () => {
    // nodejs.org may be unreachable through the pool's egress proxy, and the
    // pool keeps its pnpm store on local disk — the ci.yml split.
    const doc = parse(
      readFileSync(join(workflowsDir, 'tui-parity.yml'), 'utf8'),
    );
    for (const jobName of ['parity', 'noflicker']) {
      const steps = doc.jobs[jobName].steps;
      const hostedOnly = steps.filter(
        (s) =>
          String(s.uses || '').startsWith('actions/setup-node') ||
          s.uses === './.github/actions/pnpm-store-cache',
      );
      assert.equal(hostedOnly.length, 2, jobName);
      for (const s of hostedOnly) {
        assert.equal(s.if, "${{ runner.environment == 'github-hosted' }}");
      }
      const preflight = steps.find(
        (s) => s.uses === './.github/actions/self-hosted-node',
      );
      assert.equal(preflight?.if, "${{ runner.environment == 'self-hosted' }}");
      assert.ok(
        steps.some((s) => String(s.run || '').includes('check-disk-floor.sh')),
        `${jobName} must fail fast on a saturated host`,
      );
    }
    // accept-noflicker.sh defaults its report to a fixed /tmp path; one ECS
    // host runs many jobs at once, so the report must be runner-scoped.
    const gate = doc.jobs.noflicker.steps.find((s) =>
      String(s.run || '').includes('accept-noflicker.sh'),
    );
    assert.equal(gate.env?.OUT, '${{ runner.temp }}/opentui-noflicker-out');
  });

  it('tui-parity changes gate is routed like the lanes it guards', () => {
    // The changes job is the door to parity/noflicker: a 40-minute hosted
    // queue wait behind it starves two pool-routed lanes. Route it like them;
    // it runs no checkout, so the workspace-restore pin does not apply.
    const doc = parse(
      readFileSync(join(workflowsDir, 'tui-parity.yml'), 'utf8'),
    );
    const job = doc.jobs.changes;
    const runsOn = String(job['runs-on']);
    const route = (eventName, sameRepo, assoc, ecsDisabled = false) =>
      evalRunsOn(runsOn, { ecsDisabled, eventName, sameRepo, assoc });
    assert.match(runsOn, /github\.repository == 'QwenLM\/qwen-code'/);
    assert.deepEqual(route('pull_request', true, 'NONE'), ECS_LABELS);
    for (const assoc of TRUSTED) {
      assert.deepEqual(route('pull_request', false, assoc), ECS_LABELS, assoc);
    }
    assert.deepEqual(route('workflow_dispatch', false, ''), ECS_LABELS);
    for (const assoc of ['CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'NONE']) {
      assert.deepEqual(
        route('pull_request', false, assoc),
        HOSTED_LABELS,
        assoc,
      );
    }
    for (const eventName of ['pull_request', 'workflow_dispatch']) {
      assert.deepEqual(
        route(eventName, true, 'OWNER', true),
        HOSTED_LABELS,
        eventName,
      );
    }
    // Byte-identity with the lanes it guards is this change's own acceptance
    // criterion: the gate is their door, so drift here is what re-starves
    // them behind a hosted queue.
    for (const lane of ['parity', 'noflicker']) {
      assert.equal(
        runsOn,
        String(doc.jobs[lane]['runs-on']),
        `the gate must be routed by the same expression as ${lane}`,
      );
    }
    // Any added step would run on the reused pool workspace with no hygiene
    // step before it, so the whole step list is pinned, not just checkouts.
    assert.deepEqual(
      job.steps.map((s) => s.uses),
      ['actions/github-script@3a2844b7e9c422d3c10d287c895573f7108da1b3'],
      'changes gate must stay checkout-free and shell-free; adding a step re-adds the pool-hygiene requirement',
    );
  });
});

describe('control-plane jobs moved off the hosted queue', () => {
  // None of these checks out or runs PR code, so each reaches the pool on
  // every trigger, fork-raised events included; the kill-switch wins.
  const ECS_LABELS = ['self-hosted', 'linux', 'x64', 'ecs-qwen'];
  const HOSTED_LABELS = ['ubuntu-latest'];
  const jobs = [
    [
      'qwen-code-pr-review.yml',
      'delay-automatic-review',
      ['pull_request_target'],
    ],
    ['assign-issue-owner.yml', 'assign', ['issues', 'workflow_dispatch']],
    [
      'auto-minimize-spam.yml',
      'minimize',
      [
        'issue_comment',
        'pull_request_review_comment',
        'schedule',
        'push',
        'workflow_dispatch',
      ],
    ],
  ];

  for (const [file, jobName, events] of jobs) {
    const job = parse(readFileSync(join(workflowsDir, file), 'utf8')).jobs[
      jobName
    ];
    const runsOn = String(job['runs-on']);
    const route = (eventName, assoc, ecsDisabled = false) =>
      evalRunsOn(runsOn, { ecsDisabled, eventName, sameRepo: false, assoc });
    const checkouts = job.steps.filter((s) =>
      String(s.uses || '').startsWith('actions/checkout'),
    );

    it(`${file} ${jobName}: every trigger reaches the pool, forks included`, () => {
      assert.match(runsOn, /github\.repository == 'QwenLM\/qwen-code'/);
      for (const eventName of events) {
        for (const assoc of ASSOCIATIONS) {
          assert.deepEqual(route(eventName, assoc), ECS_LABELS, eventName);
        }
      }
    });

    it(`${file} ${jobName}: the kill-switch wins on every event`, () => {
      for (const eventName of events) {
        assert.deepEqual(route(eventName, 'OWNER', true), HOSTED_LABELS);
      }
    });

    it(`${file} ${jobName}: checks out only the default branch`, () => {
      // An omitted ref is the default branch on issues events and the
      // write-access dispatcher's choice on workflow_dispatch.
      for (const step of checkouts) {
        assert.ok(
          [undefined, '${{ github.event.repository.default_branch }}'].includes(
            step.with?.ref,
          ),
          String(step.with?.ref),
        );
      }
    });

    if (checkouts.length > 0) {
      it(`${file} ${jobName}: checkout is safe on a reused pool workspace`, () => {
        const heal = job.steps.findIndex(
          (s) => s.name === 'Restore workspace ownership',
        );
        assert.ok(heal !== -1 && heal < job.steps.indexOf(checkouts[0]));
        assert.equal(
          job.steps[heal].if,
          "${{ runner.environment == 'self-hosted' }}",
        );
        // Cone mode rejects a file entry the reused index holds as a file,
        // and a reused workspace can inherit non-cone mode from another
        // job, so the pattern must cover the owner map under either mode.
        for (const step of checkouts) {
          assert.equal(step.with['sparse-checkout'], '.github');
          assert.equal(step.with['sparse-checkout-cone-mode'], undefined);
        }
      });
    }
  }
});

describe('credential-free release fanout routing (#15465)', () => {
  const reference = parse(
    readFileSync(join(workflowsDir, 'repo-hygiene.yml'), 'utf8'),
  ).jobs.dedup['runs-on'];
  it('keeps the Desktop reusable caller limited to schedule and dispatch', () => {
    const caller = parse(
      readFileSync(join(workflowsDir, 'desktop-packaging-check.yml'), 'utf8'),
    );
    assert.deepEqual(Object.keys(caller.on).sort(), [
      'schedule',
      'workflow_dispatch',
    ]);
    assert.equal(
      caller.jobs.package.uses,
      './.github/workflows/desktop-release.yml',
    );
  });
  for (const [file, jobId, events] of [
    ['desktop-release.yml', 'prepare', ['release', 'workflow_dispatch']],
    ['live-host-release.yml', 'prepare', ['workflow_dispatch']],
    [
      'dsw-swe-verified-release.yml',
      'release_gate',
      ['release', 'workflow_dispatch'],
    ],
    [
      'release-managed-runtime.yml',
      'prepare',
      ['release', 'workflow_dispatch'],
    ],
    ['sync-release-to-oss.yml', 'prepare', ['release', 'workflow_dispatch']],
  ]) {
    const doc = parse(readFileSync(join(workflowsDir, file), 'utf8'));
    const job = doc.jobs[jobId];
    const expression = job['runs-on'];
    it(`${file}: routes release preparation to ECS with hosted fallbacks`, () => {
      assert.equal(
        expression,
        file === 'live-host-release.yml'
          ? reference.replace(
              "vars.MAINTAINER_ECS_RUNNER_DISABLED != 'true'",
              "vars.MAINTAINER_ECS_RUNNER_DISABLED != 'true' && github.event_name != 'pull_request'",
            )
          : reference,
      );
      for (const eventName of events) {
        assert.ok(Object.hasOwn(doc.on, eventName));
        assert.deepEqual(
          evalRunsOn(expression, { eventName, ecsDisabled: false }),
          JSON.parse(ECS),
        );
        assert.deepEqual(
          evalRunsOn(expression, { eventName, ecsDisabled: true }),
          JSON.parse(HOSTED),
        );
        assert.deepEqual(
          evalRunsOn(
            expression.replace(
              "github.repository == 'QwenLM/qwen-code'",
              'false',
            ),
            { eventName, ecsDisabled: false },
          ),
          JSON.parse(HOSTED),
        );
      }
    });
    it(`${file}: keeps release secrets and PR execution outside this migration`, () => {
      assert.doesNotMatch(JSON.stringify([doc.env, job]), /secrets(?:\.|\[)/);
      assert.equal(job.environment, undefined);
      assert.equal((job.permissions ?? doc.permissions).contents, 'read');
      assert.doesNotMatch(
        expression,
        /ECS_RELEASE_HOST_RUNNER_ENABLED|ecs-qwen-release-host/,
      );
      if (file === 'live-host-release.yml') {
        assert.ok(Object.hasOwn(doc.on, 'pull_request'));
        assert.deepEqual(
          evalRunsOn(expression, {
            eventName: 'pull_request',
            ecsDisabled: false,
            sameRepo: true,
            assoc: 'OWNER',
          }),
          JSON.parse(HOSTED),
        );
        assert.deepEqual(
          evalRunsOn(expression, {
            eventName: 'pull_request',
            ecsDisabled: false,
            sameRepo: false,
            assoc: 'NONE',
          }),
          JSON.parse(HOSTED),
        );
      } else {
        assert.ok(
          !Object.keys(doc.on).some((event) =>
            event.startsWith('pull_request'),
          ),
        );
      }
    });
  }
});

// The patrol holds CI_BOT_PAT and runs a sandboxed agent, so its routing is
// evaluated here rather than left to substring pins: `== 'true'` contains
// every term a `includes("!= 'true'")` style assertion looks for, and an
// inverted kill switch would send every round to the pool it just disabled.
describe('CI failure patrol routing (#16462)', () => {
  const doc = parse(
    readFileSync(join(workflowsDir, 'qwen-ci-flaky-rerun.yml'), 'utf8'),
  );
  const events = Object.keys(doc.on);
  it('reaches the pool only for this repository with the switch off', () => {
    assert.deepEqual(events.sort(), ['schedule', 'workflow_dispatch']);
    for (const jobName of ['classify', 'act']) {
      const expression = doc.jobs[jobName]['runs-on'];
      for (const eventName of events) {
        assert.deepEqual(
          evalRunsOn(expression, { eventName, ecsDisabled: false }),
          JSON.parse(ECS),
          `${jobName} on ${eventName} with the fleet enabled`,
        );
        assert.deepEqual(
          evalRunsOn(expression, { eventName, ecsDisabled: true }),
          JSON.parse(HOSTED),
          `${jobName} on ${eventName} with the fleet disabled`,
        );
        assert.deepEqual(
          evalRunsOn(
            expression.replace(
              "github.repository == 'QwenLM/qwen-code'",
              'false',
            ),
            { eventName, ecsDisabled: false },
          ),
          JSON.parse(HOSTED),
          `${jobName} on ${eventName} in a fork`,
        );
      }
    }
  });
});

describe('harness-ci.yml and pnpm-worktree-smoke.yml ECS routing', () => {
  const ECS_LABELS = ['self-hosted', 'linux', 'x64', 'ecs-qwen'];
  const HOSTED_LABELS = ['ubuntu-latest'];

  const harnessDoc = parse(
    readFileSync(join(workflowsDir, 'harness-ci.yml'), 'utf8'),
  );
  const harnessJob = harnessDoc.jobs['build-and-test'];
  const smokeDoc = parse(
    readFileSync(join(workflowsDir, 'pnpm-worktree-smoke.yml'), 'utf8'),
  );
  const smokeJob = smokeDoc.jobs.install;

  it('harness-ci.yml keeps fork repositories hosted and isolates persistent pool state', () => {
    const runsOn = String(harnessJob['runs-on']);
    for (const eventName of ['pull_request', 'workflow_dispatch']) {
      assert.deepEqual(
        evalRunsOn(runsOn, {
          ecsDisabled: false,
          eventName,
          sameRepo: true,
          assoc: 'OWNER',
          repoName: 'alice/qwen-code',
        }),
        HOSTED_LABELS,
        `fork repo ${eventName} must stay hosted`,
      );
    }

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
    for (const assoc of ['CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'NONE']) {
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
