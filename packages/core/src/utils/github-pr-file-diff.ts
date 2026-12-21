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
} from './github-pr-actions.js';
import {
  canonicalGhRepoArg,
  fallbackBinaryField,
  ghEnv,
  isSafeGhRepoArg,
  pullRequestViewUrl,
  runGhRaw,
} from './github-prs.js';

export const GITHUB_PR_FILE_DIFF_PATH_MAX = 1024;
export const GITHUB_PR_FILE_DIFF_PATCH_MAX = 128 * 1024;
export const GITHUB_PR_FILE_DIFF_PAGE_SIZE = 100;
export const GITHUB_PR_FILE_DIFF_MAX_PAGES = 10;

const BLOB_URL_MAX = 2048;
const FULL_HEAD_SHA_RE = /^[0-9a-f]{40}$/i;
const BLOB_URL_COMMIT_RE = /\/blob\/([0-9a-f]{40})\//i;

const VALID_FILE_STATUSES = new Set<GitHubPullRequestFileStatus>([
  'added',
  'removed',
  'modified',
  'renamed',
  'copied',
  'changed',
  'unchanged',
]);

export type GitHubPullRequestFileStatus =
  | 'added'
  | 'removed'
  | 'modified'
  | 'renamed'
  | 'copied'
  | 'changed'
  | 'unchanged';

export type GitHubPullRequestFileNoPatchReason =
  | 'binary_or_empty'
  | 'too_large'
  | 'renamed_without_changes';

export interface GitHubPullRequestFileDiff {
  path: string;
  previousPath?: string;
  status: GitHubPullRequestFileStatus;
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
  truncated?: boolean;
  noPatchReason?: GitHubPullRequestFileNoPatchReason;
  blobUrl?: string;
}

export interface GitHubPullRequestFileDiffPage {
  page: number;
  files: GitHubPullRequestFileDiff[];
  hasMore: boolean;
  observedBlobHeadSha?: string;
  hasInconsistentBlobHeadSha?: boolean;
}

export interface ResolveWorkspacePullRequestHeadOptions {
  repo?: string;
  env?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
}

export type ResolveWorkspacePullRequestHeadResult =
  | {
      kind: 'ok';
      number: number;
      url: string;
      host: string;
      headSha?: string;
    }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
    };

export interface FetchGitHubPullRequestFilesPageOptions {
  page: number;
  env?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
}

export type FetchGitHubPullRequestFilesPageResult =
  | { kind: 'ok'; page: GitHubPullRequestFileDiffPage }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
    };

export interface FetchWorkspaceGitHubPullRequestFileDiffOptions {
  repo?: string;
  env?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
  /**
   * Vetoes the resolved host before any REST API call is spawned, so a
   * disallowed endpoint never receives the ambient enterprise token.
   */
  isResolvedHostAllowed?: (host: string) => Promise<boolean>;
}

export type FetchGitHubPullRequestFileDiffResult =
  | {
      kind: 'ok';
      prUrl: string;
      prHost: string;
      headSha?: string;
      file: GitHubPullRequestFileDiff;
    }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 31 || code === 127) return true;
  }
  return false;
}

function nonNegativeSafeInteger(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : 0;
}

/**
 * Validate a repo-relative POSIX path accepted by the PR file diff route.
 * Rejects empty strings, control characters, absolute paths, backslashes,
 * trailing slashes, and `.`/`..` segments.
 */
export function isValidGitHubPrFilePath(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > GITHUB_PR_FILE_DIFF_PATH_MAX) {
    return false;
  }
  if (hasControlChar(value)) return false;
  if (value.startsWith('/') || value.endsWith('/') || value.includes('\\')) {
    return false;
  }
  const segments = value.split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') return false;
  }
  return true;
}

function normalizeSafeHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > BLOB_URL_MAX ||
    hasControlChar(trimmed)
  ) {
    return undefined;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return undefined;
    }
    if (parsed.username !== '' || parsed.password !== '') return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

