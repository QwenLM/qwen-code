/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  parseShardSpec,
  resolveAffectedWorkspacesForShard,
} from './resolve-affected-shard.mjs';
import {
  buildImportGraph,
  selectAffectedTests,
} from '../../../scripts/ci/select-affected-tests.mjs';
import {
  computeWorkspaceTestSignatures,
  defaultRuntimeContext,
  recordPassedWorkspaces,
} from '../../../scripts/ci/workspace-test-cache.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const lanesScript = join(repoRoot, '.github/scripts/ci/run-unit-test-lanes.sh');

test('parseShardSpec extracts valid --shard arguments and rejects invalid ones', () => {
  assert.deepEqual(parseShardSpec(['--shard=1/2', '--passWithNoTests']), {
    index: 1,
    total: 2,
    spec: '1/2',
  });
  assert.deepEqual(parseShardSpec(['--shard', '2/4']), {
    index: 2,
    total: 4,
    spec: '2/4',
  });
  assert.equal(parseShardSpec(['--passWithNoTests']), null);
  assert.equal(parseShardSpec(['--shard=3/2']), null);
  assert.equal(parseShardSpec(['--shard=0/2']), null);
});

test('resolveAffectedWorkspacesForShard partitions small file lists cleanly across shards', () => {
  const data = {
    mode: 'scoped',
    workspaces: {
      'packages/cli': {
        mode: 'selected',
        files: ['packages/cli/src/only.test.ts'],
      },
      'packages/serve': {
        mode: 'selected',
        files: [
          'packages/serve/src/a.test.ts',
          'packages/serve/src/b.test.ts',
          'packages/serve/src/c.test.ts',
        ],
      },
      'packages/settings': {
        mode: 'selected',
        files: [],
      },
      'packages/web-shell': {
        mode: 'full-workspace',
        files: [],
      },
    },
  };

  const shard1 = resolveAffectedWorkspacesForShard({
    data,
    workspaceTokens: [
      'packages/cli',
      'packages/serve',
      'packages/settings',
      'packages/web-shell',
      'packages/unknown',
    ],
    suiteArgs: ['--shard=1/2', '--passWithNoTests'],
    root: repoRoot,
  });
  assert.deepEqual(shard1.selected, [
    {
      token: 'packages/cli',
      dir: 'packages/cli',
      files: ['src/only.test.ts'],
      totalSelected: 1,
      stripShard: true,
    },
    {
      token: 'packages/serve',
      dir: 'packages/serve',
      files: ['src/a.test.ts', 'src/c.test.ts'],
      totalSelected: 3,
      stripShard: true,
    },
  ]);
  assert.deepEqual(shard1.skippedEmpty, [
    { token: 'packages/settings', dir: 'packages/settings' },
  ]);
  assert.deepEqual(shard1.skippedShard, []);
  assert.deepEqual(
    shard1.full.map((entry) => entry.token),
    ['packages/web-shell', 'packages/unknown'],
  );

  const shard2 = resolveAffectedWorkspacesForShard({
    data,
    workspaceTokens: ['packages/cli', 'packages/serve'],
    suiteArgs: ['--shard=2/2', '--passWithNoTests'],
    root: repoRoot,
  });
  assert.deepEqual(shard2.selected, [
    {
      token: 'packages/serve',
      dir: 'packages/serve',
      files: ['src/b.test.ts'],
      totalSelected: 3,
      stripShard: true,
    },
  ]);
  assert.deepEqual(shard2.skippedShard, [
    {
      token: 'packages/cli',
      dir: 'packages/cli',
      totalSelected: 1,
      shardSpec: '2/2',
    },
  ]);
});

test('generated UI server changes select the test that launches the built servers', () => {
  const workspace = 'integrations/generated-ui';
  const graph = buildImportGraph(repoRoot, { workspaces: [workspace] });
  for (const file of ['main.ts', 'bundled-main.ts', 'mcp.ts']) {
    const data = selectAffectedTests([`${workspace}/src/${file}`], repoRoot, {
      graph,
    });
    const plan = resolveAffectedWorkspacesForShard({
      data,
      workspaceTokens: [workspace],
      root: repoRoot,
    });
    assert.ok(
      plan.selected[0]?.files.includes('src/mcp.integration.test.ts'),
      file,
    );
  }
});

