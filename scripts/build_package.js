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

import { execSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

if (!process.cwd().includes('packages')) {
  console.error('must be invoked from a package directory');
  process.exit(1);
}

const pkgRoot = process.cwd();
const distDir = join(pkgRoot, 'dist');
const lastBuildPath = join(distDir, '.last_build');

function findRepoRoot(startDir) {
  let dir = startDir;
  while (true) {
    if (existsSync(join(dir, 'scripts', 'build_package.js'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

const repoRoot = findRepoRoot(pkgRoot);
const manifestPath = repoRoot
  ? join(
      repoRoot,
      '.qwen',
      'cache',
      'build-package',
      `${relative(repoRoot, pkgRoot).split(sep).join('__')}.json`,
    )
  : undefined;

function resolveBuildInfoPath() {
  const rootInfo = join(pkgRoot, 'tsconfig.tsbuildinfo');
  if (existsSync(rootInfo)) return rootInfo;
  const distInfo = join(distDir, 'tsconfig.tsbuildinfo');
  if (existsSync(distInfo)) return distInfo;
  return undefined;
}

function hasDeletedSourcesInBuildInfo(buildInfoPath) {
  try {
    const parsed = JSON.parse(readFileSync(buildInfoPath, 'utf8'));
    const fileNames = parsed?.fileNames ?? parsed?.program?.fileNames;
    if (!Array.isArray(fileNames) || fileNames.length === 0) return true;
    const infoDir = dirname(buildInfoPath);
    for (const name of fileNames) {
      if (typeof name !== 'string' || name.includes('node_modules')) continue;
      if (
        !name.startsWith('./') &&
        !name.startsWith('../') &&
        !isAbsolute(name)
      ) {
        continue;
      }
      const abs = resolve(infoDir, name);
      const relToPkg = relative(pkgRoot, abs);
      if (
        !relToPkg ||
        relToPkg.startsWith('..') ||
        relToPkg === 'dist' ||
        relToPkg.startsWith(`dist${sep}`)
      ) {
        continue;
      }
      if (!existsSync(abs)) return true;
    }
    return false;
  } catch {
    return true;
  }
}

function listDistFiles(rootDir) {
  const files = [];
  if (!existsSync(rootDir)) return files;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      if (
        entry.name === '.last_build' ||
        entry.name === '.DS_Store' ||
        entry.name.endsWith('.tsbuildinfo')
      ) {
        continue;
      }
      files.push(relative(rootDir, full).split(sep).join('/'));
    }
  };
  walk(rootDir);
  files.sort();
  return files;
}

function computeTsconfigDigest() {
  const hash = createHash('sha256');
  const dirs = [
    [pkgRoot, 'package'],
    ...(repoRoot && repoRoot !== pkgRoot ? [[repoRoot, 'root']] : []),
  ];
  for (const [dir, label] of dirs) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const names = entries
      .filter(
        (entry) => entry.isFile() && /^tsconfig.*\.json$/u.test(entry.name),
      )
      .map((entry) => entry.name)
      .sort();
    for (const name of names) {
      hash.update(`${label}/${name}\0`);
      hash.update(readFileSync(join(dir, name)));
      hash.update('\0');
    }
  }
  return hash.digest('hex');
}

function readLastBuildManifest() {
  if (!manifestPath || !existsSync(manifestPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.version === 2 &&
      typeof parsed.configDigest === 'string' &&
      Array.isArray(parsed.files) &&
      parsed.files.every((file) => typeof file === 'string')
    ) {
      return parsed;
    }
  } catch {
    // Unreadable manifests force a clean rebuild.
  }
  return undefined;
}

function recordedOutputsExist(manifest) {
  return manifest.every((rel) => {
    try {
      return statSync(join(distDir, rel)).isFile();
    } catch {
      return false;
    }
  });
}

const buildInfoPath = resolveBuildInfoPath();
const currentConfigDigest = computeTsconfigDigest();
const previousManifest = readLastBuildManifest();
const incremental =
  process.env.QWEN_INCREMENTAL_BUILD === '1' &&
  Boolean(buildInfoPath) &&
  existsSync(lastBuildPath) &&
  previousManifest !== undefined &&
  previousManifest.configDigest === currentConfigDigest &&
  recordedOutputsExist(previousManifest.files) &&
  !hasDeletedSourcesInBuildInfo(buildInfoPath);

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

function runIncrementalTsc() {
  // Remove the completion marker before emitting so an interrupted or failed
  // incremental build cannot leave a marker that makes the next run trust a
  // partial dist.
  rmSync(lastBuildPath, { force: true });
  return new Promise((resolvePromise) => {
    const child = spawn('tsc', ['--build'], {
      stdio: ['inherit', 'pipe', 'pipe'],
      shell: process.platform === 'win32',
    });
    let sawCompositeError = false;
    let carry = '';
    let settled = false;
    let spawnError;
    let processClosed = false;
    let processStatus = 1;
    let stdoutEnded = false;
    let stderrEnded = false;
    const settle = () => {
      if (settled) return;
      if (spawnError) {
        settled = true;
        resolvePromise({
          status: 1,
          sawCompositeError: false,
          error: spawnError,
        });
        return;
      }
      if (!processClosed || !stdoutEnded || !stderrEnded) return;
      settled = true;
      resolvePromise({ status: processStatus, sawCompositeError });
    };
    const inspect = (chunk) => {
      if (sawCompositeError) return;
      const text = carry + chunk.toString('utf8');
      if (/TS5055|TS6305/u.test(text)) sawCompositeError = true;
      carry = text.slice(-16);
    };
    child.stdout.on('data', (chunk) => {
      inspect(chunk);
      process.stdout.write(chunk);
    });
    child.stdout.on('end', () => {
      stdoutEnded = true;
      settle();
    });
    child.stderr.on('data', (chunk) => {
      inspect(chunk);
      process.stderr.write(chunk);
    });
    child.stderr.on('end', () => {
      stderrEnded = true;
      settle();
    });
    child.on('error', (error) => {
      spawnError = error;
      settle();
    });
    child.on('close', (code) => {
      processClosed = true;
      processStatus = code ?? 1;
      settle();
    });
  });
}

async function main() {
  if (incremental) {
    const result = await runIncrementalTsc();
    if (result.error) {
      process.stderr.write(
        `Failed to spawn tsc --build: ${result.error.message}\n`,
      );
      process.exitCode = 1;
      return;
    }
    if (result.status === 0) {
      // Incremental emit succeeded; fall through to copy assets and record
      // the completion manifest.
    } else if (result.sawCompositeError) {
      console.warn(
        'Incremental tsc --build hit stale composite state; retrying clean build.',
      );
      cleanAndBuild();
    } else {
      process.exitCode = result.status || 1;
      return;
    }
  } else {
    cleanAndBuild();
  }

  // copy .{md,json,sb} files (copy_files.js also prunes stale copied assets)
  execSync('node ../../scripts/copy_files.js', { stdio: 'inherit' });

  if (manifestPath) {
    mkdirSync(dirname(manifestPath), { recursive: true });
    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: 2,
        configDigest: currentConfigDigest,
        files: listDistFiles(distDir),
      }),
    );
  }
  // Empty completion marker read by scripts/check-build-status.js; written
  // last so interrupted or failed builds leave no marker for the next run.
  writeFileSync(lastBuildPath, '');
}

await main();
