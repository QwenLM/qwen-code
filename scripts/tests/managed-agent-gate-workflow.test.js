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
  });

  it('classifies changed paths consistently across push, merge_group, and pull_request', () => {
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
    expect(
      runPaths(ws, { EVENT_NAME: 'push', PUSH_BEFORE: base }).coverage,
    ).toBe('java');
    expect(
      runPaths(ws, {
        EVENT_NAME: 'merge_group',
        MERGE_GROUP_BASE: base,
      }).coverage,
    ).toBe('java');

    // Pull request runs check out depth=2 so HEAD^1 is the base commit.
    git(ws, 'fetch', '-q', '--no-tags', '--depth=2', 'origin', head);
    git(ws, 'checkout', '-q', 'FETCH_HEAD');
    expect(runPaths(ws, { EVENT_NAME: 'pull_request' }).coverage).toBe('java');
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
      hostedShards: ALL_HOSTED_SHARDS,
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
  it('runs on PR, main push, and merge group without triggering full runs on PR approval', () => {
    expect(gate.on).toEqual({
      pull_request: { branches: ['main'] },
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
      },
    });
  });

  it('groups per pull request so a newer push cancels an in-flight fast run', () => {
    const group = (ctx) => interpolate(gate.concurrency.group, ctx);
    const pr = (number) => github('pull_request', { pull_request: { number } });
    const push = (sha) => ({ github: { ...github('push'), sha } });
    expect(group({ github: pr(7) })).toBe(group({ github: pr(7) }));
    expect(group({ github: pr(7) })).not.toBe(group({ github: pr(8) }));
    // A main push carries no pull request, so it stays keyed per commit.
    expect(group(push('s1'))).not.toBe(group(push('s2')));
    const cancel = gate.concurrency['cancel-in-progress'];
    for (const event of ['push', 'merge_group']) {
      expect(evaluate(cancel, { github: github(event) }), event).toBe(false);
    }
    expect(evaluate(cancel, { github: github('pull_request') })).toBe(true);
  });
});

describe('Managed Agent gate required check', () => {
  it('always reports under the stable Managed Agent gate check name', () => {
    expect(gate.jobs.gate.name).toBe('Managed Agent gate');
    expect(gate.jobs.scope.if).toBeUndefined();
  });

  it.each([
    ['pull_request', 'fast', false, true],
    ['pull_request', 'fast', true, true],
    ['push', 'fast', true, true],
    ['merge_group', 'fast', true, true],
    ['pull_request', '', false, true],
    ['pull_request', '', true, true],
    ['pull_request', 'none', true, true],
  ])(
    '%s %s tier with workflow cancelled=%s reports=%s',
    (event, tier, cancelled, expected) => {
      expect(
        evaluate(gate.jobs.gate.if, {
          github: github(event),
          needs: { scope: { outputs: { tier } } },
          cancelled,
        }),
      ).toBe(expected);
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

  const runTier = (env) => {
    const output = join(dir, 'output');
    writeFileSync(output, '');
    const result = spawnSync('bash', ['-c', tierScript], {
      env: {
        PATH: process.env.PATH,
        GITHUB_OUTPUT: output,
        COVERAGE: 'both',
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

  it('requests only read-only repository contents permission for scope', () => {
    expect(gate.jobs.scope.permissions).toEqual({
      contents: 'read',
    });
  });

  it.each(['pull_request', 'push', 'merge_group'])(
    'runs only the selected fast tier for %s',
    (event) => {
      for (const coverage of ['java', 'both']) {
        expect(tier({ EVENT_NAME: event, COVERAGE: coverage })).toBe(
          'tier=fast',
        );
      }
      for (const coverage of ['none', 'background', 'daemon']) {
        expect(tier({ EVENT_NAME: event, COVERAGE: coverage })).toBe(
          'tier=none',
        );
      }
    },
  );

  it('never selects a tier for pull_request_review', () => {
    for (const coverage of ['java', 'both', 'daemon', 'background', 'none']) {
      expect(
        tier({ EVENT_NAME: 'pull_request_review', COVERAGE: coverage }),
      ).toBe('tier=none');
    }
  });
});

describe('SDK Java fast tier', () => {
  const legs = (tier, linux_only) =>
    evaluate(sdkJava.jobs.test.strategy.matrix.include, {
      inputs: { tier, linux_only },
    });

  it('passes linux_only for gate calls and retains the multi-OS release default', () => {
    expect(legs('fast', gate.jobs.suite.with.linux_only)).toEqual([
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
      'build-cli-bundle',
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
