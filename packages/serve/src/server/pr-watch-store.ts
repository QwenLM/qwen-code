/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { constants, promises as fsPromises } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import * as path from 'node:path';
import {
  isPrCiFailure,
  type PrCiFailure,
} from '@qwen-code/channel-github/pr-ci-failure';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  isPrAttention,
  type PrAttention,
  isValidSessionPrCommentActivity,
  isValidSessionPrMergeStateStatus,
  isValidSessionPrUnresolvedReviewThreadAuthors,
  isValidSessionPrVerification,
  SESSION_PR_ACTIVITY_APPROVED_BY_LIMIT,
  SESSION_PR_ACTIVITY_APPROVER_LOGIN_MAX_LENGTH,
  SESSION_PR_ACTIVITY_CHANGES_REQUESTED_BY_LIMIT,
  SESSION_PR_ACTIVITY_FAILING_CHECKS_LIMIT,
  SESSION_PR_ACTIVITY_FAILING_CHECK_NAME_MAX_LENGTH,
  SESSION_PR_REF_NAME_MAX_LENGTH,
  type SessionPrCommentActivity,
  type SessionPrMergeStateStatus,
  type SessionPrReviewDecision,
  type SessionPrUnresolvedReviewThreadAuthor,
  type SessionPrVerification,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import { openNoFollow } from '@qwen-code/qwen-code-core/utils/no-follow-open.js';
import { isSameProcess } from '@qwen-code/qwen-code-core/utils/process-liveness.js';
import {
  isLocalIdentity,
  readPidfileNamespaceId,
  readPidfileProcessToken,
} from '../support/commands/channel/pidfile.js';
import { withChannelPidfileLockAsync } from '../support/commands/channel/pidfile-lock.js';
import {
  PR_TRANSITION_TYPES,
  type PrTransitionType,
} from './pr-watch-config.js';
import {
  PR_WATCH_MAX_CHECK_LIST,
  PR_WATCH_VERIFICATION_REPORTED_HEADS_CAP,
  type PrWatchEvalState,
} from './pr-watch-evaluator.js';

export { PR_TRANSITION_TYPES, type PrTransitionType };
export type { PrWatchEvalState };

export interface PrWatchStoredFingerprint {
  status: string;
  remarks: string;
  observedAt: string;
  inFlight: boolean;
  remarksComplete: boolean;
}

export type PrWatchRoleGroup = 'review' | 'verify' | 'fix' | 'untyped';

export interface PrWatchIdentity {
  /**
   * API host, already normalised by the caller (design §1's `pullRequestKey`
   * strips `www.` and drops the port). See {@link prWatchFileKey}.
   */
  host: string;
  /** `owner/repo`, without the host. */
  repo: string;
  number: number;
}

export interface PrWatchPendingEntry {
  ciFailure?: PrCiFailure & { endpoint?: string };
  type: PrTransitionType;
  key: string;
  summary: string;
  detectedAt: string;
  served?: PrWatchRoleGroup[];
  /**
   * The head a `head_change` (or review transition) was detected for. Delivery
   * judges self-push against this, not the file's current head, which a later
   * observation may have moved on. Absent on entries written before the field
   * existed.
   */
  headSha?: string;
  /** Sanitized actor login for `%sender%` rendering (e.g. `new_comment`). */
  sender?: string;
  /** Stable comment node ID for comment-triggered transitions. */
  commentId?: string;
  /** ISO-8601 creation timestamp of the comment that triggered the transition. */
  commentCreatedAt?: string;
}

export interface AutofixWatchOwner {
  workspaceId: string;
  sessionId: string;
  boundAt: string;
  task: string;
  autonomous: boolean;
  disabled: boolean;
  promptDigest: string;
  watchRoot?: string;
  retiredTasks?: string[];
}

export interface PrWatchState {
  pr: PrWatchIdentity;
  inboxAttention?: PrAttention;
  autofix?: AutofixWatchOwner;
  lastBoundAt?: string;
  observedAt?: string;
  /** First observation of the current headSha; orders re-review requests against a head update. */
  headObservedAt?: string;
  detailObservedAt?: string;
  commentsObservedAt?: string;
  commentsChangedAt?: string;
  commentSignalKeys?: string[];
  autofixRetry?: { digest: string; attempts: number; nextAt: string };
  autofixBlockedDigest?: string;
  state?: 'open' | 'merged' | 'closed';
  title?: string;
  headSha?: string;
  /** The PR's head and base branches; the base names a stacked PR's upstream. */
  headRefName?: string;
  baseRefName?: string;
  isDraft?: boolean;
  checks?: 'passing' | 'failing' | 'pending' | 'none';
  failingChecks?: string[];
  failingChecksTotal?: number;
  pendingChecks?: string[];
  pendingChecksTotal?: number;
  awaitingApprovalChecks?: string[];
  awaitingApprovalChecksTotal?: number;
  reviewDecision?: SessionPrReviewDecision;
  /**
   * Undefined means this snapshot never learned approvers (the comment query
   * did not run, failed, or pre-dates the field); `[]` means a comment read
   * observed no active approval and clears stored approvers.
   */
  approvedBy?: string[];
  approvedByTotal?: number;
  /**
   * Undefined means this snapshot never learned changes-requested reviewers;
   * `[]` means a comment read observed no active `CHANGES_REQUESTED` review
   * and clears stored reviewers.
   */
  changesRequestedBy?: string[];
  changesRequestedByTotal?: number;
  mergeable?: 'mergeable' | 'conflicting';
  mergeableObserved?: 'mergeable' | 'conflicting' | 'unknown';
  mergeStateStatus?: SessionPrMergeStateStatus;
  latestComment?: SessionPrCommentActivity;
  verification?: SessionPrVerification;
  unresolvedReviewThreads?: number;
  /** True whenever earlier review threads exist outside the sampled window. */
  unresolvedReviewThreadsTruncated?: true;
  unresolvedReviewThreadAuthors?: SessionPrUnresolvedReviewThreadAuthor[];
  unresolvedReviewThreadAuthorsTotal?: number;
  evalState?: PrWatchEvalState;
  endedWatch?: PrWatchEvalState;
  watchFingerprint?: PrWatchStoredFingerprint;
  ciFired?: string[];
  delivered?: string[];
  pending?: PrWatchPendingEntry[];
  audit?: PrWatchAuditState;
}

export type PrWatchAuditPhase =
  | 'idle'
  | 'open_ended'
  | 'adversarial'
  | 'real_verification'
  | 'clean'
  | 'findings_queued'
  | 'needs_human';

export type PrWatchAuditVerdict = 'clean' | 'findings' | 'inconclusive';

export interface PrWatchAuditState {
  phase: PrWatchAuditPhase;
  strict?: boolean;
  realEnv?: import('./autofix-strict-verifier.js').AuditRealEnv;
  targetHeadSha?: string;
  auditedHeadSha?: string;
  openEndedCleanRounds: number;
  totalRounds: number;
  lastVerdict?: PrWatchAuditVerdict;
  lastModelServiceId?: string;
  lastReasoningEffort?: string;
  lastSummary?: string;
  updatedAt?: string;
}

export const PR_WATCH_AUDIT_SHA_MAX_LENGTH = 128;
export const PR_WATCH_AUDIT_MODEL_ID_MAX_LENGTH = 256;
export const PR_WATCH_AUDIT_SUMMARY_MAX_LENGTH = 512;
export const PR_WATCH_AUDIT_MAX_ROUNDS_PERSISTED = 100;

const PR_WATCH_AUDIT_PHASES = new Set<PrWatchAuditPhase>([
  'idle',
  'open_ended',
  'adversarial',
  'real_verification',
  'clean',
  'findings_queued',
  'needs_human',
]);

const PR_WATCH_AUDIT_VERDICTS = new Set<PrWatchAuditVerdict>([
  'clean',
  'findings',
  'inconclusive',
]);

const PR_WATCH_AUDIT_REASONING_EFFORTS = new Set<string>([
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'default',
  'none',
]);

export const PR_WATCH_CI_FIRED_CAP = 16;
export const PR_WATCH_DELIVERED_CAP = 64;
export const PR_WATCH_PENDING_CAP = 16;

const ROLE_GROUPS = new Set<PrWatchRoleGroup>([
  'review',
  'verify',
  'fix',
  'untyped',
]);
const TEMP_FILE_PATTERN = /^\.[0-9a-f]{40}\.json\.[0-9a-f-]+\.tmp$/;
const STATE_FILE_PATTERN = /^[0-9a-f]{40}\.json$/;

export function defaultPrWatchDir(): string {
  return path.join(Storage.getGlobalQwenDir(), 'serve', 'pr-watch');
}

export interface PrWatchUiDirOptions {
  /** Optional root directory under which `pr-watch-ui/<hash>` is created. */
  baseDir?: string;
  /** Optional namespace mixed into the hash so scoped daemons never collide. */
  scopeKey?: string;
}

/**
 * Isolated observation-only watch directory scoped to one daemon's primary
 * workspace. Used when no prompt transition events are subscribed so two
 * observation-only daemons sharing HOME never contend on the global
 * `pr-watch/owner.pid` or advance a drain-enabled daemon's baselines.
 */
