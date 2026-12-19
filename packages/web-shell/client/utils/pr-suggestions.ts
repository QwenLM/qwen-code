/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PrAttentionState } from './prAttention';

export type PrSuggestionKind =
  | 'conflict'
  | 'ci'
  | 'verification'
  | 'review'
  | 'changes'
  | 'comment'
  | 'all'
  | 'analyze'
  | 'deep';

export function prSuggestions(
  attention: PrAttentionState,
  watched: boolean,
): PrSuggestionKind[] {
  if (watched) return [];

  const fixes: PrSuggestionKind[] = [];
  if (attention.hasConflict) fixes.push('conflict');
  if (attention.hasFailingCi) fixes.push('ci');
  if (attention.hasFailingVerification) fixes.push('verification');
  if (attention.reviewDecision === 'changes_requested') {
    fixes.push('changes');
  } else if (
    !attention.commentsStale &&
    attention.unresolvedReviewThreadsCount > 0
  ) {
    fixes.push('review');
  }

  const comment = !attention.commentsStale && attention.hasNewComment;
  if (!fixes.length) return comment ? ['comment'] : [];
  return [fixes.length > 1 || comment ? 'all' : fixes[0]!, 'analyze', 'deep'];
}
