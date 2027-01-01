/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared fixtures for the `prepare` suites. `prepare.test.ts` and
 * `prepare.graphql.test.ts` drive the same real-git clone around a mocked
 * `gh`; keeping the fixture and the env neutralisation here means a new input
 * surface on `runPrepare` is neutralised once, not per suite.
 *
 * `vi.mock` / `vi.hoisted` stay in each suite: they are hoisted per module.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REVIEW_IDENTITY_ENV } from '../review/lib/gh.js';
import type { PrView } from './prepare.js';

export function prView(overrides: Partial<PrView> = {}): PrView {
  return {
    number: 7,
    state: 'OPEN',
    url: 'https://github.com/o/r/pull/7',
    isDraft: false,
    headRefName: 'feat',
    headRefOid: 'x',
    baseRefName: 'main',
    isCrossRepository: false,
    maintainerCanModify: false,
    headRepository: { name: 'r' },
    headRepositoryOwner: { login: 'o' },
    author: { login: 'me' },
    ...overrides,
  };
}

export const writable = {
  viewerPermission: 'WRITE',
  defaultBranchRef: { name: 'main' },
};

export const isGraphql = (args: string[]) =>
  args[0] === 'api' && args[1] === 'graphql';

/** The envelope `gh api graphql` prints for the batched prepare query. */
export const graphqlPrepare = (
  pr: PrView | null,
  repo: {
    viewerPermission: string | null;
    defaultBranchRef: { name: string } | null;
  } = writable,
  viewer = 'me',
) =>
  JSON.stringify({
    data: {
      viewer: { login: viewer },
      repository: {
        viewerPermission: repo.viewerPermission,
        defaultBranchRef: repo.defaultBranchRef,
        pullRequest: pr,
      },
    },
  });

export interface PrepareClone {
  dir: string;
  clone: string;
  headSha: string;
  run: (cwd: string, ...args: string[]) => string;
  dispose: () => void;
}

/**
 * A bare "remote" carrying `refs/pull/7/head` plus a clone of it. The git
 * identity comes from a temporary global config so the host's own settings
 * cannot change what the fixture commits.
 */
export function createPrepareClone(
  prefix = 'autofix-prepare-',
  // The in-place cases need the clone already on the PR head branch; the
  // worktree cases start from the default branch.
  checkoutMain = true,
  // A suite that keeps one git identity for its whole run (later cases commit
  // in repositories of their own) passes its `run` and owns its disposal.
  existingRun?: (cwd: string, ...args: string[]) => string,
): PrepareClone {
  let gitHome: string | undefined;
  let run = existingRun;
  if (!run) {
    gitHome = mkdtempSync(join(tmpdir(), 'autofix-prepare-git-'));
    const gitConfig = join(gitHome, 'config');
    writeFileSync(gitConfig, '[user]\n\tname = t\n\temail = t@example.com\n');
    run = (cwd: string, ...args: string[]) =>
      execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, GIT_CONFIG_GLOBAL: gitConfig },
      }).trim();
  }

  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const src = join(dir, 'src');
  run(dir, 'init', '-q', '-b', 'main', src);
  run(src, 'config', 'user.email', 't@example.com');
  run(src, 'config', 'user.name', 't');
  run(src, 'commit', '-q', '--allow-empty', '-m', 'base');
  run(src, 'checkout', '-q', '-b', 'feat');
  run(src, 'commit', '-q', '--allow-empty', '-m', 'feature');
  const headSha = run(src, 'rev-parse', 'HEAD');
  if (checkoutMain) run(src, 'checkout', '-q', 'main');
  const bare = join(dir, 'bare.git');
  run(dir, 'clone', '-q', '--bare', src, bare);
  run(bare, 'update-ref', 'refs/pull/7/head', headSha);
  const clone = join(dir, 'clone');
  run(dir, 'clone', '-q', bare, clone);

  return {
    dir,
    clone,
    headSha,
    run,
    dispose: () => {
      rmSync(dir, { recursive: true, force: true });
      if (gitHome) rmSync(gitHome, { recursive: true, force: true });
    },
  };
}

/**
 * Neutralise the ambient environment `runPrepare` reads, and return the
 * restore. `GH_HOST` would retarget the calls; `QWEN_CODE_SERVE` roots the
 * watch under the runner's own worktree; a configured review identity drops
 * `viewer` from the query and adds a permission read.
 */
export function neutralizePrepareEnv(sessionId = 'session-a'): () => void {
  const keys = [
    'QWEN_CODE_SESSION_ID',
    'GH_HOST',
    'QWEN_CODE_SERVE',
    REVIEW_IDENTITY_ENV,
  ] as const;
  const saved = new Map<string, string | undefined>();
  for (const key of keys) saved.set(key, process.env[key]);
  process.env['QWEN_CODE_SESSION_ID'] = sessionId;
  delete process.env['GH_HOST'];
  delete process.env['QWEN_CODE_SERVE'];
  delete process.env[REVIEW_IDENTITY_ENV];
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}