export function defaultPrWatchUiDir(
  workspaceKey: string,
  options?: PrWatchUiDirOptions,
): string {
  const normalizedWorkspace = workspaceKey || 'default';
  const scopeKey = options?.scopeKey?.trim();
  const hashInput = scopeKey
    ? `${scopeKey}\0${normalizedWorkspace}`
    : normalizedWorkspace;
  const digest = createHash('sha256')
    .update(hashInput)
    .digest('hex')
    .slice(0, 16);
  const baseDir = options?.baseDir?.trim();
  const rootDir = baseDir
    ? path.join(path.resolve(baseDir), 'pr-watch-ui')
    : path.join(Storage.getGlobalQwenDir(), 'serve', 'pr-watch-ui');
  return path.join(rootDir, digest);
}

/**
 * Lowercased `host/owner/repo#number` file key. This only lowercases: the
 * caller must pass a host already normalised by `pullRequestKey` (design §1),
 * or `www.github.com` and `github.com` would split one PR across two files —
 * two baselines and a double delivery.
 */
export function prWatchFileKey(identity: PrWatchIdentity): string {
  return `${identity.host}/${identity.repo}#${identity.number}`.toLowerCase();
}

/**
 * Member that makes a suppression set cover every key. Used when the watch
 * directory could not be enumerated at switch time: the pre-switch baselines
 * are unknown, so every refresh must stay silent until a later tick lists them.
 */
export const PR_WATCH_SUPPRESS_ALL = '*';

/** Whether a state-file stem still owes its first silent post-switch refresh. */
export function isPrWatchTransitionSuppressed(
  stems: ReadonlySet<string> | undefined,
  stem: string,
): boolean {
  return (
    stems !== undefined && (stems.has(PR_WATCH_SUPPRESS_ALL) || stems.has(stem))
  );
}

/**
 * The 40-hex stem of an identity's state file, matching the names
 * {@link listPrWatchStateFiles} returns minus the `.json` suffix. Callers
 * that track a set of on-disk files across ticks key it by this stem.
 */
export function prWatchStateFileStem(identity: PrWatchIdentity): string {
  return createHash('sha256')
    .update(prWatchFileKey(identity))
    .digest('hex')
    .slice(0, 40);
}

export function prWatchFilePath(
  watchDir: string,
  identity: PrWatchIdentity,
): string {
  return path.join(watchDir, `${prWatchStateFileStem(identity)}.json`);
}

export function prWatchOwnerPath(watchDir: string): string {
  return path.join(watchDir, 'owner.pid');
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isTimestamp(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 64 &&
    !Number.isNaN(Date.parse(value))
  );
}

function isStringArray(value: unknown, cap: number): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= cap &&
    value.every((entry) => isNonEmptyString(entry))
  );
}

function isSafeText(value: unknown, maxLength: number): value is string {
  return (
    isNonEmptyString(value) &&
    value.length <= maxLength &&
    !Array.from(value).some((character) => {
      const code = character.charCodeAt(0);
      return code <= 31 || code === 127;
    })
  );
}

function isAuditSafeText(value: unknown, maxLength: number): value is string {
  return isSafeText(value, maxLength) && !/\p{Cc}/u.test(value);
}

function isAuditRoundCount(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= PR_WATCH_AUDIT_MAX_ROUNDS_PERSISTED
  );
}

export function parsePrWatchAuditState(
  value: unknown,
): PrWatchAuditState | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const audit = value as Partial<PrWatchAuditState>;
  if (
    typeof audit.phase !== 'string' ||
    !PR_WATCH_AUDIT_PHASES.has(audit.phase as PrWatchAuditPhase)
  ) {
    return null;
  }
  if (
    !isAuditRoundCount(audit.openEndedCleanRounds) ||
    !isAuditRoundCount(audit.totalRounds)
  ) {
    return null;
  }
  if (
    audit.targetHeadSha !== undefined &&
    !isAuditSafeText(audit.targetHeadSha, PR_WATCH_AUDIT_SHA_MAX_LENGTH)
  ) {
    return null;
  }
  if (
    audit.auditedHeadSha !== undefined &&
    !isAuditSafeText(audit.auditedHeadSha, PR_WATCH_AUDIT_SHA_MAX_LENGTH)
  ) {
    return null;
  }
  if (
    audit.lastVerdict !== undefined &&
    (typeof audit.lastVerdict !== 'string' ||
      !PR_WATCH_AUDIT_VERDICTS.has(audit.lastVerdict as PrWatchAuditVerdict))
  ) {
    return null;
  }
  if (
    audit.lastModelServiceId !== undefined &&
    !isAuditSafeText(
      audit.lastModelServiceId,
      PR_WATCH_AUDIT_MODEL_ID_MAX_LENGTH,
    )
  ) {
    return null;
  }
  if (
    audit.lastReasoningEffort !== undefined &&
    (typeof audit.lastReasoningEffort !== 'string' ||
      !PR_WATCH_AUDIT_REASONING_EFFORTS.has(audit.lastReasoningEffort))
  ) {
    return null;
  }
  if (
    audit.lastSummary !== undefined &&
    !isAuditSafeText(audit.lastSummary, PR_WATCH_AUDIT_SUMMARY_MAX_LENGTH)
  ) {
    return null;
  }
  if (audit.updatedAt !== undefined && !isTimestamp(audit.updatedAt)) {
    return null;
  }
  return {
    phase: audit.phase as PrWatchAuditPhase,
    ...(audit.strict === true ? { strict: true } : {}),
    ...(audit.strict === true &&
    audit.realEnv &&
    ['passed', 'failed', 'blocked', 'inconclusive', 'not_applicable'].includes(
      audit.realEnv.status,
    ) &&
    isAuditSafeText(audit.realEnv.evidence, PR_WATCH_AUDIT_SUMMARY_MAX_LENGTH)
      ? {
          realEnv: {
            status: audit.realEnv.status,
            evidence: audit.realEnv.evidence,
          },
        }
      : {}),
    ...(audit.targetHeadSha !== undefined
      ? { targetHeadSha: audit.targetHeadSha }
      : {}),
    ...(audit.auditedHeadSha !== undefined
      ? { auditedHeadSha: audit.auditedHeadSha }
      : {}),
    openEndedCleanRounds: audit.openEndedCleanRounds,
    totalRounds: audit.totalRounds,
    ...(audit.lastVerdict !== undefined
      ? { lastVerdict: audit.lastVerdict as PrWatchAuditVerdict }
      : {}),
    ...(audit.lastModelServiceId !== undefined
      ? { lastModelServiceId: audit.lastModelServiceId }
      : {}),
    ...(audit.lastReasoningEffort !== undefined
      ? { lastReasoningEffort: audit.lastReasoningEffort }
      : {}),
    ...(audit.lastSummary !== undefined
      ? { lastSummary: audit.lastSummary }
      : {}),
    ...(audit.updatedAt !== undefined ? { updatedAt: audit.updatedAt } : {}),
  };
}

function isCommentActivity(value: unknown): value is SessionPrCommentActivity {
  return isValidSessionPrCommentActivity(value);
}

function isIdentity(value: unknown): value is PrWatchIdentity {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const identity = value as Partial<PrWatchIdentity>;
  return (
    isNonEmptyString(identity.host) &&
    isNonEmptyString(identity.repo) &&
    typeof identity.number === 'number' &&
    Number.isSafeInteger(identity.number) &&
    identity.number > 0
  );
}

function sameIdentity(a: PrWatchIdentity, b: PrWatchIdentity): boolean {
  return (
    a.host.toLowerCase() === b.host.toLowerCase() &&
    a.repo.toLowerCase() === b.repo.toLowerCase() &&
    a.number === b.number
  );
}

function parsePendingEntry(value: unknown): PrWatchPendingEntry | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const entry = value as Partial<PrWatchPendingEntry>;
  if (
    !isNonEmptyString(entry.type) ||
    !PR_TRANSITION_TYPES.has(entry.type as PrTransitionType) ||
    !isNonEmptyString(entry.key) ||
    typeof entry.summary !== 'string' ||
    !isTimestamp(entry.detectedAt)
  ) {
    return null;
  }
  if (entry.served !== undefined) {
    if (
      !Array.isArray(entry.served) ||
      entry.served.length > ROLE_GROUPS.size ||
      !entry.served.every((group) => ROLE_GROUPS.has(group)) ||
      new Set(entry.served).size !== entry.served.length
    ) {
      return null;
    }
  }
  if (entry.headSha !== undefined && !isNonEmptyString(entry.headSha)) {
    return null;
  }
  if (entry.sender !== undefined && !isSafeText(entry.sender, 100)) {
    return null;
  }
  if (entry.commentId !== undefined && !isSafeText(entry.commentId, 256)) {
    return null;
  }
  if (
    entry.commentCreatedAt !== undefined &&
    !isTimestamp(entry.commentCreatedAt)
  ) {
    return null;
  }
  return {
    type: entry.type as PrTransitionType,
    ...(entry.type === 'ci_failure' &&
    isPrCiFailure(entry.ciFailure) &&
    (!entry.headSha || entry.headSha === entry.ciFailure.headSha)
      ? {
          ciFailure: {
            endpoint:
              typeof entry.ciFailure.endpoint === 'string'
                ? entry.ciFailure.endpoint
                : undefined,
            headSha: entry.ciFailure.headSha,
            runId: entry.ciFailure.runId,
            runAttempt: entry.ciFailure.runAttempt,
            workflowName: entry.ciFailure.workflowName,
            checkName: entry.ciFailure.checkName,
          },
        }
      : {}),
    key: entry.key,
    summary: entry.summary,
    detectedAt: entry.detectedAt,
    ...(entry.served !== undefined ? { served: [...entry.served] } : {}),
    ...(entry.headSha !== undefined ? { headSha: entry.headSha } : {}),
    ...(entry.sender !== undefined ? { sender: entry.sender } : {}),
    ...(entry.commentId !== undefined ? { commentId: entry.commentId } : {}),
    ...(entry.commentCreatedAt !== undefined
      ? { commentCreatedAt: entry.commentCreatedAt }
      : {}),
  };
}

