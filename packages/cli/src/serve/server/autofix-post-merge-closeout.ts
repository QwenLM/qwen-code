/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { updateSessionPrStates } from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import {
  gitEnv,
  gitRemoteEnv,
} from '@qwen-code/qwen-code-core/utils/git-branches.js';
import { NO_EXEC_CONFIG } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import { listGitWorktrees } from '@qwen-code/qwen-code-core/utils/git-worktrees.js';
import {
  execTrackedGhSubprocess,
  ghEnv,
  ghErrorMessage,
  pullRequestViewUrl,
  resolveGhBinary,
  sanitizeBoundedText,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import type { AutofixPrOnMergedMode } from './pr-watch-config.js';
import type { SessionArchiveCoordinator } from './session-archive.js';
import { invalidateWorkspaceSessionListCache } from './session-list.js';

const execFileAsync = promisify(execFile);

const GIT_OP_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 10 * 1024 * 1024;
const GH_THREADS_TIMEOUT_MS = 15_000;
const GH_THREADS_MAX_PAGES = 10;
const GH_THREADS_MAX_BUFFER = 16 * 1024 * 1024;
const OID_HEX_RE = /^[0-9a-f]{40}$/i;
const SAFE_BRANCH_PUNCT_RE = /^[^~^:?*[\]\\]+$/;
const PULL_REQUEST_PATH_RE =
  /^\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)(?:\/|$)/i;

function isSafeBranchName(branch: string): boolean {
  if (!branch || branch.startsWith('-') || !SAFE_BRANCH_PUNCT_RE.test(branch)) {
    return false;
  }
  for (let i = 0; i < branch.length; i += 1) {
    const code = branch.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return false;
    }
  }
  return true;
}

const UNRESOLVED_THREADS_QUERY = `
query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          comments(first: 1) {
            nodes {
              author {
                login
              }
              body
              createdAt
              url
              pullRequestReview {
                state
              }
            }
          }
        }
      }
    }
  }
}
`;

export interface UnresolvedReviewThreadSummary {
  id: string;
  isOutdated: boolean;
  path?: string;
  line?: number;
  author?: string;
  bodyPreview?: string;
  createdAt?: string;
  url?: string;
}

export type UnresolvedReviewThreadsFetchResult =
  | {
      status: 'ok';
      threads: UnresolvedReviewThreadSummary[];
      truncated: boolean;
    }
  | {
      status: 'error';
      error: string;
    };

export interface PostMergeBindingSyncResult {
  status: 'updated' | 'unchanged' | 'skipped' | 'error';
  reason?: string;
}

export interface PostMergeWorktreeCloseoutResult {
  status: 'detached' | 'skipped' | 'refused' | 'error';
  reason?: string;
  worktreePath?: string;
  previousBranch?: string;
  pinnedOid?: string;
  detachedTarget?: string;
  detachedOid?: string;
}

export interface PostMergeBranchCleanupResult {
  status: 'advised' | 'deleted' | 'skipped' | 'refused' | 'error';
  reason?: string;
  branch?: string;
  pinnedOid?: string;
  suggestedCommand?: string;
  remoteDeleted?: boolean;
  remoteCleanupReason?: string;
}

export interface AutofixPostMergeCloseoutReport {
  prKey: string;
  prNumber: number;
  prUrl: string;
  sessionId: string;
  workspaceCwd: string;
  mode: AutofixPrOnMergedMode;
  observedAt: string;
  unresolvedThreadsStatus: 'ok' | 'error';
  unresolvedThreads: UnresolvedReviewThreadSummary[];
  unresolvedThreadsTruncated: boolean;
  unresolvedThreadsError?: string;
  bindingSync: PostMergeBindingSyncResult;
  worktreeCloseout: PostMergeWorktreeCloseoutResult;
  branchCleanup: PostMergeBranchCleanupResult;
  summary: string;
}

export interface AutofixPostMergeCloseoutInput {
  prKey: string;
  prNumber: number;
  prUrl: string;
  sessionId: string;
  workspaceCwd: string;
  /** Optional dedicated worktree path if distinct from `workspaceCwd`. */
  worktreePath?: string;
  headRefName?: string;
  baseRefName?: string;
  /**
   * The PR head commit observed when it merged. `safe_closeout` requires this
   * to match the local branch tip before detaching or deleting anything.
   */
  expectedHeadSha?: string;
  mode: AutofixPrOnMergedMode;
  deleteMergedBranch?: boolean;
}

export interface AutofixPostMergeCloseoutDeps {
  runtime: WorkspaceRuntime;
  archiveCoordinator?: SessionArchiveCoordinator;
  /** Working directory for `gh` calls (e.g. daemon watch dir or workspaceCwd). */
  ghCwd?: string;
  /** Optional test seam overriding GitHub GraphQL review-thread enumeration. */
  listUnresolvedReviewThreads?: (input: {
    prUrl: string;
    cwd: string;
    env?: Readonly<Record<string, string | undefined>>;
    signal?: AbortSignal;
  }) => Promise<UnresolvedReviewThreadsFetchResult>;
  now?: () => number;
  log?: (message: string) => void;
  signal?: AbortSignal;
}