test('Core selection follows launchers, relays, drift reads, and filesystem scans', () => {
  const core = 'packages/core';
  const serve = 'packages/serve';
  const webShell = 'packages/web-shell';
  const graph = buildImportGraph(repoRoot, { workspaces: [core, serve] });

  // The worker is launched by path with no static importer, so its launcher
  // edge is what yields a scoped selection instead of the unmapped fallback.
  const worker = selectAffectedTests(
    [`${core}/src/utils/filesearch/fzfWorker.ts`],
    repoRoot,
    { graph },
  ).workspaces[core];
  assert.equal(worker.mode, 'selected');
  for (const expected of [
    'utils/filesearch/fzfWorkerHandle.test.ts',
    'utils/filesearch/fileSearch.test.ts',
  ]) {
    assert.ok(worker.files.includes(`${core}/src/${expected}`), expected);
  }

  // Every path-launched Core entry now resolves to scoped file selection
  // (no large Config SCC fallback) and reaches its direct launcher/relay test.
  for (const [source, expected] of [
    ['code-mode/host.ts', 'code-mode/code-mode.test.ts'],
    ['code-mode/binding-names.ts', 'code-mode/code-mode.test.ts'],
    ['sandbox/bwrap-status.ts', 'sandbox/bwrap-relay.test.ts'],
    ['sandbox/landlock-status.ts', 'sandbox/bwrap-relay.test.ts'],
    ['sandbox/file-worker.ts', 'sandbox/file-worker-client.test.ts'],
  ]) {
    const selection = selectAffectedTests([`${core}/src/${source}`], repoRoot, {
      graph,
    }).workspaces[core];
    assert.equal(selection.mode, 'selected', `${source}: ${selection.reason}`);
    assert.ok(
      selection.files.includes(`${core}/src/${expected}`),
      `${source}: missing ${expected}`,
    );
  }

  // Raise the SCC threshold above any remaining component so each launcher,
  // relay, and cross-package drift-test edge is exercised directly instead of
  // hidden behind the full-workspace fallback.
  const noSccGraph = buildImportGraph(repoRoot, {
    workspaces: [core, webShell],
    coreSccMinSize: 1000,
  });
  for (const [source, ws, expected] of [
    ['code-mode/host.ts', core, `${core}/src/code-mode/code-mode.test.ts`],
    [
      'code-mode/binding-names.ts',
      core,
      `${core}/src/code-mode/code-mode.test.ts`,
    ],
    [
      'sandbox/file-worker.ts',
      core,
      `${core}/src/sandbox/file-worker-client.test.ts`,
    ],
    [
      'sandbox/bwrap-status.ts',
      core,
      `${core}/src/sandbox/bwrap-relay.test.ts`,
    ],
    [
      'sandbox/landlock-status.ts',
      core,
      `${core}/src/sandbox/bwrap-relay.test.ts`,
    ],
    [
      'agents/workspace-agents/types.ts',
      webShell,
      `${webShell}/client/components/workspace-agents/add-runtime-dialog.drift.test.ts`,
    ],
    [
      'services/session-pr-service.ts',
      webShell,
      `${webShell}/client/hooks/use-session-pr-header-sync.cap.test.tsx`,
    ],
  ]) {
    const selection = selectAffectedTests([`${core}/src/${source}`], repoRoot, {
      graph: noSccGraph,
    }).workspaces[ws];
    assert.equal(selection.mode, 'selected', `${source} (${ws})`);
    assert.ok(selection.files.includes(expected), `${source} -> ${expected}`);
  }

  // Scanners walk production sources through the filesystem, so no reverse
  // edge reaches them: scoped edits in any scanned workspace force-run them
  // in their own workspace.
  const coreScoped = selectAffectedTests(
    [`${core}/src/utils/input-history.ts`],
    repoRoot,
    { graph },
  );
  assert.equal(coreScoped.mode, 'scoped');
  assert.ok(
    coreScoped.workspaces[core].files.includes(
      `${core}/src/managed-runtime/managed-event-envelope.test.ts`,
    ),
    'core edit -> envelope scan',
  );
  assert.ok(
    coreScoped.workspaces[serve].files.includes(
      `${serve}/src/daemon-housekeeping.degradation.test.ts`,
    ),
    'core edit -> session stem scan',
  );
  assert.ok(
    !coreScoped.workspaces[serve].files.includes(
      `${serve}/src/process-env-guard.test.ts`,
    ),
    'core edit does not force serve-only process.env guard',
  );

  const serveScoped = selectAffectedTests(
    [`${serve}/src/server/request-helpers.ts`],
    repoRoot,
    { graph },
  );
  assert.equal(serveScoped.mode, 'scoped');
  assert.ok(
    serveScoped.workspaces[serve].files.includes(
      `${serve}/src/process-env-guard.test.ts`,
    ),
    'serve edit -> process.env guard',
  );
  assert.ok(
    serveScoped.workspaces[serve].files.includes(
      `${serve}/src/daemon-housekeeping.degradation.test.ts`,
    ),
    'serve edit -> session stem scan',
  );
});

