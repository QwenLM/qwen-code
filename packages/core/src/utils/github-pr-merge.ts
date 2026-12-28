/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  SessionPrMergeStateStatus,
  SessionPrState,
} from '../services/session-pr-service.js';

export type GitHubPullRequestMergeableState =
  | 'mergeable'
  | 'conflicting'
  | 'unknown';
import {
  fallbackBinaryField,
  ghEnv,
  runGhRaw,
  sanitizeBoundedText,
} from './github-prs.js';
import {
  actionWorkingDirectoryError,
  classifyGhFailure,
  GH_ACTION_TIMEOUT_MS,
  GH_BLOCKING_REVIEWS_TIMEOUT_MS,
  ghHostDispatch,
  GITHUB_API_HEADERS,
  hasDisallowedMessageControlChar,
  isValidGitHubHeadSha,
  parseGitHubPullRequestTarget,
  type GitHubPrActionFailureReason,
} from './github-pr-actions.js';

export type GitHubPullRequestMergeMethod = 'merge' | 'squash' | 'rebase';

export const GITHUB_PR_MERGE_TITLE_MAX = 256;
export const GITHUB_PR_MERGE_MESSAGE_MAX = 4000;
const MERGE_PR_TITLE_MAX = 240;
const MERGE_RESPONSE_MESSAGE_MAX = 300;
const REF_NAME_MAX = 255;

export interface GitHubPullRequestAutoMergeRequest {
  enabledAt?: string;
  mergeMethod?: GitHubPullRequestMergeMethod;
  enabledBy?: string;
}

export interface GitHubPullRequestMergeCommitDefault {
  title?: string;
  message?: string;
  messageTruncated?: boolean;
}

export interface GitHubPullRequestMergeDefaultCommitMessages {
  squash?: GitHubPullRequestMergeCommitDefault;
  merge?: GitHubPullRequestMergeCommitDefault;
}

export interface GitHubPullRequestMergeInfo {
  state: SessionPrState;
  isDraft: boolean;
  title?: string;
  headSha?: string;
  headRefName?: string;
  baseRefName?: string;
  mergeable?: GitHubPullRequestMergeableState;
  mergeStateStatus?: SessionPrMergeStateStatus;
  /** True when the base branch has a merge queue enabled. */
  isMergeQueueEnabled?: boolean;
  allowedMergeMethods: GitHubPullRequestMergeMethod[];
  autoMergeAllowed: boolean;
  autoMergeRequest: GitHubPullRequestAutoMergeRequest | null;
  viewerCanMergeAsAdmin?: boolean;
  viewerLogin?: string;
  defaultCommitMessages?: GitHubPullRequestMergeDefaultCommitMessages;
}

export type FetchGitHubPullRequestMergeInfoResult =
  | ({ kind: 'ok' } & GitHubPullRequestMergeInfo)
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
    };

export interface FetchGitHubPullRequestMergeInfoOptions {
  env?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
}

export interface MergeGitHubPullRequestOptions {
  method: GitHubPullRequestMergeMethod;
  expectedHeadSha: string;
  commitTitle?: string;
  commitMessage?: string;
  env?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
}

export type MergeGitHubPullRequestResult =
  | {
      kind: 'ok';
      merged: true;
      method: GitHubPullRequestMergeMethod;
      sha?: string;
      message: string;
    }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
    };

export interface EnableGitHubPullRequestAutoMergeOptions {
  method: GitHubPullRequestMergeMethod;
  expectedHeadSha: string;
  commitTitle?: string;
  commitMessage?: string;
  env?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
}

export type EnableGitHubPullRequestAutoMergeResult =
  | {
      kind: 'ok';
      autoMergeEnabled: true;
      method: GitHubPullRequestMergeMethod;
      enabledAt?: string;
    }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
    };

export interface DisableGitHubPullRequestAutoMergeOptions {
  env?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
}

export type DisableGitHubPullRequestAutoMergeResult =
  | {
      kind: 'ok';
      autoMergeDisabled: true;
    }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
    };

function buildMergeInfoGraphqlQuery(options: {
  includeDefaultCommitMessages: boolean;
  includeMergeQueue: boolean;
}): string {
  const mergeQueueField = options.includeMergeQueue
    ? '\n      isMergeQueueEnabled'
    : '';
  const defaultCommitFields = options.includeDefaultCommitMessages
    ? `
      squashMergeHeadline: viewerMergeHeadlineText(mergeType: SQUASH)
      squashMergeBody: viewerMergeBodyText(mergeType: SQUASH)
      mergeCommitHeadline: viewerMergeHeadlineText(mergeType: MERGE)
      mergeCommitBody: viewerMergeBodyText(mergeType: MERGE)`
    : '';
  return `query($owner: String!, $repo: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $repo) {
    mergeCommitAllowed
    squashMergeAllowed
    rebaseMergeAllowed
    autoMergeAllowed
    pullRequest(number: $number) {
      id
      state
      isDraft
      title
      headRefOid
      headRefName
      baseRefName
      mergeable
      mergeStateStatus${mergeQueueField}
      viewerCanMergeAsAdmin${defaultCommitFields}
      autoMergeRequest {
        enabledAt
        mergeMethod
        enabledBy { login }
      }
    }
  }
}`;
}

