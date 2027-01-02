/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Lightweight, zero-dependency pre-push helper.
 *
 * Runs the repository's diff-scoped production and test file-size guards
 * locally offline against the default base (`upstream/main`, then
 * `origin/main`, then `main`) so hard-limit violations fail in milliseconds
 * before pushing instead of waiting for CI.
 *
 * Bypass:
 *   - `git push --no-verify`
 *   - `SKIP_PRE_PUSH_FILE_SIZE_CHECK=1 git push`
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ZERO_SHA_RE = /^0+$/;
// `upstream/main` first: in CONTRIBUTING.md's fork layout `origin` is the
// contributor's fork, whose `main` can lag and fold upstream commits into the
// author's local diff.
const BASE_REF_CANDIDATES = [
  'refs/remotes/upstream/main^{commit}',
  'refs/remotes/origin/main^{commit}',
  'refs/heads/main^{commit}',
];
const GUARD_SCRIPTS = [
  'scripts/ts-file-size-ratchet.mjs',
  '.github/scripts/check-test-file-size.mjs',
];
const STRIPPED_CI_ENV_VARS = [
  'GITHUB_TOKEN',
  'GITHUB_REPOSITORY',
  'GITHUB_ACTIONS',
  'GITHUB_EVENT_NAME',
  'GITHUB_STEP_SUMMARY',
  'PR_NUMBER',
  'BASE_SHA',
  'HEAD_SHA',
];

export function parsePrePushRefs(stdinText) {
  const refs = [];
  for (const rawLine of String(stdinText ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 4) continue;
    refs.push({
      localRef: parts[0],
      localSha: parts[1],
      remoteRef: parts[2],
      remoteSha: parts[3],
    });
  }
  return refs;
}

export function selectTargetHeads(refs) {
  // Git still runs the hook with empty input when everything is up to date:
  // nothing is being transferred, so there is nothing to measure.
  if (refs.length === 0) return [];

  const heads = [];
  const seen = new Set();
  for (const ref of refs) {
    if (ZERO_SHA_RE.test(ref.localSha)) continue;
    // Eligibility follows the remote destination only: `git push origin
    // main:feat/x` updates a feature branch and must still be checked.
    if (ref.remoteRef === 'refs/heads/main') continue;
    if (ref.remoteRef.startsWith('refs/tags/')) continue;
    if (!seen.has(ref.localSha)) {
      seen.add(ref.localSha);
      heads.push(ref.localSha);
    }
  }
  return heads;
}

export function buildOfflineEnv(env = process.env) {
  const childEnv = { ...env };
  for (const key of STRIPPED_CI_ENV_VARS) {
    delete childEnv[key];
  }
  // A blobless clone would otherwise lazily fetch the missing objects the
  // guards ask for. Same pair the managed-agent child git hardens with:
  // GIT_NO_LAZY_FETCH needs Git 2.45+, so GIT_ALLOW_PROTOCOL covers older git.
  childEnv.GIT_NO_LAZY_FETCH = '1';
  childEnv.GIT_ALLOW_PROTOCOL = 'none';
  return childEnv;
}

