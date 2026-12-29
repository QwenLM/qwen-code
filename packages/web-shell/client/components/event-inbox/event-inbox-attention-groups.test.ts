import { describe, expect, it } from 'vitest';
import { groupInboxCases } from './inbox-case-groups';
import {
  classifyEventInboxItem,
  countAwaitingUserCaseGroups,
  groupEventInboxItems,
  selectEventInboxBadgeAttention,
} from './event-inbox-attention-groups';
import type { EventInboxItem } from './event-inbox-types';

function item(
  kind: EventInboxItem['kind'],
  overrides: Partial<EventInboxItem> = {},
): EventInboxItem {
  return {
    id: `${kind}-1`,
    entityKey: 'session-1',
    kind,
    severity: 'p1',
    inInbox: true,
    ackable: true,
    fingerprint: kind,
    occurredAt: 1,
    isLiveEdge: false,
    occurrences: 1,
    ...overrides,
  };
}

describe('Event Inbox attention groups', () => {
  it('distinguishes legacy PR alerts from explicitly empty reasons', () => {
    expect(classifyEventInboxItem(item('pr_attention'))).toBe('needs_action');
    expect(
      classifyEventInboxItem(item('pr_attention', { prAttentionReasons: [] })),
    ).toBe('handled');
  });

  it('classifies PR reasons without treating waiting as actionable', () => {
    expect(
      classifyEventInboxItem(
        item('pr_attention', {
          prAttentionReasons: [
            {
              kind: 'review',
              key: 'r1',
              state: 'waiting',
              evidence: 'rerequested',
            },
          ],
        }),
      ),
    ).toBe('waiting');
    expect(
      classifyEventInboxItem(
        item('pr_attention', {
          prAttentionReasons: [
            {
              kind: 'review',
              key: 'r1',
              state: 'unknown',
              evidence: 'incomplete',
            },
            {
              kind: 'ci',
              key: 'c1',
              state: 'action',
              evidence: 'checks_failed',
            },
          ],
        }),
      ),
    ).toBe('needs_action');
  });

  it('keeps non-PR blocking events and running events in their own buckets', () => {
    expect(classifyEventInboxItem(item('permission_requested'))).toBe(
      'needs_action',
    );
    expect(classifyEventInboxItem(item('background_running'))).toBe(
      'in_progress',
    );
    expect(classifyEventInboxItem(item('turn_completed'))).toBe('handled');
  });

  it('orders groups and counts only non-empty buckets', () => {
    const groups = groupEventInboxItems([
      item('background_running'),
      item('permission_requested'),
      item('pr_attention', {
        prAttentionReasons: [
          { kind: 'ci', key: 'c1', state: 'unknown', evidence: 'incomplete' },
        ],
      }),
    ]);
    expect(groups.map((group) => group.bucket)).toEqual([
      'needs_action',
      'needs_confirmation',
      'in_progress',
    ]);
  });

  it('deduplicates awaiting-user cases by the existing correlation grouping', () => {
    const cases = [
      {
        workspaceId: 'w',
        id: 'a',
        revision: 1,
        state: 'awaiting_user',
        correlationKey: 'pr:1',
      },
      {
        workspaceId: 'w',
        id: 'a',
        revision: 2,
        state: 'awaiting_user',
        correlationKey: 'pr:1',
      },
      {
        workspaceId: 'w',
        id: 'b',
        revision: 1,
        state: 'awaiting_user',
        correlationKey: 'pr:2',
      },
      {
        workspaceId: 'w',
        id: 'c',
        revision: 1,
        state: 'running',
        correlationKey: 'pr:3',
      },
    ] as const;
    expect(countAwaitingUserCaseGroups(cases)).toBe(
      groupInboxCases(cases.slice(0, 3)).length,
    );
    expect(
      selectEventInboxBadgeAttention({ manualCount: 2.9, awaitingCases: cases })
        .total,
    ).toBe(4);
  });
});
