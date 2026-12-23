/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getTestCiWorkspacePackageJsonPaths } from '../workspaces.js';

const workspaceTestScriptPath = resolve(
  '.github/scripts/run-release-workspace-tests.sh',
);

describe('release workspace test group routing', () => {
  it('registers every dedicated release test group package in workspaces with test:ci', () => {
    const workspaceNames = new Set(
      getTestCiWorkspacePackageJsonPaths('.').map(
        (packageJsonPath) =>
          JSON.parse(readFileSync(packageJsonPath, 'utf8')).name,
      ),
    );
    for (const dedicated of [
      '@qwen-code/qwen-code',
      '@qwen-code/serve',
      '@qwen-code/qwen-code-core',
      '@qwen-code/web-shell',
    ]) {
      expect(workspaceNames.has(dedicated), dedicated).toBe(true);
    }
  });

  it.skipIf(process.platform === 'win32')(
    'routes dedicated groups and dynamically discovered other workspaces with fail-closed validation',
    () => {
      for (const [group, shard, expectedWorkspaces, expectedLog] of [
        [
          'cli',
          '1/4',
          ['--workspace=@qwen-code/qwen-code', '--workspace=@qwen-code/serve'],
          'workspace-tests-cli-1-4.log',
        ],
        [
          'core',
          '2/2',
          ['--workspace=@qwen-code/qwen-code-core'],
          'workspace-tests-core-2-2.log',
        ],
        [
          'web-shell',
          '1/2',
          ['--workspace=@qwen-code/web-shell'],
          'workspace-tests-web-shell-1-2.log',
        ],
      ]) {
        const dir = mkdtempSync(join(tmpdir(), 'release-group-'));
        try {
          const stub = join(dir, 'npm');
          writeFileSync(
            stub,
            '#!/bin/sh\nprintf "NODE_OPTIONS=%s\\n" "$NODE_OPTIONS"\nprintf "%s\\0" "$@"\n',
          );
          chmodSync(stub, 0o755);

          const result = spawnSync(
            'bash',
            ['-e', '-o', 'pipefail', workspaceTestScriptPath, group, shard],
            {
              env: {
                ...process.env,
                PATH: `${dir}:${process.env['PATH']}`,
                VITEST_RETRY: '2',
                RUNNER_TEMP: dir,
              },
              encoding: 'utf8',
            },
          );

          expect(result.status, `${group} ${shard}: ${result.stderr}`).toBe(0);
          const [envLine, rest] = result.stdout.split('\n');
          expect(envLine, group).toBe('NODE_OPTIONS=--max-old-space-size=3072');
          const args = rest.split('\0');
          expect(args.pop()).toBe('');
          expect(args, group).toEqual([
            'run',
            'test:ci',
            ...expectedWorkspaces,
            '--',
            '--coverage.enabled=false',
            `--shard=${shard}`,
            '--passWithNoTests',
            '--retry=2',
          ]);
          expect(existsSync(join(dir, expectedLog)), expectedLog).toBe(true);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }

      const otherDir = mkdtempSync(join(tmpdir(), 'release-group-other-'));
      try {
        const stub = join(otherDir, 'npm');
        writeFileSync(
          stub,
          '#!/bin/sh\n' +
            'if [ "$1" = pkg ] && [ "$2" = get ]; then\n' +
            '  printf \'%s\\n\' \'{"@qwen-code/qwen-code":"vitest run","@qwen-code/qwen-code-core":"vitest run","@qwen-code/web-shell":"vitest run","@qwen-code/acp-bridge":"vitest run","@qwen-code/sdk-protocol":{},"@qwen-code/serve":"vitest run"}\'\n' +
            '  exit 0\n' +
            'fi\n' +
            'printf "NODE_OPTIONS=%s\\n" "$NODE_OPTIONS"\n' +
            'printf "%s\\0" "$@"\n',
        );
        chmodSync(stub, 0o755);

        const result = spawnSync(
          'bash',
          ['-e', '-o', 'pipefail', workspaceTestScriptPath, 'other', ''],
          {
            env: {
              ...process.env,
              PATH: `${otherDir}:${process.env['PATH']}`,
              VITEST_RETRY: '2',
              RUNNER_TEMP: otherDir,
            },
            encoding: 'utf8',
          },
        );

        expect(result.status, result.stderr).toBe(0);
        const [envLine, rest] = result.stdout.split('\n');
        expect(envLine).toBe('NODE_OPTIONS=--max-old-space-size=3072');
        const args = rest.split('\0');
        expect(args.pop()).toBe('');
        expect(args).toEqual([
          'run',
          'test:ci',
          '--workspace=@qwen-code/acp-bridge',
          '--',
          '--coverage.enabled=false',
          '--retry=2',
        ]);
        expect(existsSync(join(otherDir, 'workspace-tests-other.log'))).toBe(
          true,
        );
      } finally {
        rmSync(otherDir, { recursive: true, force: true });
      }

      for (const [label, cliArgs, npmPkgOutput, npmPkgExit] of [
        ['unknown group', ['unknown', '1/2'], null, 0],
        ['missing shard on dedicated group', ['cli', ''], null, 0],
        ['out-of-range shard', ['core', '3/2'], null, 0],
        ['zero-based shard', ['web-shell', '0/2'], null, 0],
        ['malformed shard on other', ['other', 'bad'], null, 0],
        [
          'empty remaining workspaces for other',
          ['other', ''],
          '{"@qwen-code/qwen-code":"vitest run","@qwen-code/qwen-code-core":"vitest run","@qwen-code/web-shell":"vitest run"}',
          0,
        ],
        ['npm pkg get failure for other', ['other', ''], '', 1],
      ]) {
        const dir = mkdtempSync(join(tmpdir(), 'release-group-invalid-'));
        try {
          const stub = join(dir, 'npm');
          writeFileSync(
            stub,
            '#!/bin/sh\n' +
              'if [ "$1" = pkg ] && [ "$2" = get ]; then\n' +
              `  printf '%s\\n' '${npmPkgOutput ?? '{}'}'\n` +
              `  exit ${npmPkgExit}\n` +
              'fi\n' +
              'exit 0\n',
          );
          chmodSync(stub, 0o755);

          const result = spawnSync(
            'bash',
            ['-e', '-o', 'pipefail', workspaceTestScriptPath, ...cliArgs],
            {
              env: {
                ...process.env,
                PATH: `${dir}:${process.env['PATH']}`,
                RUNNER_TEMP: dir,
              },
              encoding: 'utf8',
            },
          );
          expect(result.status, label).not.toBe(0);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    },
  );
});
