/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { findGitRoot } from './gitUtils.js';
import {
  actionWorkingDirectoryError,
  classifyGhFailure,
  GH_BLOCKING_REVIEWS_TIMEOUT_MS,
  ghHostDispatch,
  GITHUB_API_HEADERS,
  isValidGitHubHeadSha,
  parseGitHubPullRequestTarget,
  type GitHubPrActionFailureReason,
  type GitHubPullRequestTarget,
} from './github-pr-actions.js';
import { resolveWorkspacePullRequestUrl } from './github-pr-maintainer-actions.js';
import {
  canonicalGhRepoArg,
  canonicalGhRepoHost,
  fallbackBinaryField,
  ghEnv,
  isSafeGhRepoArg,
  runGhRaw,
  sanitizeBoundedText,
} from './github-prs.js';
import {
  classifyMechanicalPrFile,
  normalizePrFileStatus,
  PR_REVIEW_GUIDE_BODY_MAX_CHARS,
  PR_REVIEW_GUIDE_PATCH_PER_FILE_MAX_BYTES,
  truncateUtf8Bytes,
  type PrReviewGuideFileStatus,
  type PrReviewGuideInput,
  type PrReviewGuideInputFile,
} from './github-pr-review-guide.js';

export const PR_REVIEW_GUIDE_FILES_PER_PAGE = 100;
export const PR_REVIEW_GUIDE_MAX_FILE_PAGES = 3;

export interface WorkspaceGitHubPrReviewGuideMeta {
  url: string;
  host: string;
  owner: string;
  repo: string;
  repoSlug: string;
  number: number;
  title: string;
  body: string;
  author?: string;
  baseRefName?: string;
  headRefName?: string;
  headSha: string;
  baseSha?: string;
  changedFiles: number;
}

export interface FetchWorkspaceGitHubPrReviewGuideOptions {
  repo?: string;
  env?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
  /**
   * Vetoes the resolved host before any GitHub API call is spawned, preventing
   * ambient credentials from being sent to an unconfigured host.
   */
  isResolvedHostAllowed?: (host: string) => Promise<boolean>;
}

export type FetchWorkspaceGitHubPrReviewGuideMetaResult =
  | { kind: 'ok'; meta: WorkspaceGitHubPrReviewGuideMeta }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
    };

export type FetchGitHubPrReviewGuideFilesResult =
  | {
      kind: 'ok';
      files: PrReviewGuideInputFile[];
      filesTruncated: boolean;
      /** Commit SHA observed from REST `blob_url` when all non-removed files agree. */
      observedHeadSha?: string;
      /** True when fetched file rows disagree on their blob commit SHA. */
      hasInconsistentHeadSha?: boolean;
      /** True when at least one fetched page could not confirm its commit SHA. */
      hasUnconfirmedHeadPages?: boolean;
    }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
    };

const BLOB_URL_COMMIT_RE = /\/blob\/([0-9a-f]{40})\//i;

function extractBlobHeadSha(
  rawBlobUrl: unknown,
  status: PrReviewGuideFileStatus,
): string | undefined {
  if (status === 'removed' || typeof rawBlobUrl !== 'string') return undefined;
  const trimmed = rawBlobUrl.trim();
  if (!trimmed || trimmed.length > 2048) return undefined;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    if (url.username !== '' || url.password !== '') return undefined;
    const match = BLOB_URL_COMMIT_RE.exec(url.pathname);
    return match?.[1]?.toLowerCase();
  } catch {
    return undefined;
  }
}

function nonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : 0;
}

