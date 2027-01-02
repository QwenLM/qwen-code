/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionPrInfo } from '@qwen-code/acp-bridge/bridgeTypes';
import { describe, expect, it } from 'vitest';
import { InboxEvents } from './events.js';

const visible = new Set(['a']);
const observedAt = '2026-12-01T01:00:00Z';
const snapshot = {
  headSha: 'head-a',
  observedAt,
  validUntil: '2026-12-01T01:10:00Z',
  complete: true,
};
const pr = {
  url: 'https://example.org/secret/pull/1',
  number: 1,
  state: 'open',
} as const;

describe('InboxEvents PR attention', () => {
  it('changes PR attention versions when a stable reason key changes', () => {
    const inbox = new InboxEvents();
    const failing = (key: string): SessionPrInfo => ({
      ...pr,
      activity: {
        observedAt,
        headSha: snapshot.headSha,
        checks: 'failing',
        inboxAttention: {
          ...snapshot,
          reasons: [
            { kind: 'ci', key, state: 'action', evidence: 'checks_failed' },
          ],
        },
      },
    });
    inbox.prs('a', 's', [failing('run-1')]);
    const first = inbox.current(visible, inbox.highWater)[0]!;
    const firstFingerprint = inbox.fingerprintOf(first.id);
    inbox.prs('a', 's', [failing('run-2')]);
    const second = inbox.current(visible, inbox.highWater)[0]!;
    expect(second.version).not.toBe(first.version);
    expect(inbox.fingerprintOf(second.id)).not.toBe(firstFingerprint);
  });

  it('retires a failed check after a detail-only recovery with revalidated review evidence', () => {
    const inbox = new InboxEvents();
    const activity = {
      headSha: snapshot.headSha,
      observedAt,
      commentsObservedAt: observedAt,
      reviewDecision: 'changes_requested' as const,
    };
    inbox.prs('a', 's', [
      { ...pr, activity: { ...activity, checks: 'failing' } },
    ]);
    expect(inbox.current(visible, inbox.highWater)).toHaveLength(1);
    inbox.prs('a', 's', [
      {
        ...pr,
        activity: {
          ...activity,
          observedAt: '2026-12-01T01:05:00Z',
          checks: 'passing',
          inboxAttention: {
            ...snapshot,
            validUntil: new Date(Date.now() + 60000).toISOString(),
            reasons: [
              {
                kind: 'review',
                key: 'r1',
                state: 'waiting',
                evidence: 'rerequested',
              },
            ],
          },
        },
      },
    ]);
    expect(inbox.current(visible, inbox.highWater)).toEqual([]);
  });

  it.each([
    ['valid', true, 'head-a', 0],
    ['expired', true, 'head-a', 1],
    ['partial', false, 'head-a', 1],
    ['different head', true, 'head-b', 1],
  ] as const)(
    'checks %s waiting evidence before suppressing a row',
    (mode, complete, head, count) => {
      const inbox = new InboxEvents();
      inbox.prs('a', 's', [
        {
          ...pr,
          activity: {
            headSha: snapshot.headSha,
            checks: 'passing',
            mergeStateStatus: 'clean',
            observedAt,
            commentsObservedAt: observedAt,
            reviewDecision: 'changes_requested',
            inboxAttention: {
              ...snapshot,
              complete,
              headSha: head,
              validUntil: new Date(
                Date.now() + (mode === 'expired' ? -60000 : 60000),
              ).toISOString(),
              reasons: [
                {
                  kind: 'review',
                  key: 'review-1',
                  state: 'waiting',
                  evidence: 'rerequested',
                },
              ],
            },
          },
        },
      ]);
      expect(
        inbox.current(visible, inbox.highWater).map((row) => row.kind),
      ).toEqual(count ? ['pr_attention'] : []);
    },
  );
});