const MAX_FINGERPRINT_TEXT_LENGTH = 2048;
const MAX_EVAL_STRING_LENGTH = 512;

function isBoundedSafeText(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string' &&
    value.length <= maxLength &&
    !Array.from(value).some((character) => {
      const code = character.charCodeAt(0);
      return code <= 31 || code === 127;
    })
  );
}

function parseEvalStringList(value: unknown, cap: number): string[] | null {
  if (!Array.isArray(value) || value.length > cap) return null;
  const out: string[] = [];
  for (const item of value) {
    if (!isSafeText(item, MAX_EVAL_STRING_LENGTH)) return null;
    out.push(item);
  }
  return out;
}

function parseEvalState(value: unknown): PrWatchEvalState | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const raw = value as Partial<PrWatchEvalState>;
  if (!isTimestamp(raw.startedAt)) return null;
  if (raw.headSha !== undefined && !isNonEmptyString(raw.headSha)) return null;
  if (
    raw.awaitingBaseline !== undefined &&
    raw.awaitingBaseline !== 'all' &&
    raw.awaitingBaseline !== 'checks'
  ) {
    return null;
  }
  const failedChecks = parseEvalStringList(
    raw.failedChecks,
    PR_WATCH_MAX_CHECK_LIST,
  );
  const passedChecks = parseEvalStringList(
    raw.passedChecks,
    PR_WATCH_MAX_CHECK_LIST,
  );
  if (!failedChecks || !passedChecks) return null;
  if (typeof raw.passed !== 'boolean' || typeof raw.conflicting !== 'boolean') {
    return null;
  }
  let owedChecks: string[] | undefined;
  if (raw.owedChecks !== undefined) {
    const parsed = parseEvalStringList(raw.owedChecks, PR_WATCH_MAX_CHECK_LIST);
    if (!parsed) return null;
    owedChecks = parsed;
  }
  let awaitingApproval: string[] | undefined;
  if (raw.awaitingApproval !== undefined) {
    const parsed = parseEvalStringList(
      raw.awaitingApproval,
      PR_WATCH_MAX_CHECK_LIST,
    );
    if (!parsed) return null;
    awaitingApproval = parsed;
  }
  if (
    raw.approvalAnnounced !== undefined &&
    typeof raw.approvalAnnounced !== 'boolean'
  ) {
    return null;
  }
  if (
    raw.checksPending !== undefined &&
    typeof raw.checksPending !== 'boolean'
  ) {
    return null;
  }
  if (
    raw.checksAwaitedSince !== undefined &&
    raw.checksAwaitedSince !== null &&
    !isTimestamp(raw.checksAwaitedSince)
  ) {
    return null;
  }
  if (
    raw.mergeQueueRemovalId !== undefined &&
    raw.mergeQueueRemovalId !== null &&
    !isSafeText(raw.mergeQueueRemovalId, 256)
  ) {
    return null;
  }
  if (
    raw.verificationFailureReportedHeadSha !== undefined &&
    !isSafeText(raw.verificationFailureReportedHeadSha, 64)
  ) {
    return null;
  }
  if (
    raw.verificationFailureReportedHeads !== undefined &&
    (!isStringArray(
      raw.verificationFailureReportedHeads,
      PR_WATCH_VERIFICATION_REPORTED_HEADS_CAP,
    ) ||
      !raw.verificationFailureReportedHeads.every((head) =>
        isSafeText(head, 64),
      ))
  ) {
    return null;
  }
  let verification: PrWatchEvalState['verification'];
  if (raw.verification === null) {
    verification = null;
  } else if (raw.verification !== undefined) {
    if (typeof raw.verification !== 'object' || Array.isArray(raw.verification))
      return null;
    const v = raw.verification;
    if (
      (v.status !== undefined && !isSafeText(v.status, 64)) ||
      (v.headSha !== undefined && !isSafeText(v.headSha, 64)) ||
      (v.verdict !== undefined && !isSafeText(v.verdict, 64)) ||
      (v.summary !== undefined && !isSafeText(v.summary, 256))
    ) {
      return null;
    }
    verification = {
      ...(v.status !== undefined ? { status: v.status } : {}),
      ...(v.headSha !== undefined ? { headSha: v.headSha } : {}),
      ...(v.verdict !== undefined ? { verdict: v.verdict } : {}),
      ...(v.summary !== undefined ? { summary: v.summary } : {}),
    };
  }
  return {
    startedAt: raw.startedAt,
    ...(raw.headSha !== undefined ? { headSha: raw.headSha } : {}),
    ...(raw.awaitingBaseline !== undefined
      ? { awaitingBaseline: raw.awaitingBaseline }
      : {}),
    failedChecks,
    passed: raw.passed,
    passedChecks,
    ...(owedChecks !== undefined ? { owedChecks } : {}),
    ...(awaitingApproval !== undefined ? { awaitingApproval } : {}),
    ...(raw.approvalAnnounced !== undefined
      ? { approvalAnnounced: raw.approvalAnnounced }
      : {}),
    ...(raw.checksPending !== undefined
      ? { checksPending: raw.checksPending }
      : {}),
    ...(raw.checksAwaitedSince !== undefined
      ? { checksAwaitedSince: raw.checksAwaitedSince }
      : {}),
    conflicting: raw.conflicting,
    ...(raw.mergeQueueRemovalId !== undefined
      ? { mergeQueueRemovalId: raw.mergeQueueRemovalId }
      : {}),
    ...(verification !== undefined ? { verification } : {}),
    ...(raw.verificationFailureReportedHeadSha !== undefined
      ? {
          verificationFailureReportedHeadSha:
            raw.verificationFailureReportedHeadSha,
        }
      : {}),
    ...(raw.verificationFailureReportedHeads !== undefined
      ? {
          verificationFailureReportedHeads: [
            ...raw.verificationFailureReportedHeads,
          ],
        }
      : {}),
  };
}

function parseWatchFingerprint(
  value: unknown,
): PrWatchStoredFingerprint | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const raw = value as Partial<PrWatchStoredFingerprint>;
  if (
    !isBoundedSafeText(raw.status, MAX_FINGERPRINT_TEXT_LENGTH) ||
    !isBoundedSafeText(raw.remarks, MAX_FINGERPRINT_TEXT_LENGTH) ||
    !isTimestamp(raw.observedAt) ||
    typeof raw.inFlight !== 'boolean' ||
    typeof raw.remarksComplete !== 'boolean'
  ) {
    return null;
  }
  return {
    status: raw.status,
    remarks: raw.remarks,
    observedAt: raw.observedAt,
    inFlight: raw.inFlight,
    remarksComplete: raw.remarksComplete,
  };
}