function normalizeFileStatus(raw: unknown): GitHubPullRequestFileStatus {
  if (
    typeof raw === 'string' &&
    VALID_FILE_STATUSES.has(raw as GitHubPullRequestFileStatus)
  ) {
    return raw as GitHubPullRequestFileStatus;
  }
  return 'modified';
}

function stripDisallowedPatchControlChars(value: string): string {
  const normalized = value.replace(/\r\n?/g, '\n');
  let result = '';
  let sliceStart = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    const code = normalized.charCodeAt(i);
    if ((code <= 31 && code !== 9 && code !== 10) || code === 127) {
      if (i > sliceStart) result += normalized.slice(sliceStart, i);
      sliceStart = i + 1;
    }
  }
  if (sliceStart === 0) return normalized;
  return sliceStart < normalized.length
    ? result + normalized.slice(sliceStart)
    : result;
}

function utf8CodeUnitBytes(codeUnit: number): number {
  if (codeUnit <= 0x7f) return 1;
  if (codeUnit <= 0x7ff) return 2;
  return 3;
}

/**
 * Sanitize and bound a unified diff patch by UTF-8 byte length. When truncation
 * occurs, cuts at the last complete newline boundary within `maxBytes` when
 * possible and never splits a multi-byte UTF-8 character or UTF-16 surrogate
 * pair.
 */
export function sanitizeBoundedPatch(
  raw: unknown,
  maxBytes = GITHUB_PR_FILE_DIFF_PATCH_MAX,
): { patch: string; truncated: boolean } {
  if (typeof raw !== 'string' || raw.length === 0) {
    return { patch: '', truncated: false };
  }
  const cleaned = stripDisallowedPatchControlChars(raw);
  if (Buffer.byteLength(cleaned, 'utf8') <= maxBytes) {
    return { patch: cleaned, truncated: false };
  }
  let bytes = 0;
  let fitEnd = 0;
  let lastNewlineCut = 0;
  for (let i = 0; i < cleaned.length; ) {
    const code = cleaned.charCodeAt(i);
    if (code === 10) {
      // Slicing up to `i` excludes this newline itself, keeping UTF-8 length <= maxBytes.
      lastNewlineCut = i;
    }
    let step = 1;
    let charBytes: number;
    if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      i + 1 < cleaned.length &&
      cleaned.charCodeAt(i + 1) >= 0xdc00 &&
      cleaned.charCodeAt(i + 1) <= 0xdfff
    ) {
      step = 2;
      charBytes = 4;
    } else {
      charBytes = utf8CodeUnitBytes(code);
    }
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    i += step;
    fitEnd = i;
  }
  const cut = lastNewlineCut > 0 ? lastNewlineCut : fitEnd;
  return { patch: cleaned.slice(0, cut), truncated: true };
}

function extractBlobCommitSha(blobUrl: string | undefined): string | undefined {
  if (!blobUrl) return undefined;
  try {
    const pathname = new URL(blobUrl).pathname;
    const match = BLOB_URL_COMMIT_RE.exec(pathname);
    return match?.[1]?.toLowerCase();
  } catch {
    return undefined;
  }
}