export function parseGitHubPullRequestMetaResponse(
  stdout: string,
  target: GitHubPullRequestTarget,
  fallbackUrl: string,
): WorkspaceGitHubPrReviewGuideMeta | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  const head =
    obj['head'] &&
    typeof obj['head'] === 'object' &&
    !Array.isArray(obj['head'])
      ? (obj['head'] as Record<string, unknown>)
      : undefined;
  const base =
    obj['base'] &&
    typeof obj['base'] === 'object' &&
    !Array.isArray(obj['base'])
      ? (obj['base'] as Record<string, unknown>)
      : undefined;
  const user =
    obj['user'] &&
    typeof obj['user'] === 'object' &&
    !Array.isArray(obj['user'])
      ? (obj['user'] as Record<string, unknown>)
      : undefined;

  const headSha = typeof head?.['sha'] === 'string' ? head['sha'].trim() : '';
  if (!headSha || !isValidGitHubHeadSha(headSha)) {
    return null;
  }
  const baseSha =
    typeof base?.['sha'] === 'string' &&
    isValidGitHubHeadSha(base['sha'].trim())
      ? base['sha'].trim()
      : undefined;
  const title =
    typeof obj['title'] === 'string'
      ? sanitizeBoundedText(obj['title'], 256)
      : '';
  const body =
    typeof obj['body'] === 'string'
      ? sanitizeBoundedText(obj['body'], PR_REVIEW_GUIDE_BODY_MAX_CHARS)
      : '';
  const author =
    typeof user?.['login'] === 'string' && user['login'].trim()
      ? sanitizeBoundedText(user['login'], 100)
      : undefined;
  const headRefName =
    typeof head?.['ref'] === 'string' && head['ref'].trim()
      ? sanitizeBoundedText(head['ref'], 200)
      : undefined;
  const baseRefName =
    typeof base?.['ref'] === 'string' && base['ref'].trim()
      ? sanitizeBoundedText(base['ref'], 200)
      : undefined;
  const url =
    typeof obj['html_url'] === 'string' && obj['html_url'].trim()
      ? obj['html_url'].trim()
      : fallbackUrl;

  return {
    url,
    host: canonicalGhRepoHost(target.host),
    owner: target.owner,
    repo: target.repo,
    repoSlug: `${target.owner}/${target.repo}`,
    number: target.number,
    title,
    body,
    ...(author ? { author } : {}),
    ...(baseRefName ? { baseRefName } : {}),
    ...(headRefName ? { headRefName } : {}),
    headSha,
    ...(baseSha ? { baseSha } : {}),
    changedFiles: nonNegativeInt(obj['changed_files']),
  };
}

export interface ParsedGitHubPullRequestFilesPage {
  files: PrReviewGuideInputFile[];
  observedHeadSha?: string;
  hasInconsistentHeadSha: boolean;
  hasUnconfirmedHeadPage: boolean;
}

export function parseGitHubPullRequestFilesPageWithHead(
  stdout: string,
): ParsedGitHubPullRequestFilesPage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;

  const out: PrReviewGuideInputFile[] = [];
  let observedHeadSha: string | undefined;
  let hasInconsistentHeadSha = false;

  for (const item of parsed) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const path =
      typeof obj['filename'] === 'string' ? obj['filename'].trim() : '';
    if (!path) continue;
    const previousPath =
      typeof obj['previous_filename'] === 'string' &&
      obj['previous_filename'].trim()
        ? obj['previous_filename'].trim()
        : undefined;
    const status = normalizePrFileStatus(obj['status']);
    const additions = nonNegativeInt(obj['additions']);
    const deletions = nonNegativeInt(obj['deletions']);

    const blobHeadSha = extractBlobHeadSha(obj['blob_url'], status);
    if (blobHeadSha) {
      if (observedHeadSha === undefined) {
        observedHeadSha = blobHeadSha;
      } else if (observedHeadSha !== blobHeadSha) {
        hasInconsistentHeadSha = true;
      }
    }

    // Drop patches for mechanical files immediately and clip remaining patches
    // to a bounded byte cap so large diffs never accumulate unbounded in memory.
    const isMechanical =
      classifyMechanicalPrFile({ path, status, additions, deletions }) !==
      undefined;
    let patch: string | undefined;
    if (
      !isMechanical &&
      typeof obj['patch'] === 'string' &&
      obj['patch'].trim().length > 0
    ) {
      const rawPatch = obj['patch'];
      patch =
        Buffer.byteLength(rawPatch, 'utf8') >
        PR_REVIEW_GUIDE_PATCH_PER_FILE_MAX_BYTES
          ? `${truncateUtf8Bytes(rawPatch, PR_REVIEW_GUIDE_PATCH_PER_FILE_MAX_BYTES).trimEnd()}\n... (patch truncated)`
          : rawPatch;
    }

    out.push({
      path,
      ...(previousPath && previousPath !== path ? { previousPath } : {}),
      status,
      additions,
      deletions,
      ...(patch ? { patch } : {}),
    });
  }
  return {
    files: out,
    ...(observedHeadSha !== undefined && !hasInconsistentHeadSha
      ? { observedHeadSha }
      : {}),
    hasInconsistentHeadSha,
    hasUnconfirmedHeadPage:
      !hasInconsistentHeadSha &&
      observedHeadSha === undefined &&
      out.length > 0,
  };
}

