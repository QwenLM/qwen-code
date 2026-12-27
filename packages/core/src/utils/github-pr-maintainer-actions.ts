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
  hasDisallowedMessageControlChar,
  isValidGitHubReviewId,
  parseGitHubPullRequestTarget,
  type GitHubPrActionFailureReason,
  type GitHubPullRequestTarget,
} from './github-pr-actions.js';
import { isValidGitHubFullHeadSha } from './github-pr-merge.js';
import {
  canonicalGhRepoArg,
  fallbackBinaryField,
  ghEnv,
  isSafeGhRepoArg,
  pullRequestViewUrl,
  runGh,
  runGhRaw,
  sanitizeBoundedText,
} from './github-prs.js';
import { findGitRoot } from './gitUtils.js';

export const GITHUB_PR_REVIEW_BODY_MAX = 8000;
export const GITHUB_PR_LABEL_NAME_MAX = 50;
export const GITHUB_PR_LABELS_MAX = 20;
export const GITHUB_PR_RERUN_MAX = 10;

const GITHUB_PR_RERUN_MESSAGE_MAX = 512;
const GITHUB_PR_REVIEW_STATE_MAX = 64;
const GITHUB_PR_REVIEW_URL_MAX = 2048;
const GITHUB_PR_REPO_LABEL_PAGE_SIZE = 100;
const GITHUB_PR_REPO_LABEL_PAGES_MAX = 10;
const GITHUB_PR_RUNS_PAGE_SIZE = 100;
const GITHUB_PR_RUNS_PAGES_MAX = 5;
const GITHUB_PR_RERUN_SKIPPED_MAX = 500;
const RUN_ID_RE = /^[1-9]\d{0,19}$/;

const FAILED_WORKFLOW_RUN_CONCLUSIONS = new Set([
  'failure',
  'timed_out',
  'startup_failure',
  'action_required',
]);

