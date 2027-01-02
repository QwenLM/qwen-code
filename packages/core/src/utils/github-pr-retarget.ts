/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionPrState } from '../services/session-pr-service.js';
import {
  actionWorkingDirectoryError,
  classifyGhFailure,
  GH_ACTION_TIMEOUT_MS,
  GH_BLOCKING_REVIEWS_TIMEOUT_MS,
  ghHostDispatch,
  GITHUB_API_HEADERS,
  parseGitHubPullRequestTarget,
  trimGitHubRef,
  type GitHubPrActionFailureReason,
} from './github-pr-actions.js';
import {
  fallbackBinaryField,
  ghEnv,
  isGitHubRateLimitMessage,
  runGh,
  runGhRaw,
  sanitizeBoundedText,
} from './github-prs.js';

export const GITHUB_PR_BASE_REF_MAX = 255;
const TITLE_MAX = 300;
const LOGIN_MAX = 100;
const RETARGET_BRANCH_LIMIT = 50;

export interface GitHubPullRequestRetargetInfo {
  state: SessionPrState;
  isCrossRepository?: boolean;
  title?: string;
  headRefName?: string;
  baseRefName?: string;
  defaultBranch?: string;
  branches: string[];
  branchesTruncated?: boolean;
  viewerLogin?: string;
  viewerCanUpdate?: boolean;
}

export interface FetchGitHubPullRequestRetargetInfoOptions {
  env?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
}

export type FetchGitHubPullRequestRetargetInfoResult =
  | ({ kind: 'ok' } & GitHubPullRequestRetargetInfo)
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
    };

export interface RetargetGitHubPullRequestBaseOptions {
  baseBranch: string;
  expectedBaseRefName: string;
  env?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
}

export type RetargetGitHubPullRequestBaseResult =
  | {
      kind: 'ok';
      retargeted: true;
      previousBaseRefName: string;
      baseRefName: string;
      headRefName?: string;
    }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
    };

const INVALID_REF_CHARS = /[\p{Cc}\p{Cf} \u2028\u2029~^:?*[\\]/u;
const UNSUPPORTED_BASE = {
  kind: 'error',
  reason: 'unprocessable',
  message:
    'The current GitHub base branch cannot be represented safely. Check the branch on GitHub.',
} as const;

function hasAnyControlChar(value: string): boolean {
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code <= 31 || code === 127) return true;
  }
  return false;
}

export function isValidGitHubBaseBranchName(value: string): boolean {
  if (
    value.length === 0 ||
    value.length > GITHUB_PR_BASE_REF_MAX ||
    value !== value.trim() ||
    INVALID_REF_CHARS.test(value)
  ) {
    return false;
  }
  if (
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
    return false;
  }
  return value
    .split('/')
    .every(
      (segment) =>
        segment.length > 0 &&
        !segment.startsWith('.') &&
        !segment.endsWith('.lock'),
    );
}

function parsePrState(raw: unknown): SessionPrState | undefined {
  if (typeof raw !== 'string') return undefined;
  switch (raw.trim().toUpperCase()) {
    case 'OPEN':
      return 'open';
    case 'MERGED':
      return 'merged';
    case 'CLOSED':
      return 'closed';
    default:
      return undefined;
  }
}

export function normalizeGitHubBaseBranchName(
  raw: unknown,
): string | undefined {
  const trimmed = trimGitHubRef(raw);
  return trimmed && isValidGitHubBaseBranchName(trimmed) ? trimmed : undefined;
}

