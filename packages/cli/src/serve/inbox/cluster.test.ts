/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  canonicalPrUrlKey,
  clusterInboxEvents,
  dedupeInboxEvents,
  matchEventPrEvidence,
  type InboxSessionEvidence,
} from './cluster.js';
import type { TriageEvent } from './triage.js';

function makeEvent(overrides: Partial<TriageEvent> = {}): TriageEvent {
  return {
    id: 'e1',
    version: 'v1',
    kind: 'pr_attention',
    workspaceId: 'w1',
    sessionId: 's1',
    summary: 'Pull request needs attention #42',
    occurredAt: 100,
    ...overrides,
  };
}

function makeEvidence(
  overrides: Partial<InboxSessionEvidence> = {},
): InboxSessionEvidence {
  return {
    workspaceId: 'w1',
    sessionId: 's1',
    state: 'idle',
    ...overrides,
  };
}

describe('canonicalPrUrlKey', () => {
  it('normalizes host/path case, trailing slashes, suffixes, query and fragment', () => {
    const expected = 'https://github.com/qwenlm/qwen-code/pull/1234';
    expect(
      canonicalPrUrlKey('HTTPS://GitHub.COM/QwenLM/Qwen-Code/PULL/1234'),
    ).toBe(expected);
    expect(
      canonicalPrUrlKey('https://github.com/QwenLM/qwen-code/pull/1234///'),
    ).toBe(expected);
    expect(
      canonicalPrUrlKey(
        '  https://github.com/QwenLM/qwen-code/pull/1234/files/?w=1#diff-1  ',
      ),
    ).toBe(expected);
    expect(
      canonicalPrUrlKey('https://github.com/QwenLM/qwen-code/pull/1234/FILES'),
    ).toBe(expected);
    expect(
      canonicalPrUrlKey(
        'https://github.com/QwenLM/qwen-code/pull/1234/commits/',
      ),
    ).toBe(expected);
    expect(
      canonicalPrUrlKey('https://github.com/QwenLM/qwen-code/pull/1234.diff'),
    ).toBe(expected);
    expect(
      canonicalPrUrlKey('https://github.com/QwenLM/qwen-code/pull/1234.PATCH'),
    ).toBe(expected);
  });

  it('handles blank strings, scheme-less URLs, and long trailing slashes in linear time', () => {
    expect(canonicalPrUrlKey('   ')).toBe('');
    expect(canonicalPrUrlKey('GitHub.com/Org/Repo/pull/7/files/?a=1#b')).toBe(
      'github.com/org/repo/pull/7',
    );
    const adversarial = `https://github.com/org/repo/pull/7${'/'.repeat(50_000)}`;
    const start = Date.now();
    expect(canonicalPrUrlKey(adversarial)).toBe(
      'https://github.com/org/repo/pull/7',
    );
    expect(Date.now() - start).toBeLessThan(200);
  });
});

describe('dedupeInboxEvents & matchEventPrEvidence', () => {
  it('keeps latest occurredAt and breaks equal-timestamp ties in favor of interaction blockers', () => {
    const older = makeEvent({
      id: 'a',
      version: 'v1',
      kind: 'permission_requested',
      occurredAt: 10,
    });
    const newer = makeEvent({
      id: 'a',
      version: 'v2',
      kind: 'turn_completed',
      occurredAt: 20,
    });
    expect(dedupeInboxEvents([older, newer])).toEqual([newer]);

    const nonBlocker = makeEvent({
      id: 'b',
      kind: 'turn_completed',
      occurredAt: 10,
    });
    const blocker = makeEvent({
      id: 'b',
      kind: 'question_asked',
      occurredAt: 10,
    });
    expect(dedupeInboxEvents([nonBlocker, blocker])).toEqual([blocker]);
    expect(dedupeInboxEvents([blocker, nonBlocker])).toEqual([blocker]);
  });

  it('requires a unique (eventId, version) match in session PR evidence', () => {
    const event = makeEvent({ id: 'e1', version: 'v2' });
    expect(
      matchEventPrEvidence(
        event,
        makeEvidence({
          prs: [
            { eventId: 'e1', version: 'v1', status: 'clear' },
            { eventId: 'e2', version: 'v2', status: 'clear' },
          ],
        }),
      ),
    ).toBeUndefined();

    expect(
      matchEventPrEvidence(
        event,
        makeEvidence({
          prs: [
            { eventId: 'e1', version: 'v2', status: 'clear' },
            { eventId: 'e1', version: 'v2', status: 'clear' },
          ],
        }),
      ),
    ).toBeUndefined();

    expect(
      matchEventPrEvidence(
        event,
        makeEvidence({
          prs: [{ eventId: 'e1', version: 'v2', status: 'clear', number: 42 }],
        }),
      ),
    ).toEqual({ eventId: 'e1', version: 'v2', status: 'clear', number: 42 });
  });
});

