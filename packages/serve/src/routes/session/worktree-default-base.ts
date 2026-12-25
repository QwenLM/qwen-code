/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { probeExistingGitIndexLock } from '@qwen-code/qwen-code-core/services/git-index-lock.js';
import { gitEnv } from '@qwen-code/qwen-code-core/utils/git-branches.js';
import { NO_EXEC_CONFIG } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import type { DaemonLogger } from '../../daemon-logger.js';

const execFileAsync = promisify(execFile);

const DEFAULT_GIT_TIMEOUT_MS = 5_000;
const GIT_MAX_BUFFER = 10 * 1024 * 1024;
const COMMIT_SHA_RE = /^[0-9a-f]{40,64}$/i;
const ORIGIN_REMOTE_PREFIX = 'refs/remotes/origin/';
const FALLBACK_REMOTE_BRANCHES = ['main', 'master'] as const;

export interface WorktreeBaseFreshness {
  headCommit?: string;
  remoteDefaultRef?: string;
  remoteDefaultBranch?: string;
  remoteDefaultCommit?: string;
  behindCount?: number;
  aheadCount?: number;
  isShallow: boolean;
  unrelatedHistories: boolean;
  stale: boolean;
}

export interface InspectWorktreeBaseFreshnessOptions {
  headCommit?: string;
  env?: Readonly<NodeJS.ProcessEnv>;
}

export interface ResolveDefaultWorktreeBaseArgs {
  workspaceCwd: string;
  headCommit: string;
  currentBranch?: string;
  explicitBaseRef?: string;
  explicitBranch?: string;
  env?: Readonly<NodeJS.ProcessEnv>;
  daemonLog?: Pick<DaemonLogger, 'info' | 'warn'>;
}

export interface ResolveDefaultWorktreeBaseResult {
  baseCommit: string;
  baseBranch: string | undefined;
  upgradedToRemoteBase: boolean;
  carryDirtyState: boolean;
  freshness: WorktreeBaseFreshness;
}

interface GitRunOptions {
  env?: Readonly<NodeJS.ProcessEnv>;
}

type GitExecOutcome =
  | { ok: true; stdout: string }
  | { ok: false; exitCode: number | undefined };

interface RemoteDefaultRefInfo {
  remoteDefaultRef: string;
  remoteDefaultBranch: string;
  remoteDefaultCommit: string;
}

async function runGit(
  cwd: string,
  args: readonly string[],
  options: GitRunOptions,
): Promise<GitExecOutcome> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      [...NO_EXEC_CONFIG, '--no-optional-locks', ...args],
      {
        cwd,
        env: { ...gitEnv(options.env), GIT_NO_LAZY_FETCH: '1' },
        timeout: DEFAULT_GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        encoding: 'utf8',
        windowsHide: true,
      },
    );
    return { ok: true, stdout };
  } catch (error) {
    const rawCode = (error as { code?: unknown }).code;
    return {
      ok: false,
      exitCode: typeof rawCode === 'number' ? rawCode : undefined,
    };
  }
}

