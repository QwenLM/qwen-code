/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  actionWorkingDirectoryError,
  classifyGhFailure,
  GH_ACTION_TIMEOUT_MS,
  GH_BLOCKING_REVIEWS_TIMEOUT_MS,
  ghHostDispatch,
  isValidGitHubHeadSha,
  parseGitHubPullRequestTarget,
  type GitHubPrActionFailureReason,
} from './github-pr-actions.js';
import { resolveWorkspacePullRequestUrl } from './github-pr-maintainer-actions.js';
import {
  canonicalGhRepoArg,
  fallbackBinaryField,
  ghEnv,
  ghRepoArgHost,
  GITHUB_PR_FILES_MAX,
  isGitHubRateLimitMessage,
  isSafeGhRepoArg,
  pullRequestViewUrl,
  runGhRaw,
  sanitizeBoundedText,
  type GitHubPullRequestFile,
  type GitHubPullRequestFiles,
  type GitHubPullRequestFileViewedState,
  type GitHubPullRequestViewedStateStatus,
} from './github-prs.js';
import { findGitRoot } from './gitUtils.js';

export type {
  GitHubPullRequestFileViewedState,
  GitHubPullRequestViewedStateStatus,
};

export const GITHUB_PR_VIEWED_FILES_PAGE_SIZE = 100;
export const GITHUB_PR_VIEWED_FILES_MAX_PAGES = 3;
export const GITHUB_PR_VIEWED_FILE_PATH_MAX = 4096;

const GRAPHQL_MESSAGE_MAX = 400;
const GRAPHQL_NODE_ID_MAX = 256;
const GRAPHQL_CURSOR_MAX = 512;

const VIEWED_FILES_GRAPHQL_QUERY = `query($owner: String!, $repo: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      id
      number
      url
      headRefOid
      files(first: ${GITHUB_PR_VIEWED_FILES_PAGE_SIZE}, after: $after) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          path
          additions
          deletions
          viewerViewedState
        }
      }
    }
  }
}`;

