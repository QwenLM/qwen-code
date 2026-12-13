/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Explicit base resolution for stacked `create_sub_session` worktrees. The
 * default base is the caller's own checkout
 * ({@link resolveBranchWorktreeBaseCheckout}); these resolvers cover the two
 * explicit bases — another session's committed HEAD, or a Git ref in the
 * workspace repository.
 *
 * Both are fail-closed: an unresolvable base returns null and the launch is
 * refused. Neither falls back to the caller's HEAD, because a silent fallback
 * would put the new work on the wrong base and make the change overview show
 * commits that belong to someone else.
 */

import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { promisify } from 'node:util';
import { GitWorktreeService } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { readWorktreeSessionStrict } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import type { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { gitEnv } from '@qwen-code/qwen-code-core/utils/git-branches.js';
import { NO_EXEC_CONFIG } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import { isSinglePathSegment } from '@qwen-code/qwen-code-core/utils/sessionStorageUtils.js';
import { isValidSubSessionBaseRef } from '@qwen-code/qwen-code-core/subSessionConstants';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import type {
  AcpSessionBridge,
  BridgeSessionExecutionSnapshot,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { normalizeSessionIdForLookup } from '@qwen-code/serve/support/config/session-id.js';
import {
  resolveBranchWorktreeBaseCheckout,
  type BranchWorktreeBaseCheckout,
} from './branch-worktree-preparation.js';

const execFileAsync = promisify(execFile);

async function gitStdout(
  cwd: string,
  args: readonly string[],
): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      [...NO_EXEC_CONFIG, ...args],
      { cwd, timeout: 30_000, maxBuffer: 1024 * 1024, env: gitEnv() },
    );
    return stdout.trim();
  } catch {
    return undefined;
  }
}

/**
 * Resolve another session's checkout as the base for a new worktree. The
 * session must belong to this workspace and have a readable Git checkout;
 * `resolveBranchWorktreeBaseCheckout` enforces the repository, worktree-root
 * and marker-ownership boundaries. Only the committed HEAD is read — the
 * base session is never resumed, relocated or otherwise touched.
 */
export async function resolveSessionWorktreeBase(args: {
  bridge: AcpSessionBridge;
  workspaceCwd: string;
  baseSessionId: string;
  service: SessionService;
  worktreeRoot?: string;
}): Promise<BranchWorktreeBaseCheckout | null> {
  // The tool and bridge hops bound this id's length and control characters but
  // not its shape, and `normalizeSessionIdForLookup` passes non-UUIDs through
  // unchanged. Require a single path segment so the sidecar path below is
  // confined to this workspace's chats directory by construction, rather than
  // relying on the downstream marker-ownership check to contain a
  // traversal-shaped id. Legacy and Arena-suffixed ids stay accepted.
  if (!isSinglePathSegment(args.baseSessionId)) return null;
  const sessionId = normalizeSessionIdForLookup(args.baseSessionId);
  const sidecarPath = args.service.getWorktreeSessionPath(sessionId);
  let snapshot: BridgeSessionExecutionSnapshot;
  try {
    snapshot = args.bridge.getSessionExecutionSnapshot(sessionId);
  } catch (error) {
    if (!(error instanceof SessionNotFoundError)) throw error;
    // Not live (idle-reaped or never opened this run). Its durable worktree
    // binding is the only evidence of where its checkout lives; an archived
    // session's sidecar has moved out of the active directory, so the read
    // misses and the launch is refused.
    const read = await readWorktreeSessionStrict(sidecarPath);
    if (read.state !== 'valid') return null;
    snapshot = {
      workspaceCwd: args.workspaceCwd,
      effectiveCwd: read.session.worktreePath,
      worktree: {
        slug: read.session.slug,
        path: read.session.worktreePath,
        branch: read.session.worktreeBranch,
      },
    };
  }
  const base = await resolveBranchWorktreeBaseCheckout({
    workspaceCwd: args.workspaceCwd,
    sessionId,
    snapshot,
    sidecarPath,
    worktreeRoot: args.worktreeRoot,
  });
  // A detached upstream checkout has no branch ref. Record none rather than
  // the literal 'HEAD', which would scope the change overview to HEAD..HEAD
  // and hide this session's own work.
  return base && base.branch === 'HEAD' ? { ...base, branch: '' } : base;
}

/** A branch ref records its short name; a tag or raw SHA records none. */
function branchFromSymbolicRef(symbolic: string | undefined): string {
  for (const prefix of ['refs/heads/', 'refs/remotes/']) {
    if (symbolic?.startsWith(prefix)) return symbolic.slice(prefix.length);
  }
  return '';
}

/**
 * Resolve an existing Git ref in the workspace repository as the base for a
 * new worktree. `--end-of-options` stops flag parsing and `^{commit}` peels a
 * tag to its commit, so the recorded base is always one immutable commit.
 */
export async function resolveRefWorktreeBase(args: {
  workspaceCwd: string;
  baseRef: string;
  worktreeRoot?: string;
}): Promise<BranchWorktreeBaseCheckout | null> {
  if (!isValidSubSessionBaseRef(args.baseRef)) return null;
  const workspaceCwd = await fs.realpath(args.workspaceCwd).catch(() => null);
  if (workspaceCwd === null) return null;
  const git = new GitWorktreeService(workspaceCwd, {
    worktreeRoot: args.worktreeRoot,
  });
  if (!(await git.isGitRepository())) return null;
  const repoTop = await git.getRepoTopLevel().catch(() => null);
  if (repoTop === null) return null;
  const checkoutCwd = await fs.realpath(repoTop).catch(() => null);
  if (checkoutCwd === null) return null;
  const headCommit = await gitStdout(checkoutCwd, [
    'rev-parse',
    '--verify',
    '--end-of-options',
    `${args.baseRef}^{commit}`,
  ]);
  if (!headCommit || !/^[0-9a-f]{40,64}$/i.test(headCommit)) return null;
  const symbolic = await gitStdout(checkoutCwd, [
    'rev-parse',
    '--symbolic-full-name',
    '--verify',
    '--end-of-options',
    args.baseRef,
  ]);
  return {
    repoTop: checkoutCwd,
    checkoutCwd,
    headCommit,
    branch: branchFromSymbolicRef(symbolic),
  };
}