const PR_STATE_GRAPHQL_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      id
      state
      isDraft
      headRefOid
    }
  }
}`;

const MARK_READY_GRAPHQL_MUTATION = `mutation($pullRequestId: ID!) {
  markPullRequestReadyForReview(input: { pullRequestId: $pullRequestId }) {
    pullRequest {
      state
      isDraft
    }
  }
}`;

const CONVERT_TO_DRAFT_GRAPHQL_MUTATION = `mutation($pullRequestId: ID!) {
  convertPullRequestToDraft(input: { pullRequestId: $pullRequestId }) {
    pullRequest {
      state
      isDraft
    }
  }
}`;

export type GitHubPullRequestReviewEvent =
  | 'APPROVE'
  | 'REQUEST_CHANGES'
  | 'COMMENT';

export interface SubmitGitHubPullRequestReviewOptions {
  event: GitHubPullRequestReviewEvent;
  expectedHeadSha: string;
  body?: string;
  env?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
}

export type SubmitGitHubPullRequestReviewResult =
  | {
      kind: 'ok';
      reviewId?: string;
      state: string;
      commitSha?: string;
      htmlUrl?: string;
    }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
    };

export type GitHubPullRequestStateAction =
  | 'close'
  | 'reopen'
  | 'ready'
  | 'draft';

export type GitHubPullRequestStateValue =
  | 'open'
  | 'draft'
  | 'closed'
  | 'merged';

export interface ChangeGitHubPullRequestStateOptions {
  action: GitHubPullRequestStateAction;
  env?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
}

export type ChangeGitHubPullRequestStateResult =
  | {
      kind: 'ok';
      action: GitHubPullRequestStateAction;
      state: GitHubPullRequestStateValue;
      isDraft: boolean;
    }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
    };

export interface UpdateGitHubPullRequestLabelsOptions {
  add?: string[];
  remove?: string[];
  env?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
}

export type UpdateGitHubPullRequestLabelsResult =
  | {
      kind: 'ok';
      added: string[];
      removed: string[];
      currentLabels?: string[];
    }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
      removed?: string[];
      currentLabels?: string[];
    };

export interface RerunGitHubPullRequestFailedChecksOptions {
  expectedHeadSha: string;
  runIds?: string[];
  env?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
}

export interface GitHubPullRequestFailedRunRerun {
  runId: string;
  message: string;
}

export type RerunGitHubPullRequestFailedChecksResult =
  | {
      kind: 'ok';
      headSha: string;
      rerunRunIds: string[];
      skippedRunIds: string[];
      failedRuns: GitHubPullRequestFailedRunRerun[];
    }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
    };

export interface ResolveWorkspacePullRequestUrlOptions {
  repo?: string;
  env?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
}

export type ResolveWorkspacePullRequestUrlResult =
  | {
      kind: 'ok';
      number: number;
      url: string;
      state: SessionPrState;
      host: string;
    }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
    };

interface ActionError {
  kind: 'error';
  reason: GitHubPrActionFailureReason;
  message: string;
  binary?: string;
}

interface PullRequestStateInfo {
  pullRequestId: string;
  state: SessionPrState;
  isDraft: boolean;
  headSha?: string;
}

type PullRequestStateInfoResult =
  | ({ kind: 'ok' } & PullRequestStateInfo)
  | ActionError;

export function isValidGitHubPullRequestReviewEvent(
  value: unknown,
): value is GitHubPullRequestReviewEvent {
  return (
    value === 'APPROVE' || value === 'REQUEST_CHANGES' || value === 'COMMENT'
  );
}

export function isValidGitHubPullRequestStateAction(
  value: unknown,
): value is GitHubPullRequestStateAction {
  return (
    value === 'close' ||
    value === 'reopen' ||
    value === 'ready' ||
    value === 'draft'
  );
}

export function isValidGitHubWorkflowRunId(value: string): boolean {
  return RUN_ID_RE.test(value);
}

export function normalizeGitHubPullRequestLabelName(
  raw: string,
): string | undefined {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > GITHUB_PR_LABEL_NAME_MAX ||
    hasAnyControlChar(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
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

function normalizePullRequestNodeId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 128 ||
    hasDisallowedMessageControlChar(trimmed) ||
    /\s/.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

function normalizeReviewId(raw: unknown): string | undefined {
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

function normalizeWorkflowRunId(raw: unknown): string | undefined {
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw <= 0) return undefined;
    return String(raw);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return RUN_ID_RE.test(trimmed) ? trimmed : undefined;
  }
  return undefined;
}

function extractGraphqlErrors(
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

function classifyGraphqlError(
  gqlErr: { message: string; isNotFound: boolean },
  commandLabel: string,
  timeoutMs: number,
  env: Readonly<Record<string, string | undefined>> | undefined,
  cwd: string,
): ActionError {
  if (gqlErr.isNotFound) {
    return {
      kind: 'error',
      reason: 'not_found',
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

function parseGraphqlStdout(
  stdout: string,
  commandLabel: string,
  timeoutMs: number,
  env: Readonly<Record<string, string | undefined>> | undefined,
  cwd: string,
): { kind: 'ok'; parsed: unknown } | ActionError {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned an unreadable GraphQL response.',
      ...fallbackBinaryField(ghEnv(env), cwd),
    };
  }
  const gqlErr = extractGraphqlErrors(parsed);
  if (gqlErr) {
    return classifyGraphqlError(gqlErr, commandLabel, timeoutMs, env, cwd);
  }
  return { kind: 'ok', parsed };
}

async function runGraphqlRequest(
  args: readonly string[],
  cwd: string,
  childEnv: Readonly<Record<string, string | undefined>> | undefined,
  env: Readonly<Record<string, string | undefined>> | undefined,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  commandLabel: string,
): Promise<{ kind: 'ok'; parsed: unknown } | ActionError> {
  const raw = await runGhRaw(args, cwd, childEnv, timeoutMs, signal);
  if (raw.error) {
    if (raw.stdout.trim().length > 0) {
      try {
        const gqlErr = extractGraphqlErrors(JSON.parse(raw.stdout));
        if (gqlErr) {
          return classifyGraphqlError(
            gqlErr,
            commandLabel,
            timeoutMs,
            env,
            cwd,
          );
        }
      } catch {
        // Fall through to regular failure classification.
      }
    }
    return classifyGhFailure(
      Object.assign(raw.error, { stderr: raw.stderr }),
      commandLabel,
      timeoutMs,
      env,
      cwd,
    );
  }
  return parseGraphqlStdout(raw.stdout, commandLabel, timeoutMs, env, cwd);
}

async function fetchPullRequestStateInfo(
  target: GitHubPullRequestTarget,
  cwd: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
  signal: AbortSignal | undefined,
): Promise<PullRequestStateInfoResult> {
  const { hostArgs, childEnv } = ghHostDispatch(target, env);
  const timeoutMs = GH_BLOCKING_REVIEWS_TIMEOUT_MS;
  const result = await runGraphqlRequest(
    [
      'api',
      ...hostArgs,
      'graphql',
      '-f',
      `query=${PR_STATE_GRAPHQL_QUERY}`,
      '-f',
      `owner=${target.owner}`,
      '-f',
      `repo=${target.repo}`,
      '-F',
      `number=${target.number}`,
    ],
    cwd,
    childEnv,
    env,
    signal,
    timeoutMs,
    'gh api graphql',
  );
  if (result.kind === 'error') return result;
  const parsed = result.parsed as {
    data?: {
      repository?: {
        pullRequest?: {
          id?: unknown;
          state?: unknown;
          isDraft?: unknown;
          headRefOid?: unknown;
        } | null;
      } | null;
    } | null;
  };
  const pr = parsed.data?.repository?.pullRequest;
  if (!pr) {
    return {
      kind: 'error',
      reason: 'not_found',
      message: 'Pull request was not found on GitHub.',
      ...fallbackBinaryField(ghEnv(env), cwd),
    };
  }
  const pullRequestId = normalizePullRequestNodeId(pr.id);
  const state = parsePrState(pr.state);
  if (!pullRequestId || !state) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned an incomplete pull request payload.',
      ...fallbackBinaryField(ghEnv(env), cwd),
    };
  }
  const rawHeadSha =
    typeof pr.headRefOid === 'string' ? pr.headRefOid.trim() : '';
  const headSha = isValidGitHubFullHeadSha(rawHeadSha)
    ? rawHeadSha.toLowerCase()
    : undefined;
  return {
    kind: 'ok',
    pullRequestId,
    state,
    isDraft: pr.isDraft === true,
    ...(headSha ? { headSha } : {}),
  };
}

export function validateGitHubPullRequestReviewBody(
  event: GitHubPullRequestReviewEvent,
  rawBody: string | undefined,
): { kind: 'ok'; body?: string } | { kind: 'error'; message: string } {
  if (rawBody === undefined) {
    if (event === 'APPROVE') return { kind: 'ok' };
    return {
      kind: 'error',
      message:
        'Review body is required for REQUEST_CHANGES and COMMENT reviews.',
    };
  }
  if (typeof rawBody !== 'string') {
    return {
      kind: 'error',
      message: 'Review body must be a string.',
    };
  }
  const trimmed = rawBody.trim();
  if (
    trimmed.length > GITHUB_PR_REVIEW_BODY_MAX ||
    hasDisallowedMessageControlChar(trimmed)
  ) {
    return {
      kind: 'error',
      message: `Review body must be at most ${GITHUB_PR_REVIEW_BODY_MAX} characters without disallowed control characters.`,
    };
  }
  if (trimmed.length === 0) {
    if (event === 'APPROVE') return { kind: 'ok' };
    return {
      kind: 'error',
      message:
        'Review body is required for REQUEST_CHANGES and COMMENT reviews.',
    };
  }
  return { kind: 'ok', body: trimmed };
}

function parseReviewBody(
  event: GitHubPullRequestReviewEvent,
  rawBody: string | undefined,
): { kind: 'ok'; body?: string } | ActionError {
  const result = validateGitHubPullRequestReviewBody(event, rawBody);
  if (result.kind === 'error') {
    return { kind: 'error', reason: 'invalid_input', message: result.message };
  }
  return result;
}

/**
 * Submit a pull request review bound to an explicit head commit so a stale UI
 * cannot approve or block a head the maintainer did not inspect.
 */
export async function submitGitHubPullRequestReview(
  url: string,
  cwd: string,
  options: SubmitGitHubPullRequestReviewOptions,
): Promise<SubmitGitHubPullRequestReviewResult> {
  const target = parseGitHubPullRequestTarget(url);
  if (!target) {
    return {
      kind: 'error',
      reason: 'invalid_url',
      message: 'Pull request URL is not a supported GitHub pull request URL.',
    };
  }
  if (!isValidGitHubPullRequestReviewEvent(options.event)) {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message:
        'Review event must be one of `APPROVE`, `REQUEST_CHANGES`, or `COMMENT`.',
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
  const bodyResult = parseReviewBody(options.event, options.body);
  if (bodyResult.kind === 'error') return bodyResult;

  const cwdError = actionWorkingDirectoryError(cwd);
  if (cwdError) return cwdError;

  const info = await fetchPullRequestStateInfo(
    target,
    cwd,
    options.env,
    options.signal,
  );
  if (info.kind === 'error') return info;
  if (info.state !== 'open') {
    return {
      kind: 'error',
      reason: 'unprocessable',
      message: 'Merged or closed pull requests cannot receive new reviews.',
    };
  }
  if (!info.headSha) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned pull request data without a head commit SHA.',
      ...fallbackBinaryField(ghEnv(options.env), cwd),
    };
  }
  if (info.headSha !== expectedHeadSha) {
    return {
      kind: 'error',
      reason: 'head_mismatch',
      message: 'The pull request head commit changed; refresh and retry.',
    };
  }

  const { hostArgs, childEnv } = ghHostDispatch(target, options.env);
  const args = [
    'api',
    '--method',
    'POST',
    ...hostArgs,
    ...GITHUB_API_HEADERS,
    `repos/${target.owner}/${target.repo}/pulls/${target.number}/reviews`,
    '-f',
    `commit_id=${expectedHeadSha}`,
    '-f',
    `event=${options.event}`,
  ];
  if (bodyResult.body !== undefined) {
    args.push('-f', `body=${bodyResult.body}`);
  }

  let stdout: string;
  try {
    stdout = await runGh(
      args,
      cwd,
      childEnv,
      GH_ACTION_TIMEOUT_MS,
      options.signal,
    );
  } catch (error) {
    return classifyGhFailure(
      error,
      'gh api submit-review',
      GH_ACTION_TIMEOUT_MS,
      options.env,
      cwd,
    );
  }

  const defaultState =
    options.event === 'APPROVE'
      ? 'APPROVED'
      : options.event === 'REQUEST_CHANGES'
        ? 'CHANGES_REQUESTED'
        : 'COMMENTED';
  let reviewId: string | undefined;
  let state = defaultState;
  let commitSha: string | undefined;
  let htmlUrl: string | undefined;
  try {
    const record = JSON.parse(stdout) as {
      id?: unknown;
      state?: unknown;
      commit_id?: unknown;
      html_url?: unknown;
    };
    reviewId = normalizeReviewId(record.id);
    if (typeof record.state === 'string') {
      const clean = sanitizeBoundedText(
        record.state,
        GITHUB_PR_REVIEW_STATE_MAX,
      );
      if (clean) state = clean;
    }
    const rawCommit =
      typeof record.commit_id === 'string' ? record.commit_id.trim() : '';
    if (isValidGitHubFullHeadSha(rawCommit)) {
      commitSha = rawCommit.toLowerCase();
    }
    if (
      typeof record.html_url === 'string' &&
      record.html_url.length <= GITHUB_PR_REVIEW_URL_MAX &&
      /^https?:\/\//i.test(record.html_url) &&
      !hasDisallowedMessageControlChar(record.html_url)
    ) {
      htmlUrl = record.html_url;
    }
  } catch {
    // Non-JSON response still indicates the review call was accepted.
  }
  return {
    kind: 'ok',
    ...(reviewId ? { reviewId } : {}),
    state,
    ...(commitSha ? { commitSha } : {}),
    ...(htmlUrl ? { htmlUrl } : {}),
  };
}

async function runStateGraphqlMutation(
  target: GitHubPullRequestTarget,
  cwd: string,
  pullRequestId: string,
  mutation: string,
  fieldName: 'markPullRequestReadyForReview' | 'convertPullRequestToDraft',
  env: Readonly<Record<string, string | undefined>> | undefined,
  signal: AbortSignal | undefined,
): Promise<{ kind: 'ok'; isDraft?: boolean } | ActionError> {
  const { hostArgs, childEnv } = ghHostDispatch(target, env);
  const timeoutMs = GH_ACTION_TIMEOUT_MS;
  const result = await runGraphqlRequest(
    [
      'api',
      ...hostArgs,
      'graphql',
      '-f',
      `query=${mutation}`,
      '-f',
      `pullRequestId=${pullRequestId}`,
    ],
    cwd,
    childEnv,
    env,
    signal,
    timeoutMs,
    'gh api graphql',
  );
  if (result.kind === 'error') return result;
  const parsed = result.parsed as {
    data?: Record<
      string,
      { pullRequest?: { isDraft?: unknown } | null } | null
    >;
  };
  const pr = parsed.data?.[fieldName]?.pullRequest;
  return {
    kind: 'ok',
    ...(typeof pr?.isDraft === 'boolean' ? { isDraft: pr.isDraft } : {}),
  };
}

/**
 * Close, reopen, mark ready, or convert a pull request to draft without a
 * session binding.
 */
export async function changeGitHubPullRequestState(
  url: string,
  cwd: string,
  options: ChangeGitHubPullRequestStateOptions,
): Promise<ChangeGitHubPullRequestStateResult> {
  const target = parseGitHubPullRequestTarget(url);
  if (!target) {
    return {
      kind: 'error',
      reason: 'invalid_url',
      message: 'Pull request URL is not a supported GitHub pull request URL.',
    };
  }
  if (!isValidGitHubPullRequestStateAction(options.action)) {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message:
        'State action must be one of `close`, `reopen`, `ready`, or `draft`.',
    };
  }
  const cwdError = actionWorkingDirectoryError(cwd);
  if (cwdError) return cwdError;

  if (options.action === 'close' || options.action === 'reopen') {
    const { hostArgs, childEnv } = ghHostDispatch(target, options.env);
    const desired = options.action === 'close' ? 'closed' : 'open';
    let stdout: string;
    try {
      stdout = await runGh(
        [
          'api',
          '--method',
          'PATCH',
          ...hostArgs,
          ...GITHUB_API_HEADERS,
          `repos/${target.owner}/${target.repo}/pulls/${target.number}`,
          '-f',
          `state=${desired}`,
        ],
        cwd,
        childEnv,
        GH_ACTION_TIMEOUT_MS,
        options.signal,
      );
    } catch (error) {
      return classifyGhFailure(
        error,
        'gh api update-pull-request',
        GH_ACTION_TIMEOUT_MS,
        options.env,
        cwd,
      );
    }
    let record: { state?: unknown; merged?: unknown; draft?: unknown };
    try {
      const parsed: unknown = JSON.parse(stdout);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('unexpected shape');
      }
      record = parsed as typeof record;
    } catch {
      return {
        kind: 'error',
        reason: 'failed',
        message: 'GitHub returned an unreadable pull request state response.',
        ...fallbackBinaryField(ghEnv(options.env), cwd),
      };
    }
    const merged = record.merged === true;
    const isDraft = record.draft === true;
    const rawState =
      typeof record.state === 'string' ? record.state.trim().toLowerCase() : '';
    let state: GitHubPullRequestStateValue;
    if (merged) {
      state = 'merged';
    } else if (rawState === 'closed') {
      state = 'closed';
    } else if (rawState === 'draft' || (rawState === 'open' && isDraft)) {
      state = 'draft';
    } else if (rawState === 'open') {
      state = 'open';
    } else {
      return {
        kind: 'error',
        reason: 'failed',
        message: 'GitHub returned an unrecognized pull request state.',
        ...fallbackBinaryField(ghEnv(options.env), cwd),
      };
    }
    return { kind: 'ok', action: options.action, state, isDraft };
  }

  const info = await fetchPullRequestStateInfo(
    target,
    cwd,
    options.env,
    options.signal,
  );
  if (info.kind === 'error') return info;
  if (info.state !== 'open') {
    return {
      kind: 'error',
      reason: 'unprocessable',
      message: 'Merged or closed pull requests cannot change draft state.',
    };
  }
  const mutation =
    options.action === 'ready'
      ? MARK_READY_GRAPHQL_MUTATION
      : CONVERT_TO_DRAFT_GRAPHQL_MUTATION;
  const fieldName =
    options.action === 'ready'
      ? 'markPullRequestReadyForReview'
      : 'convertPullRequestToDraft';
  const mutated = await runStateGraphqlMutation(
    target,
    cwd,
    info.pullRequestId,
    mutation,
    fieldName,
    options.env,
    options.signal,
  );
  if (mutated.kind === 'error') return mutated;
  const isDraft = mutated.isDraft ?? options.action === 'draft';
  return {
    kind: 'ok',
    action: options.action,
    state: isDraft ? 'draft' : 'open',
    isDraft,
  };
}

function normalizeLabelList(
  raw: unknown,
  field: 'add' | 'remove',
): { kind: 'ok'; labels: string[] } | ActionError {
  if (raw === undefined) return { kind: 'ok', labels: [] };
  if (!Array.isArray(raw)) {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message: `\`${field}\` must be an array of label names.`,
    };
  }
  if (raw.length > GITHUB_PR_LABELS_MAX) {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message: `At most ${GITHUB_PR_LABELS_MAX} labels may be changed per request.`,
    };
  }
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') {
      return {
        kind: 'error',
        reason: 'invalid_input',
        message: `\`${field}\` must be an array of label names.`,
      };
    }
    const normalized = normalizeGitHubPullRequestLabelName(entry);
    if (!normalized) {
      return {
        kind: 'error',
        reason: 'invalid_input',
        message: `Label names must be 1..${GITHUB_PR_LABEL_NAME_MAX} characters without control characters.`,
      };
    }
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    labels.push(normalized);
  }
  return { kind: 'ok', labels };
}