export function parsePrWatchState(
  value: unknown,
  expected?: PrWatchIdentity,
): PrWatchState | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const state = value as Partial<PrWatchState>;
  if (!isIdentity(state.pr)) return null;
  if (expected && !sameIdentity(state.pr, expected)) return null;
  const owner = state.autofix;
  if (
    owner !== undefined &&
    (!owner ||
      !isTimestamp(state.lastBoundAt) ||
      !isSafeText(owner.workspaceId, 512) ||
      !isSafeText(owner.sessionId, 128) ||
      !isTimestamp(owner.boundAt) ||
      typeof owner.task !== 'string' ||
      !/^[0-9a-f]{12}$/.test(owner.task) ||
      typeof owner.promptDigest !== 'string' ||
      !/^[0-9a-f]{64}$/.test(owner.promptDigest) ||
      typeof owner.autonomous !== 'boolean' ||
      typeof owner.disabled !== 'boolean' ||
      (owner.watchRoot !== undefined && !isSafeText(owner.watchRoot, 2048)) ||
      (owner.retiredTasks !== undefined &&
        (!Array.isArray(owner.retiredTasks) ||
          owner.retiredTasks.length > 32 ||
          !owner.retiredTasks.every(
            (entry) =>
              typeof entry === 'string' && /^[0-9a-f]{12}$/.test(entry),
          ))))
  )
    return null;
  if (state.lastBoundAt !== undefined && !isTimestamp(state.lastBoundAt)) {
    return null;
  }
  if (state.observedAt !== undefined && !isTimestamp(state.observedAt)) {
    return null;
  }
  if (
    state.headObservedAt !== undefined &&
    !isTimestamp(state.headObservedAt)
  ) {
    return null;
  }
  if (
    state.detailObservedAt !== undefined &&
    !isTimestamp(state.detailObservedAt)
  ) {
    return null;
  }
  if (
    (state.commentsObservedAt !== undefined &&
      !isTimestamp(state.commentsObservedAt)) ||
    (state.commentsChangedAt !== undefined &&
      !isTimestamp(state.commentsChangedAt))
  ) {
    return null;
  }
  if (
    state.commentSignalKeys !== undefined &&
    (!Array.isArray(state.commentSignalKeys) ||
      state.commentSignalKeys.length > 32 ||
      !state.commentSignalKeys.every((entry) => isSafeText(entry, 512)))
  ) {
    return null;
  }
  if (
    state.autofixBlockedDigest !== undefined &&
    (typeof state.autofixBlockedDigest !== 'string' ||
      !/^[0-9a-f]{64}$/.test(state.autofixBlockedDigest))
  ) {
    return null;
  }
  if (
    state.autofixRetry !== undefined &&
    (typeof state.autofixRetry !== 'object' ||
      state.autofixRetry === null ||
      typeof state.autofixRetry.digest !== 'string' ||
      !/^[0-9a-f]{64}$/.test(state.autofixRetry.digest) ||
      !Number.isInteger(state.autofixRetry.attempts) ||
      state.autofixRetry.attempts < 1 ||
      state.autofixRetry.attempts > 10 ||
      !isTimestamp(state.autofixRetry.nextAt))
  ) {
    return null;
  }
  if (
    state.state !== undefined &&
    state.state !== 'open' &&
    state.state !== 'merged' &&
    state.state !== 'closed'
  ) {
    return null;
  }
  if (state.title !== undefined && typeof state.title !== 'string') return null;
  if (state.headSha !== undefined && !isNonEmptyString(state.headSha)) {
    return null;
  }
  if (
    state.headRefName !== undefined &&
    !isSafeText(state.headRefName, SESSION_PR_REF_NAME_MAX_LENGTH)
  ) {
    return null;
  }
  if (
    state.baseRefName !== undefined &&
    !isSafeText(state.baseRefName, SESSION_PR_REF_NAME_MAX_LENGTH)
  ) {
    return null;
  }
  if (state.isDraft !== undefined && typeof state.isDraft !== 'boolean') {
    return null;
  }
  if (
    state.checks !== undefined &&
    state.checks !== 'passing' &&
    state.checks !== 'failing' &&
    state.checks !== 'pending' &&
    state.checks !== 'none'
  ) {
    return null;
  }
  if (
    state.mergeable !== undefined &&
    state.mergeable !== 'mergeable' &&
    state.mergeable !== 'conflicting'
  ) {
    return null;
  }
  if (
    state.mergeableObserved !== undefined &&
    state.mergeableObserved !== 'mergeable' &&
    state.mergeableObserved !== 'conflicting' &&
    state.mergeableObserved !== 'unknown'
  ) {
    return null;
  }
  if (
    state.mergeStateStatus !== undefined &&
    !isValidSessionPrMergeStateStatus(state.mergeStateStatus)
  ) {
    return null;
  }
  if (
    state.failingChecks !== undefined &&
    (!Array.isArray(state.failingChecks) ||
      state.failingChecks.length > SESSION_PR_ACTIVITY_FAILING_CHECKS_LIMIT ||
      !state.failingChecks.every((name) =>
        isSafeText(name, SESSION_PR_ACTIVITY_FAILING_CHECK_NAME_MAX_LENGTH),
      ))
  ) {
    return null;
  }
  if (
    state.failingChecksTotal !== undefined &&
    (typeof state.failingChecksTotal !== 'number' ||
      !Number.isInteger(state.failingChecksTotal) ||
      state.failingChecksTotal <= 0 ||
      state.failingChecksTotal > 10_000)
  ) {
    return null;
  }
  if (
    state.pendingChecks !== undefined &&
    (!Array.isArray(state.pendingChecks) ||
      state.pendingChecks.length > SESSION_PR_ACTIVITY_FAILING_CHECKS_LIMIT ||
      !state.pendingChecks.every((name) =>
        isSafeText(name, SESSION_PR_ACTIVITY_FAILING_CHECK_NAME_MAX_LENGTH),
      ))
  ) {
    return null;
  }
  if (
    state.pendingChecksTotal !== undefined &&
    (typeof state.pendingChecksTotal !== 'number' ||
      !Number.isInteger(state.pendingChecksTotal) ||
      state.pendingChecksTotal <= 0 ||
      state.pendingChecksTotal > 10_000)
  ) {
    return null;
  }
  if (
    state.awaitingApprovalChecks !== undefined &&
    (!Array.isArray(state.awaitingApprovalChecks) ||
      state.awaitingApprovalChecks.length >
        SESSION_PR_ACTIVITY_FAILING_CHECKS_LIMIT ||
      !state.awaitingApprovalChecks.every((name) =>
        isSafeText(name, SESSION_PR_ACTIVITY_FAILING_CHECK_NAME_MAX_LENGTH),
      ))
  ) {
    return null;
  }
  if (
    state.awaitingApprovalChecksTotal !== undefined &&
    (typeof state.awaitingApprovalChecksTotal !== 'number' ||
      !Number.isInteger(state.awaitingApprovalChecksTotal) ||
      state.awaitingApprovalChecksTotal <= 0 ||
      state.awaitingApprovalChecksTotal > 10_000)
  ) {
    return null;
  }
  if (
    state.reviewDecision !== undefined &&
    state.reviewDecision !== 'approved' &&
    state.reviewDecision !== 'changes_requested' &&
    state.reviewDecision !== 'review_required'
  ) {
    return null;
  }
  if (
    state.approvedBy !== undefined &&
    (!Array.isArray(state.approvedBy) ||
      state.approvedBy.length > SESSION_PR_ACTIVITY_APPROVED_BY_LIMIT ||
      !state.approvedBy.every((login) =>
        isSafeText(login, SESSION_PR_ACTIVITY_APPROVER_LOGIN_MAX_LENGTH),
      ))
  ) {
    return null;
  }
  if (
    state.approvedByTotal !== undefined &&
    (typeof state.approvedByTotal !== 'number' ||
      !Number.isInteger(state.approvedByTotal) ||
      state.approvedByTotal <= 0 ||
      state.approvedByTotal > 10_000)
  ) {
    return null;
  }
  if (
    state.changesRequestedBy !== undefined &&
    (!Array.isArray(state.changesRequestedBy) ||
      state.changesRequestedBy.length >
        SESSION_PR_ACTIVITY_CHANGES_REQUESTED_BY_LIMIT ||
      !state.changesRequestedBy.every((login) =>
        isSafeText(login, SESSION_PR_ACTIVITY_APPROVER_LOGIN_MAX_LENGTH),
      ))
  ) {
    return null;
  }
  if (
    state.changesRequestedByTotal !== undefined &&
    (typeof state.changesRequestedByTotal !== 'number' ||
      !Number.isInteger(state.changesRequestedByTotal) ||
      state.changesRequestedByTotal <= 0 ||
      state.changesRequestedByTotal > 10_000)
  ) {
    return null;
  }
  if (
    state.latestComment !== undefined &&
    !isCommentActivity(state.latestComment)
  ) {
    return null;
  }
  if (
    state.verification !== undefined &&
    !isValidSessionPrVerification(state.verification)
  ) {
    return null;
  }
  if (
    state.unresolvedReviewThreads !== undefined &&
    (typeof state.unresolvedReviewThreads !== 'number' ||
      !Number.isInteger(state.unresolvedReviewThreads) ||
      state.unresolvedReviewThreads <= 0 ||
      state.unresolvedReviewThreads > 10_000)
  ) {
    return null;
  }
  if (
    state.unresolvedReviewThreadsTruncated !== undefined &&
    state.unresolvedReviewThreadsTruncated !== true
  ) {
    return null;
  }
  if (
    state.unresolvedReviewThreadAuthors !== undefined &&
    (state.unresolvedReviewThreads === undefined ||
      !isValidSessionPrUnresolvedReviewThreadAuthors(
        state.unresolvedReviewThreadAuthors,
      ))
  ) {
    return null;
  }
  if (
    state.unresolvedReviewThreadAuthorsTotal !== undefined &&
    (state.unresolvedReviewThreads === undefined ||
      typeof state.unresolvedReviewThreadAuthorsTotal !== 'number' ||
      !Number.isInteger(state.unresolvedReviewThreadAuthorsTotal) ||
      state.unresolvedReviewThreadAuthorsTotal <= 0 ||
      state.unresolvedReviewThreadAuthorsTotal > 10_000)
  ) {
    return null;
  }
  let evalState: PrWatchEvalState | undefined;
  if (state.evalState !== undefined) {
    const parsed = parseEvalState(state.evalState);
    if (!parsed) return null;
    evalState = parsed;
  }
  let endedWatch: PrWatchEvalState | undefined;
  if (state.endedWatch !== undefined) {
    const parsed = parseEvalState(state.endedWatch);
    if (!parsed) return null;
    endedWatch = parsed;
  }
  let watchFingerprint: PrWatchStoredFingerprint | undefined;
  if (state.watchFingerprint !== undefined) {
    const parsed = parseWatchFingerprint(state.watchFingerprint);
    if (!parsed) return null;
    watchFingerprint = parsed;
  }
  if (
    state.ciFired !== undefined &&
    !isStringArray(state.ciFired, PR_WATCH_CI_FIRED_CAP)
  ) {
    return null;
  }
  if (
    state.delivered !== undefined &&
    !isStringArray(state.delivered, PR_WATCH_DELIVERED_CAP)
  ) {
    return null;
  }
  let pending: PrWatchPendingEntry[] | undefined;
  if (state.pending !== undefined) {
    if (
      !Array.isArray(state.pending) ||
      state.pending.length > PR_WATCH_PENDING_CAP
    ) {
      return null;
    }
    pending = [];
    for (const raw of state.pending) {
      const entry = parsePendingEntry(raw);
      if (!entry) return null;
      pending.push(entry);
    }
  }
  let audit: PrWatchAuditState | undefined;
  if (state.audit !== undefined) {
    const parsedAudit = parsePrWatchAuditState(state.audit);
    if (!parsedAudit) return null;
    audit = parsedAudit;
  }
  if (
    state.inboxAttention !== undefined &&
    (!isPrAttention(state.inboxAttention) ||
      state.inboxAttention.headSha !== state.headSha)
  ) {
    return null;
  }
  return {
    pr: {
      host: state.pr.host,
      repo: state.pr.repo,
      number: state.pr.number,
    },
    ...(owner ? { autofix: owner } : {}),
    ...(state.inboxAttention !== undefined
      ? { inboxAttention: state.inboxAttention }
      : {}),
    ...(state.lastBoundAt !== undefined
      ? { lastBoundAt: state.lastBoundAt }
      : {}),
    ...(state.observedAt !== undefined ? { observedAt: state.observedAt } : {}),
    ...(state.headObservedAt !== undefined
      ? { headObservedAt: state.headObservedAt }
      : {}),
    ...(state.detailObservedAt !== undefined
      ? { detailObservedAt: state.detailObservedAt }
      : {}),
    ...(state.commentsObservedAt !== undefined
      ? { commentsObservedAt: state.commentsObservedAt }
      : {}),
    ...(state.commentsChangedAt !== undefined
      ? { commentsChangedAt: state.commentsChangedAt }
      : {}),
    ...(state.commentSignalKeys !== undefined
      ? { commentSignalKeys: [...state.commentSignalKeys] }
      : {}),
    ...(state.autofixRetry !== undefined
      ? { autofixRetry: { ...state.autofixRetry } }
      : {}),
    ...(state.autofixBlockedDigest !== undefined
      ? { autofixBlockedDigest: state.autofixBlockedDigest }
      : {}),
    ...(state.state !== undefined ? { state: state.state } : {}),
    ...(state.title !== undefined ? { title: state.title } : {}),
    ...(state.headSha !== undefined ? { headSha: state.headSha } : {}),
    ...(state.headRefName !== undefined
      ? { headRefName: state.headRefName }
      : {}),
    ...(state.baseRefName !== undefined
      ? { baseRefName: state.baseRefName }
      : {}),
    ...(state.isDraft !== undefined ? { isDraft: state.isDraft } : {}),
    ...(state.checks !== undefined ? { checks: state.checks } : {}),
    ...(state.failingChecks !== undefined
      ? { failingChecks: [...state.failingChecks] }
      : {}),
    ...(state.failingChecksTotal !== undefined
      ? { failingChecksTotal: state.failingChecksTotal }
      : {}),
    ...(state.pendingChecks !== undefined
      ? { pendingChecks: [...state.pendingChecks] }
      : {}),
    ...(state.pendingChecksTotal !== undefined
      ? { pendingChecksTotal: state.pendingChecksTotal }
      : {}),
    ...(state.awaitingApprovalChecks !== undefined
      ? { awaitingApprovalChecks: [...state.awaitingApprovalChecks] }
      : {}),
    ...(state.awaitingApprovalChecksTotal !== undefined
      ? { awaitingApprovalChecksTotal: state.awaitingApprovalChecksTotal }
      : {}),
    ...(state.reviewDecision !== undefined
      ? { reviewDecision: state.reviewDecision }
      : {}),
    ...(state.approvedBy !== undefined
      ? { approvedBy: [...state.approvedBy] }
      : {}),
    ...(state.approvedByTotal !== undefined
      ? { approvedByTotal: state.approvedByTotal }
      : {}),
    ...(state.changesRequestedBy !== undefined
      ? { changesRequestedBy: [...state.changesRequestedBy] }
      : {}),
    ...(state.changesRequestedByTotal !== undefined
      ? { changesRequestedByTotal: state.changesRequestedByTotal }
      : {}),
    ...(state.mergeable !== undefined ? { mergeable: state.mergeable } : {}),
    ...(state.mergeableObserved !== undefined
      ? { mergeableObserved: state.mergeableObserved }
      : {}),
    ...(state.mergeStateStatus !== undefined
      ? { mergeStateStatus: state.mergeStateStatus }
      : {}),
    ...(state.latestComment !== undefined
      ? {
          latestComment: {
            id: state.latestComment.id,
            createdAt: state.latestComment.createdAt,
            ...(state.latestComment.author !== undefined
              ? { author: state.latestComment.author }
              : {}),
            ...(state.latestComment.excerpt !== undefined
              ? { excerpt: state.latestComment.excerpt }
              : {}),
          },
        }
      : {}),
    ...(state.verification !== undefined
      ? {
          verification: {
            status: state.verification.status,
            ...(state.verification.reason !== undefined
              ? { reason: state.verification.reason }
              : {}),
            ...(state.verification.headSha !== undefined
              ? { headSha: state.verification.headSha }
              : {}),
            ...(state.verification.assertionsPassed !== undefined
              ? { assertionsPassed: state.verification.assertionsPassed }
              : {}),
            ...(state.verification.assertionsFailed !== undefined
              ? { assertionsFailed: state.verification.assertionsFailed }
              : {}),
            ...(state.verification.assertionsTotal !== undefined
              ? { assertionsTotal: state.verification.assertionsTotal }
              : {}),
            updatedAt: state.verification.updatedAt,
            ...(state.verification.commentId !== undefined
              ? { commentId: state.verification.commentId }
              : {}),
          },
        }
      : {}),
    ...(state.unresolvedReviewThreads !== undefined
      ? { unresolvedReviewThreads: state.unresolvedReviewThreads }
      : {}),
    ...(state.unresolvedReviewThreadsTruncated !== undefined
      ? {
          unresolvedReviewThreadsTruncated:
            state.unresolvedReviewThreadsTruncated,
        }
      : {}),
    ...(state.unresolvedReviewThreadAuthors !== undefined
      ? {
          unresolvedReviewThreadAuthors:
            state.unresolvedReviewThreadAuthors.map((entry) => ({
              author: entry.author,
              count: entry.count,
            })),
        }
      : {}),
    ...(state.unresolvedReviewThreadAuthorsTotal !== undefined
      ? {
          unresolvedReviewThreadAuthorsTotal:
            state.unresolvedReviewThreadAuthorsTotal,
        }
      : {}),
    ...(evalState !== undefined ? { evalState } : {}),
    ...(endedWatch !== undefined ? { endedWatch } : {}),
    ...(watchFingerprint !== undefined ? { watchFingerprint } : {}),
    ...(state.ciFired !== undefined ? { ciFired: [...state.ciFired] } : {}),
    ...(state.delivered !== undefined
      ? { delivered: [...state.delivered] }
      : {}),
    ...(pending !== undefined ? { pending } : {}),
    ...(audit !== undefined ? { audit } : {}),
  };
}

