/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionPrState } from '../services/session-pr-service.js';
import {
  fallbackBinaryField,
  ghEnv,
  ghErrorMessage,
  isGitHubRateLimitMessage,
  parsePullRequestViewUrlParts,
  runGh,
  runGhRaw,
  sanitizeBoundedText,
  viewWorkingDirectoryProblem,
} from './github-prs.js';

export const GH_ACTION_TIMEOUT_MS = 30_000;
export const GH_BLOCKING_REVIEWS_TIMEOUT_MS = 15_000;
export const GITHUB_API_HEADERS = [
  '-H',
  'Accept: application/vnd.github+json',
  '-H',
  'X-GitHub-Api-Version: 2022-11-28',
] as const;

const HEAD_SHA_RE = /^[0-9a-f]{7,64}$/i;
const REVIEW_ID_RE = /^[1-9]\d{0,24}$/;
const REVIEW_BODY_EXCERPT_MAX = 280;
const UPDATE_BRANCH_MESSAGE_MAX = 300;
export const GITHUB_PR_DISMISS_MESSAGE_MAX = 1000;

export interface GitHubPullRequestTarget {
  host: string;
  hostname: string;
  hasPort: boolean;
  owner: string;
  repo: string;
  number: number;
}

export type GitHubPrActionFailureReason =
  | 'invalid_url'
  | 'invalid_input'
  | 'cli_unavailable'
  | 'merge_conflict'
  | 'head_mismatch'
  | 'base_mismatch'
  | 'forbidden'
  | 'not_found'
  | 'unprocessable'
  | 'rate_limited'
  | 'timed_out'
  | 'failed';

export interface UpdateGitHubPullRequestBranchOptions {
  expectedHeadSha?: string;
  env?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
}

export type UpdateGitHubPullRequestBranchResult =
  | { kind: 'ok'; message: string }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
    };

export interface GitHubPullRequestBlockingReview {
  id: string;
  author: string;
  submittedAt: string;
  commitSha?: string;
  bodyExcerpt?: string;
}

export interface GitHubPullRequestBlockingReviews {
  state: SessionPrState;
  headSha?: string;
  viewerLogin?: string;
  reviews: GitHubPullRequestBlockingReview[];
  truncated?: boolean;
}

export type FetchGitHubPullRequestBlockingReviewsResult =
  | ({ kind: 'ok' } & GitHubPullRequestBlockingReviews)
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
    };

export interface DismissGitHubPullRequestReviewOptions {
  reviewId: string;
  message: string;
  env?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
}

export type DismissGitHubPullRequestReviewResult =
  | { kind: 'ok'; reviewId: string }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
    };

const GITHUB_REF_MAX = 255;
// Only ASCII space is padding. Git permits other space characters in refs.
const REF_EDGE_SPACE = /^ *[^\S ]|[^\S ] *$/u;
const REF_UNSAFE_CHAR = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u;
const REF_DEFAULT_IGNORABLE = /\p{Default_Ignorable_Code_Point}/u;
const REF_EMOJI_BASE = /\p{Extended_Pictographic}/u;
const REF_EMOJI_MODIFIER = /\p{Emoji_Modifier}/u;
const KEYCAP_BASE = /^[0-9#*]$/;

function hasUnsafeRefCharacters(value: string): boolean {
  if (REF_UNSAFE_CHAR.test(value)) return true;
  const chars = Array.from(value);
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index]!;
    if (!REF_DEFAULT_IGNORABLE.test(char)) continue;
    if (char !== '\uFE0E' && char !== '\uFE0F') return true;
    const previous = chars[index - 1];
    const beforePrevious = chars[index - 2];
    const next = chars[index + 1];
    const afterEmoji =
      previous !== undefined &&
      (REF_EMOJI_BASE.test(previous) ||
        (REF_EMOJI_MODIFIER.test(previous) &&
          beforePrevious !== undefined &&
          REF_EMOJI_BASE.test(beforePrevious)));
    const afterKeycapBase =
      previous !== undefined && KEYCAP_BASE.test(previous) && next === '\u20E3';
    if (!afterEmoji && !afterKeycapBase) return true;
  }
  return false;
}

