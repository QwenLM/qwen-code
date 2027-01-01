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
  isValidGitHubHeadSha,
  isValidGitHubReviewId,
  parseGitHubPullRequestTarget,
  type GitHubPrActionFailureReason,
  type GitHubPullRequestBlockingReview,
} from './github-pr-actions.js';
import {
  isValidGitHubFullHeadSha,
  type GitHubPullRequestAutoMergeRequest,
  type GitHubPullRequestMergeMethod,
  type GitHubPullRequestMergeableState,
} from './github-pr-merge.js';
import {
  canonicalGhRepoArg,
  canonicalGhRepoHost,
  fallbackBinaryField,
  ghEnv,
  isGitHubRateLimitMessage,
  isSafeGhRepoArg,
  pullRequestViewUrl,
  runGhRaw,
  sanitizeBoundedText,
  type GitHubPullRequestChecks,
  type GitHubPullRequestReviewDecision,
  type GitHubPullRequestState,
} from './github-prs.js';
import {
  extractRepositoryIsFork,
  resolveCanonicalPullRequestUrl,
  resolveDecisionPullRequestNumber,
  resolveDirectDecisionTarget,
} from './github-pr-local-repo.js';
import type { SessionPrMergeStateStatus } from '../services/session-pr-service.js';
import {
  DECISION_COMMENTS_WINDOW,
  expandDecisionCommentWindow,
} from './github-pr-decision-comment-window.js';
import {
  parseDecisionVerification,
  type CollectedDecisionComment,
  type GitHubPullRequestVerification,
} from './github-pr-decision-verification.js';

export type { GitHubPullRequestVerification };

const DECISION_TITLE_MAX = 256;
const DECISION_BODY_MAX = 2000;
const DECISION_COMMENT_EXCERPT_MAX = 400;
const DECISION_REVIEW_EXCERPT_MAX = 280;
const DECISION_CHECK_NAME_MAX = 300;
const DECISION_WORKFLOW_NAME_MAX = 300;
const DECISION_LABEL_NAME_MAX = 100;
const DECISION_LABEL_COLOR_MAX = 32;
const DECISION_LABELS_MAX = 50;
const DECISION_CHECKS_MAX = 100;
const DECISION_APPROVED_BY_MAX = 50;
const DECISION_RECENT_COMMENTS_MAX = 10;
const DECISION_URL_MAX = 2048;
const DECISION_LOGIN_MAX = 100;
const DECISION_REF_NAME_MAX = 255;
const DECISION_GRAPHQL_MESSAGE_MAX = 300;

