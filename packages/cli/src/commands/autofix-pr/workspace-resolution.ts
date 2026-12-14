/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Smart workspace resolution for `qwen autofix-pr prepare --auto-workspace`.
// Evaluates whether the current checkout is a clean, trusted linked worktree
// suitable for in-place execution (Case A: already on PR head branch, auto-
// configuring missing upstream when uniquely resolvable; Case B: detached HEAD
// at or behind PR head, attaching the head branch and upstream) or must fall
// back to an isolated worktree inside the session's workspace (Case C: main
// checkout, dirty tree, other branch, diverged/unpushed commits, etc.).

import { lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { realpathNearestExisting } from '@qwen-code/qwen-code-core/utils/paths.js';
import { isWithinRoot } from '../../config/path-comparison.js';
import { git, gitOpt } from '../review/lib/git.js';
import { redirectedAncestor } from '../review/lib/worktree.js';
import {
  assertTreeHasNoWatchFiles,
  assertWatchFilesNotTracked,
  autofixPrPaths,
  isBranchName,
  repoRoot,
} from './state.js';
import {
  checkoutHoldsWork,
  isAncestor,
  networkGit,
  untrustedGitfile,
} from './worktree.js';

export type ResolvedWorkspaceMode = 'in_place' | 'worktree';

export type AutoWorkspaceAction =
  | 'reused_branch'
  | 'configured_upstream'
  | 'attached_detached_head';

export type AutoWorkspaceFallbackReason =
  | 'main_checkout'
  | 'untrusted_worktree'
  | 'daemon_subdirectory'
  | 'symlinked_watch_dir'
  | 'tracked_watch_files'
  | 'unreadable_worktree'
  | 'dirty_worktree'
  | 'upstream_not_resolvable'
  | 'upstream_mismatch'
  | 'upstream_fetch_failed'
  | 'unpushed_local_commits'
  | 'unborn_head'
  | 'detached_head_diverged'
  | 'branch_checked_out_elsewhere'
  | 'local_branch_has_unpushed_commits'
  | 'worktree_list_failed'
  | 'other_branch'
  | 'existing_worktree_watch';

export interface AutoWorkspaceResolution {
  mode: ResolvedWorkspaceMode;
  action?: AutoWorkspaceAction;
  fallbackReason?: AutoWorkspaceFallbackReason;
  fetchedHeadSha?: string;
}

export interface ResolveAutoWorkspaceInput {
  prNumber: number;
  headRefName: string;
  remote: string;
  pushTarget: string;
  checkout?: string;
  cwd?: string;
  cloneRoot?: string;
}

function parsePorcelainBranchHolders(
  fields: string[],
  branch: string,
): string[] {
  const holders: string[] = [];
  let currentWorktree: string | null = null;
  for (const field of fields) {
    if (field === '') {
      currentWorktree = null;
    } else if (field.startsWith('worktree ')) {
      currentWorktree = field.slice('worktree '.length);
    } else if (
      currentWorktree !== null &&
      field === `branch refs/heads/${branch}`
    ) {
      holders.push(currentWorktree);
    }
  }
  return holders;
}

function listBranchHolders(checkout: string, branch: string): string[] | null {
  const z = gitOpt('-C', checkout, 'worktree', 'list', '--porcelain', '-z');
  if (z !== null) return parsePorcelainBranchHolders(z.split('\0'), branch);
  const plain = gitOpt('-C', checkout, 'worktree', 'list', '--porcelain');
  if (plain === null) return null;
  return parsePorcelainBranchHolders(plain.split('\n'), branch);
}

function fetchRemoteTrackingRef(
  checkout: string,
  pushTarget: string,
  headRefName: string,
): boolean {
  try {
    networkGit([
      '-C',
      checkout,
      'fetch',
      '--quiet',
      '--no-recurse-submodules',
      pushTarget,
      `+refs/heads/${headRefName}:refs/remotes/${pushTarget}/${headRefName}`,
    ]);
  } catch {
    return false;
  }
  return (
    gitOpt(
      '-C',
      checkout,
      'rev-parse',
      '--verify',
      `refs/remotes/${pushTarget}/${headRefName}^{commit}`,
    ) !== null
  );
}

/**
 * Decides whether `prepare --auto-workspace` can run in place in the current
 * linked worktree or must fall back to an isolated `.qwen/tmp/autofix-pr-<n>`
 * worktree. Performs all read-only safety checks before any branch or upstream
 * adjustment so a fallback never leaves the user's checkout modified.
 */
export function resolveAutoWorkspace(
  input: ResolveAutoWorkspaceInput,
): AutoWorkspaceResolution {
  const checkout = input.checkout ?? git('rev-parse', '--show-toplevel');
  const cloneRoot = input.cloneRoot ?? repoRoot();
  const cwdReal = realpathNearestExisting(input.cwd ?? process.cwd());
  const checkoutReal = realpathNearestExisting(checkout);

  // Only a dedicated linked worktree is eligible for automatic in-place mode;
  // a main checkout falls back to an isolated worktree inside the workspace.
  const dotGit = join(checkout, '.git');
  const dotGitStat = lstatSync(dotGit, { throwIfNoEntry: false });
  if (!dotGitStat) {
    return { mode: 'worktree', fallbackReason: 'untrusted_worktree' };
  }
  if (dotGitStat.isDirectory()) {
    return { mode: 'worktree', fallbackReason: 'main_checkout' };
  }
  if (untrustedGitfile(checkout, cloneRoot) !== null) {
    return { mode: 'worktree', fallbackReason: 'untrusted_worktree' };
  }

  if (
    process.env['QWEN_CODE_SERVE'] === '1' &&
    !isWithinRoot(checkoutReal, cwdReal)
  ) {
    return { mode: 'worktree', fallbackReason: 'daemon_subdirectory' };
  }

  const paths = autofixPrPaths(checkout, input.prNumber);
  if (redirectedAncestor(dirname(paths.statePath), checkout) !== null) {
    return { mode: 'worktree', fallbackReason: 'symlinked_watch_dir' };
  }

  try {
    assertWatchFilesNotTracked(checkout, input.prNumber);
  } catch {
    return { mode: 'worktree', fallbackReason: 'tracked_watch_files' };
  }

  const holds = checkoutHoldsWork(checkout);
  if (holds === null) {
    return { mode: 'worktree', fallbackReason: 'unreadable_worktree' };
  }
  if (holds) {
    return { mode: 'worktree', fallbackReason: 'dirty_worktree' };
  }

  if (!isBranchName(input.headRefName)) {
    return { mode: 'worktree', fallbackReason: 'other_branch' };
  }

  const remoteNames = (gitOpt('-C', checkout, 'remote') ?? '')
    .split('\n')
    .filter((name) => name !== '');
  if (!remoteNames.includes(input.pushTarget)) {
    return { mode: 'worktree', fallbackReason: 'upstream_not_resolvable' };
  }

  const headRef = gitOpt('-C', checkout, 'symbolic-ref', '-q', 'HEAD');
  const expectedRef = `refs/heads/${input.headRefName}`;
  const expectedUpstream = `${input.pushTarget}/${input.headRefName}`;

  // Case A: linked worktree already on the PR's head branch.
  if (headRef === expectedRef) {
    const upstream = gitOpt(
      '-C',
      checkout,
      'for-each-ref',
      '--format=%(upstream:short)',
      expectedRef,
    );
    if (upstream !== null && upstream !== '' && upstream !== expectedUpstream) {
      return { mode: 'worktree', fallbackReason: 'upstream_mismatch' };
    }

    networkGit([
      '-C',
      checkout,
      'fetch',
      '--quiet',
      '--no-recurse-submodules',
      input.remote,
      `+refs/pull/${input.prNumber}/head:${paths.headRef}`,
    ]);
    try {
      assertTreeHasNoWatchFiles(checkout, input.prNumber, paths.headRef);
    } catch {
      return { mode: 'worktree', fallbackReason: 'tracked_watch_files' };
    }
    const headSha = git(
      '-C',
      checkout,
      'rev-parse',
      `${paths.headRef}^{commit}`,
    );
    const localSha = git('-C', checkout, 'rev-parse', 'HEAD^{commit}');
    if (localSha !== headSha && !isAncestor(checkout, localSha, headSha)) {
      return { mode: 'worktree', fallbackReason: 'unpushed_local_commits' };
    }

    if (upstream === expectedUpstream) {
      return {
        mode: 'in_place',
        action: 'reused_branch',
        fetchedHeadSha: headSha,
      };
    }

    if (
      !fetchRemoteTrackingRef(checkout, input.pushTarget, input.headRefName)
    ) {
      return { mode: 'worktree', fallbackReason: 'upstream_fetch_failed' };
    }
    git(
      '-C',
      checkout,
      'branch',
      '--set-upstream-to',
      expectedUpstream,
      input.headRefName,
    );
    return {
      mode: 'in_place',
      action: 'configured_upstream',
      fetchedHeadSha: headSha,
    };
  }

  // Case B: linked worktree in detached HEAD at or behind the PR head.
  if (headRef === null) {
    const localSha = gitOpt(
      '-C',
      checkout,
      'rev-parse',
      '--verify',
      'HEAD^{commit}',
    );
    if (!localSha) {
      return { mode: 'worktree', fallbackReason: 'unborn_head' };
    }

    const holders = listBranchHolders(checkout, input.headRefName);
    if (holders === null) {
      return { mode: 'worktree', fallbackReason: 'worktree_list_failed' };
    }
    if (holders.some((wt) => realpathNearestExisting(wt) !== checkoutReal)) {
      return {
        mode: 'worktree',
        fallbackReason: 'branch_checked_out_elsewhere',
      };
    }

    networkGit([
      '-C',
      checkout,
      'fetch',
      '--quiet',
      '--no-recurse-submodules',
      input.remote,
      `+refs/pull/${input.prNumber}/head:${paths.headRef}`,
    ]);
    try {
      assertTreeHasNoWatchFiles(checkout, input.prNumber, paths.headRef);
    } catch {
      return { mode: 'worktree', fallbackReason: 'tracked_watch_files' };
    }
    const headSha = git(
      '-C',
      checkout,
      'rev-parse',
      `${paths.headRef}^{commit}`,
    );
    if (localSha !== headSha && !isAncestor(checkout, localSha, headSha)) {
      return { mode: 'worktree', fallbackReason: 'detached_head_diverged' };
    }

    const existingBranchSha = gitOpt(
      '-C',
      checkout,
      'rev-parse',
      '--verify',
      `${expectedRef}^{commit}`,
    );
    if (
      existingBranchSha !== null &&
      existingBranchSha !== headSha &&
      !isAncestor(checkout, existingBranchSha, headSha)
    ) {
      return {
        mode: 'worktree',
        fallbackReason: 'local_branch_has_unpushed_commits',
      };
    }

    if (
      !fetchRemoteTrackingRef(checkout, input.pushTarget, input.headRefName)
    ) {
      return { mode: 'worktree', fallbackReason: 'upstream_fetch_failed' };
    }

    git('-C', checkout, 'checkout', '-B', input.headRefName);
    git(
      '-C',
      checkout,
      'branch',
      '--set-upstream-to',
      expectedUpstream,
      input.headRefName,
    );
    return {
      mode: 'in_place',
      action: 'attached_detached_head',
      fetchedHeadSha: headSha,
    };
  }

  // Case C: checked out to a different branch.
  return { mode: 'worktree', fallbackReason: 'other_branch' };
}
