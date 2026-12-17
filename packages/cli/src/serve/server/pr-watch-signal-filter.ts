/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  classifyBotIssueComment,
  computeCommentRevision,
  isActionableTrustedBotReportComment,
  isSameCommentRevision,
} from '@qwen-code/serve/support/commands/autofix-pr/bot-report-comments.js';
import type { PrWatchState } from './pr-watch-store.js';

export {
  computeCommentRevision,
  isActionableTrustedBotReportComment,
  isSameCommentRevision,
};

export interface CiCheckEntry {
  name: string;
  /** Optional raw check status (e.g. 'completed', 'in_progress', 'queued'). */
  status?: string | null;
  /** Optional raw check conclusion (e.g. 'failure', 'cancelled', 'success'). */
  conclusion?: string | null;
}

export interface CiStatusContextEntry {
  context: string;
  /** Optional raw commit status state (e.g. 'failure', 'error', 'pending', 'success'). */
  state?: string | null;
}

export type CiCheckInput = string | CiCheckEntry;
export type CiStatusContextInput = string | CiStatusContextEntry;

export interface CiCheckClassification {
  actionableFailing: string[];
  noiseFailing: string[];
  /** Pending code-CI checks that still block CI completion. */
  blockingPending: string[];
  /** Pending non-code-CI checks (review/verify/precheck workflows). */
  nonCiPending: string[];
  /** Pending checks excluded from blocking CI completion (e.g. Approval gate). */
  ignoredPending: string[];
  /** True when no blocking code-CI check is pending (Approval gate excluded). */
  ciSettled: boolean;
}

const APPROVAL_GATE_RE =
  /^(?:approval\s+gate(?:\s*\/\s*evaluate\s+approvals)?|approval-gate(?:\s*\/\s*evaluate\s+approvals)?)$/i;

const ALWAYS_NOISE_CI_PATTERNS: readonly RegExp[] = [
  APPROVAL_GATE_RE,
  /^route$/i,
  /^assign-pr-owner\s*\/\s*assign$/i,
  /^pr-self-report-label\s*\/\s*label$/i,
  /^pr-force-push-reminder(?:\s*\/.*)?$/i,
];

const NON_CODE_CI_WORKFLOW_PATTERNS: readonly RegExp[] = [
  /^precheck-pr\s*\/\s*precheck$/i,
  /^PR lifecycle review(?:\s*\/.*)?$/i,
  /^(?:verify|publish-verify|review-pr|cancel-verify-on-close(?:\s*\/.*)?)$/i,
];

const PASSING_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);
const PENDING_STATUSES = new Set([
  'queued',
  'in_progress',
  'pending',
  'waiting',
  'requested',
]);
const PENDING_CONTEXT_STATES = new Set(['pending', 'expected']);

function normalizeCheckLabel(raw: string): string {
  const trimmed = raw.trim();
  const simple = trimmed.replace(/^Qwen Triage\s*\/\s*/i, '');
  if (simple !== trimmed) return simple;
  if (/^Qwen Triage\s*[—–-]\s*/i.test(trimmed)) {
    const sepIndex = trimmed.indexOf(' / ');
    if (sepIndex !== -1) {
      return trimmed.slice(sepIndex + 3).trim();
    }
  }
  return trimmed;
}

export function isApprovalGateCheck(name: string): boolean {
  const normalized = normalizeCheckLabel(name);
  return normalized.length > 0 && APPROVAL_GATE_RE.test(normalized);
}

export function isNonCodeCiNoiseCheck(name: string): boolean {
  const normalized = normalizeCheckLabel(name);
  return (
    normalized.length > 0 &&
    ALWAYS_NOISE_CI_PATTERNS.some((pattern) => pattern.test(normalized))
  );
}

export function isNonCodeCiWorkflowCheck(name: string): boolean {
  const normalized = normalizeCheckLabel(name);
  return (
    normalized.length > 0 &&
    NON_CODE_CI_WORKFLOW_PATTERNS.some((pattern) => pattern.test(normalized))
  );
}

function pushUnique(target: string[], seen: Set<string>, name: string): void {
  if (seen.has(name)) return;
  seen.add(name);
  target.push(name);
}

/**
 * Separates actionable code-CI failures from non-code workflow noise and
 * excludes human approval gates from blocking CI settlement.
 */