test('resolveAffectedWorkspacesForShard fails closed on path traversal or wrong workspace prefix', () => {
  const data = {
    mode: 'scoped',
    workspaces: {
      'packages/cli': {
        mode: 'selected',
        files: ['packages/serve/src/wrong.test.ts'],
      },
      'packages/serve': {
        mode: 'selected',
        files: ['packages/serve/../../etc/passwd'],
      },
    },
  };
  const plan = resolveAffectedWorkspacesForShard({
    data,
    workspaceTokens: ['packages/cli', 'packages/serve'],
    suiteArgs: ['--shard=1/2'],
    root: repoRoot,
  });
  assert.equal(plan.selected.length, 0);
  assert.deepEqual(
    plan.full.map((f) => f.token),
    ['packages/cli', 'packages/serve'],
  );
});

test('resolveAffectedWorkspacesForShard fails closed to FULL when files is empty and test:ci has non-Vitest preamble', () => {
  // Real repo check: packages/sdk-typescript runs typecheck:public-surface &&
  // vitest run, whereas packages/settings runs plain vitest run.
  const realPlan = resolveAffectedWorkspacesForShard({
    data: {
      mode: 'scoped',
      workspaces: {
        'packages/sdk-typescript': { mode: 'selected', files: [] },
        'packages/settings': { mode: 'selected', files: [] },
      },
    },
    workspaceTokens: ['packages/sdk-typescript', 'packages/settings'],
    suiteArgs: ['--shard=1/2'],
    root: repoRoot,
  });
  assert.deepEqual(
    realPlan.full.map((f) => f.token),
    ['packages/sdk-typescript'],
  );
  assert.deepEqual(realPlan.skippedEmpty, [
    { token: 'packages/settings', dir: 'packages/settings' },
  ]);

  // Fixture check covering chained vs plain vitest test:ci scripts.
  const dir = mkdtempSync(join(tmpdir(), 'resolve-affected-preamble-'));
  try {
    mkdirSync(join(dir, 'packages/plain'), { recursive: true });
    mkdirSync(join(dir, 'packages/chained'), { recursive: true });
    writeFileSync(
      join(dir, 'packages/plain/package.json'),
      JSON.stringify({
        name: '@test/plain',
        scripts: { 'test:ci': 'vitest run --config vitest.config.ts' },
      }),
    );
    writeFileSync(
      join(dir, 'packages/chained/package.json'),
      JSON.stringify({
        name: '@test/chained',
        scripts: { 'test:ci': 'npm run build && vitest run' },
      }),
    );
    const fixturePlan = resolveAffectedWorkspacesForShard({
      data: {
        mode: 'scoped',
        workspaces: {
          'packages/plain': { mode: 'selected', files: [] },
          'packages/chained': { mode: 'selected', files: [] },
        },
      },
      workspaceTokens: ['packages/plain', 'packages/chained'],
      suiteArgs: ['--shard=1/2'],
      root: dir,
    });
    assert.deepEqual(fixturePlan.skippedEmpty, [
      { token: 'packages/plain', dir: 'packages/plain' },
    ]);
    assert.deepEqual(
      fixturePlan.full.map((f) => f.token),
      ['packages/chained'],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  'run-unit-test-lanes.sh handles cache hit/miss, push never-skip, affected-tests sharding, fail-closed fallback, and extra_tests',
  { skip: process.platform === 'win32' },
  () => {
    const dir = mkdtempSync(join(tmpdir(), 'run-unit-lanes-wave2-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'npm'),
      [
        '#!/bin/sh',
        'printf "npm %s\\n" "$*" >> "$STUB_CALLS"',
        'if [ -n "${STUB_VITEST_DURATION:-}" ]; then',
        '  printf "> @test/alpha@1.0.0 test:ci\\n   Duration  %s (tests 1.0s)\\n" "$STUB_VITEST_DURATION"',
        'fi',
      ].join('\n'),
    );
    chmodSync(join(bin, 'npm'), 0o755);

    // Prepare a real workspace-test-cache file using workspace-test-cache.mjs
    // against a tiny fixture repo so we test the real CLI end to end without
    // scanning the full monorepo.
    const fakeRepo = join(dir, 'repo');
    mkdirSync(join(fakeRepo, 'packages/alpha/src'), { recursive: true });
    mkdirSync(join(fakeRepo, 'packages/beta/src'), { recursive: true });
    writeFileSync(
      join(fakeRepo, 'package.json'),
      JSON.stringify({ workspaces: ['packages/*'] }),
    );
    writeFileSync(
      join(fakeRepo, 'packages/alpha/package.json'),
      JSON.stringify({
        name: '@test/alpha',
        scripts: { 'test:ci': 'vitest run' },
      }),
    );
    writeFileSync(
      join(fakeRepo, 'packages/beta/package.json'),
      JSON.stringify({
        name: '@test/beta',
        scripts: { 'test:ci': 'vitest run' },
      }),
    );
    writeFileSync(join(fakeRepo, 'packages/alpha/src/a.test.ts'), 'test\n');
    writeFileSync(join(fakeRepo, 'packages/beta/src/b.test.ts'), 'test\n');
    for (const args of [
      ['init', '-q'],
      ['config', 'user.email', 'ci@example.com'],
      ['config', 'user.name', 'CI'],
      ['add', '.'],
      ['commit', '-q', '-m', 'init'],
    ]) {
      const r = spawnSync('git', args, { cwd: fakeRepo, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
    }

    // Build cache recording ONLY packages/alpha as passed (packages/beta misses).
    const cacheFile = join(dir, 'passed.json');
    const rec = spawnSync(
      process.execPath,
      [
        join(repoRoot, 'scripts/ci/workspace-test-cache.mjs'),
        'record-passed',
        '--root',
        fakeRepo,
        cacheFile,
        'packages/alpha',
      ],
      { encoding: 'utf8', env: { ...process.env, QWEN_CI_COVERAGE: '' } },
    );
    assert.equal(rec.status, 0, rec.stderr);

    const runLane = (name, extraEnv = {}, shardArg = '--shard=1/2') => {
      const calls = join(dir, `${name}.calls`);
      const res = spawnSync(
        'bash',
        [lanesScript, shardArg, '--passWithNoTests', '--retry=2'],
        {
          cwd: repoRoot,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            TMPDIR: dir,
            WORKSPACE_TEST_CACHE_ROOT: fakeRepo,
            QWEN_CI_RPC_RETRY: '0',
            QWEN_CI_COVERAGE: '',
            QWEN_CI_WORKSPACE: '',
            QWEN_CI_AFFECTED_WORKSPACES: '',
            QWEN_CI_EXTRA_TESTS: '',
            QWEN_CI_UNIT_TEST_ONLY: '1',
            QWEN_CI_SKIP_WORKFLOW_TESTS: '1',
            QWEN_CI_SKIP_STANDALONE_RUNTIMES: '1',
            QWEN_CI_TEST_CACHE_FILE: '',
            QWEN_CI_AFFECTED_TESTS_FILE: '',
            SIDE_LANE_LOG: '',
            GITHUB_STEP_SUMMARY: '',
            STUB_CALLS: calls,
            ...extraEnv,
          },
        },
      );
      return {
        status: res.status,
        stdout: res.stdout,
        stderr: res.stderr,
        calls: existsSync(calls)
          ? readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean)
          : [],
      };
    };

    try {
      // 1. pull_request: alpha hits cache (skipped + logged), beta misses (runs).
      const hitMiss = runLane('hit-miss', {
        GITHUB_EVENT_NAME: 'pull_request',
        QWEN_CI_AFFECTED_WORKSPACES: 'packages/alpha,packages/beta',
        QWEN_CI_TEST_CACHE_FILE: cacheFile,
      });
      assert.equal(hitMiss.status, 0, hitMiss.stdout + hitMiss.stderr);
      assert.match(hitMiss.stdout, /\[cache-hit\] packages\/alpha/);
      assert.deepEqual(hitMiss.calls, [
        'npm run test:ci --workspace=packages/beta -- --shard=1/2 --passWithNoTests --retry=2',
      ]);

      // 2. pull_request where ALL workspaces hit cache: zero npm calls (never
      // invokes root `npm run test:ci`).
      const allHit = runLane('all-hit', {
        GITHUB_EVENT_NAME: 'pull_request',
        QWEN_CI_WORKSPACE: 'packages/alpha',
        QWEN_CI_TEST_CACHE_FILE: cacheFile,
      });
      assert.equal(allHit.status, 0, allHit.stdout + allHit.stderr);
      assert.match(allHit.stdout, /\[cache-hit\] packages\/alpha/);
      assert.deepEqual(allHit.calls, []);

      // 3. push & merge_group NEVER skip tests even when cache/selector files exist!
      const affectedFile = join(dir, 'affected.json');
      writeFileSync(
        affectedFile,
        JSON.stringify({
          mode: 'scoped',
          workspaces: {
            'packages/alpha': {
              mode: 'selected',
              files: ['packages/alpha/src/a.test.ts'],
            },
          },
        }),
      );
      for (const event of ['push', 'merge_group']) {
        const res = runLane(`never-skip-${event}`, {
          GITHUB_EVENT_NAME: event,
          QWEN_CI_WORKSPACE: 'packages/alpha',
          QWEN_CI_TEST_CACHE_FILE: cacheFile,
          QWEN_CI_AFFECTED_TESTS_FILE: affectedFile,
        });
        assert.equal(res.status, 0, res.stdout + res.stderr);
        assert.doesNotMatch(res.stdout, /\[cache-hit\]/);
        assert.doesNotMatch(res.stdout, /\[affected-tests\]/);
        assert.deepEqual(res.calls, [
          'npm run test:ci --workspace=packages/alpha -- --shard=1/2 --passWithNoTests --retry=2',
        ]);
      }

      // Alpha's manifest omits Core, so its warm cache entry cannot veto
      // the import graph or the full fallback if the selector failed.
      for (const selection of [affectedFile, '']) {
        const res = runLane(selection ? 'core-selected' : 'core-fallback', {
          GITHUB_EVENT_NAME: 'pull_request',
          QWEN_CI_AFFECTED_WORKSPACES: 'packages/alpha,packages/core',
          QWEN_CI_UNIT_TEST_ONLY: '',
          QWEN_CI_SKIP_STANDALONE_RUNTIMES: '',
          QWEN_CI_SKIP_WORKFLOW_TESTS: '',
          QWEN_CI_AFFECTED_TESTS_FILE: selection,
          QWEN_CI_TEST_CACHE_FILE: cacheFile,
        });
        assert.equal(res.status, 0, res.stdout + res.stderr);
        assert.ok(res.calls.includes('npm run test:standalone:runtimes:ci'));
        assert.ok(
          res.calls.includes(
            selection
              ? 'npm run test:ci --workspace=packages/alpha -- src/a.test.ts --passWithNoTests --retry=2'
              : 'npm run test:ci --workspace=packages/alpha -- --shard=1/2 --passWithNoTests --retry=2',
          ),
          res.calls.join('\n'),
        );
      }

      // 4. Corrupt cache file fails closed and runs workspace normally.
      const badCache = join(dir, 'bad-cache.json');
      writeFileSync(badCache, '{not json');
      const corrupt = runLane('corrupt-cache', {
        GITHUB_EVENT_NAME: 'pull_request',
        QWEN_CI_WORKSPACE: 'packages/alpha',
        QWEN_CI_TEST_CACHE_FILE: badCache,
      });
      assert.equal(corrupt.status, 0, corrupt.stdout + corrupt.stderr);
      assert.deepEqual(corrupt.calls, [
        'npm run test:ci --workspace=packages/alpha -- --shard=1/2 --passWithNoTests --retry=2',
      ]);

      // 5. Affected-tests selected files: 1 file across 2 shards -> shard 1/2
      // runs the single workspace-relative file WITHOUT --shard=1/2 and records
      // Vitest duration in GITHUB_STEP_SUMMARY via report_workspace_times;
      // shard 2/2 succeeds cleanly without calling npm! Extra tests stay preserved.
      const selectedSummary = join(dir, 'selected-summary.md');
      const selShard1 = runLane(
        'sel-shard1',
        {
          GITHUB_EVENT_NAME: 'pull_request',
          QWEN_CI_AFFECTED_WORKSPACES: 'packages/alpha',
          QWEN_CI_AFFECTED_TESTS_FILE: affectedFile,
          QWEN_CI_EXTRA_TESTS: 'packages/beta:src/b.test.ts',
          GITHUB_STEP_SUMMARY: selectedSummary,
          STUB_VITEST_DURATION: '4.21s',
        },
        '--shard=1/2',
      );
      assert.equal(selShard1.status, 0, selShard1.stdout + selShard1.stderr);
      assert.ok(
        selShard1.calls.includes(
          'npm run test:ci --workspace=packages/alpha -- src/a.test.ts --passWithNoTests --retry=2',
        ),
        `unexpected shard1 calls: ${JSON.stringify(selShard1.calls)}`,
      );
      assert.ok(
        selShard1.calls.includes(
          'npm run test:ci --workspace=packages/beta -- src/b.test.ts --shard=1/2 --passWithNoTests --retry=2',
        ),
        `extra_tests missing on shard1: ${JSON.stringify(selShard1.calls)}`,
      );
      assert.equal(existsSync(selectedSummary), true);
      const selectedSummaryText = readFileSync(selectedSummary, 'utf8');
      assert.match(selectedSummaryText, /\| `@test\/alpha` \| 4\.21s \|/);
      // The selected path calls run_suite once per workspace, so the table
      // header must be emitted once per step summary, not once per workspace.
      assert.equal(
        selectedSummaryText.split('| Workspace | Vitest duration').length - 1,
        1,
        `expected exactly one duration table header, got:\n${selectedSummaryText}`,
      );

      const selShard2 = runLane(
        'sel-shard2',
        {
          GITHUB_EVENT_NAME: 'pull_request',
          QWEN_CI_AFFECTED_WORKSPACES: 'packages/alpha',
          QWEN_CI_AFFECTED_TESTS_FILE: affectedFile,
          QWEN_CI_EXTRA_TESTS: 'packages/beta:src/b.test.ts',
        },
        '--shard=2/2',
      );
      assert.equal(selShard2.status, 0, selShard2.stdout + selShard2.stderr);
      assert.match(
        selShard2.stdout,
        /\[affected-tests\] packages\/alpha: 0 of 1 selected test file\(s\) assigned to shard 2\/2/,
      );
      assert.deepEqual(selShard2.calls, [
        'npm run test:ci --workspace=packages/beta -- src/b.test.ts --shard=2/2 --passWithNoTests --retry=2',
      ]);

      // 5b. 3-shard round-robin across 1/3, 2/3, 3/3:
      // - M=2 selected files across 3 shards -> shards 1/3 and 2/3 each run 1
      //   file without --shard; shard 3/3 skips cleanly without calling npm.
      // - M=5 selected files across 3 shards -> every file runs exactly once.
      const threeShardFile = join(dir, 'affected-3shards.json');
      writeFileSync(
        threeShardFile,
        JSON.stringify({
          workspaces: {
            'packages/alpha': {
              mode: 'selected',
              files: [
                'packages/alpha/src/a1.test.ts',
                'packages/alpha/src/a2.test.ts',
              ],
            },
            'packages/beta': {
              mode: 'selected',
              files: [
                'packages/beta/src/b1.test.ts',
                'packages/beta/src/b2.test.ts',
                'packages/beta/src/b3.test.ts',
                'packages/beta/src/b4.test.ts',
                'packages/beta/src/b5.test.ts',
              ],
            },
          },
        }),
      );
      const threeShardCalls = [];
      for (const [idx, shardSpec] of [
        [1, '--shard=1/3'],
        [2, '--shard=2/3'],
        [3, '--shard=3/3'],
      ]) {
        const res = runLane(
          `three-shard-${idx}`,
          {
            GITHUB_EVENT_NAME: 'pull_request',
            QWEN_CI_AFFECTED_WORKSPACES: 'packages/alpha,packages/beta',
            QWEN_CI_AFFECTED_TESTS_FILE: threeShardFile,
            QWEN_CI_UNIT_TEST_ONLY: '1',
          },
          shardSpec,
        );
        assert.equal(res.status, 0, res.stderr + res.stdout);
        if (idx === 3) {
          assert.match(
            res.stdout,
            /\[affected-tests\] packages\/alpha: 0 of 2 selected test file\(s\) assigned to shard 3\/3/,
          );
        }
        threeShardCalls.push(...res.calls);
      }
      assert.deepEqual(threeShardCalls.sort(), [
        'npm run test:ci --workspace=packages/alpha -- src/a1.test.ts --passWithNoTests --retry=2',
        'npm run test:ci --workspace=packages/alpha -- src/a2.test.ts --passWithNoTests --retry=2',
        'npm run test:ci --workspace=packages/beta -- src/b1.test.ts src/b4.test.ts --passWithNoTests --retry=2',
        'npm run test:ci --workspace=packages/beta -- src/b2.test.ts src/b5.test.ts --passWithNoTests --retry=2',
        'npm run test:ci --workspace=packages/beta -- src/b3.test.ts --passWithNoTests --retry=2',
      ]);

      // 6. Malformed affected-tests JSON fails closed to full workspace suite.
      const badAffected = join(dir, 'bad-affected.json');
      writeFileSync(badAffected, 'not-json');
      const fallback = runLane('bad-affected', {
        GITHUB_EVENT_NAME: 'pull_request',
        QWEN_CI_WORKSPACE: 'packages/alpha',
        QWEN_CI_AFFECTED_TESTS_FILE: badAffected,
      });
      assert.equal(fallback.status, 0, fallback.stdout + fallback.stderr);
      assert.deepEqual(fallback.calls, [
        'npm run test:ci --workspace=packages/alpha -- --shard=1/2 --passWithNoTests --retry=2',
      ]);

      // Verify runtime context sanity (helper imports work dep-free).
      assert.equal(
        typeof defaultRuntimeContext({ QWEN_CI_COVERAGE: '' }).coverage,
        'boolean',
      );
      assert.equal(typeof computeWorkspaceTestSignatures, 'function');
      assert.equal(typeof recordPassedWorkspaces, 'function');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('ci.yml enforces Wave 2 wiring and security boundaries', () => {
  const ci = readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
  assert.ok(ci.includes("WEB_SHELL_E2E_USE_PREVIEW: '1'"));
  assert.ok(ci.includes("QWEN_CI_USE_BUILT_CORE: '1'"));
  assert.ok(ci.includes("- name: 'Restore workspace test cache'"));
  assert.ok(ci.includes("- name: 'Record workspace test cache'"));
  assert.ok(ci.includes("- name: 'Save workspace test cache'"));
  assert.ok(ci.includes("- name: 'Select affected unit tests'"));
  // Both compare jq guards must allow behind-base PRs (diverged 3-dot compare
  // where base_commit.sha != merge_base_commit.sha) by validating
  // merge_base_commit.sha as a 40-hex SHA instead of requiring
  // base_commit.sha == merge_base_commit.sha. In Select affected unit tests,
  // defense-in-depth rejects empty/malformed compare responses via error(...)
  // before invoking select-affected-tests.mjs (which also fails closed on []).
  const classifyIdx = ci.indexOf(
    "- name: 'Classify CI profile from trusted base'",
  );
  const classifyBlock = ci.slice(
    classifyIdx,
    ci.indexOf('  test_build:', classifyIdx + 1),
  );
  const classifyJqMatch =
    /compare\/\$SCOPE_BASE\.\.\.\$SCOPE_HEAD" --jq '([^']+)'/.exec(
      classifyBlock,
    );
  assert.ok(classifyJqMatch, 'classify_pr compare --jq expression missing');
  const classifyJq = classifyJqMatch[1];
  assert.ok(!classifyJq.includes('base_commit.sha == .merge_base_commit.sha'));
  assert.ok(classifyJq.includes('else [] end'));

  const selectIdx = ci.indexOf("- name: 'Select affected unit tests'");
  const selectBlock = ci.slice(selectIdx, ci.indexOf('- name:', selectIdx + 1));
  const selectJqMatch =
    /compare\/\$\{SCOPE_BASE\}\.\.\.\$\{SCOPE_HEAD\}" --jq '([^']+)'/.exec(
      selectBlock,
    );
  assert.ok(
    selectJqMatch,
    'Select affected unit tests compare --jq expression missing',
  );
  const selectJq = selectJqMatch[1];
  assert.ok(!selectJq.includes('base_commit.sha == .merge_base_commit.sha'));
  assert.ok(selectJq.includes('else error('));
  assert.ok(!selectJq.includes('else [] end'));

  // Exercise both live jq filters when jq is installed on the host.
  const jqCheck = spawnSync('jq', ['--version'], { encoding: 'utf8' });
  if (jqCheck.status === 0) {
    const runJq = (expr, payload) =>
      spawnSync('jq', ['-c', expr], {
        input: JSON.stringify(payload),
        encoding: 'utf8',
      });
    const shaA = 'a'.repeat(40);
    const shaB = 'b'.repeat(40);
    const files = [{ status: 'modified', filename: 'packages/cli/src/a.ts' }];

    // Up-to-date (ahead) and behind-base (diverged) PRs both preserve .files.
    for (const payload of [
      {
        status: 'ahead',
        base_commit: { sha: shaA },
        merge_base_commit: { sha: shaA },
        files,
      },
      {
        status: 'diverged',
        base_commit: { sha: shaA },
        merge_base_commit: { sha: shaB },
        files,
      },
    ]) {
      const c = runJq(classifyJq, payload);
      assert.equal(c.status, 0, c.stderr);
      assert.deepEqual(JSON.parse(c.stdout), files);

      const s = runJq(selectJq, payload);
      assert.equal(s.status, 0, s.stderr);
      assert.deepEqual(JSON.parse(s.stdout), files);
    }

    // Invalid merge-base, empty files, or malformed payloads fail closed.
    for (const bad of [
      {
        base_commit: { sha: shaA },
        merge_base_commit: { sha: 'not-a-sha' },
        files,
      },
      {
        base_commit: { sha: shaA },
        merge_base_commit: null,
        files,
      },
      {
        base_commit: { sha: shaA },
        merge_base_commit: 'oops',
        files,
      },
      {
        base_commit: { sha: shaA },
        merge_base_commit: { sha: shaB },
        files: [],
      },
      {
        base_commit: { sha: shaA },
        merge_base_commit: { sha: shaB },
        files: null,
      },
    ]) {
      const c = runJq(classifyJq, bad);
      assert.equal(c.status, 0, c.stderr);
      assert.deepEqual(JSON.parse(c.stdout), []);

      const s = runJq(selectJq, bad);
      assert.notEqual(
        s.status,
        0,
        `selectJq should fail closed on ${JSON.stringify(bad)}`,
      );
    }
  }
  // Restore & save workspace test cache must use a workspace-relative path
  // (so actions/cache v4 hashes identically across runner slots) and a v2
  // cross-arch key (omitting runner.arch so X64 main warms ARM64 fork PRs).
  const restoreIdx = ci.indexOf("- name: 'Restore workspace test cache'");
  const restoreBlock = ci.slice(
    restoreIdx,
    ci.indexOf('- name:', restoreIdx + 1),
  );
  assert.ok(restoreBlock.includes("path: '.qwen-unit-test-cache/passed.json'"));
  assert.ok(
    restoreBlock.includes(
      "key: 'qwen-unit-test-cache-v2-${{ runner.os }}-shard-",
    ),
  );
  assert.ok(!restoreBlock.includes('runner.temp'));
  assert.ok(!restoreBlock.includes('runner.arch'));
  // Record workspace test cache must pass UNIT_TEST_SHARD and write to the
  // workspace-relative cache path.
  const recordIdx = ci.indexOf("- name: 'Record workspace test cache'");
  const recordBlock = ci.slice(recordIdx, ci.indexOf('- name:', recordIdx + 1));
  assert.ok(recordBlock.includes("UNIT_TEST_SHARD: '${{ matrix.shard }}/3'"));
  assert.ok(recordBlock.includes('.qwen-unit-test-cache/passed.json'));
  assert.ok(!recordBlock.includes('RUNNER_TEMP'));
  // Save workspace test cache must be restricted to push on refs/heads/main.
  const saveIdx = ci.indexOf("- name: 'Save workspace test cache'");
  const saveBlock = ci.slice(saveIdx, saveIdx + 500);
  assert.ok(
    saveBlock.includes(
      "github.event_name == 'push' && github.ref == 'refs/heads/main'",
    ),
  );
  assert.ok(saveBlock.includes("path: '.qwen-unit-test-cache/passed.json'"));
  assert.ok(
    saveBlock.includes(
      "key: 'qwen-unit-test-cache-v2-${{ runner.os }}-shard-${{ matrix.shard }}-of-3-",
    ),
  );
  assert.ok(
    restoreBlock.includes(
      "key: 'qwen-unit-test-cache-v2-${{ runner.os }}-shard-${{ matrix.shard }}-of-3-",
    ),
  );
  assert.ok(
    restoreBlock.includes(
      "restore-keys: 'qwen-unit-test-cache-v2-${{ runner.os }}-shard-${{ matrix.shard }}-of-3-'",
    ),
  );
  assert.ok(!saveBlock.includes('runner.temp'));
  assert.ok(!saveBlock.includes('runner.arch'));
  for (const list of ['HELPER_TESTS_DEP_FREE', 'HELPER_TESTS']) {
    const match = new RegExp(`^ {2}${list}:\\s+'([^']+)'`, 'm').exec(ci);
    assert.ok(match, `${list} missing`);
    assert.ok(
      match[1].includes('.github/scripts/ci/run-unit-test-lanes.test.mjs'),
      `run-unit-test-lanes.test.mjs missing from ${list}`,
    );
  }
});
