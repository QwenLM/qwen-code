/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionPrCommentActivity } from '@qwen-code/sdk/daemon';
import type { PrAttentionState } from './prAttention';

export type PrSuggestionKind =
  | 'conflict'
  | 'ci'
  | 'verify'
  | 'review'
  | 'changes'
  | 'behind'
  | 'comment'
  | 'all'
  | 'analyze'
  | 'deep';

export type PrSuggestionReason =
  | { kind: 'conflict' }
  | { kind: 'ci'; count: number; names: readonly string[] }
  | { kind: 'verify'; status: 'failed' | 'findings'; reason?: string }
  | { kind: 'changes'; threads: number; pendingCi: boolean }
  | { kind: 'review'; threads: number }
  | { kind: 'comment'; author?: string }
  | { kind: 'behind' };

export interface PrSuggestionPlan {
  kinds: PrSuggestionKind[];
  reasons: PrSuggestionReason[];
}

// Lifecycle / CI / automated-report bots whose actionable findings already
// surface through structured checks, review threads, reviewDecision, or
// verification snapshots.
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
  'qwen-code-review-bot',
  'qwen-code-dev-bot',
  'visuals-bot',
]);

const RELEASE_NOTICE_RE = /^\s*(?:released|published)\s+in\s+v?\d/i;

export function isNoisePrComment(
  comment: DaemonSessionPrCommentActivity | undefined,
): boolean {
  if (!comment) return false;
  const login = comment.author?.trim().toLowerCase() ?? '';
  if (login) {
    if (login.endsWith('[bot]')) return true;
    const base = login.replace(/\[bot\]$/i, '');
    if (NOISE_BOT_BASE_LOGINS.has(base)) return true;
  }
  const excerpt = comment.excerpt?.trim() ?? '';
  if (excerpt && RELEASE_NOTICE_RE.test(excerpt)) return true;
  return false;
}

export function actionableVerification(
  attention: PrAttentionState,
): 'failed' | 'findings' | undefined {
  if (!attention.verificationMatchesHead) return undefined;
  const status = attention.verification?.status;
  if (status === 'failed') return 'failed';
  if (status === 'passed_with_findings') return 'findings';
  return undefined;
}

export function isProceduralChangesRequested(
  attention: PrAttentionState,
): boolean {
  return (
    attention.reviewDecision === 'changes_requested' &&
    attention.hasPendingCi &&
    !attention.commentsStale &&
    attention.unresolvedReviewThreadsCount === 0
  );
}

export function derivePrSuggestionPlan(
  attention: PrAttentionState,
  watched: boolean,
): PrSuggestionPlan {
  if (watched) return { kinds: [], reasons: [] };

  const fixes: PrSuggestionKind[] = [];
  const reasons: PrSuggestionReason[] = [];

  if (attention.hasConflict) {
    fixes.push('conflict');
    reasons.push({ kind: 'conflict' });
  }
  if (attention.hasFailingCi) {
    fixes.push('ci');
    reasons.push({
      kind: 'ci',
      count: Math.max(1, attention.failingChecksCount),
      names: attention.failingChecks,
    });
  }
  const verifyStatus = actionableVerification(attention);
  if (verifyStatus) {
    fixes.push('verify');
    reasons.push({
      kind: 'verify',
      status: verifyStatus,
      ...(attention.verification?.reason
        ? { reason: attention.verification.reason }
        : {}),
    });
  }

  const proceduralChanges = isProceduralChangesRequested(attention);
  if (attention.reviewDecision === 'changes_requested' && !proceduralChanges) {
    fixes.push('changes');
    reasons.push({
      kind: 'changes',
      threads: attention.commentsStale
        ? 0
        : attention.unresolvedReviewThreadsCount,
      pendingCi: false,
    });
  } else if (
    !attention.commentsStale &&
    attention.unresolvedReviewThreadsCount > 0
  ) {
    fixes.push('review');
    reasons.push({
      kind: 'review',
      threads: attention.unresolvedReviewThreadsCount,
    });
  }

  const comment =
    !attention.commentsStale &&
    attention.hasNewComment &&
    !isNoisePrComment(attention.latestComment);
  if (comment) {
    reasons.push({
      kind: 'comment',
      ...(attention.latestComment?.author
        ? { author: attention.latestComment.author }
        : {}),
    });
  }

  if (fixes.length > 0) {
    return {
      kinds: [
        fixes.length > 1 || comment ? 'all' : fixes[0]!,
        'analyze',
        'deep',
      ],
      reasons,
    };
  }
  if (comment) {
    return { kinds: ['comment'], reasons };
  }
  if (proceduralChanges) {
    return {
      kinds: ['analyze'],
      reasons: [{ kind: 'changes', threads: 0, pendingCi: true }],
    };
  }
  if (attention.isBehind && !attention.hasPendingCi) {
    return {
      kinds: ['behind'],
      reasons: [{ kind: 'behind' }],
    };
  }
  return { kinds: [], reasons: [] };
}

export function prSuggestions(
  attention: PrAttentionState,
  watched: boolean,
): PrSuggestionKind[] {
  return derivePrSuggestionPlan(attention, watched).kinds;
}

export function prSuggestionReasons(
  attention: PrAttentionState,
  watched: boolean,
): PrSuggestionReason[] {
  return derivePrSuggestionPlan(attention, watched).reasons;
}