const PR_NODE_ID_GRAPHQL_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      id
      number
    }
  }
}`;

const MARK_FILE_AS_VIEWED_MUTATION = `mutation($pullRequestId: ID!, $path: String!) {
  markFileAsViewed(input: { pullRequestId: $pullRequestId, path: $path }) {
    pullRequest {
      id
    }
  }
}`;

const UNMARK_FILE_AS_VIEWED_MUTATION = `mutation($pullRequestId: ID!, $path: String!) {
  unmarkFileAsViewed(input: { pullRequestId: $pullRequestId, path: $path }) {
    pullRequest {
      id
    }
  }
}`;

export interface GitHubPullRequestViewedFileEntry {
  path: string;
  viewedState?: GitHubPullRequestFileViewedState;
  additions?: number;
  deletions?: number;
}

export interface GitHubPullRequestViewedFilesSnapshot {
  prNodeId: string;
  url: string;
  headSha?: string;
  files: GitHubPullRequestViewedFileEntry[];
  truncated: boolean;
}

export interface FetchGitHubPullRequestViewedFilesOptions {
  env?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
}

export type FetchGitHubPullRequestViewedFilesResult =
  | { kind: 'ok'; snapshot: GitHubPullRequestViewedFilesSnapshot }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
    };

export interface FetchWorkspaceGitHubPullRequestViewedFilesOptions
  extends FetchGitHubPullRequestViewedFilesOptions {
  repo?: string;
  prUrl?: string;
  isResolvedHostAllowed?: (host: string) => boolean | Promise<boolean>;
}

export interface SetGitHubPullRequestFileViewedStateOptions {
  path: string;
  viewed: boolean;
  prNodeId?: string;
  env?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
}

export type SetGitHubPullRequestFileViewedStateResult =
  | {
      kind: 'ok';
      path: string;
      viewed: boolean;
      viewedState: 'VIEWED' | 'UNVIEWED';
      prNodeId: string;
    }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
    };

export interface ParsedViewedFilesPage {
  prNodeId: string;
  url?: string;
  headSha?: string;
  files: GitHubPullRequestViewedFileEntry[];
  hasNextPage: boolean;
  endCursor?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasAnyControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 31 || code === 127) return true;
  }
  return false;
}

function positiveSafeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

function nonNegativeSafeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined;
}

function normalizeNodeId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > GRAPHQL_NODE_ID_MAX ||
    hasAnyControlChar(trimmed) ||
    /\s/.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

function normalizeCursor(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  if (
    raw.length === 0 ||
    raw.length > GRAPHQL_CURSOR_MAX ||
    hasAnyControlChar(raw) ||
    /\s/.test(raw)
  ) {
    return undefined;
  }
  return raw;
}

function normalizeHeadSha(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!isValidGitHubHeadSha(trimmed)) return undefined;
  return trimmed.toLowerCase();
}

/**
 * Strictly parse GitHub's GraphQL `FileViewedState` enum. Unknown, null, or
 * absent values stay `undefined` so failed/incomplete reads are never coerced
 * into `UNVIEWED` or `DISMISSED`.
 */
export function parseGitHubFileViewedState(
  raw: unknown,
): GitHubPullRequestFileViewedState | undefined {
  if (raw === 'VIEWED' || raw === 'UNVIEWED' || raw === 'DISMISSED') {
    return raw;
  }
  return undefined;
}

export function validateGitHubPullRequestViewedFilePath(
  rawPath: unknown,
): { kind: 'ok'; path: string } | { kind: 'error'; message: string } {
  if (typeof rawPath !== 'string') {
    return {
      kind: 'error',
      message: '`path` must be a non-empty file path string.',
    };
  }
  if (
    rawPath.length === 0 ||
    rawPath.trim().length === 0 ||
    rawPath.length > GITHUB_PR_VIEWED_FILE_PATH_MAX ||
    hasAnyControlChar(rawPath)
  ) {
    return {
      kind: 'error',
      message: `\`path\` must be a non-empty string up to ${GITHUB_PR_VIEWED_FILE_PATH_MAX} characters without control characters.`,
    };
  }
  return { kind: 'ok', path: rawPath };
}

interface GraphqlErrorInfo {
  message: string;
  types: string[];
}

function extractGraphqlErrors(parsed: unknown): GraphqlErrorInfo | undefined {
  if (!isRecord(parsed) || !Array.isArray(parsed['errors'])) return undefined;
  const rawErrors = parsed['errors'] as unknown[];
  if (rawErrors.length === 0) return undefined;
  const messages: string[] = [];
  const types: string[] = [];
  for (const entry of rawErrors) {
    if (!isRecord(entry)) continue;
    if (typeof entry['type'] === 'string' && entry['type'].trim().length > 0) {
      types.push(entry['type'].trim().toUpperCase());
    }
    if (
      typeof entry['message'] === 'string' &&
      entry['message'].trim().length > 0
    ) {
      messages.push(sanitizeBoundedText(entry['message'], GRAPHQL_MESSAGE_MAX));
    }
  }
  return {
    message:
      messages.length > 0
        ? messages.join('; ')
        : 'GitHub GraphQL returned an error.',
    types,
  };
}