const ENABLE_AUTO_MERGE_GRAPHQL_MUTATION = `
mutation($pullRequestId: ID!, $mergeMethod: PullRequestMergeMethod!, $expectedHeadOid: GitObjectID!, $commitHeadline: String, $commitBody: String) {
  enablePullRequestAutoMerge(input: {
    pullRequestId: $pullRequestId
    mergeMethod: $mergeMethod
    expectedHeadOid: $expectedHeadOid
    commitHeadline: $commitHeadline
    commitBody: $commitBody
  }) {
    pullRequest {
      autoMergeRequest {
        enabledAt
        mergeMethod
      }
    }
  }
}
`.trim();

const DISABLE_AUTO_MERGE_GRAPHQL_MUTATION = `
mutation($pullRequestId: ID!) {
  disablePullRequestAutoMerge(input: {
    pullRequestId: $pullRequestId
  }) {
    pullRequest {
      id
    }
  }
}
`.trim();

const FULL_HEAD_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

export function isValidGitHubFullHeadSha(value: string): boolean {
  return FULL_HEAD_SHA_RE.test(value);
}

export function isValidGitHubMergeMethod(
  value: unknown,
): value is GitHubPullRequestMergeMethod {
  return value === 'merge' || value === 'squash' || value === 'rebase';
}

function hasAnyControlChar(value: string): boolean {
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code <= 31 || code === 127) {
      return true;
    }
  }
  return false;
}

