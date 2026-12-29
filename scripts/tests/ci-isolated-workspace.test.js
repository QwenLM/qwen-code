/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  hostileLaneEnvPatch,
  withLaneEnvPollution,
} from './lane-env-test-helper.mjs';
import { isolatedWorkspace } from '../../.github/scripts/ci/isolated-workspace.mjs';

const repoRoot = join(import.meta.dirname, '..', '..');
const classifierScript = join(
  repoRoot,
  '.github',
  'scripts',
  'ci',
  'isolated-workspace.mjs',
);

describe('standalone workspace CI', () => {
  const aone = 'packages/channels/aone';
  const changed = (filename) => ({ status: 'modified', filename });
  const file = changed(aone + '/src/index.ts');
  const select = (files) => isolatedWorkspace(files, repoRoot);

  it('restricts both sides of a change to one audited leaf', () => {
    expect(select([file])).toBe(aone);
    expect(select([changed('packages/channels/msteams/src/t.ts')])).toBe(
      'packages/channels/msteams',
    );
    const companion = 'packages/vscode-ide-companion';
    expect(
      select([
        changed(companion + '/src/extension.ts'),
        changed(companion + '/src/extension.test.ts'),
      ]),
    ).toBe(companion);
    expect(select([changed(companion + '/esbuild.js')])).toBe('');
    const chrome = 'packages/chrome-extension';
    const worker = changed(chrome + '/src/background/service-worker.ts');
    expect(select([worker])).toBe(chrome);
    expect(select([worker, changed(chrome + '/public/manifest.json')])).toBe(
      '',
    );
    for (const other of [
      'packages/core/src/a.ts',
      'packages/channels/msteams/src/t.ts',
      aone + '/package.json',
      'pnpm-lock.yaml',
    ]) {
      expect(select([file, changed(other)])).toBe('');
      expect(
        select([{ ...file, status: 'renamed', previous_filename: other }]),
      ).toBe('');
    }
    expect(
      select([changed('integrations/external-context/src/bundled-mem0.ts')]),
    ).toBe('');
    expect(
      select([changed('packages/node-repl/src/desktop-relay/index.ts')]),
    ).toBe('');
    expect(select(Array(300).fill(file))).toBe('');
    expect(select([])).toBe('');
  });

  it('selects packages/web-shell for audited client changes and allows inert docs alongside scoped workspaces', () => {
    const webShell = 'packages/web-shell';
    const app = changed(webShell + '/client/App.tsx');
    const designDoc = changed('docs/design/2026-12-14-web-shell-ux.md');
    const designDocZh = changed('docs/design/2026-12-14-web-shell-ux.zh-CN.md');
    const readme = changed(webShell + '/README.md');
    const e2eSpec = changed(webShell + '/client/e2e/composer.spec.ts');

    expect(select([app])).toBe(webShell);
    expect(select([app, designDoc, designDocZh])).toBe(webShell);
    // #22377: test-free Markdown outside docs/ is inert alongside workspace code.
    expect(select([app, readme])).toBe(webShell);
    // Mixing client code + E2E spec keeps web-shell isolation; pure E2E skips
    // isolatedWorkspace so pr-test-scope.mjs can skip unit tests + no-AK.
    expect(select([app, e2eSpec])).toBe(webShell);
    expect(select([e2eSpec])).toBe('');
    expect(select([file, designDoc])).toBe(aone);
    expect(select([designDoc])).toBe('');

    for (const disqualifying of [
      'docs/users/configuration/settings.md',
      webShell + '/client/styles/globals.css',
      webShell + '/client/pwa-registration.ts',
      webShell + '/client/sw.js',
      webShell + '/vite.lib.config.ts',
      webShell + '/package.json',
      'packages/core/src/a.ts',
    ]) {
      expect(select([app, changed(disqualifying)]), disqualifying).toBe('');
      expect(
        select([
          { ...app, status: 'renamed', previous_filename: disqualifying },
        ]),
        `rename from ${disqualifying}`,
      ).toBe('');
    }
    expect(
      select([
        {
          status: 'renamed',
          filename: webShell + '/client/App.tsx',
          previous_filename: 'docs/design/note.md',
        },
      ]),
    ).toBe('');
  });

  it('fails closed for packages/web-shell if an unaudited manifest consumer appears', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ci-web-shell-graph-'));
    try {
      for (const pkg of [
        'packages/web-shell',
        'packages/web-templates',
        'packages/vscode-ide-companion',
        'packages/cli',
        'packages/extra',
      ]) {
        mkdirSync(join(dir, pkg), { recursive: true });
      }
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({
          workspaces: [
            'packages/web-shell',
            'packages/web-templates',
            'packages/vscode-ide-companion',
            'packages/cli',
            'packages/extra',
          ],
          dependencies: { '@qwen-code/web-shell': 'file:packages/web-shell' },
        }),
      );
      writeFileSync(
        join(dir, 'packages/web-shell/package.json'),
        JSON.stringify({
          name: '@qwen-code/web-shell',
          scripts: { build: 'vite build', 'test:ci': 'vitest run' },
        }),
      );
      writeFileSync(
        join(dir, 'packages/web-templates/package.json'),
        JSON.stringify({
          name: '@qwen-code/web-templates',
          dependencies: { '@qwen-code/web-shell': 'file:../web-shell' },
        }),
      );
      writeFileSync(
        join(dir, 'packages/vscode-ide-companion/package.json'),
        JSON.stringify({
          name: 'qwen-code-vscode-ide-companion',
          dependencies: { '@qwen-code/web-shell': '*' },
          scripts: { 'test:ci': 'vitest run' },
        }),
      );
      writeFileSync(
        join(dir, 'packages/cli/package.json'),
        JSON.stringify({
          name: '@qwen-code/qwen-code',
          dependencies: { '@qwen-code/web-templates': 'file:../web-templates' },
        }),
      );
      const extra = join(dir, 'packages/extra/package.json');
      writeFileSync(extra, JSON.stringify({ name: '@qwen-code/extra' }));

      const wsFile = changed('packages/web-shell/client/App.tsx');
      expect(isolatedWorkspace([wsFile], dir)).toBe('packages/web-shell');

      for (const unexpectedDep of [
        '@qwen-code/web-shell',
        '@qwen-code/web-templates',
        'qwen-code-vscode-ide-companion',
      ]) {
        writeFileSync(
          extra,
          JSON.stringify({
            name: '@qwen-code/extra',
            dependencies: { [unexpectedDep]: '*' },
          }),
        );
        expect(isolatedWorkspace([wsFile], dir), unexpectedDep).toBe('');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stops targeting a package once another workspace consumes it or drops it from workspaces', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ci-graph-'));
    try {
      mkdirSync(join(dir, aone), { recursive: true });
      mkdirSync(join(dir, 'consumer'));
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({ workspaces: [aone, 'consumer'] }),
      );
      writeFileSync(
        join(dir, aone, 'package.json'),
        JSON.stringify({
          name: 'leaf',
          scripts: { build: 'tsc', 'test:ci': 'vitest run' },
        }),
      );
      const consumer = join(dir, 'consumer/package.json');
      writeFileSync(consumer, '{}');
      expect(isolatedWorkspace([file], dir)).toBe(aone);
      writeFileSync(
        consumer,
        JSON.stringify({ devDependencies: { leaf: 'workspace:*' } }),
      );
      expect(isolatedWorkspace([file], dir)).toBe('');
      // A leaf missing from the root workspaces list must fall back to full CI
      // even when its manifest still exists on disk and has no consumer.
      writeFileSync(consumer, '{}');
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({ workspaces: ['consumer'] }),
      );
      expect(isolatedWorkspace([file], dir)).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prints the selected workspace when invoked directly or through a symlinked path', () => {
    const input = JSON.stringify([file]);
    expect(
      execFileSync(process.execPath, [classifierScript], {
        input,
        encoding: 'utf8',
      }).trim(),
    ).toBe(aone);
    if (process.platform === 'win32') return;
    const dir = mkdtempSync(join(tmpdir(), 'ci-isolated-link-'));
    try {
      const link = join(dir, 'trusted-ci-classifier');
      symlinkSync(repoRoot, link, 'dir');
      expect(
        execFileSync(
          process.execPath,
          [join(link, '.github', 'scripts', 'ci', 'isolated-workspace.mjs')],
          { input, encoding: 'utf8' },
        ).trim(),
      ).toBe(aone);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'runs only the selected workspace in run-unit-test-lanes.sh with failure and RPC retry handling',
    () => {
      const lanes = join(
        repoRoot,
        '.github',
        'scripts',
        'ci',
        'run-unit-test-lanes.sh',
      );
      const dir = mkdtempSync(join(tmpdir(), 'ci-isolated-lane-'));
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      writeFileSync(
        join(bin, 'npm'),
        [
          '#!/bin/sh',
          'if [ "$1 $2" = "pkg get" ]; then echo "unexpected side-lane discovery" >&2; exit 99; fi',
          'printf "npm %s heap=%s\\n" "$*" "$NODE_OPTIONS" >> "$STUB_CALLS"',
          'if [ -n "$STUB_FAIL" ]; then exit "$STUB_FAIL"; fi',
          'if [ -n "$STUB_RPC" ] && [ ! -f "$STUB_RPC_SEEN" ]; then',
          '  : > "$STUB_RPC_SEEN"',
          '  printf "%s\\n" "$STUB_RPC"',
          '  exit 1',
          'fi',
        ].join('\n'),
      );
      chmodSync(join(bin, 'npm'), 0o755);
      const run = (name, extraEnv = {}) => {
        const calls = join(dir, `${name}.calls`);
        const res = spawnSync(
          'bash',
          [lanes, '--shard=1/2', '--passWithNoTests', '--retry=2'],
          {
            cwd: repoRoot,
            encoding: 'utf8',
            env: {
              ...process.env,
              PATH: `${bin}:${process.env.PATH}`,
              TMPDIR: dir,
              NODE_OPTIONS: '',
              QWEN_CI_WORKSPACE: aone,
              QWEN_CI_AFFECTED_WORKSPACES: '',
              QWEN_CI_EXTRA_TESTS: '',
              QWEN_CI_UNIT_TEST_ONLY: '',
              QWEN_CI_SKIP_UNIT_TESTS: '',
              QWEN_CI_SKIP_WORKFLOW_TESTS: '',
              QWEN_CI_TEST_CACHE_FILE: '',
              QWEN_CI_AFFECTED_TESTS_FILE: '',
              GITHUB_EVENT_NAME: '',
              QWEN_CI_SKIP_STANDALONE_RUNTIMES: '',
              QWEN_CI_RPC_RETRY: '',
              SIDE_LANE_LOG: join(dir, 'missing-dir', 'side.log'),
              GITHUB_STEP_SUMMARY: '',
              STUB_CALLS: calls,
              STUB_FAIL: '',
              STUB_RPC: '',
              STUB_RPC_SEEN: join(dir, `${name}.seen`),
              ...extraEnv,
            },
          },
        );
        return {
          status: res.status,
          stdout: res.stdout,
          stderr: res.stderr,
          calls: existsSync(calls)
            ? readFileSync(calls, 'utf8').trim().split('\n')
            : [],
        };
      };
      const ehpaDisable = '--disable-warning=UNDICI-EHPA';
      const expected = `npm run test:ci --workspace=packages/channels/aone -- --shard=1/2 --passWithNoTests --retry=2 heap=--max-old-space-size=3072 ${ehpaDisable}`;
      try {
        const pass = run('pass');
        expect(pass.status, pass.stderr).toBe(0);
        expect(pass.calls).toEqual([expected]);
        const hostile = withLaneEnvPollution(hostileLaneEnvPatch(), () =>
          run('ambient-hostile'),
        );
        expect(hostile.status, hostile.stderr).toBe(0);
        expect(hostile.calls).toEqual(pass.calls);

        const inherited = run('inherited', {
          NODE_OPTIONS: `--trace-deprecation ${ehpaDisable}`,
        });
        expect(inherited.status, inherited.stderr).toBe(0);
        expect(inherited.calls).toEqual([
          `npm run test:ci --workspace=packages/channels/aone -- --shard=1/2 --passWithNoTests --retry=2 heap=--trace-deprecation --max-old-space-size=3072 ${ehpaDisable}`,
        ]);

        const appended = run('appended', {
          NODE_OPTIONS: '--trace-deprecation',
        });
        expect(appended.status, appended.stderr).toBe(0);
        expect(appended.calls).toEqual([
          `npm run test:ci --workspace=packages/channels/aone -- --shard=1/2 --passWithNoTests --retry=2 heap=--trace-deprecation --max-old-space-size=3072 ${ehpaDisable}`,
        ]);

        const filtered = run('filtered', {
          NODE_OPTIONS:
            '--require /nonexistent-stamp.cjs --require=/also.cjs --import=/nonexistent.mjs --max-old-space-size=8192 --trace-deprecation',
        });
        expect(filtered.status, filtered.stderr).toBe(0);
        expect(filtered.calls).toEqual([
          `npm run test:ci --workspace=packages/channels/aone -- --shard=1/2 --passWithNoTests --retry=2 heap=--trace-deprecation --max-old-space-size=3072 ${ehpaDisable}`,
        ]);
        expect(filtered.calls.join('\n')).not.toContain('--require');
        expect(filtered.calls.join('\n')).not.toContain('8192');

        const fail = run('fail', { STUB_FAIL: '17' });
        expect(fail.status).toBe(17);
        expect(fail.calls).toEqual([expected]);

        const rpcReport = [
          '> @qwen-code/channel-aone@0.29.10 test:ci',
          '⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯',
          'Error: [vitest-worker]: Timeout calling "onTaskUpdate"',
          ' Tests  25 passed (25)',
          ' Errors  1 error',
          'npm error code 1',
          'npm error workspace @qwen-code/channel-aone@0.29.10',
        ].join('\n');
        const retried = run('rpc', { STUB_RPC: rpcReport });
        expect(retried.status, retried.stdout + retried.stderr).toBe(0);
        expect(retried.calls).toEqual([
          expected,
          `npm run test:ci --workspace=@qwen-code/channel-aone -- --shard=1/2 --passWithNoTests --retry=2 heap=--max-old-space-size=3072 ${ehpaDisable}`,
        ]);

        const webShell = run('web-shell', {
          QWEN_CI_WORKSPACE: 'packages/web-shell',
        });
        expect(webShell.status, webShell.stderr).toBe(0);
        expect(webShell.calls).toEqual([
          `npm run test:ci --workspace=packages/web-shell --workspace=packages/vscode-ide-companion -- --shard=1/2 --passWithNoTests --retry=2 heap=--max-old-space-size=3072 ${ehpaDisable}`,
          `npm run test:ci --workspace=packages/cli -- src/commands/review/lib/manifest-repository-context.committed.test.ts --shard=1/2 --passWithNoTests --retry=2 heap=--max-old-space-size=3072 ${ehpaDisable}`,
          `npm run test:ci --workspace=packages/serve -- src/support/commands/channel/session-scope-parity.test.ts src/support/ui/utils/export/formatters/html.test.ts src/routes/autofix-pr-watches.test.ts src/routes/weixin-auth.test.ts src/routes/workspace-settings-i18n.test.ts src/routes/workspace-settings.test.ts --shard=1/2 --passWithNoTests --retry=2 heap=--max-old-space-size=3072 ${ehpaDisable}`,
          `npm run test:ci --workspace=packages/core -- src/managed-runtime/managed-event-envelope.test.ts --shard=1/2 --passWithNoTests --retry=2 heap=--max-old-space-size=3072 ${ehpaDisable}`,
          `npm run test:scripts:unit -- scripts/tests/export-transcript-document-template.test.js scripts/tests/transcript-css-entry-filter.test.js scripts/tests/export-html-import-meta-guard.test.js scripts/tests/usage-trend-retention-parity.test.ts scripts/tests/web-terminal-build.test.ts scripts/tests/web-shell-publish-artifacts.test.js --shard=1/2 --passWithNoTests --retry=2 heap=${ehpaDisable}`,
        ]);

        const webShellFail = run('web-shell-fail', {
          QWEN_CI_WORKSPACE: 'packages/web-shell',
          STUB_FAIL: '23',
        });
        expect(webShellFail.status).toBe(23);
        expect(webShellFail.calls).toHaveLength(5);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform === 'linux')(
    'routes QWEN_CI_AFFECTED_WORKSPACES across main and side lanes with filtering and failure propagation',
    () => {
      const lanes = join(
        repoRoot,
        '.github',
        'scripts',
        'ci',
        'run-unit-test-lanes.sh',
      );
      const dir = mkdtempSync(join(tmpdir(), 'ci-affected-lanes-'));
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      writeFileSync(
        join(bin, 'npm'),
        [
          '#!/bin/sh',
          'if [ "$1 $2" = "pkg get" ]; then echo "unexpected full-discovery call" >&2; exit 99; fi',
          'printf "npm %s workers=%s/%s\\n" "$*" "$VITEST_MAX_FORKS" "$VITEST_MAX_THREADS" >> "$STUB_CALLS"',
          'if [ -n "$STUB_FAIL_MATCH" ] && printf "%s" "$*" | grep -qF -- "$STUB_FAIL_MATCH"; then exit "${STUB_FAIL_CODE:-9}"; fi',
        ].join('\n'),
      );
      chmodSync(join(bin, 'npm'), 0o755);

      const run = (name, extraEnv = {}) => {
        const calls = join(dir, `${name}.calls`);
        const res = spawnSync(
          'bash',
          [lanes, '--shard=1/2', '--passWithNoTests'],
          {
            cwd: repoRoot,
            encoding: 'utf8',
            env: {
              ...process.env,
              PATH: `${bin}:${process.env.PATH}`,
              TMPDIR: dir,
              NODE_OPTIONS: '',
              VITEST_MAX_FORKS: '4',
              VITEST_MAX_THREADS: '6',
              QWEN_CI_WORKSPACE: '',
              QWEN_CI_AFFECTED_WORKSPACES: '',
              QWEN_CI_EXTRA_TESTS: '',
              QWEN_CI_UNIT_TEST_ONLY: '',
              QWEN_CI_SKIP_UNIT_TESTS: '',
              QWEN_CI_SKIP_WORKFLOW_TESTS: '',
              QWEN_CI_TEST_CACHE_FILE: '',
              QWEN_CI_AFFECTED_TESTS_FILE: '',
              GITHUB_EVENT_NAME: '',
              QWEN_CI_SKIP_STANDALONE_RUNTIMES: '',
              QWEN_CI_RPC_RETRY: '0',
              SIDE_LANE_LOG: '',
              GITHUB_STEP_SUMMARY: '',
              STUB_CALLS: calls,
              STUB_FAIL_MATCH: '',
              STUB_FAIL_CODE: '',
              ...extraEnv,
            },
          },
        );
        return {
          status: res.status,
          stdout: res.stdout,
          stderr: res.stderr,
          calls: existsSync(calls)
            ? readFileSync(calls, 'utf8').trim().split('\n')
            : [],
        };
      };

      try {
        // Multi-workspace closure splits serve (main) vs cli+companion (side),
        // runs standalone runtimes, and filters scripts/tests when requested.
        const split = run('split', {
          QWEN_CI_AFFECTED_WORKSPACES:
            'packages/serve,packages/cli,packages/vscode-ide-companion',
          QWEN_CI_SKIP_WORKFLOW_TESTS: '1',
        });
        expect(split.status, split.stdout + split.stderr).toBe(0);
        expect(split.calls).toContain(
          'npm run test:ci --workspace=packages/serve -- --shard=1/2 --passWithNoTests workers=4/6',
        );
        expect(split.calls).toContain(
          'npm run test:ci --workspace=packages/cli --workspace=packages/vscode-ide-companion -- --shard=1/2 --passWithNoTests workers=2/3',
        );
        expect(
          split.calls.some((line) =>
            line.startsWith('npm run test:standalone:runtimes:ci '),
          ),
        ).toBe(true);
        const scriptsCall = split.calls.find((line) =>
          line.startsWith('npm run test:scripts:unit -- '),
        );
        expect(scriptsCall).toBeDefined();
        expect(scriptsCall).toContain(
          'scripts/tests/acp-serve-boundary-guard.test.js',
        );
        expect(scriptsCall).not.toContain('qwen-triage-workflow.test.js');

        const affectedOpts = {
          QWEN_CI_AFFECTED_WORKSPACES:
            'packages/serve,packages/cli,packages/vscode-ide-companion',
        };
        const baseAffected = run('base-affected', affectedOpts);
        const hostileAffected = withLaneEnvPollution(
          hostileLaneEnvPatch(),
          () => run('hostile-affected', affectedOpts),
        );
        expect(baseAffected.status, baseAffected.stderr).toBe(0);
        expect(hostileAffected.status, hostileAffected.stderr).toBe(0);
        expect([...hostileAffected.calls].sort()).toEqual(
          [...baseAffected.calls].sort(),
        );

        // Leaf-only closure promotes the first workspace to main and skips standalone.
        const leaf = run('leaf', {
          QWEN_CI_AFFECTED_WORKSPACES: 'packages/channels/gitlab',
          QWEN_CI_SKIP_WORKFLOW_TESTS: '1',
        });
        expect(leaf.status, leaf.stdout + leaf.stderr).toBe(0);
        expect(leaf.calls).toContain(
          'npm run test:ci --workspace=packages/channels/gitlab -- --shard=1/2 --passWithNoTests workers=4/6',
        );
        expect(
          leaf.calls.some((line) =>
            line.includes('test:standalone:runtimes:ci'),
          ),
        ).toBe(false);

        // Pure unit-test-only closure skips standalone runtimes and scripts/tests.
        const unitOnly = run('unit-only', {
          QWEN_CI_AFFECTED_WORKSPACES: 'packages/cli',
          QWEN_CI_UNIT_TEST_ONLY: '1',
        });
        expect(unitOnly.status, unitOnly.stdout + unitOnly.stderr).toBe(0);
        expect(unitOnly.calls).toEqual([
          'npm run test:ci --workspace=packages/cli -- --shard=1/2 --passWithNoTests workers=4/6',
        ]);

        // Targeted cross-package extra tests run in the side lane beside affected workspaces.
        const withExtra = run('with-extra', {
          QWEN_CI_AFFECTED_WORKSPACES: 'packages/acp-bridge,packages/web-shell',
          QWEN_CI_EXTRA_TESTS:
            'packages/core:src/managed-runtime/managed-event-envelope.test.ts',
          QWEN_CI_UNIT_TEST_ONLY: '1',
        });
        expect(withExtra.status, withExtra.stdout + withExtra.stderr).toBe(0);
        expect(withExtra.calls).toContain(
          'npm run test:ci --workspace=packages/core -- src/managed-runtime/managed-event-envelope.test.ts --shard=1/2 --passWithNoTests workers=2/3',
        );

        // Malformed QWEN_CI_EXTRA_TESTS fails closed instead of silently skipping.
        const badExtra = run('bad-extra', {
          QWEN_CI_AFFECTED_WORKSPACES: 'packages/acp-bridge',
          QWEN_CI_EXTRA_TESTS: 'packages/core-missing-colon',
          QWEN_CI_UNIT_TEST_ONLY: '1',
        });
        expect(badExtra.status).toBe(1);

        // QWEN_CI_SKIP_UNIT_TESTS skips all workspace unit suites while honoring extra_tests.
        const skipUnit = run('skip-unit', {
          QWEN_CI_SKIP_UNIT_TESTS: '1',
          QWEN_CI_SKIP_WORKFLOW_TESTS: '1',
          QWEN_CI_EXTRA_TESTS:
            'packages/web-shell:client/mockDaemon-fixture.test.ts',
        });
        expect(skipUnit.status, skipUnit.stdout + skipUnit.stderr).toBe(0);
        expect(skipUnit.calls).toEqual([
          'npm run test:ci --workspace=packages/web-shell -- client/mockDaemon-fixture.test.ts --shard=1/2 --passWithNoTests workers=2/3',
        ]);

        // QWEN_CI_SKIP_UNIT_TESTS with no extra tests and skipped workflow tests runs zero suites.
        const skipAll = run('skip-all', {
          QWEN_CI_SKIP_UNIT_TESTS: '1',
          QWEN_CI_SKIP_WORKFLOW_TESTS: '1',
        });
        expect(skipAll.status, skipAll.stdout + skipAll.stderr).toBe(0);
        expect(skipAll.calls).toEqual([]);

        // Side-lane failure propagates even when the main lane passes.
        const sideFail = run('side-fail', {
          QWEN_CI_AFFECTED_WORKSPACES: 'packages/serve,packages/cli',
          QWEN_CI_UNIT_TEST_ONLY: '1',
          STUB_FAIL_MATCH: '--workspace=packages/cli',
          STUB_FAIL_CODE: '13',
        });
        expect(sideFail.status).toBe(13);

        // Unwritable SIDE_LANE_LOG fails closed before running any suite.
        const badLog = run('bad-log', {
          QWEN_CI_AFFECTED_WORKSPACES: 'packages/cli',
          SIDE_LANE_LOG: join(dir, 'no-such-dir', 'side.log'),
        });
        expect(badLog.status).toBe(1);
        expect(badLog.calls).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('keeps web-shell smoke, incremental full build, and shard-1 no-AK slice wired in ci.yml', () => {
    const ci = readFileSync(
      join(repoRoot, '.github', 'workflows', 'ci.yml'),
      'utf8',
    );
    expect(ci).toContain(
      'if [[ -n "$workspace" && "$workspace" != "packages/web-shell" ]]; then',
    );
    expect(ci).toContain(
      "QWEN_CI_WORKSPACE: \"${{ needs.classify_pr.outputs.isolated_workspace != 'packages/web-shell' && needs.classify_pr.outputs.isolated_workspace || '' }}\"",
    );
    expect(ci).toContain(
      'if [ "$ISOLATED_WORKSPACE" = \'packages/web-shell\' ] && [ "${{ matrix.shard }}" = 1 ]; then',
    );
    expect(ci).toContain('./chat-transcript-contract.test.ts');
    expect(ci).toContain('./cli/qwen-serve-session-scheduled-tasks.test.ts');
  });
});