function classifyViewedGraphqlError(error: GraphqlErrorInfo): {
  kind: 'error';
  reason: GitHubPrActionFailureReason;
  message: string;
} {
  if (
    error.types.includes('NOT_FOUND') ||
    /could not resolve to a (?:repository|pullrequest|node)|not found/i.test(
      error.message,
    )
  ) {
    return { kind: 'error', reason: 'not_found', message: error.message };
  }
  if (
    error.types.includes('RATE_LIMITED') ||
    error.types.includes('RESOURCE_LIMITS_EXCEEDED') ||
    isGitHubRateLimitMessage(error.message)
  ) {
    return { kind: 'error', reason: 'rate_limited', message: error.message };
  }
  if (
    error.types.includes('FORBIDDEN') ||
    error.types.includes('UNAUTHORIZED') ||
    /forbidden|resource not accessible|insufficient|must have|not authorized|not have permission|permission denied|requires authentication|bad credentials|read[- ]only|viewer cannot/i.test(
      error.message,
    )
  ) {
    return { kind: 'error', reason: 'forbidden', message: error.message };
  }
  if (
    error.types.includes('UNPROCESSABLE') ||
    error.types.includes('INVALID_INPUT') ||
    /unprocessable|validation failed|is not a valid|does not exist in pull request|filepath must be part of pull request|invalid path/i.test(
      error.message,
    )
  ) {
    return { kind: 'error', reason: 'unprocessable', message: error.message };
  }
  return { kind: 'error', reason: 'failed', message: error.message };
}

export function parseGitHubPullRequestViewedFilesPage(
  rawJson: string,
  expectedPrNumber: number,
):
  | { kind: 'ok'; page: ParsedViewedFilesPage }
  | { kind: 'error'; reason: GitHubPrActionFailureReason; message: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'Unexpected response from GitHub GraphQL API.',
    };
  }
  if (!isRecord(parsed)) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'Unexpected response from GitHub GraphQL API.',
    };
  }
  const gqlError = extractGraphqlErrors(parsed);
  if (gqlError) return classifyViewedGraphqlError(gqlError);

  const data = isRecord(parsed['data']) ? parsed['data'] : undefined;
  const repository =
    data && isRecord(data['repository']) ? data['repository'] : undefined;
  const pullRequest =
    repository && isRecord(repository['pullRequest'])
      ? repository['pullRequest']
      : undefined;
  if (!repository || !pullRequest) {
    return {
      kind: 'error',
      reason: 'not_found',
      message: 'Pull request was not found on GitHub.',
    };
  }

  const reportedNumber = positiveSafeInteger(pullRequest['number']);
  if (reportedNumber !== undefined && reportedNumber !== expectedPrNumber) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned a different pull request than requested.',
    };
  }

  const prNodeId = normalizeNodeId(pullRequest['id']);
  if (!prNodeId) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned an unreadable pull request node ID.',
    };
  }

  const headSha = normalizeHeadSha(pullRequest['headRefOid']);
  const url =
    typeof pullRequest['url'] === 'string'
      ? pullRequestViewUrl(pullRequest['url'])
      : undefined;

  const filesConn = isRecord(pullRequest['files'])
    ? pullRequest['files']
    : undefined;
  if (!filesConn || !Array.isArray(filesConn['nodes'])) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned an unreadable pull request files connection.',
    };
  }

  const pageInfo = isRecord(filesConn['pageInfo'])
    ? filesConn['pageInfo']
    : undefined;
  const endCursor = normalizeCursor(pageInfo?.['endCursor']);
  const hasNextPage = pageInfo?.['hasNextPage'] === true;

  const files: GitHubPullRequestViewedFileEntry[] = [];
  for (const node of filesConn['nodes'] as unknown[]) {
    if (!isRecord(node)) continue;
    const rawPath = node['path'];
    if (typeof rawPath !== 'string' || rawPath.length === 0) continue;
    const viewedState = parseGitHubFileViewedState(node['viewerViewedState']);
    const additions = nonNegativeSafeInteger(node['additions']);
    const deletions = nonNegativeSafeInteger(node['deletions']);
    files.push({
      path: rawPath,
      ...(viewedState !== undefined ? { viewedState } : {}),
      ...(additions !== undefined ? { additions } : {}),
      ...(deletions !== undefined ? { deletions } : {}),
    });
  }

  return {
    kind: 'ok',
    page: {
      prNodeId,
      ...(url ? { url } : {}),
      ...(headSha ? { headSha } : {}),
      files,
      hasNextPage,
      ...(endCursor ? { endCursor } : {}),
    },
  };
}