function parseLabelArray(stdout: string): string[] | undefined {
  if (!stdout.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  const names: string[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') return undefined;
    const name = normalizeGitHubPullRequestLabelName(
      String((entry as { name?: unknown }).name ?? ''),
    );
    if (!name) return undefined;
    names.push(name);
  }
  return names;
}

async function fetchRepositoryLabels(
  target: GitHubPullRequestTarget,
  cwd: string,
  hostArgs: readonly string[],
  childEnv: Readonly<Record<string, string | undefined>> | undefined,
  env: Readonly<Record<string, string | undefined>> | undefined,
  signal: AbortSignal | undefined,
): Promise<{ kind: 'ok'; labels: Map<string, string> } | ActionError> {
  const labels = new Map<string, string>();
  for (let page = 1; page <= GITHUB_PR_REPO_LABEL_PAGES_MAX; page++) {
    const raw = await runGhRaw(
      [
        'api',
        ...hostArgs,
        ...GITHUB_API_HEADERS,
        `repos/${target.owner}/${target.repo}/labels?per_page=${GITHUB_PR_REPO_LABEL_PAGE_SIZE}&page=${page}`,
      ],
      cwd,
      childEnv,
      GH_ACTION_TIMEOUT_MS,
      signal,
    );
    if (raw.error) {
      return classifyGhFailure(
        Object.assign(raw.error, { stderr: raw.stderr }),
        'gh api list-labels',
        GH_ACTION_TIMEOUT_MS,
        env,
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
        message: 'GitHub returned an unreadable repository label response.',
        ...fallbackBinaryField(ghEnv(env), cwd),
      };
    }
    if (!Array.isArray(parsed)) {
      return {
        kind: 'error',
        reason: 'failed',
        message: 'GitHub returned an unreadable repository label response.',
        ...fallbackBinaryField(ghEnv(env), cwd),
      };
    }
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') {
        return {
          kind: 'error',
          reason: 'failed',
          message: 'GitHub returned an unreadable repository label response.',
          ...fallbackBinaryField(ghEnv(env), cwd),
        };
      }
      const rawName = (entry as { name?: unknown }).name;
      if (typeof rawName !== 'string') {
        return {
          kind: 'error',
          reason: 'failed',
          message: 'GitHub returned an unreadable repository label response.',
          ...fallbackBinaryField(ghEnv(env), cwd),
        };
      }
      const name = normalizeGitHubPullRequestLabelName(rawName);
      if (!name) {
        return {
          kind: 'error',
          reason: 'failed',
          message: 'GitHub returned an unreadable repository label response.',
          ...fallbackBinaryField(ghEnv(env), cwd),
        };
      }
      labels.set(name.toLowerCase(), name);
    }
    if (parsed.length < GITHUB_PR_REPO_LABEL_PAGE_SIZE) {
      return { kind: 'ok', labels };
    }
  }
  return {
    kind: 'error',
    reason: 'failed',
    message: 'Repository has too many labels to verify before updating.',
    ...fallbackBinaryField(ghEnv(env), cwd),
  };
}

