/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileNoThrow } from './execFileNoThrow.js';
import { internalGitArgs } from './gitCommandPolicy.js';
import { createGitCommandEnv } from './gitUtils.js';

/** Keep stdout verbatim: porcelain paths can start with spaces and contain newlines. */
export async function runGitForContext(
  cwd: string,
  args: string[],
  source: string,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const result = await execFileNoThrow(
    'git',
    [...internalGitArgs(), '-C', cwd, ...args],
    {
      timeout: 5000,
      signal,
      env: createGitCommandEnv(),
      windowsProcessTreeCleanup: { source },
    },
  );
  signal?.throwIfAborted();
  return result;
}

/**
 * Best-effort preflight, not an isolation boundary: config can change before
 * status. Query all scopes/includes, but never read or log filter values.
 */
export async function getAutomaticGitStatus(
  cwd: string,
  args: string[],
  source: string,
  signal?: AbortSignal,
) {
  const run = (args: string[]) => runGitForContext(cwd, args, source, signal);
  // --list succeeds with no keys, so any error or partial output means skip.
  const filters = await run([
    'config',
    '--includes',
    '--null',
    '--name-only',
    '--list',
  ]).catch(() => {
    signal?.throwIfAborted();
    return undefined;
  });
  let skipped: string | undefined;
  if (
    !filters ||
    filters.code !== 0 ||
    filters.timedOut ||
    (filters.stdout && !filters.stdout.endsWith('\0'))
  ) {
    skipped = 'not collected: Git filter configuration could not be verified';
  } else if (
    filters.stdout
      .split('\0')
      .some((key) => /^filter\.[\s\S]*\.(clean|process)$/i.test(key))
  ) {
    skipped = 'not collected: Git content filters are configured';
  }
  if (skipped) return { code: 0, stdout: '', skipped, timedOut: false };
  return {
    ...(await run(['--no-optional-locks', 'status', ...args])),
    skipped,
  };
}
