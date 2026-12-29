/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { execSync, spawnSync } from 'node:child_process';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

if (!process.cwd().includes('packages')) {
  console.error('must be invoked from a package directory');
  process.exit(1);
}

const hasBuildInfo =
  existsSync('tsconfig.tsbuildinfo') ||
  existsSync(join(process.cwd(), 'dist', 'tsconfig.tsbuildinfo'));
const incremental =
  process.env.QWEN_INCREMENTAL_BUILD === '1' &&
  hasBuildInfo &&
  existsSync(join(process.cwd(), 'dist', '.last_build'));

const cleanAndBuild = () => {
  // Clean this package's stale outputs first to avoid TS5055 when tsbuildinfo
  // is out of sync with sources (e.g. after a version bump or branch switch)
  // under composite project references. We delete files directly rather than
  // using `tsc --build --clean`, because the latter walks project references
  // and would wipe upstream packages already built by scripts/build.js.
  rmSync('dist', { recursive: true, force: true });
  rmSync('tsconfig.tsbuildinfo', { force: true });
  execSync('tsc --build', { stdio: 'inherit' });
};

if (incremental) {
  const result = spawnSync('tsc', ['--build'], {
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  if (result.error) {
    throw result.error;
  }
  const combined = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  if (result.status === 0) {
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
  } else if (/TS5055|TS6305/u.test(combined)) {
    console.warn(
      'Incremental tsc --build hit stale composite state; retrying clean build.',
    );
    cleanAndBuild();
  } else {
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    process.exit(result.status ?? 1);
  }
} else {
  cleanAndBuild();
}

// copy .{md,json} files
execSync('node ../../scripts/copy_files.js', { stdio: 'inherit' });

// touch dist/.last_build
writeFileSync(join(process.cwd(), 'dist', '.last_build'), '');
process.exit(0);
