/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { SessionCard } from '../overview/overview-model';
import {
  acknowledgeSessionPrEventInEventInbox,
  applyAckToEngineState,
  createInitialEventInboxEngineState,
  makeEventInboxId,
  matchesSearchQuery,
  readInboxAckMap,
  reconcileEventInbox,
  selectTabItems,
  writeInboxAckMap,
} from './event-inbox-model';
import { formatEventHeadline } from './event-inbox-presentation';

function makeCard(overrides: Partial<SessionCard> = {}): SessionCard {
  return {
    sessionId: 'sess-1',
    label: 'Session One',
    status: 'idle',
    updatedAt: '2026-12-14T10:00:00.000Z',
    isCurrent: false,
    workspaceCwd: '/repo/alpha',
    hasActivePrompt: false,
    hasRunningBackgroundTasks: false,
    pendingPromptCount: 0,
    isLive: true,
    hasPrNeedsAction: false,
    hasPrMergedPendingCleanup: false,
    ...overrides,
  };
}

describe('event-inbox-model', () => {
  it.each(['unknown', 'waiting', 'action'] as const)(
    'matches PR headline, tone and inbox visibility for %s',
    (state) => {
      const card = makeCard({
        hasPrNeedsAction: true,
        prSummary: {
          kind: 'changesRequested',
          prNumber: 21206,
          needsAction: true,
          mergedPendingCleanup: false,
          attentionComplete: state !== 'unknown',
          attentionReasons: [
            { kind: 'review', state, key: 'r1', evidence: 'prior_review' },
          ],
        },
      });
      const result = reconcileEventInbox(createInitialEventInboxEngineState(), {
        cards: [card],
        ackMap: {},
        now: 1,
      });
      const [event] = selectTabItems(result, 'all');
      expect(event.severity).toBe(state === 'action' ? 'p1' : 'p2');
      expect(selectTabItems(result, 'inbox')).toHaveLength(
        state === 'waiting' ? 0 : 1,
      );
      expect(formatEventHeadline(event, (key) => key)).toBe(
        state === 'action'
          ? 'eventInbox.kind.pr_attention'
          : `PR #21206 · eventInbox.group.${state === 'unknown' ? 'needs_confirmation' : 'waiting'}`,
      );
    },
  );

  it('does not use a confirmation ACK to hide a new same-head blocker on an incomplete sample', () => {
    const snapshot = (state: 'unknown' | 'action') =>
      makeCard({
        hasPrNeedsAction: true,
        prSummary: {
          kind: 'changesRequested',
          prNumber: 21206,
          headSha: 'abc1234',
          needsAction: true,
          mergedPendingCleanup: false,
          attentionComplete: false,
          attentionReasons: [
            { kind: 'review', state, key: 'r1', evidence: 'incomplete' },
          ],
        },
      });
    const before = reconcileEventInbox(createInitialEventInboxEngineState(), {
      cards: [snapshot('unknown')],
      ackMap: {},
      now: 1,
    });
    const { ackPatch, nextState } = applyAckToEngineState(
      before,
      before.activeItems,
      2,
    );
    const after = reconcileEventInbox(nextState, {
      cards: [snapshot('action')],
      ackMap: ackPatch,
      now: 3,
    });
    expect(selectTabItems(after, 'inbox')).toMatchObject([{ severity: 'p1' }]);
  });

  it('keeps a sibling failure visible when the first binding is already handled', () => {
    const prs = [1, 2].map((number) => ({
      number,
      url: `https://github.com/org/repo/pull/${number}`,
      state: 'open' as const,
      activity: {
        observedAt: '2026-12-25T10:00:00Z',
        checks: 'failing' as const,
      },
    }));
    const card = makeCard({
      prs,
      hasPrNeedsAction: true,
      prSummary: {
        prNumber: 1,
        prUrl: prs[0].url,
        kind: 'failingCi',
        needsAction: true,
        mergedPendingCleanup: false,
      },
    });
    const first = reconcileEventInbox(createInitialEventInboxEngineState(), {
      cards: [card],
      ackMap: {},
      now: 1,
    });
    const alerts = selectTabItems(first, 'inbox').filter(
      (i) => i.kind === 'pr_attention',
    );
    expect(alerts.map((i) => i.card?.prSummary?.prNumber)).toEqual([1, 2]);
    expect(alerts.filter((i) => matchesSearchQuery(i, '#2'))).toEqual([
      alerts[1],
    ]);
    const single = reconcileEventInbox(createInitialEventInboxEngineState(), {
      cards: [{ ...alerts[0].card!, prs: [prs[0]] }],
      ackMap: {},
      now: 1,
    });
    const expanded = reconcileEventInbox(single, {
      cards: [card],
      ackMap: {},
      now: 2,
    });
    const original = single.activeItems.find((i) => i.kind === 'pr_attention')!;
    expect(expanded.rawActiveById[original.id].fingerprint).toBe(
      original.fingerprint,
    );
    expect(expanded.resolvedItems).toHaveLength(0);
    const second = applyAckToEngineState(first, [alerts[1]], 2);
    const remaining = reconcileEventInbox(second.nextState, {
      cards: [{ ...alerts[1].card!, prs: [prs[1]] }],
      ackMap: second.ackPatch,
      now: 3,
    });
    expect(
      remaining.resolvedItems.find((entry) => entry.item.id === alerts[1].id)
        ?.reason,
    ).toBe('acked');
    expect(remaining.activeItems.some((i) => i.kind === 'pr_attention')).toBe(
      false,
    );
    const { ackPatch, nextState } = applyAckToEngineState(
      first,
      [alerts[0]],
      2,
    );
    const next = reconcileEventInbox(nextState, {
      cards: [card],
      ackMap: ackPatch,
      now: 3,
    });
    expect(
      next.activeItems
        .filter((i) => i.kind === 'pr_attention')
        .map((i) => i.card?.prSummary?.prNumber),
    ).toEqual([2]);
    expect(next.resolvedItems[0].item.card?.prSummary?.prNumber).toBe(1);
  });

  it('suppresses only handled PR reason keys across sessions and wakes on replacements', () => {
    const pr = {
      kind: 'failingCi' as const,
      prNumber: 21206,
      prUrl: 'https://github.com/QwenLM/qwen-code/pull/21206',
      headSha: 'abc1234',
      attentionKeys: ['ci:run-1', 'review:r-1'],
      attentionComplete: true,
      needsAction: true,
      mergedPendingCleanup: false,
    };
    const cards = [
      makeCard({ sessionId: 's1', prSummary: pr, hasPrNeedsAction: true }),
      makeCard({ sessionId: 's2', prSummary: pr, hasPrNeedsAction: true }),
    ];
    const initial = reconcileEventInbox(createInitialEventInboxEngineState(), {
      cards,
      ackMap: {},
      now: 1,
    });
    const item = initial.activeItems.find(
      (entry) => entry.kind === 'pr_attention',
    )!;
    const ack = {
      [item.id]: {
        fingerprint: item.fingerprint,
        ackedAt: 2,
        correlationKey: item.prAttention!.correlationKey,
        handledKeys: ['ci:run-1', 'review:r-1'],
      },
    };
    const quiet = reconcileEventInbox(initial, { cards, ackMap: ack, now: 3 });
    expect(
      quiet.activeItems.filter((entry) => entry.kind === 'pr_attention'),
    ).toHaveLength(0);
    const reduced = reconcileEventInbox(quiet, {
      cards: cards.map((card) => ({
        ...card,
        prSummary: { ...pr, attentionKeys: ['review:r-1'] },
      })),
      ackMap: ack,
      now: 4,
    });
    expect(reduced.resolvedItems).toMatchObject([
      { reason: 'acked', resolvedAt: 2 },
    ]);
    const newProblem = reconcileEventInbox(quiet, {
      cards: cards.map((card) => ({
        ...card,
        prSummary: { ...pr, attentionKeys: ['ci:run-2', 'review:r-1'] },
      })),
      ackMap: ack,
      now: 4,
    });
    expect(
      newProblem.activeItems.filter((entry) => entry.kind === 'pr_attention'),
    ).toHaveLength(2);
    const incomplete = reconcileEventInbox(quiet, {
      cards: cards.map((card) => ({
        ...card,
        prSummary: {
          ...pr,
          attentionKeys: ['ci:run-3'],
          attentionComplete: false,
        },
      })),
      ackMap: ack,
      now: 5,
    });
    expect(
      incomplete.activeItems.filter((entry) => entry.kind === 'pr_attention'),
    ).toHaveLength(2);
  });

  it('does not share a PR baseline without a canonical repository URL', () => {
    const summary = {
      kind: 'failingCi' as const,
      prNumber: 77,
      needsAction: true,
      mergedPendingCleanup: false,
    };
    const left = reconcileEventInbox(createInitialEventInboxEngineState(), {
      cards: [
        makeCard({
          sessionId: 's1',
          prSummary: {
            ...summary,
            attentionKeys: ['ci:run-1'],
            attentionComplete: true,
          },
          hasPrNeedsAction: true,
        }),
      ],
      ackMap: {},
      now: 1,
    });
    const item = left.activeItems.find(
      (entry) => entry.kind === 'pr_attention',
    )!;
    const ack = {
      [item.id]: {
        fingerprint: item.fingerprint,
        ackedAt: 2,
        correlationKey: item.prAttention!.correlationKey,
        handledKeys: ['ci:run-1'],
      },
    };
    const right = reconcileEventInbox(left, {
      cards: [
        makeCard({
          sessionId: 's2',
          prSummary: {
            ...summary,
            attentionKeys: ['ci:run-1'],
            attentionComplete: true,
          },
          hasPrNeedsAction: true,
        }),
      ],
      ackMap: ack,
      now: 3,
    });
    expect(
      right.activeItems.filter((entry) => entry.kind === 'pr_attention'),
    ).toHaveLength(1);
  });

  it('stores problem keys when a session action acknowledges a complete PR snapshot', () => {
    writeInboxAckMap({});
    const session = {
      sessionId: 'handled-session',
      workspaceCwd: '/repo',
      prs: [
        {
          number: 77,
          url: 'https://github.com/org/repo/pull/77',
          state: 'open' as const,
          activity: {
            headSha: 'a'.repeat(40),
            observedAt: '2026-12-25T10:00:00.000Z',
            checks: 'failing' as const,
            failingChecksTotal: 1,
            inboxAttention: {
              headSha: 'a'.repeat(40),
              observedAt: '2026-12-25T10:00:00.000Z',
              validUntil: '2026-12-25T10:10:00.000Z',
              complete: true,
              reasons: [
                {
                  kind: 'ci' as const,
                  key: 'run-1',
                  state: 'action' as const,
                  evidence: 'checks_failed',
                },
              ],
            },
          },
        },
      ],
    };
    expect(acknowledgeSessionPrEventInEventInbox(session, { now: 1000 })).toBe(
      true,
    );
    const entry =
      readInboxAckMap()[
        makeEventInboxId('/repo\0handled-session', 'pr_attention')
      ];
    expect(entry).toMatchObject({
      correlationKey: '["/repo","pr","github.com/org/repo#77"]',
      handledKeys: ['ci:run-1'],
    });
  });
});
