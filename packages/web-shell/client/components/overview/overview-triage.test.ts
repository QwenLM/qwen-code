/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { SessionCard } from './overview-model';
import {
  deriveOverviewTriage,
  getOverviewTriageReason,
  matchesOverviewTriage,
  OVERVIEW_TRIAGE_REASON_ORDER,
  sortCardsForTriage,
} from './overview-triage';

function makeCard(
  sessionId: string,
  extra: Partial<SessionCard> = {},
): SessionCard {
  return {
    sessionId,
    label: `Session ${sessionId}`,
    status: 'idle',
    isCurrent: false,
    workspaceCwd: '/ws-a',
    hasActivePrompt: false,
    hasRunningBackgroundTasks: false,
    pendingPromptCount: 0,
    isLive: true,
    hasPrNeedsAction: false,
    hasPrMergedPendingCleanup: false,
    ...extra,
  };
}

describe('overview-triage', () => {
  it('keeps the canonical reason order and classifies each card once by priority', () => {
    expect(OVERVIEW_TRIAGE_REASON_ORDER).toEqual([
      'question',
      'approval',
      'error',
      'prAttention',
    ]);

    expect(
      getOverviewTriageReason(
        makeCard('q', {
          status: 'askUserQuestion',
          hasPrNeedsAction: true,
        }),
      ),
    ).toBe('question');
    expect(
      getOverviewTriageReason(
        makeCard('a', { status: 'needsApproval', hasPrNeedsAction: true }),
      ),
    ).toBe('approval');
    expect(
      getOverviewTriageReason(
        makeCard('e', { status: 'error', hasPrNeedsAction: true }),
      ),
    ).toBe('error');
    expect(
      getOverviewTriageReason(
        makeCard('p', { status: 'running', hasPrNeedsAction: true }),
      ),
    ).toBe('prAttention');

    const errorWithPr = deriveOverviewTriage([
      makeCard('e', { status: 'error', hasPrNeedsAction: true }),
    ]);
    expect(errorWithPr.total).toBe(1);
    expect(errorWithPr.counts).toEqual({
      question: 0,
      approval: 0,
      error: 1,
      prAttention: 0,
    });
    expect(errorWithPr.items).toHaveLength(1);
    expect(errorWithPr.items[0]!.reason).toBe('error');
  });

  it('excludes running, background, idle, and merged-cleanup cards from triage', () => {
    const cards = [
      makeCard('running', {
        status: 'running',
        hasActivePrompt: true,
        hasRunningBackgroundTasks: true,
        pendingPromptCount: 2,
      }),
      makeCard('background', { hasRunningBackgroundTasks: true }),
      makeCard('idle', { status: 'idle' }),
      makeCard('merged', {
        hasPrMergedPendingCleanup: true,
        prSummary: {
          kind: 'merged',
          prNumber: 12,
          needsAction: false,
          mergedPendingCleanup: true,
        },
      }),
    ];
    for (const card of cards) {
      expect(getOverviewTriageReason(card)).toBeNull();
      expect(matchesOverviewTriage(card, 'all')).toBe(false);
    }
    expect(deriveOverviewTriage(cards)).toEqual({
      total: 0,
      counts: { question: 0, approval: 0, error: 0, prAttention: 0 },
      items: [],
    });
  });

  it('derives per-reason counts and ordered items without double counting', () => {
    const questionA = makeCard('q1', { status: 'askUserQuestion' });
    const error = makeCard('e1', { status: 'error', hasPrNeedsAction: true });
    const approval = makeCard('a1', { status: 'needsApproval' });
    const questionB = makeCard('q2', { status: 'askUserQuestion' });
    const prAttention = makeCard('p1', {
      status: 'running',
      hasPrNeedsAction: true,
    });
    const idle = makeCard('i1');

    const derived = deriveOverviewTriage([
      questionA,
      error,
      idle,
      approval,
      questionB,
      prAttention,
    ]);

    expect(derived.total).toBe(5);
    expect(derived.counts).toEqual({
      question: 2,
      approval: 1,
      error: 1,
      prAttention: 1,
    });
    expect(derived.items.map((item) => item.card.sessionId)).toEqual([
      'q1',
      'e1',
      'a1',
      'q2',
      'p1',
    ]);
    expect(derived.items.map((item) => item.reason)).toEqual([
      'question',
      'error',
      'approval',
      'question',
      'prAttention',
    ]);
  });

  it('matches all actionable cards or one specific reason', () => {
    const question = makeCard('q', { status: 'askUserQuestion' });
    const approval = makeCard('a', { status: 'needsApproval' });
    const error = makeCard('e', { status: 'error' });
    const pr = makeCard('p', { hasPrNeedsAction: true });
    const idle = makeCard('i');

    for (const card of [question, approval, error, pr]) {
      expect(matchesOverviewTriage(card, 'all')).toBe(true);
    }
    expect(matchesOverviewTriage(question, 'question')).toBe(true);
    expect(matchesOverviewTriage(question, 'approval')).toBe(false);
    expect(matchesOverviewTriage(approval, 'approval')).toBe(true);
    expect(matchesOverviewTriage(error, 'error')).toBe(true);
    expect(matchesOverviewTriage(pr, 'prAttention')).toBe(true);
    expect(matchesOverviewTriage(idle, 'all')).toBe(false);
    expect(matchesOverviewTriage(idle, 'error')).toBe(false);
  });

  it('sorts stably by reason priority without mutating the input', () => {
    const pr = makeCard('p1', { hasPrNeedsAction: true });
    const error = makeCard('e1', { status: 'error' });
    const questionA = makeCard('q1', { status: 'askUserQuestion' });
    const idle = makeCard('i1');
    const approval = makeCard('a1', { status: 'needsApproval' });
    const questionB = makeCard('q2', { status: 'askUserQuestion' });
    const input = [pr, error, questionA, idle, approval, questionB];
    const snapshot = [...input];

    const sorted = sortCardsForTriage(input, 'all');

    expect(input).toEqual(snapshot);
    expect(sorted).not.toBe(input);
    expect(sorted.map((card) => card.sessionId)).toEqual([
      'q1',
      'q2',
      'a1',
      'e1',
      'p1',
      'i1',
    ]);
  });

  it('returns a shallow copy for a null filter and handles empty input', () => {
    const cards = [makeCard('i1'), makeCard('e1', { status: 'error' })];
    const copied = sortCardsForTriage(cards, null);
    expect(copied).toEqual(cards);
    expect(copied).not.toBe(cards);

    expect(sortCardsForTriage([], 'all')).toEqual([]);
    expect(deriveOverviewTriage([])).toEqual({
      total: 0,
      counts: { question: 0, approval: 0, error: 0, prAttention: 0 },
      items: [],
    });
  });
});
