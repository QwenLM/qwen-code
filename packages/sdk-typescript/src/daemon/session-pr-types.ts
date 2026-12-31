/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface DaemonSessionPrCommentActivity {
  id: string;
  createdAt: string;
  author?: string;
  excerpt?: string;
}

export interface DaemonSessionPrUnresolvedReviewThreadAuthor {
  author: string;
  count: number;
}

export type DaemonSessionPrVerificationStatus =
  | 'running'
  | 'passed'
  | 'passed_with_findings'
  | 'failed'
  | 'inconclusive'
  | 'incomplete';

export type DaemonSessionPrVerificationReason =
  | 'merge_ready'
  | 'findings'
  | 'blocked'
  | 'flaky'
  | 'build_failed'
  | 'cancelled'
  | 'timeout'
  | 'infra_error'
  | 'skipped'
  | 'unavailable'
  | 'inconclusive';

export interface DaemonSessionPrVerification {
  status: DaemonSessionPrVerificationStatus;
  reason?: DaemonSessionPrVerificationReason;
  headSha?: string;
  assertionsPassed?: number;
  assertionsFailed?: number;
  assertionsTotal?: number;
  updatedAt: string;
  commentId?: string;
}

export type DaemonSessionPrReviewDecision =
  | 'approved'
  | 'changes_requested'
  | 'review_required';

export type DaemonSessionPrMergeStateStatus =
  | 'behind'
  | 'blocked'
  | 'clean'
  | 'dirty'
  | 'draft'
  | 'has_hooks'
  | 'unknown'
  | 'unstable';

export type PrAttentionReason = {
  kind: 'review' | 'thread' | 'ci' | 'conflict' | 'behind';
  key: string;
  state: 'action' | 'waiting' | 'unknown' | 'cleared';
  evidence: string;
};

export type PrAttention = {
  headSha: string;
  observedAt: string;
  validUntil: string;
  complete: boolean;
  reasons: PrAttentionReason[];
};

export interface DaemonSessionPrActivity {
  observedAt: string;
  inboxAttention?: PrAttention;
  commentsObservedAt?: string;
  headSha?: string;
  isDraft?: boolean;
  mergeable?: 'mergeable' | 'conflicting' | 'unknown';
  mergeStateStatus?: DaemonSessionPrMergeStateStatus;
  checks?: 'none' | 'passing' | 'failing' | 'pending';
  failingChecks?: string[];
  failingChecksTotal?: number;
  pendingChecks?: string[];
  pendingChecksTotal?: number;
  reviewDecision?: DaemonSessionPrReviewDecision | null;
  approvedBy?: string[];
  approvedByTotal?: number;
  changesRequestedBy?: string[];
  changesRequestedByTotal?: number;
  latestComment?: DaemonSessionPrCommentActivity;
  verification?: DaemonSessionPrVerification;
  unresolvedReviewThreads?: number;
  unresolvedReviewThreadsTruncated?: true;
  unresolvedReviewThreadAuthors?: DaemonSessionPrUnresolvedReviewThreadAuthor[];
  unresolvedReviewThreadAuthorsTotal?: number;
}

export type DaemonSessionPrRole = 'review' | 'verify' | 'fix';

/** GitHub pull request bound to a session (e.g. created from the Web Shell Git dialog). */
export interface DaemonSessionPrInfo {
  dependsOnPrs?: ReadonlyArray<{ number: number; url: string }>;
  /** Last explicit dependency set/clear write; orders stale snapshot merges. */
  dependsOnPrsUpdatedAt?: string;
  number: number;
  url: string;
  /** Snapshot of the PR's state at last bind/refresh; optional. */
  state?: 'open' | 'merged' | 'closed';
  /** Daemon-derived activity; absent until a full GitHub view succeeds. */
  activity?: DaemonSessionPrActivity;
  /**
   * Binding provenance: `create`/`worktree` are the session's own delivery
   * units; `review` is a PR merely mentioned in a review/verify command and is
   * not this session's work. Absent on bindings persisted before provenance.
   */
  source?: 'create' | 'worktree' | 'review';
  /**
   * Role this session performs for the PR; absent on untyped or legacy
   * bindings.
   */
  role?: DaemonSessionPrRole;
  /**
   * Issues the PR closes (its GitHub closing references), derived by the
   * daemon's refresh sweep; absent until the first sweep after binding.
   */
  issues?: DaemonSessionIssueInfo[];
  /**
   * The PR's head branch, snapshotted by the daemon's refresh sweep. Absent on
   * bindings persisted before branch refs were recorded, and on PRs the sweep
   * could not list (another repository, or beyond gh's list window).
   */
  headRefName?: string;
  /**
   * The PR's base branch — the upstream a stacked PR builds on. Same absence
   * semantics as `headRefName`.
   */
  baseRefName?: string;
}

