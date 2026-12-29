import { describe, expect, it } from 'vitest';
import { prAttentionReasonsForDisplay } from './event-inbox-pr-attention';
import type { EventInboxItem } from './event-inbox-types';

const item: EventInboxItem = {
  id: 'event-1',
  entityKey: 'session-1',
  kind: 'pr_attention',
  severity: 'p1',
  inInbox: true,
  ackable: true,
  fingerprint: 'fingerprint',
  occurredAt: 1,
  isLiveEdge: false,
  occurrences: 1,
  prAttentionReasons: [
    { kind: 'ci', key: 'run-1', state: 'action', evidence: 'checks_failed' },
    {
      kind: 'thread',
      key: 'thread-1',
      state: 'unknown',
      evidence: 'incomplete',
    },
    {
      kind: 'review',
      key: 'review-1',
      state: 'cleared',
      evidence: 'review_resolved',
    },
  ],
};

const translate = (key: string) =>
  ({
    'eventInbox.prAttention.reason.ci': 'CI failure',
    'eventInbox.prAttention.reason.thread': 'Unresolved review thread',
    'eventInbox.prAttention.state.action': 'Needs action',
    'eventInbox.prAttention.state.unknown': 'Needs confirmation',
  })[key] ?? key;

describe('prAttentionReasonsForDisplay', () => {
  it('keeps actionable and uncertain reasons while omitting cleared reasons', () => {
    expect(prAttentionReasonsForDisplay(item, translate)).toEqual([
      'CI failure · Needs action',
      'Unresolved review thread · Needs confirmation',
    ]);
  });

  it('leads with the new CI failure even if review is still waiting', () => {
    const reasons = [
      { kind: 'review', key: 'r', state: 'waiting', evidence: 'rerequested' },
      ...item.prAttentionReasons!,
    ] as const;
    expect(
      prAttentionReasonsForDisplay(
        { ...item, prAttentionReasons: reasons },
        translate,
      )[0],
    ).toBe('CI failure · Needs action');
    expect(reasons[0].state).toBe('waiting');
  });

  it('returns no evidence for a non-PR item', () => {
    expect(
      prAttentionReasonsForDisplay(
        { ...item, kind: 'turn_completed' },
        translate,
      ),
    ).toEqual([]);
  });
});