interface ParsedWorktreeEntry {
  path: string;
  canonicalPath: string;
  branch?: string;
  detached: boolean;
  isMain: boolean;
}

function canonicalFsPath(
  target: string,
  platform: NodeJS.Platform = process.platform,
): string {
  let resolved: string;
  try {
    resolved = realpathSync.native(target);
  } catch {
    resolved = path.resolve(target);
  }
  const normalized = resolved.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * Lists worktrees with `git worktree list --porcelain -z` via the core helper,
 * so paths containing newlines cannot forge record or field boundaries.
 */
async function listWorktreeEntries(
  cwd: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
): Promise<ParsedWorktreeEntry[]> {
  const entries = await listGitWorktrees(cwd, env);
  return entries.map((entry) => ({
    path: entry.path,
    canonicalPath: canonicalFsPath(entry.path),
    ...(entry.branch ? { branch: entry.branch } : {}),
    detached: entry.detached,
    isMain: entry.isMain,
  }));
}

function isProtectedBaseBranch(branch: string, baseRefName?: string): boolean {
  const lower = branch.toLowerCase();
  if (lower === 'main' || lower === 'master') return true;
  if (baseRefName && branch === baseRefName) return true;
  return false;
}

function extractGraphqlErrorMessages(errors: unknown): string[] {
  if (!Array.isArray(errors)) return [];
  const messages: string[] = [];
  for (const error of errors) {
    if (
      error !== null &&
      typeof error === 'object' &&
      typeof (error as Record<string, unknown>)['message'] === 'string'
    ) {
      const message = sanitizeBoundedText(
        (error as Record<string, unknown>)['message'] as string,
        240,
      );
      if (message) messages.push(message);
    }
  }
  return messages;
}

function extractGraphqlErrorFromStdout(stdout: string): string | undefined {
  try {
    const parsed = JSON.parse(stdout) as unknown;
    if (parsed === null || typeof parsed !== 'object') return undefined;
    const messages = extractGraphqlErrorMessages(
      (parsed as Record<string, unknown>)['errors'],
    );
    return messages.length > 0 ? messages.join('; ') : undefined;
  } catch {
    return undefined;
  }
}

function parseUnresolvedReviewThreadsPage(raw: string): {
  threads: UnresolvedReviewThreadSummary[];
  hasNextPage: boolean;
  endCursor?: string;
} {
  const parsed = JSON.parse(raw) as unknown;
  if (parsed === null || typeof parsed !== 'object') {
    throw new Error('gh api graphql returned invalid JSON payload');
  }
  const envelope = parsed as Record<string, unknown>;
  if (Array.isArray(envelope['errors']) && envelope['errors'].length > 0) {
    const messages = extractGraphqlErrorMessages(envelope['errors']);
    throw new Error(
      messages.length > 0
        ? `gh api graphql returned GraphQL errors: ${messages.join('; ')}`
        : 'gh api graphql returned GraphQL errors',
    );
  }
  const data = envelope['data'] as Record<string, unknown> | undefined;
  const repo = data?.['repository'] as Record<string, unknown> | undefined;
  const pr = repo?.['pullRequest'] as Record<string, unknown> | undefined;
  const reviewThreads = pr?.['reviewThreads'] as
    | Record<string, unknown>
    | undefined;
  if (!reviewThreads || typeof reviewThreads !== 'object') {
    throw new Error('gh api graphql omitted pullRequest.reviewThreads');
  }
  const rawNodes = reviewThreads['nodes'];
  if (!Array.isArray(rawNodes)) {
    throw new Error('gh api graphql returned non-array reviewThreads.nodes');
  }

  const threads: UnresolvedReviewThreadSummary[] = [];
  for (const node of rawNodes) {
    if (node === null || typeof node !== 'object') continue;
    const record = node as Record<string, unknown>;
    if (record['isResolved'] !== false) continue;
    const id = record['id'];
    if (typeof id !== 'string' || id.length === 0) continue;

    const commentsContainer = record['comments'] as
      | Record<string, unknown>
      | undefined;
    const commentNodes = Array.isArray(commentsContainer?.['nodes'])
      ? commentsContainer['nodes']
      : [];
    const firstComment =
      commentNodes[0] !== null && typeof commentNodes[0] === 'object'
        ? (commentNodes[0] as Record<string, unknown>)
        : undefined;
    const reviewNode =
      firstComment?.['pullRequestReview'] !== null &&
      typeof firstComment?.['pullRequestReview'] === 'object'
        ? (firstComment['pullRequestReview'] as Record<string, unknown>)
        : undefined;
    if (reviewNode?.['state'] === 'PENDING') {
      continue;
    }

    const authorObj =
      firstComment?.['author'] !== null &&
      typeof firstComment?.['author'] === 'object'
        ? (firstComment['author'] as Record<string, unknown>)
        : undefined;
    const rawAuthor = authorObj?.['login'];
    const author =
      typeof rawAuthor === 'string' && rawAuthor.length > 0
        ? sanitizeBoundedText(rawAuthor, 100)
        : undefined;
    const rawPath = record['path'];
    const filePath =
      typeof rawPath === 'string' && rawPath.length > 0
        ? sanitizeBoundedText(rawPath, 512)
        : undefined;
    const rawLine = record['line'];
    const line =
      typeof rawLine === 'number' && Number.isInteger(rawLine) && rawLine > 0
        ? rawLine
        : undefined;
    const rawBody = firstComment?.['body'];
    const bodyPreview =
      typeof rawBody === 'string' && rawBody.trim().length > 0
        ? sanitizeBoundedText(rawBody, 240)
        : undefined;
    const rawCreatedAt = firstComment?.['createdAt'];
    const createdAt =
      typeof rawCreatedAt === 'string' && rawCreatedAt.length <= 64
        ? rawCreatedAt
        : undefined;
    const rawUrl = firstComment?.['url'];
    const url =
      typeof rawUrl === 'string' && rawUrl.length <= 2048 ? rawUrl : undefined;

    threads.push({
      id: sanitizeBoundedText(id, 256),
      isOutdated: record['isOutdated'] === true,
      ...(filePath ? { path: filePath } : {}),
      ...(line !== undefined ? { line } : {}),
      ...(author ? { author } : {}),
      ...(bodyPreview ? { bodyPreview } : {}),
      ...(createdAt ? { createdAt } : {}),
      ...(url ? { url } : {}),
    });
  }

  const pageInfo = reviewThreads['pageInfo'] as
    | Record<string, unknown>
    | undefined;
  if (!pageInfo || typeof pageInfo !== 'object') {
    throw new Error('gh api graphql omitted reviewThreads.pageInfo');
  }
  if (typeof pageInfo['hasNextPage'] !== 'boolean') {
    throw new Error(
      'gh api graphql returned non-boolean reviewThreads.pageInfo.hasNextPage',
    );
  }
  const hasNextPage = pageInfo['hasNextPage'] === true;
  const rawCursor = pageInfo['endCursor'];
  const endCursor =
    typeof rawCursor === 'string' && rawCursor.length > 0
      ? rawCursor
      : undefined;

  return { threads, hasNextPage, endCursor };
}

/**
 * Re-enumerates unresolved GitHub review threads for a merged PR via GraphQL.
 * Failures are returned explicitly so callers never misinterpret a query error
 * as zero unresolved threads.
 */
export async function fetchUnresolvedReviewThreads(input: {
  prUrl: string;
  cwd: string;
  env?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
}): Promise<UnresolvedReviewThreadsFetchResult> {
  const canonical = pullRequestViewUrl(input.prUrl);
  if (!canonical) {
    return { status: 'error', error: 'Invalid GitHub pull request URL' };
  }
  const parsedUrl = new URL(canonical);
  const pathMatch = PULL_REQUEST_PATH_RE.exec(parsedUrl.pathname);
  if (!pathMatch) {
    return {
      status: 'error',
      error: 'Unable to parse pull request coordinates',
    };
  }
  const owner = pathMatch[1]!;
  const repo = pathMatch[2]!;
  const prNumber = Number(pathMatch[3]!);

  const hasPort = parsedUrl.port.length > 0;
  const hostArgs = hasPort ? [] : ['--hostname', parsedUrl.hostname];
  const baseEnv = ghEnv(
    hasPort ? { ...(input.env ?? {}), GH_HOST: parsedUrl.host } : input.env,
  );
  const ghBinary = resolveGhBinary(baseEnv, input.cwd);

  const collected: UnresolvedReviewThreadSummary[] = [];
  let cursor: string | undefined;
  let truncated = false;

  for (let page = 0; page < GH_THREADS_MAX_PAGES; page += 1) {
    const args = [
      'api',
      'graphql',
      ...hostArgs,
      '-f',
      `query=${UNRESOLVED_THREADS_QUERY}`,
      '-f',
      `owner=${owner}`,
      '-f',
      `repo=${repo}`,
      '-F',
      `number=${prNumber}`,
    ];
    if (cursor !== undefined) {
      args.push('-f', `cursor=${cursor}`);
    }

    const res = await execTrackedGhSubprocess(ghBinary, args, {
      cwd: input.cwd,
      timeout: GH_THREADS_TIMEOUT_MS,
      maxBuffer: GH_THREADS_MAX_BUFFER,
      env: baseEnv,
      signal: input.signal,
    });
    if (res.error) {
      return {
        status: 'error',
        error:
          extractGraphqlErrorFromStdout(res.stdout) ??
          ghErrorMessage(res.error, 'gh api graphql', GH_THREADS_TIMEOUT_MS),
      };
    }
    let decoded: ReturnType<typeof parseUnresolvedReviewThreadsPage>;
    try {
      decoded = parseUnresolvedReviewThreadsPage(res.stdout);
    } catch (error) {
      return {
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
      };
    }

    collected.push(...decoded.threads);
    if (!decoded.hasNextPage) {
      return { status: 'ok', threads: collected, truncated: false };
    }
    if (!decoded.endCursor) {
      return { status: 'ok', threads: collected, truncated: true };
    }
    cursor = decoded.endCursor;
    if (page === GH_THREADS_MAX_PAGES - 1) {
      truncated = true;
    }
  }

  return { status: 'ok', threads: collected, truncated };
}

async function runGit(
  cwd: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> | undefined,
  remote = false,
): Promise<string> {
  const { stdout } = await execFileAsync('git', [...NO_EXEC_CONFIG, ...args], {
    cwd,
    timeout: GIT_OP_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
    windowsHide: true,
    encoding: 'utf8',
    env: remote ? gitRemoteEnv(env) : gitEnv(env),
  });
  return stdout;
}

export async function resolvePersistedSessionWorktreePath(
  runtime: WorkspaceRuntime,
  sessionId: string,
): Promise<string | undefined> {
  if (!runtime.trusted) return undefined;
  try {
    const service = createWorkspaceRuntimeSessionService(runtime);
    const location = await service.getSessionLocation(sessionId);
    if (location === 'conflict' || location === undefined) return undefined;
    const sidecarPath = service.getWorktreeSessionPathForArchiveState(
      sessionId,
      location,
    );
    if (!existsSync(sidecarPath)) return undefined;
    const { readWorktreeSession } = await import(
      '@qwen-code/qwen-code-core/services/worktreeSessionService.js'
    );
    const session = await readWorktreeSession(sidecarPath);
    if (!session?.worktreePath) return undefined;
    if (
      session.workspaceCwd !== undefined &&
      canonicalFsPath(session.workspaceCwd) !==
        canonicalFsPath(runtime.workspaceCwd)
    ) {
      return undefined;
    }
    return session.worktreePath;
  } catch {
    return undefined;
  }
}

async function syncMergedBinding(
  runtime: WorkspaceRuntime,
  sessionId: string,
  prNumber: number,
  prUrl: string,
  archiveCoordinator?: SessionArchiveCoordinator,
): Promise<PostMergeBindingSyncResult> {
  try {
    runtime.generationGuard?.assertOpen();
    const service = createWorkspaceRuntimeSessionService(runtime);
    const location = await service.getSessionLocation(sessionId);
    if (location === 'conflict' || location === undefined) {
      return { status: 'skipped', reason: 'session_not_found' };
    }
    const prPath = service.getPrSessionPathForArchiveState(sessionId, location);
    if (!existsSync(prPath)) {
      return { status: 'skipped', reason: 'pr_sidecar_absent' };
    }
    const commit = async (): Promise<number> =>
      updateSessionPrStates(
        prPath,
        new Map([[prNumber, { url: prUrl, state: 'merged', activity: null }]]),
        {
          assertCanCommit: () => {
            runtime.generationGuard?.assertOpen();
            if (!existsSync(prPath)) {
              throw new Error(`session PR sidecar vanished: ${prPath}`);
            }
          },
        },
      );
    const updated = await (archiveCoordinator
      ? archiveCoordinator.runSharedMany([sessionId], commit)
      : commit());
    if (updated > 0) {
      runtime.generationGuard?.assertOpen();
      invalidateWorkspaceSessionListCache({
        runtimeBaseDir: runtime.sessionRuntimeBaseDir,
        workspaceCwd: runtime.workspaceCwd,
        archiveStates: ['active', 'archived'],
      });
      runtime.bridge.markSessionCatalogChanged();
      return { status: 'updated' };
    }
    return { status: 'unchanged' };
  } catch (error) {
    return {
      status: 'error',
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

async function performSafeWorktreeCloseout(
  input: AutofixPostMergeCloseoutInput,
  runtime: WorkspaceRuntime,
): Promise<{
  worktreeCloseout: PostMergeWorktreeCloseoutResult;
  branchCleanup: PostMergeBranchCleanupResult;
}> {
  if (input.mode !== 'safe_closeout') {
    return {
      worktreeCloseout: { status: 'skipped', reason: 'notify_only' },
      branchCleanup: { status: 'skipped', reason: 'notify_only' },
    };
  }
  if (!runtime.trusted) {
    return {
      worktreeCloseout: { status: 'refused', reason: 'workspace_untrusted' },
      branchCleanup: { status: 'skipped', reason: 'workspace_untrusted' },
    };
  }
  try {
    runtime.generationGuard?.assertOpen();
  } catch {
    return {
      worktreeCloseout: {
        status: 'refused',
        reason: 'workspace_generation_closed',
      },
      branchCleanup: {
        status: 'skipped',
        reason: 'workspace_generation_closed',
      },
    };
  }

  const targetPath = input.worktreePath ?? input.workspaceCwd;
  if (!targetPath || !existsSync(targetPath)) {
    return {
      worktreeCloseout: {
        status: 'refused',
        reason: 'worktree_missing',
        worktreePath: targetPath,
      },
      branchCleanup: { status: 'skipped', reason: 'worktree_missing' },
    };
  }

  const env = runtime.env.effectiveEnv;
  const canonicalTarget = canonicalFsPath(targetPath);

  try {
    // `--show-prefix` prints an empty line at the toplevel and a relative
    // subpath below it; unlike `--show-toplevel` it cannot be mangled by a
    // newline in the worktree path.
    const prefix = (
      await runGit(targetPath, ['rev-parse', '--show-prefix'], env)
    ).trim();
    if (prefix.length > 0) {
      return {
        worktreeCloseout: {
          status: 'refused',
          reason: 'not_worktree_root',
          worktreePath: targetPath,
        },
        branchCleanup: { status: 'skipped', reason: 'not_worktree_root' },
      };
    }
  } catch {
    return {
      worktreeCloseout: {
        status: 'refused',
        reason: 'not_a_git_worktree',
        worktreePath: targetPath,
      },
      branchCleanup: { status: 'skipped', reason: 'not_a_git_worktree' },
    };
  }

  let worktrees: ParsedWorktreeEntry[];
  try {
    worktrees = await listWorktreeEntries(targetPath, env);
  } catch (error) {
    return {
      worktreeCloseout: {
        status: 'error',
        reason: `git worktree list failed: ${error instanceof Error ? error.message : String(error)}`,
        worktreePath: targetPath,
      },
      branchCleanup: { status: 'skipped', reason: 'worktree_list_failed' },
    };
  }

  const targetIndex = worktrees.findIndex(
    (entry) => entry.canonicalPath === canonicalTarget,
  );
  if (targetIndex < 0) {
    return {
      worktreeCloseout: {
        status: 'refused',
        reason: 'worktree_not_registered',
        worktreePath: targetPath,
      },
      branchCleanup: { status: 'skipped', reason: 'worktree_not_registered' },
    };
  }
  if (targetIndex === 0 || worktrees[targetIndex]?.isMain) {
    return {
      worktreeCloseout: {
        status: 'refused',
        reason: 'main_checkout_refused',
        worktreePath: targetPath,
      },
      branchCleanup: { status: 'skipped', reason: 'main_checkout_refused' },
    };
  }

  let currentBranch: string;
  try {
    currentBranch = (
      await runGit(
        targetPath,
        ['symbolic-ref', '--quiet', '--short', 'HEAD'],
        env,
      )
    ).trim();
  } catch {
    return {
      worktreeCloseout: {
        status: 'skipped',
        reason: 'already_detached',
        worktreePath: targetPath,
      },
      branchCleanup: { status: 'skipped', reason: 'already_detached' },
    };
  }

  const baseBranch = (input.baseRefName?.trim() || 'main').replace(
    /^refs\/heads\//,
    '',
  );
  if (!isSafeBranchName(baseBranch)) {
    return {
      worktreeCloseout: {
        status: 'refused',
        reason: 'invalid_base_ref',
        worktreePath: targetPath,
        previousBranch: currentBranch,
      },
      branchCleanup: { status: 'skipped', reason: 'invalid_base_ref' },
    };
  }

  if (isProtectedBaseBranch(currentBranch, baseBranch)) {
    return {
      worktreeCloseout: {
        status: 'refused',
        reason: 'protected_base_branch',
        worktreePath: targetPath,
        previousBranch: currentBranch,
      },
      branchCleanup: { status: 'skipped', reason: 'protected_base_branch' },
    };
  }

  const expectedHeadBranch = input.headRefName
    ?.trim()
    .replace(/^refs\/heads\//, '');
  if (expectedHeadBranch && currentBranch !== expectedHeadBranch) {
    return {
      worktreeCloseout: {
        status: 'refused',
        reason: 'branch_mismatch',
        worktreePath: targetPath,
        previousBranch: currentBranch,
      },
      branchCleanup: { status: 'skipped', reason: 'branch_mismatch' },
    };
  }

  let pinnedOid: string;
  try {
    pinnedOid = (
      await runGit(
        targetPath,
        ['rev-parse', '--verify', `refs/heads/${currentBranch}`],
        env,
      )
    ).trim();
    if (!OID_HEX_RE.test(pinnedOid)) {
      throw new Error('non-hex branch oid');
    }
  } catch {
    return {
      worktreeCloseout: {
        status: 'refused',
        reason: 'branch_oid_unresolvable',
        worktreePath: targetPath,
        previousBranch: currentBranch,
      },
      branchCleanup: { status: 'skipped', reason: 'branch_oid_unresolvable' },
    };
  }

  const expectedHeadSha = input.expectedHeadSha?.trim().toLowerCase();
  if (!expectedHeadSha || !OID_HEX_RE.test(expectedHeadSha)) {
    return {
      worktreeCloseout: {
        status: 'refused',
        reason: 'pr_head_sha_missing',
        worktreePath: targetPath,
        previousBranch: currentBranch,
        pinnedOid,
      },
      branchCleanup: { status: 'skipped', reason: 'pr_head_sha_missing' },
    };
  }
  if (pinnedOid.toLowerCase() !== expectedHeadSha) {
    return {
      worktreeCloseout: {
        status: 'refused',
        reason: 'branch_not_at_merged_head',
        worktreePath: targetPath,
        previousBranch: currentBranch,
        pinnedOid,
      },
      branchCleanup: {
        status: 'skipped',
        reason: 'branch_not_at_merged_head',
      },
    };
  }

  try {
    const statusOut = await runGit(
      targetPath,
      [
        '--no-optional-locks',
        'status',
        '--porcelain=v1',
        '--untracked-files=all',
      ],
      env,
    );
    if (statusOut.trim().length > 0) {
      return {
        worktreeCloseout: {
          status: 'refused',
          reason: 'dirty_worktree',
          worktreePath: targetPath,
          previousBranch: currentBranch,
        },
        branchCleanup: { status: 'skipped', reason: 'dirty_worktree' },
      };
    }
  } catch (error) {
    return {
      worktreeCloseout: {
        status: 'error',
        reason: `git status failed: ${error instanceof Error ? error.message : String(error)}`,
        worktreePath: targetPath,
        previousBranch: currentBranch,
      },
      branchCleanup: { status: 'skipped', reason: 'git_status_failed' },
    };
  }

  try {
    await runGit(targetPath, ['check-ref-format', '--branch', baseBranch], env);
  } catch {
    return {
      worktreeCloseout: {
        status: 'refused',
        reason: 'invalid_base_ref',
        worktreePath: targetPath,
        previousBranch: currentBranch,
      },
      branchCleanup: { status: 'skipped', reason: 'invalid_base_ref' },
    };
  }

  // Explicit destination so narrowed/single-branch clones still materialize
  // refs/remotes/origin/<base> even when remote.origin.fetch excludes it.
  try {
    await runGit(
      targetPath,
      [
        'fetch',
        '--no-tags',
        'origin',
        `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`,
      ],
      env,
      true,
    );
  } catch {
    return {
      worktreeCloseout: {
        status: 'error',
        reason: 'base_fetch_failed',
        worktreePath: targetPath,
        previousBranch: currentBranch,
        pinnedOid,
      },
      branchCleanup: { status: 'skipped', reason: 'base_fetch_failed' },
    };
  }

  const remoteBaseRef = `refs/remotes/origin/${baseBranch}`;
  let baseOid: string;
  try {
    baseOid = (
      await runGit(targetPath, ['rev-parse', '--verify', remoteBaseRef], env)
    ).trim();
    if (!OID_HEX_RE.test(baseOid)) {
      throw new Error('non-hex base oid');
    }
  } catch {
    return {
      worktreeCloseout: {
        status: 'refused',
        reason: 'base_ref_not_found',
        worktreePath: targetPath,
        previousBranch: currentBranch,
        pinnedOid,
      },
      branchCleanup: { status: 'skipped', reason: 'base_ref_not_found' },
    };
  }

  // Re-verify generation before mutating HEAD; keep its refusal distinct from
  // git checkout failures.
  try {
    runtime.generationGuard?.assertOpen();
  } catch {
    return {
      worktreeCloseout: {
        status: 'refused',
        reason: 'workspace_generation_closed',
        worktreePath: targetPath,
        previousBranch: currentBranch,
        pinnedOid,
      },
      branchCleanup: {
        status: 'skipped',
        reason: 'workspace_generation_closed',
      },
    };
  }
  try {
    const recheckStatus = await runGit(
      targetPath,
      [
        '--no-optional-locks',
        'status',
        '--porcelain=v1',
        '--untracked-files=all',
      ],
      env,
    );
    if (recheckStatus.trim().length > 0) {
      return {
        worktreeCloseout: {
          status: 'refused',
          reason: 'dirty_worktree',
          worktreePath: targetPath,
          previousBranch: currentBranch,
          pinnedOid,
        },
        branchCleanup: { status: 'skipped', reason: 'dirty_worktree' },
      };
    }
    // Pin the exact resolved OID so a concurrent ref advance cannot fail the
    // post-checkout comparison after a successful detach.
    await runGit(targetPath, ['checkout', '--detach', baseOid], env);
  } catch (error) {
    return {
      worktreeCloseout: {
        status: 'error',
        reason: `git checkout --detach failed: ${error instanceof Error ? error.message : String(error)}`,
        worktreePath: targetPath,
        previousBranch: currentBranch,
        pinnedOid,
      },
      branchCleanup: { status: 'skipped', reason: 'detach_failed' },
    };
  }

  // Independently verify detached HEAD and target OID.
  let detachedOid: string;
  try {
    const stillOnBranch = await runGit(
      targetPath,
      ['symbolic-ref', '--quiet', 'HEAD'],
      env,
    )
      .then(() => true)
      .catch(() => false);
    if (stillOnBranch) {
      return {
        worktreeCloseout: {
          status: 'error',
          reason: 'detach_verification_failed',
          worktreePath: targetPath,
          previousBranch: currentBranch,
          pinnedOid,
        },
        branchCleanup: {
          status: 'skipped',
          reason: 'detach_verification_failed',
        },
      };
    }
    detachedOid = (await runGit(targetPath, ['rev-parse', 'HEAD'], env)).trim();
    if (detachedOid !== baseOid) {
      return {
        worktreeCloseout: {
          status: 'error',
          reason: 'detach_oid_mismatch',
          worktreePath: targetPath,
          previousBranch: currentBranch,
          pinnedOid,
          detachedOid,
        },
        branchCleanup: {
          status: 'skipped',
          reason: 'detach_oid_mismatch',
        },
      };
    }
  } catch (error) {
    return {
      worktreeCloseout: {
        status: 'error',
        reason: `post-detach HEAD verification failed: ${error instanceof Error ? error.message : String(error)}`,
        worktreePath: targetPath,
        previousBranch: currentBranch,
        pinnedOid,
      },
      branchCleanup: {
        status: 'skipped',
        reason: 'detach_verification_failed',
      },
    };
  }

  const worktreeCloseout: PostMergeWorktreeCloseoutResult = {
    status: 'detached',
    worktreePath: targetPath,
    previousBranch: currentBranch,
    pinnedOid,
    detachedTarget: `origin/${baseBranch}`,
    detachedOid,
  };

  const suggestedCommand = `git update-ref -d refs/heads/${currentBranch} ${pinnedOid}`;
  if (!input.deleteMergedBranch) {
    return {
      worktreeCloseout,
      branchCleanup: {
        status: 'advised',
        branch: currentBranch,
        pinnedOid,
        suggestedCommand,
      },
    };
  }

  try {
    runtime.generationGuard?.assertOpen();
  } catch {
    return {
      worktreeCloseout,
      branchCleanup: {
        status: 'refused',
        reason: 'workspace_generation_closed',
        branch: currentBranch,
        pinnedOid,
        suggestedCommand,
      },
    };
  }

  // Independent post-detach verification before deleting the local branch.
  try {
    const postWorktrees = await listWorktreeEntries(targetPath, env);
    const branchRef = `refs/heads/${currentBranch}`;
    if (postWorktrees.some((wt) => wt.branch === currentBranch)) {
      return {
        worktreeCloseout,
        branchCleanup: {
          status: 'refused',
          reason: 'branch_checked_out_in_other_worktree',
          branch: currentBranch,
          pinnedOid,
          suggestedCommand,
        },
      };
    }
    const latestOid = (
      await runGit(targetPath, ['rev-parse', '--verify', branchRef], env)
    ).trim();
    if (latestOid !== pinnedOid) {
      return {
        worktreeCloseout,
        branchCleanup: {
          status: 'refused',
          reason: 'branch_oid_moved',
          branch: currentBranch,
          pinnedOid,
          suggestedCommand,
        },
      };
    }

    // Atomic OID-pinned local ref deletion: fails if the branch moved.
    await runGit(targetPath, ['update-ref', '-d', branchRef, pinnedOid], env);

    const stillExists = await runGit(
      targetPath,
      ['rev-parse', '--verify', '--quiet', branchRef],
      env,
    )
      .then(() => true)
      .catch(() => false);
    if (stillExists) {
      return {
        worktreeCloseout,
        branchCleanup: {
          status: 'error',
          reason: 'local_branch_delete_verification_failed',
          branch: currentBranch,
          pinnedOid,
          suggestedCommand,
        },
      };
    }

    let remoteDeleted = false;
    let remoteCleanupReason: string | undefined;
    try {
      const remoteBefore = (
        await runGit(
          targetPath,
          ['ls-remote', '--heads', 'origin', branchRef],
          env,
          true,
        )
      ).trim();
      if (remoteBefore.length === 0) {
        remoteCleanupReason = 'remote_branch_absent';
      } else {
        const remoteOid = remoteBefore.split(/\s+/)[0]?.trim() ?? '';
        if (remoteOid !== pinnedOid) {
          remoteCleanupReason = 'remote_oid_mismatch';
        } else {
          try {
            runtime.generationGuard?.assertOpen();
          } catch {
            return {
              worktreeCloseout,
              branchCleanup: {
                status: 'refused',
                reason: 'workspace_generation_closed',
                branch: currentBranch,
                pinnedOid,
                suggestedCommand,
              },
            };
          }
          await runGit(
            targetPath,
            [
              'push',
              '--no-verify',
              'origin',
              `--force-with-lease=${branchRef}:${pinnedOid}`,
              `:${branchRef}`,
            ],
            env,
            true,
          );
          const remoteAfter = (
            await runGit(
              targetPath,
              ['ls-remote', '--heads', 'origin', branchRef],
              env,
              true,
            )
          ).trim();
          remoteDeleted = remoteAfter.length === 0;
          if (!remoteDeleted) {
            remoteCleanupReason = 'remote_delete_verification_failed';
          }
        }
      }
    } catch {
      remoteCleanupReason = 'remote_cleanup_failed';
    }

    return {
      worktreeCloseout,
      branchCleanup: {
        status: 'deleted',
        branch: currentBranch,
        pinnedOid,
        remoteDeleted,
        ...(remoteCleanupReason ? { remoteCleanupReason } : {}),
      },
    };
  } catch (error) {
    return {
      worktreeCloseout,
      branchCleanup: {
        status: 'error',
        reason: error instanceof Error ? error.message : String(error),
        branch: currentBranch,
        pinnedOid,
        suggestedCommand,
      },
    };
  }
}

export function formatPostMergeCloseoutSummary(
  report: Omit<AutofixPostMergeCloseoutReport, 'summary'>,
): string {
  const parts: string[] = [
    `PR ${report.prKey} merged (mode=${report.mode})`,
    report.unresolvedThreadsStatus === 'ok'
      ? `unresolvedThreads=${report.unresolvedThreads.length}${report.unresolvedThreadsTruncated ? '+' : ''}`
      : `unresolvedThreads=error(${report.unresolvedThreadsError ?? 'unknown'})`,
    `binding=${report.bindingSync.status}`,
    `worktree=${report.worktreeCloseout.status}${report.worktreeCloseout.reason ? `(${report.worktreeCloseout.reason})` : ''}`,
    `branch=${report.branchCleanup.status}${report.branchCleanup.reason ? `(${report.branchCleanup.reason})` : ''}`,
  ];
  return parts.join('; ');
}

/**
 * Human-readable closeout details for logs and merge notifications: bounded
 * unresolved-thread lines plus any OID-pinned branch cleanup command.
 */
export function formatPostMergeCloseoutDetails(
  report: AutofixPostMergeCloseoutReport,
  maxThreads = 5,
): string {
  const lines = [report.summary];
  if (report.unresolvedThreadsStatus === 'ok') {
    for (const thread of report.unresolvedThreads.slice(0, maxThreads)) {
      const location = `${thread.path ?? '(unknown file)'}${thread.line ? `:${thread.line}` : ''}`;
      const author = thread.author ? `@${thread.author}` : '@unknown';
      const preview = thread.bodyPreview ? `: ${thread.bodyPreview}` : '';
      lines.push(`- ${location} ${author}${preview}`);
    }
    if (report.unresolvedThreads.length > maxThreads) {
      lines.push(
        `- ... ${report.unresolvedThreads.length - maxThreads} more unresolved thread(s)`,
      );
    }
  } else if (report.unresolvedThreadsError) {
    lines.push(
      `Unresolved-thread enumeration error: ${report.unresolvedThreadsError}`,
    );
  }
  if (report.branchCleanup.suggestedCommand) {
    lines.push(`Branch cleanup: ${report.branchCleanup.suggestedCommand}`);
  }
  return lines.join('\n');
}

/**
 * Executes post-merge closeout for a merged pull request:
 * 1. Re-enumerates unresolved review threads via GitHub GraphQL.
 * 2. Syncs the session's persisted PR binding state to `merged`.
 * 3. In `safe_closeout` mode, safely detaches a verified clean dedicated
 *    linked worktree to `origin/<base>` and advises (or optionally deletes
 *    with OID pinning) the merged branch.
 */
export async function runAutofixPostMergeCloseout(
  input: AutofixPostMergeCloseoutInput,
  deps: AutofixPostMergeCloseoutDeps,
): Promise<AutofixPostMergeCloseoutReport> {
  const now = deps.now ?? Date.now;
  const observedAt = new Date(now()).toISOString();
  const log = deps.log ?? (() => {});
  const fetchThreads =
    deps.listUnresolvedReviewThreads ?? fetchUnresolvedReviewThreads;

  const ghEnvForWorkspace =
    deps.runtime.primary && !deps.runtime.trusted
      ? undefined
      : deps.runtime.env.effectiveEnv;

  const threadsResult = await fetchThreads({
    prUrl: input.prUrl,
    cwd: deps.ghCwd ?? input.workspaceCwd,
    env: ghEnvForWorkspace,
    signal: deps.signal,
  });

  const bindingSync = await syncMergedBinding(
    deps.runtime,
    input.sessionId,
    input.prNumber,
    input.prUrl,
    deps.archiveCoordinator,
  );

  let resolvedWorktreePath = input.worktreePath;
  if (
    !resolvedWorktreePath &&
    input.mode === 'safe_closeout' &&
    deps.runtime.trusted
  ) {
    resolvedWorktreePath = await resolvePersistedSessionWorktreePath(
      deps.runtime,
      input.sessionId,
    );
  }
  const closeoutInput = resolvedWorktreePath
    ? { ...input, worktreePath: resolvedWorktreePath }
    : input;

  const { worktreeCloseout, branchCleanup } = await performSafeWorktreeCloseout(
    closeoutInput,
    deps.runtime,
  );

  const baseReport: Omit<AutofixPostMergeCloseoutReport, 'summary'> = {
    prKey: input.prKey,
    prNumber: input.prNumber,
    prUrl: input.prUrl,
    sessionId: input.sessionId,
    workspaceCwd: input.workspaceCwd,
    mode: input.mode,
    observedAt,
    unresolvedThreadsStatus: threadsResult.status,
    unresolvedThreads:
      threadsResult.status === 'ok' ? threadsResult.threads : [],
    unresolvedThreadsTruncated:
      threadsResult.status === 'ok' ? threadsResult.truncated : false,
    ...(threadsResult.status === 'error'
      ? { unresolvedThreadsError: threadsResult.error }
      : {}),
    bindingSync,
    worktreeCloseout,
    branchCleanup,
  };

  const summary = formatPostMergeCloseoutSummary(baseReport);
  log(`Autofix post-merge closeout: ${summary}`);

  return {
    ...baseReport,
    summary,
  };
}