export type PrWatchReadResult =
  | { kind: 'absent' }
  | { kind: 'invalid'; filePath: string }
  | { kind: 'state'; filePath: string; state: PrWatchState; rawDigest: string }
  | { kind: 'error'; filePath: string; error: unknown };

export interface PrWatchDiagnosticEval {
  awaitingBaseline?: 'checks';
  checksPending?: boolean;
  checksAwaitedSince?: string | null;
}

export interface PrWatchDiagnosticEntry {
  key: string;
  observedAt?: string;
  detailObservedAt?: string;
  eval?: PrWatchDiagnosticEval;
  ended: boolean;
  pendingCount: number;
  pendingKinds: PrTransitionType[];
}

export interface PrWatchDiagnosticsSnapshot {
  v: 1;
  now: string;
  watches: PrWatchDiagnosticEntry[];
  unreadableCount: number;
  invalidCount: number;
  truncated: boolean;
  unavailable?: true;
}

export const PR_WATCH_DIAGNOSTICS_MAX_WATCHES = 500;
const PR_WATCH_DIAGNOSTICS_READ_BATCH = 16;

export function projectPrWatchDiagnostic(
  state: PrWatchState,
): PrWatchDiagnosticEntry {
  const evalState = state.evalState;
  const pending = state.pending ?? [];
  const pendingKinds: PrTransitionType[] = [];
  for (const entry of pending) {
    if (!pendingKinds.includes(entry.type)) pendingKinds.push(entry.type);
  }
  return {
    key: prWatchFileKey(state.pr),
    ...(state.observedAt !== undefined ? { observedAt: state.observedAt } : {}),
    ...(state.detailObservedAt !== undefined
      ? { detailObservedAt: state.detailObservedAt }
      : {}),
    ...(evalState !== undefined
      ? {
          eval: {
            ...(evalState.awaitingBaseline === 'checks'
              ? { awaitingBaseline: 'checks' as const }
              : {}),
            ...(evalState.checksPending !== undefined
              ? { checksPending: evalState.checksPending }
              : {}),
            ...(evalState.checksAwaitedSince !== undefined
              ? { checksAwaitedSince: evalState.checksAwaitedSince }
              : {}),
          },
        }
      : {}),
    ended: state.endedWatch !== undefined,
    pendingCount: pending.length,
    pendingKinds,
  };
}

