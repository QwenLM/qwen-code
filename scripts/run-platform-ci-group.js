/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// The suites too long to share a job on the hosted macOS and Windows runners,
// by directory under packages/.
const SHARDED = {
  cli: '@qwen-code/qwen-code',
  core: '@qwen-code/qwen-code-core',
  serve: '@qwen-code/serve',
  'web-shell': '@qwen-code/web-shell',
};

export function runPlatformGroup(group, shard, spawn = spawnSync) {
  const options = {
    stdio: 'inherit',
    // npm is npm.cmd on Windows, which cannot be started without a shell.
    shell: process.platform === 'win32',
    env:
      group === 'scripts'
        ? process.env
        : { ...process.env, NODE_OPTIONS: '--max-old-space-size=3072' },
  };
  const run = (args) => spawn('npm', args, options).status ?? 1;

  if (Object.hasOwn(SHARDED, group)) {
    return run([
      'run',
      // The CLI's test:ci is its `test` plus --bail=1. These lanes are the only
      // report on their platforms, so one failure must not hide the rest.
      group === 'cli' ? 'test' : 'test:ci',
      `--workspace=packages/${group}`,
      '--',
      `--shard=${shard}`,
    ]);
  }
  if (group === 'scripts') {
    const standalone = run(['run', 'test:standalone:runtimes:ci']);
    const scripts = run(['run', 'test:scripts:unit']);
    return standalone || scripts;
  }
  if (group !== 'rest') {
    throw new Error(`Unknown platform test group: ${group}`);
  }

  const metadata = spawn(
    'npm',
    ['pkg', 'get', 'scripts.test:ci', '--workspaces', '--json'],
    { encoding: 'utf8', shell: options.shell },
  );
  if (metadata.status !== 0) return metadata.status ?? 1;
  const sharded = Object.values(SHARDED);
  const workspaces = Object.entries(JSON.parse(metadata.stdout))
    .filter(
      ([name, script]) => typeof script === 'string' && !sharded.includes(name),
    )
    .map(([name]) => `--workspace=${name}`);
  if (workspaces.length === 0) {
    throw new Error('No remaining workspace test suites were discovered');
  }
  return run(['run', 'test:ci', ...workspaces]);
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exitCode = runPlatformGroup(process.argv[2], process.argv[3]);
}