export function trimGitHubRef(raw: unknown): string | undefined {
  if (
    typeof raw !== 'string' ||
    REF_EDGE_SPACE.test(raw) ||
    hasUnsafeRefCharacters(raw)
  )
    return undefined;
  const value = raw.trim();
  if (
    value.length === 0 ||
    value.length > GITHUB_REF_MAX ||
    value.includes(' ') ||
    /[~^:?*[\\]/.test(value) ||
    value === '@' ||
    value === 'HEAD' ||
    value.startsWith('-') ||
    value.startsWith('/') ||
    value.startsWith('.') ||
    value.endsWith('/') ||
    value.endsWith('.') ||
    value.includes('..') ||
    value.includes('//') ||
    value.includes('@{')
  ) {
    return undefined;
  }
  return value
    .split('/')
    .every(
      (segment) =>
        segment.length > 0 &&
        !segment.startsWith('.') &&
        !segment.endsWith('.lock'),
    )
    ? value
    : undefined;
}

export function isValidGitHubHeadSha(value: string): boolean {
  return HEAD_SHA_RE.test(value);
}

export function isValidGitHubReviewId(value: string): boolean {
  return REVIEW_ID_RE.test(value);
}

export function hasDisallowedMessageControlChar(value: string): boolean {
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (
      (code <= 31 && code !== 9 && code !== 10 && code !== 13) ||
      code === 127
    ) {
      return true;
    }
  }
  return false;
}

