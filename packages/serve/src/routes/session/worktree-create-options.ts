/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isValidSubSessionBaseRef } from '@qwen-code/qwen-code-core/subSessionConstants';
import { resolveRefWorktreeBase } from '../../sub-session-worktree-base.js';
import { isValidGitBranchName } from './shared.js';

export type WorktreeCreateOptionsResult =
  | {
      ok: true;
      baseRef?: string;
      resolvedBaseCommit?: string;
      branch?: string;
    }
  | {
      ok: false;
      status: 400 | 409;
      error: string;
      code: string;
    };

/**
 * Validate the optional `worktree.baseRef` / `worktree.branch` request fields
 * and resolve an explicit base ref to one commit up front, so an unresolvable
 * ref and an existing branch both fail before any worktree is created.
 */
export async function parseWorktreeCreateOptions(args: {
  wtReq: Record<string, unknown>;
  workspaceCwd: string;
  worktreeRoot: string;
  localBranchExists: (name: string) => Promise<boolean>;
}): Promise<WorktreeCreateOptionsResult> {
  const rawBaseRef = args.wtReq['baseRef'];
  let baseRef: string | undefined;
  let resolvedBaseCommit: string | undefined;
  if (rawBaseRef !== undefined && rawBaseRef !== null) {
    if (!isValidSubSessionBaseRef(rawBaseRef)) {
      return {
        ok: false,
        status: 400,
        error: '`worktree.baseRef` must be a single ref name or commit SHA',
        code: 'worktree_invalid_base_ref',
      };
    }
    const resolved = await resolveRefWorktreeBase({
      workspaceCwd: args.workspaceCwd,
      baseRef: rawBaseRef,
      worktreeRoot: args.worktreeRoot,
    });
    if (!resolved) {
      return {
        ok: false,
        status: 400,
        error: `Worktree base ref "${rawBaseRef}" could not be resolved to a commit`,
        code: 'worktree_invalid_base_ref',
      };
    }
    baseRef = rawBaseRef;
    resolvedBaseCommit = resolved.headCommit;
  }

  const rawBranch = args.wtReq['branch'];
  let branch: string | undefined;
  if (rawBranch !== undefined && rawBranch !== null) {
    if (
      typeof rawBranch !== 'string' ||
      rawBranch.length === 0 ||
      !isValidGitBranchName(rawBranch)
    ) {
      return {
        ok: false,
        status: 400,
        error: '`worktree.branch` must be a valid git branch name',
        code: 'worktree_invalid_branch',
      };
    }
    if (await args.localBranchExists(rawBranch)) {
      return {
        ok: false,
        status: 409,
        error: `Branch ${rawBranch} already exists`,
        code: 'worktree_branch_exists',
      };
    }
    branch = rawBranch;
  }

  return {
    ok: true,
    ...(baseRef !== undefined ? { baseRef, resolvedBaseCommit } : {}),
    ...(branch !== undefined ? { branch } : {}),
  };
}