export interface DaemonSessionIssueInfo {
  number: number;
  url: string;
  /** Snapshot of the issue's state at last refresh; optional. */
  state?: 'open' | 'completed' | 'not_planned';
}

export interface DaemonSessionPrUpdateBranchOptions {
  expectedHeadSha?: string;
}

export interface DaemonSessionPrUpdateBranchResult {
  updated: boolean;
  message: string;
  /** Refreshed binding snapshot when post-action refresh succeeded. */
  pr?: DaemonSessionPrInfo;
}

export interface DaemonSessionPrBlockingReview {
  /** Positive numeric GitHub review database id (BigInt serialized as string). */
  id: string;
  author: string;
  submittedAt: string;
  commitSha?: string;
  bodyExcerpt?: string;
}

export interface DaemonSessionPrBlockingReviewsResult {
  state: 'open' | 'merged' | 'closed';
  headSha?: string;
  viewerLogin?: string;
  reviews: DaemonSessionPrBlockingReview[];
  truncated?: boolean;
}

export interface DaemonSessionPrDismissReviewOptions {
  message: string;
}

export interface DaemonSessionPrDismissReviewResult {
  dismissed: boolean;
  reviewId: string;
  /** Refreshed binding snapshot when post-action refresh succeeded. */
  pr?: DaemonSessionPrInfo;
}

export type DaemonSessionPrMergeMethod = 'merge' | 'squash' | 'rebase';

export interface DaemonSessionPrAutoMergeRequest {
  enabledAt?: string;
  mergeMethod?: DaemonSessionPrMergeMethod;
  enabledBy?: string;
}

export interface DaemonSessionPrMergeCommitDefault {
  title?: string;
  message?: string;
  /** True when the default message exceeded the preview transfer cap. */
  messageTruncated?: boolean;
}

export interface DaemonSessionPrMergeDefaultCommitMessages {
  squash?: DaemonSessionPrMergeCommitDefault;
  merge?: DaemonSessionPrMergeCommitDefault;
}

export interface DaemonSessionPrMergeInfo {
  state: 'open' | 'merged' | 'closed';
  isDraft: boolean;
  title?: string;
  headSha?: string;
  headRefName?: string;
  baseRefName?: string;
  mergeable?: 'mergeable' | 'conflicting' | 'unknown';
  mergeStateStatus?: DaemonSessionPrMergeStateStatus;
  /** True when the pull request's base branch has a merge queue enabled. */
  isMergeQueueEnabled?: boolean;
  allowedMergeMethods: DaemonSessionPrMergeMethod[];
  autoMergeAllowed: boolean;
  autoMergeRequest: DaemonSessionPrAutoMergeRequest | null;
  viewerCanMergeAsAdmin?: boolean;
  viewerLogin?: string;
  defaultCommitMessages?: DaemonSessionPrMergeDefaultCommitMessages;
}

export interface DaemonSessionPrMergeOptions {
  method: DaemonSessionPrMergeMethod;
  expectedHeadSha: string;
  commitTitle?: string;
  commitMessage?: string;
}

export interface DaemonSessionPrMergeResult {
  merged: boolean;
  method: DaemonSessionPrMergeMethod;
  sha?: string;
  message: string;
  /** Refreshed binding snapshot when post-action refresh succeeded. */
  pr?: DaemonSessionPrInfo;
}

export interface DaemonSessionPrEnableAutoMergeOptions {
  method: DaemonSessionPrMergeMethod;
  expectedHeadSha: string;
  commitTitle?: string;
  commitMessage?: string;
}

export interface DaemonSessionPrEnableAutoMergeResult {
  autoMergeEnabled: boolean;
  method: DaemonSessionPrMergeMethod;
  enabledAt?: string;
  /** Refreshed binding snapshot when post-action refresh succeeded. */
  pr?: DaemonSessionPrInfo;
}

export interface DaemonSessionPrDisableAutoMergeResult {
  autoMergeDisabled: boolean;
  /** Refreshed binding snapshot when post-action refresh succeeded. */
  pr?: DaemonSessionPrInfo;
}

export interface DaemonSessionPrRetargetInfo {
  state: 'open' | 'merged' | 'closed';
  isDraft: boolean;
  isCrossRepository?: boolean;
  title?: string;
  headSha?: string;
  headRefName?: string;
  baseRefName?: string;
  defaultBranch?: string;
  branches: string[];
  branchesTruncated?: boolean;
  viewerLogin?: string;
  viewerCanUpdate?: boolean;
}

export interface DaemonSessionPrRetargetOptions {
  baseBranch: string;
  expectedBaseRefName: string;
}

export interface DaemonSessionPrRetargetResult {
  retargeted: boolean;
  previousBaseRefName: string;
  baseRefName: string;
  headRefName?: string;
  /** Refreshed binding snapshot when post-action refresh succeeded. */
  pr?: DaemonSessionPrInfo;
}