function makeGitRunner(cwd, env) {
  return (...args) =>
    execFileSync('git', args, {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
}

// `refs/remotes/<remote>/main` names the remote to refresh; a base that fell
// back to the local `refs/heads/main` is refreshed from origin.
function staleBaseHint(rev) {
  const parts = rev.split('/');
  const remote = parts[1] === 'remotes' ? parts[2] : 'origin';
  return `git fetch ${remote} main`;
}

export function resolveBaseRef(runGit) {
  for (const rev of BASE_REF_CANDIDATES) {
    try {
      // Returns the resolved commit, not a short name: the guards resolve the
      // base again themselves, where a same-named tag shadows the branch.
      return { sha: runGit('rev-parse', '--verify', '--quiet', rev), rev };
    } catch {
      // Try next fallback candidate
    }
  }
  return null;
}

function readStdinText() {
  if (process.stdin.isTTY) return Promise.resolve('');
  return new Promise((resolvePromise) => {
    const chunks = [];
    process.stdin.on('data', (chunk) =>
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk),
    );
    process.stdin.on('end', () =>
      resolvePromise(Buffer.concat(chunks).toString('utf8')),
    );
    process.stdin.on('error', () => resolvePromise(''));
  });
}

function runGuardScript({ scriptPath, cwd, baseRef, headSha, env }) {
  return spawnSync(
    process.execPath,
    [scriptPath, '--base', baseRef, '--head', headSha],
    {
      cwd,
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
}

function hasAdvisoryOutput(output) {
  return output.includes('::warning') || output.includes('| Advisory |');
}

export async function main({
  env = process.env,
  cwd = process.cwd(),
  stdinText,
  runGit,
  runGuard = runGuardScript,
  writeOut = (text) => process.stdout.write(text),
  writeErr = (text) => process.stderr.write(text),
} = {}) {
  if (env.SKIP_PRE_PUSH_FILE_SIZE_CHECK === '1') {
    return 0;
  }

  const childEnv = buildOfflineEnv(env);
  let repoRoot = cwd;
  const initialGit = runGit ?? makeGitRunner(cwd, childEnv);
  try {
    const topLevel = initialGit('rev-parse', '--show-toplevel');
    if (topLevel) repoRoot = topLevel;
  } catch {
    return 0;
  }

  const git = runGit ?? makeGitRunner(repoRoot, childEnv);
  const rawStdin = stdinText !== undefined ? stdinText : await readStdinText();
  const refs = parsePrePushRefs(rawStdin);

  const targetHeads = selectTargetHeads(refs);
  if (targetHeads.length === 0) {
    return 0;
  }

  const base = resolveBaseRef(git);
  if (!base?.sha) {
    return 0;
  }
  const baseRef = base.sha;
  const baseName = base.rev.replace('^{commit}', '');

  const availableGuards = GUARD_SCRIPTS.map((relPath) =>
    join(repoRoot, relPath),
  ).filter((fullPath) => existsSync(fullPath));
  if (availableGuards.length === 0) {
    return 0;
  }

  let failed = false;

  for (const headSha of targetHeads) {
    let mergeBase;
    let resolvedHead;
    try {
      mergeBase = git('merge-base', baseRef, headSha);
      resolvedHead = git('rev-parse', `${headSha}^{commit}`);
    } catch {
      // Both tips resolved but their common history did not (a shallow
      // checkout, or a locally missing object), so the guards cannot measure
      // this push. Fail closed like the offline guard does rather than waving
      // an unmeasured push through.
      failed = true;
      writeErr(
        `could not compare ${headSha} against ${baseName}: no shared history available locally\n`,
      );
      continue;
    }
    if (!mergeBase || mergeBase === resolvedHead) {
      continue;
    }

    for (const scriptPath of availableGuards) {
      const result = runGuard({
        scriptPath,
        cwd: repoRoot,
        baseRef,
        headSha,
        env: childEnv,
      });
      const stdout = result.stdout ?? '';
      const stderr = result.stderr ?? '';
      if (result.status !== 0) {
        failed = true;
        if (stdout) writeOut(stdout);
        if (stderr) writeErr(stderr);
        if (result.error && !stderr) {
          writeErr(`${result.error.message}\n`);
        }
      } else if (hasAdvisoryOutput(stdout)) {
        writeOut(stdout);
        if (stderr) writeErr(stderr);
      }
    }
  }

  if (failed) {
    writeErr(
      `(compared against ${baseName}; file not in your diff? that base is stale: ${staleBaseHint(base.rev)})\n`,
    );
    process.exitCode = 1;
    return 1;
  }
  return 0;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  let invokedPath;
  try {
    invokedPath = realpathSync(process.argv[1]);
  } catch {
    invokedPath = resolve(process.argv[1]);
  }
  return pathToFileURL(invokedPath).href === import.meta.url;
}

if (isMainModule()) {
  await main();
}