describe('clusterInboxEvents', () => {
  it('separates L0 clean-archive candidates only when merged, idle, unwatched, and without active worktree', () => {
    const cleanNoWt = makeEvent({
      id: 'clean-no-wt',
      kind: 'pr_merged_cleanup',
      sessionId: 's1',
    });
    const cleanRemovedWt = makeEvent({
      id: 'clean-removed-wt',
      kind: 'pr_merged_cleanup',
      sessionId: 's2',
    });
    const cleanStatusOnly = makeEvent({
      id: 'clean-status-only',
      kind: 'pr_merged_cleanup',
      sessionId: 's3',
    });
    const activeWt = makeEvent({
      id: 'active-wt',
      kind: 'pr_merged_cleanup',
      sessionId: 's4',
    });
    const watchingMerged = makeEvent({
      id: 'watching-merged',
      kind: 'pr_merged_cleanup',
      sessionId: 's5',
    });
    const busyMerged = makeEvent({
      id: 'busy-merged',
      kind: 'pr_merged_cleanup',
      sessionId: 's6',
    });
    const humanPrMerged = makeEvent({
      id: 'human-pr-merged',
      kind: 'pr_merged_cleanup',
      sessionId: 's7',
    });
    const mismatchedIdentity = makeEvent({
      id: 'mismatched',
      kind: 'pr_merged_cleanup',
      sessionId: 's8',
    });

    const evidence = new Map<string, InboxSessionEvidence | undefined>([
      [
        'clean-no-wt',
        makeEvidence({
          sessionId: 's1',
          hasWorktree: false,
          prs: [
            {
              eventId: 'clean-no-wt',
              version: 'v1',
              status: 'clear',
              signal: 'merged',
            },
          ],
        }),
      ],
      [
        'clean-removed-wt',
        makeEvidence({
          sessionId: 's2',
          hasWorktree: true,
          worktreeRemoved: true,
          prs: [
            {
              eventId: 'clean-removed-wt',
              version: 'v1',
              status: 'clear',
              signal: 'merged',
            },
          ],
        }),
      ],
      [
        'clean-status-only',
        makeEvidence({
          sessionId: 's3',
          prs: [
            { eventId: 'clean-status-only', version: 'v1', status: 'clear' },
          ],
        }),
      ],
      [
        'active-wt',
        makeEvidence({
          sessionId: 's4',
          hasWorktree: true,
          worktreeRemoved: false,
          prs: [
            {
              eventId: 'active-wt',
              version: 'v1',
              status: 'clear',
              signal: 'merged',
            },
          ],
        }),
      ],
      [
        'watching-merged',
        makeEvidence({
          sessionId: 's5',
          watching: true,
          prs: [
            {
              eventId: 'watching-merged',
              version: 'v1',
              status: 'clear',
              signal: 'merged',
            },
          ],
        }),
      ],
      [
        'busy-merged',
        makeEvidence({
          sessionId: 's6',
          state: 'busy',
          prs: [
            {
              eventId: 'busy-merged',
              version: 'v1',
              status: 'clear',
              signal: 'merged',
            },
          ],
        }),
      ],
      [
        'human-pr-merged',
        makeEvidence({
          sessionId: 's7',
          state: 'busy',
          prs: [
            {
              eventId: 'human-pr-merged',
              version: 'v1',
              status: 'human',
              signal: 'merged',
            },
          ],
        }),
      ],
      [
        'mismatched',
        makeEvidence({
          sessionId: 'wrong-session',
          prs: [
            {
              eventId: 'mismatched',
              version: 'v1',
              status: 'clear',
              signal: 'merged',
            },
          ],
        }),
      ],
    ]);

    const result = clusterInboxEvents(
      [
        cleanNoWt,
        cleanRemovedWt,
        cleanStatusOnly,
        activeWt,
        watchingMerged,
        busyMerged,
        humanPrMerged,
        mismatchedIdentity,
      ],
      evidence,
    );

    expect(result.autoCleanEvents.map((e) => e.id)).toEqual([
      'clean-no-wt',
      'clean-removed-wt',
      'clean-status-only',
    ]);
    expect(result.suppressedEvents.map((e) => e.id)).toEqual([
      'watching-merged',
      'busy-merged',
    ]);
    expect(result.modelCandidates.map((e) => e.id).sort()).toEqual([
      'active-wt',
      'human-pr-merged',
      'mismatched',
    ]);
    expect(result.stats).toEqual({
      totalEvents: 8,
      clusteredCount: 0,
      autoCleanCandidates: 3,
      suppressedActiveCount: 2,
    });
  });

  it('suppresses busy/waiting/watching and review/verify observer PRs while never suppressing blockers', () => {
    const busyTurn = makeEvent({
      id: 'busy-turn',
      kind: 'turn_completed',
      sessionId: 's1',
    });
    const waitingTurn = makeEvent({
      id: 'waiting-turn',
      kind: 'turn_errored',
      sessionId: 's2',
    });
    const watchingPr = makeEvent({
      id: 'watching-pr',
      kind: 'pr_attention',
      sessionId: 's3',
    });
    const reviewPr = makeEvent({
      id: 'review-pr',
      kind: 'pr_attention',
      sessionId: 's4',
    });
    const verifyPr = makeEvent({
      id: 'verify-pr',
      kind: 'pr_attention',
      sessionId: 's5',
    });
    const permBlocker = makeEvent({
      id: 'perm',
      kind: 'permission_requested',
      sessionId: 's6',
    });
    const questionBlocker = makeEvent({
      id: 'question',
      kind: 'question_asked',
      sessionId: 's7',
    });
    const mergeReady = makeEvent({
      id: 'merge-ready',
      kind: 'pr_ready_to_merge',
      sessionId: 's8',
    });
    const missingPrEvidence = makeEvent({
      id: 'missing-pr',
      kind: 'pr_attention',
      sessionId: 's9',
    });

    const evidence = new Map<string, InboxSessionEvidence | undefined>([
      ['busy-turn', makeEvidence({ sessionId: 's1', state: 'busy' })],
      ['waiting-turn', makeEvidence({ sessionId: 's2', state: 'waiting' })],
      [
        'watching-pr',
        makeEvidence({
          sessionId: 's3',
          state: 'idle',
          watching: true,
          prs: [
            {
              eventId: 'watching-pr',
              version: 'v1',
              role: 'create',
              status: 'human',
              signal: 'failingCi',
            },
          ],
        }),
      ],
      [
        'review-pr',
        makeEvidence({
          sessionId: 's4',
          state: 'idle',
          prs: [
            {
              eventId: 'review-pr',
              version: 'v1',
              role: 'review',
              status: 'human',
              signal: 'changesRequested',
            },
          ],
        }),
      ],
      [
        'verify-pr',
        makeEvidence({
          sessionId: 's5',
          state: 'idle',
          prs: [
            {
              eventId: 'verify-pr',
              version: 'v1',
              role: 'verify',
              status: 'human',
              signal: 'failingCi',
            },
          ],
        }),
      ],
      [
        'perm',
        makeEvidence({ sessionId: 's6', state: 'busy', watching: true }),
      ],
      [
        'question',
        makeEvidence({ sessionId: 's7', state: 'waiting', watching: true }),
      ],
      [
        'merge-ready',
        makeEvidence({
          sessionId: 's8',
          state: 'busy',
          watching: true,
          prs: [
            {
              eventId: 'merge-ready',
              version: 'v1',
              role: 'create',
              status: 'human',
              signal: 'mergeReady',
            },
          ],
        }),
      ],
      ['missing-pr', makeEvidence({ sessionId: 's9', state: 'busy' })],
    ]);

    const result = clusterInboxEvents(
      [
        busyTurn,
        waitingTurn,
        watchingPr,
        reviewPr,
        verifyPr,
        permBlocker,
        questionBlocker,
        mergeReady,
        missingPrEvidence,
      ],
      evidence,
    );

    expect(result.suppressedEvents.map((e) => e.id)).toEqual([
      'busy-turn',
      'waiting-turn',
      'watching-pr',
      'review-pr',
      'verify-pr',
    ]);
    expect(result.modelCandidates.map((e) => e.id)).toEqual([
      'perm',
      'question',
      'merge-ready',
      'missing-pr',
    ]);
    expect(result.stats.suppressedActiveCount).toBe(5);
  });

  it('clusters duplicate PR URL bindings across sessions and keeps the highest-priority representative', () => {
    const urlA = 'https://github.com/QwenLM/qwen-code/pull/99';
    const urlB = 'HTTPS://GitHub.COM/QwenLM/Qwen-Code/PULL/99/files/';
    const urlC = 'https://github.com/qwenlm/qwen-code/pull/99.diff';

    const ownerCreate = makeEvent({
      id: 'owner-create',
      kind: 'pr_attention',
      sessionId: 's1',
      occurredAt: 100,
    });
    const ownerOther = makeEvent({
      id: 'owner-other',
      kind: 'pr_attention',
      sessionId: 's2',
      occurredAt: 200,
    });
    const observerMerge = makeEvent({
      id: 'observer-wt',
      kind: 'pr_merged_cleanup',
      sessionId: 's3',
      occurredAt: 300,
    });

    const evidence = new Map<string, InboxSessionEvidence | undefined>([
      [
        'owner-create',
        makeEvidence({
          sessionId: 's1',
          prs: [
            {
              eventId: 'owner-create',
              version: 'v1',
              url: urlA,
              role: 'create',
              status: 'human',
              signal: 'failingCi',
            },
          ],
        }),
      ],
      [
        'owner-other',
        makeEvidence({
          sessionId: 's2',
          prs: [
            {
              eventId: 'owner-other',
              version: 'v1',
              url: urlB,
              role: 'other',
              status: 'human',
              signal: 'conflict',
            },
          ],
        }),
      ],
      [
        'observer-wt',
        makeEvidence({
          sessionId: 's3',
          hasWorktree: true,
          worktreeRemoved: false,
          prs: [
            {
              eventId: 'observer-wt',
              version: 'v1',
              url: urlC,
              role: 'review',
              status: 'clear',
              signal: 'merged',
            },
          ],
        }),
      ],
    ]);

    const result = clusterInboxEvents(
      [ownerOther, observerMerge, ownerCreate],
      evidence,
    );

    const expectedCanonical = 'https://github.com/qwenlm/qwen-code/pull/99';
    const expectedClusterId = createHash('sha256')
      .update(expectedCanonical)
      .digest('hex');

    expect(result.clusters).toEqual([
      {
        clusterId: expectedClusterId,
        canonicalUrl: expectedCanonical,
        representativeEventId: 'owner-create',
        ownerEventIds: ['owner-create', 'owner-other'],
        observerEventIds: ['observer-wt'],
        memberEventIds: ['owner-create', 'owner-other', 'observer-wt'],
        duplicateEventIds: ['owner-other', 'observer-wt'],
      },
    ]);
    expect(result.modelCandidates.map((e) => e.id)).toEqual(['owner-create']);
    expect(result.clusteredDuplicates.map((e) => e.id)).toEqual([
      'owner-other',
      'observer-wt',
    ]);
    expect(result.stats).toEqual({
      totalEvents: 3,
      clusteredCount: 2,
      autoCleanCandidates: 0,
      suppressedActiveCount: 0,
    });
  });

  it('never collapses interaction blockers into PR clusters even if PR URLs match', () => {
    const perm1 = makeEvent({
      id: 'perm-1',
      kind: 'permission_requested',
      sessionId: 's1',
    });
    const perm2 = makeEvent({
      id: 'perm-2',
      kind: 'permission_requested',
      sessionId: 's2',
    });
    const url = 'https://github.com/org/repo/pull/5';
    const evidence = new Map<string, InboxSessionEvidence | undefined>([
      [
        'perm-1',
        makeEvidence({
          sessionId: 's1',
          prs: [{ eventId: 'perm-1', version: 'v1', url, status: 'human' }],
        }),
      ],
      [
        'perm-2',
        makeEvidence({
          sessionId: 's2',
          prs: [{ eventId: 'perm-2', version: 'v1', url, status: 'human' }],
        }),
      ],
    ]);

    const result = clusterInboxEvents([perm1, perm2], evidence);
    expect(result.clusters).toEqual([]);
    expect(result.modelCandidates.map((e) => e.id)).toEqual([
      'perm-1',
      'perm-2',
    ]);
    expect(result.stats.clusteredCount).toBe(0);
  });
});