/**
 * Merge authoritative viewed states onto a `GitHubPullRequestFiles` payload.
 * Never fabricates `UNVIEWED` or `DISMISSED` when viewed state is missing or
 * when `headSha` differs between the two snapshots.
 */
export function mergeGitHubPullRequestViewedFiles(
  files: GitHubPullRequestFiles,
  snapshot: GitHubPullRequestViewedFilesSnapshot,
): GitHubPullRequestFiles {
  const filesHead = files.headSha.trim().toLowerCase();
  const snapHead = snapshot.headSha?.trim().toLowerCase() ?? '';
  if (filesHead.length > 0 && snapHead.length > 0 && filesHead !== snapHead) {
    return {
      ...files,
      viewedStateStatus: 'unavailable',
    };
  }

  const viewedByPath = new Map<string, GitHubPullRequestFileViewedState>();
  for (const entry of snapshot.files) {
    const parsed = parseGitHubFileViewedState(entry.viewedState);
    if (parsed !== undefined) {
      viewedByPath.set(entry.path, parsed);
    }
  }

  const seenPaths = new Set<string>();
  const mergedFiles: GitHubPullRequestFile[] = files.files.map((file) => {
    seenPaths.add(file.path);
    const viewedState = viewedByPath.get(file.path);
    return viewedState !== undefined ? { ...file, viewedState } : { ...file };
  });

  // `gh pr view --json files` caps at 100 rows while GraphQL paginates up to
  // GITHUB_PR_FILES_MAX (300). Append extra rows when their line stats were
  // fetched together in the same GraphQL query so 101-300 file PRs expose
  // complete file rows and viewed states.
  for (const entry of snapshot.files) {
    if (mergedFiles.length >= GITHUB_PR_FILES_MAX) break;
    if (seenPaths.has(entry.path)) continue;
    if (entry.additions === undefined || entry.deletions === undefined) {
      continue;
    }
    seenPaths.add(entry.path);
    const viewedState = viewedByPath.get(entry.path);
    mergedFiles.push({
      path: entry.path,
      additions: entry.additions,
      deletions: entry.deletions,
      ...(viewedState !== undefined ? { viewedState } : {}),
    });
  }

  let matchedCount = 0;
  for (const file of mergedFiles) {
    if (file.viewedState !== undefined) matchedCount += 1;
  }

  // An empty file list is intentionally `available`: the read succeeded and no
  // file's viewed state is unknown.
  const viewedStateStatus: GitHubPullRequestViewedStateStatus =
    mergedFiles.length === 0 || matchedCount === mergedFiles.length
      ? 'available'
      : matchedCount > 0
        ? 'partial'
        : 'unavailable';

  const totalCount = files.files.length + files.hiddenCount;
  const hiddenCount = Math.max(0, totalCount - mergedFiles.length);

  return {
    ...files,
    files: mergedFiles,
    hiddenCount,
    prNodeId: snapshot.prNodeId,
    viewedStateStatus,
  };
}

function classifyGhGraphqlFailure(
  raw: { error: Error; stdout: string; stderr: string },
  timeoutMs: number,
  childEnv: Readonly<Record<string, string | undefined>> | undefined,
  cwd: string,
  binaryField: { binary?: string },
): {
  kind: 'error';
  reason: GitHubPrActionFailureReason;
  message: string;
  binary?: string;
} {
  if (raw.stdout.trim().length > 0) {
    try {
      const parsed = JSON.parse(raw.stdout) as unknown;
      const gqlError = extractGraphqlErrors(parsed);
      if (gqlError) {
        return {
          ...classifyViewedGraphqlError(gqlError),
          ...binaryField,
        };
      }
    } catch {
      // Fall through to standard gh stderr classification.
    }
  }
  return classifyGhFailure(
    Object.assign(raw.error, { stderr: raw.stderr }),
    'gh api graphql',
    timeoutMs,
    childEnv,
    cwd,
  );
}