/**
 * Add or remove existing repository labels on a pull request. Unknown labels
 * are rejected instead of being silently created on the repository.
 */
export async function updateGitHubPullRequestLabels(
  url: string,
  cwd: string,
  options: UpdateGitHubPullRequestLabelsOptions,
): Promise<UpdateGitHubPullRequestLabelsResult> {
  const target = parseGitHubPullRequestTarget(url);
  if (!target) {
    return {
      kind: 'error',
      reason: 'invalid_url',
      message: 'Pull request URL is not a supported GitHub pull request URL.',
    };
  }
  const addResult = normalizeLabelList(options.add, 'add');
  if (addResult.kind === 'error') return addResult;
  const removeResult = normalizeLabelList(options.remove, 'remove');
  if (removeResult.kind === 'error') return removeResult;
  const requestedAdds = addResult.labels;
  const removals = removeResult.labels;
  if (requestedAdds.length === 0 && removals.length === 0) {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message: 'Provide at least one label to add or remove.',
    };
  }
  const addKeys = new Set(requestedAdds.map((label) => label.toLowerCase()));
  const removeKeys = new Set(removals.map((label) => label.toLowerCase()));
  const overlap = requestedAdds.filter((label) =>
    removeKeys.has(label.toLowerCase()),
  );
  if (overlap.length > 0) {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message: `Labels cannot be both added and removed: ${overlap.join(', ')}.`,
    };
  }
  if (addKeys.size + removeKeys.size > GITHUB_PR_LABELS_MAX) {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message: `At most ${GITHUB_PR_LABELS_MAX} labels may be changed per request.`,
    };
  }

  const cwdError = actionWorkingDirectoryError(cwd);
  if (cwdError) return cwdError;
  const { hostArgs, childEnv } = ghHostDispatch(target, options.env);

  const canonicalAdds: string[] = [];
  if (requestedAdds.length > 0) {
    const repoLabels = await fetchRepositoryLabels(
      target,
      cwd,
      hostArgs,
      childEnv,
      options.env,
      options.signal,
    );
    if (repoLabels.kind === 'error') return repoLabels;
    const unknown: string[] = [];
    for (const label of requestedAdds) {
      const canonical = repoLabels.labels.get(label.toLowerCase());
      if (!canonical) {
        unknown.push(label);
      } else {
        canonicalAdds.push(canonical);
      }
    }
    if (unknown.length > 0) {
      return {
        kind: 'error',
        reason: 'invalid_input',
        message: `Labels do not exist in this repository: ${unknown.join(', ')}.`,
      };
    }
  }

  let currentLabels: string[] | undefined;
  const appliedRemovals: string[] = [];
  const withPartialState = (
    failure: Awaited<ReturnType<typeof classifyGhFailure>>,
  ) => ({
    ...failure,
    ...(appliedRemovals.length > 0 ? { removed: [...appliedRemovals] } : {}),
    ...(currentLabels !== undefined
      ? { currentLabels: [...currentLabels] }
      : {}),
  });
  for (const label of removals) {
    const raw = await runGhRaw(
      [
        'api',
        '--method',
        'DELETE',
        ...hostArgs,
        ...GITHUB_API_HEADERS,
        `repos/${target.owner}/${target.repo}/issues/${target.number}/labels/${encodeURIComponent(label)}`,
      ],
      cwd,
      childEnv,
      GH_ACTION_TIMEOUT_MS,
      options.signal,
    );
    if (raw.error) {
      const failure = classifyGhFailure(
        Object.assign(raw.error, { stderr: raw.stderr }),
        'gh api remove-label',
        GH_ACTION_TIMEOUT_MS,
        options.env,
        cwd,
      );
      // Removing an already-absent label is idempotent success.
      if (failure.reason === 'not_found') {
        appliedRemovals.push(label);
        continue;
      }
      return withPartialState(failure);
    }
    appliedRemovals.push(label);
    const parsed = parseLabelArray(raw.stdout);
    if (parsed !== undefined) currentLabels = parsed;
  }

  if (canonicalAdds.length > 0) {
    const args = [
      'api',
      '--method',
      'POST',
      ...hostArgs,
      ...GITHUB_API_HEADERS,
      `repos/${target.owner}/${target.repo}/issues/${target.number}/labels`,
    ];
    for (const label of canonicalAdds) {
      args.push('-f', `labels[]=${label}`);
    }
    try {
      const stdout = await runGh(
        args,
        cwd,
        childEnv,
        GH_ACTION_TIMEOUT_MS,
        options.signal,
      );
      const parsed = parseLabelArray(stdout);
      if (parsed !== undefined) currentLabels = parsed;
    } catch (error) {
      return withPartialState(
        classifyGhFailure(
          error,
          'gh api add-labels',
          GH_ACTION_TIMEOUT_MS,
          options.env,
          cwd,
        ),
      );
    }
  }

  return {
    kind: 'ok',
    added: canonicalAdds,
    removed: removals,
    ...(currentLabels !== undefined ? { currentLabels } : {}),
  };
}