/**
 * Read-only diagnostics projection over the watch store. Never creates the
 * directory, takes no mutex, and omits filesystem paths from its output.
 */
export async function listPrWatchDiagnostics(
  watchDir: string,
  options?: { now?: number; maxWatches?: number },
): Promise<PrWatchDiagnosticsSnapshot> {
  const maxWatches = Math.max(
    0,
    options?.maxWatches ?? PR_WATCH_DIAGNOSTICS_MAX_WATCHES,
  );
  const snapshot: PrWatchDiagnosticsSnapshot = {
    v: 1,
    now: new Date(options?.now ?? Date.now()).toISOString(),
    watches: [],
    unreadableCount: 0,
    invalidCount: 0,
    truncated: false,
  };
  let files: string[];
  try {
    files = await listPrWatchStateFiles(watchDir);
  } catch {
    return { ...snapshot, unavailable: true };
  }
  files.sort();
  if (files.length > maxWatches) snapshot.truncated = true;
  const selected = files.slice(0, maxWatches);
  for (
    let start = 0;
    start < selected.length;
    start += PR_WATCH_DIAGNOSTICS_READ_BATCH
  ) {
    const batch = selected.slice(
      start,
      start + PR_WATCH_DIAGNOSTICS_READ_BATCH,
    );
    const reads = await Promise.all(
      batch.map(async (fileName) => ({
        fileName,
        read: await readPrWatchFile(path.join(watchDir, fileName), undefined, {
          digest: false,
        }),
      })),
    );
    for (const { fileName, read } of reads) {
      if (read.kind === 'absent') continue;
      if (read.kind === 'invalid') {
        snapshot.invalidCount += 1;
        continue;
      }
      if (read.kind === 'error') {
        snapshot.unreadableCount += 1;
        continue;
      }
      if (
        path.basename(prWatchFilePath(watchDir, read.state.pr)) !== fileName
      ) {
        snapshot.invalidCount += 1;
        continue;
      }
      snapshot.watches.push(projectPrWatchDiagnostic(read.state));
    }
  }
  snapshot.watches.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return snapshot;
}

const MAX_PR_WATCH_STATE_BYTES = 2 * 1024 * 1024;

function prWatchRawDigest(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

function effectiveUid(): number | undefined {
  return process.geteuid?.();
}

function uidMismatchError(
  filePath: string,
  owner: number,
): NodeJS.ErrnoException {
  const uid = effectiveUid();
  return Object.assign(
    new Error(
      `PR watch file ${filePath} is owned by uid ${owner}, not the effective uid ${uid}; skipping it.`,
    ),
    { code: 'EUID_MISMATCH' },
  );
}

/**
 * Read one PR's watch file. The caller holds the PR's PathMutexRegistry lock;
 * this function takes no lock of its own. Absent and invalid content initialise
 * silently; any other read error fails closed so the caller skips the tick.
 */
export async function readPrWatchState(
  watchDir: string,
  identity: PrWatchIdentity,
): Promise<PrWatchReadResult> {
  return readPrWatchFile(prWatchFilePath(watchDir, identity), identity);
}

export async function readPrWatchFile(
  filePath: string,
  identity?: PrWatchIdentity,
  options?: { digest?: boolean },
): Promise<PrWatchReadResult> {
  let stats;
  try {
    stats = await fsPromises.lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'absent' };
    }
    return { kind: 'error', filePath, error };
  }
  const uid = effectiveUid();
  if (uid !== undefined && stats.uid !== uid) {
    return {
      kind: 'error',
      filePath,
      error: uidMismatchError(filePath, stats.uid),
    };
  }
  if (!stats.isFile()) {
    return {
      kind: 'error',
      filePath,
      error: Object.assign(
        new Error(`PR watch path ${filePath} is not a regular file.`),
        { code: 'ENOTREG' },
      ),
    };
  }
  let handle: FileHandle;
  try {
    handle = await openNoFollow(filePath, { nonBlocking: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return { kind: 'absent' };
    }
    if (code === 'ELOOP') {
      return {
        kind: 'error',
        filePath,
        error: Object.assign(
          new Error(`PR watch path ${filePath} is not a regular file.`),
          { code: 'ENOTREG' },
        ),
      };
    }
    return { kind: 'error', filePath, error };
  }
  let raw: string;
  try {
    const openedStats = await handle.stat();
    if (uid !== undefined && openedStats.uid !== uid) {
      return {
        kind: 'error',
        filePath,
        error: uidMismatchError(filePath, openedStats.uid),
      };
    }
    if (!openedStats.isFile()) {
      return {
        kind: 'error',
        filePath,
        error: Object.assign(
          new Error(`PR watch path ${filePath} is not a regular file.`),
          { code: 'ENOTREG' },
        ),
      };
    }
    if (openedStats.size > MAX_PR_WATCH_STATE_BYTES) {
      return {
        kind: 'error',
        filePath,
        error: Object.assign(
          new Error(`PR watch path ${filePath} exceeds maximum size.`),
          { code: 'EFBIG' },
        ),
      };
    }
    raw = await handle.readFile('utf-8');
  } catch (error) {
    return { kind: 'error', filePath, error };
  } finally {
    await handle.close().catch(() => {});
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: 'invalid', filePath };
  }
  const state = parsePrWatchState(parsed, identity);
  if (!state) return { kind: 'invalid', filePath };
  return {
    kind: 'state',
    filePath,
    state,
    rawDigest: options?.digest === false ? '' : prWatchRawDigest(raw),
  };
}

async function ensureWatchDir(watchDir: string): Promise<void> {
  let stats;
  try {
    stats = await fsPromises.lstat(watchDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      await fsPromises.mkdir(watchDir, { recursive: true, mode: 0o700 });
      return;
    }
    throw error;
  }
  if (!stats.isDirectory()) {
    throw Object.assign(
      new Error(`PR watch directory ${watchDir} is not a directory.`),
      { code: 'ENOTDIR' },
    );
  }
  const uid = effectiveUid();
  if (uid !== undefined && stats.uid !== uid) {
    throw uidMismatchError(watchDir, stats.uid);
  }
}

/**
 * Replace one PR's watch file with a temp file beside the target renamed over
 * it. The caller holds the PR's lock and must already have read the file in
 * this lock hold; a target owned by another uid is refused, never written in
 * place.
 */
