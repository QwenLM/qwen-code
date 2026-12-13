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
      const expected =
        'npm run test:ci --workspace=packages/channels/aone -- --shard=1/2 --passWithNoTests --retry=2 heap=--max-old-space-size=3072';
      try {
        const pass = run('pass');
        expect(pass.status, pass.stderr).toBe(0);
        expect(pass.calls).toEqual([expected]);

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
          'npm run test:ci --workspace=@qwen-code/channel-aone -- --shard=1/2 --passWithNoTests --retry=2 heap=--max-old-space-size=3072',
        ]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