async function resolveCommit(
  cwd: string,
  ref: string,
  gitOpts: GitRunOptions,
): Promise<string | undefined> {
  const res = await runGit(
    cwd,
    ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`],
    gitOpts,
  );
  if (!res.ok) return undefined;
  const sha = res.stdout.trim();
  return COMMIT_SHA_RE.test(sha) ? sha : undefined;
}

async function resolveRemoteDefaultRef(
  cwd: string,
  gitOpts: GitRunOptions,
): Promise<RemoteDefaultRefInfo | undefined> {
  const candidates: string[] = [];
  const sym = await runGit(
    cwd,
    ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'],
    gitOpts,
  );
  if (sym.ok) {
    const target = sym.stdout.trim();
    if (target.startsWith(ORIGIN_REMOTE_PREFIX)) {
      const branch = target.slice(ORIGIN_REMOTE_PREFIX.length);
      if (branch.length > 0) {
        candidates.push(branch);
      }
    }
  }
  for (const fallback of FALLBACK_REMOTE_BRANCHES) {
    if (!candidates.includes(fallback)) {
      candidates.push(fallback);
    }
  }
  for (const branch of candidates) {
    const commit = await resolveCommit(
      cwd,
      `${ORIGIN_REMOTE_PREFIX}${branch}`,
      gitOpts,
    );
    if (commit) {
      return {
        remoteDefaultRef: `origin/${branch}`,
        remoteDefaultBranch: branch,
        remoteDefaultCommit: commit,
      };
    }
  }
  return undefined;
}

async function isOnDefaultBranchOrOldDefaultDetached(
  cwd: string,
  headCommit: string,
  remoteDefaultBranch: string,
  remoteDefaultCommit: string,
  behindCount: number,
  gitOpts: GitRunOptions,
): Promise<boolean> {
  const defaultLocalRef = `refs/heads/${remoteDefaultBranch}`;
  const sym = await runGit(cwd, ['symbolic-ref', '--quiet', 'HEAD'], gitOpts);
  if (sym.ok) {
    return sym.stdout.trim() === defaultLocalRef;
  }
  if (sym.exitCode !== 1) {
    return false;
  }

  const [localDefaultCommit, pointsAtRes] = await Promise.all([
    resolveCommit(cwd, defaultLocalRef, gitOpts),
    runGit(
      cwd,
      [
        'for-each-ref',
        '--points-at',
        headCommit,
        '--format=%(refname)',
        'refs/heads',
      ],
      gitOpts,
    ),
  ]);
  if (!pointsAtRes.ok) {
    return false;
  }
  if (localDefaultCommit === headCommit) {
    return true;
  }
  const pointingRefs = pointsAtRes.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (pointingRefs.some((ref) => ref !== defaultLocalRef)) {
    return false;
  }
  if (localDefaultCommit) {
    const ancestor = await runGit(
      cwd,
      ['merge-base', '--is-ancestor', localDefaultCommit, headCommit],
      gitOpts,
    );
    if (!ancestor.ok) return false;
  }
  // A merged feature is an ancestor too, but not on the default branch's first-parent path.
  const mainline = await runGit(
    cwd,
    [
      'rev-list',
      '--first-parent',
      `--max-count=${behindCount + 1}`,
      remoteDefaultCommit,
    ],
    gitOpts,
  );
  return mainline.ok && mainline.stdout.split('\n').includes(headCommit);
}

async function isWorkspaceClean(
  cwd: string,
  gitOpts: GitRunOptions,
): Promise<boolean> {
  const statusRes = await runGit(
    cwd,
    ['status', '--porcelain', '--untracked-files=normal'],
    gitOpts,
  );
  return statusRes.ok && statusRes.stdout.trim().length === 0;
}

function logDiagnostic(
  daemonLog: Pick<DaemonLogger, 'info' | 'warn'> | undefined,
  args: ResolveDefaultWorktreeBaseArgs,
  result: ResolveDefaultWorktreeBaseResult,
): void {
  if (
    !daemonLog ||
    args.explicitBaseRef !== undefined ||
    args.explicitBranch !== undefined
  ) {
    return;
  }
  const { freshness } = result;
  if (result.upgradedToRemoteBase) {
    daemonLog.info('upgraded default worktree base to remote default branch', {
      route: 'POST /session',
      workspaceCwd: args.workspaceCwd,
      headCommit: args.headCommit,
      baseCommit: result.baseCommit,
      baseBranch: result.baseBranch,
      remoteDefaultRef: freshness.remoteDefaultRef,
      behindCount: freshness.behindCount,
      aheadCount: freshness.aheadCount,
      isShallow: freshness.isShallow,
    });
    return;
  }
  if (freshness.unrelatedHistories) {
    daemonLog.warn(
      'worktree base has unrelated histories with remote default branch',
      {
        route: 'POST /session',
        workspaceCwd: args.workspaceCwd,
        headCommit: args.headCommit,
        remoteDefaultRef: freshness.remoteDefaultRef,
        isShallow: freshness.isShallow,
        unrelatedHistories: true,
      },
    );
    return;
  }
  if (freshness.stale) {
    daemonLog.info(
      'worktree base is behind remote default branch; keeping local HEAD',
      {
        route: 'POST /session',
        workspaceCwd: args.workspaceCwd,
        headCommit: args.headCommit,
        currentBranch: args.currentBranch,
        remoteDefaultRef: freshness.remoteDefaultRef,
        behindCount: freshness.behindCount,
        aheadCount: freshness.aheadCount,
        isShallow: freshness.isShallow,
        stale: true,
      },
    );
  }
}

async function hasUnsafePartialCloneLazyFetch(
  workspaceCwd: string,
  gitOpts: GitRunOptions,
): Promise<boolean> {
  const version = await runGit(workspaceCwd, ['--version'], gitOpts);
  if (!version.ok) return false;
  const match = /^git version (\d+)\.(\d+)/.exec(version.stdout.trim());
  if (match) {
    const major = Number(match[1]);
    const minor = Number(match[2]);
    if (major > 2 || (major === 2 && minor >= 45)) return false;
  }
  const extension = await runGit(
    workspaceCwd,
    ['config', '--get', 'extensions.partialclone'],
    gitOpts,
  );
  if (extension.ok && extension.stdout.trim()) return true;
  const filters = await runGit(
    workspaceCwd,
    ['config', '--get-regexp', '^remote\\..*\\.partialclonefilter$'],
    gitOpts,
  );
  if (filters.ok && filters.stdout.trim()) return true;
  const promisors = await runGit(
    workspaceCwd,
    ['config', '--bool', '--get-regexp', '^remote\\..*\\.promisor$'],
    gitOpts,
  );
  return (
    promisors.ok &&
    promisors.stdout
      .split('\n')
      .some((line) => /^remote\..*\.promisor\s+true\s*$/i.test(line))
  );
}

export async function inspectWorktreeBaseFreshness(
  workspaceCwd: string,
  options: InspectWorktreeBaseFreshnessOptions = {},
): Promise<WorktreeBaseFreshness> {
  const gitOpts: GitRunOptions = { env: options.env };
  const suppliedHead = options.headCommit?.trim();
  if (await hasUnsafePartialCloneLazyFetch(workspaceCwd, gitOpts)) {
    const shallowRes = await runGit(
      workspaceCwd,
      ['rev-parse', '--is-shallow-repository'],
      gitOpts,
    );
    return {
      ...(suppliedHead ? { headCommit: suppliedHead } : {}),
      isShallow: shallowRes.ok && shallowRes.stdout.trim() === 'true',
      unrelatedHistories: false,
      stale: false,
    };
  }
  const [resolvedHead, shallowRes, remoteInfo] = await Promise.all([
    suppliedHead
      ? Promise.resolve(suppliedHead)
      : resolveCommit(workspaceCwd, 'HEAD', gitOpts),
    runGit(workspaceCwd, ['rev-parse', '--is-shallow-repository'], gitOpts),
    resolveRemoteDefaultRef(workspaceCwd, gitOpts),
  ]);
  const isShallow = shallowRes.ok && shallowRes.stdout.trim() === 'true';

  if (!resolvedHead || !COMMIT_SHA_RE.test(resolvedHead) || !remoteInfo) {
    return {
      ...(resolvedHead ? { headCommit: resolvedHead } : {}),
      ...(remoteInfo ?? {}),
      isShallow,
      unrelatedHistories: false,
      stale: false,
    };
  }

  if (resolvedHead === remoteInfo.remoteDefaultCommit) {
    return {
      headCommit: resolvedHead,
      ...remoteInfo,
      behindCount: 0,
      aheadCount: 0,
      isShallow,
      unrelatedHistories: false,
      stale: false,
    };
  }

  const mergeBaseRes = await runGit(
    workspaceCwd,
    ['merge-base', resolvedHead, remoteInfo.remoteDefaultCommit],
    gitOpts,
  );
  if (!mergeBaseRes.ok) {
    return {
      headCommit: resolvedHead,
      ...remoteInfo,
      isShallow,
      unrelatedHistories: mergeBaseRes.exitCode === 1,
      stale: false,
    };
  }
  const mergeBase = mergeBaseRes.stdout.trim();
  if (!COMMIT_SHA_RE.test(mergeBase)) {
    return {
      headCommit: resolvedHead,
      ...remoteInfo,
      isShallow,
      unrelatedHistories: false,
      stale: false,
    };
  }

  const countRes = await runGit(
    workspaceCwd,
    [
      'rev-list',
      '--left-right',
      '--count',
      `${resolvedHead}...${remoteInfo.remoteDefaultCommit}`,
    ],
    gitOpts,
  );
  if (!countRes.ok) {
    return {
      headCommit: resolvedHead,
      ...remoteInfo,
      isShallow,
      unrelatedHistories: false,
      stale: false,
    };
  }

  const match = /^(\d+)\s+(\d+)$/.exec(countRes.stdout.trim());
  if (!match) {
    return {
      headCommit: resolvedHead,
      ...remoteInfo,
      isShallow,
      unrelatedHistories: false,
      stale: false,
    };
  }

  const aheadCount = Number(match[1]);
  const behindCount = Number(match[2]);
  if (aheadCount === 0 && mergeBase !== resolvedHead) {
    return {
      headCommit: resolvedHead,
      ...remoteInfo,
      isShallow,
      unrelatedHistories: false,
      stale: false,
    };
  }

  return {
    headCommit: resolvedHead,
    ...remoteInfo,
    behindCount,
    aheadCount,
    isShallow,
    unrelatedHistories: false,
    stale: behindCount >= 1,
  };
}

export async function resolveDefaultWorktreeBase(
  args: ResolveDefaultWorktreeBaseArgs,
): Promise<ResolveDefaultWorktreeBaseResult> {
  const gitOpts: GitRunOptions = { env: args.env };
  if (args.explicitBaseRef !== undefined || args.explicitBranch !== undefined) {
    return {
      baseCommit: args.headCommit,
      baseBranch: args.currentBranch,
      upgradedToRemoteBase: false,
      carryDirtyState: args.explicitBaseRef === undefined,
      freshness: {
        isShallow: false,
        unrelatedHistories: false,
        stale: false,
      },
    };
  }
  const freshness = await inspectWorktreeBaseFreshness(args.workspaceCwd, {
    headCommit: args.headCommit,
    env: args.env,
  });

  const keepLocal = (): ResolveDefaultWorktreeBaseResult => {
    const result: ResolveDefaultWorktreeBaseResult = {
      baseCommit: args.headCommit,
      baseBranch: args.currentBranch,
      upgradedToRemoteBase: false,
      carryDirtyState: true,
      freshness,
    };
    logDiagnostic(args.daemonLog, args, result);
    return result;
  };

  if (
    !COMMIT_SHA_RE.test(args.headCommit) ||
    !freshness.remoteDefaultCommit ||
    !freshness.remoteDefaultBranch ||
    freshness.unrelatedHistories ||
    freshness.aheadCount !== 0 ||
    typeof freshness.behindCount !== 'number' ||
    freshness.behindCount <= 0 ||
    freshness.remoteDefaultCommit === args.headCommit
  ) {
    return keepLocal();
  }

  const onDefault = await isOnDefaultBranchOrOldDefaultDetached(
    args.workspaceCwd,
    args.headCommit,
    freshness.remoteDefaultBranch,
    freshness.remoteDefaultCommit,
    freshness.behindCount,
    gitOpts,
  );
  if (!onDefault || (await probeExistingGitIndexLock(args.workspaceCwd))) {
    return keepLocal();
  }

  const clean = await isWorkspaceClean(args.workspaceCwd, gitOpts);
  if (!clean) {
    return keepLocal();
  }

  const upgraded: ResolveDefaultWorktreeBaseResult = {
    baseCommit: freshness.remoteDefaultCommit,
    baseBranch: freshness.remoteDefaultBranch,
    upgradedToRemoteBase: true,
    carryDirtyState: false,
    freshness,
  };
  logDiagnostic(args.daemonLog, args, upgraded);
  return upgraded;
}

export interface SessionWorktreeBaseResolution {
  readonly worktreeBaseBranch?: string;
  readonly worktreeBaseCommit?: string;
  readonly createBaseRef?: string;
  readonly carryDirtyState: boolean;
}

export async function resolveSessionWorktreeBase(args: {
  workspaceCwd: string;
  headCommit?: string;
  baseBranch?: string;
  explicitBaseRef?: string;
  resolvedBaseCommit?: string;
  explicitBranch?: string;
  env?: Readonly<NodeJS.ProcessEnv>;
  daemonLog?: DaemonLogger;
}): Promise<SessionWorktreeBaseResolution> {
  const defaultBase =
    args.explicitBaseRef === undefined && args.headCommit
      ? await resolveDefaultWorktreeBase({
          workspaceCwd: args.workspaceCwd,
          headCommit: args.headCommit,
          currentBranch: args.baseBranch,
          explicitBranch: args.explicitBranch,
          env: args.env,
          daemonLog: args.daemonLog,
        })
      : undefined;
  const worktreeBaseBranch = defaultBase?.baseBranch ?? args.baseBranch;
  const worktreeBaseCommit =
    args.resolvedBaseCommit ?? defaultBase?.baseCommit ?? args.headCommit;
  return {
    worktreeBaseBranch,
    worktreeBaseCommit,
    createBaseRef:
      args.resolvedBaseCommit ??
      (defaultBase?.upgradedToRemoteBase
        ? worktreeBaseCommit
        : args.baseBranch),
    carryDirtyState: defaultBase?.carryDirtyState ?? false,
  };
}