export function normalizeMergeCommitTitle(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > GITHUB_PR_MERGE_TITLE_MAX ||
    hasAnyControlChar(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

export function normalizeMergeCommitMessage(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (
    trimmed.length > GITHUB_PR_MERGE_MESSAGE_MAX ||
    hasDisallowedMessageControlChar(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

function toGraphqlMergeMethod(
  method: GitHubPullRequestMergeMethod,
): 'MERGE' | 'SQUASH' | 'REBASE' {
  switch (method) {
    case 'merge':
      return 'MERGE';
    case 'squash':
      return 'SQUASH';
    case 'rebase':
    default:
      return 'REBASE';
  }
}

function parseGraphqlMergeMethod(
  raw: unknown,
): GitHubPullRequestMergeMethod | undefined {
  if (typeof raw !== 'string') return undefined;
  switch (raw.trim().toUpperCase()) {
    case 'MERGE':
      return 'merge';
    case 'SQUASH':
      return 'squash';
    case 'REBASE':
      return 'rebase';
    default:
      return undefined;
  }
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

function parseMergeable(
  raw: unknown,
): GitHubPullRequestMergeableState | undefined {
  if (typeof raw !== 'string') return undefined;
  switch (raw.trim().toUpperCase()) {
    case 'MERGEABLE':
      return 'mergeable';
    case 'CONFLICTING':
      return 'conflicting';
    case 'UNKNOWN':
      return 'unknown';
    default:
      return undefined;
  }
}

function parseMergeStateStatus(
  raw: unknown,
): SessionPrMergeStateStatus | undefined {
  if (typeof raw !== 'string') return undefined;
  switch (raw.trim().toUpperCase()) {
    case 'BEHIND':
      return 'behind';
    case 'BLOCKED':
      return 'blocked';
    case 'CLEAN':
      return 'clean';
    case 'DIRTY':
      return 'dirty';
    case 'DRAFT':
      return 'draft';
    case 'HAS_HOOKS':
      return 'has_hooks';
    case 'UNKNOWN':
      return 'unknown';
    case 'UNSTABLE':
      return 'unstable';
    default:
      return undefined;
  }
}

function normalizeRefName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > REF_NAME_MAX ||
    hasAnyControlChar(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

function normalizeLogin(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 100 ||
    hasAnyControlChar(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

function extractGraphqlError(
  parsed: unknown,
): { message: string; isNotFound: boolean } | undefined {
  if (!parsed || typeof parsed !== 'object') return undefined;
  const errors = (parsed as { errors?: unknown }).errors;
  if (!Array.isArray(errors) || errors.length === 0) return undefined;
  const isNotFound = errors.some(
    (entry) =>
      entry &&
      typeof entry === 'object' &&
      (entry as { type?: unknown }).type === 'NOT_FOUND',
  );
  const messages = errors
    .map((entry) =>
      entry && typeof entry === 'object'
        ? (entry as { message?: unknown }).message
        : undefined,
    )
    .filter(
      (msg): msg is string => typeof msg === 'string' && msg.trim().length > 0,
    )
    .map((msg) => msg.trim());
  return {
    message:
      messages.length > 0 ? messages.join('; ') : 'GitHub GraphQL error.',
    isNotFound,
  };
}

function classifyGraphqlPayloadError(
  gqlErr: { message: string; isNotFound: boolean },
  commandLabel: string,
  timeoutMs: number,
  env: Readonly<Record<string, string | undefined>> | undefined,
  cwd: string,
) {
  if (gqlErr.isNotFound) {
    return {
      kind: 'error' as const,
      reason: 'not_found' as const,
      message: gqlErr.message,
      ...fallbackBinaryField(ghEnv(env), cwd),
    };
  }
  return classifyGhFailure(
    new Error(gqlErr.message),
    commandLabel,
    timeoutMs,
    env,
    cwd,
  );
}

const AUTO_MERGE_UNSTABLE_STATE_ERROR =
  'Required merge rules are already satisfied, but non-required checks are still running or failing. GitHub does not allow auto-merge in this state; merge directly or wait for those checks to finish.';
const AUTO_MERGE_READY_STATE_ERROR =
  'All merge requirements are already satisfied. Merge the pull request directly instead of enabling auto-merge.';

function formatAutoMergeUnavailableStateError(
  status: SessionPrMergeStateStatus | undefined,
): string | undefined {
  if (status === 'unstable') return AUTO_MERGE_UNSTABLE_STATE_ERROR;
  if (status === 'clean' || status === 'has_hooks') {
    return AUTO_MERGE_READY_STATE_ERROR;
  }
  return undefined;
}

function normalizeAutoMergeMutationError(
  error: Extract<EnableGitHubPullRequestAutoMergeResult, { kind: 'error' }>,
): Extract<EnableGitHubPullRequestAutoMergeResult, { kind: 'error' }> {
  if (error.reason !== 'unprocessable' && error.reason !== 'failed') {
    return error;
  }
  if (/pull request\b.*\bunstable status\b/i.test(error.message)) {
    return {
      ...error,
      reason: 'unprocessable',
      message: AUTO_MERGE_UNSTABLE_STATE_ERROR,
    };
  }
  if (
    /pull request\b.*\b(?:clean|has[_ ]hooks) status\b/i.test(error.message)
  ) {
    return {
      ...error,
      reason: 'unprocessable',
      message: AUTO_MERGE_READY_STATE_ERROR,
    };
  }
  return error;
}

function isDisallowedDefaultMessageCodePoint(code: number): boolean {
  if (code === 9 || code === 10) return false;
  if (code <= 31 || (code >= 127 && code <= 159)) return true;
  if (code >= 0x200b && code <= 0x200f) return true;
  if (code >= 0x202a && code <= 0x202e) return true;
  if (code >= 0x2066 && code <= 0x2069) return true;
  if (code === 0xfeff) return true;
  return code >= 0xd800 && code <= 0xdfff;
}

function sanitizeDefaultCommitTitle(raw: string): string {
  return sanitizeBoundedText(
    raw.replace(/[\r\n\t]+/g, ' '),
    GITHUB_PR_MERGE_TITLE_MAX,
  );
}

function sanitizeDefaultCommitMessage(raw: string): {
  text: string;
  truncated: boolean;
} {
  const cleaned = Array.from(raw.replace(/\r\n?/g, '\n'))
    .filter(
      (ch) => !isDisallowedDefaultMessageCodePoint(ch.codePointAt(0) ?? 0),
    )
    .join('')
    .trim();
  let units = 0;
  let end = 0;
  for (const ch of cleaned) {
    if (units + ch.length > GITHUB_PR_MERGE_MESSAGE_MAX) {
      break;
    }
    units += ch.length;
    end += ch.length;
  }
  return {
    text: cleaned.slice(0, end),
    truncated: end < cleaned.length,
  };
}

function buildDefaultCommitEntry(
  rawHeadline: unknown,
  rawBody: unknown,
): GitHubPullRequestMergeCommitDefault | undefined {
  const hasHeadline = typeof rawHeadline === 'string';
  const hasBody = typeof rawBody === 'string';
  if (!hasHeadline && !hasBody) return undefined;
  const title = hasHeadline ? sanitizeDefaultCommitTitle(rawHeadline) : '';
  const body = hasBody ? sanitizeDefaultCommitMessage(rawBody) : undefined;
  const hasTitle = title.length > 0;
  if (!hasTitle && body === undefined) return undefined;
  return {
    ...(hasTitle ? { title } : {}),
    ...(body !== undefined
      ? {
          message: body.text,
          ...(body.truncated ? { messageTruncated: true } : {}),
        }
      : {}),
  };
}

function isMissingGraphqlFieldError(
  message: string,
  fieldPattern: RegExp,
): boolean {
  return (
    fieldPattern.test(message) &&
    /doesn't exist|cannot query field|unknown field/i.test(message)
  );
}

function isMissingViewerMergeTextFieldError(message: string): boolean {
  return isMissingGraphqlFieldError(
    message,
    /viewerMerge(?:Headline|Body)Text/i,
  );
}

function isMissingMergeQueueFieldError(message: string): boolean {
  return isMissingGraphqlFieldError(message, /isMergeQueueEnabled/i);
}

function headShaMatches(
  actualHeadSha: string,
  expectedHeadSha: string,
): boolean {
  return actualHeadSha.toLowerCase() === expectedHeadSha.toLowerCase();
}

interface ParsedMergeInfoPayload {
  pullRequestId: string;
  info: GitHubPullRequestMergeInfo;
}

type FetchMergeInfoInternalResult =
  | ({ kind: 'ok' } & ParsedMergeInfoPayload)
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
    };

async function fetchMergeInfoInternal(
  url: string,
  cwd: string,
  options?: {
    env?: Readonly<Record<string, string | undefined>>;
    signal?: AbortSignal;
    timeoutMs?: number;
    includeDefaultCommitMessages?: boolean;
  },
): Promise<FetchMergeInfoInternalResult> {
  const target = parseGitHubPullRequestTarget(url);
  if (!target) {
    return {
      kind: 'error',
      reason: 'invalid_url',
      message: 'Pull request URL is not a supported GitHub pull request URL.',
    };
  }
  const cwdError = actionWorkingDirectoryError(cwd);
  if (cwdError) return cwdError;

  const { hostArgs, childEnv } = ghHostDispatch(target, options?.env);
  const timeoutMs = options?.timeoutMs ?? GH_BLOCKING_REVIEWS_TIMEOUT_MS;
  const runMergeInfoQuery = async (query: string) =>
    runGhRaw(
      [
        'api',
        ...hostArgs,
        'graphql',
        '-f',
        `query=${query}`,
        '-f',
        `owner=${target.owner}`,
        '-f',
        `repo=${target.repo}`,
        '-F',
        `number=${target.number}`,
      ],
      cwd,
      childEnv,
      timeoutMs,
      options?.signal,
    );

  let includeDefaultCommitMessages =
    options?.includeDefaultCommitMessages === true;
  let includeMergeQueue = true;
  const dropUnsupportedSchemaFields = (message: string): boolean => {
    let changed = false;
    if (includeMergeQueue && isMissingMergeQueueFieldError(message)) {
      includeMergeQueue = false;
      changed = true;
    }
    if (
      includeDefaultCommitMessages &&
      isMissingViewerMergeTextFieldError(message)
    ) {
      includeDefaultCommitMessages = false;
      changed = true;
    }
    return changed;
  };
  let parsed: unknown;

  for (;;) {
    const query = buildMergeInfoGraphqlQuery({
      includeDefaultCommitMessages,
      includeMergeQueue,
    });
    const raw = await runMergeInfoQuery(query);
    if (raw.error) {
      let gqlErr: { message: string; isNotFound: boolean } | undefined;
      if (raw.stdout.trim().length > 0) {
        try {
          const parsedErr = JSON.parse(raw.stdout) as unknown;
          gqlErr = extractGraphqlError(parsedErr);
        } catch {
          // Fall through to standard failure classification.
        }
      }
      const schemaErrorSource = gqlErr?.message ?? raw.stderr;
      if (dropUnsupportedSchemaFields(schemaErrorSource)) {
        continue;
      }
      if (gqlErr) {
        return classifyGraphqlPayloadError(
          gqlErr,
          'gh api graphql',
          timeoutMs,
          options?.env,
          cwd,
        );
      }
      return classifyGhFailure(
        Object.assign(raw.error, { stderr: raw.stderr }),
        'gh api graphql',
        timeoutMs,
        options?.env,
        cwd,
      );
    }

    try {
      parsed = JSON.parse(raw.stdout);
    } catch {
      return {
        kind: 'error',
        reason: 'failed',
        message: 'GitHub returned an unreadable merge-info response.',
        ...fallbackBinaryField(ghEnv(options?.env), cwd),
      };
    }

    const gqlErr = extractGraphqlError(parsed);
    if (gqlErr) {
      if (dropUnsupportedSchemaFields(gqlErr.message)) {
        continue;
      }
      return classifyGraphqlPayloadError(
        gqlErr,
        'gh api graphql',
        timeoutMs,
        options?.env,
        cwd,
      );
    }
    break;
  }

  const data = (parsed as { data?: unknown })?.data as
    | {
        viewer?: { login?: unknown } | null;
        repository?: {
          mergeCommitAllowed?: unknown;
          squashMergeAllowed?: unknown;
          rebaseMergeAllowed?: unknown;
          autoMergeAllowed?: unknown;
          pullRequest?: {
            id?: unknown;
            state?: unknown;
            isDraft?: unknown;
            title?: unknown;
            headRefOid?: unknown;
            headRefName?: unknown;
            baseRefName?: unknown;
            mergeable?: unknown;
            mergeStateStatus?: unknown;
            isMergeQueueEnabled?: unknown;
            viewerCanMergeAsAdmin?: unknown;
            squashMergeHeadline?: unknown;
            squashMergeBody?: unknown;
            mergeCommitHeadline?: unknown;
            mergeCommitBody?: unknown;
            autoMergeRequest?: {
              enabledAt?: unknown;
              mergeMethod?: unknown;
              enabledBy?: { login?: unknown } | null;
            } | null;
          } | null;
        } | null;
      }
    | undefined;

  const repo = data?.repository;
  const pr = repo?.pullRequest;
  if (!repo || !pr) {
    return {
      kind: 'error',
      reason: 'not_found',
      message: 'Pull request was not found on GitHub.',
      ...fallbackBinaryField(ghEnv(options?.env), cwd),
    };
  }

  const pullRequestId =
    typeof pr.id === 'string' &&
    pr.id.trim().length > 0 &&
    !hasAnyControlChar(pr.id.trim())
      ? pr.id.trim()
      : undefined;
  const state = parsePrState(pr.state);
  if (!pullRequestId || !state) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned an incomplete pull request merge-info payload.',
      ...fallbackBinaryField(ghEnv(options?.env), cwd),
    };
  }

  const allowedMergeMethods: GitHubPullRequestMergeMethod[] = [];
  if (repo.squashMergeAllowed === true) allowedMergeMethods.push('squash');
  if (repo.mergeCommitAllowed === true) allowedMergeMethods.push('merge');
  if (repo.rebaseMergeAllowed === true) allowedMergeMethods.push('rebase');

  const headShaRaw =
    typeof pr.headRefOid === 'string' ? pr.headRefOid.trim() : '';
  const headSha = isValidGitHubFullHeadSha(headShaRaw)
    ? headShaRaw.toLowerCase()
    : undefined;
  const title =
    typeof pr.title === 'string'
      ? sanitizeBoundedText(pr.title, MERGE_PR_TITLE_MAX)
      : undefined;
  const headRefName = normalizeRefName(pr.headRefName);
  const baseRefName = normalizeRefName(pr.baseRefName);
  const mergeable = parseMergeable(pr.mergeable);
  const mergeStateStatus = parseMergeStateStatus(pr.mergeStateStatus);
  const isMergeQueueEnabled =
    typeof pr.isMergeQueueEnabled === 'boolean'
      ? pr.isMergeQueueEnabled
      : undefined;
  const viewerLogin = normalizeLogin(data?.viewer?.login);
  const autoMergeAllowed = repo.autoMergeAllowed === true;

  const squashDefault =
    repo.squashMergeAllowed === true
      ? buildDefaultCommitEntry(pr.squashMergeHeadline, pr.squashMergeBody)
      : undefined;
  const mergeDefault =
    repo.mergeCommitAllowed === true
      ? buildDefaultCommitEntry(pr.mergeCommitHeadline, pr.mergeCommitBody)
      : undefined;
  const defaultCommitMessages:
    | GitHubPullRequestMergeDefaultCommitMessages
    | undefined =
    squashDefault || mergeDefault
      ? {
          ...(squashDefault ? { squash: squashDefault } : {}),
          ...(mergeDefault ? { merge: mergeDefault } : {}),
        }
      : undefined;

  let autoMergeRequest: GitHubPullRequestAutoMergeRequest | null = null;
  if (pr.autoMergeRequest && typeof pr.autoMergeRequest === 'object') {
    const enabledAtRaw = pr.autoMergeRequest.enabledAt;
    const enabledAt =
      typeof enabledAtRaw === 'string' &&
      enabledAtRaw.length <= 64 &&
      Number.isFinite(Date.parse(enabledAtRaw))
        ? enabledAtRaw
        : undefined;
    const mergeMethod = parseGraphqlMergeMethod(
      pr.autoMergeRequest.mergeMethod,
    );
    const enabledBy = normalizeLogin(pr.autoMergeRequest.enabledBy?.login);
    autoMergeRequest = {
      ...(enabledAt ? { enabledAt } : {}),
      ...(mergeMethod ? { mergeMethod } : {}),
      ...(enabledBy ? { enabledBy } : {}),
    };
  }

  return {
    kind: 'ok',
    pullRequestId,
    info: {
      state,
      isDraft: pr.isDraft === true,
      ...(title ? { title } : {}),
      ...(headSha ? { headSha } : {}),
      ...(headRefName ? { headRefName } : {}),
      ...(baseRefName ? { baseRefName } : {}),
      ...(mergeable ? { mergeable } : {}),
      ...(mergeStateStatus ? { mergeStateStatus } : {}),
      ...(isMergeQueueEnabled !== undefined ? { isMergeQueueEnabled } : {}),
      allowedMergeMethods,
      autoMergeAllowed,
      autoMergeRequest,
      ...(typeof pr.viewerCanMergeAsAdmin === 'boolean'
        ? { viewerCanMergeAsAdmin: pr.viewerCanMergeAsAdmin }
        : {}),
      ...(viewerLogin ? { viewerLogin } : {}),
      ...(defaultCommitMessages ? { defaultCommitMessages } : {}),
    },
  };
}

/**
 * Fetch live repository merge settings, pull request mergeability, and
 * auto-merge state for a GitHub pull request.
 */
export async function fetchGitHubPullRequestMergeInfo(
  url: string,
  cwd: string,
  options?: FetchGitHubPullRequestMergeInfoOptions,
): Promise<FetchGitHubPullRequestMergeInfoResult> {
  const result = await fetchMergeInfoInternal(url, cwd, {
    ...options,
    includeDefaultCommitMessages: true,
  });
  if (result.kind === 'error') return result;
  return { kind: 'ok', ...result.info };
}

function validateCommitOverrides(
  method: GitHubPullRequestMergeMethod,
  rawTitle: string | undefined,
  rawMessage: string | undefined,
):
  | {
      kind: 'ok';
      commitTitle?: string;
      commitMessage?: string;
    }
  | {
      kind: 'error';
      reason: 'invalid_input';
      message: string;
    } {
  if (method === 'rebase') {
    if (
      (rawTitle !== undefined && rawTitle.trim().length > 0) ||
      (rawMessage !== undefined && rawMessage.trim().length > 0)
    ) {
      return {
        kind: 'error',
        reason: 'invalid_input',
        message:
          'Custom commit title and message are not supported for rebase merges.',
      };
    }
    return { kind: 'ok' };
  }

  let commitTitle: string | undefined;
  if (rawTitle !== undefined && rawTitle.trim().length > 0) {
    commitTitle = normalizeMergeCommitTitle(rawTitle);
    if (!commitTitle) {
      return {
        kind: 'error',
        reason: 'invalid_input',
        message: `Commit title must be 1..${GITHUB_PR_MERGE_TITLE_MAX} characters without control characters or line breaks.`,
      };
    }
  }

  let commitMessage: string | undefined;
  if (rawMessage !== undefined) {
    commitMessage = normalizeMergeCommitMessage(rawMessage);
    if (commitMessage === undefined) {
      return {
        kind: 'error',
        reason: 'invalid_input',
        message: `Commit message must be at most ${GITHUB_PR_MERGE_MESSAGE_MAX} characters without disallowed control characters.`,
      };
    }
  }

  return {
    kind: 'ok',
    ...(commitTitle !== undefined ? { commitTitle } : {}),
    ...(commitMessage !== undefined ? { commitMessage } : {}),
  };
}

/**
 * Merge a GitHub pull request via REST `PUT repos/{owner}/{repo}/pulls/{number}/merge`.
 * Requires `expectedHeadSha` for optimistic concurrency protection.
 */
export async function mergeGitHubPullRequest(
  url: string,
  cwd: string,
  options: MergeGitHubPullRequestOptions,
): Promise<MergeGitHubPullRequestResult> {
  const target = parseGitHubPullRequestTarget(url);
  if (!target) {
    return {
      kind: 'error',
      reason: 'invalid_url',
      message: 'Pull request URL is not a supported GitHub pull request URL.',
    };
  }
  if (!isValidGitHubMergeMethod(options.method)) {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message: 'Merge method must be one of `merge`, `squash`, or `rebase`.',
    };
  }
  const expectedHeadSha = options.expectedHeadSha.trim().toLowerCase();
  if (!isValidGitHubFullHeadSha(expectedHeadSha)) {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message:
        'Expected head SHA must be a full 40- or 64-character git commit SHA.',
    };
  }
  const overrides = validateCommitOverrides(
    options.method,
    options.commitTitle,
    options.commitMessage,
  );
  if (overrides.kind === 'error') return overrides;

  const cwdError = actionWorkingDirectoryError(cwd);
  if (cwdError) return cwdError;

  const { hostArgs, childEnv } = ghHostDispatch(target, options.env);
  const endpoint = `repos/${target.owner}/${target.repo}/pulls/${target.number}/merge`;
  const args = [
    'api',
    ...hostArgs,
    '--method',
    'PUT',
    ...GITHUB_API_HEADERS,
    endpoint,
    '-f',
    `merge_method=${options.method}`,
    '-f',
    `sha=${expectedHeadSha}`,
  ];
  if (overrides.commitTitle) {
    args.push('-f', `commit_title=${overrides.commitTitle}`);
  }
  if (overrides.commitMessage !== undefined) {
    args.push('-f', `commit_message=${overrides.commitMessage}`);
  }

  const raw = await runGhRaw(
    args,
    cwd,
    childEnv,
    GH_ACTION_TIMEOUT_MS,
    options.signal,
  );
  if (raw.error) {
    return classifyGhFailure(
      Object.assign(raw.error, { stderr: raw.stderr }),
      'gh api merge',
      GH_ACTION_TIMEOUT_MS,
      options.env,
      cwd,
    );
  }
  const stdout = raw.stdout;

  let parsed: unknown;
  try {
    parsed = stdout.trim() ? JSON.parse(stdout) : {};
  } catch {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned an unreadable merge response.',
      ...fallbackBinaryField(ghEnv(options.env), cwd),
    };
  }

  const record =
    parsed && typeof parsed === 'object'
      ? (parsed as { merged?: unknown; sha?: unknown; message?: unknown })
      : undefined;
  const responseMessage =
    typeof record?.message === 'string'
      ? sanitizeBoundedText(record.message, MERGE_RESPONSE_MESSAGE_MAX)
      : undefined;
  if (record?.merged !== true) {
    return classifyGhFailure(
      new Error(responseMessage ?? 'Pull request could not be merged.'),
      'gh api merge',
      GH_ACTION_TIMEOUT_MS,
      options.env,
      cwd,
    );
  }
  const mergedShaRaw = typeof record.sha === 'string' ? record.sha.trim() : '';
  const sha = isValidGitHubHeadSha(mergedShaRaw) ? mergedShaRaw : undefined;
  return {
    kind: 'ok',
    merged: true,
    method: options.method,
    ...(sha ? { sha } : {}),
    message: responseMessage ?? 'Pull request successfully merged.',
  };
}

/**
 * Enable GitHub Auto-merge for a pull request via GraphQL after resolving the
 * pull request node ID strictly from the bound PR URL.
 */
export async function enableGitHubPullRequestAutoMerge(
  url: string,
  cwd: string,
  options: EnableGitHubPullRequestAutoMergeOptions,
): Promise<EnableGitHubPullRequestAutoMergeResult> {
  const target = parseGitHubPullRequestTarget(url);
  if (!target) {
    return {
      kind: 'error',
      reason: 'invalid_url',
      message: 'Pull request URL is not a supported GitHub pull request URL.',
    };
  }
  if (!isValidGitHubMergeMethod(options.method)) {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message: 'Merge method must be one of `merge`, `squash`, or `rebase`.',
    };
  }
  const expectedHeadSha = options.expectedHeadSha.trim().toLowerCase();
  if (!isValidGitHubFullHeadSha(expectedHeadSha)) {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message:
        'Expected head SHA must be a full 40- or 64-character git commit SHA.',
    };
  }
  const overrides = validateCommitOverrides(
    options.method,
    options.commitTitle,
    options.commitMessage,
  );
  if (overrides.kind === 'error') return overrides;

  const resolved = await fetchMergeInfoInternal(url, cwd, {
    env: options.env,
    signal: options.signal,
    timeoutMs: GH_BLOCKING_REVIEWS_TIMEOUT_MS,
  });
  if (resolved.kind === 'error') return resolved;

  const { pullRequestId, info } = resolved;
  if (info.state !== 'open') {
    return {
      kind: 'error',
      reason: 'unprocessable',
      message: 'Merged or closed pull requests cannot enable auto-merge.',
    };
  }
  if (info.isDraft) {
    return {
      kind: 'error',
      reason: 'unprocessable',
      message: 'Draft pull requests cannot enable auto-merge.',
    };
  }
  if (!info.autoMergeAllowed) {
    return {
      kind: 'error',
      reason: 'unprocessable',
      message: 'Auto-merge is not enabled for this repository.',
    };
  }
  if (!info.allowedMergeMethods.includes(options.method)) {
    return {
      kind: 'error',
      reason: 'unprocessable',
      message: `Merge method \`${options.method}\` is not allowed by this repository.`,
    };
  }
  if (!info.headSha) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned merge-info without a valid head commit SHA.',
      ...fallbackBinaryField(ghEnv(options.env), cwd),
    };
  }
  if (!headShaMatches(info.headSha, expectedHeadSha)) {
    return {
      kind: 'error',
      reason: 'head_mismatch',
      message: 'The pull request head commit changed; refresh and retry.',
    };
  }
  const unavailableStateError =
    info.mergeable !== 'conflicting' && info.isMergeQueueEnabled !== true
      ? formatAutoMergeUnavailableStateError(info.mergeStateStatus)
      : undefined;
  if (unavailableStateError) {
    return {
      kind: 'error',
      reason: 'unprocessable',
      message: unavailableStateError,
    };
  }

  const { hostArgs, childEnv } = ghHostDispatch(target, options.env);
  const args = [
    'api',
    ...hostArgs,
    'graphql',
    '-f',
    `query=${ENABLE_AUTO_MERGE_GRAPHQL_MUTATION}`,
    '-f',
    `pullRequestId=${pullRequestId}`,
    '-f',
    `mergeMethod=${toGraphqlMergeMethod(options.method)}`,
    '-f',
    `expectedHeadOid=${expectedHeadSha}`,
  ];
  if (overrides.commitTitle) {
    args.push('-f', `commitHeadline=${overrides.commitTitle}`);
  }
  if (overrides.commitMessage !== undefined) {
    args.push('-f', `commitBody=${overrides.commitMessage}`);
  }

  const raw = await runGhRaw(
    args,
    cwd,
    childEnv,
    GH_ACTION_TIMEOUT_MS,
    options.signal,
  );
  if (raw.error) {
    if (raw.stdout.trim().length > 0) {
      try {
        const parsedErr = JSON.parse(raw.stdout) as unknown;
        const gqlErr = extractGraphqlError(parsedErr);
        if (gqlErr) {
          return normalizeAutoMergeMutationError(
            classifyGraphqlPayloadError(
              gqlErr,
              'gh api graphql enablePullRequestAutoMerge',
              GH_ACTION_TIMEOUT_MS,
              options.env,
              cwd,
            ),
          );
        }
      } catch {
        // Fall through.
      }
    }
    return normalizeAutoMergeMutationError(
      classifyGhFailure(
        Object.assign(raw.error, { stderr: raw.stderr }),
        'gh api graphql enablePullRequestAutoMerge',
        GH_ACTION_TIMEOUT_MS,
        options.env,
        cwd,
      ),
    );
  }
  const stdout = raw.stdout;

  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned an unreadable enable-auto-merge response.',
      ...fallbackBinaryField(ghEnv(options.env), cwd),
    };
  }
  const gqlErr = extractGraphqlError(parsed);
  if (gqlErr) {
    return normalizeAutoMergeMutationError(
      classifyGraphqlPayloadError(
        gqlErr,
        'gh api graphql enablePullRequestAutoMerge',
        GH_ACTION_TIMEOUT_MS,
        options.env,
        cwd,
      ),
    );
  }

  const reqObj = (
    parsed as {
      data?: {
        enablePullRequestAutoMerge?: {
          pullRequest?: {
            autoMergeRequest?: {
              enabledAt?: unknown;
              mergeMethod?: unknown;
            } | null;
          } | null;
        } | null;
      };
    }
  )?.data?.enablePullRequestAutoMerge?.pullRequest?.autoMergeRequest;
  const enabledAt =
    typeof reqObj?.enabledAt === 'string' &&
    reqObj.enabledAt.length <= 64 &&
    Number.isFinite(Date.parse(reqObj.enabledAt))
      ? reqObj.enabledAt
      : undefined;
  const returnedMethod =
    parseGraphqlMergeMethod(reqObj?.mergeMethod) ?? options.method;
  return {
    kind: 'ok',
    autoMergeEnabled: true,
    method: returnedMethod,
    ...(enabledAt ? { enabledAt } : {}),
  };
}