/**
 * Fetch bounded per-file `viewerViewedState` and `prNodeId` for a canonical
 * GitHub PR URL. Explicit host dispatch via `ghHostDispatch` guarantees
 * cross-host PRs never drop their host.
 */
export async function fetchGitHubPullRequestViewedFiles(
  prUrl: string,
  cwd: string,
  options?: FetchGitHubPullRequestViewedFilesOptions,
): Promise<FetchGitHubPullRequestViewedFilesResult> {
  const target = parseGitHubPullRequestTarget(prUrl);
  const canonicalUrl = target ? pullRequestViewUrl(prUrl) : undefined;
  if (!target || !canonicalUrl) {
    return {
      kind: 'error',
      reason: 'invalid_url',
      message: 'Pull request URL is not a supported GitHub pull request URL.',
    };
  }
  const cwdError = actionWorkingDirectoryError(cwd);
  if (cwdError !== undefined) return cwdError;

  const { hostArgs, childEnv } = ghHostDispatch(target, options?.env);
  const binaryField = fallbackBinaryField(ghEnv(childEnv), cwd);

  let prNodeId: string | undefined;
  let headSha: string | undefined;
  let resolvedUrl = canonicalUrl;
  let cursor: string | undefined;
  let truncated = false;
  const seenCursors = new Set<string>();
  const seenPaths = new Set<string>();
  const allFiles: GitHubPullRequestViewedFileEntry[] = [];

  for (
    let pageIndex = 1;
    pageIndex <= GITHUB_PR_VIEWED_FILES_MAX_PAGES;
    pageIndex += 1
  ) {
    if (options?.signal?.aborted) {
      return {
        kind: 'error',
        reason: 'failed',
        message: 'The GitHub request was aborted.',
        ...binaryField,
      };
    }
    const args = [
      'api',
      ...hostArgs,
      'graphql',
      '-f',
      `query=${VIEWED_FILES_GRAPHQL_QUERY}`,
      '-f',
      `owner=${target.owner}`,
      '-f',
      `repo=${target.repo}`,
      '-F',
      `number=${target.number}`,
    ];
    if (cursor !== undefined) {
      args.push('-f', `after=${cursor}`);
    }

    const raw = await runGhRaw(
      args,
      cwd,
      childEnv,
      GH_BLOCKING_REVIEWS_TIMEOUT_MS,
      options?.signal,
    );
    if (raw.error) {
      return classifyGhGraphqlFailure(
        { error: raw.error, stdout: raw.stdout, stderr: raw.stderr },
        GH_BLOCKING_REVIEWS_TIMEOUT_MS,
        childEnv,
        cwd,
        binaryField,
      );
    }

    const parsed = parseGitHubPullRequestViewedFilesPage(
      raw.stdout,
      target.number,
    );
    if (parsed.kind === 'error') {
      return { ...parsed, ...binaryField };
    }

    const { page } = parsed;
    if (prNodeId === undefined) {
      prNodeId = page.prNodeId;
      headSha = page.headSha;
      if (page.url) {
        const pageTarget = parseGitHubPullRequestTarget(page.url);
        if (
          pageTarget &&
          pageTarget.number === target.number &&
          pageTarget.host.toLowerCase() === target.host.toLowerCase()
        ) {
          resolvedUrl = page.url;
        }
      }
    } else {
      if (page.prNodeId !== prNodeId) {
        return {
          kind: 'error',
          reason: 'failed',
          message: 'Pull request identity changed while paginating files.',
          ...binaryField,
        };
      }
      if (headSha && page.headSha && page.headSha !== headSha) {
        return {
          kind: 'error',
          reason: 'head_mismatch',
          message:
            'Pull request head changed while reading viewed file states.',
          ...binaryField,
        };
      }
    }

    for (const file of page.files) {
      if (seenPaths.has(file.path)) continue;
      seenPaths.add(file.path);
      allFiles.push(file);
    }

    if (!page.hasNextPage) {
      truncated = false;
      break;
    }
    if (
      pageIndex >= GITHUB_PR_VIEWED_FILES_MAX_PAGES ||
      page.endCursor === undefined ||
      seenCursors.has(page.endCursor)
    ) {
      truncated = true;
      break;
    }
    seenCursors.add(page.endCursor);
    cursor = page.endCursor;
  }

  if (!prNodeId) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned an unreadable pull request node ID.',
      ...binaryField,
    };
  }

  return {
    kind: 'ok',
    snapshot: {
      prNodeId,
      url: resolvedUrl,
      ...(headSha ? { headSha } : {}),
      files: allFiles,
      truncated,
    },
  };
}