/**
 * Rerun failed GitHub Actions workflow runs for the exact head commit the
 * maintainer reviewed.
 */
export async function rerunGitHubPullRequestFailedChecks(
  url: string,
  cwd: string,
  options: RerunGitHubPullRequestFailedChecksOptions,
): Promise<RerunGitHubPullRequestFailedChecksResult> {
  const target = parseGitHubPullRequestTarget(url);
  if (!target) {
    return {
      kind: 'error',
      reason: 'invalid_url',
      message: 'Pull request URL is not a supported GitHub pull request URL.',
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
  let requestedRunIds: string[] | undefined;
  if (options.runIds !== undefined) {
    if (!Array.isArray(options.runIds) || options.runIds.length === 0) {
      return {
        kind: 'error',
        reason: 'invalid_input',
        message: '`runIds` must be a non-empty array of workflow run ids.',
      };
    }
    if (options.runIds.length > GITHUB_PR_RERUN_MAX) {
      return {
        kind: 'error',
        reason: 'invalid_input',
        message: `At most ${GITHUB_PR_RERUN_MAX} workflow run ids may be requested.`,
      };
    }
    const seen = new Set<string>();
    const normalized: string[] = [];
    for (const raw of options.runIds) {
      if (typeof raw !== 'string') {
        return {
          kind: 'error',
          reason: 'invalid_input',
          message: '`runIds` must contain positive numeric workflow run ids.',
        };
      }
      const trimmed = raw.trim();
      if (!RUN_ID_RE.test(trimmed)) {
        return {
          kind: 'error',
          reason: 'invalid_input',
          message: '`runIds` must contain positive numeric workflow run ids.',
        };
      }
      if (seen.has(trimmed)) continue;
      seen.add(trimmed);
      normalized.push(trimmed);
    }
    requestedRunIds = normalized;
  }

  const cwdError = actionWorkingDirectoryError(cwd);
  if (cwdError) return cwdError;

  const info = await fetchPullRequestStateInfo(
    target,
    cwd,
    options.env,
    options.signal,
  );
  if (info.kind === 'error') return info;
  if (info.state !== 'open') {
    return {
      kind: 'error',
      reason: 'unprocessable',
      message:
        'Merged or closed pull requests cannot rerun failed workflow runs.',
    };
  }
  if (!info.headSha) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned pull request data without a head commit SHA.',
      ...fallbackBinaryField(ghEnv(options.env), cwd),
    };
  }
  if (info.headSha !== expectedHeadSha) {
    return {
      kind: 'error',
      reason: 'head_mismatch',
      message: 'The pull request head commit changed; refresh and retry.',
    };
  }

  const { hostArgs, childEnv } = ghHostDispatch(target, options.env);
  const rawRuns: unknown[] = [];
  let runsPaginationIncomplete = false;
  for (let page = 1; page <= GITHUB_PR_RUNS_PAGES_MAX; page += 1) {
    const runsRaw = await runGhRaw(
      [
        'api',
        ...hostArgs,
        ...GITHUB_API_HEADERS,
        `repos/${target.owner}/${target.repo}/actions/runs?head_sha=${expectedHeadSha}&per_page=${GITHUB_PR_RUNS_PAGE_SIZE}&page=${page}`,
      ],
      cwd,
      childEnv,
      GH_ACTION_TIMEOUT_MS,
      options.signal,
    );
    if (runsRaw.error) {
      return classifyGhFailure(
        Object.assign(runsRaw.error, { stderr: runsRaw.stderr }),
        'gh api list-workflow-runs',
        GH_ACTION_TIMEOUT_MS,
        options.env,
        cwd,
      );
    }
    let runsParsed: unknown;
    try {
      runsParsed = JSON.parse(runsRaw.stdout);
    } catch {
      return {
        kind: 'error',
        reason: 'failed',
        message: 'GitHub returned an unreadable workflow runs response.',
        ...fallbackBinaryField(ghEnv(options.env), cwd),
      };
    }
    const pageRuns =
      runsParsed && typeof runsParsed === 'object'
        ? (runsParsed as { workflow_runs?: unknown }).workflow_runs
        : undefined;
    if (!Array.isArray(pageRuns)) {
      return {
        kind: 'error',
        reason: 'failed',
        message: 'GitHub returned an unreadable workflow runs response.',
        ...fallbackBinaryField(ghEnv(options.env), cwd),
      };
    }
    rawRuns.push(...pageRuns);
    const rawTotalCount =
      runsParsed && typeof runsParsed === 'object'
        ? (runsParsed as { total_count?: unknown }).total_count
        : undefined;
    const totalCount =
      typeof rawTotalCount === 'number' &&
      Number.isSafeInteger(rawTotalCount) &&
      rawTotalCount >= 0
        ? rawTotalCount
        : undefined;
    if (
      pageRuns.length < GITHUB_PR_RUNS_PAGE_SIZE ||
      (totalCount !== undefined && rawRuns.length >= totalCount)
    ) {
      break;
    }
    if (page === GITHUB_PR_RUNS_PAGES_MAX) {
      runsPaginationIncomplete = true;
    }
  }

  const failedRunIds: string[] = [];
  const seenFailed = new Set<string>();
  const seenRunIds = new Set<string>();
  const collectFailedRun = (entry: unknown): void => {
    if (!entry || typeof entry !== 'object') return;
    const run = entry as {
      id?: unknown;
      head_sha?: unknown;
      status?: unknown;
      conclusion?: unknown;
    };
    const runId = normalizeWorkflowRunId(run.id);
    if (!runId) return;
    seenRunIds.add(runId);
    if (seenFailed.has(runId)) return;
    const runHeadSha =
      typeof run.head_sha === 'string' ? run.head_sha.trim().toLowerCase() : '';
    if (runHeadSha !== expectedHeadSha) return;
    const status =
      typeof run.status === 'string' ? run.status.trim().toLowerCase() : '';
    if (status !== 'completed') return;
    const conclusion =
      typeof run.conclusion === 'string'
        ? run.conclusion.trim().toLowerCase()
        : '';
    if (!FAILED_WORKFLOW_RUN_CONCLUSIONS.has(conclusion)) return;
    seenFailed.add(runId);
    failedRunIds.push(runId);
  };
  for (const entry of rawRuns) collectFailedRun(entry);
  if (requestedRunIds !== undefined && runsPaginationIncomplete) {
    for (const id of requestedRunIds) {
      if (seenRunIds.has(id) || options.signal?.aborted) continue;
      const singleRaw = await runGhRaw(
        [
          'api',
          ...hostArgs,
          ...GITHUB_API_HEADERS,
          `repos/${target.owner}/${target.repo}/actions/runs/${id}`,
        ],
        cwd,
        childEnv,
        GH_ACTION_TIMEOUT_MS,
        options.signal,
      );
      if (singleRaw.error) continue;
      try {
        collectFailedRun(JSON.parse(singleRaw.stdout));
      } catch {
        // A malformed single-run lookup leaves the run skipped below.
      }
    }
  }

  const skippedRunIds: string[] = [];
  let targetIds: string[];
  if (requestedRunIds !== undefined) {
    const requestedSet = new Set(requestedRunIds);
    targetIds = failedRunIds.filter((id) => requestedSet.has(id));
    for (const id of requestedRunIds) {
      if (!seenFailed.has(id)) skippedRunIds.push(id);
    }
    for (const id of failedRunIds) {
      if (!requestedSet.has(id)) skippedRunIds.push(id);
    }
  } else {
    targetIds = failedRunIds;
  }
  const cappedTargets = targetIds.slice(0, GITHUB_PR_RERUN_MAX);
  for (const id of targetIds.slice(GITHUB_PR_RERUN_MAX)) {
    skippedRunIds.push(id);
  }

  const rerunRunIds: string[] = [];
  const failedRuns: GitHubPullRequestFailedRunRerun[] = [];
  for (let i = 0; i < cappedTargets.length; i++) {
    const runId = cappedTargets[i]!;
    if (options.signal?.aborted) {
      skippedRunIds.push(...cappedTargets.slice(i));
      break;
    }
    try {
      await runGh(
        [
          'api',
          '--method',
          'POST',
          ...hostArgs,
          ...GITHUB_API_HEADERS,
          `repos/${target.owner}/${target.repo}/actions/runs/${runId}/rerun-failed-jobs`,
        ],
        cwd,
        childEnv,
        GH_ACTION_TIMEOUT_MS,
        options.signal,
      );
      rerunRunIds.push(runId);
    } catch (error) {
      const failure = classifyGhFailure(
        error,
        'gh api rerun-failed-jobs',
        GH_ACTION_TIMEOUT_MS,
        options.env,
        cwd,
      );
      failedRuns.push({
        runId,
        message: sanitizeBoundedText(
          failure.message,
          GITHUB_PR_RERUN_MESSAGE_MAX,
        ),
      });
    }
  }

  return {
    kind: 'ok',
    headSha: expectedHeadSha,
    rerunRunIds,
    skippedRunIds: skippedRunIds.slice(0, GITHUB_PR_RERUN_SKIPPED_MAX),
    failedRuns,
  };
}