const FAILING_CHECK_RUN_CONCLUSIONS = new Set([
  'FAILURE',
  'TIMED_OUT',
  'STARTUP_FAILURE',
]);
const IGNORED_CHECK_RUN_CONCLUSIONS = new Set(['CANCELLED', 'STALE']);
const NON_DECISIVE_CHECK_RUN_CONCLUSIONS = new Set([
  'SKIPPED',
  'CANCELLED',
  'STALE',
]);
const FAILING_STATUS_CONTEXT_STATES = new Set(['ERROR', 'FAILURE']);
const ACTIONS_JOB_URL_PATTERN =
  /^(https?:\/\/[^/]+\/[^/]+\/[^/]+)\/actions\/runs\/\d+\/job\/(\d{1,19})(?:[/?#]|$)/i;
const ACTIONS_JOB_PATH_PATTERN =
  /^\/([\w.-]+)\/([\w.-]+)\/actions\/runs\/([1-9]\d*)\/job\/([1-9]\d*)$/;
const SAFE_OWNER_REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export type GitHubRepoPermission =
  | 'admin'
  | 'maintain'
  | 'write'
  | 'triage'
  | 'read'
  | 'unknown';

export type GitHubPullRequestCheckStatus =
  | 'passing'
  | 'failing'
  | 'pending'
  | 'skipped';

export interface GitHubPullRequestCheckItem {
  name: string;
  status: GitHubPullRequestCheckStatus;
  conclusion?: string;
  workflowName?: string;
  detailsUrl?: string;
  runId?: string;
  jobId?: string;
  isRerunnableActionsRun: boolean;
}

export interface GitHubPullRequestChecksDetail {
  items: GitHubPullRequestCheckItem[];
  overall: GitHubPullRequestChecks;
  passingCount: number;
  failingCount: number;
  pendingCount: number;
  skippedCount: number;
  totalCount: number;
  truncated?: boolean;
}

export interface GitHubPullRequestRecentComment {
  id: string;
  kind: 'issue_comment' | 'review';
  author: string;
  createdAt: string;
  updatedAt?: string;
  state?: string;
  bodyExcerpt: string;
  url?: string;
}

export interface GitHubPullRequestLabel {
  name: string;
  color?: string;
}

export interface GitHubPullRequestDecision {
  viewerPermission: GitHubRepoPermission;
  viewerLogin?: string;
  viewerCanMergeAsAdmin?: boolean;
  number: number;
  url: string;
  title: string;
  state: GitHubPullRequestState;
  isDraft: boolean;
  author: string;
  headSha?: string;
  headRefName?: string;
  baseRefName?: string;
  defaultBranch?: string;
  isCrossRepository?: boolean;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  createdAt?: string;
  updatedAt?: string;
  labels: GitHubPullRequestLabel[];
  mergeable?: GitHubPullRequestMergeableState;
  mergeStateStatus?: SessionPrMergeStateStatus;
  allowedMergeMethods: GitHubPullRequestMergeMethod[];
  autoMergeAllowed: boolean;
  autoMergeRequest: GitHubPullRequestAutoMergeRequest | null;
  checks: GitHubPullRequestChecksDetail;
  reviewDecision: GitHubPullRequestReviewDecision | null;
  approvedBy: string[];
  approvedByTotal: number;
  approvedByTruncated?: boolean;
  blockingReviews: GitHubPullRequestBlockingReview[];
  blockingReviewsTruncated?: boolean;
  unresolvedReviewThreads: number;
  unresolvedReviewThreadsTruncated?: boolean;
  bodyExcerpt?: string;
  bodyTruncated?: boolean;
  verification?: GitHubPullRequestVerification;
  verificationWindowTruncated?: boolean;
  recentComments: GitHubPullRequestRecentComment[];
}

export type FetchGitHubPullRequestDecisionResult =
  | { kind: 'ok'; decision: GitHubPullRequestDecision }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
    };

const DECISION_GRAPHQL_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $repo) {
    isFork
    defaultBranchRef { name }
    viewerPermission
    mergeCommitAllowed
    squashMergeAllowed
    rebaseMergeAllowed
    autoMergeAllowed
    pullRequest(number: $number) {
      number
      url
      title
      body
      state
      isDraft
      isCrossRepository
      headRefOid
      headRefName
      baseRefName
      createdAt
      updatedAt
      additions
      deletions
      changedFiles
      mergeable
      mergeStateStatus
      reviewDecision
      viewerCanMergeAsAdmin
      author { login }
      labels(first: 50) {
        nodes { name color }
      }
      autoMergeRequest {
        enabledAt
        mergeMethod
        enabledBy { login }
      }
      commits(last: 1) {
        nodes {
          commit {
            oid
            statusCheckRollup {
              contexts(first: 100) {
                pageInfo { hasNextPage endCursor }
                nodes {
                  __typename
                  ... on CheckRun {
                    name
                    status
                    conclusion
                    startedAt
                    completedAt
                    detailsUrl
                    checkSuite { workflowRun { workflow { name } } }
                  }
                  ... on StatusContext {
                    context
                    state
                    targetUrl
                    createdAt
                  }
                }
              }
            }
          }
        }
      }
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
      reviewThreads(last: 100) {
        pageInfo { hasPreviousPage }
        nodes {
          isResolved
          comments(first: 1) {
            nodes { pullRequestReview { state } }
          }
        }
      }
      comments(last: ${DECISION_COMMENTS_WINDOW}) {
        totalCount
        pageInfo { hasPreviousPage startCursor }
        nodes { id author { login } createdAt updatedAt body url }
      }
      reviews(last: 10) {
        nodes {
          id
          fullDatabaseId
          state
          author { login }
          createdAt
          updatedAt
          submittedAt
          body
          url
        }
      }
    }
  }
}`;

const DECISION_CONTEXTS_PAGE_QUERY = `query($owner: String!, $repo: String!, $number: Int!, $after: String!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      commits(last: 1) {
        nodes {
          commit {
            oid
            statusCheckRollup {
              contexts(first: 100, after: $after) {
                pageInfo { hasNextPage endCursor }
                nodes {
                  __typename
                  ... on CheckRun {
                    name
                    status
                    conclusion
                    startedAt
                    completedAt
                    detailsUrl
                    checkSuite { workflowRun { workflow { name } } }
                  }
                  ... on StatusContext {
                    context
                    state
                    targetUrl
                    createdAt
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}`;

const DECISION_CONTEXTS_PAGE_MAX = 10;

function extractContextsPage(rawJson: string):
  | {
      nodes: unknown[];
      hasNextPage: boolean;
      endCursor?: string;
      oid?: string;
    }
  | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const data = isRecord(parsed['data']) ? parsed['data'] : undefined;
  const repository = isRecord(data?.['repository'])
    ? data['repository']
    : undefined;
  const pullRequest = isRecord(repository?.['pullRequest'])
    ? repository['pullRequest']
    : undefined;
  const commits = isRecord(pullRequest?.['commits'])
    ? pullRequest['commits']
    : undefined;
  const commitNodes = Array.isArray(commits?.['nodes']) ? commits['nodes'] : [];
  const commitNode = isRecord(commitNodes[0]) ? commitNodes[0] : undefined;
  const commit = isRecord(commitNode?.['commit'])
    ? commitNode['commit']
    : undefined;
  const oid =
    typeof commit?.['oid'] === 'string' && commit['oid'].trim().length > 0
      ? commit['oid']
      : undefined;
  const rollup = isRecord(commit?.['statusCheckRollup'])
    ? commit['statusCheckRollup']
    : undefined;
  const contexts = isRecord(rollup?.['contexts'])
    ? rollup['contexts']
    : undefined;
  if (!contexts || !Array.isArray(contexts['nodes'])) return undefined;
  const pageInfo = isRecord(contexts['pageInfo'])
    ? contexts['pageInfo']
    : undefined;
  return {
    nodes: contexts['nodes'] as unknown[],
    hasNextPage: pageInfo?.['hasNextPage'] === true,
    ...(typeof pageInfo?.['endCursor'] === 'string' && pageInfo['endCursor']
      ? { endCursor: pageInfo['endCursor'] }
      : {}),
    ...(oid ? { oid } : {}),
  };
}

function hasControlChar(value: string): boolean {
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code <= 31 || code === 127) return true;
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeLogin(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > DECISION_LOGIN_MAX ||
    hasControlChar(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

function normalizeRefName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > DECISION_REF_NAME_MAX ||
    hasControlChar(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

function normalizeIsoTimestamp(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 64 ||
    hasControlChar(trimmed) ||
    !Number.isFinite(Date.parse(trimmed))
  ) {
    return undefined;
  }
  return trimmed;
}

function nonNegativeSafeInteger(raw: unknown): number | undefined {
  return typeof raw === 'number' &&
    Number.isSafeInteger(raw) &&
    raw >= 0 &&
    raw <= 1_000_000_000
    ? raw
    : undefined;
}

function positiveSafeInteger(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0
    ? raw
    : undefined;
}

function normalizeSafeHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > DECISION_URL_MAX ||
    hasControlChar(trimmed)
  ) {
    return undefined;
  }
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
      parsed.username ||
      parsed.password
    ) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return trimmed;
}

function mapViewerPermission(raw: unknown): GitHubRepoPermission {
  if (typeof raw !== 'string') return 'unknown';
  switch (raw.trim().toUpperCase()) {
    case 'ADMIN':
      return 'admin';
    case 'MAINTAIN':
      return 'maintain';
    case 'WRITE':
      return 'write';
    case 'TRIAGE':
      return 'triage';
    case 'READ':
      return 'read';
    default:
      return 'unknown';
  }
}

function parseDecisionState(
  raw: unknown,
  isDraft: boolean,
): GitHubPullRequestState | undefined {
  if (typeof raw !== 'string') return undefined;
  switch (raw.trim().toUpperCase()) {
    case 'OPEN':
      return isDraft ? 'draft' : 'open';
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

function mapReviewDecision(
  raw: unknown,
): GitHubPullRequestReviewDecision | null {
  switch (raw) {
    case 'APPROVED':
      return 'approved';
    case 'CHANGES_REQUESTED':
      return 'changes_requested';
    case 'REVIEW_REQUIRED':
      return 'review_required';
    default:
      return null;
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

interface DecisionRollupEntry {
  __typename: 'CheckRun' | 'StatusContext';
  name?: string;
  workflowName?: string;
  status?: string;
  conclusion?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  detailsUrl?: string | null;
  context?: string;
  state?: string;
  createdAt?: string | null;
  targetUrl?: string | null;
}

interface DecisionPrLocation {
  protocol: string;
  host: string;
  repo: string;
}

function isSafeOwnerRepo(repo: string): boolean {
  if (!SAFE_OWNER_REPO_PATTERN.test(repo) || repo.startsWith('-')) return false;
  const [owner, name] = repo.split('/');
  return owner !== '.' && owner !== '..' && name !== '.' && name !== '..';
}

function buildPrLocation(canonicalUrl: string): DecisionPrLocation | undefined {
  let parsed: URL;
  try {
    parsed = new URL(canonicalUrl);
  } catch {
    return undefined;
  }
  const match = /^\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)$/.exec(parsed.pathname);
  if (!match) return undefined;
  const repo = `${match[1]}/${match[2]}`;
  if (!isSafeOwnerRepo(repo)) return undefined;
  return {
    protocol: parsed.protocol,
    host: canonicalGhRepoHost(parsed.host),
    repo,
  };
}

function checkRunConclusion(entry: DecisionRollupEntry): string | undefined {
  if (entry.__typename === 'StatusContext') return undefined;
  const raw = entry.conclusion;
  return typeof raw === 'string' && raw !== '' ? raw.toUpperCase() : undefined;
}

function statusContextState(entry: DecisionRollupEntry): string | undefined {
  if (entry.__typename !== 'StatusContext') return undefined;
  const raw = entry.state;
  return typeof raw === 'string' && raw !== '' ? raw.toUpperCase() : undefined;
}

function isFailingRollupEntry(entry: DecisionRollupEntry): boolean {
  if (entry.__typename === 'StatusContext') {
    const state = statusContextState(entry);
    return state !== undefined && FAILING_STATUS_CONTEXT_STATES.has(state);
  }
  const conclusion = checkRunConclusion(entry);
  return (
    conclusion !== undefined && FAILING_CHECK_RUN_CONCLUSIONS.has(conclusion)
  );
}

function isApprovalRequiredRollupEntry(entry: DecisionRollupEntry): boolean {
  return (
    entry.__typename === 'CheckRun' &&
    checkRunConclusion(entry) === 'ACTION_REQUIRED'
  );
}

function isNonDecisiveRollupEntry(entry: DecisionRollupEntry): boolean {
  const conclusion = checkRunConclusion(entry);
  return (
    conclusion !== undefined &&
    NON_DECISIVE_CHECK_RUN_CONCLUSIONS.has(conclusion)
  );
}

function isPendingRollupEntry(entry: DecisionRollupEntry): boolean {
  if (entry.__typename === 'StatusContext') {
    const state = statusContextState(entry);
    return (
      state !== 'SUCCESS' &&
      (state === undefined || !FAILING_STATUS_CONTEXT_STATES.has(state))
    );
  }
  return checkRunConclusion(entry) === undefined;
}

function extractUrlHost(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '') return undefined;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined;
    }
    return parsed.host.toLowerCase();
  } catch {
    return undefined;
  }
}

function rollupEntryIdentity(
  entry: DecisionRollupEntry,
  index: number,
): string {
  if (entry.__typename === 'StatusContext') {
    return typeof entry.context === 'string' && entry.context !== ''
      ? `status:${entry.context}`
      : `anon:${index}`;
  }
  if (typeof entry.name !== 'string' || entry.name === '') {
    return `anon:${index}`;
  }
  const workflow =
    typeof entry.workflowName === 'string' ? entry.workflowName : '';
  if (workflow !== '') return `check:${workflow}\0${entry.name}`;
  const host = extractUrlHost(entry.detailsUrl);
  return host !== undefined
    ? `check-app:${host}\0${entry.name}`
    : `check:\0${entry.name}`;
}

function extractActionsJobRef(
  entry: DecisionRollupEntry,
): { repoPrefix: string; jobId: bigint } | undefined {
  if (entry.__typename === 'StatusContext') return undefined;
  const { workflowName, detailsUrl } = entry;
  if (typeof workflowName !== 'string' || workflowName === '') return undefined;
  if (typeof detailsUrl !== 'string') return undefined;
  const match = ACTIONS_JOB_URL_PATTERN.exec(detailsUrl);
  if (!match) return undefined;
  return { repoPrefix: match[1]!.toLowerCase(), jobId: BigInt(match[2]!) };
}

function parseRollupTimestamp(value: unknown): number | undefined {
  if (typeof value !== 'string' || value === '') return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

function rollupStartTimestamp(entry: DecisionRollupEntry): number | undefined {
  const started = parseRollupTimestamp(entry.startedAt);
  if (started !== undefined || entry.__typename !== 'StatusContext') {
    return started;
  }
  return parseRollupTimestamp(entry.createdAt);
}

interface IndexedDecisionRollupEntry {
  entry: DecisionRollupEntry;
  index: number;
  done: number | undefined;
  effectiveTime: number | undefined;
  pending: boolean;
  jobRef: { repoPrefix: string; jobId: bigint } | undefined;
}

function sharedActionsRepoPrefix(
  items: readonly IndexedDecisionRollupEntry[],
): string | undefined {
  let prefix: string | undefined;
  for (const item of items) {
    if (item.jobRef === undefined) return undefined;
    if (prefix === undefined) {
      prefix = item.jobRef.repoPrefix;
    } else if (prefix !== item.jobRef.repoPrefix) {
      return undefined;
    }
  }
  return prefix;
}

function compareByJobIdThenIndex(
  a: IndexedDecisionRollupEntry,
  b: IndexedDecisionRollupEntry,
  sharedRepoPrefix: string | undefined,
): number {
  if (sharedRepoPrefix !== undefined && a.jobRef!.jobId !== b.jobRef!.jobId) {
    return a.jobRef!.jobId > b.jobRef!.jobId ? 1 : -1;
  }
  return a.index - b.index;
}

function compareDatedRollupEntries(
  a: IndexedDecisionRollupEntry,
  b: IndexedDecisionRollupEntry,
  sharedRepoPrefix: string | undefined,
): number {
  if (a.effectiveTime! !== b.effectiveTime!) {
    return a.effectiveTime! > b.effectiveTime! ? 1 : -1;
  }
  if (a.pending !== b.pending) return a.pending ? 1 : -1;
  const aDone = a.done ?? -Infinity;
  const bDone = b.done ?? -Infinity;
  if (aDone !== bDone) return aDone > bDone ? 1 : -1;
  return compareByJobIdThenIndex(a, b, sharedRepoPrefix);
}

function selectLatestRollupEntry(
  group: readonly IndexedDecisionRollupEntry[],
): DecisionRollupEntry {
  if (group.length === 1) return group[0]!.entry;

  const decisive = group.filter(
    (item) => !isNonDecisiveRollupEntry(item.entry),
  );
  const pool = decisive.length > 0 ? decisive : group;
  if (pool.length === 1) return pool[0]!.entry;

  const dated: IndexedDecisionRollupEntry[] = [];
  const undated: IndexedDecisionRollupEntry[] = [];
  for (const item of pool) {
    if (item.effectiveTime !== undefined) {
      dated.push(item);
    } else {
      undated.push(item);
    }
  }

  if (dated.length === 0) {
    const repoPrefix = sharedActionsRepoPrefix(undated);
    let best = undated[0]!;
    for (let i = 1; i < undated.length; i += 1) {
      const cand = undated[i]!;
      if (compareByJobIdThenIndex(cand, best, repoPrefix) > 0) best = cand;
    }
    return best.entry;
  }

  const datedRepoPrefix = sharedActionsRepoPrefix(dated);
  let bestDated = dated[0]!;
  for (let i = 1; i < dated.length; i += 1) {
    if (compareDatedRollupEntries(dated[i]!, bestDated, datedRepoPrefix) > 0) {
      bestDated = dated[i]!;
    }
  }

  if (undated.length === 0) return bestDated.entry;

  if (datedRepoPrefix !== undefined) {
    let maxDatedJobId = dated[0]!.jobRef!.jobId;
    for (let i = 1; i < dated.length; i += 1) {
      const id = dated[i]!.jobRef!.jobId;
      if (id > maxDatedJobId) maxDatedJobId = id;
    }

    let bestNewerJob: IndexedDecisionRollupEntry | undefined;
    for (const item of undated) {
      if (
        item.pending &&
        item.jobRef !== undefined &&
        item.jobRef.repoPrefix === datedRepoPrefix &&
        item.jobRef.jobId > maxDatedJobId &&
        (bestNewerJob === undefined ||
          compareByJobIdThenIndex(item, bestNewerJob, datedRepoPrefix) > 0)
      ) {
        bestNewerJob = item;
      }
    }
    if (bestNewerJob !== undefined) return bestNewerJob.entry;
  }

  let bestUndatedConcluded: IndexedDecisionRollupEntry | undefined;
  for (const item of undated) {
    if (item.pending) continue;
    if (
      datedRepoPrefix !== undefined &&
      item.jobRef !== undefined &&
      item.jobRef.repoPrefix === datedRepoPrefix
    ) {
      continue;
    }
    if (
      item.index > bestDated.index &&
      (bestUndatedConcluded === undefined ||
        item.index > bestUndatedConcluded.index)
    ) {
      bestUndatedConcluded = item;
    }
  }
  return bestUndatedConcluded !== undefined
    ? bestUndatedConcluded.entry
    : bestDated.entry;
}

// Mirrors the deduplication used by github-prs.ts for `statusCheckRollup` so
// PR list, session PR views, and the decision console agree on CI state.
function latestDecisionRollupEntries(
  rollup: readonly DecisionRollupEntry[],
): DecisionRollupEntry[] {
  const groups = new Map<string, IndexedDecisionRollupEntry[]>();
  for (let i = 0; i < rollup.length; i += 1) {
    const entry = rollup[i]!;
    const key = rollupEntryIdentity(entry, i);
    const start = rollupStartTimestamp(entry);
    const done =
      entry.__typename === 'StatusContext'
        ? undefined
        : parseRollupTimestamp(entry.completedAt);
    const indexed: IndexedDecisionRollupEntry = {
      entry,
      index: i,
      done,
      effectiveTime: start ?? done,
      pending: isPendingRollupEntry(entry),
      jobRef: extractActionsJobRef(entry),
    };
    const list = groups.get(key);
    if (list) {
      list.push(indexed);
    } else {
      groups.set(key, [indexed]);
    }
  }
  const result: DecisionRollupEntry[] = [];
  for (const group of groups.values()) {
    result.push(selectLatestRollupEntry(group));
  }
  return result;
}

function aggregateDecisionChecks(
  entries: readonly DecisionRollupEntry[],
): GitHubPullRequestChecks {
  if (entries.length === 0) return 'none';
  let sawPassing = false;
  let sawPending = false;
  for (const entry of entries) {
    if (isFailingRollupEntry(entry)) return 'failing';
    if (isApprovalRequiredRollupEntry(entry)) {
      sawPending = true;
      continue;
    }
    if (entry.__typename === 'StatusContext') {
      if (statusContextState(entry) === 'SUCCESS') {
        sawPassing = true;
      } else {
        sawPending = true;
      }
      continue;
    }
    const conclusion = checkRunConclusion(entry);
    if (conclusion === undefined) {
      sawPending = true;
    } else if (!IGNORED_CHECK_RUN_CONCLUSIONS.has(conclusion)) {
      sawPassing = true;
    }
  }
  if (sawPending) return 'pending';
  return sawPassing ? 'passing' : 'none';
}

function parseActionsJobWebUrl(raw: unknown):
  | {
      protocol: 'http:' | 'https:';
      host: string;
      repo: string;
      runId: string;
      jobId: string;
    }
  | undefined {
  if (typeof raw !== 'string') return undefined;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return undefined;
  }
  if (
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
    parsed.username ||
    parsed.password
  ) {
    return undefined;
  }
  const match = ACTIONS_JOB_PATH_PATTERN.exec(parsed.pathname);
  if (!match) return undefined;
  const repo = `${match[1]}/${match[2]}`;
  if (!isSafeOwnerRepo(repo)) return undefined;
  const runId = parsePositiveSafeId(match[3]!);
  const jobId = parsePositiveSafeId(match[4]!);
  if (runId === undefined || jobId === undefined) return undefined;
  return {
    protocol: parsed.protocol,
    host: canonicalGhRepoHost(parsed.host),
    repo,
    runId: String(runId),
    jobId: String(jobId),
  };
}

function parsePositiveSafeId(raw: string): number | undefined {
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 && String(value) === raw
    ? value
    : undefined;
}

function extractSameRepoActionsRef(
  entry: DecisionRollupEntry,
  location: DecisionPrLocation,
): { runId: string; jobId: string } | undefined {
  if (entry.__typename !== 'CheckRun') return undefined;
  if (typeof entry.workflowName !== 'string' || entry.workflowName === '') {
    return undefined;
  }
  const details = parseActionsJobWebUrl(entry.detailsUrl);
  if (
    !details ||
    details.protocol !== location.protocol ||
    details.host !== location.host ||
    details.repo.toLowerCase() !== location.repo.toLowerCase()
  ) {
    return undefined;
  }
  return { runId: details.runId, jobId: details.jobId };
}

function normalizeRollupNode(value: unknown): DecisionRollupEntry | undefined {
  if (!isRecord(value)) return undefined;
  const typename = value['__typename'];
  if (typename !== 'CheckRun' && typename !== 'StatusContext') {
    return undefined;
  }
  const optionalString = (raw: unknown): string | undefined =>
    typeof raw === 'string' ? raw : undefined;
  const nullableString = (raw: unknown): string | null | undefined =>
    raw === null ? null : typeof raw === 'string' ? raw : undefined;
  if (
    (value['state'] !== undefined &&
      value['state'] !== null &&
      typeof value['state'] !== 'string') ||
    (value['conclusion'] !== undefined &&
      value['conclusion'] !== null &&
      typeof value['conclusion'] !== 'string')
  ) {
    return undefined;
  }
  if (typename === 'StatusContext') {
    return {
      __typename: 'StatusContext',
      context: optionalString(value['context']),
      state: optionalString(value['state']),
      createdAt: nullableString(value['createdAt']),
      targetUrl: nullableString(value['targetUrl']),
    };
  }
  const checkSuite = value['checkSuite'];
  const workflowRun = isRecord(checkSuite)
    ? checkSuite['workflowRun']
    : undefined;
  const workflow = isRecord(workflowRun) ? workflowRun['workflow'] : undefined;
  const nestedWorkflowName = isRecord(workflow)
    ? optionalString(workflow['name'])
    : undefined;
  return {
    __typename: 'CheckRun',
    name: optionalString(value['name']),
    workflowName: optionalString(value['workflowName']) ?? nestedWorkflowName,
    status: optionalString(value['status']),
    conclusion: nullableString(value['conclusion']),
    startedAt: nullableString(value['startedAt']),
    completedAt: nullableString(value['completedAt']),
    detailsUrl: nullableString(value['detailsUrl']),
  };
}

function classifySelectedEntry(entry: DecisionRollupEntry): {
  status: GitHubPullRequestCheckStatus;
  conclusion?: string;
} {
  const rawConclusion =
    entry.__typename === 'StatusContext'
      ? statusContextState(entry)
      : checkRunConclusion(entry);
  if (isFailingRollupEntry(entry)) {
    return {
      status: 'failing',
      ...(rawConclusion ? { conclusion: rawConclusion } : {}),
    };
  }
  if (isApprovalRequiredRollupEntry(entry)) {
    return {
      status: 'pending',
      conclusion: rawConclusion ?? 'ACTION_REQUIRED',
    };
  }
  if (isPendingRollupEntry(entry)) {
    return {
      status: 'pending',
      ...(rawConclusion ? { conclusion: rawConclusion } : {}),
    };
  }
  if (entry.__typename === 'StatusContext') {
    return {
      status: 'passing',
      conclusion: rawConclusion ?? 'SUCCESS',
    };
  }
  const conclusion = rawConclusion ?? '';
  if (
    conclusion === 'SKIPPED' ||
    IGNORED_CHECK_RUN_CONCLUSIONS.has(conclusion)
  ) {
    return { status: 'skipped', ...(conclusion ? { conclusion } : {}) };
  }
  return { status: 'passing', ...(conclusion ? { conclusion } : {}) };
}

function buildCheckItem(
  entry: DecisionRollupEntry,
  classification: { status: GitHubPullRequestCheckStatus; conclusion?: string },
  location: DecisionPrLocation,
): GitHubPullRequestCheckItem | undefined {
  const rawName =
    entry.__typename === 'StatusContext' ? entry.context : entry.name;
  const name =
    typeof rawName === 'string'
      ? sanitizeBoundedText(rawName, DECISION_CHECK_NAME_MAX)
      : '';
  if (name.length === 0) return undefined;
  const workflowName =
    entry.__typename === 'CheckRun' && typeof entry.workflowName === 'string'
      ? sanitizeBoundedText(entry.workflowName, DECISION_WORKFLOW_NAME_MAX)
      : '';
  const rawDetailsUrl =
    entry.__typename === 'StatusContext' ? entry.targetUrl : entry.detailsUrl;
  const detailsUrl = normalizeSafeHttpUrl(rawDetailsUrl);
  const actionsRef = extractSameRepoActionsRef(entry, location);
  return {
    name,
    status: classification.status,
    ...(classification.conclusion
      ? { conclusion: classification.conclusion }
      : {}),
    ...(workflowName ? { workflowName } : {}),
    ...(detailsUrl ? { detailsUrl } : {}),
    ...(actionsRef ? { runId: actionsRef.runId, jobId: actionsRef.jobId } : {}),
    isRerunnableActionsRun: actionsRef !== undefined,
  };
}

function buildChecksDetail(
  rawContexts: unknown,
  location: DecisionPrLocation,
): GitHubPullRequestChecksDetail {
  const contexts = isRecord(rawContexts) ? rawContexts : undefined;
  const rawNodes = Array.isArray(contexts?.['nodes'])
    ? (contexts!['nodes'] as unknown[])
    : [];
  const entries: DecisionRollupEntry[] = [];
  for (const node of rawNodes) {
    const entry = normalizeRollupNode(node);
    if (entry) entries.push(entry);
  }
  const selected = latestDecisionRollupEntries(entries);
  const hasNextPage =
    isRecord(contexts?.['pageInfo']) &&
    contexts!['pageInfo']['hasNextPage'] === true;

  let passingCount = 0;
  let failingCount = 0;
  let pendingCount = 0;
  let skippedCount = 0;
  let namedTruncated = false;
  const items: GitHubPullRequestCheckItem[] = [];
  for (const entry of selected) {
    const classification = classifySelectedEntry(entry);
    switch (classification.status) {
      case 'failing':
        failingCount += 1;
        break;
      case 'pending':
        pendingCount += 1;
        break;
      case 'skipped':
        skippedCount += 1;
        break;
      case 'passing':
        passingCount += 1;
        break;
      default:
        break;
    }
    const item = buildCheckItem(entry, classification, location);
    if (item === undefined) continue;
    if (items.length < DECISION_CHECKS_MAX) {
      items.push(item);
    } else {
      namedTruncated = true;
    }
  }
  const overall = aggregateDecisionChecks(selected);
  const truncated = hasNextPage || namedTruncated;
  return {
    items,
    overall,
    passingCount,
    failingCount,
    pendingCount,
    skippedCount,
    totalCount: selected.length,
    ...(truncated ? { truncated: true } : {}),
  };
}

function parseLabels(raw: unknown): GitHubPullRequestLabel[] {
  if (!isRecord(raw) || !Array.isArray(raw['nodes'])) return [];
  const labels: GitHubPullRequestLabel[] = [];
  for (const node of raw['nodes'] as unknown[]) {
    if (labels.length >= DECISION_LABELS_MAX) break;
    if (!isRecord(node)) continue;
    const rawName = node['name'];
    if (typeof rawName !== 'string') continue;
    const name = sanitizeBoundedText(rawName, DECISION_LABEL_NAME_MAX);
    if (name.length === 0) continue;
    const rawColor = node['color'];
    const color =
      typeof rawColor === 'string' &&
      rawColor.trim().length > 0 &&
      !hasControlChar(rawColor)
        ? sanitizeBoundedText(rawColor, DECISION_LABEL_COLOR_MAX)
        : '';
    labels.push({ name, ...(color ? { color } : {}) });
  }
  return labels;
}

function parseAutoMergeRequest(
  raw: unknown,
): GitHubPullRequestAutoMergeRequest | null {
  if (!isRecord(raw)) return null;
  const enabledAt = normalizeIsoTimestamp(raw['enabledAt']);
  const mergeMethod = parseGraphqlMergeMethod(raw['mergeMethod']);
  const enabledByRecord = isRecord(raw['enabledBy'])
    ? raw['enabledBy']
    : undefined;
  const enabledBy = normalizeLogin(enabledByRecord?.['login']);
  return {
    ...(enabledAt ? { enabledAt } : {}),
    ...(mergeMethod ? { mergeMethod } : {}),
    ...(enabledBy ? { enabledBy } : {}),
  };
}

function parseApprovalsAndBlockingReviews(raw: unknown): {
  approvedBy: string[];
  approvedByTotal: number;
  approvedByTruncated?: boolean;
  blockingReviews: GitHubPullRequestBlockingReview[];
  blockingReviewsTruncated?: boolean;
} {
  if (!isRecord(raw) || !Array.isArray(raw['nodes'])) {
    return { approvedBy: [], approvedByTotal: 0, blockingReviews: [] };
  }
  const hasPreviousPage =
    isRecord(raw['pageInfo']) && raw['pageInfo']['hasPreviousPage'] === true;
  const approvedByKey = new Map<
    string,
    { login: string; submittedAtMs: number }
  >();
  const blockingByIdentity = new Map<
    string,
    {
      review: GitHubPullRequestBlockingReview;
      submittedAtMs: number;
    }
  >();

  for (const item of raw['nodes'] as unknown[]) {
    if (!isRecord(item)) continue;
    const state = item['state'];
    const authorRecord = isRecord(item['author']) ? item['author'] : undefined;
    const rawLogin = authorRecord?.['login'];
    const login =
      typeof rawLogin === 'string' && !hasControlChar(rawLogin)
        ? sanitizeBoundedText(rawLogin, DECISION_LOGIN_MAX)
        : '';
    const submittedAt = normalizeIsoTimestamp(item['submittedAt']);
    const submittedAtMs =
      submittedAt !== undefined
        ? Date.parse(submittedAt)
        : Number.NEGATIVE_INFINITY;

    if (state === 'APPROVED') {
      if (login.length === 0) continue;
      const loginKey = login.toLowerCase();
      const existing = approvedByKey.get(loginKey);
      if (!existing || submittedAtMs >= existing.submittedAtMs) {
        approvedByKey.set(loginKey, { login, submittedAtMs });
      }
      continue;
    }
    if (state !== 'CHANGES_REQUESTED') continue;
    const id = normalizeReviewDatabaseId(item['fullDatabaseId']);
    if (!id || submittedAt === undefined) continue;
    const author = login.length > 0 ? login : 'ghost';
    const commitRecord = isRecord(item['commit']) ? item['commit'] : undefined;
    const rawCommitSha = commitRecord?.['oid'];
    const commitSha =
      typeof rawCommitSha === 'string' &&
      isValidGitHubHeadSha(rawCommitSha.trim())
        ? rawCommitSha.trim()
        : undefined;
    const rawBody = typeof item['body'] === 'string' ? item['body'] : '';
    const bodyExcerpt = sanitizeBoundedText(
      rawBody.replace(/\s+/g, ' '),
      DECISION_REVIEW_EXCERPT_MAX,
    );
    const review: GitHubPullRequestBlockingReview = {
      id,
      author,
      submittedAt,
      ...(commitSha ? { commitSha } : {}),
      ...(bodyExcerpt ? { bodyExcerpt } : {}),
    };
    const authorKey = author.toLowerCase();
    const existing = blockingByIdentity.get(authorKey);
    if (
      !existing ||
      submittedAtMs > existing.submittedAtMs ||
      (submittedAtMs === existing.submittedAtMs &&
        id.localeCompare(existing.review.id) > 0)
    ) {
      blockingByIdentity.set(authorKey, {
        review,
        submittedAtMs,
      });
    }
  }

  const approvedBy = [...approvedByKey.entries()]
    .sort(([leftKey, left], [rightKey, right]) => {
      if (left.submittedAtMs !== right.submittedAtMs) {
        return right.submittedAtMs > left.submittedAtMs ? 1 : -1;
      }
      return leftKey.localeCompare(rightKey);
    })
    .slice(0, DECISION_APPROVED_BY_MAX)
    .map(([, entry]) => entry.login);
  const approvedByTotal = approvedByKey.size;

  const blockingReviews = [...blockingByIdentity.values()]
    .sort((left, right) => {
      if (left.submittedAtMs !== right.submittedAtMs) {
        return right.submittedAtMs > left.submittedAtMs ? 1 : -1;
      }
      return left.review.id.localeCompare(right.review.id);
    })
    .map((entry) => entry.review);

  return {
    approvedBy,
    approvedByTotal,
    ...(hasPreviousPage
      ? { approvedByTruncated: true, blockingReviewsTruncated: true }
      : {}),
    blockingReviews,
  };
}

function parseReviewThreads(raw: unknown): {
  unresolvedReviewThreads: number;
  unresolvedReviewThreadsTruncated?: boolean;
} {
  if (!isRecord(raw) || !Array.isArray(raw['nodes'])) {
    return { unresolvedReviewThreads: 0 };
  }
  let count = 0;
  for (const thread of raw['nodes'] as unknown[]) {
    if (!isRecord(thread)) continue;
    if (thread['isResolved'] !== false) continue;
    const comments = isRecord(thread['comments'])
      ? thread['comments']
      : undefined;
    const firstComment =
      comments && Array.isArray(comments['nodes'])
        ? (comments['nodes'] as unknown[])[0]
        : undefined;
    if (isRecord(firstComment)) {
      const review = isRecord(firstComment['pullRequestReview'])
        ? firstComment['pullRequestReview']
        : undefined;
      if (review?.['state'] === 'PENDING') continue;
    }
    count += 1;
  }
  const hasPreviousPage =
    isRecord(raw['pageInfo']) && raw['pageInfo']['hasPreviousPage'] === true;
  return {
    unresolvedReviewThreads: count,
    ...(hasPreviousPage ? { unresolvedReviewThreadsTruncated: true } : {}),
  };
}

function parseBodyExcerpt(raw: unknown): {
  bodyExcerpt?: string;
  bodyTruncated?: boolean;
} {
  if (typeof raw !== 'string') return {};
  const normalized = raw.replace(/\s+/g, ' ').trim();
  if (normalized.length === 0) return {};
  const probe = sanitizeBoundedText(normalized, DECISION_BODY_MAX + 2);
  if (probe.length === 0) return {};
  const truncated = probe.length > DECISION_BODY_MAX;
  const bodyExcerpt = truncated
    ? sanitizeBoundedText(normalized, DECISION_BODY_MAX)
    : probe;
  if (bodyExcerpt.length === 0) return {};
  return { bodyExcerpt, ...(truncated ? { bodyTruncated: true } : {}) };
}

function normalizeCommentId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 256 || hasControlChar(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function collectDecisionComments(
  pullRequest: Record<string, unknown>,
): CollectedDecisionComment[] {
  const byId = new Map<string, CollectedDecisionComment>();
  for (const field of ['comments', 'middleComments', 'earlyComments']) {
    const connection = isRecord(pullRequest[field])
      ? pullRequest[field]
      : undefined;
    if (!connection || !Array.isArray(connection['nodes'])) continue;
    for (const node of connection['nodes'] as unknown[]) {
      if (!isRecord(node)) continue;
      const id = normalizeCommentId(node['id']);
      const createdAt = normalizeIsoTimestamp(node['createdAt']);
      if (!id || !createdAt || byId.has(id)) continue;
      const authorRecord = isRecord(node['author'])
        ? node['author']
        : undefined;
      const authorLogin = normalizeLogin(authorRecord?.['login']);
      const updatedAt = normalizeIsoTimestamp(node['updatedAt']);
      const url = normalizeSafeHttpUrl(node['url']);
      const body = typeof node['body'] === 'string' ? node['body'] : '';
      byId.set(id, {
        id,
        author: authorLogin ?? 'ghost',
        ...(authorLogin ? { authorObject: { login: authorLogin } } : {}),
        createdAt,
        ...(updatedAt ? { updatedAt } : {}),
        body,
        ...(url ? { url } : {}),
        createdAtMs: Date.parse(createdAt),
      });
    }
  }
  return Array.from(byId.values()).sort((left, right) => {
    if (left.createdAtMs !== right.createdAtMs) {
      return left.createdAtMs - right.createdAtMs;
    }
    return left.id.localeCompare(right.id);
  });
}

function parseRecentComments(
  pullRequest: Record<string, unknown>,
  comments: readonly CollectedDecisionComment[],
): GitHubPullRequestRecentComment[] {
  interface Candidate {
    comment: GitHubPullRequestRecentComment;
    createdAtMs: number;
  }
  const candidates: Candidate[] = [];

  for (const entry of comments) {
    const bodyExcerpt = sanitizeBoundedText(
      entry.body.replace(/\s+/g, ' '),
      DECISION_COMMENT_EXCERPT_MAX,
    );
    candidates.push({
      comment: {
        id: entry.id,
        kind: 'issue_comment',
        author: entry.author,
        createdAt: entry.createdAt,
        ...(entry.updatedAt ? { updatedAt: entry.updatedAt } : {}),
        bodyExcerpt,
        ...(entry.url ? { url: entry.url } : {}),
      },
      createdAtMs: entry.createdAtMs,
    });
  }

  const reviews = isRecord(pullRequest['reviews'])
    ? pullRequest['reviews']
    : undefined;
  if (reviews && Array.isArray(reviews['nodes'])) {
    for (const node of reviews['nodes'] as unknown[]) {
      if (!isRecord(node)) continue;
      const rawState = node['state'];
      if (
        typeof rawState === 'string' &&
        rawState.toUpperCase() === 'PENDING'
      ) {
        continue;
      }
      const id =
        normalizeCommentId(node['id']) ??
        normalizeReviewDatabaseId(node['fullDatabaseId']);
      const createdAt =
        normalizeIsoTimestamp(node['createdAt']) ??
        normalizeIsoTimestamp(node['submittedAt']);
      if (!id || !createdAt) continue;
      const authorRecord = isRecord(node['author'])
        ? node['author']
        : undefined;
      const author = normalizeLogin(authorRecord?.['login']) ?? 'ghost';
      const updatedAt = normalizeIsoTimestamp(node['updatedAt']);
      const url = normalizeSafeHttpUrl(node['url']);
      const state =
        typeof rawState === 'string'
          ? sanitizeBoundedText(rawState, 40).toUpperCase()
          : '';
      const rawBody = typeof node['body'] === 'string' ? node['body'] : '';
      const bodyExcerpt = sanitizeBoundedText(
        rawBody.replace(/\s+/g, ' '),
        DECISION_COMMENT_EXCERPT_MAX,
      );
      candidates.push({
        comment: {
          id,
          kind: 'review',
          author,
          createdAt,
          ...(updatedAt ? { updatedAt } : {}),
          ...(state ? { state } : {}),
          bodyExcerpt,
          ...(url ? { url } : {}),
        },
        createdAtMs: Date.parse(createdAt),
      });
    }
  }

  candidates.sort((left, right) => {
    if (left.createdAtMs !== right.createdAtMs) {
      return right.createdAtMs > left.createdAtMs ? 1 : -1;
    }
    return left.comment.id.localeCompare(right.comment.id);
  });
  return candidates
    .slice(0, DECISION_RECENT_COMMENTS_MAX)
    .map((candidate) => candidate.comment);
}

function extractGraphqlErrors(
  parsed: unknown,
): { message: string; isNotFound: boolean } | undefined {
  if (!isRecord(parsed)) return undefined;
  const errors = parsed['errors'];
  if (!Array.isArray(errors) || errors.length === 0) return undefined;
  let isNotFound = false;
  const messages: string[] = [];
  for (const entry of errors) {
    if (!isRecord(entry)) continue;
    if (entry['type'] === 'NOT_FOUND') isNotFound = true;
    const message = entry['message'];
    if (typeof message === 'string' && message.trim().length > 0) {
      messages.push(message.trim());
    }
  }
  return {
    message:
      messages.length > 0 ? messages.join('; ') : 'GitHub GraphQL error.',
    isNotFound,
  };
}

function classifyDecisionGraphqlError(gqlErr: {
  message: string;
  isNotFound: boolean;
}): {
  kind: 'error';
  reason: GitHubPrActionFailureReason;
  message: string;
} {
  const message =
    sanitizeBoundedText(gqlErr.message, DECISION_GRAPHQL_MESSAGE_MAX) ||
    'GitHub GraphQL error.';
  if (isGitHubRateLimitMessage(gqlErr.message)) {
    return { kind: 'error', reason: 'rate_limited', message };
  }
  if (/forbidden|resource not accessible|insufficient/i.test(gqlErr.message)) {
    return { kind: 'error', reason: 'forbidden', message };
  }
  if (
    gqlErr.isNotFound ||
    /could not resolve|not found/i.test(gqlErr.message)
  ) {
    return { kind: 'error', reason: 'not_found', message };
  }
  return { kind: 'error', reason: 'failed', message };
}

/**
 * Parse a GraphQL decision payload. Pure so tests can cover payload edge cases
 * without spawning gh.
 */
export function parseGitHubPullRequestDecisionGraphQl(
  rawJson: string,
  prUrl: string,
): FetchGitHubPullRequestDecisionResult {
  const target = parseGitHubPullRequestTarget(prUrl);
  const canonicalUrl = target ? pullRequestViewUrl(prUrl) : undefined;
  const location = canonicalUrl ? buildPrLocation(canonicalUrl) : undefined;
  if (!target || !canonicalUrl || !location) {
    return {
      kind: 'error',
      reason: 'invalid_url',
      message: 'Pull request URL is not a supported GitHub pull request URL.',
    };
  }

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
  if (gqlError) return classifyDecisionGraphqlError(gqlError);

  const data = isRecord(parsed['data']) ? parsed['data'] : undefined;
  if (!data) {
    return {
      kind: 'error',
      reason: 'not_found',
      message: 'Pull request was not found on GitHub.',
    };
  }
  const repository = isRecord(data['repository'])
    ? data['repository']
    : undefined;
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

  const isDraft = pullRequest['isDraft'] === true;
  const state = parseDecisionState(pullRequest['state'], isDraft);
  if (!state) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned an unrecognized pull request state.',
    };
  }

  const viewer = isRecord(data['viewer']) ? data['viewer'] : undefined;
  const viewerLogin = normalizeLogin(viewer?.['login']);
  const viewerPermission = mapViewerPermission(repository['viewerPermission']);
  const viewerCanMergeAsAdmin =
    typeof pullRequest['viewerCanMergeAsAdmin'] === 'boolean'
      ? pullRequest['viewerCanMergeAsAdmin']
      : undefined;

  const commits = isRecord(pullRequest['commits'])
    ? pullRequest['commits']
    : undefined;
  const firstCommitNode =
    commits && Array.isArray(commits['nodes'])
      ? (commits['nodes'] as unknown[])[0]
      : undefined;
  const firstCommit =
    isRecord(firstCommitNode) && isRecord(firstCommitNode['commit'])
      ? firstCommitNode['commit']
      : undefined;
  const rawHeadSha =
    (typeof firstCommit?.['oid'] === 'string'
      ? firstCommit['oid']
      : undefined) ??
    (typeof pullRequest['headRefOid'] === 'string'
      ? pullRequest['headRefOid']
      : undefined);
  const headSha =
    typeof rawHeadSha === 'string' &&
    isValidGitHubFullHeadSha(rawHeadSha.trim())
      ? rawHeadSha.trim().toLowerCase()
      : undefined;

  const rollup = isRecord(firstCommit)
    ? firstCommit['statusCheckRollup']
    : undefined;
  const rawContexts = isRecord(rollup) ? rollup['contexts'] : undefined;

  const resolvedNumber = resolveDecisionPullRequestNumber(
    positiveSafeInteger(pullRequest['number']),
    target.number,
  );
  if (resolvedNumber.kind === 'error') return resolvedNumber;
  const number = resolvedNumber.number;
  const effectiveCanonicalUrl = resolveCanonicalPullRequestUrl(
    canonicalUrl,
    target.host,
    typeof pullRequest['url'] === 'string' ? pullRequest['url'] : undefined,
    target.number,
  );
  const effectiveLocation = buildPrLocation(effectiveCanonicalUrl) ?? location;
  const checks = buildChecksDetail(rawContexts, effectiveLocation);
  const rawTitle =
    typeof pullRequest['title'] === 'string' ? pullRequest['title'] : '';
  const title = sanitizeBoundedText(rawTitle, DECISION_TITLE_MAX);
  const authorRecord = isRecord(pullRequest['author'])
    ? pullRequest['author']
    : undefined;
  const author = normalizeLogin(authorRecord?.['login']) ?? 'ghost';
  const headRefName = normalizeRefName(pullRequest['headRefName']);
  const baseRefName = normalizeRefName(pullRequest['baseRefName']);
  const defaultBranch = normalizeRefName(
    isRecord(repository['defaultBranchRef'])
      ? repository['defaultBranchRef']['name']
      : undefined,
  );
  const isCrossRepository =
    typeof pullRequest['isCrossRepository'] === 'boolean'
      ? pullRequest['isCrossRepository']
      : undefined;
  const additions = nonNegativeSafeInteger(pullRequest['additions']);
  const deletions = nonNegativeSafeInteger(pullRequest['deletions']);
  const changedFiles = nonNegativeSafeInteger(pullRequest['changedFiles']);
  const createdAt = normalizeIsoTimestamp(pullRequest['createdAt']);
  const updatedAt = normalizeIsoTimestamp(pullRequest['updatedAt']);
  const labels = parseLabels(pullRequest['labels']);
  const mergeable = parseMergeable(pullRequest['mergeable']);
  const mergeStateStatus = parseMergeStateStatus(
    pullRequest['mergeStateStatus'],
  );
  const allowedMergeMethods: GitHubPullRequestMergeMethod[] = [];
  if (repository['squashMergeAllowed'] === true) {
    allowedMergeMethods.push('squash');
  }
  if (repository['mergeCommitAllowed'] === true) {
    allowedMergeMethods.push('merge');
  }
  if (repository['rebaseMergeAllowed'] === true) {
    allowedMergeMethods.push('rebase');
  }
  const autoMergeAllowed = repository['autoMergeAllowed'] === true;
  const autoMergeRequest = parseAutoMergeRequest(
    pullRequest['autoMergeRequest'],
  );
  const reviewDecision = mapReviewDecision(pullRequest['reviewDecision']);
  const {
    approvedBy,
    approvedByTotal,
    approvedByTruncated,
    blockingReviews,
    blockingReviewsTruncated,
  } = parseApprovalsAndBlockingReviews(pullRequest['latestOpinionatedReviews']);
  const { unresolvedReviewThreads, unresolvedReviewThreadsTruncated } =
    parseReviewThreads(pullRequest['reviewThreads']);
  const { bodyExcerpt, bodyTruncated } = parseBodyExcerpt(pullRequest['body']);
  const collectedComments = collectDecisionComments(pullRequest);
  const verification = parseDecisionVerification(collectedComments, headSha);
  const recentComments = parseRecentComments(pullRequest, collectedComments);

  return {
    kind: 'ok',
    decision: {
      viewerPermission,
      ...(viewerLogin ? { viewerLogin } : {}),
      ...(viewerCanMergeAsAdmin !== undefined ? { viewerCanMergeAsAdmin } : {}),
      number,
      url: effectiveCanonicalUrl,
      title,
      state,
      isDraft,
      author,
      ...(headSha ? { headSha } : {}),
      ...(headRefName ? { headRefName } : {}),
      ...(baseRefName ? { baseRefName } : {}),
      ...(defaultBranch ? { defaultBranch } : {}),
      ...(isCrossRepository !== undefined ? { isCrossRepository } : {}),
      ...(additions !== undefined ? { additions } : {}),
      ...(deletions !== undefined ? { deletions } : {}),
      ...(changedFiles !== undefined ? { changedFiles } : {}),
      ...(createdAt ? { createdAt } : {}),
      ...(updatedAt ? { updatedAt } : {}),
      labels,
      ...(mergeable ? { mergeable } : {}),
      ...(mergeStateStatus ? { mergeStateStatus } : {}),
      allowedMergeMethods,
      autoMergeAllowed,
      autoMergeRequest,
      checks,
      reviewDecision,
      approvedBy,
      approvedByTotal,
      ...(approvedByTruncated ? { approvedByTruncated: true } : {}),
      blockingReviews,
      ...(blockingReviewsTruncated ? { blockingReviewsTruncated: true } : {}),
      unresolvedReviewThreads,
      ...(unresolvedReviewThreadsTruncated
        ? { unresolvedReviewThreadsTruncated: true }
        : {}),
      ...(bodyExcerpt ? { bodyExcerpt } : {}),
      ...(bodyTruncated ? { bodyTruncated: true } : {}),
      ...(verification ? { verification } : {}),
      recentComments,
    },
  };
}

async function loadGitHubPullRequestDecision(
  prUrl: string,
  cwd: string,
  options?: {
    env?: Readonly<Record<string, string | undefined>>;
    signal?: AbortSignal;
    onRepositoryIsFork?: (isFork: boolean) => void;
  },
): Promise<FetchGitHubPullRequestDecisionResult> {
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
  const args = [
    'api',
    ...hostArgs,
    'graphql',
    '-f',
    `query=${DECISION_GRAPHQL_QUERY}`,
    '-f',
    `owner=${target.owner}`,
    '-f',
    `repo=${target.repo}`,
    '-F',
    `number=${target.number}`,
  ];
  const raw = await runGhRaw(
    args,
    cwd,
    childEnv,
    GH_BLOCKING_REVIEWS_TIMEOUT_MS,
    options?.signal,
  );
  const binaryField = fallbackBinaryField(ghEnv(childEnv), cwd);
  if (raw.error) {
    if (raw.stdout.trim().length > 0) {
      try {
        const parsed = JSON.parse(raw.stdout) as unknown;
        const gqlError = extractGraphqlErrors(parsed);
        if (gqlError) {
          return {
            ...classifyDecisionGraphqlError(gqlError),
            ...binaryField,
          };
        }
      } catch {
        // Fall through to standard failure classification.
      }
    }
    return classifyGhFailure(
      Object.assign(raw.error, { stderr: raw.stderr }),
      'gh api graphql',
      GH_BLOCKING_REVIEWS_TIMEOUT_MS,
      options?.env,
      cwd,
    );
  }
  options?.onRepositoryIsFork?.(extractRepositoryIsFork(raw.stdout));
  const expandedComments = await expandDecisionCommentWindow(
    raw.stdout,
    target.number,
    (query, extraVars) =>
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
          ...(extraVars ?? []).flatMap(([key, value]) => [
            '-f',
            `${key}=${value}`,
          ]),
        ],
        cwd,
        childEnv,
        GH_BLOCKING_REVIEWS_TIMEOUT_MS,
        options?.signal,
      ),
    options?.signal,
  );
  const parsed = parseGitHubPullRequestDecisionGraphQl(
    expandedComments.stdout,
    canonicalUrl,
  );
  if (parsed.kind === 'error' && parsed.reason !== 'invalid_url') {
    return { ...parsed, ...binaryField };
  }
  if (parsed.kind === 'ok') {
    if (expandedComments.truncated) {
      parsed.decision.verificationWindowTruncated = true;
    }
    const firstPage = extractContextsPage(raw.stdout);
    const location = buildPrLocation(parsed.decision.url);
    if (firstPage?.hasNextPage && firstPage.endCursor && location) {
      const allNodes = [...firstPage.nodes];
      let cursor = firstPage.endCursor;
      let hasNextPage = true;
      for (
        let page = 2;
        page <= DECISION_CONTEXTS_PAGE_MAX && hasNextPage;
        page += 1
      ) {
        if (options?.signal?.aborted) break;
        const extra = await runGhRaw(
          [
            'api',
            ...hostArgs,
            'graphql',
            '-f',
            `query=${DECISION_CONTEXTS_PAGE_QUERY}`,
            '-f',
            `owner=${target.owner}`,
            '-f',
            `repo=${target.repo}`,
            '-F',
            `number=${target.number}`,
            '-f',
            `after=${cursor}`,
          ],
          cwd,
          childEnv,
          GH_BLOCKING_REVIEWS_TIMEOUT_MS,
          options?.signal,
        );
        if (extra.error || extra.stdout.trim().length === 0) break;
        const pageData = extractContextsPage(extra.stdout);
        if (!pageData) break;
        if (firstPage.oid && pageData.oid && pageData.oid !== firstPage.oid) {
          break;
        }
        allNodes.push(...pageData.nodes);
        hasNextPage = pageData.hasNextPage;
        if (!pageData.endCursor) break;
        cursor = pageData.endCursor;
      }
      if (allNodes.length > firstPage.nodes.length) {
        parsed.decision.checks = buildChecksDetail(
          {
            nodes: allNodes,
            pageInfo: { hasNextPage },
          },
          location,
        );
      }
    }
  }
  return parsed;
}

/**
 * Fetch the full PR decision read model in one bounded GraphQL request.
 */
export async function fetchGitHubPullRequestDecision(
  prUrl: string,
  cwd: string,
  options?: {
    env?: Readonly<Record<string, string | undefined>>;
    signal?: AbortSignal;
  },
): Promise<FetchGitHubPullRequestDecisionResult> {
  return loadGitHubPullRequestDecision(prUrl, cwd, options);
}

/**
 * Resolve a PR number (optionally in an explicit repository) and load the
 * decision read model via direct GraphQL when the canonical repo is known,
 * falling back to `gh pr view` on ambiguity or `not_found`.
 */
export async function fetchWorkspaceGitHubPullRequestDecision(
  cwd: string,
  prNumber: number,
  options?: {
    repo?: string;
    env?: Readonly<Record<string, string | undefined>>;
    signal?: AbortSignal;
    isResolvedHostAllowed?: (host: string) => boolean | Promise<boolean>;
  },
): Promise<FetchGitHubPullRequestDecisionResult> {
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
  const gitRoot = findGitRoot(cwd) ?? (repoArg !== undefined ? cwd : undefined);
  if (gitRoot === undefined) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'The workspace is not a git repository.',
    };
  }
  const checkHostAllowed = async (
    host: string,
  ): Promise<FetchGitHubPullRequestDecisionResult | undefined> =>
    options?.isResolvedHostAllowed &&
    !(await options.isResolvedHostAllowed(host))
      ? {
          kind: 'error',
          reason: 'invalid_input',
          message: 'pull request host is not configured for this workspace',
        }
      : undefined;
  const loadOptions = {
    ...(options?.env !== undefined ? { env: options.env } : {}),
    ...(options?.signal !== undefined ? { signal: options.signal } : {}),
  };

  const directTarget = await resolveDirectDecisionTarget(
    gitRoot,
    prNumber,
    repoArg,
    options?.env,
    options?.isResolvedHostAllowed !== undefined,
  );
  if (directTarget !== undefined) {
    const disallowed = await checkHostAllowed(directTarget.host);
    if (disallowed !== undefined) return disallowed;
    let isFork = false;
    const directResult = await loadGitHubPullRequestDecision(
      directTarget.url,
      cwd,
      {
        ...loadOptions,
        onRepositoryIsFork: (value) => {
          isFork = value;
        },
      },
    );
    if (directResult.kind === 'ok') {
      if (directTarget.authoritative || !isFork) return directResult;
    } else if (
      options?.signal?.aborted ||
      directResult.reason !== 'not_found'
    ) {
      return directResult;
    }
  }

  const args = ['pr', 'view', String(prNumber), '--json', 'url'];
  if (repoArg !== undefined) args.push('--repo', repoArg);
  const raw = await runGhRaw(
    args,
    gitRoot,
    options?.env,
    GH_BLOCKING_REVIEWS_TIMEOUT_MS,
    options?.signal,
  );
  if (raw.error) {
    return classifyGhFailure(
      Object.assign(raw.error, { stderr: raw.stderr }),
      'gh pr view',
      GH_BLOCKING_REVIEWS_TIMEOUT_MS,
      options?.env,
      gitRoot,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.stdout);
  } catch {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned an unreadable pull request reference.',
      ...fallbackBinaryField(ghEnv(options?.env), gitRoot),
    };
  }
  const url = isRecord(parsed) ? parsed['url'] : undefined;
  const canonicalUrl =
    typeof url === 'string' ? pullRequestViewUrl(url) : undefined;
  const target =
    typeof url === 'string' ? parseGitHubPullRequestTarget(url) : undefined;
  if (!canonicalUrl || !target) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned an unreadable pull request reference.',
      ...fallbackBinaryField(ghEnv(options?.env), gitRoot),
    };
  }
  if (target.number !== prNumber) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub resolved a different pull request number.',
    };
  }
  const disallowed = await checkHostAllowed(target.host);
  if (disallowed !== undefined) return disallowed;
  return fetchGitHubPullRequestDecision(canonicalUrl, cwd, loadOptions);
}
