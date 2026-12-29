/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import path from 'node:path';
import { isPrCiFailure } from '@qwen-code/channel-github/pr-ci-failure';
import {
  canonicalGhRepoHost,
  fetchGitHubActionsJobFailure,
  fetchGitHubPullRequestCommentActivitiesBatch,
  fetchGitHubPullRequestCommentActivity,
  fetchGitHubPullRequestView,
  fetchGitHubPullRequestViewsBatch,
  GITHUB_PR_COMMENT_ACTIVITY_BATCH_SIZE,
  GITHUB_PR_VIEW_BATCH_SIZE,
  GITHUB_PR_WATCH_FINGERPRINT_BATCH_SIZE,
  isGitHubRateLimitMessage,
  mergeWorkflowRunSupplements,
  pullRequestViewUrl,
  sanitizeBoundedText,
  type FetchGitHubPullRequestCommentActivityResult,
  type FetchGitHubPullRequestViewResult,
  type FetchGitHubPullRequestWatchFingerprintResult,
  type fetchGitHubPullRequestWatchFingerprintsBatch,
  type fetchGitHubWorkflowRunSupplements,
  type GitHubPullRequestCheckEntry,
  type GitHubPullRequestMergeQueueRemoval,
  type GitHubPullRequestView,
  type GitHubPullRequestWatchFingerprint,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import {
  SESSION_PR_ACTIVITY_APPROVED_BY_LIMIT,
  SESSION_PR_ACTIVITY_APPROVER_LOGIN_MAX_LENGTH,
  SESSION_PR_ACTIVITY_CHANGES_REQUESTED_BY_LIMIT,
  SESSION_PR_ACTIVITY_FAILING_CHECKS_LIMIT,
  SESSION_PR_ACTIVITY_FAILING_CHECK_NAME_MAX_LENGTH,
  SESSION_PR_ACTIVITY_UNRESOLVED_THREAD_AUTHORS_LIMIT,
  type SessionPrCommentActivity,
  type SessionPrMergeStateStatus,
  type SessionPrReviewDecision,
  type SessionPrUnresolvedReviewThreadAuthor,
  type SessionPrVerification,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import type { SessionPrBindingSummary } from '../routes/session-pr-bindings.js';
import { scanWorkspaceBindings } from '../routes/session-pr-bindings.js';
import { lifecyclePrKey } from '../routes/pr-link-lifecycle.js';
import { derivePrAttention } from '../inbox/pr-attention.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import type { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import {
  claimPrWatchOwnership,
  deletePrWatchStateFile,
  listPrWatchStateFiles,
  PR_WATCH_CI_FIRED_CAP,
  PR_WATCH_PENDING_CAP,
  isPrWatchTransitionSuppressed,
  prWatchFileKey,
  prWatchStateFileStem,
  prWatchFilePath,
  readPrWatchState,
  writePrWatchState,
  PR_TRANSITION_TYPES,
  type PrTransitionType,
  type PrWatchIdentity,
  type PrWatchPendingEntry,
  type PrWatchState,
  type PrWatchStoredFingerprint,
} from './pr-watch-store.js';
import {
  PR_WATCH_NO_CHECKS_MS,
  createPrWatchEvalState,
  evaluatePrWatch,
  evaluatePrWatchVerification,
  type PrWatchCheckEntry,
  type PrWatchEvalState,
  type PrWatchEvalVerification,
} from './pr-watch-evaluator.js';
import type { BoundPromptLanguage } from '@qwen-code/channel-base';
import {
  classifyCiChecks,
  hasObservedZeroToPositiveThreadTransition,
  resolveObservedUnresolvedThreadCount,
  type ObservedUnresolvedThreads,
  type ThreadFreshnessOptions,
} from './pr-watch-signal-filter.js';
import type {
  AutofixWatchLookupCache,
  PrWatchSelfCommentContext,
} from './pr-watch-autofix-mutex.js';
import {
  appendDeduplicatedPendingEntries,
  applyReviewAndCommentTransitions,
  detectReviewAndCommentTransitions,
} from './pr-watch-review-transitions.js';
import { pullRequestKey } from './session-pr-url.js';

export {
  hasObservedZeroToPositiveThreadTransition,
  resolveObservedUnresolvedThreadCount,
  type ObservedUnresolvedThreads,
};

export interface PrWatchCommentSignalSummary {
  unresolvedThreads: ObservedUnresolvedThreads;
  zeroToPositiveTransition: boolean;
  latestComment?: SessionPrCommentActivity;
  commentsObservedAt?: string;
}

export function summarizePrWatchCommentSignal(
  previous: PrWatchState | undefined,
  next: PrWatchState,
  options?: ThreadFreshnessOptions,
): PrWatchCommentSignalSummary {
  const unresolvedThreads = resolveObservedUnresolvedThreadCount(next, options);
  return {
    unresolvedThreads,
    zeroToPositiveTransition: hasObservedZeroToPositiveThreadTransition(
      previous,
      next,
      options,
    ),
    ...(next.latestComment !== undefined
      ? { latestComment: { ...next.latestComment } }
      : {}),
    ...(next.commentsObservedAt !== undefined
      ? { commentsObservedAt: next.commentsObservedAt }
      : {}),
  };
}

function resolveActionableFailingChecks(
  checks: PrWatchObservation['checks'] | undefined,
  failingChecks: readonly string[] | undefined,
  failingChecksTotal: number | undefined,
): { actionable: boolean; names: string[] } {
  if (checks !== 'failing') {
    return { actionable: false, names: [] };
  }
  if (!failingChecks || failingChecks.length === 0) {
    return { actionable: true, names: [] };
  }
  const classified = classifyCiChecks(failingChecks);
  if (
    classified.actionableFailing.length === 0 &&
    classified.noiseFailing.length === 0
  ) {
    return { actionable: true, names: [] };
  }
  const hasTruncatedOverflow =
    failingChecksTotal !== undefined &&
    failingChecksTotal > failingChecks.length;
  return {
    actionable: classified.actionableFailing.length > 0 || hasTruncatedOverflow,
    names: classified.actionableFailing,
  };
}

/**
 * A fresh observation of one PR, as `fetchGitHubPullRequestView` reports it.
 * `mergeable` absent means GitHub returned `UNKNOWN` (still computing); the
 * stored value is then preserved and no conflict transition fires.
 */
export interface PrWatchObservation {
  state: 'open' | 'merged' | 'closed';
  title?: string;
  headSha: string;
  /** Undefined means the view carried no branch ref; the stored one is kept. */
  headRefName?: string;
  baseRefName?: string;
  /** Undefined means no view field; false records a confirmed non-draft, null clears stale draft status. */
  isDraft?: boolean | null;
  checks: 'passing' | 'failing' | 'pending' | 'none';
  mergeable?: 'mergeable' | 'conflicting';
  mergeableObserved?: 'mergeable' | 'conflicting' | 'unknown';
  /** Undefined means no view field; null clears stale merge-gate status. */
  mergeStateStatus?: SessionPrMergeStateStatus | null;
  /** Undefined means no view field; null means GitHub returned no decision. */
  reviewDecision?: SessionPrReviewDecision | null;
  /** Undefined means the review query did not run or omitted approvers; [] clears stored approvers. */
  approvedBy?: string[];
  /** Distinct total approving reviewers when greater than the capped list. */
  approvedByTotal?: number;
  /** Undefined means the review query did not run or omitted changes-requested reviewers; [] clears stored reviewers. */
  changesRequestedBy?: string[];
  /** Distinct total changes-requested reviewers when greater than the capped list. */
  changesRequestedByTotal?: number;
  /** Undefined means the comment query did not run or failed; null means none. */
  latestComment?: SessionPrCommentActivity | null;
  recentComments?: readonly SessionPrCommentActivity[];
  selfLogins?: readonly string[];
  selfCommentIds?: ReadonlySet<string>;
  /** Undefined means the comment query did not run or failed; null means none. */
  verification?: SessionPrVerification | null;
  /** Undefined means the thread query did not run or failed; 0 clears the count. */
  unresolvedReviewThreads?: number;
  /** True whenever earlier threads were outside the query window, making the count a lower bound. */
  unresolvedReviewThreadsTruncated?: boolean;
  /** Unresolved inline review threads grouped by initiating author (count descending, then login). */
  unresolvedReviewThreadAuthors?: SessionPrUnresolvedReviewThreadAuthor[];
  /** Distinct total unresolved thread authors when greater than the capped list. */
  unresolvedReviewThreadAuthorsTotal?: number;
  /** Untrusted failing rollup names, in rollup order. */
  failingChecks?: string[];
  /** Total distinct failing entries when greater than the capped list. */
  failingChecksTotal?: number;
  pendingChecks?: string[];
  /** Total distinct pending entries when greater than the capped list. */
  pendingChecksTotal?: number;
  /** Rollup names awaiting maintainer approval (`ACTION_REQUIRED`). */
  awaitingApprovalChecks?: string[];
  /** Total distinct approval-gated entries when greater than the capped list. */
  awaitingApprovalChecksTotal?: number;
  /** Normalized per-check entries feeding the pure watch evaluator. */
  checkEntries?: readonly PrWatchCheckEntry[];
  /** Latest merge-queue removal event (`null` = queried and empty; `undefined` = not queried). */
  mergeQueueRemoval?: GitHubPullRequestMergeQueueRemoval | null;
  /** True when the host reliably reports checks (enables 15m `no_checks`). */
  checksAlwaysReport?: boolean;
  /**
   * True for a partial listing observation (state/head/check aggregate only).
   * The pure evaluator needs per-check detail and must not advance its state
   * from a partial sample.
   */
  partial?: boolean;
  /**
   * Verified single GitHub Actions failure identity (including real
   * `runAttempt`) for cross-source deduplication of a new `ci_failure` edge.
   */
  ciFailure?: PrWatchPendingEntry['ciFailure'];
}

/**
 * One PR's consecutive failed-view streak. `lastSeenAt` is the last tick that
 * observed a failure and lets the tick prune streaks whose PR left the watch
 * set; retention, not "absent this tick", because the rotation deliberately
 * skips PRs and workspaces. `nextRetryAt` suppresses further views until the
 * failure's backoff window expires (kept strictly below retention so active
 * failing PRs re-probe before aging out).
 */
export interface PrWatchViewFailureStreak {
  count: number;
  warned: boolean;
  lastSeenAt?: number;
  nextRetryAt?: number;
  /** Credential scope (rate-limit domain) the streak belongs to. */
  scope?: string;
  /** Independent per-credential-scope streaks so one token's success or failure
   * never clears or overwrites another credential scope's backoff. */
  byScope?: Record<
    string,
    {
      count: number;
      warned: boolean;
      lastSeenAt?: number;
      nextRetryAt?: number;
    }
  >;
}

const PR_WATCH_VIEW_FAILURE_RETENTION_MS = 24 * 60 * 60 * 1000;
/** Base backoff starting on the 2nd consecutive transient view failure (15m). */
export const PR_WATCH_TRANSIENT_BACKOFF_BASE_MS = 15 * 60 * 1000;
/** Upper bound for exponential transient and rate-limit backoff (2h). */
export const PR_WATCH_TRANSIENT_BACKOFF_MAX_MS = 2 * 60 * 60 * 1000;
/** Cooldown for structurally unreachable PRs (missing PR/repo or bad URL): 6h. */
export const PR_WATCH_TERMINAL_BACKOFF_MS = 6 * 60 * 60 * 1000;
/** Base backoff for GitHub rate-limit responses (15m). */
export const PR_WATCH_RATE_LIMIT_BACKOFF_MS = 15 * 60 * 1000;

type PrWatchViewFailureKind = 'terminal' | 'rate_limited' | 'transient';

const TERMINAL_VIEW_FAILURE_RE =
  /could not resolve to a (?:pullrequest|repository)\b|\bno pull requests found\b/i;

function classifyViewFailure(
  result: Exclude<FetchGitHubPullRequestViewResult, { kind: 'ok' }>,
): PrWatchViewFailureKind {
  if (result.kind !== 'failed') return 'transient';
  if (result.reason === 'not_a_pr_url') return 'terminal';
  if (result.reason === 'gh_failed') {
    if (TERMINAL_VIEW_FAILURE_RE.test(result.message)) return 'terminal';
    if (isGitHubRateLimitMessage(result.message)) return 'rate_limited';
  }
  return 'transient';
}

function computeViewBackoffMs(
  failureKind: PrWatchViewFailureKind,
  consecutiveFailures: number,
): number {
  if (failureKind === 'terminal') {
    return PR_WATCH_TERMINAL_BACKOFF_MS;
  }
  if (failureKind === 'rate_limited') {
    const shift = Math.min(Math.max(0, consecutiveFailures - 1), 10);
    return Math.min(
      PR_WATCH_RATE_LIMIT_BACKOFF_MS * 2 ** shift,
      PR_WATCH_TRANSIENT_BACKOFF_MAX_MS,
    );
  }
  if (consecutiveFailures < 2) return 0;
  const shift = Math.min(consecutiveFailures - 2, 10);
  return Math.min(
    PR_WATCH_TRANSIENT_BACKOFF_BASE_MS * 2 ** shift,
    PR_WATCH_TRANSIENT_BACKOFF_MAX_MS,
  );
}

function rateLimitScopeKey(
  host: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
): string {
  const normalizedHost = normalizeWatchHost(host);
  if (env === undefined) {
    return createHash('sha256')
      .update(`${normalizedHost}\0daemon`)
      .digest('hex');
  }
  const ghToken = env['GH_TOKEN'] || '';
  const githubToken = env['GITHUB_TOKEN'] || '';
  const gheToken = env['GH_ENTERPRISE_TOKEN'] || '';
  const configDir = env['GH_CONFIG_DIR'] || '';
  const xdgConfigHome = env['XDG_CONFIG_HOME'] || '';
  const home = env['HOME'] || '';
  return createHash('sha256')
    .update(
      `${normalizedHost}\0explicit\0${ghToken}\0${githubToken}\0${gheToken}\0${configDir}\0${xdgConfigHome}\0${home}`,
    )
    .digest('hex');
}

export interface DetectedPrTransition {
  type: PrTransitionType;
  key: string;
  summary: string;
  detectedAt: string;
  /** The new head, for `head_change` (or review transitions). */
  headSha?: string;
  /** Verified single-failure Actions identity, for `ci_failure` only. */
  ciFailure?: PrWatchPendingEntry['ciFailure'];
  /** Sanitized actor login for `%sender%` rendering (e.g. `new_comment`). */
  sender?: string;
  /** Stable comment node ID for comment-triggered transitions. */
  commentId?: string;
  /** ISO-8601 creation timestamp for comment-triggered transitions. */
  commentCreatedAt?: string;
}

export interface PrWatchDetection {
  /** The next watch state to persist (observation + ciFired + pending). */
  state: PrWatchState;
  /** Transitions detected by this observation, oldest first. */
  transitions: DetectedPrTransition[];
}

/**
 * The prompt route's `idempotencyKey` cap; must match
 * `PROMPT_IDEMPOTENCY_KEY_MAX_LENGTH` in routes/session-prompt-admission.ts.
 * Delivery admits the key suffixed with `:<group>` (master §3/§4), so the
 * base key reserves room for the longest suffix (`:untyped`); otherwise a
 * base key near the cap would exceed it once suffixed and be rejected.
 */
const TRANSITION_KEY_MAX_LENGTH = 200;
const MAX_ROLE_GROUP_SUFFIX_LENGTH = ':untyped'.length;
const FAILING_CHECKS_IN_SUMMARY = 5;

/**
 * The transition summaries, per language. Rendered at detection time and
 * persisted, so a pending summary keeps the language of its detection even
 * when the daemon's locale changes before it is delivered. The envelope around
 * it is composed at delivery and follows the new locale.
 *
 * Platform-derived values keep their bytes: the shas interpolate unchanged, and
 * check names keep the `, ` join in both languages, as the prompt-language
 * design pins. Only the prose around them is localized — including
 * `state_change`, whose `PR …` wrapper is authored prose, not the token.
 */
const PR_WATCH_SUMMARY_COPY: Readonly<
  Record<
    BoundPromptLanguage,
    {
      headChange(prev: string, next: string): string;
      ciFailing(names: readonly string[]): string;
      mergeConflict(): string;
      stateChange(state: 'merged' | 'closed'): string;
      checksPassed(count: number, required: boolean): string;
      checksAwaitingApproval(names: readonly string[]): string;
      noChecks(): string;
      mergeQueueRemoved(reason: string | null): string;
      verificationFailed(summary?: string): string;
    }
  >
> = {
  en: {
    headChange: (prev, next) => `head changed ${prev} → ${next}`,
    ciFailing: (names) =>
      names.length > 0 ? `CI failing: ${names.join(', ')}` : 'CI failing',
    mergeConflict: () => 'merge conflict detected',
    stateChange: (state) => `PR ${state}`,
    checksPassed: (count, required) =>
      required
        ? `required checks passed (${count})`
        : `all checks passed (${count})`,
    checksAwaitingApproval: (names) =>
      names.length > 0
        ? `workflow awaiting approval: ${names.join(', ')}`
        : 'workflow awaiting approval',
    noChecks: () => 'no checks reported after 15 minutes',
    mergeQueueRemoved: (reason) =>
      reason
        ? `removed from merge queue (${reason})`
        : 'removed from merge queue',
    verificationFailed: (summary) =>
      summary
        ? `sandboxed verification failed (${summary})`
        : 'sandboxed verification failed',
  },
  zh: {
    headChange: (prev, next) => `head 变更 ${prev} → ${next}`,
    ciFailing: (names) =>
      names.length > 0 ? `CI 失败：${names.join(', ')}` : 'CI 失败',
    mergeConflict: () => '检测到合并冲突',
    stateChange: (state) => (state === 'merged' ? 'PR 已合并' : 'PR 已关闭'),
    checksPassed: (count, required) =>
      required
        ? `必过检查已全部通过（${count}）`
        : `全部检查已通过（${count}）`,
    checksAwaitingApproval: (names) =>
      names.length > 0
        ? `工作流等待维护者审批：${names.join(', ')}`
        : '工作流等待维护者审批',
    noChecks: () => '15 分钟内未收到任何检查上报',
    mergeQueueRemoved: (reason) =>
      reason ? `已从合并队列移出（${reason}）` : '已从合并队列移出',
    verificationFailed: (summary) =>
      summary ? `沙箱验证未通过（${summary}）` : '沙箱验证未通过',
  },
};

function sanitizeEvalCheckName(raw: string): string {
  return sanitizeBoundedText(
    raw,
    SESSION_PR_ACTIVITY_FAILING_CHECK_NAME_MAX_LENGTH,
  );
}

function sanitizeEvalUrl(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = sanitizeBoundedText(
    raw,
    SESSION_PR_ACTIVITY_FAILING_CHECK_NAME_MAX_LENGTH,
  );
  return cleaned.length > 0 ? cleaned : undefined;
}

function synthesizeCheckEntries(
  observation: PrWatchObservation,
): PrWatchCheckEntry[] {
  if (observation.checkEntries !== undefined) {
    const out: PrWatchCheckEntry[] = [];
    for (const entry of observation.checkEntries) {
      const name = sanitizeEvalCheckName(entry.name);
      if (!name) continue;
      const url = sanitizeEvalUrl(entry.url);
      out.push({
        name,
        status: entry.status,
        ...(entry.required !== undefined ? { required: entry.required } : {}),
        ...(url !== undefined ? { url } : {}),
        ...(entry.placeholder ? { placeholder: true } : {}),
      });
    }
    return out;
  }
  const out: PrWatchCheckEntry[] = [];
  for (const raw of observation.failingChecks ?? []) {
    const name = sanitizeEvalCheckName(raw);
    if (name) out.push({ name, status: 'failure' });
  }
  for (const raw of observation.awaitingApprovalChecks ?? []) {
    const name = sanitizeEvalCheckName(raw);
    if (name) out.push({ name, status: 'action-required' });
  }
  for (const raw of observation.pendingChecks ?? []) {
    const name = sanitizeEvalCheckName(raw);
    if (name) out.push({ name, status: 'pending' });
  }
  if (out.length === 0) {
    if (observation.checks === 'passing') {
      out.push({ name: 'checks', status: 'success' });
    } else if (observation.checks === 'failing') {
      out.push({ name: 'checks', status: 'failure' });
    } else if (observation.checks === 'pending') {
      out.push({ name: 'checks', status: 'pending' });
    }
  }
  return out;
}

function seedEvalStateFromPrevious(
  previous: PrWatchState | undefined,
  detectedAt: string,
  nextState?: PrWatchState['state'],
): PrWatchEvalState {
  if (
    previous !== undefined &&
    (previous.state === 'closed' || previous.state === 'merged') &&
    nextState === 'open'
  ) {
    return createPrWatchEvalState({
      startedAt: detectedAt,
      ...(previous.headSha !== undefined ? { headSha: previous.headSha } : {}),
      endedWatch: previous.endedWatch ?? previous.evalState,
    });
  }
  if (previous?.evalState !== undefined) {
    return previous.evalState;
  }
  if (previous !== undefined && previous.headSha !== undefined) {
    // Legacy state file written before `evalState` existed: seed as already
    // baselined (`passedChecks: []`, `checksAwaitedSince: null`) so upgrading
    // does not retroactively fire `checks_passed` or `no_checks`.
    return {
      startedAt: previous.observedAt ?? detectedAt,
      headSha: previous.headSha,
      failedChecks: [...(previous.failingChecks ?? [])],
      passed: previous.checks === 'passing',
      passedChecks: [],
      ...(previous.awaitingApprovalChecks &&
      previous.awaitingApprovalChecks.length > 0
        ? {
            awaitingApproval: [...previous.awaitingApprovalChecks],
            approvalAnnounced: true,
          }
        : {}),
      checksPending: previous.checks === 'pending',
      checksAwaitedSince: null,
      conflicting: previous.mergeable === 'conflicting',
    };
  }
  return createPrWatchEvalState({
    startedAt: detectedAt,
    ...(previous?.endedWatch ? { endedWatch: previous.endedWatch } : {}),
  });
}

function evalVerificationFromSession(
  verification: SessionPrVerification | null | undefined,
): PrWatchEvalVerification | null | undefined {
  if (verification === null) return null;
  if (verification === undefined) return undefined;
  return {
    status: verification.status,
    ...(verification.headSha !== undefined
      ? { headSha: verification.headSha }
      : {}),
    ...(verification.reason !== undefined
      ? { summary: sanitizeBoundedText(verification.reason, 256) }
      : {}),
  };
}

function buildVerificationFailedTransition(
  identity: PrWatchIdentity,
  change: { headSha: string; summary?: string },
  detectedAt: string,
  language?: BoundPromptLanguage,
): PrWatchPendingEntry {
  const summaryCopy = PR_WATCH_SUMMARY_COPY[language ?? 'en'];
  const detail = change.summary
    ? sanitizeBoundedText(
        change.summary,
        SESSION_PR_ACTIVITY_FAILING_CHECK_NAME_MAX_LENGTH,
      )
    : undefined;
  return {
    type: 'ci_failure',
    // Stable per-head key (no detection timestamp) so the delivered-key window
    // also deduplicates a branch returning to an already reported head.
    key: transitionKey(
      identity,
      'ci_failure',
      `verification:${change.headSha}`,
    ),
    summary: summaryCopy.verificationFailed(detail || undefined),
    detectedAt,
  };
}

function transitionKey(
  identity: PrWatchIdentity,
  type: PrTransitionType,
  detail: string,
  detectedAt?: string,
): string {
  const raw = `pr-state:${identity.repo}#${identity.number}:${type}:${detail}${
    detectedAt !== undefined ? `:${detectedAt}` : ''
  }`;
  if (raw.length + MAX_ROLE_GROUP_SUFFIX_LENGTH <= TRANSITION_KEY_MAX_LENGTH) {
    return raw;
  }
  return `pr-state:h:${createHash('sha256').update(raw).digest('hex').slice(0, 40)}`;
}

/**
 * Compare a fresh observation with the PR's last watch state and produce the
 * next state plus the transitions it fires (master design §3). Pure: no I/O,
 * no clock — the caller stamps `detectedAt` with the observation's start time
 * and persists the result under the PR's lock.
 *
 * A first observation — no previous file, or a slim-only file with no
 * `headSha` — initialises silently and fires nothing, even if CI is already
 * failing or the PR is already conflicting.
 */
export function detectPrTransitions(
  identity: PrWatchIdentity,
  previous: PrWatchState | undefined,
  observation: PrWatchObservation,
  detectedAt: string,
  /**
   * The subscribed transition types. Absent means every type (used by direct
   * unit tests); production passes the operator's effective set (which may be
   * empty when only UI badge observation is running and prompt delivery is off).
   *
   * The filter lives here rather than at the two call sites (the view path
   * and the listing write) so the two producers cannot drift apart.
   */
  events?: ReadonlySet<PrTransitionType>,
  /**
   * The language the summaries are rendered in. Absent means English, which
   * keeps every existing caller byte-identical.
   */
  language?: BoundPromptLanguage,
  /**
   * When the view response returned this observation. Defaults to `detectedAt`
   * for direct callers; production passes the response time so a new head's
   * baseline is not backdated to the request start.
   */
  viewObservedAt?: string,
): PrWatchDetection {
  const summaryCopy = PR_WATCH_SUMMARY_COPY[language ?? 'en'];
  const transitions: DetectedPrTransition[] = [];
  const prevHead = previous?.headSha;
  // A headSha alone is a registration seed: it can detect a new head, but
  // "failing"/"conflicting" need a prior full observation to be an edge.
  const primed = previous !== undefined && prevHead !== undefined;
  const baselined = primed && previous?.observedAt !== undefined;

  if (primed && prevHead !== observation.headSha) {
    transitions.push({
      type: 'head_change',
      key: transitionKey(
        identity,
        'head_change',
        `${prevHead}→${observation.headSha}`,
        detectedAt,
      ),
      summary: summaryCopy.headChange(prevHead, observation.headSha),
      detectedAt,
      headSha: observation.headSha,
    });
  }

  // UNKNOWN never overwrites the last known mergeability.
  const mergeable = observation.mergeable ?? previous?.mergeable;

  let ciFired = previous?.ciFired ? [...previous.ciFired] : [];

  if (baselined) {
    // Once per head: a head already in ciFired never fires again, and a head
    // that was already actionable-failing at the previous observation is not a
    // new edge. A new head resets the comparison (its first failing observation
    // fires). Pure non-code CI noise never fires or consumes `ciFired`.
    const nextCiFailure = resolveActionableFailingChecks(
      observation.checks,
      observation.failingChecks,
      observation.failingChecksTotal,
    );
    const prevCiFailure = resolveActionableFailingChecks(
      previous?.checks,
      previous?.failingChecks,
      previous?.failingChecksTotal,
    );
    const sameHeadAlreadyFailing =
      prevHead === observation.headSha && prevCiFailure.actionable;
    if (
      nextCiFailure.actionable &&
      !ciFired.includes(observation.headSha) &&
      !sameHeadAlreadyFailing
    ) {
      ciFired = [...ciFired, observation.headSha].slice(-PR_WATCH_CI_FIRED_CAP);
      const names = nextCiFailure.names.slice(0, FAILING_CHECKS_IN_SUMMARY);
      const verifiedCiFailure =
        isPrCiFailure(observation.ciFailure) &&
        observation.ciFailure.headSha.toLowerCase() ===
          observation.headSha.toLowerCase()
          ? {
              headSha: observation.headSha,
              endpoint: observation.ciFailure.endpoint,
              runId: observation.ciFailure.runId,
              runAttempt: observation.ciFailure.runAttempt,
              workflowName: observation.ciFailure.workflowName,
              checkName: observation.ciFailure.checkName,
            }
          : undefined;
      transitions.push({
        type: 'ci_failure',
        key: transitionKey(
          identity,
          'ci_failure',
          observation.headSha,
          detectedAt,
        ),
        summary: summaryCopy.ciFailing(names),
        detectedAt,
        ...(verifiedCiFailure ? { ciFailure: verifiedCiFailure } : {}),
      });
    }

    // Edge-triggered into conflicting; a never-known mergeable counts as
    // non-conflicting once the file has a headSha.
    if (
      observation.mergeable === 'conflicting' &&
      previous?.mergeable !== 'conflicting'
    ) {
      transitions.push({
        type: 'merge_conflict',
        key: transitionKey(
          identity,
          'merge_conflict',
          observation.headSha,
          detectedAt,
        ),
        summary: summaryCopy.mergeConflict(),
        detectedAt,
      });
    }
  }

  if (primed && previous?.state === 'open' && observation.state !== 'open') {
    transitions.push({
      type: 'state_change',
      key: transitionKey(
        identity,
        'state_change',
        `${previous.state}→${observation.state}`,
        detectedAt,
      ),
      summary: summaryCopy.stateChange(observation.state),
      detectedAt,
    });
  }

  // Evaluate the pure watch state machine on every full observation so its
  // baseline advances even when optional transition types are not subscribed.
  // A partial listing carries only the check aggregate (no per-check detail),
  // so it must not drive the evaluator or emit its transitions.
  let evalReport: ReturnType<typeof evaluatePrWatch> | undefined;
  let reopenedEvalState: PrWatchEvalState | undefined;
  if (observation.partial !== true) {
    const prevEval = seedEvalStateFromPrevious(
      previous,
      detectedAt,
      observation.state,
    );
    const detectedAtMs = Date.parse(detectedAt);
    evalReport = evaluatePrWatch(
      prevEval,
      {
        state: observation.state,
        headSha: observation.headSha,
        mergeable: observation.mergeable ?? 'unknown',
        checks: synthesizeCheckEntries(observation),
        ...(observation.mergeQueueRemoval !== undefined
          ? { mergeQueueRemoval: observation.mergeQueueRemoval }
          : {}),
        ...(observation.verification !== undefined
          ? {
              verification: evalVerificationFromSession(
                observation.verification,
              ),
            }
          : {}),
        checksAlwaysReport:
          observation.checksAlwaysReport ??
          identity.host.toLowerCase() === 'github.com',
      },
      Number.isFinite(detectedAtMs) ? detectedAtMs : 0,
    );
  } else if (
    previous !== undefined &&
    (previous.state === 'closed' || previous.state === 'merged') &&
    observation.state === 'open'
  ) {
    // The slim listing can be the first observer of a reopen; seed the
    // reopened state now because the later full view already sees state open.
    reopenedEvalState = seedEvalStateFromPrevious(
      previous,
      detectedAt,
      observation.state,
    );
  }
  if (baselined && evalReport) {
    for (const change of evalReport.changes) {
      if (change.kind === 'checks-passed') {
        transitions.push({
          type: 'checks_passed',
          key: transitionKey(
            identity,
            'checks_passed',
            `${observation.headSha}:${change.required ? 'req' : 'all'}`,
            detectedAt,
          ),
          summary: summaryCopy.checksPassed(change.count, change.required),
          detectedAt,
        });
      } else if (change.kind === 'checks-awaiting-approval') {
        const names = change.checks.slice(0, FAILING_CHECKS_IN_SUMMARY);
        transitions.push({
          type: 'checks_awaiting_approval',
          key: transitionKey(
            identity,
            'checks_awaiting_approval',
            observation.headSha,
            detectedAt,
          ),
          summary: summaryCopy.checksAwaitingApproval(names),
          detectedAt,
        });
      } else if (change.kind === 'no-checks') {
        transitions.push({
          type: 'no_checks',
          key: transitionKey(
            identity,
            'no_checks',
            observation.headSha,
            detectedAt,
          ),
          summary: summaryCopy.noChecks(),
          detectedAt,
        });
      } else if (change.kind === 'merge-queue-removed') {
        const reason =
          change.reason === null
            ? null
            : sanitizeBoundedText(
                change.reason,
                SESSION_PR_ACTIVITY_FAILING_CHECK_NAME_MAX_LENGTH,
              );
        transitions.push({
          type: 'merge_queue_removed',
          key: transitionKey(
            identity,
            'merge_queue_removed',
            evalReport.next.mergeQueueRemovalId ?? observation.headSha,
            detectedAt,
          ),
          summary: summaryCopy.mergeQueueRemoved(reason || null),
          detectedAt,
        });
      } else if (change.kind === 'verification-failed') {
        transitions.push(
          buildVerificationFailedTransition(
            identity,
            change,
            detectedAt,
            language,
          ),
        );
      }
    }
  }

  const normalizedUnresolvedThreads =
    observation.unresolvedReviewThreads !== undefined &&
    Number.isFinite(observation.unresolvedReviewThreads) &&
    observation.unresolvedReviewThreads >= 0
      ? Math.min(Math.floor(observation.unresolvedReviewThreads), 10_000)
      : undefined;
  // Comments and reviewThreads share one GraphQL query. Require a valid
  // thread-count observation before advancing `commentsObservedAt` so a
  // partial/schema-drifted payload that omits `reviewThreads` preserves the
  // previous freshness timestamp instead of letting downstream UI treat an
  // unobserved thread count as 0.
  const hasCommentObservation = normalizedUnresolvedThreads !== undefined;

  if (baselined) {
    transitions.push(
      ...detectReviewAndCommentTransitions({
        identity,
        previous,
        state: observation.state,
        headSha: observation.headSha,
        reviewDecision: observation.reviewDecision,
        unresolvedReviewThreads: normalizedUnresolvedThreads,
        unresolvedReviewThreadsTruncated:
          observation.unresolvedReviewThreadsTruncated === true,
        hasCommentObservation,
        latestComment: observation.latestComment,
        recentComments: observation.recentComments,
        detectedAt,
        language,
        selfLogins: observation.selfLogins,
        selfCommentIds: observation.selfCommentIds,
      }),
    );
  }

  // An unsubscribed type is neither queued nor returned. `ciFired` and
  // `evalState` above are deliberately NOT filtered: an unsubscribed event
  // still records its baseline so subscribing later never replays stale edges.
  // Absent `events` means every type (direct unit tests); production passes
  // the effective per-host subscription set, which may be empty.
  const effectiveEvents = events ?? PR_TRANSITION_TYPES;
  const { pending, added: subscribed } = appendDeduplicatedPendingEntries(
    previous?.pending,
    previous?.delivered,
    transitions.filter((transition) => effectiveEvents.has(transition.type)),
    PR_WATCH_PENDING_CAP,
  );

  const sanitizeCheckNames = (names: readonly string[]): string[] => {
    const out: string[] = [];
    for (const raw of names) {
      if (out.length >= SESSION_PR_ACTIVITY_FAILING_CHECKS_LIMIT) break;
      const cleaned = sanitizeBoundedText(
        raw,
        SESSION_PR_ACTIVITY_FAILING_CHECK_NAME_MAX_LENGTH,
      );
      if (cleaned.length > 0) out.push(cleaned);
    }
    return out;
  };
  const isFailing = observation.checks === 'failing';
  const persistedFailingChecks = isFailing
    ? observation.failingChecks !== undefined
      ? sanitizeCheckNames(observation.failingChecks)
      : previous?.failingChecks !== undefined
        ? sanitizeCheckNames(previous.failingChecks)
        : undefined
    : undefined;
  const rawFailingTotal = isFailing
    ? (observation.failingChecksTotal ??
      (observation.failingChecks !== undefined
        ? observation.failingChecks.length
        : previous?.failingChecksTotal))
    : undefined;
  const persistedFailingTotal =
    rawFailingTotal !== undefined &&
    rawFailingTotal > (persistedFailingChecks?.length ?? 0)
      ? Math.min(rawFailingTotal, 10_000)
      : undefined;

  const hasPending =
    observation.checks === undefined ||
    observation.checks === 'pending' ||
    Math.max(
      observation.pendingChecks?.length ?? 0,
      observation.pendingChecksTotal ?? 0,
    ) > 0;
  const persistedPendingChecks = hasPending
    ? observation.pendingChecks !== undefined
      ? sanitizeCheckNames(observation.pendingChecks)
      : previous?.pendingChecks !== undefined
        ? sanitizeCheckNames(previous.pendingChecks)
        : undefined
    : undefined;
  const rawPendingTotal = hasPending
    ? (observation.pendingChecksTotal ??
      (observation.pendingChecks !== undefined
        ? observation.pendingChecks.length
        : previous?.pendingChecksTotal))
    : undefined;
  const persistedPendingTotal =
    rawPendingTotal !== undefined &&
    rawPendingTotal > (persistedPendingChecks?.length ?? 0)
      ? Math.min(rawPendingTotal, 10_000)
      : undefined;

  const hasAwaitingApproval =
    Math.max(
      observation.awaitingApprovalChecks?.length ?? 0,
      observation.awaitingApprovalChecksTotal ?? 0,
    ) > 0;
  const persistedAwaitingApprovalChecks = hasAwaitingApproval
    ? observation.awaitingApprovalChecks !== undefined
      ? sanitizeCheckNames(observation.awaitingApprovalChecks)
      : undefined
    : undefined;
  const rawAwaitingApprovalTotal = hasAwaitingApproval
    ? (observation.awaitingApprovalChecksTotal ??
      observation.awaitingApprovalChecks?.length)
    : undefined;
  const persistedAwaitingApprovalTotal =
    rawAwaitingApprovalTotal !== undefined &&
    rawAwaitingApprovalTotal > (persistedAwaitingApprovalChecks?.length ?? 0)
      ? Math.min(rawAwaitingApprovalTotal, 10_000)
      : undefined;

  const hasApprovedByObservation = observation.approvedBy !== undefined;
  const cleanApprovedBy = hasApprovedByObservation
    ? sanitizeReviewerLogins(observation.approvedBy!)
    : previous?.approvedBy !== undefined
      ? sanitizeReviewerLogins(previous.approvedBy)
      : undefined;
  // An observed-empty list persists as `[]`, so a later projection can tell
  // "nobody approved" from "never learned": only the latter may keep an older
  // snapshot's approvers.
  const persistedApprovedBy =
    cleanApprovedBy !== undefined
      ? cleanApprovedBy.slice(0, SESSION_PR_ACTIVITY_APPROVED_BY_LIMIT)
      : undefined;
  const rawApprovedTotal =
    persistedApprovedBy !== undefined
      ? hasApprovedByObservation
        ? (observation.approvedByTotal ?? cleanApprovedBy!.length)
        : (previous?.approvedByTotal ?? cleanApprovedBy!.length)
      : undefined;
  const persistedApprovedTotal =
    rawApprovedTotal !== undefined &&
    persistedApprovedBy !== undefined &&
    rawApprovedTotal > persistedApprovedBy.length
      ? Math.min(rawApprovedTotal, 10_000)
      : undefined;

  const hasChangesRequestedByObservation =
    observation.changesRequestedBy !== undefined;
  const cleanChangesRequestedBy = hasChangesRequestedByObservation
    ? sanitizeReviewerLogins(observation.changesRequestedBy!)
    : previous?.changesRequestedBy !== undefined
      ? sanitizeReviewerLogins(previous.changesRequestedBy)
      : undefined;
  const persistedChangesRequestedBy =
    cleanChangesRequestedBy !== undefined
      ? cleanChangesRequestedBy.slice(
          0,
          SESSION_PR_ACTIVITY_CHANGES_REQUESTED_BY_LIMIT,
        )
      : undefined;
  const rawChangesRequestedTotal =
    persistedChangesRequestedBy !== undefined
      ? hasChangesRequestedByObservation
        ? (observation.changesRequestedByTotal ??
          cleanChangesRequestedBy!.length)
        : (previous?.changesRequestedByTotal ?? cleanChangesRequestedBy!.length)
      : undefined;
  const persistedChangesRequestedTotal =
    rawChangesRequestedTotal !== undefined &&
    persistedChangesRequestedBy !== undefined &&
    rawChangesRequestedTotal > persistedChangesRequestedBy.length
      ? Math.min(rawChangesRequestedTotal, 10_000)
      : undefined;

  const persistedUnresolvedThreads =
    normalizedUnresolvedThreads !== undefined
      ? normalizedUnresolvedThreads > 0
        ? normalizedUnresolvedThreads
        : undefined
      : previous?.unresolvedReviewThreads;
  const persistedUnresolvedThreadsTruncated =
    normalizedUnresolvedThreads !== undefined
      ? observation.unresolvedReviewThreadsTruncated === true
        ? true
        : undefined
      : previous?.unresolvedReviewThreadsTruncated;
  const cleanUnresolvedThreadAuthors =
    persistedUnresolvedThreads !== undefined
      ? normalizedUnresolvedThreads !== undefined
        ? observation.unresolvedReviewThreadAuthors !== undefined
          ? sanitizeUnresolvedReviewThreadAuthors(
              observation.unresolvedReviewThreadAuthors,
            )
          : undefined
        : previous?.unresolvedReviewThreadAuthors !== undefined
          ? sanitizeUnresolvedReviewThreadAuthors(
              previous.unresolvedReviewThreadAuthors,
            )
          : undefined
      : undefined;
  const persistedUnresolvedThreadAuthors =
    cleanUnresolvedThreadAuthors !== undefined &&
    cleanUnresolvedThreadAuthors.length > 0
      ? cleanUnresolvedThreadAuthors.slice(
          0,
          SESSION_PR_ACTIVITY_UNRESOLVED_THREAD_AUTHORS_LIMIT,
        )
      : undefined;
  const rawUnresolvedThreadAuthorsTotal =
    persistedUnresolvedThreadAuthors !== undefined
      ? normalizedUnresolvedThreads !== undefined
        ? (observation.unresolvedReviewThreadAuthorsTotal ??
          cleanUnresolvedThreadAuthors!.length)
        : (previous?.unresolvedReviewThreadAuthorsTotal ??
          cleanUnresolvedThreadAuthors!.length)
      : undefined;
  const persistedUnresolvedThreadAuthorsTotal =
    rawUnresolvedThreadAuthorsTotal !== undefined &&
    persistedUnresolvedThreadAuthors !== undefined &&
    rawUnresolvedThreadAuthorsTotal > persistedUnresolvedThreadAuthors.length
      ? Math.min(rawUnresolvedThreadAuthorsTotal, 10_000)
      : undefined;

  const headObservedAt =
    previous?.headSha !== undefined && previous.headSha === observation.headSha
      ? (previous.headObservedAt ?? viewObservedAt ?? detectedAt)
      : (viewObservedAt ?? detectedAt);
  const state: PrWatchState = {
    pr: {
      host: identity.host,
      repo: identity.repo,
      number: identity.number,
    },
    ...(previous?.audit ? { audit: previous.audit } : {}),
    ...(previous?.lastBoundAt !== undefined
      ? { lastBoundAt: previous.lastBoundAt }
      : {}),
    observedAt: detectedAt,
    headObservedAt,
    detailObservedAt: detectedAt,
    ...(hasCommentObservation
      ? { commentsObservedAt: detectedAt }
      : previous?.commentsObservedAt !== undefined
        ? { commentsObservedAt: previous.commentsObservedAt }
        : {}),
    state: observation.state,
    ...(observation.title !== undefined ? { title: observation.title } : {}),
    headSha: observation.headSha,
    ...(observation.headRefName !== undefined
      ? { headRefName: observation.headRefName }
      : previous?.headRefName !== undefined
        ? { headRefName: previous.headRefName }
        : {}),
    ...(observation.baseRefName !== undefined
      ? { baseRefName: observation.baseRefName }
      : previous?.baseRefName !== undefined
        ? { baseRefName: previous.baseRefName }
        : {}),
    ...(observation.isDraft === true
      ? { isDraft: true }
      : observation.isDraft === false
        ? { isDraft: false }
        : observation.isDraft === null
          ? {}
          : previous?.isDraft !== undefined
            ? { isDraft: previous.isDraft }
            : {}),
    checks: observation.checks,
    ...(persistedFailingChecks && persistedFailingChecks.length > 0
      ? { failingChecks: persistedFailingChecks }
      : {}),
    ...(persistedFailingTotal !== undefined
      ? { failingChecksTotal: persistedFailingTotal }
      : {}),
    ...(persistedPendingChecks && persistedPendingChecks.length > 0
      ? { pendingChecks: persistedPendingChecks }
      : {}),
    ...(persistedPendingTotal !== undefined
      ? { pendingChecksTotal: persistedPendingTotal }
      : {}),
    ...(persistedAwaitingApprovalChecks &&
    persistedAwaitingApprovalChecks.length > 0
      ? { awaitingApprovalChecks: persistedAwaitingApprovalChecks }
      : {}),
    ...(persistedAwaitingApprovalTotal !== undefined
      ? { awaitingApprovalChecksTotal: persistedAwaitingApprovalTotal }
      : {}),
    ...(observation.reviewDecision === null
      ? {}
      : observation.reviewDecision !== undefined
        ? { reviewDecision: observation.reviewDecision }
        : previous?.reviewDecision !== undefined
          ? { reviewDecision: previous.reviewDecision }
          : {}),
    ...(persistedApprovedBy !== undefined
      ? { approvedBy: persistedApprovedBy }
      : {}),
    ...(persistedApprovedTotal !== undefined
      ? { approvedByTotal: persistedApprovedTotal }
      : {}),
    ...(persistedChangesRequestedBy !== undefined
      ? { changesRequestedBy: persistedChangesRequestedBy }
      : {}),
    ...(persistedChangesRequestedTotal !== undefined
      ? { changesRequestedByTotal: persistedChangesRequestedTotal }
      : {}),
    ...(mergeable !== undefined ? { mergeable } : {}),
    ...((observation.mergeableObserved ?? previous?.mergeableObserved) !==
    undefined
      ? {
          mergeableObserved:
            observation.mergeableObserved ?? previous?.mergeableObserved,
        }
      : {}),
    ...(observation.mergeStateStatus === null
      ? {}
      : observation.mergeStateStatus !== undefined
        ? { mergeStateStatus: observation.mergeStateStatus }
        : previous?.mergeStateStatus !== undefined
          ? { mergeStateStatus: previous.mergeStateStatus }
          : {}),
    ...(observation.latestComment === null
      ? {}
      : observation.latestComment !== undefined
        ? { latestComment: { ...observation.latestComment } }
        : previous?.latestComment !== undefined
          ? { latestComment: { ...previous.latestComment } }
          : {}),
    ...(observation.verification === null
      ? {}
      : observation.verification !== undefined
        ? { verification: { ...observation.verification } }
        : previous?.verification !== undefined
          ? { verification: { ...previous.verification } }
          : {}),
    ...(persistedUnresolvedThreads !== undefined
      ? { unresolvedReviewThreads: persistedUnresolvedThreads }
      : {}),
    ...(persistedUnresolvedThreadsTruncated === true
      ? { unresolvedReviewThreadsTruncated: true }
      : {}),
    ...(persistedUnresolvedThreadAuthors !== undefined
      ? { unresolvedReviewThreadAuthors: persistedUnresolvedThreadAuthors }
      : {}),
    ...(persistedUnresolvedThreadAuthorsTotal !== undefined
      ? {
          unresolvedReviewThreadAuthorsTotal:
            persistedUnresolvedThreadAuthorsTotal,
        }
      : {}),
    ...(evalReport !== undefined
      ? { evalState: evalReport.next }
      : reopenedEvalState !== undefined
        ? { evalState: reopenedEvalState }
        : previous?.evalState !== undefined
          ? { evalState: previous.evalState }
          : {}),
    ...(observation.state === 'merged' || observation.state === 'closed'
      ? evalReport !== undefined
        ? { endedWatch: evalReport.next }
        : previous?.endedWatch !== undefined
          ? { endedWatch: previous.endedWatch }
          : {}
      : previous?.endedWatch !== undefined
        ? { endedWatch: previous.endedWatch }
        : {}),
    ...(ciFired.length > 0 ? { ciFired } : {}),
    ...(previous?.delivered !== undefined
      ? { delivered: [...previous.delivered] }
      : {}),
    ...(pending.length > 0 ? { pending } : {}),
  };

  return { state, transitions: subscribed };
}

/** View cap per workspace sweep (master design §1). */
export const PR_WATCH_VIEW_CAP = 30;

/**
 * Safety reread interval (30m) when a PR's watch fingerprint stays unchanged:
 * GitHub's lightweight fingerprint covers issue-comment and review edits via
 * `lastEditedAt`, while edits to comments inside review threads are caught by
 * this periodic reread.
 */
export const PR_WATCH_FINGERPRINT_REREAD_MS = 30 * 60 * 1000;

export interface PrWatchReadPlan {
  detail: boolean;
  comments: boolean;
}

/**
 * Decides whether a PR needs a full view (`detail`) and/or a comment activity
 * query (`comments`) given its persisted watch state and a freshly fetched
 * lightweight GraphQL watch fingerprint. Pure: no I/O, no clock.
 */
export function planPrWatchRead(
  previous: PrWatchState | undefined,
  fingerprint: GitHubPullRequestWatchFingerprint | undefined,
  suppressed: boolean,
  nowMs: number,
): PrWatchReadPlan {
  if (
    !fingerprint ||
    !previous ||
    previous.headSha === undefined ||
    previous.watchFingerprint === undefined ||
    suppressed
  ) {
    return { detail: true, comments: true };
  }
  const stored = previous.watchFingerprint;
  const storedAtMs = Date.parse(stored.observedAt);
  const rereadDue =
    !Number.isFinite(storedAtMs) ||
    nowMs - storedAtMs >= PR_WATCH_FINGERPRINT_REREAD_MS;
  const detailAtMs = Date.parse(previous.detailObservedAt ?? stored.observedAt);
  const detailRereadDue =
    !Number.isFinite(detailAtMs) ||
    nowMs - detailAtMs >= PR_WATCH_FINGERPRINT_REREAD_MS;

  const awaitedSince = previous.evalState?.checksAwaitedSince;
  const awaitedSinceMs =
    typeof awaitedSince === 'string' ? Date.parse(awaitedSince) : NaN;
  const noChecksDue =
    Number.isFinite(awaitedSinceMs) &&
    nowMs - awaitedSinceMs >= PR_WATCH_NO_CHECKS_MS;
  const checksDue =
    previous.evalState?.checksPending === undefined || noChecksDue;

  const comments =
    fingerprint.state === 'open' &&
    (fingerprint.remarks !== stored.remarks ||
      !stored.remarksComplete ||
      rereadDue);
  // GitHub's rollup fingerprint does not observe maintainer-gated approval runs
  // or queued workflow runs before jobs start, so an in-flight PR refreshes
  // detail even when counts look unchanged.
  const detail =
    checksDue ||
    fingerprint.status !== stored.status ||
    stored.inFlight ||
    fingerprint.inFlight ||
    (fingerprint.state === 'open' && detailRereadDue);

  return { detail, comments };
}

/** Normalise a host for the allowed-host comparison: lowercase, no `www.`. */
export function normalizeWatchHost(host: string): string {
  return host.toLowerCase().replace(/^www\./, '');
}

/**
 * The watch identity of a binding URL, normalised exactly as `pullRequestKey`
 * normalises it (host lowercased with `www.` stripped and port dropped). The
 * `host/owner/repo` key is split into the store's `host` + `owner/repo`.
 */
export function prWatchIdentityFromUrl(
  url: string,
): PrWatchIdentity | undefined {
  const key = pullRequestKey(url);
  if (!key) return undefined;
  const slash = key.repo.indexOf('/');
  if (slash <= 0) return undefined;
  return {
    host: key.repo.slice(0, slash),
    repo: key.repo.slice(slash + 1),
    number: key.number,
  };
}

interface LinkedObservation {
  /** The links' own URL spellings, used only to prefer one binding variant. */
  urls: Set<string>;
  /**
   * Lifecycle-folded PR keys. A binding may keep any accepted host spelling
   * (`www.`, trailing dot, `:443`), so recognise the link by identity, not by
   * the stored string.
   */
  keys: Set<string>;
  apply(
    view: GitHubPullRequestView,
    startedAt: number,
    commentsStable: boolean,
    pending: boolean,
    commentsChangedAt?: number,
  ): Promise<void>;
}

export interface PrWatchObservationDeps {
  nativeKeys?: ReadonlySet<string>;
  onAutofixObservation?: (
    url: string,
    observation: PrWatchObservation,
    startedAt: number,
  ) => Promise<void>;
  linked?: LinkedObservation;
  /** Daemon-private watch directory; also the view's working directory. */
  watchDir: string;
  locks: PathMutexRegistry;
  /** Normalised allowed hosts (see {@link normalizeWatchHost}). */
  allowedHosts: ReadonlySet<string>;
  /**
   * The subscribed transition types (master §6). Absent records every type
   * (direct sweep tests); production passes the operator's effective set,
   * including an empty set when only UI badge observation runs without prompt
   * delivery.
   */
  events?: ReadonlySet<PrTransitionType>;
  /**
   * The operator's subscription per watch host, when the deprecated channel
   * alias is in effect. Takes precedence over {@link events}; a host with an
   * empty set is still observed for UI badges while recording no transitions.
   */
  eventsForHost?: (host: string) => ReadonlySet<PrTransitionType>;
  /**
   * Cross-tick consecutive-failure streaks, keyed by PR. A PR that two
   * consecutive sweeps fail to view gets one warning naming it and the error
   * class; the streak resets on a successful view, so a recovered PR that
   * fails again warns again. In-memory and per timer.
   */
  viewFailures?: Map<string, PrWatchViewFailureStreak>;
  /** The swept workspace's environment (its own GH_TOKEN/GH_CONFIG_DIR). */
  env?: Readonly<Record<string, string | undefined>>;
  /** Test seam; defaults to batched {@link fetchGitHubPullRequestViewsBatch} when absent or set to {@link fetchGitHubPullRequestView}. */
  viewPullRequest?: typeof fetchGitHubPullRequestView;
  /** Test seam; defaults to {@link fetchGitHubActionsJobFailure}. */
  viewActionsJobFailure?: typeof fetchGitHubActionsJobFailure;
  /** Optional batched view seam; takes precedence over single-PR view when provided. */
  viewPullRequestsBatch?: typeof fetchGitHubPullRequestViewsBatch;
  /** Optional comment seam; absent preserves any previous comment snapshot. */
  viewCommentActivity?: typeof fetchGitHubPullRequestCommentActivity;
  /** Optional batched comment seam; takes precedence over single-PR comment fetch when provided. */
  viewCommentActivitiesBatch?: typeof fetchGitHubPullRequestCommentActivitiesBatch;
  /** Optional 25-PR batched GraphQL fingerprint seam to skip full reads on quiet PRs. */
  viewWatchFingerprintsBatch?: typeof fetchGitHubPullRequestWatchFingerprintsBatch;
  /** Optional REST supplement seam for cross-repo approval runs and queued workflow runs. */
  viewWorkflowRunSupplements?: typeof fetchGitHubWorkflowRunSupplements;
  /** The language the detected summaries are persisted in. Absent is English. */
  language?: BoundPromptLanguage;
  resolveSelfComments?: (
    identity: PrWatchIdentity,
  ) =>
    | Promise<PrWatchSelfCommentContext | undefined>
    | PrWatchSelfCommentContext
    | undefined;
  /**
   * Asserts the swept workspace's generation is still open before each view,
   * so a retired generation never runs `gh` with its stale env (the refresh
   * asserts the same guard). A throw skips the view fail-closed.
   */
  assertGenerationOpen?: () => void;
  now?: () => number;
  log?: (message: string) => void;
}

export interface ObserveWorkspacePrBindingsOptions {
  intervalMs?: number;
  /** Rotating window start into the view set; the timer advances it. */
  sweepStart?: number;
  /** Absolute ms deadline; no view starts past it (one may run out). */
  deadline?: number;
  /** PR keys the slim listing returned this sweep (closed-not-listed view). */
  listedKeys?: ReadonlySet<string>;
  /** PR keys already viewed this tick, for cross-workspace dedup. */
  viewedThisTick?: Set<string>;
  /**
   * Hashed `(host, credential-env)` scopes that already hit a GitHub rate
   * limit during this tick, shared across workspaces so one rate-limited
   * response short-circuits further views on the same host and credentials.
   */
  rateLimitedScopes?: Set<string>;
  /**
   * State-file stems whose persisted baseline predates this daemon's switch
   * into the current watch directory. A listed stem refreshes silently and is
   * removed here, so suppression follows each key until its own first
   * post-switch refresh rather than expiring after one tick — a view cap,
   * deadline or failed view can leave keys unrefreshed on the switch tick.
   */
  suppressTransitionFiles?: Set<string>;
  /** Stops further views and cancels any in-flight `gh` subprocess. */
  signal?: AbortSignal;
  /** Called when a PR's comment + unresolved-thread query succeeded completely. */
  onCommentsObserved?: (key: string) => void;
}

export interface ObserveWorkspacePrBindingsResult {
  /** Views actually started (the timer advances the rotation by this). */
  consumed: number;
  /** Views accepted and written to a watch file. */
  observed: number;
  /** Views that failed or were discarded (host/number mismatch). */
  failed: number;
}

interface ViewTarget {
  identity: PrWatchIdentity;
  key: string;
  url: string;
  /** The effective subscription for this target's host. */
  events?: ReadonlySet<PrTransitionType>;
}

function sanitizeReviewerLogins(logins: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of logins) {
    const cleaned = sanitizeBoundedText(
      raw,
      SESSION_PR_ACTIVITY_APPROVER_LOGIN_MAX_LENGTH,
    );
    if (cleaned.length === 0) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}

function sanitizeUnresolvedReviewThreadAuthors(
  authors: readonly SessionPrUnresolvedReviewThreadAuthor[],
): SessionPrUnresolvedReviewThreadAuthor[] {
  const byKey = new Map<string, SessionPrUnresolvedReviewThreadAuthor>();
  for (const entry of authors) {
    if (
      typeof entry?.author !== 'string' ||
      typeof entry?.count !== 'number' ||
      !Number.isFinite(entry.count) ||
      entry.count < 1
    ) {
      continue;
    }
    const cleaned = sanitizeBoundedText(
      entry.author,
      SESSION_PR_ACTIVITY_APPROVER_LOGIN_MAX_LENGTH,
    );
    if (cleaned.length === 0) continue;
    const count = Math.min(Math.floor(entry.count), 10_000);
    const key = cleaned.toLowerCase();
    const existing = byKey.get(key);
    if (existing) {
      existing.count = Math.min(existing.count + count, 10_000);
    } else {
      byKey.set(key, { author: cleaned, count });
    }
  }
  return [...byKey.entries()]
    .sort(([leftKey, left], [rightKey, right]) => {
      if (left.count !== right.count) {
        return right.count - left.count;
      }
      return leftKey.localeCompare(rightKey);
    })
    .map(([, entry]) => entry);
}

interface ObservedCommentActivity {
  attentionReview?: Extract<
    FetchGitHubPullRequestCommentActivityResult,
    { kind: 'ok' }
  >['attentionReview'];
  latestComment: SessionPrCommentActivity | null;
  recentComments?: SessionPrCommentActivity[];
  verification: SessionPrVerification | null;
  reviewDecision?: SessionPrReviewDecision | null;
  unresolvedReviewThreads?: number;
  unresolvedReviewThreadsTruncated?: boolean;
  reviewThreadsHasPreviousPage?: boolean;
  unresolvedReviewThreadAuthors?: SessionPrUnresolvedReviewThreadAuthor[];
  approvedBy?: string[];
  changesRequestedBy?: string[];
}

export function targetEndpointHost(url: string): string | undefined {
  try {
    return canonicalGhRepoHost(new URL(url).host);
  } catch {
    return undefined;
  }
}

function observationFromView(
  view: GitHubPullRequestView,
  commentActivity?: ObservedCommentActivity,
  ciFailure?: PrWatchPendingEntry['ciFailure'],
): PrWatchObservation {
  return {
    state: view.state,
    title: view.title,
    headSha: view.headSha,
    ...(view.headRefName !== undefined
      ? { headRefName: view.headRefName }
      : {}),
    ...(view.baseRefName !== undefined
      ? { baseRefName: view.baseRefName }
      : {}),
    isDraft: view.isDraft ?? null,
    checks: view.checks,
    ...(view.mergeable !== undefined ? { mergeable: view.mergeable } : {}),
    mergeableObserved: view.mergeable ?? 'unknown',
    mergeStateStatus: view.mergeStateStatus ?? null,
    reviewDecision: view.reviewDecision ?? null,
    ...(commentActivity !== undefined
      ? {
          latestComment: commentActivity.latestComment,
          ...(commentActivity.recentComments
            ? { recentComments: commentActivity.recentComments }
            : {}),
          verification: commentActivity.verification,
          ...(commentActivity.reviewDecision !== undefined
            ? { reviewDecision: commentActivity.reviewDecision }
            : {}),
          ...(commentActivity.unresolvedReviewThreads !== undefined
            ? {
                unresolvedReviewThreads:
                  commentActivity.unresolvedReviewThreads,
              }
            : {}),
          ...(commentActivity.unresolvedReviewThreadsTruncated ||
          commentActivity.reviewThreadsHasPreviousPage
            ? { unresolvedReviewThreadsTruncated: true }
            : {}),
          ...(commentActivity.unresolvedReviewThreadAuthors !== undefined
            ? {
                unresolvedReviewThreadAuthors:
                  commentActivity.unresolvedReviewThreadAuthors,
              }
            : {}),
          ...(commentActivity.approvedBy !== undefined
            ? { approvedBy: commentActivity.approvedBy }
            : {}),
          ...(commentActivity.changesRequestedBy !== undefined
            ? { changesRequestedBy: commentActivity.changesRequestedBy }
            : {}),
        }
      : {}),
    failingChecks: view.failingChecks,
    ...(view.failingChecksTotal !== undefined
      ? { failingChecksTotal: view.failingChecksTotal }
      : {}),
    pendingChecks: view.pendingChecks,
    ...(view.pendingChecksTotal !== undefined
      ? { pendingChecksTotal: view.pendingChecksTotal }
      : {}),
    ...(view.awaitingApprovalChecks !== undefined
      ? { awaitingApprovalChecks: view.awaitingApprovalChecks }
      : {}),
    ...(view.awaitingApprovalChecksTotal !== undefined
      ? { awaitingApprovalChecksTotal: view.awaitingApprovalChecksTotal }
      : {}),
    ...(view.checkEntries !== undefined
      ? { checkEntries: view.checkEntries }
      : {}),
    ...(view.mergeQueueRemoval !== undefined
      ? { mergeQueueRemoval: view.mergeQueueRemoval }
      : {}),
    ...(ciFailure !== undefined ? { ciFailure } : {}),
  };
}

function batchTargetGroupKey(target: ViewTarget): string {
  const canonical = pullRequestViewUrl(target.url);
  if (canonical === undefined) return `single:${target.key}`;
  const parsed = new URL(canonical);
  if (parsed.protocol !== 'https:') return `single:${target.key}`;
  return `${canonicalGhRepoHost(parsed.host)}/${target.identity.repo.toLowerCase()}`;
}

const UNTRUSTED_PUBLISHER_SEEN_CAP = 1024;
const untrustedPublisherSeen = new Set<string>();

/**
 * Observe one workspace's bound PRs and detect transitions into their watch
 * files (master design §1 + §3). No delivery: detected transitions accumulate
 * in `pending` for the drain increment. The caller holds ownership of the
 * watch directory; a non-owner must not call this. Each watch-file mutation
 * runs under the PR's `PathMutexRegistry` lock (the view-set's state read is a
 * non-authoritative pre-check outside the lock); a read error other than
 * absent/invalid skips the PR for the tick (fail closed).
 */
export async function observeWorkspacePrBindings(
  bindings: readonly SessionPrBindingSummary[],
  deps: PrWatchObservationDeps,
  options: ObserveWorkspacePrBindingsOptions = {},
): Promise<ObserveWorkspacePrBindingsResult> {
  const log = deps.log ?? (() => {});
  const now = deps.now ?? Date.now;
  const resolveActionsFailure =
    deps.viewActionsJobFailure ?? fetchGitHubActionsJobFailure;
  const batchView =
    deps.viewPullRequestsBatch ??
    (deps.viewPullRequest === undefined ||
    deps.viewPullRequest === fetchGitHubPullRequestView
      ? fetchGitHubPullRequestViewsBatch
      : undefined);
  const singleView = deps.viewPullRequest ?? fetchGitHubPullRequestView;
  const batchComments =
    deps.viewCommentActivitiesBatch ??
    (deps.viewCommentActivity === fetchGitHubPullRequestCommentActivity
      ? fetchGitHubPullRequestCommentActivitiesBatch
      : undefined);
  const rateLimitedScopes = options.rateLimitedScopes ?? new Set<string>();
  const failureScope = (target: ViewTarget) =>
    rateLimitScopeKey(target.identity.host, deps.env);
  const failureRecord = (target: ViewTarget) => {
    const record = deps.viewFailures?.get(target.key);
    if (!record) return undefined;
    const scope = failureScope(target);
    if (record.byScope) {
      return record.byScope[scope];
    }
    return record.scope === undefined || record.scope === scope
      ? record
      : undefined;
  };
  const clearViewFailure = (target: ViewTarget): void => {
    const record = deps.viewFailures?.get(target.key);
    if (!record) return;
    const scope = failureScope(target);
    if (!record.byScope) {
      if (record.scope === undefined || record.scope === scope) {
        deps.viewFailures?.delete(target.key);
      }
      return;
    }
    delete record.byScope[scope];
    const remaining = Object.entries(record.byScope);
    if (remaining.length === 0) {
      deps.viewFailures?.delete(target.key);
      return;
    }
    const [nextScope, nextEntry] = remaining[0]!;
    record.scope = nextScope;
    record.count = nextEntry.count;
    record.warned = nextEntry.warned;
    record.lastSeenAt = nextEntry.lastSeenAt;
    if (nextEntry.nextRetryAt !== undefined) {
      record.nextRetryAt = nextEntry.nextRetryAt;
    } else {
      delete record.nextRetryAt;
    }
  };
  const recordViewFailure = (
    target: ViewTarget,
    detail: string,
    errorClass: string,
    failureKind: PrWatchViewFailureKind,
  ): void => {
    const failedAt = now();
    const scope = failureScope(target);
    const existing = deps.viewFailures?.get(target.key);
    const byScope: NonNullable<PrWatchViewFailureStreak['byScope']> =
      existing?.byScope
        ? { ...existing.byScope }
        : existing
          ? {
              [existing.scope ?? scope]: {
                count: existing.count,
                warned: existing.warned,
                ...(existing.lastSeenAt !== undefined
                  ? { lastSeenAt: existing.lastSeenAt }
                  : {}),
                ...(existing.nextRetryAt !== undefined
                  ? { nextRetryAt: existing.nextRetryAt }
                  : {}),
              },
            }
          : {};
    const slot = byScope[scope]
      ? { ...byScope[scope]! }
      : { count: 0, warned: false };
    slot.count += 1;
    const backoffMs =
      deps.viewFailures !== undefined
        ? computeViewBackoffMs(failureKind, slot.count)
        : 0;
    if (backoffMs > 0) {
      slot.nextRetryAt = failedAt + backoffMs;
    } else {
      delete slot.nextRetryAt;
    }
    if (slot.count >= 2 && !slot.warned) {
      slot.warned = true;
      log(
        `PR watch: ${slot.count} consecutive view failures for ${target.identity.repo}#${target.identity.number} (${errorClass}); the PR gets no transitions until a view succeeds`,
      );
    }
    slot.lastSeenAt = failedAt;
    byScope[scope] = slot;
    deps.viewFailures?.set(target.key, {
      ...slot,
      scope,
      byScope,
    });
    const retryNote =
      backoffMs > 0 ? `; next retry in ${Math.round(backoffMs / 60_000)}m` : '';
    log(`${detail}${retryNote}`);
  };

  // Build the unique view set: open bound PRs plus closed PRs the listing
  // did not return; merged is terminal by the newest observation.
  const targets = new Map<string, ViewTarget>();
  for (const summary of bindings) {
    for (const entry of summary.prs) {
      const identity = prWatchIdentityFromUrl(entry.url);
      if (!identity) continue;
      const key = prWatchFileKey(identity);
      const linked =
        deps.linked?.keys.has(lifecyclePrKey(entry.url) ?? '') ?? false;
      const existingTarget = targets.get(key);
      if (existingTarget) {
        if (
          deps.linked?.urls.has(entry.url) &&
          !deps.linked.urls.has(existingTarget.url)
        ) {
          existingTarget.url = entry.url;
        }
        continue;
      }
      if (!deps.allowedHosts.has(normalizeWatchHost(identity.host))) {
        log(
          `PR watch: skipping binding on non-allowed host ${identity.host} for ${identity.repo}#${identity.number}`,
        );
        continue;
      }
      const events =
        deps.eventsForHost?.(normalizeWatchHost(identity.host)) ?? deps.events;
      const existing = await readPrWatchState(deps.watchDir, identity);
      if (existing.kind === 'error') {
        // Fail closed before spending a view: master §2 skips a PR whose
        // watch file cannot be read for the whole tick — no view, no write —
        // so a corrupt path cannot burn a view slot on every sweep.
        log(
          `PR watch: read error for ${existing.filePath}; skipping this tick: ${String(existing.error)}`,
        );
        continue;
      }
      const effectiveState =
        existing.kind === 'state' ? existing.state.state : entry.state;
      const nativeTracked = deps.nativeKeys?.has(key) ?? false;
      if (!linked && !nativeTracked && effectiveState === 'merged') continue;
      if (
        !linked &&
        !nativeTracked &&
        effectiveState === 'closed' &&
        options.listedKeys?.has(key)
      ) {
        // The slim listing observes a closed PR it returns; only a closed PR
        // outside the listing stays in the view rotation to catch a reopen.
        continue;
      }
      targets.set(key, { identity, key, url: entry.url, events });
    }
  }

  const all = [...targets.values()];
  const start = all.length === 0 ? 0 : (options.sweepStart ?? 0) % all.length;
  const rotated = [...all.slice(start), ...all.slice(0, start)];

  let consumed = 0;
  let observed = 0;
  let failed = 0;
  const acceptViewResult = (
    target: ViewTarget,
    scopeKey: string,
    result: FetchGitHubPullRequestViewResult,
  ): GitHubPullRequestView | undefined => {
    if (result.kind !== 'ok') {
      options.viewedThisTick?.add(target.key);
      failed += 1;
      const failureKind = classifyViewFailure(result);
      if (failureKind === 'rate_limited') {
        rateLimitedScopes.add(scopeKey);
      }
      const detailSuffix =
        result.kind === 'failed'
          ? `${result.kind} (${result.reason}, ${failureKind})`
          : result.kind;
      recordViewFailure(
        target,
        `PR watch: view unavailable for ${target.identity.repo}#${target.identity.number}: ${detailSuffix}`,
        result.kind === 'failed' ? result.reason : result.kind,
        failureKind,
      );
      return undefined;
    }
    // Identity check by host and number only: a renamed/transferred repository
    // (same host and number, different owner/repo) is accepted and logged.
    const viewIdentity = prWatchIdentityFromUrl(result.view.url);
    if (
      !viewIdentity ||
      normalizeWatchHost(viewIdentity.host) !==
        normalizeWatchHost(target.identity.host) ||
      viewIdentity.number !== target.identity.number
    ) {
      failed += 1;
      log(
        `PR watch: discarding view of ${result.view.url} for binding ${target.identity.repo}#${target.identity.number} (host or number mismatch)`,
      );
      return undefined;
    }
    if (viewIdentity.repo !== target.identity.repo) {
      log(
        `PR watch: ${target.identity.repo}#${target.identity.number} resolved to renamed repository ${viewIdentity.repo}; keeping the binding's own watch file`,
      );
    }
    return result.view;
  };

  const interpretCommentResult = (
    target: ViewTarget,
    scopeKey: string,
    commentResult: FetchGitHubPullRequestCommentActivityResult,
  ): ObservedCommentActivity | undefined => {
    if (commentResult.kind === 'ok') {
      if (commentResult.unresolvedReviewThreads === undefined) {
        log(
          `PR watch: comment response omitted reviewThreads for ${target.identity.repo}#${target.identity.number}; preserving previous freshness timestamp`,
        );
      }
      return {
        attentionReview: commentResult.attentionReview,
        latestComment: commentResult.latestComment ?? null,
        ...(commentResult.recentComments
          ? { recentComments: commentResult.recentComments }
          : {}),
        verification: commentResult.verification ?? null,
        ...(commentResult.reviewDecision !== undefined
          ? { reviewDecision: commentResult.reviewDecision }
          : {}),
        ...(commentResult.unresolvedReviewThreads !== undefined
          ? {
              unresolvedReviewThreads: commentResult.unresolvedReviewThreads,
            }
          : {}),
        ...(commentResult.unresolvedReviewThreadsTruncated
          ? { unresolvedReviewThreadsTruncated: true }
          : {}),
        ...(commentResult.reviewThreadsHasPreviousPage
          ? { reviewThreadsHasPreviousPage: true }
          : {}),
        ...(commentResult.unresolvedReviewThreadAuthors !== undefined
          ? {
              unresolvedReviewThreadAuthors:
                commentResult.unresolvedReviewThreadAuthors,
            }
          : {}),
        ...(commentResult.approvedBy !== undefined
          ? { approvedBy: commentResult.approvedBy }
          : {}),
        ...(commentResult.changesRequestedBy !== undefined
          ? { changesRequestedBy: commentResult.changesRequestedBy }
          : {}),
      };
    }
    const commentRateLimited =
      commentResult.kind === 'failed' &&
      isGitHubRateLimitMessage(commentResult.message);
    if (commentRateLimited) {
      rateLimitedScopes.add(scopeKey);
    }
    log(
      `PR watch: comment read unavailable for ${target.identity.repo}#${target.identity.number}: ${commentResult.kind}${commentRateLimited ? ' (rate_limited)' : ''}`,
    );
    return undefined;
  };

  const resolveVerifiedCiFailure = async (
    target: ViewTarget,
    scopeKey: string,
    viewData: GitHubPullRequestView,
    startedAt: number,
  ): Promise<PrWatchPendingEntry['ciFailure'] | undefined> => {
    const failureCandidate = viewData.singleActionsFailure;
    const viewIdentity = prWatchIdentityFromUrl(viewData.url);
    const preStem = prWatchStateFileStem(target.identity);
    const preSuppressed = isPrWatchTransitionSuppressed(
      options.suppressTransitionFiles,
      preStem,
    );
    const ciFailureSubscribed =
      !preSuppressed &&
      (target.events === undefined || target.events.has('ci_failure'));
    const targetHost = targetEndpointHost(target.url);
    if (
      failureCandidate === undefined ||
      !viewIdentity ||
      !ciFailureSubscribed ||
      targetHost === undefined ||
      failureCandidate.host !== targetHost ||
      viewIdentity.repo.toLowerCase() !== target.identity.repo.toLowerCase() ||
      options.signal?.aborted ||
      (options.deadline !== undefined && now() > options.deadline) ||
      rateLimitedScopes.has(scopeKey)
    ) {
      return undefined;
    }
    const preRead = await readPrWatchState(deps.watchDir, target.identity);
    const prev = preRead.kind === 'state' ? preRead.state : undefined;
    const isStale =
      prev?.observedAt !== undefined && startedAt < Date.parse(prev.observedAt);
    const nextCiActionable = resolveActionableFailingChecks(
      viewData.checks,
      viewData.failingChecks,
      viewData.failingChecksTotal,
    ).actionable;
    const prevCiActionable = resolveActionableFailingChecks(
      prev?.checks,
      prev?.failingChecks,
      prev?.failingChecksTotal,
    ).actionable;
    const isNewCiFailureEdge =
      prev !== undefined &&
      prev.headSha !== undefined &&
      !isStale &&
      nextCiActionable &&
      !(prev.ciFired ?? []).includes(viewData.headSha) &&
      !(prev.headSha === viewData.headSha && prevCiActionable);
    if (!isNewCiFailureEdge) return undefined;
    try {
      deps.assertGenerationOpen?.();
      const jobResult = options.signal
        ? await resolveActionsFailure(
            failureCandidate,
            deps.watchDir,
            deps.env,
            { signal: options.signal },
          )
        : await resolveActionsFailure(
            failureCandidate,
            deps.watchDir,
            deps.env,
          );
      if (options.signal?.aborted) return undefined;
      if (jobResult.kind === 'ok') {
        return {
          ...jobResult.failure,
          endpoint: failureCandidate.host,
        };
      }
      if (jobResult.kind === 'ambiguous') {
        log(
          `PR watch: omitting CI failure identity for ${target.identity.repo}#${target.identity.number}: ${jobResult.reason}`,
        );
        return undefined;
      }
      const jobRateLimited =
        jobResult.kind === 'failed' &&
        isGitHubRateLimitMessage(jobResult.message);
      if (jobRateLimited) {
        rateLimitedScopes.add(scopeKey);
      }
      log(
        `PR watch: Actions job lookup unavailable for ${target.identity.repo}#${target.identity.number}: ${jobResult.kind}${jobRateLimited ? ' (rate_limited)' : ''}`,
      );
      return undefined;
    } catch (error) {
      if (options.signal?.aborted) return undefined;
      log(
        `PR watch: Actions job lookup failed for ${target.identity.repo}#${target.identity.number}: ${String(error)}`,
      );
      return undefined;
    }
  };

  const enrichWithWorkflowRunSupplements = async (
    target: ViewTarget,
    scopeKey: string,
    viewData: GitHubPullRequestView,
  ): Promise<GitHubPullRequestView> => {
    const fetchSupplements = deps.viewWorkflowRunSupplements;
    if (
      !fetchSupplements ||
      viewData.state !== 'open' ||
      options.signal?.aborted ||
      (options.deadline !== undefined && now() > options.deadline) ||
      rateLimitedScopes.has(scopeKey)
    ) {
      return viewData;
    }
    const crossRepoUnknownOnGithub =
      normalizeWatchHost(target.identity.host) === 'github.com' &&
      viewData.isCrossRepository === undefined;
    const checkApprovals =
      viewData.isCrossRepository === true || crossRepoUnknownOnGithub;
    const effectiveCrossRepository =
      viewData.isCrossRepository === true || crossRepoUnknownOnGithub
        ? true
        : viewData.isCrossRepository;
    let headMoved = false;
    let crossRepoSafetyReread = false;
    if (viewData.checks === 'passing' || checkApprovals) {
      const preRead = await readPrWatchState(deps.watchDir, target.identity);
      const prevState = preRead.kind === 'state' ? preRead.state : undefined;
      const prevHead = prevState?.headSha;
      headMoved = prevHead !== undefined && prevHead !== viewData.headSha;
      if (checkApprovals) {
        const storedAt =
          prevState?.detailObservedAt ??
          prevState?.watchFingerprint?.observedAt;
        const storedAtMs = storedAt ? Date.parse(storedAt) : Number.NaN;
        crossRepoSafetyReread =
          Number.isFinite(storedAtMs) &&
          now() - storedAtMs >= PR_WATCH_FINGERPRINT_REREAD_MS;
      }
    }
    const checkUnfinished =
      viewData.checks === 'none' ||
      viewData.checks === 'pending' ||
      headMoved ||
      crossRepoSafetyReread;
    if (!checkApprovals && !checkUnfinished) {
      return viewData;
    }
    try {
      deps.assertGenerationOpen?.();
      const result = options.signal
        ? await fetchSupplements(
            {
              url: viewData.url,
              headSha: viewData.headSha,
              ...(viewData.headRefName !== undefined
                ? { headRefName: viewData.headRefName }
                : {}),
              ...(viewData.headRepositoryOwner !== undefined
                ? { headRepositoryOwner: viewData.headRepositoryOwner }
                : {}),
              ...(effectiveCrossRepository !== undefined
                ? { isCrossRepository: effectiveCrossRepository }
                : {}),
              checkApprovals,
              checkUnfinished,
            },
            deps.watchDir,
            deps.env,
            { signal: options.signal },
          )
        : await fetchSupplements(
            {
              url: viewData.url,
              headSha: viewData.headSha,
              ...(viewData.headRefName !== undefined
                ? { headRefName: viewData.headRefName }
                : {}),
              ...(viewData.headRepositoryOwner !== undefined
                ? { headRepositoryOwner: viewData.headRepositoryOwner }
                : {}),
              ...(effectiveCrossRepository !== undefined
                ? { isCrossRepository: effectiveCrossRepository }
                : {}),
              checkApprovals,
              checkUnfinished,
            },
            deps.watchDir,
            deps.env,
          );
      if (options.signal?.aborted) return viewData;
      if (result.kind === 'rate_limited') {
        rateLimitedScopes.add(scopeKey);
        return viewData;
      }
      if (result.kind !== 'ok') return viewData;
      const { supplements } = result;
      if (
        supplements.approvalChecks.length === 0 &&
        supplements.unfinishedChecks.length === 0 &&
        !supplements.approvalLookupFailed &&
        !supplements.unfinishedLookupFailed
      ) {
        return viewData;
      }
      const baseEntries: GitHubPullRequestCheckEntry[] =
        viewData.checkEntries !== undefined
          ? viewData.checkEntries
          : synthesizeCheckEntries(observationFromView(viewData)).map(
              (entry) => ({
                name: entry.name,
                status: entry.status,
                ...(entry.required !== undefined
                  ? { required: entry.required }
                  : {}),
                ...(entry.url ? { url: entry.url } : {}),
                ...(entry.placeholder ? { placeholder: true } : {}),
              }),
            );
      const mergedEntries = mergeWorkflowRunSupplements(
        baseEntries,
        supplements,
      );
      const realApprovalNames = mergedEntries
        .filter(
          (entry) =>
            entry.placeholder !== true && entry.status === 'action-required',
        )
        .map((entry) => entry.name);
      const hasAddedPendingOrApproval =
        supplements.approvalLookupFailed ||
        supplements.unfinishedLookupFailed ||
        supplements.unfinishedChecks.length > 0 ||
        realApprovalNames.length > 0;
      const nextChecks =
        hasAddedPendingOrApproval &&
        (viewData.checks === 'none' || viewData.checks === 'passing')
          ? 'pending'
          : viewData.checks;
      return {
        ...viewData,
        checks: nextChecks,
        checkEntries: mergedEntries,
        ...(realApprovalNames.length > 0
          ? { awaitingApprovalChecks: realApprovalNames }
          : {}),
      };
    } catch (error) {
      if (!options.signal?.aborted) {
        log(
          `PR watch: workflow run supplement lookup failed for ${target.identity.repo}#${target.identity.number}: ${String(error)}`,
        );
      }
      return viewData;
    }
  };

  const persistObservedPrView = async (
    target: ViewTarget,
    scopeKey: string,
    rawViewData: GitHubPullRequestView,
    commentActivity: ObservedCommentActivity | undefined,
    startedAt: number,
    detectedAt: string,
    viewObservedAt: string,
    fingerprint?: GitHubPullRequestWatchFingerprint,
    commentsSkipped?: boolean,
  ): Promise<void> => {
    const viewData = await enrichWithWorkflowRunSupplements(
      target,
      scopeKey,
      rawViewData,
    );
    if (options.signal?.aborted) return;
    const verifiedCiFailure = await resolveVerifiedCiFailure(
      target,
      scopeKey,
      viewData,
      startedAt,
    );
    if (options.signal?.aborted) return;
    // A successful view ends the streak here, not after the state write: the
    // warning is about the view, and a read-only or slow-view tick that cannot
    // persist must not leave a warned streak permanently dark.
    clearViewFailure(target);
    const filePath = prWatchFilePath(deps.watchDir, target.identity);
    try {
      await deps.locks.runExclusive(filePath, async () => {
        const read = await readPrWatchState(deps.watchDir, target.identity);
        if (read.kind === 'error') {
          // Fail closed: leave the file and its pending entries intact.
          failed += 1;
          log(
            `PR watch: read error for ${filePath}; skipping this tick: ${String(read.error)}`,
          );
          return;
        }
        if (read.kind === 'invalid') {
          // Master §2: an invalid file initialises silently, but log it so a
          // lost baseline is distinguishable from a PR with no transitions.
          log(
            `PR watch: invalid watch file ${read.filePath}; re-initialising it`,
          );
        }
        const previous = read.kind === 'state' ? read.state : undefined;
        // A slow view can never roll the baseline back.
        if (
          previous?.observedAt !== undefined &&
          startedAt < Date.parse(previous.observedAt)
        ) {
          return;
        }
        const stem = prWatchStateFileStem(target.identity);
        const suppressed = isPrWatchTransitionSuppressed(
          options.suppressTransitionFiles,
          stem,
        );
        const needsSelfCommentCheck =
          Boolean(commentActivity?.latestComment) &&
          previous?.headSha !== undefined &&
          previous.commentsObservedAt !== undefined &&
          commentActivity?.latestComment?.id !== previous.latestComment?.id;
        const selfComments =
          needsSelfCommentCheck && deps.resolveSelfComments
            ? await Promise.resolve()
                .then(() => deps.resolveSelfComments!(target.identity))
                .catch(() => undefined)
            : undefined;
        const observation = observationFromView(
          viewData,
          commentActivity,
          verifiedCiFailure,
        );
        const detection = detectPrTransitions(
          target.identity,
          previous,
          selfComments
            ? {
                ...observation,
                selfLogins: selfComments.logins,
                selfCommentIds: selfComments.commentIds,
              }
            : observation,
          detectedAt,
          suppressed ? new Set() : target.events,
          deps.language,
          viewObservedAt,
        );
        if (
          (previous?.pending?.length ?? 0) + detection.transitions.length >
          PR_WATCH_PENDING_CAP
        ) {
          log(
            `PR watch: pending overflow for ${target.identity.repo}#${target.identity.number}; dropping the oldest entries (cap ${PR_WATCH_PENDING_CAP})`,
          );
        }
        if (options.intervalMs) {
          const summary = derivePrAttention(
            previous,
            detection.state,
            options.intervalMs,
            commentActivity?.attentionReview,
            verifiedCiFailure?.headSha === observation.headSha
              ? viewData.singleActionsFailure
                ? `ci:${verifiedCiFailure.runId}:job:${viewData.singleActionsFailure.jobId}`
                : `ci:${verifiedCiFailure.runId}:${verifiedCiFailure.runAttempt}`
              : undefined,
            commentsSkipped === true,
            viewData.singleActionsFailure?.headSha === observation.headSha
              ? {
                  runId: viewData.singleActionsFailure.runId,
                  jobId: viewData.singleActionsFailure.jobId,
                }
              : undefined,
          );
          if (summary) detection.state.inboxAttention = summary;
        }
        const commentsStable =
          !!previous?.commentsObservedAt &&
          !previous.unresolvedReviewThreadsTruncated &&
          commentActivity?.unresolvedReviewThreads !== undefined &&
          !commentActivity.unresolvedReviewThreadsTruncated &&
          !commentActivity.reviewThreadsHasPreviousPage &&
          (previous.unresolvedReviewThreads ?? 0) ===
            commentActivity.unresolvedReviewThreads &&
          JSON.stringify(previous.latestComment ?? null) ===
            JSON.stringify(commentActivity.latestComment);
        // Manual refresh and skipped lifecycle writes can advance the baseline
        // without updating the task. Persist the barrier with the sample.
        const commentsChangedAt =
          commentActivity && !commentsStable
            ? new Date(now()).toISOString()
            : previous?.commentsChangedAt;
        if (commentsChangedAt) {
          detection.state.commentsChangedAt = commentsChangedAt;
        }
        if (fingerprint !== undefined) {
          const hasCommentFetcher = Boolean(
            batchComments || deps.viewCommentActivity,
          );
          const commentsReadOk =
            commentActivity !== undefined &&
            commentActivity.unresolvedReviewThreads !== undefined;
          const storedFp: PrWatchStoredFingerprint = {
            status: fingerprint.status,
            remarks: fingerprint.remarks,
            // Preserve the previous comment-reread clock when comments were
            // deliberately skipped so frequent status updates never postpone
            // the 30-minute review-thread edit safety reread.
            observedAt:
              commentsSkipped === true &&
              previous?.watchFingerprint?.observedAt !== undefined
                ? previous.watchFingerprint.observedAt
                : detectedAt,
            inFlight:
              fingerprint.inFlight ||
              detection.state.evalState?.checksPending === true,
            remarksComplete:
              viewData.state !== 'open' || !hasCommentFetcher
                ? true
                : commentsSkipped === true
                  ? (previous?.watchFingerprint?.remarksComplete ?? true)
                  : commentsReadOk,
          };
          detection.state.watchFingerprint = storedFp;
        }
        await writePrWatchState(
          deps.watchDir,
          target.identity,
          detection.state,
        );
        // Only a persisted refresh retires the key: a failed or skipped view
        // leaves it suppressed for the next tick.
        options.suppressTransitionFiles?.delete(stem);
        options.viewedThisTick?.add(target.key);
        observed += 1;
        if (
          !options.signal?.aborted &&
          lifecyclePrKey(target.url) === lifecyclePrKey(viewData.url)
        ) {
          // When fingerprint matching skipped the comment query, forward the
          // still-current persisted comment state so native watches in another
          // workspace or freshly registered intents do not miss remarks.
          const autofixObservation: PrWatchObservation =
            commentsSkipped === true &&
            commentActivity === undefined &&
            detection.state.commentsObservedAt !== undefined
              ? {
                  ...observation,
                  latestComment: detection.state.latestComment ?? null,
                  unresolvedReviewThreads:
                    detection.state.unresolvedReviewThreads ?? 0,
                  ...(detection.state.unresolvedReviewThreadsTruncated
                    ? { unresolvedReviewThreadsTruncated: true }
                    : {}),
                  ...(detection.state.unresolvedReviewThreadAuthors !==
                  undefined
                    ? {
                        unresolvedReviewThreadAuthors:
                          detection.state.unresolvedReviewThreadAuthors.map(
                            (entry) => ({ ...entry }),
                          ),
                      }
                    : {}),
                  ...(detection.state.unresolvedReviewThreadAuthorsTotal !==
                  undefined
                    ? {
                        unresolvedReviewThreadAuthorsTotal:
                          detection.state.unresolvedReviewThreadAuthorsTotal,
                      }
                    : {}),
                  ...(detection.state.approvedBy !== undefined
                    ? { approvedBy: [...detection.state.approvedBy] }
                    : {}),
                  ...(detection.state.approvedByTotal !== undefined
                    ? { approvedByTotal: detection.state.approvedByTotal }
                    : {}),
                  ...(detection.state.changesRequestedBy !== undefined
                    ? {
                        changesRequestedBy: [
                          ...detection.state.changesRequestedBy,
                        ],
                      }
                    : {}),
                  ...(detection.state.changesRequestedByTotal !== undefined
                    ? {
                        changesRequestedByTotal:
                          detection.state.changesRequestedByTotal,
                      }
                    : {}),
                  ...(detection.state.reviewDecision !== undefined
                    ? { reviewDecision: detection.state.reviewDecision }
                    : {}),
                }
              : observation;
          await deps
            .onAutofixObservation?.(target.url, autofixObservation, startedAt)
            .catch((error) =>
              log(`Native watch unavailable: ${String(error)}`),
            );
        }
        if (
          !suppressed &&
          !options.signal?.aborted &&
          deps.linked?.keys.has(lifecyclePrKey(target.url) ?? '') &&
          lifecyclePrKey(target.url) === lifecyclePrKey(viewData.url)
        ) {
          await deps.linked
            .apply(
              viewData,
              startedAt,
              commentsStable,
              previous?.headSha === undefined ||
                !!detection.state.pending?.length,
              commentsChangedAt ? Date.parse(commentsChangedAt) : undefined,
            )
            .catch(() => log('PR watch: lifecycle update skipped'));
        }
        if (
          commentActivity !== undefined &&
          commentActivity.unresolvedReviewThreads !== undefined
        ) {
          options.onCommentsObserved?.(target.key);
        }
      });
    } catch (error) {
      failed += 1;
      log(
        `PR watch: write failed for ${target.identity.repo}#${target.identity.number}: ${String(error)}`,
      );
    }
  };

  const persistCommentOnlyUpdate = async (
    target: ViewTarget,
    commentActivity: ObservedCommentActivity,
    fingerprint: GitHubPullRequestWatchFingerprint,
    startedAt: number,
    detectedAt: string,
  ): Promise<void> => {
    clearViewFailure(target);
    const filePath = prWatchFilePath(deps.watchDir, target.identity);
    try {
      await deps.locks.runExclusive(filePath, async () => {
        const read = await readPrWatchState(deps.watchDir, target.identity);
        if (read.kind !== 'state') return;
        const previous = read.state;
        if (
          previous.observedAt !== undefined &&
          startedAt < Date.parse(previous.observedAt)
        ) {
          return;
        }
        const normalizedThreads =
          commentActivity.unresolvedReviewThreads !== undefined &&
          Number.isFinite(commentActivity.unresolvedReviewThreads) &&
          commentActivity.unresolvedReviewThreads >= 0
            ? Math.min(
                Math.floor(commentActivity.unresolvedReviewThreads),
                10_000,
              )
            : undefined;
        const nextUnresolved =
          normalizedThreads !== undefined
            ? normalizedThreads > 0
              ? normalizedThreads
              : undefined
            : previous.unresolvedReviewThreads;
        const threadsTruncated =
          commentActivity.unresolvedReviewThreadsTruncated === true ||
          commentActivity.reviewThreadsHasPreviousPage === true;
        const nextTruncated =
          normalizedThreads !== undefined
            ? threadsTruncated
              ? true
              : undefined
            : previous.unresolvedReviewThreadsTruncated;
        let nextApprovedBy = previous.approvedBy;
        let nextApprovedTotal = previous.approvedByTotal;
        if (commentActivity.approvedBy !== undefined) {
          const clean = sanitizeReviewerLogins(commentActivity.approvedBy);
          nextApprovedBy = clean.slice(
            0,
            SESSION_PR_ACTIVITY_APPROVED_BY_LIMIT,
          );
          nextApprovedTotal =
            clean.length > nextApprovedBy.length
              ? Math.min(clean.length, 10_000)
              : undefined;
        }
        let nextChangesRequestedBy = previous.changesRequestedBy;
        let nextChangesRequestedTotal = previous.changesRequestedByTotal;
        if (commentActivity.changesRequestedBy !== undefined) {
          const clean = sanitizeReviewerLogins(
            commentActivity.changesRequestedBy,
          );
          nextChangesRequestedBy = clean.slice(
            0,
            SESSION_PR_ACTIVITY_CHANGES_REQUESTED_BY_LIMIT,
          );
          nextChangesRequestedTotal =
            clean.length > nextChangesRequestedBy.length
              ? Math.min(clean.length, 10_000)
              : undefined;
        }
        let nextUnresolvedThreadAuthors =
          previous.unresolvedReviewThreadAuthors?.map((entry) => ({
            ...entry,
          }));
        let nextUnresolvedThreadAuthorsTotal =
          previous.unresolvedReviewThreadAuthorsTotal;
        if (normalizedThreads !== undefined) {
          if (
            nextUnresolved !== undefined &&
            commentActivity.unresolvedReviewThreadAuthors !== undefined
          ) {
            const clean = sanitizeUnresolvedReviewThreadAuthors(
              commentActivity.unresolvedReviewThreadAuthors,
            );
            nextUnresolvedThreadAuthors =
              clean.length > 0
                ? clean.slice(
                    0,
                    SESSION_PR_ACTIVITY_UNRESOLVED_THREAD_AUTHORS_LIMIT,
                  )
                : undefined;
            nextUnresolvedThreadAuthorsTotal =
              nextUnresolvedThreadAuthors !== undefined &&
              clean.length > nextUnresolvedThreadAuthors.length
                ? Math.min(clean.length, 10_000)
                : undefined;
          } else {
            nextUnresolvedThreadAuthors = undefined;
            nextUnresolvedThreadAuthorsTotal = undefined;
          }
        }
        const commentsStable =
          !!previous.commentsObservedAt &&
          !previous.unresolvedReviewThreadsTruncated &&
          commentActivity.unresolvedReviewThreads !== undefined &&
          !commentActivity.unresolvedReviewThreadsTruncated &&
          !commentActivity.reviewThreadsHasPreviousPage &&
          (previous.unresolvedReviewThreads ?? 0) ===
            commentActivity.unresolvedReviewThreads &&
          JSON.stringify(previous.latestComment ?? null) ===
            JSON.stringify(commentActivity.latestComment);
        const commentsChangedAt = !commentsStable
          ? new Date(now()).toISOString()
          : previous.commentsChangedAt;

        const suppressed = isPrWatchTransitionSuppressed(
          options.suppressTransitionFiles,
          prWatchStateFileStem(target.identity),
        );
        const needsSelfCommentCheck =
          Boolean(commentActivity.latestComment) &&
          previous.headSha !== undefined &&
          previous.commentsObservedAt !== undefined &&
          commentActivity.latestComment?.id !== previous.latestComment?.id;
        const selfComments =
          needsSelfCommentCheck && deps.resolveSelfComments
            ? await Promise.resolve()
                .then(() => deps.resolveSelfComments!(target.identity))
                .catch(() => undefined)
            : undefined;
        const effectiveEvents = suppressed
          ? new Set<PrTransitionType>()
          : (target.events ?? PR_TRANSITION_TYPES);
        const commentUpdate = applyReviewAndCommentTransitions(
          {
            identity: target.identity,
            previous,
            state: previous.state ?? 'open',
            headSha: previous.headSha,
            reviewDecision: commentActivity.reviewDecision,
            unresolvedReviewThreads: normalizedThreads,
            unresolvedReviewThreadsTruncated: threadsTruncated,
            hasCommentObservation: normalizedThreads !== undefined,
            latestComment: commentActivity.latestComment,
            recentComments: commentActivity.recentComments,
            detectedAt,
            language: deps.language,
            ...(selfComments
              ? {
                  selfLogins: selfComments.logins,
                  selfCommentIds: selfComments.commentIds,
                }
              : {}),
          },
          suppressed ? new Set() : target.events,
          PR_TRANSITION_TYPES,
          PR_WATCH_PENDING_CAP,
        );

        const baseEval =
          previous.evalState ??
          seedEvalStateFromPrevious(previous, detectedAt, previous.state);
        const verificationUpdate = evaluatePrWatchVerification({
          watch: baseEval,
          nextHeadSha: previous.headSha,
          detailVerification: evalVerificationFromSession(
            commentActivity.verification,
          ),
        });
        let pending = commentUpdate.pending;
        let addedCount = commentUpdate.added.length;
        if (
          verificationUpdate.change !== undefined &&
          effectiveEvents.has('ci_failure')
        ) {
          const appended = appendDeduplicatedPendingEntries(
            pending,
            previous.delivered,
            [
              buildVerificationFailedTransition(
                target.identity,
                verificationUpdate.change,
                detectedAt,
                deps.language,
              ),
            ],
            PR_WATCH_PENDING_CAP,
          );
          pending = appended.pending;
          addedCount += appended.added.length;
        }
        if (
          (previous.pending?.length ?? 0) + addedCount >
          PR_WATCH_PENDING_CAP
        ) {
          log(
            `PR watch: pending overflow for ${target.identity.repo}#${target.identity.number}; dropping the oldest entries (cap ${PR_WATCH_PENDING_CAP})`,
          );
        }

        const nextState: PrWatchState = {
          ...previous,
          observedAt: detectedAt,
          headObservedAt:
            previous.headSha === fingerprint.headSha
              ? (previous.headObservedAt ?? detectedAt)
              : detectedAt,
          ...(normalizedThreads !== undefined
            ? { commentsObservedAt: detectedAt }
            : {}),
          ...(commentsChangedAt !== undefined ? { commentsChangedAt } : {}),
          watchFingerprint: {
            status: fingerprint.status,
            remarks: fingerprint.remarks,
            observedAt: detectedAt,
            inFlight:
              fingerprint.inFlight ||
              previous.evalState?.checksPending === true,
            remarksComplete: normalizedThreads !== undefined,
          },
        };
        if (pending.length > 0) {
          nextState.pending = pending;
        } else {
          delete nextState.pending;
        }
        const nextEvalState: PrWatchEvalState = { ...baseEval };
        if (verificationUpdate.nextVerification !== undefined) {
          nextEvalState.verification = verificationUpdate.nextVerification;
        } else {
          delete nextEvalState.verification;
        }
        if (
          verificationUpdate.nextVerificationFailureReportedHeadSha !==
          undefined
        ) {
          nextEvalState.verificationFailureReportedHeadSha =
            verificationUpdate.nextVerificationFailureReportedHeadSha;
        } else {
          delete nextEvalState.verificationFailureReportedHeadSha;
        }
        if (
          verificationUpdate.nextVerificationFailureReportedHeads !== undefined
        ) {
          nextEvalState.verificationFailureReportedHeads = [
            ...verificationUpdate.nextVerificationFailureReportedHeads,
          ];
        } else {
          delete nextEvalState.verificationFailureReportedHeads;
        }
        nextState.evalState = nextEvalState;
        if (commentActivity.reviewDecision === null) {
          delete nextState.reviewDecision;
        } else if (commentActivity.reviewDecision !== undefined) {
          nextState.reviewDecision = commentActivity.reviewDecision;
        }
        if (commentActivity.verification === null) {
          delete nextState.verification;
        } else if (commentActivity.verification !== undefined) {
          nextState.verification = { ...commentActivity.verification };
        }
        if (commentActivity.latestComment === null) {
          delete nextState.latestComment;
        } else {
          nextState.latestComment = { ...commentActivity.latestComment };
        }
        if (nextUnresolved !== undefined) {
          nextState.unresolvedReviewThreads = nextUnresolved;
        } else {
          delete nextState.unresolvedReviewThreads;
        }
        if (nextTruncated === true) {
          nextState.unresolvedReviewThreadsTruncated = true;
        } else {
          delete nextState.unresolvedReviewThreadsTruncated;
        }
        if (nextUnresolvedThreadAuthors !== undefined) {
          nextState.unresolvedReviewThreadAuthors = nextUnresolvedThreadAuthors;
        } else {
          delete nextState.unresolvedReviewThreadAuthors;
        }
        if (nextUnresolvedThreadAuthorsTotal !== undefined) {
          nextState.unresolvedReviewThreadAuthorsTotal =
            nextUnresolvedThreadAuthorsTotal;
        } else {
          delete nextState.unresolvedReviewThreadAuthorsTotal;
        }
        if (nextApprovedBy !== undefined) {
          nextState.approvedBy = nextApprovedBy;
        }
        if (nextApprovedTotal !== undefined) {
          nextState.approvedByTotal = nextApprovedTotal;
        } else {
          delete nextState.approvedByTotal;
        }
        if (nextChangesRequestedBy !== undefined) {
          nextState.changesRequestedBy = nextChangesRequestedBy;
        }
        if (nextChangesRequestedTotal !== undefined) {
          nextState.changesRequestedByTotal = nextChangesRequestedTotal;
        } else {
          delete nextState.changesRequestedByTotal;
        }

        const summary =
          options.intervalMs &&
          derivePrAttention(
            previous,
            nextState,
            options.intervalMs,
            commentActivity.attentionReview,
            previous.inboxAttention?.reasons.find((r) => r.kind === 'ci')?.key,
          );
        if (summary) nextState.inboxAttention = summary;
        else delete nextState.inboxAttention;
        await writePrWatchState(deps.watchDir, target.identity, nextState);
        options.viewedThisTick?.add(target.key);
        observed += 1;
        if (normalizedThreads !== undefined) {
          options.onCommentsObserved?.(target.key);
        }
      });
    } catch (error) {
      failed += 1;
      log(
        `PR watch: comment-only write failed for ${target.identity.repo}#${target.identity.number}: ${String(error)}`,
      );
    }
  };

  const renewQuietAttention = async (
    target: ViewTarget,
    fingerprint: GitHubPullRequestWatchFingerprint,
    nowMs: number,
    intervalMs: number,
  ): Promise<void> => {
    const filePath = prWatchFilePath(deps.watchDir, target.identity);
    await deps.locks.runExclusive(filePath, async () => {
      const read = await readPrWatchState(deps.watchDir, target.identity);
      if (read.kind !== 'state') return;
      const state = read.state;
      const attention = state.inboxAttention;
      if (
        fingerprint.state !== 'open' ||
        !attention?.complete ||
        attention.headSha !== fingerprint.headSha ||
        state.headSha !== fingerprint.headSha ||
        state.watchFingerprint?.status !== fingerprint.status ||
        state.watchFingerprint?.remarks !== fingerprint.remarks ||
        !attention.reasons.some(
          (reason) => reason.kind === 'review' && reason.state === 'waiting',
        ) ||
        Date.parse(attention.validUntil) > nowMs + intervalMs
      ) {
        return;
      }
      await writePrWatchState(deps.watchDir, target.identity, {
        ...state,
        inboxAttention: {
          ...attention,
          observedAt: new Date(nowMs).toISOString(),
          validUntil: new Date(nowMs + 2 * intervalMs).toISOString(),
        },
      });
    });
  };

  let stopped = false;
  const canStart = () => {
    if (
      stopped ||
      options.signal?.aborted ||
      (options.deadline !== undefined && now() > options.deadline)
    )
      return false;
    try {
      deps.assertGenerationOpen?.();
      return true;
    } catch {
      stopped = true;
      log('PR watch: workspace generation retired');
      return false;
    }
  };
  const onUntrustedPublisher = (login: string) => {
    // One attacker-controlled marker comment is re-parsed on every sweep; warn
    // once per (watch dir, login) so identical lines cannot flood the log
    // rotation. The cap bounds memory if an attacker rotates identities.
    const key = `${deps.watchDir}|${login}`;
    if (untrustedPublisherSeen.has(key)) return;
    if (untrustedPublisherSeen.size >= UNTRUSTED_PUBLISHER_SEEN_CAP) {
      untrustedPublisherSeen.clear();
    }
    untrustedPublisherSeen.add(key);
    log(
      `PR watch: ignoring qwen-triage:verify comment from untrusted publisher ${login}`,
    );
  };
  const batchOptions = {
    signal: options.signal,
    canStart,
    onUntrustedPublisher,
  };
  const remaining = new Set(rotated);
  let dispatched = 0;

  // S3: Batched lightweight GraphQL watch fingerprint pre-check (25/batch).
  // Runs only when a fingerprint fetcher is wired (production via pr-watch-deps
  // or explicit tests); unit tests that only stub viewPullRequest(sBatch) keep
  // their exact call shape.
  const fingerprintsByKey = new Map<
    string,
    GitHubPullRequestWatchFingerprint
  >();
  const skipCommentsForKey = new Set<string>();
  const commentsOnlyQueue: Array<{
    target: ViewTarget;
    scopeKey: string;
    fingerprint: GitHubPullRequestWatchFingerprint;
  }> = [];

  const batchFingerprints = deps.viewWatchFingerprintsBatch;
  if (batchFingerprints && remaining.size > 0 && canStart()) {
    const probeRemaining = new Set<ViewTarget>();
    const probeSelected = new Set<string>();
    for (const target of remaining) {
      if (probeRemaining.size >= PR_WATCH_VIEW_CAP) break;
      const retry = failureRecord(target)?.nextRetryAt;
      if (
        (options.viewedThisTick?.has(target.key) &&
          !deps.nativeKeys?.has(target.key) &&
          !deps.linked?.keys.has(lifecyclePrKey(target.url) ?? '')) ||
        (retry !== undefined && now() < retry) ||
        rateLimitedScopes.has(rateLimitScopeKey(target.identity.host, deps.env))
      ) {
        remaining.delete(target);
        continue;
      }
      probeSelected.add(target.key);
      probeRemaining.add(target);
    }

    while (probeRemaining.size > 0 && !stopped && canStart()) {
      const probeChunk: ViewTarget[] = [];
      let probeGroupKey: string | undefined;
      for (const target of probeRemaining) {
        if (
          rateLimitedScopes.has(
            rateLimitScopeKey(target.identity.host, deps.env),
          )
        ) {
          probeRemaining.delete(target);
          remaining.delete(target);
          continue;
        }
        const targetGroup = batchTargetGroupKey(target);
        if (probeGroupKey === undefined || targetGroup === probeGroupKey) {
          probeGroupKey ??= targetGroup;
          probeChunk.push(target);
          probeRemaining.delete(target);
        }
        if (probeChunk.length === GITHUB_PR_WATCH_FINGERPRINT_BATCH_SIZE) break;
      }
      if (probeChunk.length === 0) break;

      let fpResults: Map<string, FetchGitHubPullRequestWatchFingerprintResult>;
      try {
        deps.assertGenerationOpen?.();
        fpResults = await batchFingerprints(
          probeChunk.map((item) => item.url),
          deps.watchDir,
          deps.env,
          batchOptions,
        );
      } catch (error) {
        if (!options.signal?.aborted) {
          log(
            `PR watch: fingerprint batch failed; falling back to full views: ${String(error)}`,
          );
        }
        break;
      }
      if (options.signal?.aborted) break;

      const probeNowMs = now();
      for (const target of probeChunk) {
        const scopeKey = rateLimitScopeKey(target.identity.host, deps.env);
        const fpResult = fpResults.get(target.url);
        if (!fpResult) continue;
        if (fpResult.kind === 'failed') {
          if (isGitHubRateLimitMessage(fpResult.message)) {
            rateLimitedScopes.add(scopeKey);
            remaining.delete(target);
          }
          continue;
        }
        if (fpResult.kind !== 'ok') continue;

        fingerprintsByKey.set(target.key, fpResult.fingerprint);
        const stem = prWatchStateFileStem(target.identity);
        const suppressed = isPrWatchTransitionSuppressed(
          options.suppressTransitionFiles,
          stem,
        );
        const read = await readPrWatchState(deps.watchDir, target.identity);
        if (read.kind === 'error') continue;
        const previous = read.kind === 'state' ? read.state : undefined;
        const plan = planPrWatchRead(
          previous,
          fpResult.fingerprint,
          suppressed,
          probeNowMs,
        );
        const isLinked = Boolean(
          deps.linked?.keys.has(lifecyclePrKey(target.url) ?? ''),
        );
        // A native watch advances its observedAt and delivers comment signals
        // only through the full-view observation hook, so its quiet and
        // comment-only fast paths would stale its health or drop the signal.
        const detail =
          plan.detail || (deps.nativeKeys?.has(target.key) ?? false);
        if (!detail && !plan.comments) {
          if (previous?.inboxAttention && options.intervalMs) {
            try {
              await renewQuietAttention(
                target,
                fpResult.fingerprint,
                probeNowMs,
                options.intervalMs,
              );
            } catch (error) {
              log(
                `PR watch: attention renewal failed for ${target.identity.repo}#${target.identity.number}: ${String(error)}`,
              );
            }
          }
          remaining.delete(target);
          consumed += 1;
          clearViewFailure(target);
          options.viewedThisTick?.add(target.key);
        } else if (!detail && plan.comments && !isLinked) {
          remaining.delete(target);
          commentsOnlyQueue.push({
            target,
            scopeKey,
            fingerprint: fpResult.fingerprint,
          });
        } else if (detail && !plan.comments) {
          skipCommentsForKey.add(target.key);
        }
      }
    }

    // Fingerprint responses already decided every selected target. Targets
    // outside this tick's probe window stay in rotation for the next tick
    // instead of falling through to full views.
    for (const target of [...remaining]) {
      if (!probeSelected.has(target.key)) remaining.delete(target);
    }

    // Serve comments-only PRs without spending a full PR view request,
    // grouped per repository so rate-limiting one host never skips another.
    if (commentsOnlyQueue.length > 0 && !options.signal?.aborted) {
      const commentSize = batchComments
        ? GITHUB_PR_COMMENT_ACTIVITY_BATCH_SIZE
        : 1;
      const singleComment = deps.viewCommentActivity;
      const startedAt = now();
      const detectedAt = new Date(startedAt).toISOString();
      if (!batchComments && !singleComment) {
        for (const item of commentsOnlyQueue) {
          consumed += 1;
          options.viewedThisTick?.add(item.target.key);
        }
      } else {
        const grouped = new Map<string, typeof commentsOnlyQueue>();
        for (const item of commentsOnlyQueue) {
          const groupKey = batchTargetGroupKey(item.target);
          const list = grouped.get(groupKey) ?? [];
          list.push(item);
          grouped.set(groupKey, list);
        }
        for (const groupItems of grouped.values()) {
          for (
            let offset = 0;
            offset < groupItems.length && canStart();
            offset += commentSize
          ) {
            const entries = groupItems
              .slice(offset, offset + commentSize)
              .filter((entry) => !rateLimitedScopes.has(entry.scopeKey));
            if (entries.length === 0) continue;
            const { target } = entries[0]!;
            try {
              let comments: Map<
                string,
                FetchGitHubPullRequestCommentActivityResult
              >;
              if (batchComments) {
                comments = await batchComments(
                  entries.map((e) => e.target.url),
                  deps.watchDir,
                  deps.env,
                  batchOptions,
                );
              } else if (singleComment) {
                const result = await singleComment(
                  target.url,
                  deps.watchDir,
                  deps.env,
                  { signal: options.signal, onUntrustedPublisher },
                );
                comments = new Map([[target.url, result]]);
              } else {
                break;
              }
              if (options.signal?.aborted) break;
              for (const entry of entries) {
                consumed += 1;
                const result = comments.get(entry.target.url);
                if (
                  !result ||
                  (result.kind !== 'ok' &&
                    rateLimitedScopes.has(entry.scopeKey))
                ) {
                  continue;
                }
                const activity = interpretCommentResult(
                  entry.target,
                  entry.scopeKey,
                  result,
                );
                if (activity) {
                  await persistCommentOnlyUpdate(
                    entry.target,
                    activity,
                    entry.fingerprint,
                    startedAt,
                    detectedAt,
                  );
                }
              }
            } catch (error) {
              if (options.signal?.aborted) break;
              log(
                `PR watch: comment-only read failed for ${target.identity.repo}#${target.identity.number}: ${String(error)}`,
              );
            }
          }
        }
      }
    }
  }

  while (remaining.size && dispatched < PR_WATCH_VIEW_CAP && !stopped) {
    const chunk: ViewTarget[] = [];
    let chunkKey: string | undefined;
    let slots = PR_WATCH_VIEW_CAP - dispatched;
    for (const target of remaining) {
      const retry = failureRecord(target)?.nextRetryAt;
      if (
        (options.viewedThisTick?.has(target.key) &&
          !deps.nativeKeys?.has(target.key) &&
          !deps.linked?.keys.has(lifecyclePrKey(target.url) ?? '')) ||
        (retry !== undefined && now() < retry) ||
        rateLimitedScopes.has(rateLimitScopeKey(target.identity.host, deps.env))
      ) {
        remaining.delete(target);
        continue;
      }
      const targetKey = batchTargetGroupKey(target);
      if (chunkKey === undefined || targetKey === chunkKey) {
        chunkKey ??= targetKey;
        chunk.push(target);
        remaining.delete(target);
      }
      if (
        !batchView ||
        chunk.length === GITHUB_PR_VIEW_BATCH_SIZE ||
        --slots === 0
      )
        break;
    }
    if (
      !chunk.length ||
      options.signal?.aborted ||
      (options.deadline !== undefined && now() > options.deadline)
    )
      break;
    const first = chunk[0];
    const startedAt = now();
    const detectedAt = new Date(startedAt).toISOString();
    let batchResults: Map<string, FetchGitHubPullRequestViewResult>;
    let viewStarted = false;
    try {
      deps.assertGenerationOpen?.();
      viewStarted = true;
      dispatched += chunk.length;
      const chunkUrls = chunk.map((item) => item.url);
      if (batchView) {
        batchResults = await batchView(
          chunkUrls,
          deps.watchDir,
          deps.env,
          batchOptions,
        );
      } else {
        const result = options.signal
          ? await singleView(first.url, deps.watchDir, deps.env, {
              signal: options.signal,
            })
          : await singleView(first.url, deps.watchDir, deps.env);
        batchResults = new Map([[first.url, result]]);
      }
    } catch (error) {
      if (options.signal?.aborted) break;
      if (!viewStarted) {
        failed += 1;
        log(
          `PR watch: view failed for ${first.identity.repo}#${first.identity.number}: ${String(error)}`,
        );
        // Generation retired: do not attempt further chunks with stale env.
        break;
      }
      for (const target of chunk) {
        consumed += 1;
        failed += 1;
        options.viewedThisTick?.add(target.key);
        recordViewFailure(
          target,
          `PR watch: view failed for ${target.identity.repo}#${target.identity.number}: ${String(error)}`,
          error instanceof Error ? error.name : typeof error,
          'transient',
        );
      }
      continue;
    }
    if (options.signal?.aborted) break;

    const viewObservedAt = new Date(now()).toISOString();
    const accepted: Array<{
      target: ViewTarget;
      scopeKey: string;
      viewData: GitHubPullRequestView;
    }> = [];
    for (const target of chunk) {
      if (options.signal?.aborted) break;
      const scopeKey = rateLimitScopeKey(target.identity.host, deps.env);
      const rawResult = batchResults.get(target.url);
      // Once a rate limit trips mid-chunk, skip repeated rate-limit results without
      // polluting their failure streaks or inflating `consumed`; preserve any
      // `ok` view already returned in the same response.
      if (
        !rawResult &&
        (stopped ||
          (options.deadline !== undefined && now() > options.deadline))
      )
        continue;
      if (
        rawResult?.kind === 'failed' &&
        classifyViewFailure(rawResult) === 'rate_limited' &&
        rateLimitedScopes.has(scopeKey)
      ) {
        continue;
      }
      consumed += 1;
      const result: FetchGitHubPullRequestViewResult = rawResult ?? {
        kind: 'failed',
        reason: 'gh_failed',
        message: 'missing pull request view result',
      };
      const viewData = acceptViewResult(target, scopeKey, result);
      if (viewData !== undefined) {
        accepted.push({ target, scopeKey, viewData });
      }
    }
    if (options.signal?.aborted) break;

    const commentsByKey = new Map<string, ObservedCommentActivity>();
    const openAccepted = accepted.filter(
      (entry) =>
        entry.viewData.state === 'open' &&
        !skipCommentsForKey.has(entry.target.key),
    );
    const commentSize = batchComments
      ? GITHUB_PR_COMMENT_ACTIVITY_BATCH_SIZE
      : 1;
    const singleComment = deps.viewCommentActivity;
    for (
      let offset = 0;
      offset < openAccepted.length && (batchComments || singleComment);
      offset += commentSize
    ) {
      const entries = openAccepted.slice(offset, offset + commentSize);
      const { target, scopeKey } = entries[0];
      if (rateLimitedScopes.has(scopeKey) || !canStart()) break;
      try {
        let comments: Map<string, FetchGitHubPullRequestCommentActivityResult>;
        if (batchComments)
          comments = await batchComments(
            entries.map((e) => e.target.url),
            deps.watchDir,
            deps.env,
            batchOptions,
          );
        else if (singleComment) {
          const result = await singleComment(
            target.url,
            deps.watchDir,
            deps.env,
            { signal: options.signal, onUntrustedPublisher },
          );
          comments = new Map([[target.url, result]]);
        } else break;
        if (options.signal?.aborted) break;
        for (const entry of entries) {
          const result = comments.get(entry.target.url);
          if (
            !result ||
            (result.kind !== 'ok' && rateLimitedScopes.has(scopeKey))
          )
            continue;
          const activity = interpretCommentResult(
            entry.target,
            scopeKey,
            result,
          );
          if (activity) commentsByKey.set(entry.target.key, activity);
        }
      } catch (error) {
        if (options.signal?.aborted) break;
        log(
          `PR watch: comment read failed for ${target.identity.repo}#${target.identity.number}: ${String(error)}`,
        );
      }
    }
    for (const entry of accepted) {
      if (options.signal?.aborted) break;
      await persistObservedPrView(
        entry.target,
        entry.scopeKey,
        entry.viewData,
        commentsByKey.get(entry.target.key),
        startedAt,
        detectedAt,
        viewObservedAt,
        fingerprintsByKey.get(entry.target.key),
        skipCommentsForKey.has(entry.target.key),
      );
    }
  }
  return { consumed, observed, failed };
}

export interface PrWatchObservationTickDeps {
  nativeIntents?: (signal: AbortSignal) => Promise<PrWatchState[]>;
  observeAutofix?: (
    runtime: WorkspaceRuntime,
    url: string,
    observation: PrWatchObservation,
    startedAt: number,
  ) => Promise<void>;
  lifecycle?: (
    runtime: WorkspaceRuntime,
    bindings: SessionPrBindingSummary[],
    coveragePartial: boolean,
  ) => Promise<LinkedObservation | undefined>;
  watchDir: string;
  locks: PathMutexRegistry;
  allowedHosts: ReadonlySet<string>;
  /**
   * Whether this daemon also runs prompt drain (default `true`). When `false`,
   * observation runs in its workspace-scoped UI directory, skips transition
   * recording/delivery, and prunes unbound watch files on complete scans.
   */
  drainEnabled?: boolean;
  /** Per-host subscription; see {@link PrWatchObservationDeps.eventsForHost}. */
  eventsForHost?: (host: string) => ReadonlySet<PrTransitionType>;
  viewPullRequest?: typeof fetchGitHubPullRequestView;
  viewActionsJobFailure?: typeof fetchGitHubActionsJobFailure;
  viewPullRequestsBatch?: typeof fetchGitHubPullRequestViewsBatch;
  viewCommentActivity?: typeof fetchGitHubPullRequestCommentActivity;
  viewCommentActivitiesBatch?: typeof fetchGitHubPullRequestCommentActivitiesBatch;
  viewWatchFingerprintsBatch?: typeof fetchGitHubPullRequestWatchFingerprintsBatch;
  viewWorkflowRunSupplements?: typeof fetchGitHubWorkflowRunSupplements;
  /** The language the detected summaries are persisted in. Absent is English. */
  language?: BoundPromptLanguage;
  resolveSelfComments?: PrWatchObservationDeps['resolveSelfComments'];
  /** Cleared at tick start so autofix lookups are shared per tick, not across ticks. */
  autofixLookupCache?: Pick<AutofixWatchLookupCache, 'clear'>;
  now?: () => number;
  log?: (message: string) => void;
}

export interface PrWatchObservationTickOptions {
  /** Refresh interval; the tick deadline is half of it. */
  intervalMs: number;
  /** Per-workspace rotating GitHub view offset, kept across ticks. */
  sweepOffsets: Map<string, number>;
  /**
   * Absolute tick-level deadline (master §1: tick start + half the interval).
   * The timer computes it when the tick starts, before the state refresh, so
   * a slow refresh cannot push the observation deadline past the interval.
   * Defaults to now() + intervalMs/2 when omitted.
   */
  deadline?: number;
  /**
   * PR keys the slim listing returned, per workspace cwd, carried from the
   * previous tick's refresh. The timer runs the observation before the
   * refresh, so the listing that produces these keys always runs after the
   * observation that consumes them; carrying them one tick is what lets a
   * closed PR the listing covered leave the view rotation.
   */
  listedKeysByWorkspace?: ReadonlyMap<string, ReadonlySet<string>>;
  /** Cross-tick failed-view streaks; see {@link PrWatchObservationDeps.viewFailures}. */
  viewFailures?: Map<string, PrWatchViewFailureStreak>;
  /**
   * True when the workspace registry has non-active (draining/transitioning)
   * entries omitted from `workspaces`. Mirrors `pr-watch-drain`'s coverage
   * guard so observation-only pruning never deletes another workspace's files.
   */
  coveragePartial?: boolean;
  /**
   * State-file stems still holding a pre-switch baseline in the newly selected
   * watch directory. Each stem is refreshed silently and removed on its own
   * first post-switch write, so changes from the gap are never replayed even
   * when a cap, deadline or failed view defers a key to a later tick.
   */
  suppressTransitionFiles?: Set<string>;
  /**
   * Invoked synchronously once ownership of `deps.watchDir` is claimed (before
   * any async view runs), so callers know this process owns the directory
   * while the tick is in flight without recording a `blocked` directory.
   */
  onClaimed?: () => void;
  /** Stops further workspace/PR views and cancels any in-flight `gh` child. */
  signal?: AbortSignal;
}

/**
 * One daemon PR-watch observation tick (master design §1): claim the watch
 * ownership, then observe each workspace's bound PRs under one tick-level
 * deadline, advancing the per-workspace rotating window and deduplicating a
 * PR viewed by an earlier workspace in the same tick. A daemon that does not
 * hold the owner record observes nothing. The caller passes the workspaces in
 * the tick's rotated order (trusted plus the untrusted primary). No delivery:
 * detected transitions accumulate in the watch files' `pending`.
 */
export async function runPrWatchObservationTick(
  workspaces: readonly WorkspaceRuntime[],
  deps: PrWatchObservationTickDeps,
  options: PrWatchObservationTickOptions,
): Promise<{ claimed: boolean; observed: number }> {
  const log = deps.log ?? (() => {});
  const now = deps.now ?? Date.now;
  deps.autofixLookupCache?.clear();
  const claim = await claimPrWatchOwnership(deps.watchDir, log);
  if (claim.kind === 'blocked') {
    // A non-owner views, writes, drains and deletes nothing.
    return { claimed: false, observed: 0 };
  }
  options.onClaimed?.();
  const deadline = options.deadline ?? now() + options.intervalMs / 2;
  const viewedThisTick = new Set<string>();
  const intents = await deps
    .nativeIntents?.(options.signal ?? new AbortController().signal)
    .catch(() => {
      log(
        'Native watch inventory unavailable; retaining normal PR observation',
      );
      return [];
    });
  const rateLimitedScopes = new Set<string>();
  const activeStateFiles = new Set<string>();
  let anyPartial = false;
  let observed = 0;
  for (const runtime of workspaces) {
    if (options.signal?.aborted) break;
    const bindings: SessionPrBindingSummary[] = [];
    let workspacePartial = false;
    try {
      if (await scanWorkspaceBindings(runtime, bindings)) {
        workspacePartial = true;
        anyPartial = true;
      }
    } catch (error) {
      anyPartial = true;
      log(
        `PR watch: bindings scan failed for ${runtime.workspaceCwd}: ${String(error)}`,
      );
      continue;
    }
    for (const summary of bindings) {
      for (const entry of summary.prs) {
        const identity = prWatchIdentityFromUrl(entry.url);
        if (identity) {
          activeStateFiles.add(
            path.basename(prWatchFilePath(deps.watchDir, identity)),
          );
        }
      }
    }
    const sweepStart = options.sweepOffsets.get(runtime.workspaceCwd) ?? 0;
    const linked = workspacePartial
      ? undefined
      : await deps
          .lifecycle?.(runtime, bindings, options.coveragePartial === true)
          .catch(() => {
            log('PR watch: lifecycle unavailable; keeping original schedules');
            return undefined;
          });
    const result = await observeWorkspacePrBindings(
      bindings,
      {
        linked,
        nativeKeys: runtime.trusted
          ? new Set(
              intents
                ?.filter(
                  (s) =>
                    s.autofix?.workspaceId === runtime.workspaceId &&
                    !s.autofix.disabled,
                )
                .map((s) => prWatchFileKey(s.pr)),
            )
          : undefined,
        onAutofixObservation: runtime.trusted
          ? deps.observeAutofix?.bind(undefined, runtime)
          : undefined,
        watchDir: deps.watchDir,
        locks: deps.locks,
        allowedHosts: deps.allowedHosts,
        eventsForHost: deps.eventsForHost,
        viewFailures: options.viewFailures,
        // Master §1: a workspace's own GH_TOKEN/GH_CONFIG_DIR applies to its
        // PRs, but the untrusted primary's views run with the daemon's own
        // environment (undefined → ghEnv falls back to process.env), so a
        // credential planted in its checkout never authenticates a request.
        env:
          runtime.primary && !runtime.trusted
            ? undefined
            : runtime.env.effectiveEnv,
        viewPullRequest: deps.viewPullRequest,
        ...(deps.viewActionsJobFailure
          ? { viewActionsJobFailure: deps.viewActionsJobFailure }
          : {}),
        ...(deps.viewPullRequestsBatch
          ? { viewPullRequestsBatch: deps.viewPullRequestsBatch }
          : {}),
        ...(deps.viewCommentActivity
          ? { viewCommentActivity: deps.viewCommentActivity }
          : {}),
        ...(deps.viewCommentActivitiesBatch
          ? { viewCommentActivitiesBatch: deps.viewCommentActivitiesBatch }
          : {}),
        ...(deps.viewWatchFingerprintsBatch
          ? { viewWatchFingerprintsBatch: deps.viewWatchFingerprintsBatch }
          : {}),
        ...(deps.viewWorkflowRunSupplements
          ? { viewWorkflowRunSupplements: deps.viewWorkflowRunSupplements }
          : {}),
        ...(deps.language ? { language: deps.language } : {}),
        ...(deps.resolveSelfComments
          ? { resolveSelfComments: deps.resolveSelfComments }
          : {}),
        assertGenerationOpen: () => runtime.generationGuard?.assertOpen(),
        now,
        log,
      },
      {
        sweepStart,
        intervalMs: options.intervalMs,
        deadline,
        viewedThisTick,
        rateLimitedScopes,
        listedKeys: options.listedKeysByWorkspace?.get(runtime.workspaceCwd),
        ...(options.suppressTransitionFiles
          ? { suppressTransitionFiles: options.suppressTransitionFiles }
          : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      },
    );
    options.sweepOffsets.set(
      runtime.workspaceCwd,
      sweepStart + result.consumed,
    );
    observed += result.observed;
  }
  // Observation-only daemons never run `pr-watch-drain`, so prune unbound
  // watch files here only when coverage is complete (matching drain's guard:
  // non-empty workspace list, no draining/transitioning entries, no partial
  // binding scan).
  const pruneBlocked =
    options.signal?.aborted === true ||
    anyPartial ||
    options.coveragePartial === true ||
    workspaces.length === 0;
  if (deps.drainEnabled === false && !pruneBlocked) {
    try {
      for (const fileName of await listPrWatchStateFiles(deps.watchDir)) {
        if (activeStateFiles.has(fileName)) continue;
        const filePath = path.join(deps.watchDir, fileName);
        await deps.locks.runExclusive(filePath, async () => {
          try {
            await deletePrWatchStateFile(deps.watchDir, fileName);
          } catch (error) {
            log(
              `PR watch: failed to prune unbound file ${fileName}: ${String(error)}`,
            );
          }
        });
      }
    } catch (error) {
      log(`PR watch: failed to list watch dir for pruning: ${String(error)}`);
    }
  }
  // The daemon runs indefinitely, so a streak for a PR that left the watch
  // set (merged, unbound, workspace removed) must age out; otherwise a re-bound
  // key resumes at `warned` and never logs a new streak.
  if (options.viewFailures !== undefined) {
    const cutoff = now() - PR_WATCH_VIEW_FAILURE_RETENTION_MS;
    for (const [key, streak] of options.viewFailures) {
      if (streak.lastSeenAt !== undefined && streak.lastSeenAt < cutoff) {
        options.viewFailures.delete(key);
      }
    }
  }
  return { claimed: true, observed };
}