export function classifyCiChecks(
  checkNames: readonly CiCheckInput[],
  statusContexts: readonly CiStatusContextInput[] = [],
): CiCheckClassification {
  const actionableFailing: string[] = [];
  const noiseFailing: string[] = [];
  const blockingPending: string[] = [];
  const nonCiPending: string[] = [];
  const ignoredPending: string[] = [];

  const seenActionable = new Set<string>();
  const seenNoise = new Set<string>();
  const seenBlockingPending = new Set<string>();
  const seenNonCiPending = new Set<string>();
  const seenIgnoredPending = new Set<string>();

  const recordPending = (name: string): void => {
    if (isApprovalGateCheck(name)) {
      pushUnique(ignoredPending, seenIgnoredPending, name);
      return;
    }
    if (isNonCodeCiNoiseCheck(name) || isNonCodeCiWorkflowCheck(name)) {
      pushUnique(nonCiPending, seenNonCiPending, name);
      return;
    }
    pushUnique(blockingPending, seenBlockingPending, name);
  };

  const recordFailure = (name: string, conclusion: string): void => {
    const isCancelledNonCi =
      conclusion === 'cancelled' && isNonCodeCiWorkflowCheck(name);
    if (isNonCodeCiNoiseCheck(name) || isCancelledNonCi) {
      pushUnique(noiseFailing, seenNoise, name);
      return;
    }
    pushUnique(actionableFailing, seenActionable, name);
  };

  for (const item of checkNames) {
    if (typeof item === 'string') {
      const name = item.trim();
      if (!name) continue;
      recordFailure(name, '');
      continue;
    }
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!name) continue;
    const status =
      typeof item.status === 'string' ? item.status.trim().toLowerCase() : '';
    const conclusion =
      typeof item.conclusion === 'string'
        ? item.conclusion.trim().toLowerCase()
        : '';

    if (conclusion) {
      if (PASSING_CONCLUSIONS.has(conclusion)) continue;
      recordFailure(name, conclusion);
      continue;
    }
    if (status) {
      if (PENDING_STATUSES.has(status) || status === 'completed') {
        recordPending(name);
      } else {
        recordFailure(name, '');
      }
      continue;
    }
    recordFailure(name, '');
  }

  for (const item of statusContexts) {
    if (typeof item === 'string') {
      const context = item.trim();
      if (!context) continue;
      recordFailure(context, '');
      continue;
    }
    const context = typeof item.context === 'string' ? item.context.trim() : '';
    if (!context) continue;
    const state =
      typeof item.state === 'string' ? item.state.trim().toLowerCase() : '';
    if (state === 'success') continue;
    if (PENDING_CONTEXT_STATES.has(state)) {
      recordPending(context);
      continue;
    }
    recordFailure(context, '');
  }

  return {
    actionableFailing,
    noiseFailing,
    blockingPending,
    nonCiPending,
    ignoredPending,
    ciSettled: blockingPending.length === 0,
  };
}

export type ExternalPrCommentKind =
  | 'actionable_human'
  | 'actionable_bot_report'
  | 'ignore';

export type ExternalPrCommentReason =
  | 'empty_body'
  | 'self_author'
  | 'self_signature'
  | 'lifecycle_noise'
  | 'bot_placeholder'
  | 'bot_report_ignored'
  | 'bot_report_seen'
  | 'human_comment_seen'
  | 'trusted_bot_report'
  | 'untrusted_author'
  | 'trusted_human';

export interface ExternalPrCommentInput {
  id?: string;
  body: string;
  author?: string | null;
  /** GraphQL `author.__typename` or REST `user.type` (e.g. 'Bot', 'User'). */
  authorType?: string | null;
  /** GitHub `authorAssociation` (e.g. 'OWNER', 'MEMBER', 'COLLABORATOR', 'NONE'). */
  authorAssociation?: string | null;
  updatedAt?: string;
  createdAt?: string;
}

export interface ClassifyExternalPrCommentOptions {
  /** PR author login; self comments are always ignored. */
  prAuthor?: string | null;
  /** Additional self logins (viewer / automation account) to ignore. */
  selfLogins?: readonly string[];
  /** Extra operator-configured trusted bot report HTML markers. */
  trustedBotReportMarkers?: readonly string[];
  /** Recorded revision watermark for in-place edit deduplication. */
  recordedRevision?: string;
  /**
   * Optional allowlist of trusted bot logins. When supplied, a GitHub Bot
   * account must match this allowlist to emit `actionable_bot_report`.
   */
  trustedBotLogins?: readonly string[];
}

export interface ExternalPrCommentClassification {
  kind: ExternalPrCommentKind;
  revision: string;
  alreadySeenRevision: boolean;
  reason: ExternalPrCommentReason;
}

const TRUSTED_HUMAN_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

const LEADING_HTML_COMMENT_RE = /^\s*(<!--[\s\S]*?-->)/;