export function parseGitHubPullRequestFilesPageRest(
  rawJson: string,
  page: number,
  maxPatchBytes = GITHUB_PR_FILE_DIFF_PATCH_MAX,
): FetchGitHubPullRequestFilesPageResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'Unexpected response from GitHub pull request files API.',
    };
  }
  if (!Array.isArray(parsed)) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'Unexpected response from GitHub pull request files API.',
    };
  }

  const files: GitHubPullRequestFileDiff[] = [];
  let observedBlobHeadSha: string | undefined;
  let hasInconsistentBlobHeadSha = false;

  for (const item of parsed) {
    if (!isRecord(item)) continue;
    const filename = item['filename'];
    if (!isValidGitHubPrFilePath(filename)) continue;

    const status = normalizeFileStatus(item['status']);
    const previousPath = isValidGitHubPrFilePath(item['previous_filename'])
      ? item['previous_filename']
      : undefined;
    const additions = nonNegativeSafeInteger(item['additions']);
    const deletions = nonNegativeSafeInteger(item['deletions']);
    const rawChanges = item['changes'];
    const changes =
      typeof rawChanges === 'number' &&
      Number.isSafeInteger(rawChanges) &&
      rawChanges >= 0
        ? rawChanges
        : additions + deletions;
    const blobUrl = normalizeSafeHttpUrl(item['blob_url']);
    const blobSha =
      status !== 'removed' ? extractBlobCommitSha(blobUrl) : undefined;
    if (blobSha) {
      if (observedBlobHeadSha === undefined) {
        observedBlobHeadSha = blobSha;
      } else if (observedBlobHeadSha !== blobSha) {
        hasInconsistentBlobHeadSha = true;
      }
    }

    const { patch, truncated: patchTruncated } = sanitizeBoundedPatch(
      item['patch'],
      maxPatchBytes,
    );

    if (patch.length > 0) {
      files.push({
        path: filename,
        ...(previousPath !== undefined ? { previousPath } : {}),
        status,
        additions,
        deletions,
        changes,
        patch,
        ...(patchTruncated ? { truncated: true } : {}),
        ...(blobUrl !== undefined ? { blobUrl } : {}),
      });
    } else {
      const isTooLarge = changes > 0 || patchTruncated;
      const noPatchReason: GitHubPullRequestFileNoPatchReason = isTooLarge
        ? 'too_large'
        : status === 'renamed'
          ? 'renamed_without_changes'
          : 'binary_or_empty';
      files.push({
        path: filename,
        ...(previousPath !== undefined ? { previousPath } : {}),
        status,
        additions,
        deletions,
        changes,
        ...(isTooLarge ? { truncated: true } : {}),
        noPatchReason,
        ...(blobUrl !== undefined ? { blobUrl } : {}),
      });
    }
  }

  return {
    kind: 'ok',
    page: {
      page,
      files,
      hasMore:
        parsed.length >= GITHUB_PR_FILE_DIFF_PAGE_SIZE &&
        page < GITHUB_PR_FILE_DIFF_MAX_PAGES,
      ...(observedBlobHeadSha !== undefined && !hasInconsistentBlobHeadSha
        ? { observedBlobHeadSha }
        : {}),
      ...(hasInconsistentBlobHeadSha
        ? { hasInconsistentBlobHeadSha: true }
        : {}),
    },
  };
}

/**
 * Resolve a PR number in a workspace checkout (or explicit repository slug)
 * into its canonical GitHub URL, host, and authoritative `headRefOid`.
 */
