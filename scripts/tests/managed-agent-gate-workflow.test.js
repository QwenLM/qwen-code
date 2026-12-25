import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse } from 'yaml';
import { afterAll, describe, expect, it } from 'vitest';
import {
  ALL_HOSTED_SHARDS,
  managedAgentCoverage,
  managedAgentFullScope,
} from '../../.github/scripts/managed-agent-gate-scope.mjs';

const gate = parse(
  readFileSync('.github/workflows/managed-agent-gate.yml', 'utf8'),
);
const sdkJava = parse(readFileSync('.github/workflows/sdk-java.yml', 'utf8'));

// Evaluates the &&/||/==/!= subset of a GitHub expression that these
// workflows use; both languages return the winning operand.
function evaluate(text, context) {
  const body = String(text)
    .trim()
    .replace(/^\$\{\{\s*/, '')
    .replace(/\s*\}\}$/, '')
    .replace(/!=/g, '!==')
    .replace(/([^!=])==/g, '$1===')
    .replace(/\bfromJSON\(/g, 'JSON.parse(')
    .replace(/\bformat\(/g, 'format(');
  const format = (pattern, ...args) =>
    pattern.replace(/\{(\d+)\}/g, (_, i) => String(args[i]));
  return new Function(
    'github',
    'needs',
    'inputs',
    'format',
    'always',
    'cancelled',
    `return (${body});`,
  )(
    context.github ?? {},
    context.needs ?? {},
    context.inputs ?? {},
    format,
    () => true,
    () => context.cancelled ?? false,
  );
}

const interpolate = (text, context) =>
  String(text).replace(/\$\{\{([\s\S]*?)\}\}/g, (_, expr) =>
    String(evaluate(expr, context)),
  );

const github = (eventName, event = {}) => ({
  event_name: eventName,
  sha: 'merge-sha',
  ref: 'refs/pull/7/merge',
  event: { review: {}, pull_request: {}, ...event },
});

describe('Managed Agent gate scope', () => {
  it.each([
    'packages/managed-agent-server/src/main/java/A.java',
    'packages/sdk-java/qwencode/pom.xml',
    '.github/scripts/maven-cache-seed.sh',
  ])('selects Java checks for %s', (path) => {
    expect(managedAgentCoverage(['README.md', path])).toBe('java');
  });

  it.each([
    'packages/acp-bridge/src/session/session-control-plane.ts',
    'packages/acp-protocol/src/child/methods.ts',
    'packages/serve/src/support/runtime/workspace-remember-errors.ts',
    'packages/serve/src/server.ts',
    'packages/serve/src/support/commands/channel/managed-channel-client.ts',
    'packages/serve/src/support/commands/serve.ts',
    'packages/core/src/managed-runtime/runtime.ts',
    'scripts/run-java-daemon-sdk-e2e.ts',
  ])('selects daemon checks for %s', (path) => {
    expect(managedAgentCoverage([path])).toBe('daemon');
  });

  it.each([
    'packages/sdk-java/qwencode/src/main/java/com/alibaba/qwen/code/daemon/DaemonSessionClient.java',
    '.github/workflows/sdk-java.yml',
    '.github/workflows/managed-agent-gate.yml',
    '.github/scripts/managed-agent-gate-scope.mjs',
    '.github/scripts/managed-agent-gate-tier.sh',
    '.github/scripts/managed-agent-gate-unit-shards.mjs',
  ])('selects both checks for %s', (path) => {
    expect(managedAgentCoverage([path])).toBe('both');
  });

  it.each([
    'integration-tests/helpers/hosted-harness-process.ts',
    'integration-tests/vitest.hosted.config.ts',
    'scripts/hosted-failsafe-shards.json',
    'scripts/run-managed-agent-server-e2e.ts',
    'scripts/run-managed-pr-watch-e2e.mjs',
    'scripts/run-managed-local-smoke.mjs',
    'packages/channels/github/src/managed-github-adapter.ts',
  ])('selects background coverage for %s', (path) => {
    expect(managedAgentCoverage([path])).toBe('background');
  });

  it.each([
    'README.md',
    'packages/sdk-java/README.md',
    'packages/channels/github/src/GithubAdapter.ts',
    'packages/channels/github/src/GithubAdapter.test.ts',
    'packages/channels/base/src/types.ts',
    'packages/cli/src/ui/App.tsx',
    'packages/core/src/tools/shell.ts',
    'packages/web-shell/client/App.tsx',
    'integration-tests/cli/run.test.ts',
    '.github/workflows/ci.yml',
  ])('leaves %s to the nightly run', (path) => {
    expect(managedAgentCoverage([path])).toBe('none');
  });

  it('reads paths from stdin when run as a script', () => {
    const run = (input) =>
      spawnSync('node', ['.github/scripts/managed-agent-gate-scope.mjs'], {
        input,
        encoding: 'utf8',
      }).stdout;
    expect(run('docs/a.md\0packages/sdk-java/x\0')).toBe('java\n');
    expect(run('packages/sdk-java/x\0packages/serve/src/server.ts\0')).toBe(
      'both\n',
    );
    expect(run('docs/a.md\0')).toBe('none\n');
    expect(run('')).toBe('none\n');
  });
});

describe('Managed Agent gate path matching', () => {
  // The step's git pipeline is what produces the matcher's input, and its
  // failure modes (a quoted non-ASCII path, a rename reported as only its
  // destination, a review run diffing the head's parent) all classify a
  // touched change as untouched — so the cases below run the step body
  // against real fixture repositories instead of feeding the matcher
  // literals.
  const step = gate.jobs.scope.steps.find(
    (s) => s.name === 'Match the changed paths',
  );
  const root = mkdtempSync(join(tmpdir(), 'managed-agent-paths-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const git = (cwd, ...args) => {
    const result = spawnSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
    });
    if (result.status !== 0) {
      throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
    }
    return result.stdout.trim();
  };
  const commit = (repo, message) => {
    git(repo, 'add', '-A');
    git(
      repo,
      '-c',
      'user.email=test@example.com',
      '-c',
      'user.name=test',
      'commit',
      '-qm',
      message,
    );
    return git(repo, 'rev-parse', 'HEAD');
  };
  const write = (repo, path, content) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  };

  // build fills an origin repository and returns { base, head }; the
  // workspace fetches its head from that origin, exactly as the step later
  // fetches the base by sha (which a file:// remote allows).
  const workspace = (name, build) => {
    const origin = join(root, `${name}-origin`);
    mkdirSync(origin, { recursive: true });
    git(origin, 'init', '-q');
    git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    const refs = build(origin);
    const ws = join(root, name);
    mkdirSync(join(ws, '.github', 'scripts'), { recursive: true });
    copyFileSync(
      '.github/scripts/managed-agent-gate-scope.mjs',
      join(ws, '.github', 'scripts', 'managed-agent-gate-scope.mjs'),
    );
    git(ws, 'init', '-q');
    git(ws, 'remote', 'add', 'origin', `file://${origin}`);
    git(ws, 'fetch', '-q', '--no-tags', '--depth=1', 'origin', refs.head);
    git(ws, 'checkout', '-q', 'FETCH_HEAD');
    return { ws, ...refs };
  };

  const runPaths = (ws, env) => {
    const output = join(root, `output-${Math.random()}`);
    writeFileSync(output, '');
    const result = spawnSync('bash', ['-c', step.run], {
      cwd: ws,
      env: {
        PATH: process.env.PATH,
        GITHUB_OUTPUT: output,
        EVENT_NAME: '',
        PUSH_BEFORE: '',
        MERGE_GROUP_BASE: '',
        ...env,
      },
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
    return Object.fromEntries(
      readFileSync(output, 'utf8')
        .trim()
        .split('\n')
        .map((line) => line.split('=')),
    );
  };

  it('matches a touched path whose name needs quoting', () => {
    const { ws, base } = workspace('quoted-path', (origin) => {
      write(origin, 'README.md', 'a');
      const base = commit(origin, 'base');
      write(origin, 'packages/managed-agent-server/src/Caf\u00e9.java', 'c');
      return { base, head: commit(origin, 'cafe') };
    });
    expect(
      runPaths(ws, { EVENT_NAME: 'push', PUSH_BEFORE: base }).coverage,
    ).toBe('java');
  });

  it("counts a rename's source path, not only its destination", () => {
    const { ws, base } = workspace('rename', (origin) => {
      write(origin, 'packages/managed-agent-server/src/A.java', 'a');
      const base = commit(origin, 'base');
      git(origin, 'mv', 'packages/managed-agent-server/src/A.java', 'A.java');
      return { base, head: commit(origin, 'move out') };
    });
    expect(
      runPaths(ws, { EVENT_NAME: 'push', PUSH_BEFORE: base }).coverage,
    ).toBe('java');
  });

  it('selects both checks for an all-zero before without fetching', () => {
    const { ws } = workspace('zero-base', (origin) => {
      write(origin, 'README.md', 'a');
      const base = commit(origin, 'base');
      return { base, head: base };
    });
    const out = runPaths(ws, {
      EVENT_NAME: 'push',
      PUSH_BEFORE: '0000000000000000000000000000000000000000',
    });
    expect(out.coverage).toBe('both');
    expect(out.event_transport).toBe('full');
    expect(JSON.parse(out.hosted_shards)).toEqual(ALL_HOSTED_SHARDS);
    expect(out.hosted_failover).toBe('full');
  });

  it('narrows full-tier sub-module scope only on pull_request_review and fails closed on push/merge_group', () => {
    const { ws, base, head } = workspace('cli-sdk-scope', (origin) => {
      write(origin, 'README.md', 'a');
      const base = commit(origin, 'base');
      write(
        origin,
        'packages/sdk-java/qwencode/src/main/java/com/alibaba/qwen/code/cli/Cli.java',
        'class Cli {}',
      );
      return { base, head: commit(origin, 'cli') };
    });
    const pushOut = runPaths(ws, { EVENT_NAME: 'push', PUSH_BEFORE: base });
    expect(pushOut.coverage).toBe('java');
    expect(pushOut.event_transport).toBe('full');
    expect(JSON.parse(pushOut.hosted_shards)).toEqual(ALL_HOSTED_SHARDS);
    expect(pushOut.hosted_failover).toBe('full');

    const mergeOut = runPaths(ws, {
      EVENT_NAME: 'merge_group',
      MERGE_GROUP_BASE: base,
    });
    expect(mergeOut.event_transport).toBe('full');
    expect(JSON.parse(mergeOut.hosted_shards)).toEqual(ALL_HOSTED_SHARDS);
    expect(mergeOut.hosted_failover).toBe('full');

    // Review runs check out depth=2 so HEAD^1 is the base commit.
    git(ws, 'fetch', '-q', '--no-tags', '--depth=2', 'origin', head);
    git(ws, 'checkout', '-q', 'FETCH_HEAD');
    const reviewOut = runPaths(ws, { EVENT_NAME: 'pull_request_review' });
    expect(reviewOut.coverage).toBe('java');
    expect(reviewOut.event_transport).toBe('skip');
    expect(JSON.parse(reviewOut.hosted_shards)).toEqual([]);
    expect(reviewOut.hosted_failover).toBe('skip');
  });
});

describe('Managed Agent gate fail-closed full-tier scoping', () => {
  it('skips EventTransport, Hosted shards, and failover for strictly CLI-only SDK changes', () => {
    expect(
      managedAgentFullScope([
        'packages/sdk-java/qwencode/src/main/java/com/alibaba/qwen/code/cli/QwenCodeCli.java',
        'README.md',
      ]),
    ).toEqual({
      eventTransport: 'skip',
      hostedShards: [],
      hostedFailover: 'skip',
    });
  });

  it('scopes isolated Managed Agent sub-modules and Hosted IT edits while failing closed on shared core', () => {
    expect(
      managedAgentFullScope([
        'packages/managed-agent-server/runtime-broker/src/main/java/Broker.java',
      ]),
    ).toEqual({
      eventTransport: 'skip',
      hostedShards: ['workspace', 'runtime-relay', 'public-workspace'],
      hostedFailover: 'full',
    });
    expect(
      managedAgentFullScope([
        'packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/managedagent/HostedHookFaultGatesIT.java',
      ]),
    ).toEqual({
      eventTransport: 'skip',
      hostedShards: ['workflow-extensions'],
      hostedFailover: 'skip',
    });
    for (const coreFile of [
      'packages/managed-agent-server/pom.xml',
      'packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V99__next.sql',
      'packages/managed-agent-server/contracts/src/main/java/com/alibaba/qwen/code/managedagent/contracts/event/EventTransport.java',
      'packages/managed-agent-server/control-plane/src/main/java/com/alibaba/qwen/code/managedagent/session/SessionService.java',
      '.github/workflows/sdk-java.yml',
    ]) {
      expect(managedAgentFullScope([coreFile]), coreFile).toEqual({
        eventTransport: 'full',
        hostedShards: ALL_HOSTED_SHARDS,
        hostedFailover: 'full',
      });
    }
  });
});

describe('Managed Agent gate triggers', () => {
  it('runs on every PR, approval, main push and merge group', () => {
    expect(gate.on).toEqual({
      pull_request: { branches: ['main'] },
      pull_request_review: { types: ['submitted'] },
      push: { branches: ['main'] },
      merge_group: null,
    });
  });

  it('calls the SDK Java suite with the selected commit and tier', () => {
    expect(gate.jobs.suite).toMatchObject({
      needs: 'scope',
      if: "${{ needs.scope.outputs.tier != 'none' }}",
      uses: './.github/workflows/sdk-java.yml',
      with: {
        ref: '${{ needs.scope.outputs.sha }}',
        tier: '${{ needs.scope.outputs.tier }}',
        linux_only: true,
        event_transport: '${{ needs.scope.outputs.event_transport }}',
        hosted_shards: '${{ needs.scope.outputs.hosted_shards }}',
        hosted_failover: '${{ needs.scope.outputs.hosted_failover }}',
      },
    });
  });

  it('groups every event of one pull request so a push cancels its approval run', () => {
    const group = (ctx) => interpolate(gate.concurrency.group, ctx);
    const review = (state, sha, id = 1) =>
      github('pull_request_review', {
        review: { state, id },
        pull_request: { number: 7, head: { sha } },
      });
    const pr = (number) => github('pull_request', { pull_request: { number } });
    const push = (sha) => ({ github: { ...github('push'), sha } });
    // One group per pull request across pushes and approvals: a push
    // that supersedes an in-flight approval run must be able to cancel it,
    // since that run reports a head branch protection no longer reads.
    expect(group({ github: pr(7) })).toBe(
      group({ github: review('approved', 'h1') }),
    );
    expect(group({ github: review('approved', 'h1') })).toBe(
      group({ github: review('approved', 'h2', 2) }),
    );
    // A group keeps one pending run and a newcomer cancels it, so a comment
    // or change request must stay out of the pull request's group, or it
    // would cancel an approval run waiting behind the fast tier.
    for (const state of ['commented', 'changes_requested']) {
      expect(group({ github: review(state, 'h1', 3) }), state).not.toBe(
        group({ github: pr(7) }),
      );
    }
    expect(group({ github: review('commented', 'h1', 3) })).not.toBe(
      group({ github: review('commented', 'h1', 4) }),
    );
    expect(group({ github: pr(7) })).not.toBe(group({ github: pr(8) }));
    // A main push carries no pull request, so it stays keyed per commit.
    expect(group(push('s1'))).not.toBe(group(push('s2')));
    // cancel-in-progress belongs to the incoming run: only a pull_request run
    // cancels, so a second approval queues behind the first full run and then
    // finds it through the deduplication instead of displacing it.
    const cancel = gate.concurrency['cancel-in-progress'];
    for (const event of ['pull_request_review', 'push', 'merge_group']) {
      expect(evaluate(cancel, { github: github(event) }), event).toBe(false);
    }
    expect(evaluate(cancel, { github: github('pull_request') })).toBe(true);
  });
});

describe('Managed Agent gate required check', () => {
  const name = (event, tier, result) =>
    evaluate(gate.jobs.gate.name, {
      github: github(
        event,
        event === 'pull_request_review'
          ? {
              review: { state: 'approved' },
              pull_request: { state: 'open' },
            }
          : {},
      ),
      needs: { scope: { result, outputs: { tier } } },
    });

  it.each([
    ['pull_request', 'none', 'success', 'Managed Agent gate'],
    ['pull_request', 'fast', 'success', 'Managed Agent gate'],
    ['pull_request', '', 'cancelled', 'Managed Agent gate'],
    ['pull_request_review', 'full', 'success', 'Managed Agent full suite'],
    [
      'pull_request_review',
      'none',
      'success',
      'Managed Agent review (no full run)',
    ],
    ['push', 'fast', 'success', 'Managed Agent gate'],
    ['merge_group', 'fast', 'success', 'Managed Agent gate'],
    ['pull_request', '', 'failure', 'Managed Agent gate'],
    ['pull_request_review', '', 'failure', 'Managed Agent full suite'],
  ])(
    '%s with tier %j and scope %j reports as %s',
    (event, tier, result, expected) => {
      expect(name(event, tier, result)).toBe(expected);
    },
  );

  it.each([
    ['pull_request', 'fast', false, true],
    ['pull_request', 'fast', true, true],
    ['pull_request', 'full', true, true],
    ['push', 'fast', true, true],
    ['merge_group', 'fast', true, true],
    ['pull_request', '', false, true],
    ['pull_request', '', true, true],
    ['pull_request', 'none', true, true],
    // A cancelled full run must still report, so the next approval retries
    // the suite under this name.
    ['pull_request_review', 'full', true, true],
  ])(
    '%s %s tier with workflow cancelled=%s reports=%s',
    (event, tier, cancelled, expected) => {
      expect(
        evaluate(gate.jobs.gate.if, {
          // Only an approval on an open pull request reaches this arm.
          github: github(
            event,
            event === 'pull_request_review'
              ? {
                  review: { state: 'approved' },
                  pull_request: { state: 'open' },
                }
              : {},
          ),
          needs: { scope: { outputs: { tier } } },
          cancelled,
        }),
      ).toBe(expected);
    },
  );

  // A review that is not an approval can never select a tier above `none`
  // (Choose the tier), so starting a run for it buys two runner slots only to
  // repeat a no-suite result. Both jobs must skip instead. Because a skipped
  // job leaves this workflow's computed name unevaluated, it cannot publish a
  // passing check under the required `Managed Agent gate` context.
  it.each(['commented', 'changes_requested'])(
    'a %s review starts no job',
    (state) => {
      const context = {
        github: github('pull_request_review', {
          review: { state },
          pull_request: { state: 'open' },
        }),
        needs: { scope: { outputs: {} } },
      };
      expect(evaluate(gate.jobs.scope.if, context)).toBe(false);
      expect(evaluate(gate.jobs.gate.if, context)).toBe(false);
    },
  );

  it('an approval still runs both jobs', () => {
    const context = {
      github: github('pull_request_review', {
        review: { state: 'approved' },
        pull_request: { state: 'open' },
      }),
      needs: { scope: { outputs: { tier: 'none' } } },
    };
    expect(evaluate(gate.jobs.scope.if, context)).toBe(true);
    expect(evaluate(gate.jobs.gate.if, context)).toBe(true);
  });

  // Branch protection no longer reads the check once a PR closes, and an
  // automated reviewer can approve after merge (#14774). Starting the run
  // would take two runners and publish a check nothing reads.
  it('an approval on a closed pull request starts no job', () => {
    const context = {
      github: github('pull_request_review', {
        review: { state: 'approved' },
        pull_request: { state: 'closed' },
      }),
      needs: { scope: { outputs: {} } },
    };
    expect(evaluate(gate.jobs.scope.if, context)).toBe(false);
    expect(evaluate(gate.jobs.gate.if, context)).toBe(false);
  });

  it.each(['pull_request', 'push', 'merge_group'])(
    'a %s event ignores the review guard',
    (event) => {
      expect(
        evaluate(gate.jobs.scope.if, { github: github(event), needs: {} }),
      ).toBe(true);
    },
  );

  it('reports after tier selection and the suite on the same runners', () => {
    expect(gate.jobs.gate.needs).toEqual(['scope', 'suite']);
    // Same trust routing as the scope job, which the runner-routing
    // inventory evaluates: a starved hosted queue must not hold the check.
    expect(gate.jobs.gate['runs-on']).toBe(gate.jobs.scope['runs-on']);
  });

  const report = gate.jobs.gate.steps.find(
    (s) => s.name === 'Report the tier result',
  ).run;
  it.each([
    ['failure', '', '', 'skipped', 1],
    ['cancelled', '', '', 'skipped', 1],
    ['success', 'none', 'none', 'skipped', 0],
    ['success', 'none', 'background', 'skipped', 0],
    ['success', 'fast', 'java', 'success', 0],
    ['success', 'fast', 'daemon', 'failure', 1],
    ['success', 'full', 'both', 'success', 0],
    ['success', 'full', 'both', 'failure', 1],
    ['success', 'full', 'both', 'cancelled', 1],
  ])(
    'scope %s, tier %j, coverage %j, suite %s exits %i',
    (scope, tier, coverage, suite, code) => {
      const result = spawnSync('bash', ['-c', report], {
        env: {
          PATH: process.env.PATH,
          GITHUB_STEP_SUMMARY: '/dev/null',
          SCOPE_RESULT: scope,
          TIER: tier,
          COVERAGE: coverage,
          SUITE_RESULT: suite,
        },
      });
      expect(result.status).toBe(code);
    },
  );

  it.each([
    // A superseding push cancels the in-flight fast tier. The old head no
    // longer matters, but the check stays red so a cancellation without a
    // newer push cannot green the required context.
    ['pull_request', 'fast', 'cancelled', 1],
    // Every other cancellation stays red: a full run's so the next approval
    // retries the suite instead of deduping against a green check, and a
    // push/merge-group arm's because nothing there cancels in progress — a
    // cancellation is a timeout or an operator stop.
    ['pull_request', 'full', 'cancelled', 1],
    ['pull_request_review', 'full', 'cancelled', 1],
    ['push', 'fast', 'cancelled', 1],
    ['merge_group', 'fast', 'cancelled', 1],
    // A genuine failure stays red everywhere.
    ['pull_request', 'fast', 'failure', 1],
  ])('%s %s tier %s exits %i', (event, tier, suite, code) => {
    const result = spawnSync('bash', ['-c', report], {
      env: {
        PATH: process.env.PATH,
        GITHUB_STEP_SUMMARY: '/dev/null',
        SCOPE_RESULT: 'success',
        TIER: tier,
        COVERAGE: 'both',
        SUITE_RESULT: suite,
      },
    });
    expect(result.status).toBe(code);
  });
});

describe('Managed Agent gate tier selection', () => {
  const step = gate.jobs.scope.steps.find((s) => s.name === 'Choose the tier');
  expect(step.run).toBe('bash .github/scripts/managed-agent-gate-tier.sh');
  const tierScript = readFileSync(
    '.github/scripts/managed-agent-gate-tier.sh',
    'utf8',
  );
  const dir = mkdtempSync(join(tmpdir(), 'managed-agent-gate-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  // A stand-in gh: check-runs prints FAKE_URLS; a run lookup prints event, pull
  // request numbers and head branch from FAKE_EVENTS ("id=event:prs:branch");
  // a direct PR lookup supplies the fork fallback's head sha (HEAD_SHA unless
  // FAKE_PR_HEAD_SHA) and head ref; a jobs lookup reports FAKE_FULL
  // membership.
  const fakeGh = [
    'gh() {',
    'if [[ -n "${FAKE_FAIL:-}" && "$2" == *"${FAKE_FAIL}"* ]]; then return 22; fi',
    'case "$2" in',
    '  */check-runs*check_name=Managed%20Agent%20full%20suite*) printf "%s" "${FAKE_URLS}" ;;',
    '  */check-runs*) return 5 ;;',
    '  */pulls/*) printf \'%s\\t%s\\n\' "${FAKE_PR_HEAD_SHA:-${HEAD_SHA}}" "${FAKE_HEAD_REF:-feature}" ;;',
    '  */actions/runs/*/jobs*) id="${2%/jobs*}"; id="${id##*/}"; [[ " ${FAKE_FULL:-} " == *" ${id} "* ]] && echo true || echo false ;;',
    '  */actions/runs/*) id="${2##*/}"; for p in ${FAKE_EVENTS}; do if [[ "${p%%=*}" == "${id}" ]]; then rec="${p#*=}"; event="${rec%%:*}"; rest="${rec#*:}"; if [[ "${rest}" == *:* ]]; then prs="${rest%%:*}"; branch="${rest#*:}"; else prs="${rest}"; branch=""; fi; [[ -n "${prs}" ]] || prs=-; printf \'%s\\t%s\\t%s\\n\' "${event}" "${prs}" "${branch}"; fi; done ;;',
    'esac',
    '}',
  ].join('\n');

  const runTier = (env) => {
    const output = join(dir, 'output');
    writeFileSync(output, '');
    const result = spawnSync('bash', ['-c', `${fakeGh}\n${tierScript}`], {
      env: {
        PATH: process.env.PATH,
        GITHUB_OUTPUT: output,
        REPO: 'QwenLM/qwen-code',
        RUN_ID: '100',
        HEAD_SHA: 'h1',
        BASE_REF: 'main',
        PR_NUMBER: '7',
        REVIEW_AUTHOR_ASSOCIATION: 'MEMBER',
        COVERAGE: 'both',
        FAKE_URLS: '',
        FAKE_EVENTS: '',
        FAKE_FULL: '',
        ...env,
      },
      encoding: 'utf8',
    });
    return { result, output: readFileSync(output, 'utf8').trim() };
  };
  const tier = (env) => {
    const { result, output } = runTier(env);
    expect(result.status, result.stderr).toBe(0);
    return output;
  };
  const url = (run) =>
    `https://github.com/QwenLM/qwen-code/actions/runs/${run}/job/9`;

  it('grants the scope token every API scope the tier script reads', () => {
    // The fork approval fallback reads `pulls/{n}`; without
    // `pull-requests: read` it fails closed and reds the required check on a
    // second approval of an already-verified head.
    expect(gate.jobs.scope.permissions).toEqual({
      actions: 'read',
      checks: 'read',
      contents: 'read',
      'pull-requests': 'read',
    });
  });

  it.each(['pull_request', 'push', 'merge_group'])(
    'runs only the selected fast tier for %s',
    (event) => {
      for (const coverage of ['java', 'both']) {
        expect(
          tier({
            EVENT_NAME: event,
            COVERAGE: coverage,
            FAKE_FAIL: 'check-runs',
          }),
        ).toBe('tier=fast');
      }
      for (const coverage of ['none', 'background', 'daemon']) {
        expect(tier({ EVENT_NAME: event, COVERAGE: coverage })).toBe(
          'tier=none',
        );
      }
    },
  );

  it('fails tier selection when a prior full-run lookup fails', () => {
    const { result } = runTier({
      EVENT_NAME: 'pull_request_review',
      REVIEW_STATE: 'approved',
      FAKE_URLS: url(42),
      FAKE_FAIL: 'actions/runs/42',
    });
    expect(result.status).not.toBe(0);
  });

  it('runs the full suite on the first approval of a touched head', () => {
    const approve = {
      EVENT_NAME: 'pull_request_review',
      REVIEW_STATE: 'approved',
    };
    expect(tier(approve)).toBe('tier=full');
    expect(tier({ ...approve, COVERAGE: 'background' })).toBe('tier=full');
    expect(tier({ ...approve, COVERAGE: 'none' })).toBe('tier=none');
    expect(tier({ ...approve, REVIEW_STATE: 'commented' })).toBe('tier=none');
    expect(tier({ ...approve, BASE_REF: 'feature' })).toBe('tier=none');
  });

  it('starts the full tier only for a maintainer approval', () => {
    const approve = {
      EVENT_NAME: 'pull_request_review',
      REVIEW_STATE: 'approved',
    };
    // qwen-triage-finalize.yml watches this workflow and posts a deferred
    // APPROVE once a PR's checks land green; without this gate the fast tier
    // would buy the full suite with no human involved.
    for (const association of ['OWNER', 'MEMBER', 'COLLABORATOR']) {
      expect(tier({ ...approve, REVIEW_AUTHOR_ASSOCIATION: association })).toBe(
        'tier=full',
      );
    }
    for (const association of ['NONE', 'FIRST_TIME_CONTRIBUTOR', '']) {
      expect(
        tier({ ...approve, REVIEW_AUTHOR_ASSOCIATION: association }),
        JSON.stringify(association),
      ).toBe('tier=none');
    }
  });

  it('skips an approval only when an earlier approval run covers the head', () => {
    const approve = {
      EVENT_NAME: 'pull_request_review',
      REVIEW_STATE: 'approved',
    };
    expect(
      tier({
        ...approve,
        FAKE_URLS: url(42),
        FAKE_EVENTS: '42=pull_request_review:7',
        FAKE_FULL: '42',
      }),
    ).toBe('tier=none');
    // A fast-tier or unaffected-change pass from the PR push run is no full run.
    expect(
      tier({ ...approve, FAKE_URLS: url(42), FAKE_EVENTS: '42=pull_request:' }),
    ).toBe('tier=full');
    // A rerun of this run's own jobs is not an earlier approval.
    expect(
      tier({
        ...approve,
        FAKE_URLS: url(100),
        FAKE_EVENTS: '100=pull_request_review:7',
        FAKE_FULL: '100',
      }),
    ).toBe('tier=full');
    // A review run of ANOTHER pull request whose head shares this sha ran no
    // suite for this PR: the dedup is scoped to the pull request.
    expect(
      tier({
        ...approve,
        FAKE_URLS: url(42),
        FAKE_EVENTS: '42=pull_request_review:8',
        FAKE_FULL: '42',
      }),
    ).toBe('tier=full');
    // A check with the right name still needs the full callee.
    expect(
      tier({
        ...approve,
        FAKE_URLS: url(42),
        FAKE_EVENTS: '42=pull_request_review:7',
      }),
    ).toBe('tier=full');
    // Fork review runs omit pull_requests; the fallback also matches the run's
    // head branch to the current PR after confirming its head SHA.
    expect(
      tier({
        ...approve,
        FAKE_URLS: url(42),
        FAKE_EVENTS: '42=pull_request_review::feature',
        FAKE_FULL: '42',
        FAKE_HEAD_REF: 'feature',
      }),
    ).toBe('tier=none');
    expect(
      tier({
        ...approve,
        FAKE_URLS: url(42),
        FAKE_EVENTS: '42=pull_request_review::other-branch',
        FAKE_FULL: '42',
        FAKE_HEAD_REF: 'feature',
      }),
    ).toBe('tier=full');
    // The branch alone is not enough: a PR that has since moved to another
    // head cannot let this candidate run pass for it.
    expect(
      tier({
        ...approve,
        FAKE_URLS: url(42),
        FAKE_EVENTS: '42=pull_request_review::feature',
        FAKE_FULL: '42',
        FAKE_HEAD_REF: 'feature',
        FAKE_PR_HEAD_SHA: 'h2',
      }),
    ).toBe('tier=full');
  });
});

describe('SDK Java fast tier', () => {
  const legs = (tier, linux_only) =>
    evaluate(sdkJava.jobs.test.strategy.matrix.include, {
      inputs: { tier, linux_only },
    });

  it('uses the full Linux suite on approval and retains the release default', () => {
    expect(legs('full', gate.jobs.suite.with.linux_only)).toEqual([
      { os: 'ubuntu-latest', java: '21' },
    ]);
    expect(sdkJava.on.workflow_call.inputs.linux_only).toMatchObject({
      type: 'boolean',
      default: false,
    });
  });

  it('keeps only the Linux Java 21 leg on the fast tier', () => {
    expect(legs('fast')).toEqual([{ os: 'ubuntu-latest', java: '21' }]);
  });

  it.each(['full', undefined])('runs three JDK 21 legs for tier %j', (tier) => {
    expect(legs(tier)).toEqual([
      { os: 'ubuntu-latest', java: '21' },
      { os: 'macos-latest', java: '21' },
      { os: 'windows-latest', java: '21' },
    ]);
  });

  it('runs the Linux SDK tests and Flyway check on the fast tier', () => {
    const selected = Object.entries(sdkJava.jobs)
      .filter(
        ([, job]) => !job.if || evaluate(job.if, { inputs: { tier: 'fast' } }),
      )
      .map(([id]) => id);
    expect(selected).toEqual(['test', 'flyway-migrations']);
    expect(sdkJava.jobs).not.toHaveProperty('daemon-e2e');
  });

  it.each(['full', undefined])('keeps every background job for %j', (tier) => {
    for (const [id, job] of Object.entries(sdkJava.jobs)) {
      expect(
        !job.if ||
          evaluate(job.if, {
            inputs: { tier },
          }),
        id,
      ).toBe(true);
    }
    expect(
      evaluate(sdkJava.jobs['hosted-harness-mysql'].strategy.matrix.shard, {
        inputs: { tier },
      }),
    ).toEqual(ALL_HOSTED_SHARDS);
  });

  it('skips only the explicitly narrowed lanes on a scoped full run', () => {
    const selected = Object.entries(sdkJava.jobs)
      .filter(
        ([, job]) =>
          !job.if ||
          evaluate(job.if, {
            inputs: {
              tier: 'full',
              event_transport: 'skip',
              hosted_shards: '[]',
              hosted_failover: 'skip',
            },
          }),
      )
      .map(([id]) => id);
    expect(selected).toEqual([
      'test',
      'flyway-migrations',
      'mysql-integration',
    ]);
    expect(
      evaluate(sdkJava.jobs['hosted-harness-mysql'].strategy.matrix.shard, {
        inputs: { hosted_shards: '["workflow-extensions"]' },
      }),
    ).toEqual(['workflow-extensions']);
  });

  it('keys the callee concurrency by event and commit', () => {
    expect(sdkJava.concurrency).toEqual({
      group:
        'sdk-java-${{ github.workflow }}-${{ github.event_name }}-${{ inputs.ref || github.ref }}',
      'cancel-in-progress': false,
    });
  });
});
