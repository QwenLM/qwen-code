/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getTestCiWorkspacePackageJsonPaths } from './workspaces.js';

// The exit code when every suite ran to its end and only tests failed. ci.yml
// tolerates it on Windows. Node uses 1 for its own errors.
export const TESTS_FAILED = 20;

// The suites too long to share a job on the hosted macOS and Windows runners.
const SHARDED = ['cli', 'core', 'serve', 'web-shell'].map(
  (name) => `packages/${name}`,
);

// ci.yml runs these again on Windows, in the pass that can fail the job.
const INSTALLER_TESTS = [
  'scripts/tests/install-script.test.js',
  'scripts/tests/opentui-preview-install.test.js',
];

// Vitest writes the totals only once a run is over, so a crash leaves an empty
// report. A cut-off tail is fine: the writer can leave one after a full run.
function hasResults(report) {
  try {
    return /<testsuites [^>]*\btests="[1-9]/.test(readFileSync(report, 'utf8'));
  } catch {
    return false;
  }
}

export function runPlatformGroup(
  group,
  shard,
  spawn = spawnSync,
  root = process.cwd(),
) {
  const windows = process.platform === 'win32';
  const npm = (args) =>
    spawn('npm', args, {
      stdio: 'inherit',
      // npm is npm.cmd on Windows, which cannot be started without a shell.
      shell: windows,
      env:
        group === 'scripts'
          ? process.env
          : { ...process.env, NODE_OPTIONS: '--max-old-space-size=3072' },
    }).status === 0;
  const runSuites = (dirs, args) => {
    const reports = dirs.map((dir) => join(root, dir, 'junit.xml'));
    for (const report of reports) rmSync(report, { force: true });
    if (npm(args)) return 0;
    const unfinished = dirs.filter((_, index) => !hasResults(reports[index]));
    for (const dir of unfinished) {
      console.error(
        `::error::Test group ${group}: the suite in ${dir} did not run to its end`,
      );
    }
    return unfinished.length > 0 ? 1 : TESTS_FAILED;
  };

  if (SHARDED.includes(`packages/${group}`)) {
    return runSuites(
      [`packages/${group}`],
      [
        'run',
        // The CLI's test:ci is its `test` plus --bail=1. These lanes are the
        // only report on their platforms, so one failure must not hide the rest.
        group === 'cli' ? 'test' : 'test:ci',
        `--workspace=packages/${group}`,
        '--',
        `--shard=${shard}`,
      ],
    );
  }
  if (group === 'scripts') {
    // Not a Vitest suite and without known failures, so any failure counts.
    const standalone = npm(['run', 'test:standalone:runtimes:ci']);
    const scripts = runSuites(
      ['scripts/tests'],
      [
        'run',
        'test:scripts:unit',
        '--',
        '--reporter=default',
        '--reporter=junit',
        '--outputFile.junit=scripts/tests/junit.xml',
        ...(windows ? INSTALLER_TESTS.map((file) => `--exclude=${file}`) : []),
      ],
    );
    return standalone ? scripts : 1;
  }
  if (group !== 'rest') {
    throw new Error(`Unknown platform test group: ${group}`);
  }

  const rest = getTestCiWorkspacePackageJsonPaths(root)
    .map((packageJson) => dirname(packageJson))
    .filter((dir) => !SHARDED.includes(dir));
  if (rest.length === 0) {
    throw new Error('No remaining workspace test suites were discovered');
  }
  return runSuites(rest, [
    'run',
    'test:ci',
    ...rest.map((dir) => `--workspace=${dir}`),
  ]);
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exitCode = runPlatformGroup(process.argv[2], process.argv[3]);
}