const SELF_SIGNATURE_HEADER_RE =
  /<!--\s*autofix-(?:eval|rearm|base-updated|milestone)\b/i;

const SELF_SIGNATURE_PREFIX_RE = /^\s*\[Daemon Central PR Watch\]/i;

const LIFECYCLE_OR_CLEAN_HEADER_PATTERNS: readonly RegExp[] = [
  /<!--\s*td-patrol-ci-fail\b/i,
  /<!--\s*qwen-triage\s+lifecycle\b/i,
  /<!--\s*qwen-review-ack\b/i,
  /<!--\s*qwen-review-fixed-ruling\b/i,
  /<!--\s*qwen-review-suggestion-summary\b/i,
  /<!--\s*qwen-review-salvaged\b/i,
  /<!--\s*qwen-review-deferred\b/i,
  /<!--\s*qwen-review\s+docs-only-medium\b/i,
  /<!--\s*pr-force-push-reminder\b/i,
  /<!--\s*qwen-triage:verify-verdict=(?:passed:merge_ready|incomplete:skipped|incomplete:cancelled)\s*-->/i,
];

/**
 * Known non-actionable lifecycle / CI / visuals / stale / coverage / dependency
 * bot logins (normalized without trailing `[bot]`). Used when comment bodies
 * are intentionally omitted from persisted PR comment activity metadata.
 */
const NOISE_BOT_BASE_LOGINS: ReadonlySet<string> = new Set([
  'github-actions',
  'dependabot',
  'renovate',
  'codecov',
  'coveralls',
  'stale',
  'vercel',
  'netlify',
  'sonarcloud',
  'mergify',
  'claassistant',
  'google-cla',
  'allcontributors',
  'changeset-bot',
  'pre-commit-ci',
  'snyk-bot',
  'qwen-triage',
  'qwen-autofix',
  'qwen-code-bot',
  'visuals-bot',
]);

export interface PrWatchCommentNoiseInput {
  author?: string | null;
  authorType?: string | null;
  body?: string | null;
  trustedBotReportMarkers?: readonly string[];
}

/**
 * Determines whether a PR comment observed by the daemon watch is non-actionable
 * bot/lifecycle noise (stale, triage lifecycle, visuals, autofix markers,
 * running placeholders, or known noise bot logins). When an in-memory body is
 * available, structured bot report comments are classified via
 * `classifyBotIssueComment` so actionable review/verify reports still pass.
 */
export function isNoisePrWatchComment(
  comment: PrWatchCommentNoiseInput,
): boolean {
  const body = typeof comment.body === 'string' ? comment.body : undefined;
  const authorLogin = normalizeLogin(comment.author);
  const baseLogin = stripBotSuffix(authorLogin);
  const explicitBot = isGitHubBotAuthor({
    body: body ?? '',
    author: comment.author,
    authorType: comment.authorType,
  });
  const knownNoiseBot =
    baseLogin.length > 0 && NOISE_BOT_BASE_LOGINS.has(baseLogin);

  if (body !== undefined) {
    if (body.trim() === '') return true;
    const headerBlocks = extractLeadingHtmlHeaderBlocks(body);
    if (
      headerBlocks.some((block) => SELF_SIGNATURE_HEADER_RE.test(block)) ||
      SELF_SIGNATURE_PREFIX_RE.test(body)
    ) {
      return true;
    }
    if (
      headerBlocks.some((block) =>
        LIFECYCLE_OR_CLEAN_HEADER_PATTERNS.some((pattern) =>
          pattern.test(block),
        ),
      )
    ) {
      return true;
    }
    if (explicitBot || knownNoiseBot) {
      return (
        classifyBotIssueComment(body, comment.trustedBotReportMarkers) !==
        'actionable'
      );
    }
    const visibleBody = body.replace(/<!--[\s\S]*?-->/g, '').trim();
    return visibleBody === '';
  }

  return explicitBot || knownNoiseBot;
}

function extractLeadingHtmlHeaderBlocks(body: string): string[] {
  const header: string[] = [];
  let rest = body;
  while (rest.length > 0) {
    const match = LEADING_HTML_COMMENT_RE.exec(rest);
    if (!match) break;
    header.push(match[1]!);
    rest = rest.slice(match[0].length);
  }
  return header;
}

function normalizeLogin(login: string | null | undefined): string {
  return typeof login === 'string' ? login.trim().toLowerCase() : '';
}

function stripBotSuffix(login: string): string {
  return login.replace(/\[bot\]$/i, '');
}