/**
 * Resolve a PR number in a workspace (or explicit repository slug / pre-resolved
 * URL) and fetch its bounded per-file `viewerViewedState` snapshot.
 */
export async function fetchWorkspaceGitHubPullRequestViewedFiles(
  cwd: string,
  prNumber: number,
  options?: FetchWorkspaceGitHubPullRequestViewedFilesOptions,
): Promise<FetchGitHubPullRequestViewedFilesResult> {
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message: 'Pull request number must be a positive integer.',
    };
  }
  const rawRepo = options?.repo;
  let repoArg: string | undefined;
  if (rawRepo !== undefined) {
    if (!isSafeGhRepoArg(rawRepo)) {
      return {
        kind: 'error',
        reason: 'invalid_input',
        message: 'Invalid pull request repository.',
      };
    }
    repoArg = canonicalGhRepoArg(rawRepo) ?? rawRepo;
  }
  const cwdError = actionWorkingDirectoryError(cwd);
  if (cwdError !== undefined) return cwdError;

  let resolvedUrl: string | undefined;
  let resolvedHost: string | undefined;

  if (options?.prUrl !== undefined) {
    const preTarget = parseGitHubPullRequestTarget(options.prUrl);
    const canonicalPre = preTarget
      ? pullRequestViewUrl(options.prUrl)
      : undefined;
    if (preTarget && canonicalPre && preTarget.number === prNumber) {
      resolvedUrl = canonicalPre;
      resolvedHost = preTarget.host;
    }
  }

  if (resolvedUrl === undefined && repoArg !== undefined) {
    const explicitHost = ghRepoArgHost(repoArg);
    if (explicitHost !== undefined) {
      const candidate = pullRequestViewUrl(
        `https://${repoArg}/pull/${prNumber}`,
      );
      const target = candidate
        ? parseGitHubPullRequestTarget(candidate)
        : undefined;
      if (candidate && target && target.number === prNumber) {
        resolvedUrl = candidate;
        resolvedHost = target.host;
      }
    }
  }

  if (resolvedUrl === undefined) {
    const gitRoot =
      findGitRoot(cwd) ?? (repoArg !== undefined ? cwd : undefined);
    if (gitRoot === undefined) {
      return {
        kind: 'error',
        reason: 'failed',
        message: 'The workspace is not a git repository.',
      };
    }
    const resolved = await resolveWorkspacePullRequestUrl(gitRoot, prNumber, {
      ...(repoArg !== undefined ? { repo: repoArg } : {}),
      ...(options?.env !== undefined ? { env: options.env } : {}),
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    });
    if (resolved.kind === 'error') return resolved;
    resolvedUrl = resolved.url;
    resolvedHost = resolved.host;
  }

  if (options?.isResolvedHostAllowed !== undefined && resolvedHost) {
    const allowed = await options.isResolvedHostAllowed(resolvedHost);
    if (!allowed) {
      return {
        kind: 'error',
        reason: 'invalid_input',
        message: 'pull request host is not configured for this workspace',
      };
    }
  }

  return fetchGitHubPullRequestViewedFiles(resolvedUrl, cwd, {
    ...(options?.env !== undefined ? { env: options.env } : {}),
    ...(options?.signal !== undefined ? { signal: options.signal } : {}),
  });
}