export function parseGitHubPullRequestFilesPage(
  stdout: string,
): PrReviewGuideInputFile[] | null {
  return parseGitHubPullRequestFilesPageWithHead(stdout)?.files ?? null;
}

/**
 * Resolve a PR in a workspace checkout (or explicit repo slug) and fetch its
 * authoritative headSha and metadata via `gh api repos/:owner/:repo/pulls/:number`.
 */
export async function fetchWorkspaceGitHubPullRequestReviewGuideMeta(
  cwd: string,
  prNumber: number,
  options?: FetchWorkspaceGitHubPrReviewGuideOptions,
): Promise<FetchWorkspaceGitHubPrReviewGuideMetaResult> {
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message: 'Pull request number must be a positive integer.',
    };
  }
  let repoArg: string | undefined;
  if (options?.repo !== undefined) {
    if (!isSafeGhRepoArg(options.repo)) {
      return {
        kind: 'error',
        reason: 'invalid_input',
        message: 'Invalid pull request repository.',
      };
    }
    repoArg = canonicalGhRepoArg(options.repo) ?? options.repo;
  }
  const cwdError = actionWorkingDirectoryError(cwd);
  if (cwdError) return cwdError;

  const gitRoot = findGitRoot(cwd) ?? (repoArg !== undefined ? cwd : undefined);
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

  const target = parseGitHubPullRequestTarget(resolved.url);
  if (!target) {
    return {
      kind: 'error',
      reason: 'invalid_url',
      message: 'Resolved pull request URL is invalid.',
    };
  }

  if (options?.isResolvedHostAllowed !== undefined) {
    const allowed = await options.isResolvedHostAllowed(
      canonicalGhRepoHost(target.host),
    );
    if (!allowed) {
      return {
        kind: 'error',
        reason: 'invalid_input',
        message: 'pull request host is not configured for this workspace',
      };
    }
  }

  const { hostArgs, childEnv } = ghHostDispatch(target, options?.env);
  const raw = await runGhRaw(
    [
      'api',
      ...hostArgs,
      ...GITHUB_API_HEADERS,
      `repos/${target.owner}/${target.repo}/pulls/${target.number}`,
    ],
    cwd,
    childEnv,
    GH_BLOCKING_REVIEWS_TIMEOUT_MS,
    options?.signal,
  );
  const binaryField = fallbackBinaryField(ghEnv(childEnv), cwd);
  if (raw.error) {
    return classifyGhFailure(
      Object.assign(raw.error, { stderr: raw.stderr }),
      'gh api pulls',
      GH_BLOCKING_REVIEWS_TIMEOUT_MS,
      childEnv,
      cwd,
    );
  }

  const meta = parseGitHubPullRequestMetaResponse(
    raw.stdout,
    target,
    resolved.url,
  );
  if (!meta) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned an unreadable pull request metadata response.',
      ...binaryField,
    };
  }

  return { kind: 'ok', meta };
}

/**
 * Fetch bounded changed files with truncated patches for a resolved PR target
 * using paginated REST requests (up to 3 pages / 300 files).
 */