export async function resolveWorkspacePullRequestHead(
  cwd: string,
  prNumber: number,
  options?: ResolveWorkspacePullRequestHeadOptions,
): Promise<ResolveWorkspacePullRequestHeadResult> {
  if (!Number.isSafeInteger(prNumber) || prNumber < 1) {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message: 'Pull request number must be a positive integer.',
    };
  }
  let repo: string | undefined;
  if (options?.repo !== undefined) {
    if (typeof options.repo !== 'string' || !isSafeGhRepoArg(options.repo)) {
      return {
        kind: 'error',
        reason: 'invalid_input',
        message: '`repo` must be a valid [host/]owner/repo slug.',
      };
    }
    repo = canonicalGhRepoArg(options.repo) ?? options.repo;
  }
  const cwdError = actionWorkingDirectoryError(cwd);
  if (cwdError) return cwdError;

  const gitRoot = findGitRoot(cwd) ?? (repo !== undefined ? cwd : undefined);
  if (gitRoot === undefined) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'The workspace is not a git repository.',
    };
  }

  const args = [
    'pr',
    'view',
    String(prNumber),
    '--json',
    'number,url,headRefOid',
  ];
  if (repo !== undefined) args.push('--repo', repo);

  const timeoutMs = GH_BLOCKING_REVIEWS_TIMEOUT_MS;
  const raw = await runGhRaw(
    args,
    gitRoot,
    options?.env,
    timeoutMs,
    options?.signal,
  );
  if (raw.error) {
    return classifyGhFailure(
      Object.assign(raw.error, { stderr: raw.stderr }),
      'gh pr view',
      timeoutMs,
      options?.env,
      cwd,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.stdout);
  } catch {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned an unreadable pull request response.',
      ...fallbackBinaryField(ghEnv(options?.env), cwd),
    };
  }
  if (!isRecord(parsed)) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned an unreadable pull request response.',
      ...fallbackBinaryField(ghEnv(options?.env), cwd),
    };
  }
  if (
    typeof parsed['number'] !== 'number' ||
    !Number.isSafeInteger(parsed['number']) ||
    parsed['number'] !== prNumber
  ) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned a different pull request than requested.',
      ...fallbackBinaryField(ghEnv(options?.env), cwd),
    };
  }
  const canonicalUrl =
    typeof parsed['url'] === 'string'
      ? pullRequestViewUrl(parsed['url'])
      : undefined;
  const target = canonicalUrl
    ? parseGitHubPullRequestTarget(canonicalUrl)
    : undefined;
  if (!canonicalUrl || !target || target.number !== prNumber) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned an invalid pull request URL.',
      ...fallbackBinaryField(ghEnv(options?.env), cwd),
    };
  }
  const rawHeadSha =
    typeof parsed['headRefOid'] === 'string' ? parsed['headRefOid'].trim() : '';
  const headSha =
    rawHeadSha.length > 0 && isValidGitHubHeadSha(rawHeadSha)
      ? rawHeadSha.toLowerCase()
      : undefined;

  return {
    kind: 'ok',
    number: prNumber,
    url: canonicalUrl,
    host: target.host,
    ...(headSha !== undefined ? { headSha } : {}),
  };
}

/**
 * Fetch one REST page of changed files (with per-file unified diff patches)
 * for a resolved canonical GitHub pull request URL.
 */
export async function fetchGitHubPullRequestFilesPage(
  prUrl: string,
  cwd: string,
  options: FetchGitHubPullRequestFilesPageOptions,
): Promise<FetchGitHubPullRequestFilesPageResult> {
  const target = parseGitHubPullRequestTarget(prUrl);
  if (!target) {
    return {
      kind: 'error',
      reason: 'invalid_url',
      message: 'Pull request URL is not a supported GitHub pull request URL.',
    };
  }
  if (
    !Number.isSafeInteger(options.page) ||
    options.page < 1 ||
    options.page > GITHUB_PR_FILE_DIFF_MAX_PAGES
  ) {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message: `page must be an integer between 1 and ${GITHUB_PR_FILE_DIFF_MAX_PAGES}.`,
    };
  }
  const cwdError = actionWorkingDirectoryError(cwd);
  if (cwdError) return cwdError;

  const { hostArgs, childEnv } = ghHostDispatch(target, options.env);
  const endpoint = `repos/${target.owner}/${target.repo}/pulls/${target.number}/files?per_page=${GITHUB_PR_FILE_DIFF_PAGE_SIZE}&page=${options.page}`;
  const args = ['api', ...hostArgs, ...GITHUB_API_HEADERS, endpoint];

  const timeoutMs = GH_BLOCKING_REVIEWS_TIMEOUT_MS;
  const raw = await runGhRaw(args, cwd, childEnv, timeoutMs, options.signal);
  const binaryField = fallbackBinaryField(ghEnv(childEnv), cwd);
  if (raw.error) {
    return classifyGhFailure(
      Object.assign(raw.error, { stderr: raw.stderr }),
      'gh api pull-files',
      timeoutMs,
      childEnv,
      cwd,
    );
  }

  const parsed = parseGitHubPullRequestFilesPageRest(raw.stdout, options.page);
  if (parsed.kind === 'error') {
    return { ...parsed, ...binaryField };
  }
  return parsed;
}