export type FetchGitHubPullRequestNodeIdResult =
  | { kind: 'ok'; prNodeId: string }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
    };

/**
 * Resolve a GitHub pull request URL to its GraphQL node ID without performing
 * any mutation, so callers can re-check runtime state between resolution and
 * a subsequent `setGitHubPullRequestFileViewedState` call.
 */
export async function fetchGitHubPullRequestNodeId(
  prUrl: string,
  cwd: string,
  options?: FetchGitHubPullRequestViewedFilesOptions,
): Promise<FetchGitHubPullRequestNodeIdResult> {
  const target = parseGitHubPullRequestTarget(prUrl);
  if (!target) {
    return {
      kind: 'error',
      reason: 'invalid_url',
      message: 'Pull request URL is not a supported GitHub pull request URL.',
    };
  }
  const { hostArgs, childEnv } = ghHostDispatch(target, options?.env);
  const binaryField = fallbackBinaryField(ghEnv(childEnv), cwd);
  const raw = await runGhRaw(
    [
      'api',
      ...hostArgs,
      'graphql',
      '-f',
      `query=${PR_NODE_ID_GRAPHQL_QUERY}`,
      '-f',
      `owner=${target.owner}`,
      '-f',
      `repo=${target.repo}`,
      '-F',
      `number=${target.number}`,
    ],
    cwd,
    childEnv,
    GH_BLOCKING_REVIEWS_TIMEOUT_MS,
    options?.signal,
  );
  if (raw.error) {
    return classifyGhGraphqlFailure(
      { error: raw.error, stdout: raw.stdout, stderr: raw.stderr },
      GH_BLOCKING_REVIEWS_TIMEOUT_MS,
      childEnv,
      cwd,
      binaryField,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.stdout);
  } catch {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'Unexpected response from GitHub GraphQL API.',
      ...binaryField,
    };
  }
  if (!isRecord(parsed)) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'Unexpected response from GitHub GraphQL API.',
      ...binaryField,
    };
  }
  const gqlError = extractGraphqlErrors(parsed);
  if (gqlError)
    return { ...classifyViewedGraphqlError(gqlError), ...binaryField };

  const data = isRecord(parsed['data']) ? parsed['data'] : undefined;
  const repository =
    data && isRecord(data['repository']) ? data['repository'] : undefined;
  const pullRequest =
    repository && isRecord(repository['pullRequest'])
      ? repository['pullRequest']
      : undefined;
  if (!repository || !pullRequest) {
    return {
      kind: 'error',
      reason: 'not_found',
      message: 'Pull request was not found on GitHub.',
      ...binaryField,
    };
  }
  const reportedNumber = positiveSafeInteger(pullRequest['number']);
  if (reportedNumber !== undefined && reportedNumber !== target.number) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned a different pull request than requested.',
      ...binaryField,
    };
  }
  const prNodeId = normalizeNodeId(pullRequest['id']);
  if (!prNodeId) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned an unreadable pull request node ID.',
      ...binaryField,
    };
  }
  return { kind: 'ok', prNodeId };
}

/**
 * Mark or unmark a file as viewed on GitHub via `markFileAsViewed` /
 * `unmarkFileAsViewed`. Uses `-f` (`--raw-field`) for string inputs so paths
 * starting with `@` or matching boolean/numeric literals are transmitted
 * verbatim. Distinguishes permission/read-only, not-found, unprocessable,
 * rate-limit, timeout, and network errors without silently swallowing errors.
 */