/**
 * Disable GitHub Auto-merge for a pull request via GraphQL after resolving the
 * pull request node ID strictly from the bound PR URL.
 */
export async function disableGitHubPullRequestAutoMerge(
  url: string,
  cwd: string,
  options?: DisableGitHubPullRequestAutoMergeOptions,
): Promise<DisableGitHubPullRequestAutoMergeResult> {
  const target = parseGitHubPullRequestTarget(url);
  if (!target) {
    return {
      kind: 'error',
      reason: 'invalid_url',
      message: 'Pull request URL is not a supported GitHub pull request URL.',
    };
  }

  const resolved = await fetchMergeInfoInternal(url, cwd, {
    env: options?.env,
    signal: options?.signal,
    timeoutMs: GH_BLOCKING_REVIEWS_TIMEOUT_MS,
  });
  if (resolved.kind === 'error') return resolved;

  const { pullRequestId, info } = resolved;
  if (info.state !== 'open') {
    return {
      kind: 'error',
      reason: 'unprocessable',
      message: 'Merged or closed pull requests cannot disable auto-merge.',
    };
  }
  if (!info.autoMergeRequest) {
    return {
      kind: 'error',
      reason: 'unprocessable',
      message: 'Auto-merge is not currently enabled for this pull request.',
    };
  }

  const { hostArgs, childEnv } = ghHostDispatch(target, options?.env);
  const args = [
    'api',
    ...hostArgs,
    'graphql',
    '-f',
    `query=${DISABLE_AUTO_MERGE_GRAPHQL_MUTATION}`,
    '-f',
    `pullRequestId=${pullRequestId}`,
  ];

  const raw = await runGhRaw(
    args,
    cwd,
    childEnv,
    GH_ACTION_TIMEOUT_MS,
    options?.signal,
  );
  if (raw.error) {
    if (raw.stdout.trim().length > 0) {
      try {
        const parsedErr = JSON.parse(raw.stdout) as unknown;
        const gqlErr = extractGraphqlError(parsedErr);
        if (gqlErr) {
          return classifyGraphqlPayloadError(
            gqlErr,
            'gh api graphql disablePullRequestAutoMerge',
            GH_ACTION_TIMEOUT_MS,
            options?.env,
            cwd,
          );
        }
      } catch {
        // Fall through.
      }
    }
    return classifyGhFailure(
      Object.assign(raw.error, { stderr: raw.stderr }),
      'gh api graphql disablePullRequestAutoMerge',
      GH_ACTION_TIMEOUT_MS,
      options?.env,
      cwd,
    );
  }
  const stdout = raw.stdout;

  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned an unreadable disable-auto-merge response.',
      ...fallbackBinaryField(ghEnv(options?.env), cwd),
    };
  }
  const gqlErr = extractGraphqlError(parsed);
  if (gqlErr) {
    return classifyGraphqlPayloadError(
      gqlErr,
      'gh api graphql disablePullRequestAutoMerge',
      GH_ACTION_TIMEOUT_MS,
      options?.env,
      cwd,
    );
  }
  return { kind: 'ok', autoMergeDisabled: true };
}
