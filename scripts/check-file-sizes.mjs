#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Unified local entry for both diff-scoped file size guards.
 *
 * Both guards run to completion before the exit code is aggregated, so one
 * invocation reports every oversized production AND test file instead of
 * stopping at the first guard — the peel-the-onion round trip that CI's
 * early-exit ordering used to cost.
 *
 *   npm run check:file-sizes                 # branch vs origin/main
 *   npm run check:file-sizes -- --base <ref>
 *   npm run check:file-sizes -- --staged     # what the pending commit contains
 *   npm run check:file-sizes -- --json
 *
 * No token, no network: the guards resolve a local merge base themselves.
 */
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const GUARDS = [
  ['production', 'scripts/ts-file-size-ratchet.mjs'],
  ['tests', '.github/scripts/check-test-file-size.mjs'],
];

function parseArgs(argv) {
  const options = { staged: false, json: false, paths: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') options.json = true;
    else if (arg === '--base') {
      options.base = argv[++i];
      if (!options.base || options.base.startsWith('--')) {
        throw new Error('--base requires a ref');
      }
    } else if (arg === '--staged') {
      options.staged = true;
      while (argv[i + 1] && !argv[i + 1].startsWith('--')) {
        options.paths.push(argv[++i]);
      }
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (options.staged && options.base) {
    throw new Error('--base cannot be combined with --staged');
  }
  return options;
}

function guardArgs(options) {
  const args = options.staged
    ? ['--staged', ...options.paths]
    : ['--local', ...(options.base ? [options.base] : [])];
  if (options.json) args.push('--json');
  return args;
}

function runGuard([name, script], args) {
  const run = spawnSync(process.execPath, [join(REPO_ROOT, script), ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    name,
    script,
    status: run.error ? 1 : run.status,
    stdout: run.stdout ?? '',
    stderr: run.stderr ?? (run.error ? String(run.error.message) : ''),
  };
}

function jsonEntry(run) {
  try {
    return { name: run.name, status: run.status, ...JSON.parse(run.stdout) };
  } catch {
    // A guard that failed closed prints an annotation on stdout or a reason on
    // stderr; keep both so a machine consumer can tell why the run broke.
    return {
      name: run.name,
      status: run.status,
      output: `${run.stdout}${run.stderr}`.trim(),
    };
  }
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(String(error.message).split('\n')[0]);
    process.exitCode = 1;
    return;
  }
  const args = guardArgs(options);
  const runs = GUARDS.map((guard) => runGuard(guard, args));
  const failed = runs.filter((run) => run.status !== 0);

  if (options.json) {
    console.log(
      JSON.stringify(
        { ok: failed.length === 0, guards: runs.map(jsonEntry) },
        null,
        2,
      ),
    );
  } else {
    for (const run of runs) {
      console.log(
        `== ${run.name} file sizes (${run.script} ${args.join(' ')}) ==`,
      );
      if (run.stdout) process.stdout.write(run.stdout);
      if (run.stderr) process.stderr.write(run.stderr);
    }
    console.log(
      failed.length === 0
        ? 'File size guards passed.'
        : `File size guards FAILED: ${failed.map((run) => run.name).join(', ')}.`,
    );
  }
  if (failed.length > 0) process.exitCode = 1;
}

// Node realpath-resolves the entry module for import.meta.url but argv[1] keeps
// the caller's spelling; comparing raw spellings silently skips main() on any
// symlinked invocation path (stock macOS tmpdir, symlinked workspaces), which
// would report success without running either guard.
function isMainModule() {
  if (!process.argv[1]) return false;
  let invoked = process.argv[1];
  try {
    invoked = realpathSync(invoked);
  } catch {
    invoked = resolve(invoked);
  }
  return import.meta.url === pathToFileURL(invoked).href;
}

if (isMainModule()) {
  main();
}