/**
 * Resolve the canonical GitHub pull request URL and lifecycle state for a pull
 * request number in a workspace checkout (or an explicit repository slug).
 */
export async function resolveWorkspacePullRequestUrl(
  cwd: string,
  prNumber: number,
  options?: ResolveWorkspacePullRequestUrlOptions,
): Promise<ResolveWorkspacePullRequestUrlResult> {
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

  const runDir = findGitRoot(cwd) ?? cwd;
  const args = ['pr', 'view', String(prNumber), '--json', 'number,url,state'];
  if (repo !== undefined) args.push('--repo', repo);
  const timeoutMs = GH_BLOCKING_REVIEWS_TIMEOUT_MS;
  const raw = await runGhRaw(
    args,
    runDir,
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
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned an unreadable pull request response.',
      ...fallbackBinaryField(ghEnv(options?.env), cwd),
    };
  }
  const record = parsed as { number?: unknown; url?: unknown; state?: unknown };
  if (
    typeof record.number !== 'number' ||
    !Number.isSafeInteger(record.number) ||
    record.number !== prNumber
  ) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned a different pull request than requested.',
      ...fallbackBinaryField(ghEnv(options?.env), cwd),
    };
  }
  const canonicalUrl =
    typeof record.url === 'string' ? pullRequestViewUrl(record.url) : undefined;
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
  const state = parsePrState(record.state);
  if (!state) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned an unrecognized pull request state.',
      ...fallbackBinaryField(ghEnv(options?.env), cwd),
    };
  }
  return {
    kind: 'ok',
    number: prNumber,
    url: canonicalUrl,
    state,
    host: target.host,
  };
}