function isGitHubBotAuthor(comment: ExternalPrCommentInput): boolean {
  const authorType =
    typeof comment.authorType === 'string'
      ? comment.authorType.trim().toLowerCase()
      : '';
  // Respect an explicit non-Bot authorType so a human cannot spoof `[bot]`.
  if (authorType !== '') {
    return authorType === 'bot';
  }
  const login = normalizeLogin(comment.author);
  return login.endsWith('[bot]');
}

function matchesTrustedBotAllowlist(
  authorLogin: string,
  allowlist: readonly string[],
): boolean {
  const normalizedTarget = stripBotSuffix(authorLogin);
  for (const raw of allowlist) {
    const candidate = normalizeLogin(raw);
    if (!candidate) continue;
    if (
      candidate === authorLogin ||
      stripBotSuffix(candidate) === normalizedTarget
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Classifies an observed external PR comment into actionable human feedback,
 * an actionable trusted bot report (including in-place edits via
 * `computeCommentRevision`), or noise to ignore.
 */
export function classifyExternalPrComment(
  comment: ExternalPrCommentInput,
  options: ClassifyExternalPrCommentOptions = {},
): ExternalPrCommentClassification {
  const body = typeof comment.body === 'string' ? comment.body : '';
  const revision = computeCommentRevision({
    body,
    updatedAt: comment.updatedAt,
  });
  const alreadySeenRevision = isSameCommentRevision(
    options.recordedRevision,
    revision,
  );

  if (body.trim() === '') {
    return {
      kind: 'ignore',
      revision,
      alreadySeenRevision,
      reason: 'empty_body',
    };
  }

  const authorLogin = normalizeLogin(comment.author);
  if (!authorLogin) {
    return {
      kind: 'ignore',
      revision,
      alreadySeenRevision,
      reason: 'untrusted_author',
    };
  }

  const selfLogins = new Set<string>();
  const normalizedPrAuthor = normalizeLogin(options.prAuthor);
  if (normalizedPrAuthor) selfLogins.add(normalizedPrAuthor);
  for (const login of options.selfLogins ?? []) {
    const normalized = normalizeLogin(login);
    if (normalized) selfLogins.add(normalized);
  }
  if (selfLogins.has(authorLogin)) {
    return {
      kind: 'ignore',
      revision,
      alreadySeenRevision,
      reason: 'self_author',
    };
  }

  const headerBlocks = extractLeadingHtmlHeaderBlocks(body);
  if (
    headerBlocks.some((block) => SELF_SIGNATURE_HEADER_RE.test(block)) ||
    SELF_SIGNATURE_PREFIX_RE.test(body)
  ) {
    return {
      kind: 'ignore',
      revision,
      alreadySeenRevision,
      reason: 'self_signature',
    };
  }

  if (isGitHubBotAuthor(comment)) {
    if (
      options.trustedBotLogins !== undefined &&
      !matchesTrustedBotAllowlist(authorLogin, options.trustedBotLogins)
    ) {
      return {
        kind: 'ignore',
        revision,
        alreadySeenRevision,
        reason: 'untrusted_author',
      };
    }
    if (
      isActionableTrustedBotReportComment(body, options.trustedBotReportMarkers)
    ) {
      if (alreadySeenRevision) {
        return {
          kind: 'ignore',
          revision,
          alreadySeenRevision,
          reason: 'bot_report_seen',
        };
      }
      return {
        kind: 'actionable_bot_report',
        revision,
        alreadySeenRevision,
        reason: 'trusted_bot_report',
      };
    }
    const botClass = classifyBotIssueComment(
      body,
      options.trustedBotReportMarkers,
    );
    return {
      kind: 'ignore',
      revision,
      alreadySeenRevision,
      reason:
        botClass === 'placeholder' ? 'bot_placeholder' : 'bot_report_ignored',
    };
  }

  // Non-bot accounts never gain bot-report elevation from pasted HTML markers;
  // untrusted users fail closed here before any marker inspection.
  const association =
    typeof comment.authorAssociation === 'string'
      ? comment.authorAssociation.trim().toUpperCase()
      : '';
  if (!TRUSTED_HUMAN_ASSOCIATIONS.has(association)) {
    return {
      kind: 'ignore',
      revision,
      alreadySeenRevision,
      reason: 'untrusted_author',
    };
  }

  if (
    headerBlocks.some((block) =>
      LIFECYCLE_OR_CLEAN_HEADER_PATTERNS.some((pattern) => pattern.test(block)),
    )
  ) {
    return {
      kind: 'ignore',
      revision,
      alreadySeenRevision,
      reason: 'lifecycle_noise',
    };
  }

  const visibleBody = body.replace(/<!--[\s\S]*?-->/g, '').trim();
  if (visibleBody === '') {
    return {
      kind: 'ignore',
      revision,
      alreadySeenRevision,
      reason: 'empty_body',
    };
  }

  if (alreadySeenRevision) {
    return {
      kind: 'ignore',
      revision,
      alreadySeenRevision,
      reason: 'human_comment_seen',
    };
  }

  return {
    kind: 'actionable_human',
    revision,
    alreadySeenRevision,
    reason: 'trusted_human',
  };
}

/**
 * Default freshness window for treating an omitted `unresolvedReviewThreads`
 * wire field together with `commentsObservedAt` as a known zero count (60 min).
 */
export const DEFAULT_COMMENTS_OBSERVED_FRESHNESS_MS = 60 * 60 * 1000;

export type ObservedUnresolvedThreads =
  | { status: 'unknown' }
  | { status: 'known_zero'; observedAt?: string }
  | { status: 'positive'; count: number; observedAt?: string };

export type UnresolvedThreadSnapshot = Pick<
  PrWatchState,
  'unresolvedReviewThreads' | 'commentsObservedAt' | 'observedAt'
>;

export interface ThreadFreshnessOptions {
  /** Reference timestamp in epoch ms (defaults to next snapshot timestamp when comparing). */
  nowMs?: number;
  /** Maximum age of `commentsObservedAt` to treat omitted count as known 0 (default 60m). */
  maxStaleMs?: number;
}

function parseValidTimestamp(value: string | undefined): number | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Resolves whether a watch state/observation carries an observed positive
 * unresolved thread count, a fresh observed zero (despite wire omission of 0),
 * or an unknown/unobserved count.
 */
export function resolveObservedUnresolvedThreadCount(
  snapshot: UnresolvedThreadSnapshot | undefined,
  options: ThreadFreshnessOptions = {},
): ObservedUnresolvedThreads {
  if (!snapshot) return { status: 'unknown' };

  const observedAtMs = parseValidTimestamp(snapshot.commentsObservedAt);
  const validObservedAt =
    observedAtMs !== undefined ? snapshot.commentsObservedAt : undefined;

  if (snapshot.unresolvedReviewThreads !== undefined) {
    const raw = snapshot.unresolvedReviewThreads;
    if (!Number.isFinite(raw) || raw < 0) {
      return { status: 'unknown' };
    }
    const count = Math.min(Math.floor(raw), 10_000);
    if (count > 0) {
      return {
        status: 'positive',
        count,
        ...(validObservedAt !== undefined
          ? { observedAt: validObservedAt }
          : {}),
      };
    }
    return {
      status: 'known_zero',
      ...(validObservedAt !== undefined ? { observedAt: validObservedAt } : {}),
    };
  }

  // Wire format omits 0: rely on `commentsObservedAt` presence and freshness.
  if (observedAtMs === undefined) {
    return { status: 'unknown' };
  }
  const maxStaleMs =
    options.maxStaleMs ?? DEFAULT_COMMENTS_OBSERVED_FRESHNESS_MS;
  const referenceNowMs =
    options.nowMs !== undefined && Number.isFinite(options.nowMs)
      ? options.nowMs
      : parseValidTimestamp(snapshot.observedAt);
  if (
    referenceNowMs !== undefined &&
    Number.isFinite(maxStaleMs) &&
    maxStaleMs >= 0 &&
    referenceNowMs - observedAtMs > maxStaleMs
  ) {
    return { status: 'unknown' };
  }

  return { status: 'known_zero', observedAt: validObservedAt };
}

/**
 * Returns true strictly for a fresh observed `0 -> >=1` unresolved review
 * thread transition, distinguishing it from a first-time `unknown -> N` seed
 * (which returns false to prevent cold-start storms).
 */
export function hasObservedZeroToPositiveThreadTransition(
  previous: UnresolvedThreadSnapshot | undefined,
  next: UnresolvedThreadSnapshot | undefined,
  options: ThreadFreshnessOptions = {},
): boolean {
  if (!previous || !next) return false;
  const referenceNowMs =
    options.nowMs !== undefined && Number.isFinite(options.nowMs)
      ? options.nowMs
      : (parseValidTimestamp(next.commentsObservedAt) ??
        parseValidTimestamp(next.observedAt));
  const prevState = resolveObservedUnresolvedThreadCount(previous, {
    ...(referenceNowMs !== undefined ? { nowMs: referenceNowMs } : {}),
    ...(options.maxStaleMs !== undefined
      ? { maxStaleMs: options.maxStaleMs }
      : {}),
  });
  if (prevState.status !== 'known_zero') return false;
  const nextState = resolveObservedUnresolvedThreadCount(next);
  return nextState.status === 'positive';
}