function normalizeLogin(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > LOGIN_MAX ||
    hasAnyControlChar(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

function classifyGraphqlErrors(
  errors: unknown[],
  fallbackMessage: string,
): {
  kind: 'error';
  reason: GitHubPrActionFailureReason;
  message: string;
} {
  const messages: string[] = [];
  const types: string[] = [];
  for (const item of errors) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const type = record['type'];
    if (typeof type === 'string' && type.trim()) {
      types.push(type.trim().toUpperCase());
    }
    const msg = record['message'];
    if (typeof msg === 'string' && msg.trim()) {
      const clean = sanitizeBoundedText(msg, 300);
      if (clean) messages.push(clean);
    }
  }
  const combined = messages.join('; ') || fallbackMessage;
  if (
    types.includes('NOT_FOUND') ||
    /could not resolve to a (?:repository|pullrequest|node)|not found/i.test(
      combined,
    )
  ) {
    return { kind: 'error', reason: 'not_found', message: combined };
  }
  if (
    types.includes('RATE_LIMITED') ||
    types.includes('RESOURCE_LIMITS_EXCEEDED') ||
    isGitHubRateLimitMessage(combined)
  ) {
    return { kind: 'error', reason: 'rate_limited', message: combined };
  }
  if (
    types.includes('FORBIDDEN') ||
    types.includes('UNAUTHORIZED') ||
    /forbidden|resource not accessible|insufficient|must have|must grant|not authorized|not have permission|permission denied|requires authentication|bad credentials|read[- ]only|viewer cannot/i.test(
      combined,
    )
  ) {
    return { kind: 'error', reason: 'forbidden', message: combined };
  }
  if (
    types.includes('UNPROCESSABLE') ||
    types.includes('INVALID_INPUT') ||
    /unprocessable|not open|validation failed|is not a valid/i.test(combined)
  ) {
    return { kind: 'error', reason: 'unprocessable', message: combined };
  }
  return { kind: 'error', reason: 'failed', message: combined };
}

const GH_RETARGET_INFO_QUERY = `query($owner: String!, $repo: String!, $number: Int!, $branchLimit: Int!) {
  viewer { login }
  repository(owner: $owner, name: $repo) {
    defaultBranchRef { name }
    refs(refPrefix: "refs/heads/", first: $branchLimit, orderBy: { field: ALPHABETICAL, direction: ASC }) {
      pageInfo { hasNextPage }
      nodes { name }
    }
    pullRequest(number: $number) {
      state
      isCrossRepository
      title
      headRefName
      baseRefName
      viewerCanUpdate
    }
  }
}`;

const GH_RETARGET_PRECHECK_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      state
      isCrossRepository
      headRefName
      baseRefName
    }
  }
}`;

function parseRetargetInfoResponse(stdout: string):
  | { kind: 'ok'; data: GitHubPullRequestRetargetInfo }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      fromGraphqlPayload?: boolean;
    } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return {
      kind: 'error',
      reason: 'failed',
      message:
        'Unexpected response from GitHub while loading PR retarget info.',
    };
  }
  if (!parsed || typeof parsed !== 'object') {
    return {
      kind: 'error',
      reason: 'failed',
      message:
        'Unexpected response from GitHub while loading PR retarget info.',
    };
  }
  const root = parsed as Record<string, unknown>;
  const data = root['data'] as Record<string, unknown> | null | undefined;
  const repo = data?.['repository'] as
    | Record<string, unknown>
    | null
    | undefined;
  const pr = repo?.['pullRequest'] as
    | Record<string, unknown>
    | null
    | undefined;
  const errors = Array.isArray(root['errors']) ? root['errors'] : [];
  if (errors.length > 0) {
    return {
      ...classifyGraphqlErrors(
        errors,
        'Failed to load pull request retarget info.',
      ),
      fromGraphqlPayload: true,
    };
  }
  if (!pr) {
    return {
      kind: 'error',
      reason: 'not_found',
      message: 'Pull request was not found.',
      fromGraphqlPayload: true,
    };
  }

  const state = parsePrState(pr['state']);
  if (!state) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned an unexpected pull request state.',
    };
  }

  const viewer = data?.['viewer'] as Record<string, unknown> | null | undefined;
  const viewerLogin = normalizeLogin(viewer?.['login']);
  const defaultBranchRef = repo?.['defaultBranchRef'] as
    | Record<string, unknown>
    | null
    | undefined;
  const defaultBranch = normalizeGitHubBaseBranchName(
    defaultBranchRef?.['name'],
  );
  const isCrossRepository =
    typeof pr['isCrossRepository'] === 'boolean'
      ? pr['isCrossRepository']
      : undefined;
  const headRefName = normalizeGitHubBaseBranchName(pr['headRefName']);
  const baseRefName = normalizeGitHubBaseBranchName(pr['baseRefName']);
  if (state === 'open' && !baseRefName && pr['baseRefName'])
    return UNSUPPORTED_BASE;
  const title =
    typeof pr['title'] === 'string'
      ? sanitizeBoundedText(pr['title'], TITLE_MAX) || undefined
      : undefined;
  const viewerCanUpdate =
    typeof pr['viewerCanUpdate'] === 'boolean'
      ? pr['viewerCanUpdate']
      : undefined;

  const refs = repo?.['refs'] as Record<string, unknown> | null | undefined;
  const rawNodes = Array.isArray(refs?.['nodes']) ? refs['nodes'] : [];
  const pageInfo = refs?.['pageInfo'] as
    | Record<string, unknown>
    | null
    | undefined;
  const branchesTruncated = pageInfo?.['hasNextPage'] === true;

  const branches: string[] = [];
  const seen = new Set<string>();
  const addBranch = (candidate: string | undefined) => {
    if (!candidate || seen.has(candidate)) return;
    if (isCrossRepository === false && candidate === headRefName) return;
    seen.add(candidate);
    branches.push(candidate);
  };
  addBranch(defaultBranch);
  for (const node of rawNodes) {
    if (!node || typeof node !== 'object') continue;
    addBranch(
      normalizeGitHubBaseBranchName((node as Record<string, unknown>)['name']),
    );
  }

  return {
    kind: 'ok',
    data: {
      state,
      ...(isCrossRepository !== undefined ? { isCrossRepository } : {}),
      ...(title ? { title } : {}),
      ...(headRefName ? { headRefName } : {}),
      ...(baseRefName ? { baseRefName } : {}),
      ...(defaultBranch ? { defaultBranch } : {}),
      branches,
      ...(branchesTruncated ? { branchesTruncated: true } : {}),
      ...(viewerLogin ? { viewerLogin } : {}),
      ...(viewerCanUpdate !== undefined ? { viewerCanUpdate } : {}),
    },
  };
}

export async function fetchGitHubPullRequestRetargetInfo(
  url: string,
  cwd: string,
  options?: FetchGitHubPullRequestRetargetInfoOptions,
): Promise<FetchGitHubPullRequestRetargetInfoResult> {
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
      ...GITHUB_API_HEADERS,
      '-f',
      `query=${GH_RETARGET_INFO_QUERY}`,
      '-f',
      `owner=${target.owner}`,
      '-f',
      `repo=${target.repo}`,
      '-F',
      `number=${target.number}`,
      '-F',
      `branchLimit=${RETARGET_BRANCH_LIMIT}`,
    ],
    cwd,
    childEnv,
    GH_BLOCKING_REVIEWS_TIMEOUT_MS,
    options?.signal,
  );
  if (error && (aborted || error.killed || !stdout.trim())) {
    return classifyGhFailure(
      Object.assign(error, { stderr }),
      'gh api graphql retarget-info',
      GH_BLOCKING_REVIEWS_TIMEOUT_MS,
      childEnv,
      cwd,
    );
  }
  const parsed = parseRetargetInfoResponse(stdout);
  if (parsed.kind === 'error') {
    if (error && !parsed.fromGraphqlPayload) {
      return classifyGhFailure(
        Object.assign(error, { stderr }),
        'gh api graphql retarget-info',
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

function parsePrecheckResponse(stdout: string):
  | {
      kind: 'ok';
      state: SessionPrState;
      isCrossRepository?: boolean;
      headRefName?: string;
      baseRefName?: string;
    }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      fromGraphqlPayload?: boolean;
    } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return {
      kind: 'error',
      reason: 'failed',
      message:
        'Unexpected response from GitHub while verifying PR base branch.',
    };
  }
  if (!parsed || typeof parsed !== 'object') {
    return {
      kind: 'error',
      reason: 'failed',
      message:
        'Unexpected response from GitHub while verifying PR base branch.',
    };
  }
  const root = parsed as Record<string, unknown>;
  const data = root['data'] as Record<string, unknown> | null | undefined;
  const repo = data?.['repository'] as
    | Record<string, unknown>
    | null
    | undefined;
  const pr = repo?.['pullRequest'] as
    | Record<string, unknown>
    | null
    | undefined;
  const errors = Array.isArray(root['errors']) ? root['errors'] : [];
  if (errors.length > 0) {
    return {
      ...classifyGraphqlErrors(
        errors,
        'Failed to verify current pull request base branch.',
      ),
      fromGraphqlPayload: true,
    };
  }
  if (!pr) {
    return {
      kind: 'error',
      reason: 'not_found',
      message: 'Pull request was not found.',
      fromGraphqlPayload: true,
    };
  }
  const state = parsePrState(pr['state']);
  if (!state) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned an unexpected pull request state.',
    };
  }
  return {
    kind: 'ok',
    state,
    ...(typeof pr['isCrossRepository'] === 'boolean'
      ? { isCrossRepository: pr['isCrossRepository'] }
      : {}),
    headRefName: normalizeGitHubBaseBranchName(pr['headRefName']),
    baseRefName: normalizeGitHubBaseBranchName(pr['baseRefName']),
  };
}

export async function retargetGitHubPullRequestBase(
  url: string,
  cwd: string,
  options: RetargetGitHubPullRequestBaseOptions,
): Promise<RetargetGitHubPullRequestBaseResult> {
  const target = parseGitHubPullRequestTarget(url);
  if (!target) {
    return {
      kind: 'error',
      reason: 'invalid_url',
      message: 'Invalid GitHub pull request URL',
    };
  }
  const baseBranch = normalizeGitHubBaseBranchName(options.baseBranch);
  const expectedBaseRefName = normalizeGitHubBaseBranchName(
    options.expectedBaseRefName,
  );
  if (!baseBranch) {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message: 'Invalid target base branch name.',
    };
  }
  if (!expectedBaseRefName) {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message: 'Invalid expected base branch name.',
    };
  }
  if (baseBranch === expectedBaseRefName) {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message: 'Target base branch matches the current base branch.',
    };
  }
  const cwdError = actionWorkingDirectoryError(cwd);
  if (cwdError !== undefined) return cwdError;
  const { hostArgs, childEnv } = ghHostDispatch(target, options.env);

  // GitHub's REST PATCH /pulls/:number lacks an atomic expected_base check;
  // verify the live base right before mutating so a stale snapshot never
  // overwrites an automatic GitHub retarget or a concurrent edit.
  const precheckRaw = await runGhRaw(
    [
      'api',
      'graphql',
      ...hostArgs,
      ...GITHUB_API_HEADERS,
      '-f',
      `query=${GH_RETARGET_PRECHECK_QUERY}`,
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
    options.signal,
  );
  if (
    precheckRaw.error &&
    (precheckRaw.aborted ||
      precheckRaw.error.killed ||
      !precheckRaw.stdout.trim())
  ) {
    return classifyGhFailure(
      Object.assign(precheckRaw.error, { stderr: precheckRaw.stderr }),
      'gh api graphql retarget precheck',
      GH_BLOCKING_REVIEWS_TIMEOUT_MS,
      childEnv,
      cwd,
    );
  }
  const precheck = parsePrecheckResponse(precheckRaw.stdout);
  if (precheck.kind === 'error') {
    if (precheckRaw.error && !precheck.fromGraphqlPayload) {
      return classifyGhFailure(
        Object.assign(precheckRaw.error, { stderr: precheckRaw.stderr }),
        'gh api graphql retarget precheck',
        GH_BLOCKING_REVIEWS_TIMEOUT_MS,
        childEnv,
        cwd,
      );
    }
    return {
      kind: 'error',
      reason: precheck.reason,
      message: precheck.message,
      ...fallbackBinaryField(ghEnv(childEnv), cwd),
    };
  }
  if (precheck.state !== 'open') {
    return {
      kind: 'error',
      reason: 'unprocessable',
      message: 'Merged or closed pull requests cannot be retargeted.',
    };
  }
  if (!precheck.baseRefName) return UNSUPPORTED_BASE;
  if (precheck.baseRefName !== expectedBaseRefName) {
    return {
      kind: 'error',
      reason: 'base_mismatch',
      message: `Pull request base branch changed on GitHub (expected "${expectedBaseRefName}", currently "${precheck.baseRefName}"). Reload and try again.`,
    };
  }
  if (
    precheck.isCrossRepository === false &&
    precheck.headRefName === baseBranch
  ) {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message: 'Target base branch cannot match the pull request head branch.',
    };
  }
  const liveHeadRefName = precheck.headRefName;

  const patchArgs = [
    'api',
    '--method',
    'PATCH',
    ...hostArgs,
    ...GITHUB_API_HEADERS,
    `repos/${target.owner}/${target.repo}/pulls/${target.number}`,
    '-f',
    `base=${baseBranch}`,
  ];
  try {
    const stdout = await runGh(
      patchArgs,
      cwd,
      childEnv,
      GH_ACTION_TIMEOUT_MS,
      options.signal,
    );
    let confirmedBase = baseBranch;
    if (stdout.trim()) {
      try {
        const parsed = JSON.parse(stdout) as Record<string, unknown>;
        const baseObj = parsed['base'] as Record<string, unknown> | undefined;
        const reportedBase = normalizeGitHubBaseBranchName(baseObj?.['ref']);
        if (baseObj?.['ref'] !== undefined && !reportedBase)
          return UNSUPPORTED_BASE;
        if (reportedBase) confirmedBase = reportedBase;
      } catch {
        // Non-JSON response on HTTP 200 still indicates accepted PATCH.
      }
    }
    return {
      kind: 'ok',
      retargeted: true,
      previousBaseRefName: expectedBaseRefName,
      baseRefName: confirmedBase,
      ...(liveHeadRefName ? { headRefName: liveHeadRefName } : {}),
    };
  } catch (error) {
    return classifyGhFailure(
      error,
      'gh api retarget',
      GH_ACTION_TIMEOUT_MS,
      childEnv,
      cwd,
    );
  }
}