export async function writePrWatchState(
  watchDir: string,
  identity: PrWatchIdentity,
  state: PrWatchState,
): Promise<void> {
  const validated = parsePrWatchState(state, identity);
  if (!validated) {
    throw new Error('Refusing to write an invalid PR watch state.');
  }
  await ensureWatchDir(watchDir);
  const filePath = prWatchFilePath(watchDir, identity);
  let preserveExistingAudit: PrWatchAuditState | undefined;
  try {
    const stats = await fsPromises.lstat(filePath);
    const uid = effectiveUid();
    if (uid !== undefined && stats.uid !== uid) {
      throw uidMismatchError(filePath, stats.uid);
    }
    if (!stats.isFile()) {
      throw Object.assign(
        new Error(`PR watch path ${filePath} is not a regular file.`),
        { code: 'ENOTREG' },
      );
    }
    // Preserve persisted audit state when a writer (e.g. observation refresh)
    // omits the `audit` property entirely; an explicit `audit: undefined`
    // property clears it.
    if (!Object.hasOwn(state, 'audit')) {
      const existing = await readPrWatchState(watchDir, identity);
      if (existing.kind === 'error') {
        const code = (existing.error as NodeJS.ErrnoException | undefined)
          ?.code;
        if (code !== 'EFBIG') {
          throw existing.error;
        }
      } else if (
        existing.kind === 'state' &&
        existing.state.audit !== undefined
      ) {
        preserveExistingAudit = existing.state.audit;
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  const toWrite: PrWatchState =
    preserveExistingAudit !== undefined
      ? { ...validated, audit: preserveExistingAudit }
      : validated;
  const tempPath = path.join(
    watchDir,
    `.${path.basename(filePath)}.${randomUUID()}.tmp`,
  );
  let handle: FileHandle | undefined;
  try {
    handle = await fsPromises.open(
      tempPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      0o600,
    );
    const data = Buffer.from(JSON.stringify(toWrite, null, 2), 'utf-8');
    let offset = 0;
    while (offset < data.length) {
      const { bytesWritten } = await handle.write(
        data,
        offset,
        data.length - offset,
      );
      if (bytesWritten <= 0) {
        throw Object.assign(
          new Error(`Short write to PR watch temp file ${tempPath}.`),
          { code: 'EIO' },
        );
      }
      offset += bytesWritten;
    }
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fsPromises.rename(tempPath, filePath);
  } catch (error) {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // The temp file is removed below.
      }
    }
    try {
      await fsPromises.unlink(tempPath);
    } catch {
      // A failed write may never have created the temp file.
    }
    throw error;
  }
}

export async function updatePrWatchAuditState(
  watchDir: string,
  identity: PrWatchIdentity,
  audit: PrWatchAuditState | undefined,
): Promise<boolean> {
  const existing = await readPrWatchState(watchDir, identity);
  if (existing.kind !== 'state') {
    return false;
  }
  await writePrWatchState(watchDir, identity, {
    ...existing.state,
    audit,
  });
  return true;
}

export interface DeletePrWatchStateOptions {
  /**
   * When set, re-verify the on-disk file's SHA-256 digest immediately before
   * unlinking and skip deletion (returning `false`) if another writer persisted
   * any update across the caller's async read/delete boundary.
   */
  expectedDigest?: string;
}

export async function deletePrWatchState(
  watchDir: string,
  identity: PrWatchIdentity,
  options?: DeletePrWatchStateOptions,
): Promise<boolean> {
  return deletePrWatchStateFile(
    watchDir,
    path.basename(prWatchFilePath(watchDir, identity)),
    options,
  );
}

/** Lists 40-hex `.json` PR state filenames currently on disk in `watchDir`. */
export async function listPrWatchStateFiles(
  watchDir: string,
): Promise<string[]> {
  try {
    return (await fsPromises.readdir(watchDir)).filter((name) =>
      STATE_FILE_PATTERN.test(name),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** Deletes a single 40-hex `.json` state file under `watchDir` with uid/regular-file checks. */
export async function deletePrWatchStateFile(
  watchDir: string,
  fileName: string,
  options?: DeletePrWatchStateOptions,
): Promise<boolean> {
  if (!STATE_FILE_PATTERN.test(fileName)) return false;
  const filePath = path.join(watchDir, fileName);
  let stats;
  try {
    stats = await fsPromises.lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  const uid = effectiveUid();
  if (uid !== undefined && stats.uid !== uid) {
    throw uidMismatchError(filePath, stats.uid);
  }
  if (!stats.isFile()) {
    throw Object.assign(
      new Error(`PR watch path ${filePath} is not a regular file.`),
      { code: 'ENOTREG' },
    );
  }
  if (options?.expectedDigest !== undefined) {
    let handle: FileHandle;
    try {
      handle = await openNoFollow(filePath, { nonBlocking: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return false;
      if (code === 'ELOOP') {
        throw Object.assign(
          new Error(`PR watch path ${filePath} is not a regular file.`),
          { code: 'ENOTREG' },
        );
      }
      throw error;
    }
    try {
      const openedStats = await handle.stat();
      if (uid !== undefined && openedStats.uid !== uid) {
        throw uidMismatchError(filePath, openedStats.uid);
      }
      if (!openedStats.isFile()) {
        throw Object.assign(
          new Error(`PR watch path ${filePath} is not a regular file.`),
          { code: 'ENOTREG' },
        );
      }
      if (openedStats.size > MAX_PR_WATCH_STATE_BYTES) {
        return false;
      }
      const raw = await handle.readFile('utf-8');
      if (prWatchRawDigest(raw) !== options.expectedDigest) {
        return false;
      }
    } finally {
      await handle.close().catch(() => {});
    }
  }
  try {
    await fsPromises.unlink(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Minimum age before an orphaned temp file is swept on claim. Because async
 * `writePrWatchState` yields across open/write/sync/rename while another
 * context may run `claimPrWatchOwnership` in the same watch directory, a fresh
 * temp file may still belong to an in-flight write.
 */
export const PR_WATCH_TEMP_SWEEP_MIN_AGE_MS = 60_000;

/** Remove stale temp files left by a crash mid-write; called after a claim. */
export async function sweepPrWatchTempFiles(
  watchDir: string,
  minAgeMs = PR_WATCH_TEMP_SWEEP_MIN_AGE_MS,
): Promise<number> {
  let removed = 0;
  const now = Date.now();
  for (const entry of await fsPromises.readdir(watchDir, {
    withFileTypes: true,
  })) {
    if (!entry.isFile() || !TEMP_FILE_PATTERN.test(entry.name)) continue;
    const tempPath = path.join(watchDir, entry.name);
    try {
      if (minAgeMs > 0) {
        const stats = await fsPromises.lstat(tempPath);
        if (now - stats.mtimeMs < minAgeMs) continue;
      }
      await fsPromises.unlink(tempPath);
      removed += 1;
    } catch {
      // Best-effort: a temp file may disappear between readdir and unlink.
    }
  }
  return removed;
}

export interface PrWatchOwnerRecord {
  pid: number;
  procStart?: string | null;
  pidNs?: number | null;
  startedAt: string;
}

export function buildPrWatchOwnerRecord(): PrWatchOwnerRecord {
  return {
    pid: process.pid,
    procStart: readPidfileProcessToken(process.pid),
    pidNs: readPidfileNamespaceId(),
    startedAt: new Date().toISOString(),
  };
}

function parseOwnerRecord(value: unknown): PrWatchOwnerRecord | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Partial<PrWatchOwnerRecord>;
  if (
    typeof record.pid !== 'number' ||
    !Number.isSafeInteger(record.pid) ||
    record.pid <= 0 ||
    !isTimestamp(record.startedAt)
  ) {
    return null;
  }
  if (
    record.procStart !== undefined &&
    record.procStart !== null &&
    typeof record.procStart !== 'string'
  ) {
    return null;
  }
  if (
    record.pidNs !== undefined &&
    record.pidNs !== null &&
    typeof record.pidNs !== 'number'
  ) {
    return null;
  }
  return {
    pid: record.pid,
    ...(record.procStart !== undefined ? { procStart: record.procStart } : {}),
    ...(record.pidNs !== undefined ? { pidNs: record.pidNs } : {}),
    startedAt: record.startedAt,
  };
}

/**
 * This process owns the record: ours, local, and still the same process. The
 * claim's `retained` branch and the shutdown release share this one predicate
 * so a future widening of the identity discriminator cannot land on only one
 * of them — which would let shutdown delete a record the claim refuses.
 */
function isOwnedByThisProcess(record: PrWatchOwnerRecord): boolean {
  return (
    record.pid === process.pid &&
    isLocalIdentity(record) &&
    isSameProcess(record.pid, record.procStart)
  );
}

function sameOwnerRecord(
  a: PrWatchOwnerRecord,
  b: PrWatchOwnerRecord,
): boolean {
  return (
    a.pid === b.pid &&
    (a.procStart ?? null) === (b.procStart ?? null) &&
    (a.pidNs ?? null) === (b.pidNs ?? null) &&
    a.startedAt === b.startedAt
  );
}

type OwnerFileRead =
  | { kind: 'absent' }
  | { kind: 'content'; raw: string }
  | { kind: 'error'; reason: string };

/**
 * Read the owner record without following links or blocking on a FIFO. The
 * watch directory is private, but a same-uid session can still plant a special
 * file there; the claim runs on the refresh tick and must not hang.
 */
async function readOwnerFileGuarded(ownerPath: string): Promise<OwnerFileRead> {
  let stats;
  try {
    stats = await fsPromises.lstat(ownerPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'absent' };
    }
    return {
      kind: 'error',
      reason: `cannot stat ${ownerPath}: ${String(error)}`,
    };
  }
  if (!stats.isFile()) {
    return { kind: 'error', reason: `${ownerPath} is not a regular file` };
  }
  let handle: FileHandle;
  try {
    handle = await openNoFollow(ownerPath, { nonBlocking: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'absent' };
    }
    return {
      kind: 'error',
      reason: `cannot open ${ownerPath}: ${String(error)}`,
    };
  }
  try {
    if (!(await handle.stat()).isFile()) {
      return { kind: 'error', reason: `${ownerPath} is not a regular file` };
    }
    return { kind: 'content', raw: await handle.readFile('utf-8') };
  } catch (error) {
    return {
      kind: 'error',
      reason: `cannot read ${ownerPath}: ${String(error)}`,
    };
  } finally {
    await handle.close().catch(() => {});
  }
}

export type PrWatchClaimResult =
  | { kind: 'claimed'; record: PrWatchOwnerRecord }
  | { kind: 'retained'; record: PrWatchOwnerRecord }
  | {
      kind: 'blocked';
      reason: string;
      ownerPid?: number;
      unverifiedOwner?: boolean;
    };

function defaultLog(message: string): void {
  process.stderr.write(`[pr-watch] ${message}\n`);
}

async function checkDirectoryOwnership(
  watchDir: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  let stats;
  try {
    stats = await fsPromises.lstat(watchDir);
  } catch (error) {
    return { ok: false, reason: `cannot stat ${watchDir}: ${String(error)}` };
  }
  if (!stats.isDirectory()) {
    return { ok: false, reason: `${watchDir} is not a directory` };
  }
  const uid = effectiveUid();
  if (uid !== undefined && stats.uid !== uid) {
    return {
      ok: false,
      reason: `${watchDir} is owned by uid ${stats.uid}, not effective uid ${uid}`,
    };
  }
  let entries;
  try {
    entries = await fsPromises.readdir(watchDir, { withFileTypes: true });
  } catch (error) {
    return { ok: false, reason: `cannot list ${watchDir}: ${String(error)}` };
  }
  for (const entry of entries) {
    const entryPath = path.join(watchDir, entry.name);
    let entryStats;
    try {
      entryStats = await fsPromises.lstat(entryPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        // Entry vanished concurrently (rename/unlink) between readdir and lstat.
        continue;
      }
      return {
        ok: false,
        reason: `cannot stat ${entryPath}: ${String(error)}`,
      };
    }
    if (uid !== undefined && entryStats.uid !== uid) {
      return {
        ok: false,
        reason: `${entryPath} is owned by uid ${entryStats.uid}, not effective uid ${uid}`,
      };
    }
  }
  return { ok: true };
}

/**
 * Claim the watch directory's owner record, following the channel pidfile's
 * identity rules at a caller-chosen path. A provably dead local record is
 * swept; a record this machine cannot verify blocks the claim and is named on
 * every attempt. Every blocked outcome is logged through `log`, so a daemon
 * that does not hold the record never silently skips PR watch. Observation-only
 * daemons use a workspace-scoped `pr-watch-ui/<hash>` directory instead of
 * sharing `pr-watch/owner.pid` with drain-enabled daemons.
 */
export async function claimPrWatchOwnership(
  watchDir: string,
  log: (message: string) => void = defaultLog,
): Promise<PrWatchClaimResult> {
  const result = await attemptPrWatchClaim(watchDir, log);
  if (result.kind === 'blocked') {
    log(`not claiming PR watch: ${result.reason}`);
  }
  return result;
}

async function attemptPrWatchClaim(
  watchDir: string,
  log: (message: string) => void,
): Promise<PrWatchClaimResult> {
  try {
    await fsPromises.mkdir(watchDir, { recursive: true, mode: 0o700 });
  } catch (error) {
    return {
      kind: 'blocked',
      reason: `cannot create ${watchDir}: ${String(error)}`,
    };
  }
  const ownership = await checkDirectoryOwnership(watchDir);
  if (!ownership.ok) {
    return { kind: 'blocked', reason: ownership.reason };
  }
  if (process.platform !== 'win32') {
    try {
      const mode = (await fsPromises.lstat(watchDir)).mode & 0o777;
      if ((mode & 0o077) !== 0) await fsPromises.chmod(watchDir, 0o700);
    } catch (error) {
      return {
        kind: 'blocked',
        reason: `cannot secure ${watchDir}: ${String(error)}`,
      };
    }
  }
  const ownerPath = prWatchOwnerPath(watchDir);
  try {
    return await withChannelPidfileLockAsync(
      ownerPath,
      async () => {
        let existing: PrWatchOwnerRecord | null = null;
        let staleRecord = false;
        const ownerFile = await readOwnerFileGuarded(ownerPath);
        if (ownerFile.kind === 'error') {
          return { kind: 'blocked', reason: ownerFile.reason };
        }
        if (ownerFile.kind === 'content') {
          try {
            existing = parseOwnerRecord(JSON.parse(ownerFile.raw));
          } catch {
            existing = null;
          }
          if (existing && !isLocalIdentity(existing)) {
            return {
              kind: 'blocked',
              reason: `${ownerPath} holds a record this machine cannot verify, written before a reboot or by another machine or PID namespace sharing this home. Confirm no PR watch owner is running, then delete that file to claim again.`,
              unverifiedOwner: true,
            };
          }
          if (existing && isSameProcess(existing.pid, existing.procStart)) {
            if (isOwnedByThisProcess(existing)) {
              return { kind: 'retained', record: existing };
            }
            return {
              kind: 'blocked',
              reason: `${ownerPath} is held by live pid ${existing.pid}`,
              ownerPid: existing.pid,
            };
          }
          // A dead or invalid local record is transient. Build the replacement
          // before sweeping it so a token-read failure leaves the old record in
          // place for the next attempt.
          staleRecord = true;
        }
        let record: PrWatchOwnerRecord;
        try {
          record = buildPrWatchOwnerRecord();
        } catch (error) {
          return {
            kind: 'blocked',
            reason: `cannot build owner record: ${String(error)}`,
          };
        }
        if (staleRecord) {
          try {
            await fsPromises.unlink(ownerPath);
          } catch (error) {
            return {
              kind: 'blocked',
              reason: `cannot sweep stale ${ownerPath}: ${String(error)}`,
            };
          }
        }
        try {
          await fsPromises.writeFile(
            ownerPath,
            JSON.stringify(record, null, 2),
            {
              encoding: 'utf-8',
              flag: 'wx',
              mode: 0o600,
            },
          );
        } catch (error) {
          return {
            kind: 'blocked',
            reason: `cannot create ${ownerPath}: ${String(error)}`,
          };
        }
        try {
          await sweepPrWatchTempFiles(watchDir);
        } catch (error) {
          // The claim already succeeded; a failed sweep must not report it as
          // blocked and leave the live owner record looking like a failure.
          log(`claimed PR watch but temp sweep failed: ${String(error)}`);
        }
        return { kind: 'claimed', record };
      },
      { dirMode: 0o700 },
    );
  } catch (error) {
    return {
      kind: 'blocked',
      reason: `cannot lock ${ownerPath}: ${String(error)}`,
    };
  }
}

/**
 * Why a shutdown release did or did not remove the owner record. `absent` is
 * the ordinary "this daemon never claimed" case and stays silent; the other
 * refusals are worth a line, because otherwise an operator cannot tell them
 * apart from a clean release.
 */
export type PrWatchReleaseOutcome =
  | 'released'
  | 'absent'
  | 'foreign'
  | 'unreadable'
  | 'lock';

/**
 * Release the owner record only when this process is the owner. Shutdown holds
 * no handle on the record a claim returned — the observation and the drain
 * each claim independently — so it reads the file and verifies identity by the
 * claim's own predicate. A daemon that never claimed, or whose record a
 * successor already replaced, removes nothing. The re-read inside the release
 * is still authoritative: this outer read only decides whether to try.
 */
export async function releaseOwnedPrWatch(
  watchDir: string,
  shouldRelease?: () => boolean,
): Promise<PrWatchReleaseOutcome> {
  if (shouldRelease && !shouldRelease()) return 'absent';
  try {
    await fsPromises.lstat(watchDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent';
  }
  const ownerFile = await readOwnerFileGuarded(prWatchOwnerPath(watchDir));
  if (ownerFile.kind === 'absent') return 'absent';
  if (ownerFile.kind !== 'content') return 'unreadable';
  let current: PrWatchOwnerRecord | null;
  try {
    current = parseOwnerRecord(JSON.parse(ownerFile.raw));
  } catch {
    return 'unreadable';
  }
  if (!current) return 'unreadable';
  if (!isOwnedByThisProcess(current)) return 'foreign';
  if (await releasePrWatchOwnership(watchDir, current, shouldRelease)) {
    return 'released';
  }
  return shouldRelease && !shouldRelease() ? 'absent' : 'lock';
}

/** Remove the owner record only when it is still the expected one. */
export async function releasePrWatchOwnership(
  watchDir: string,
  expected: PrWatchOwnerRecord,
  shouldRelease?: () => boolean,
): Promise<boolean> {
  if (shouldRelease && !shouldRelease()) return false;
  // Stay missing when absent; if a concurrent removal slips past this check,
  // the lock helper still recreates the directory privately via dirMode.
  try {
    await fsPromises.lstat(watchDir);
  } catch {
    return false;
  }
  const ownerPath = prWatchOwnerPath(watchDir);
  try {
    return await withChannelPidfileLockAsync(
      ownerPath,
      async () => {
        if (shouldRelease && !shouldRelease()) return false;
        const ownerFile = await readOwnerFileGuarded(ownerPath);
        if (ownerFile.kind !== 'content') return false;
        let current: PrWatchOwnerRecord | null;
        try {
          current = parseOwnerRecord(JSON.parse(ownerFile.raw));
        } catch {
          return false;
        }
        if (!current || !sameOwnerRecord(current, expected)) return false;
        // Re-check immediately before unlinking after the async re-read so a
        // same-process retain-claim during the read cannot be unlinked.
        if (shouldRelease && !shouldRelease()) return false;
        try {
          await fsPromises.unlink(ownerPath);
          return true;
        } catch {
          return false;
        }
      },
      { dirMode: 0o700 },
    );
  } catch {
    return false;
  }
}