/**
 * Check whether an observed commit SHA from REST `blob_url` conflicts with the
 * PR's resolved `headSha` (e.g. a concurrent push landed mid-fetch).
 */
export function hasHeadShaConflict(
  resolvedHeadSha: string | undefined,
  page: GitHubPullRequestFileDiffPage,
): boolean {
  if (page.hasInconsistentBlobHeadSha) return true;
  if (
    resolvedHeadSha !== undefined &&
    FULL_HEAD_SHA_RE.test(resolvedHeadSha) &&
    page.observedBlobHeadSha !== undefined &&
    page.observedBlobHeadSha.toLowerCase() !== resolvedHeadSha.toLowerCase()
  ) {
    return true;
  }
  return false;
}

/**
 * Resolve a PR and fetch a single file's unified diff on demand by scanning
 * bounded REST pages until the requested file path is located.
 */
export async function fetchWorkspaceGitHubPullRequestFileDiff(
  cwd: string,
  prNumber: number,
  filePath: string,
  options?: FetchWorkspaceGitHubPullRequestFileDiffOptions,
): Promise<FetchGitHubPullRequestFileDiffResult> {
  if (!isValidGitHubPrFilePath(filePath)) {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message: '`path` must be a valid repository-relative file path.',
    };
  }

  const resolved = await resolveWorkspacePullRequestHead(cwd, prNumber, {
    ...(options?.repo !== undefined ? { repo: options.repo } : {}),
    ...(options?.env !== undefined ? { env: options.env } : {}),
    ...(options?.signal !== undefined ? { signal: options.signal } : {}),
  });
  if (resolved.kind === 'error') return resolved;

  if (options?.isResolvedHostAllowed !== undefined) {
    const allowed = await options.isResolvedHostAllowed(resolved.host);
    if (!allowed) {
      return {
        kind: 'error',
        reason: 'invalid_input',
        message: 'pull request host is not configured for this workspace',
      };
    }
  }

  let effectiveHeadSha = resolved.headSha;
  for (let page = 1; page <= GITHUB_PR_FILE_DIFF_MAX_PAGES; page += 1) {
    const pageResult = await fetchGitHubPullRequestFilesPage(
      resolved.url,
      cwd,
      {
        page,
        ...(options?.env !== undefined ? { env: options.env } : {}),
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      },
    );
    if (pageResult.kind === 'error') return pageResult;

    if (hasHeadShaConflict(effectiveHeadSha, pageResult.page)) {
      return {
        kind: 'error',
        reason: 'head_mismatch',
        message: 'Pull request head commit changed while loading file diff.',
      };
    }
    if (
      effectiveHeadSha !== undefined &&
      pageResult.page.observedBlobHeadSha === undefined
    ) {
      const confirm = await resolveWorkspacePullRequestHead(cwd, prNumber, {
        ...(options?.repo !== undefined ? { repo: options.repo } : {}),
        ...(options?.env !== undefined ? { env: options.env } : {}),
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      });
      if (confirm.kind === 'error') return confirm;
      if (
        confirm.url !== resolved.url ||
        (confirm.headSha !== undefined && confirm.headSha !== effectiveHeadSha)
      ) {
        return {
          kind: 'error',
          reason: 'head_mismatch',
          message: 'Pull request head commit changed while loading file diff.',
        };
      }
    }
    if (
      effectiveHeadSha === undefined &&
      pageResult.page.observedBlobHeadSha !== undefined
    ) {
      effectiveHeadSha = pageResult.page.observedBlobHeadSha;
    }

    const match = pageResult.page.files.find((f) => f.path === filePath);
    if (match) {
      return {
        kind: 'ok',
        prUrl: resolved.url,
        prHost: resolved.host,
        ...(effectiveHeadSha !== undefined
          ? { headSha: effectiveHeadSha }
          : {}),
        file: match,
      };
    }
    if (!pageResult.page.hasMore) break;
  }

  return {
    kind: 'error',
    reason: 'not_found',
    message: 'File was not found in this pull request.',
  };
}
