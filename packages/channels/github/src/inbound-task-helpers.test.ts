import { describe, expect, it, vi } from 'vitest';
import { PR_BINDING_ROLES } from '@qwen-code/channel-base';
import {
  createBatchDedupeApplier,
  evictDispatchedComments,
  inboundTaskSourceKey,
  isInboundTaskRecord,
  isRecoverableInboundTask,
  mergeFanoutSlots,
  normalizeInboundTaskSource,
  pruneCommentTimes,
  RECOVERY_YIELD_BUDGET,
  selectLegacyBoundTargets,
  selectRoleAwareBoundTargets,
  staticGroupDenialReason,
  toAuthorExcludeSet,
  yieldToEventLoop,
  type CursorDedupeState,
  type InboundTaskRecord,
} from './inbound-task-helpers.js';

describe('inbound-task-helpers', () => {
  describe('staticGroupDenialReason', () => {
    it('denies every repository when groupPolicy is disabled or omitted', () => {
      const admits = vi.fn(() => true);
      expect(staticGroupDenialReason(undefined, admits, 'owner/repo')).toBe(
        'group_disabled',
      );
      expect(staticGroupDenialReason('disabled', admits, 'owner/repo')).toBe(
        'group_disabled',
      );
      expect(admits).not.toHaveBeenCalled();
    });

    it('denies only non-admitted repositories when groupPolicy is allowlist', () => {
      const allowed = new Set(['owner/repo']);
      const admits = (id: string) => allowed.has(id.toLowerCase());
      expect(
        staticGroupDenialReason('allowlist', admits, 'OWNER/Repo'),
      ).toBeUndefined();
      expect(staticGroupDenialReason('allowlist', admits, 'other/repo')).toBe(
        'group_not_allowlisted',
      );
    });

    it('never statically denies repositories under pairing or open policy', () => {
      const admits = vi.fn(() => false);
      expect(
        staticGroupDenialReason('pairing', admits, 'other/repo'),
      ).toBeUndefined();
      expect(
        staticGroupDenialReason('open', admits, 'other/repo'),
      ).toBeUndefined();
      expect(admits).not.toHaveBeenCalled();
    });
  });

  describe('normalizeInboundTaskSource', () => {
    it.each([
      ['single comment', '42', ['C_42'], 'human-mention', 'automated'],
      [
        'one aggregate member',
        'agg:abc',
        ['C_42'],
        'human-mention',
        'automated',
      ],
      [
        'mixed aggregate',
        'agg:abc',
        ['C_42', 'C_43'],
        'human-mention',
        'human-mention',
      ],
      ['unmarked legacy comment', '42', ['C_42'], undefined, undefined],
    ] as const)(
      'only corrects an attributable stored CI message (%s)',
      (_label, messageId, dispatchedComments, inputSource, expected) => {
        const task: InboundTaskRecord = {
          version: 1,
          id: 'ci-task',
          createdAt: '2026-07-01T00:00:00.000Z',
          updatedAt: '2026-07-01T00:00:00.000Z',
          state: 'accepted',
          issueNumber: 42,
          source: { chatId: 'owner/repo', messageId },
          envelope: {
            channelName: 'test-github',
            senderId: 'patrol',
            senderName: 'Patrol',
            chatId: 'owner/repo',
            messageId,
            text: 'please check',
            isGroup: true,
            isMentioned: true,
            isReplyToBot: false,
            ...(inputSource ? { inputSource } : {}),
          },
          dedupe: { dispatchedComments: [...dispatchedComments] },
        };

        expect(
          normalizeInboundTaskSource(task, 'PaTrOl').envelope?.inputSource,
        ).toBe(expected);
      },
    );
  });

  describe('yieldToEventLoop', () => {
    it('leaves the microtask queue so pending timers can fire between iterations', async () => {
      let timerFiredBeforeFinish = false;
      let iteration = 0;
      const timer = setTimeout(() => {
        if (iteration < 4) timerFiredBeforeFinish = true;
      }, 1);
      try {
        for (iteration = 0; iteration < 4; iteration++) {
          const end = performance.now() + 3;
          while (performance.now() < end) {
            // Busy-wait past the 1ms timer floor so the next macrotask turn
            // deterministically enters libuv timers.
          }
          await yieldToEventLoop();
        }
      } finally {
        clearTimeout(timer);
      }
      expect(timerFiredBeforeFinish).toBe(true);
    });
  });

  describe('createBatchDedupeApplier', () => {
    it('deduplicates in O(1) across many applies and flushes eviction/pruning once', () => {
      const cursor: CursorDedupeState = {
        lastProcessedAt: '2026-12-09T00:00:00.000Z',
        dispatchedComments: ['C_1', 'C_2'],
        dispatchedBodies: ['owner/repo|issue:1'],
        dispatchedEvents: ['E_1'],
        dispatchedCommentTimes: {
          C_1: '2026-12-08T00:00:00.000Z',
          C_2: '2026-12-10T00:00:00.000Z',
          C_stale_untracked: '2026-12-08T00:00:00.000Z',
        },
      };
      const evictSpy = vi.fn((list: string[]) =>
        evictDispatchedComments(cursor, list, 2),
      );
      const pruneSpy = vi.fn(() => pruneCommentTimes(cursor, 10));

      const applier = createBatchDedupeApplier(cursor, 2, evictSpy, pruneSpy);
      applier.apply({
        dispatchedComments: ['C_2', 'C_3'],
        dispatchedBodies: ['owner/repo|issue:1', 'owner/repo|issue:2'],
      });
      applier.apply({
        dispatchedComments: ['C_3', 'C_4'],
        dispatchedBodies: ['owner/repo|issue:3'],
        dispatchedEvents: ['E_1', 'E_2', 'E_3'],
      });

      expect(evictSpy).not.toHaveBeenCalled();
      expect(pruneSpy).not.toHaveBeenCalled();

      applier.flush();

      expect(evictSpy).toHaveBeenCalledTimes(1);
      expect(pruneSpy).toHaveBeenCalledTimes(1);
      expect(cursor.dispatchedComments).toEqual(['C_2', 'C_3', 'C_4']);
      expect(cursor.dispatchedBodies).toEqual([
        'owner/repo|issue:2',
        'owner/repo|issue:3',
      ]);
      expect(cursor.dispatchedEvents).toEqual(['E_2', 'E_3']);
      expect(cursor.dispatchedCommentTimes).toEqual({
        C_2: '2026-12-10T00:00:00.000Z',
      });
    });

    it('re-syncs its seen set if cursor array reference is replaced mid-batch', () => {
      const cursor: CursorDedupeState = {
        lastProcessedAt: '2026-12-09T00:00:00.000Z',
        dispatchedBodies: ['a'],
      };
      const applier = createBatchDedupeApplier(
        cursor,
        10,
        (list) => list,
        () => {},
      );
      applier.apply({ dispatchedBodies: ['b'] });
      cursor.dispatchedBodies = ['c'];
      applier.apply({ dispatchedBodies: ['b', 'c'] });
      applier.flush();
      expect(cursor.dispatchedBodies).toEqual(['c', 'b']);
    });

    it('re-syncs its seen set if cursor array is mutated in place mid-batch', () => {
      const cursor: CursorDedupeState = {
        lastProcessedAt: '2026-12-09T00:00:00.000Z',
        dispatchedComments: ['C_1'],
      };
      const applier = createBatchDedupeApplier(
        cursor,
        10,
        (list) => list,
        () => {},
      );
      applier.apply({ dispatchedComments: ['C_2'] });
      // Simulates re-entrant recordDispatched('dispatchedComments', 'C_mid')
      // pushing in place while length <= MAX_DISPATCHED (same array reference).
      cursor.dispatchedComments!.push('C_mid');
      applier.apply({ dispatchedComments: ['C_mid', 'C_3'] });
      applier.flush();
      expect(cursor.dispatchedComments).toEqual(['C_1', 'C_2', 'C_mid', 'C_3']);
    });
  });

  describe('isInboundTaskRecord', () => {
    it('accepts valid v1 records and rejects malformed ones', () => {
      const valid = {
        version: 1,
        id: 'task-1',
        createdAt: '2026-12-09T00:00:00.000Z',
        updatedAt: '2026-12-09T00:00:00.000Z',
        state: 'accepted',
        issueNumber: 42,
        source: { chatId: 'owner/repo', threadId: 'issue:42' },
        dedupe: { dispatchedBodies: ['owner/repo|issue:42'] },
      };
      expect(isInboundTaskRecord(valid)).toBe(true);
      expect(isInboundTaskRecord({ ...valid, version: 2 })).toBe(false);
      expect(isInboundTaskRecord({ ...valid, state: 'unknown' })).toBe(false);
      expect(isInboundTaskRecord(null)).toBe(false);
    });

    it('fails closed on nested delivery, fanout and envelope corruption', () => {
      const valid = {
        version: 1,
        id: 'task-1',
        createdAt: '2026-12-09T00:00:00.000Z',
        updatedAt: '2026-12-09T00:00:00.000Z',
        state: 'accepted',
        issueNumber: 42,
        source: { chatId: 'owner/repo', threadId: 'issue:42' },
        dedupe: { dispatchedBodies: ['owner/repo|issue:42'] },
      };
      const role = PR_BINDING_ROLES[0];
      const envelope = {
        channelName: 'test-github',
        senderId: 'alice',
        senderName: 'alice',
        chatId: 'owner/repo',
        text: 'hello',
        isGroup: true,
        isMentioned: true,
        isReplyToBot: false,
      };
      // Positive controls: a vocabulary role and a boolean completion mark
      // must load, so the rejections below cannot pass by rejecting everything.
      expect(
        isInboundTaskRecord({
          ...valid,
          delivery: { kind: 'bound-session', sessionId: 'S_1', role },
        }),
      ).toBe(true);
      expect(
        isInboundTaskRecord({
          ...valid,
          fanout: [{ sessionId: 'S_1', role, completed: true }],
        }),
      ).toBe(true);
      expect(isInboundTaskRecord({ ...valid, envelope })).toBe(true);
      const legacyTask = {
        ...valid,
        envelope: { ...envelope, automated: true },
      };
      if (!isInboundTaskRecord(legacyTask))
        throw new Error('Legacy task was rejected');
      expect(normalizeInboundTaskSource(legacyTask).envelope).toEqual({
        ...envelope,
        inputSource: 'automated',
      });
      // Out-of-vocabulary roles fail closed: an admitted 'reviw' role would
      // never match markFanoutSlotCompleted, leaving the slot reconstructable.
      expect(
        isInboundTaskRecord({
          ...valid,
          delivery: { kind: 'bound-session', sessionId: 'S_1', role: 'reviw' },
        }),
      ).toBe(false);
      expect(
        isInboundTaskRecord({
          ...valid,
          fanout: [{ sessionId: 'S_1', role: 'reviw' }],
        }),
      ).toBe(false);
      expect(
        isInboundTaskRecord({
          ...valid,
          fanout: [{ sessionId: 'S_1', completed: 'yes' }],
        }),
      ).toBe(false);
      expect(
        isInboundTaskRecord({
          ...valid,
          delivery: { kind: 'bound-session', sessionId: 7 },
        }),
      ).toBe(false);
      expect(
        isInboundTaskRecord({
          ...valid,
          envelope: { channelName: 'test-github' },
        }),
      ).toBe(false);
      expect(
        isInboundTaskRecord({
          ...valid,
          envelope: { ...envelope, isGroup: 'yes' },
        }),
      ).toBe(false);
    });
  });

  describe('author exclusion and task helpers', () => {
    it('excludes authors before selecting winners in both role-aware and legacy modes', () => {
      expect(toAuthorExcludeSet(undefined)).toBeUndefined();
      expect(toAuthorExcludeSet([])).toBeUndefined();
      const exclude = toAuthorExcludeSet(['author-A']);
      const followers = [
        {
          sessionId: 'author-A',
          updatedAt: '2026-12-10T03:00:00.000Z',
          role: 'fix' as const,
        },
        {
          sessionId: 'fixer-B',
          updatedAt: '2026-12-10T02:00:00.000Z',
          role: 'fix' as const,
        },
      ];
      // Both selectors must pick the next newest non-author follower instead
      // of collapsing to author-A first and discarding fixer-B.
      expect(
        selectRoleAwareBoundTargets(
          followers,
          () => false,
          () => true,
          exclude,
        ),
      ).toEqual({
        targets: [{ sessionId: 'fixer-B', role: 'fix' }],
        followed: true,
      });
      expect(
        selectLegacyBoundTargets(followers, () => false, false, exclude),
      ).toEqual({
        targets: [{ sessionId: 'fixer-B', role: 'fix' }],
        followed: true,
      });
      // When only the excluded author remains, both report excludedByAuthor.
      expect(
        selectRoleAwareBoundTargets(
          [followers[0]!],
          () => false,
          () => true,
          exclude,
        ),
      ).toEqual({ targets: [], followed: true, excludedByAuthor: true });
      expect(
        selectLegacyBoundTargets([followers[0]!], () => false, false, exclude),
      ).toEqual({ targets: [], followed: true, excludedByAuthor: true });
    });

    it('classifies recoverable tasks by state and attempt budget and formats source keys', () => {
      const base: InboundTaskRecord = {
        version: 1,
        id: 'task-1',
        createdAt: '2026-12-09T00:00:00.000Z',
        updatedAt: '2026-12-09T00:00:00.000Z',
        state: 'accepted',
        issueNumber: 42,
        source: { chatId: 'owner/repo', threadId: 'pr:42', messageId: 'IC_1' },
        dedupe: {},
      };
      expect(RECOVERY_YIELD_BUDGET).toBe(256);
      expect(isRecoverableInboundTask(base, 3)).toBe(true);
      expect(isRecoverableInboundTask({ ...base, state: 'running' }, 3)).toBe(
        true,
      );
      expect(
        isRecoverableInboundTask({ ...base, state: 'failed', attempts: 2 }, 3),
      ).toBe(true);
      expect(
        isRecoverableInboundTask({ ...base, state: 'failed', attempts: 3 }, 3),
      ).toBe(false);
      expect(isRecoverableInboundTask({ ...base, state: 'cancelled' }, 3)).toBe(
        false,
      );
      expect(inboundTaskSourceKey(base)).toBe('owner/repo|pr:42|IC_1');
      expect(
        inboundTaskSourceKey({ ...base, source: { chatId: 'owner/repo' } }),
      ).toBe('owner/repo||');
    });
  });

  describe('mergeFanoutSlots', () => {
    const prev = [
      { sessionId: 'old-fixer', role: 'fix' as const, completed: true },
      { sessionId: 'old-reviewer', role: 'review' as const },
    ];

    it('stamps the finished mark onto the session the role re-resolves to', () => {
      // The mark travels with the ROLE, so the rebound session inherits it and
      // the old session entry is superseded rather than duplicated.
      expect(
        mergeFanoutSlots(prev, [{ sessionId: 'fixer-F', role: 'fix' }]),
      ).toEqual([{ sessionId: 'fixer-F', role: 'fix', completed: true }]);
    });

    it('carries a finished absent-role slot and drops an unfinished one', () => {
      expect(
        mergeFanoutSlots(prev, [{ sessionId: 'reviewer-R', role: 'review' }]),
      ).toEqual([
        { sessionId: 'reviewer-R', role: 'review' },
        { sessionId: 'old-fixer', role: 'fix', completed: true },
      ]);
    });

    it('keys the untyped group by its undefined role, not by session', () => {
      const untyped = [
        { sessionId: 'old-plain', completed: true },
        { sessionId: 'old-typed', role: 'fix' as const },
      ];
      expect(mergeFanoutSlots(untyped, [{ sessionId: 'new-plain' }])).toEqual([
        { sessionId: 'new-plain', completed: true },
      ]);
    });

    it('does not mark a re-resolved slot whose role never finished', () => {
      expect(
        mergeFanoutSlots(prev, [
          { sessionId: 'reviewer-R', role: 'review' },
        ])[0],
      ).toEqual({ sessionId: 'reviewer-R', role: 'review' });
    });
  });
});