describe('InboxEvents awaiting-review suppression boundaries', () => {
  const attention = (
    reasons: Array<{
      kind: 'review' | 'ci' | 'thread';
      key: string;
      state: 'action' | 'waiting' | 'unknown' | 'cleared';
      evidence: string;
    }>,
  ) => ({
    ...snapshot,
    validUntil: new Date(Date.now() + 60_000).toISOString(),
    reasons,
  });

  it.each([
    [
      'an action review reason',
      [
        {
          kind: 'review' as const,
          key: 'r1',
          state: 'action' as const,
          evidence: 'changes_requested',
        },
      ],
    ],
    [
      'a waiting non-review reason',
      [
        {
          kind: 'ci' as const,
          key: 'ci:1',
          state: 'waiting' as const,
          evidence: 'checks_pending',
        },
      ],
    ],
  ])(
    'does not suppress changes_requested when the summary only has %s',
    (_name, reasons) => {
      const inbox = new InboxEvents();
      inbox.prs('a', 's', [
        {
          ...pr,
          activity: {
            headSha: snapshot.headSha,
            checks: 'passing',
            mergeStateStatus: 'clean',
            observedAt,
            commentsObservedAt: observedAt,
            reviewDecision: 'changes_requested',
            inboxAttention: attention(reasons),
          },
        },
      ]);
      expect(
        inbox.current(visible, inbox.highWater).map((row) => row.kind),
      ).toEqual(['pr_attention']);
    },
  );

  it('keeps pr_attention when a confirmed waiting review coexists with threads or failing checks', () => {
    const waiting = {
      kind: 'review' as const,
      key: 'review-1',
      state: 'waiting' as const,
      evidence: 'rerequested',
    };
    const activity = (overrides: Record<string, unknown>) => ({
      headSha: snapshot.headSha,
      checks: 'passing' as const,
      mergeStateStatus: 'clean' as const,
      observedAt,
      commentsObservedAt: observedAt,
      reviewDecision: 'changes_requested' as const,
      inboxAttention: attention([waiting]),
      ...overrides,
    });
    const inbox = new InboxEvents();
    inbox.prs('a', 's', [
      { ...pr, activity: activity({ unresolvedReviewThreads: 1 }) },
    ]);
    expect(
      inbox.current(visible, inbox.highWater).map((row) => row.kind),
    ).toEqual(['pr_attention']);

    inbox.prs('a', 's', [
      {
        ...pr,
        activity: activity({
          checks: 'failing',
          failingChecks: ['ci'],
          failingChecksTotal: 1,
        }),
      },
    ]);
    const failing = inbox.current(visible, inbox.highWater)[0]!;
    expect(failing.kind).toBe('pr_attention');
    const version = failing.version;
    inbox.prs('a', 's', [
      {
        ...pr,
        activity: activity({
          checks: 'failing',
          failingChecks: ['ci'],
          failingChecksTotal: 1,
        }),
      },
    ]);
    const retained = inbox.current(visible, inbox.highWater)[0]!;
    expect(retained.kind).toBe('pr_attention');
    expect(retained.version).toBe(version);
  });

  it('keeps the action fingerprint stable when only a waiting review key changes', () => {
    const inbox = new InboxEvents();
    const reasons = (reviewKey: string) => [
      {
        kind: 'review' as const,
        key: reviewKey,
        state: 'waiting' as const,
        evidence: 'rerequested',
      },
      {
        kind: 'thread' as const,
        key: 't1',
        state: 'action' as const,
        evidence: 'unresolved',
      },
    ];
    const activity = (reviewKey: string) => ({
      headSha: snapshot.headSha,
      checks: 'passing' as const,
      mergeStateStatus: 'clean' as const,
      observedAt,
      commentsObservedAt: observedAt,
      reviewDecision: 'changes_requested' as const,
      unresolvedReviewThreads: 1,
      inboxAttention: attention(reasons(reviewKey)),
    });
    inbox.prs('a', 's', [{ ...pr, activity: activity('r1') }]);
    const first = inbox.current(visible, inbox.highWater)[0]!;
    const firstFingerprint = inbox.fingerprintOf(first.id);
    inbox.prs('a', 's', [{ ...pr, activity: activity('r2') }]);
    const second = inbox.current(visible, inbox.highWater)[0]!;
    expect(second.version).toBe(first.version);
    expect(inbox.fingerprintOf(second.id)).toBe(firstFingerprint);
  });
});
