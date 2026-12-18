// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import { WEB_SHELL_LANGUAGES } from '../../i18n-language';
import { prAttentionSummary, prMessages, prPrompt } from './pr-messages';
import type { PrAttentionState } from '../../utils/prAttention';
import type { PrSuggestionKind } from '../../utils/pr-suggestions';

const kinds: readonly PrSuggestionKind[] = [
  'conflict',
  'ci',
  'review',
  'changes',
  'comment',
  'all',
  'analyze',
  'deep',
];

const emptyAttention: PrAttentionState = {
  isDraft: false,
  hasConflict: false,
  hasFailingCi: false,
  hasPendingCi: false,
  failingChecksCount: 0,
  failingChecks: [],
  pendingChecksCount: 0,
  pendingChecks: [],
  isMergeReady: false,
  isBehind: false,
  isMergeBlocked: false,
  unresolvedReviewThreadsCount: 0,
  unresolvedReviewThreadsTruncated: false,
  approvedByCount: 0,
  approvedBy: [],
  hasNewComment: false,
  hasRemoteUpdate: false,
  commentsStale: false,
};

describe('pr-messages i18n catalog', () => {
  it('defines every label, summary, dismiss and prompt field for every locale', () => {
    for (const language of WEB_SHELL_LANGUAGES) {
      const messages = prMessages[language];
      expect(Object.keys(messages.labels).sort()).toEqual([...kinds].sort());
      for (const value of Object.values(messages.labels)) {
        expect(value.trim()).not.toBe('');
      }
      for (const field of [
        'dismiss',
        'check',
        'push',
        'read',
        'all',
        'deep',
      ] as const) {
        expect(messages[field].trim()).not.toBe('');
      }
      for (const field of [
        'conflict',
        'ciFailed',
        'ciRunning',
        'changesRequested',
        'newComment',
      ] as const) {
        expect(messages.summary[field].trim()).not.toBe('');
      }
      for (const count of [1, 2, 5, 11]) {
        expect(messages.summary.ciFailedCount(count).trim()).not.toBe('');
        expect(messages.summary.unresolvedReviews(count).trim()).not.toBe('');
        expect(messages.summary.unresolvedReviews(count, true).trim()).not.toBe(
          '',
        );
      }
      for (const kind of kinds) {
        const prompt = prPrompt(
          messages,
          kind,
          'https://github.com/o/r/pull/1',
        );
        expect(prompt).toContain(messages.labels[kind]);
        expect(prompt).toContain('https://github.com/o/r/pull/1');
      }
    }
  });

  it('formats concise attention summaries across single and combined signals', () => {
    const en = prMessages.en;
    expect(
      prAttentionSummary(en, {
        ...emptyAttention,
        hasFailingCi: true,
        failingChecksCount: 1,
        hasPendingCi: true,
      }),
    ).toBe('1 CI failed · running');
    expect(
      prAttentionSummary(en, {
        ...emptyAttention,
        hasFailingCi: true,
        failingChecksCount: 2,
        pendingChecksCount: 1,
      }),
    ).toBe('2 CI failed · running');
    expect(
      prAttentionSummary(en, {
        ...emptyAttention,
        hasFailingCi: true,
      }),
    ).toBe('CI failed');
    expect(
      prAttentionSummary(en, {
        ...emptyAttention,
        hasConflict: true,
        reviewDecision: 'changes_requested',
        unresolvedReviewThreadsCount: 3,
        hasNewComment: true,
      }),
    ).toBe('conflict · changes requested · 3 unresolved reviews · new comment');
    expect(
      prAttentionSummary(en, {
        ...emptyAttention,
        unresolvedReviewThreadsCount: 1,
      }),
    ).toBe('1 unresolved review');
    expect(
      prAttentionSummary(en, {
        ...emptyAttention,
        unresolvedReviewThreadsCount: 10,
        unresolvedReviewThreadsTruncated: true,
      }),
    ).toBe('10+ unresolved reviews');
    expect(
      prAttentionSummary(en, {
        ...emptyAttention,
        commentsStale: true,
        unresolvedReviewThreadsCount: 2,
        hasNewComment: true,
        hasConflict: true,
      }),
    ).toBe('conflict');
  });

  it('keeps every zh-TW message free of Simplified-only glyphs', () => {
    const zhTW = prMessages['zh-TW'];
    const entries: Array<[string, string]> = [
      ...Object.entries(zhTW.labels),
      ...(['dismiss', 'check', 'push', 'read', 'all', 'deep'] as const).map(
        (field) => [field, zhTW[field]] as [string, string],
      ),
      ...(
        [
          'conflict',
          'ciFailed',
          'ciRunning',
          'changesRequested',
          'newComment',
        ] as const
      ).map(
        (field) =>
          [`summary.${field}`, zhTW.summary[field]] as [string, string],
      ),
      ['summary.ciFailedCount(1)', zhTW.summary.ciFailedCount(1)],
      ['summary.ciFailedCount(3)', zhTW.summary.ciFailedCount(3)],
      ['summary.unresolvedReviews(1)', zhTW.summary.unresolvedReviews(1)],
      [
        'summary.unresolvedReviews(10, true)',
        zhTW.summary.unresolvedReviews(10, true),
      ],
    ];
    for (const [key, value] of entries) {
      expect(`${key}: ${value}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
    }
  });
});