export async function setGitHubPullRequestFileViewedState(
  prUrl: string,
  cwd: string,
  options: SetGitHubPullRequestFileViewedStateOptions,
): Promise<SetGitHubPullRequestFileViewedStateResult> {
  const target = parseGitHubPullRequestTarget(prUrl);
  if (!target) {
    return {
      kind: 'error',
      reason: 'invalid_url',
      message: 'Pull request URL is not a supported GitHub pull request URL.',
    };
  }
  const pathCheck = validateGitHubPullRequestViewedFilePath(options.path);
  if (pathCheck.kind === 'error') {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message: pathCheck.message,
    };
  }
  if (typeof options.viewed !== 'boolean') {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message: '`viewed` must be a boolean.',
    };
  }
  const cwdError = actionWorkingDirectoryError(cwd);
  if (cwdError !== undefined) return cwdError;

  let prNodeId: string | undefined;
  if (options.prNodeId !== undefined) {
    prNodeId = normalizeNodeId(options.prNodeId);
    if (!prNodeId) {
      return {
        kind: 'error',
        reason: 'invalid_input',
        message: '`prNodeId` must be a valid non-empty GraphQL node ID.',
      };
    }
  } else {
    const resolvedId = await fetchGitHubPullRequestNodeId(prUrl, cwd, {
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    if (resolvedId.kind === 'error') return resolvedId;
    prNodeId = resolvedId.prNodeId;
  }

  const { hostArgs, childEnv } = ghHostDispatch(target, options.env);
  const binaryField = fallbackBinaryField(ghEnv(childEnv), cwd);
  const mutation = options.viewed
    ? MARK_FILE_AS_VIEWED_MUTATION
    : UNMARK_FILE_AS_VIEWED_MUTATION;
  const mutationField = options.viewed
    ? 'markFileAsViewed'
    : 'unmarkFileAsViewed';

  const raw = await runGhRaw(
    [
      'api',
      ...hostArgs,
      'graphql',
      '-f',
      `query=${mutation}`,
      '-f',
      `pullRequestId=${prNodeId}`,
      '-f',
      `path=${pathCheck.path}`,
    ],
    cwd,
    childEnv,
    GH_ACTION_TIMEOUT_MS,
    options.signal,
  );
  if (raw.error) {
    return classifyGhGraphqlFailure(
      { error: raw.error, stdout: raw.stdout, stderr: raw.stderr },
      GH_ACTION_TIMEOUT_MS,
      childEnv,
      cwd,
      binaryField,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.stdout);
  } catch {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned an unreadable viewed-state mutation response.',
      ...binaryField,
    };
  }
  if (!isRecord(parsed)) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned an unreadable viewed-state mutation response.',
      ...binaryField,
    };
  }
  const gqlError = extractGraphqlErrors(parsed);
  if (gqlError) {
    return { ...classifyViewedGraphqlError(gqlError), ...binaryField };
  }

  const data = isRecord(parsed['data']) ? parsed['data'] : undefined;
  const payload =
    data && isRecord(data[mutationField]) ? data[mutationField] : undefined;
  const returnedPr =
    payload && isRecord(payload['pullRequest'])
      ? payload['pullRequest']
      : undefined;
  const returnedPrNodeId = normalizeNodeId(returnedPr?.['id']);
  if (!returnedPrNodeId) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub did not confirm the file viewed-state update.',
      ...binaryField,
    };
  }

  return {
    kind: 'ok',
    path: pathCheck.path,
    viewed: options.viewed,
    viewedState: options.viewed ? 'VIEWED' : 'UNVIEWED',
    prNodeId: returnedPrNodeId,
  };
}

export function markGitHubPullRequestFileAsViewed(
  prUrl: string,
  cwd: string,
  options: Omit<SetGitHubPullRequestFileViewedStateOptions, 'viewed'>,
): Promise<SetGitHubPullRequestFileViewedStateResult> {
  return setGitHubPullRequestFileViewedState(prUrl, cwd, {
    ...options,
    viewed: true,
  });
}

export function unmarkGitHubPullRequestFileAsViewed(
  prUrl: string,
  cwd: string,
  options: Omit<SetGitHubPullRequestFileViewedStateOptions, 'viewed'>,
): Promise<SetGitHubPullRequestFileViewedStateResult> {
  return setGitHubPullRequestFileViewedState(prUrl, cwd, {
    ...options,
    viewed: false,
  });
}