export async function fetchGitHubPullRequestFilesWithPatches(
  target: GitHubPullRequestTarget,
  cwd: string,
  options?: {
    changedFilesHint?: number;
    env?: Readonly<Record<string, string | undefined>>;
    signal?: AbortSignal;
  },
): Promise<FetchGitHubPrReviewGuideFilesResult> {
  const cwdError = actionWorkingDirectoryError(cwd);
  if (cwdError) return cwdError;

  const { hostArgs, childEnv } = ghHostDispatch(target, options?.env);
  const binaryField = fallbackBinaryField(ghEnv(childEnv), cwd);
  const allFiles: PrReviewGuideInputFile[] = [];
  let filesTruncated = false;
  let observedHeadSha: string | undefined;
  let hasInconsistentHeadSha = false;
  let hasUnconfirmedHeadPages = false;

  for (let page = 1; page <= PR_REVIEW_GUIDE_MAX_FILE_PAGES; page += 1) {
    if (options?.signal?.aborted) {
      return {
        kind: 'error',
        reason: 'failed',
        message: 'The GitHub request was aborted.',
      };
    }
    const raw = await runGhRaw(
      [
        'api',
        ...hostArgs,
        ...GITHUB_API_HEADERS,
        `repos/${target.owner}/${target.repo}/pulls/${target.number}/files?per_page=${PR_REVIEW_GUIDE_FILES_PER_PAGE}&page=${page}`,
      ],
      cwd,
      childEnv,
      GH_BLOCKING_REVIEWS_TIMEOUT_MS,
      options?.signal,
    );
    if (raw.error) {
      return classifyGhFailure(
        Object.assign(raw.error, { stderr: raw.stderr }),
        'gh api pull files',
        GH_BLOCKING_REVIEWS_TIMEOUT_MS,
        childEnv,
        cwd,
      );
    }
    const parsedPage = parseGitHubPullRequestFilesPageWithHead(raw.stdout);
    if (!parsedPage) {
      return {
        kind: 'error',
        reason: 'failed',
        message: 'GitHub returned an unreadable pull request files response.',
        ...binaryField,
      };
    }
    allFiles.push(...parsedPage.files);
    if (parsedPage.hasInconsistentHeadSha) hasInconsistentHeadSha = true;
    if (parsedPage.hasUnconfirmedHeadPage) hasUnconfirmedHeadPages = true;
    if (parsedPage.observedHeadSha !== undefined) {
      if (observedHeadSha === undefined) {
        observedHeadSha = parsedPage.observedHeadSha;
      } else if (observedHeadSha !== parsedPage.observedHeadSha) {
        hasInconsistentHeadSha = true;
      }
    }
    if (parsedPage.files.length < PR_REVIEW_GUIDE_FILES_PER_PAGE) {
      const hint = nonNegativeInt(options?.changedFilesHint);
      if (parsedPage.files.length === 0 && hint > allFiles.length) {
        // An empty trailing page while metadata promised more files suggests
        // the PR head moved mid-pagination; force the route to re-confirm head.
        hasUnconfirmedHeadPages = true;
      }
      break;
    }
    if (page === PR_REVIEW_GUIDE_MAX_FILE_PAGES) {
      const hint = nonNegativeInt(options?.changedFilesHint);
      if (hint === 0 || hint > allFiles.length) {
        filesTruncated = true;
      }
    }
  }

  return {
    kind: 'ok',
    files: allFiles,
    filesTruncated,
    ...(hasInconsistentHeadSha
      ? { hasInconsistentHeadSha: true }
      : observedHeadSha !== undefined
        ? { observedHeadSha }
        : {}),
    ...(hasUnconfirmedHeadPages ? { hasUnconfirmedHeadPages: true } : {}),
  };
}

export function buildPrReviewGuideInputFromGitHub(
  meta: WorkspaceGitHubPrReviewGuideMeta,
  files: readonly PrReviewGuideInputFile[],
  filesTruncated: boolean,
): PrReviewGuideInput {
  return {
    number: meta.number,
    title: meta.title,
    body: meta.body,
    ...(meta.author ? { author: meta.author } : {}),
    ...(meta.baseRefName ? { baseRefName: meta.baseRefName } : {}),
    ...(meta.headRefName ? { headRefName: meta.headRefName } : {}),
    headSha: meta.headSha,
    ...(meta.baseSha ? { baseSha: meta.baseSha } : {}),
    files,
    totalFiles: Math.max(meta.changedFiles, files.length),
    filesTruncated:
      filesTruncated ||
      (meta.changedFiles > 0 && meta.changedFiles > files.length),
  };
}