export function normalizeDismissReviewMessage(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > GITHUB_PR_DISMISS_MESSAGE_MAX ||
    hasDisallowedMessageControlChar(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

export function parseGitHubPullRequestTarget(
  url: string,
): GitHubPullRequestTarget | undefined {
  const parts = parsePullRequestViewUrlParts(url);
  if (!parts) return undefined;
  return {
    host: parts.host,
    hostname: parts.hostname,
    hasPort: parts.hasPort,
    owner: parts.owner,
    repo: parts.repo,
    number: parts.number,
  };
}

export function ghHostDispatch(
  target: GitHubPullRequestTarget,
  env?: Readonly<Record<string, string | undefined>>,
): {
  hostArgs: readonly string[];
  childEnv: Readonly<Record<string, string | undefined>> | undefined;
} {
  // `gh api --hostname` rejects `host:port`, whereas `GH_HOST` accepts it and
  // survives `ghEnv()`. Fold only `www.github.com` -> `github.com` to match
  // `canonicalGhRepoHost` / `isAllowedPrSelectorHost` without touching
  // enterprise `www.<host>` names.
  const hostname =
    target.hostname.toLowerCase() === 'www.github.com'
      ? 'github.com'
      : target.hostname;
  const hostArgs = target.hasPort ? [] : ['--hostname', hostname];
  const childEnv = target.hasPort
    ? { ...(env ?? process.env), GH_HOST: target.host }
    : env;
  return { hostArgs, childEnv };
}

export function actionWorkingDirectoryError(
  cwd: string,
): { kind: 'error'; reason: 'failed'; message: string } | undefined {
  const cwdProblem = viewWorkingDirectoryProblem(cwd);
  if (cwdProblem === undefined) return undefined;
  return {
    kind: 'error',
    reason: 'failed',
    message:
      cwdProblem.reason === 'cwd_missing'
        ? 'The session workspace directory does not exist.'
        : 'The session workspace directory is unavailable.',
  };
}

export function classifyGhFailure(
  error: unknown,
  commandLabel: string,
  timeoutMs: number,
  env: Readonly<Record<string, string | undefined>> | undefined,
  cwd: string,
): {
  kind: 'error';
  reason: GitHubPrActionFailureReason;
  message: string;
  binary?: string;
} {
  const binaryField = fallbackBinaryField(ghEnv(env), cwd);
  const failure = error as {
    code?: unknown;
    name?: unknown;
    killed?: unknown;
  } | null;
  if (failure?.code === 'ENOENT') {
    return {
      kind: 'error',
      reason: 'cli_unavailable',
      message: 'GitHub CLI (`gh`) is not available on this host.',
      ...binaryField,
    };
  }
  if (failure?.code === 'ABORT_ERR' || failure?.name === 'AbortError') {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'The GitHub request was aborted.',
      ...binaryField,
    };
  }
  const message = ghErrorMessage(error, commandLabel, timeoutMs);
  if (failure?.killed === true) {
    return {
      kind: 'error',
      reason: 'timed_out',
      message,
      ...binaryField,
    };
  }
  if (isGitHubRateLimitMessage(message)) {
    return {
      kind: 'error',
      reason: 'rate_limited',
      message,
      ...binaryField,
    };
  }
  if (
    /merge conflict|could not be merged|has conflicts|cannot be merged/i.test(
      message,
    )
  ) {
    return {
      kind: 'error',
      reason: 'merge_conflict',
      message,
      ...binaryField,
    };
  }
  if (
    /expected head sha|expected_head_sha|head sha.*does not match|did not match|head branch was modified/i.test(
      message,
    )
  ) {
    return {
      kind: 'error',
      reason: 'head_mismatch',
      message,
      ...binaryField,
    };
  }
  if (
    /\bHTTP 403\b|resource not accessible|must have (?:push|write|admin) access|forbidden|not allowed to dismiss|not authorized to merge|protected branch hook declined/i.test(
      message,
    )
  ) {
    return {
      kind: 'error',
      reason: 'forbidden',
      message,
      ...binaryField,
    };
  }
  if (
    /\bHTTP 404\b|not found|could not resolve to a (?:repository|pullrequest)/i.test(
      message,
    )
  ) {
    return {
      kind: 'error',
      reason: 'not_found',
      message,
      ...binaryField,
    };
  }
  if (
    /\bHTTP 405\b|\bHTTP 422\b|unprocessable|not open|not mergeable|already (?:been )?(?:dismissed|merged)|cannot dismiss|auto-merge is not allowed|unstable status|clean status|has[_ ]hooks status|is a draft|base branch policy prohibits|required status check/i.test(
      message,
    )
  ) {
    return {
      kind: 'error',
      reason: 'unprocessable',
      message,
      ...binaryField,
    };
  }
  return {
    kind: 'error',
    reason: 'failed',
    message,
    ...binaryField,
  };
}

/**
 * Ask GitHub to update a pull request's head branch with the latest base
 * branch via server-side merge (`PUT .../pulls/{number}/update-branch`).
 */
export async function updateGitHubPullRequestBranch(
  url: string,
  cwd: string,
  options?: UpdateGitHubPullRequestBranchOptions,
): Promise<UpdateGitHubPullRequestBranchResult> {
  const target = parseGitHubPullRequestTarget(url);
  if (!target) {
    return {
      kind: 'error',
      reason: 'invalid_url',
      message: 'Invalid GitHub pull request URL',
    };
  }
  const expectedHeadSha = options?.expectedHeadSha?.trim();
  if (expectedHeadSha !== undefined && expectedHeadSha !== '') {
    if (!isValidGitHubHeadSha(expectedHeadSha)) {
      return {
        kind: 'error',
        reason: 'invalid_input',
        message: 'Invalid expected_head_sha value',
      };
    }
  }
  const cwdError = actionWorkingDirectoryError(cwd);
  if (cwdError !== undefined) return cwdError;
  const { hostArgs, childEnv } = ghHostDispatch(target, options?.env);
  const args = [
    'api',
    '--method',
    'PUT',
    ...hostArgs,
    ...GITHUB_API_HEADERS,
    `repos/${target.owner}/${target.repo}/pulls/${target.number}/update-branch`,
  ];
  if (expectedHeadSha) {
    args.push('-f', `expected_head_sha=${expectedHeadSha}`);
  }
  try {
    const stdout = await runGh(
      args,
      cwd,
      childEnv,
      GH_ACTION_TIMEOUT_MS,
      options?.signal,
    );
    let message = 'Updating pull request branch.';
    if (stdout.trim()) {
      try {
        const parsed = JSON.parse(stdout) as Record<string, unknown>;
        if (typeof parsed['message'] === 'string') {
          const clean = sanitizeBoundedText(
            parsed['message'],
            UPDATE_BRANCH_MESSAGE_MAX,
          );
          if (clean) message = clean;
        }
      } catch {
        // Non-JSON or empty response on 202 still indicates accepted update.
      }
    }
    return { kind: 'ok', message };
  } catch (error) {
    return classifyGhFailure(
      error,
      'gh api update-branch',
      GH_ACTION_TIMEOUT_MS,
      childEnv,
      cwd,
    );
  }
}

const GH_BLOCKING_REVIEWS_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      state
      headRefOid
      latestOpinionatedReviews(last: 50) {
        pageInfo { hasPreviousPage }
        nodes {
          fullDatabaseId
          state
          submittedAt
          body
          author { login }
          commit { oid }
        }
      }
    }
  }
}`;

function parsePrState(raw: unknown): SessionPrState | undefined {
  if (typeof raw !== 'string') return undefined;
  const upper = raw.toUpperCase();
  if (upper === 'OPEN') return 'open';
  if (upper === 'MERGED') return 'merged';
  if (upper === 'CLOSED') return 'closed';
  return undefined;
}

function normalizeReviewDatabaseId(raw: unknown): string | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return isValidGitHubReviewId(trimmed) ? trimmed : undefined;
  }
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) {
    const asString = String(raw);
    return isValidGitHubReviewId(asString) ? asString : undefined;
  }
  return undefined;
}

function parseBlockingReviewsResponse(stdout: string):
  | { kind: 'ok'; data: GitHubPullRequestBlockingReviews }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      fromGraphqlPayload?: boolean;
    } {
  let payload: unknown;
  try {
    payload = JSON.parse(stdout);
  } catch {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'Unexpected response from GitHub GraphQL API.',
    };
  }
  if (typeof payload !== 'object' || payload === null) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'Unexpected response from GitHub GraphQL API.',
    };
  }
  const root = payload as {
    data?: {
      viewer?: { login?: unknown } | null;
      repository?: {
        pullRequest?: {
          state?: unknown;
          headRefOid?: unknown;
          latestOpinionatedReviews?: {
            pageInfo?: { hasPreviousPage?: unknown } | null;
            nodes?: unknown;
          } | null;
        } | null;
      } | null;
    } | null;
    errors?: Array<{ message?: unknown }>;
  };

  const pr = root.data?.repository?.pullRequest;
  if (!pr) {
    const firstError =
      Array.isArray(root.errors) && typeof root.errors[0]?.message === 'string'
        ? sanitizeBoundedText(root.errors[0].message, 300)
        : undefined;
    if (firstError && isGitHubRateLimitMessage(firstError)) {
      return {
        kind: 'error',
        reason: 'rate_limited',
        message: firstError,
        fromGraphqlPayload: true,
      };
    }
    if (
      firstError &&
      /forbidden|resource not accessible|insufficient/i.test(firstError)
    ) {
      return {
        kind: 'error',
        reason: 'forbidden',
        message: firstError,
        fromGraphqlPayload: true,
      };
    }
    if (firstError && /could not resolve|not found/i.test(firstError)) {
      return {
        kind: 'error',
        reason: 'not_found',
        message: firstError,
        fromGraphqlPayload: true,
      };
    }
    return {
      kind: 'error',
      reason: firstError ? 'failed' : 'not_found',
      message: firstError || 'Pull request was not found on GitHub.',
      fromGraphqlPayload: Boolean(firstError || root.data !== undefined),
    };
  }

  const state = parsePrState(pr.state);
  if (!state) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned an unrecognized pull request state.',
    };
  }

  const headSha =
    typeof pr.headRefOid === 'string' && isValidGitHubHeadSha(pr.headRefOid)
      ? pr.headRefOid
      : undefined;
  const rawViewer =
    typeof root.data?.viewer?.login === 'string'
      ? sanitizeBoundedText(root.data.viewer.login, 100)
      : '';
  const viewerLogin = rawViewer || undefined;

  const rawNodes = Array.isArray(pr.latestOpinionatedReviews?.nodes)
    ? pr.latestOpinionatedReviews.nodes
    : [];
  const reviews: GitHubPullRequestBlockingReview[] = [];
  for (const item of rawNodes) {
    if (typeof item !== 'object' || item === null) continue;
    const node = item as {
      fullDatabaseId?: unknown;
      state?: unknown;
      submittedAt?: unknown;
      body?: unknown;
      author?: { login?: unknown } | null;
      commit?: { oid?: unknown } | null;
    };
    if (node.state !== 'CHANGES_REQUESTED') continue;
    const id = normalizeReviewDatabaseId(node.fullDatabaseId);
    if (!id) continue;
    const submittedAt =
      typeof node.submittedAt === 'string' &&
      Number.isFinite(Date.parse(node.submittedAt))
        ? node.submittedAt
        : undefined;
    if (!submittedAt) continue;
    const rawAuthor =
      typeof node.author?.login === 'string'
        ? sanitizeBoundedText(node.author.login, 100)
        : '';
    const author = rawAuthor || 'ghost';
    const commitSha =
      typeof node.commit?.oid === 'string' &&
      isValidGitHubHeadSha(node.commit.oid)
        ? node.commit.oid
        : undefined;
    const rawBody =
      typeof node.body === 'string'
        ? sanitizeBoundedText(
            node.body.replace(/\s+/g, ' '),
            REVIEW_BODY_EXCERPT_MAX,
          )
        : '';
    reviews.push({
      id,
      author,
      submittedAt,
      ...(commitSha ? { commitSha } : {}),
      ...(rawBody ? { bodyExcerpt: rawBody } : {}),
    });
  }

  reviews.sort((a, b) => {
    const timeDiff = Date.parse(b.submittedAt) - Date.parse(a.submittedAt);
    if (timeDiff !== 0) return timeDiff;
    return a.id.localeCompare(b.id);
  });

  const truncated =
    pr.latestOpinionatedReviews?.pageInfo?.hasPreviousPage === true;

  return {
    kind: 'ok',
    data: {
      state,
      ...(headSha ? { headSha } : {}),
      ...(viewerLogin ? { viewerLogin } : {}),
      reviews,
      ...(truncated ? { truncated: true } : {}),
    },
  };
}

/**
 * Fetch the live list of active `CHANGES_REQUESTED` reviews on a pull request
 * via `latestOpinionatedReviews`.
 */
export async function fetchGitHubPullRequestBlockingReviews(
  url: string,
  cwd: string,
  options?: {
    env?: Readonly<Record<string, string | undefined>>;
    signal?: AbortSignal;
  },
): Promise<FetchGitHubPullRequestBlockingReviewsResult> {
  const target = parseGitHubPullRequestTarget(url);
  if (!target) {
    return {
      kind: 'error',
      reason: 'invalid_url',
      message: 'Invalid GitHub pull request URL',
    };
  }
  const cwdError = actionWorkingDirectoryError(cwd);
  if (cwdError !== undefined) return cwdError;
  const { hostArgs, childEnv } = ghHostDispatch(target, options?.env);
  const { error, stdout, stderr, aborted } = await runGhRaw(
    [
      'api',
      'graphql',
      ...hostArgs,
      '-f',
      `query=${GH_BLOCKING_REVIEWS_QUERY}`,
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
  // Real `gh api graphql` exits non-zero whenever the JSON payload contains
  // GraphQL `errors`, even while writing the full payload to stdout. Timeout
  // kills, aborts, or empty stdout leave no usable payload and go straight to
  // `classifyGhFailure`.
  if (error && (aborted || error.killed || !stdout.trim())) {
    return classifyGhFailure(
      Object.assign(error, { stderr }),
      'gh api graphql',
      GH_BLOCKING_REVIEWS_TIMEOUT_MS,
      childEnv,
      cwd,
    );
  }
  const parsed = parseBlockingReviewsResponse(stdout);
  if (parsed.kind === 'error') {
    if (error && !parsed.fromGraphqlPayload) {
      return classifyGhFailure(
        Object.assign(error, { stderr }),
        'gh api graphql',
        GH_BLOCKING_REVIEWS_TIMEOUT_MS,
        childEnv,
        cwd,
      );
    }
    return {
      kind: 'error',
      reason: parsed.reason,
      message: parsed.message,
      ...fallbackBinaryField(ghEnv(childEnv), cwd),
    };
  }
  return { kind: 'ok', ...parsed.data };
}

/**
 * Dismiss a specific review on a pull request via GitHub's REST endpoint so
 * GitHub enforces that `reviewId` belongs to the exact `{owner}/{repo}` and PR
 * number bound to the session.
 */
export async function dismissGitHubPullRequestReview(
  url: string,
  cwd: string,
  options: DismissGitHubPullRequestReviewOptions,
): Promise<DismissGitHubPullRequestReviewResult> {
  const target = parseGitHubPullRequestTarget(url);
  if (!target) {
    return {
      kind: 'error',
      reason: 'invalid_url',
      message: 'Invalid GitHub pull request URL',
    };
  }
  const reviewId = options.reviewId.trim();
  if (!isValidGitHubReviewId(reviewId)) {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message: 'Invalid pull request review id',
    };
  }
  const message = normalizeDismissReviewMessage(options.message);
  if (!message) {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message: `Dismissal message must be 1..${GITHUB_PR_DISMISS_MESSAGE_MAX} characters without control characters.`,
    };
  }
  const cwdError = actionWorkingDirectoryError(cwd);
  if (cwdError !== undefined) return cwdError;
  const { hostArgs, childEnv } = ghHostDispatch(target, options.env);
  try {
    await runGh(
      [
        'api',
        '--method',
        'PUT',
        ...hostArgs,
        ...GITHUB_API_HEADERS,
        `repos/${target.owner}/${target.repo}/pulls/${target.number}/reviews/${reviewId}/dismissals`,
        '-f',
        `message=${message}`,
        '-f',
        'event=DISMISS',
      ],
      cwd,
      childEnv,
      GH_ACTION_TIMEOUT_MS,
      options.signal,
    );
    return { kind: 'ok', reviewId };
  } catch (error) {
    return classifyGhFailure(
      error,
      'gh api dismiss-review',
      GH_ACTION_TIMEOUT_MS,
      childEnv,
      cwd,
    );
  }
}
