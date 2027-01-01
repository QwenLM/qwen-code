/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  DaemonSessionPrActivity,
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import type { DaemonAutofixPrWatch } from '../../daemon/workspace/types';
import { indexAutofixPrWatches } from '../../utils/autofixPrWatches';
import { sessionErrorInboxKey } from '../event-inbox/event-inbox-model';
import { getSessionIdentity } from '../overview/overview-model';
import { buildSessionActionQueue as build } from './session-action-queue';

const now = '2026-12-24T01:00:00Z';
const old = '2026-12-24T00:00:00Z';
const head = 'a'.repeat(40);
const other = 'b'.repeat(40);
const url = 'https://github.com/Team/Repo/pull/7';
const key = 'github.com/team/repo#7';
const latestComment = {
  id: 'c7',
  author: 'Reviewer',
  createdAt: now,
  excerpt: 'Please check',
};
const newCommentIds = new Map([[key, latestComment.id]]);
const verification = {
  status: 'failed' as const,
  updatedAt: now,
  headSha: 'AAAAAAA',
};

function pr(
  activity: Partial<DaemonSessionPrActivity> = {},
  overrides: Partial<DaemonSessionPrInfo> = {},
): DaemonSessionPrInfo {
  return {
    number: 7,
    url,
    state: 'open',
    activity: {
      headSha: head,
      observedAt: now,
      commentsObservedAt: now,
      ...activity,
    },
    ...overrides,
  };
}
function session(...prs: DaemonSessionPrInfo[]): DaemonSessionSummary {
  return { sessionId: 's', workspaceCwd: '/a', prs };
}
function watches(
  overrides: Partial<DaemonAutofixPrWatch> = {},
  workspaceCwd = '/a',
) {
  const watch: DaemonAutofixPrWatch = {
    pr: 7,
    repo: 'Team/Repo',
    host: 'github.com',
    url,
    session: 's',
    headSha: head,
    headRefName: 'topic',
    health: 'fixing',
    pushes: 0,
    maxPushes: 2,
    preparedAt: null,
    lastCheck: now,
    checkedRecently: true,
    lastRound: null,
    stopped: null,
    watch: null,
    ended: null,
    needsHuman: [],
    worktreeExists: true,
    fix: null,
    ...overrides,
  };
  return indexAutofixPrWatches(
    new Map([['a', { available: true, watches: [watch] }]]),
    new Map([['a', workspaceCwd]]),
  );
}

describe('buildSessionActionQueue', () => {
  it('keeps continuation with a turn error, deferring both to active waits', () => {
    const interrupted = {
      ...session(),
      needsContinuation: true,
      hasTurnError: true,
    };
    expect(build([interrupted])).toMatchObject([
      { state: 'actionable', reasons: ['continuation', 'turnError'] },
    ]);
    expect(
      build([{ ...interrupted, isWaitingForUserQuestion: true }]),
    ).toMatchObject([{ state: 'actionable', reasons: ['question'] }]);
  });
  it('keeps independent reasons and does not treat running or a fix role as evidence', () => {
    const row = session(
      pr(
        {
          mergeable: 'conflicting',
          checks: 'failing',
          verification,
          reviewDecision: 'changes_requested',
          unresolvedReviewThreads: 2,
          latestComment,
        },
        { role: 'fix' },
      ),
    );
    row.hasActivePrompt = true;
    expect(build([row], { newCommentIds })).toMatchObject([
      {
        state: 'actionable',
        reasons: ['conflict', 'ci', 'verify', 'changes', 'threads', 'comment'],
      },
    ]);
  });
  it('selects ownership independently of fresh facts across child and workspace aliases', () => {
    const reviewer = session(
      pr(
        { checks: 'failing' },
        {
          source: 'review',
          url: 'https://github.com/team/repo/pull/7/files?x=1#diff',
        },
      ),
    );
    const owner = {
      ...session(
        pr(
          { observedAt: old, headSha: other, mergeable: 'conflicting' },
          { source: 'worktree' },
        ),
      ),
      workspaceCwd: '/b',
      parentSessionId: 'p',
    };
    for (const rows of [
      [reviewer, owner],
      [owner, reviewer],
    ]) {
      expect(build(rows)).toMatchObject([
        {
          session: owner,
          prKey: key,
          pr: { activity: { headSha: head } },
          reasons: ['ci'],
        },
      ]);
    }
    const fixer = {
      ...session(pr({ checks: 'failing' }, { role: 'fix' })),
      sessionId: 'fix',
    };
    expect(build([owner, reviewer, fixer])[0]?.session).toBe(fixer);
  });
  it('combines simultaneous partial snapshots without resurrecting an older failure', () => {
    const stale = pr({ observedAt: old, checks: 'failing' });
    expect(
      build([
        session(stale),
        session(pr({ mergeable: 'conflicting' })),
        session(pr({ verification })),
      ]),
    ).toMatchObject([{ reasons: ['conflict', 'verify'] }]);
  });
  it.each([true, false])(
    'keeps simultaneous comment facts with fixer first: %s',
    (fixerFirst) => {
      const fixer = {
        ...session(pr({ checks: 'passing' }, { role: 'fix' })),
        sessionId: 'fix',
      };
      const reviewer = session(
        pr({ latestComment, unresolvedReviewThreads: 2 }),
      );
      const stale = session(pr({ observedAt: old, checks: 'failing' }));
      const rows = fixerFirst
        ? [fixer, reviewer, stale]
        : [stale, reviewer, fixer];
      expect(build(rows, { newCommentIds })).toMatchObject([
        {
          session: fixer,
          reasons: ['threads', 'comment'],
          pr: {
            activity: {
              checks: 'passing',
              latestComment,
              unresolvedReviewThreads: 2,
            },
          },
        },
      ]);
      const cleared = session(
        pr({
          observedAt: old,
          commentsObservedAt: '2026-12-24T02:00:00Z',
          checks: 'failing',
        }),
      );
      expect(
        build(fixerFirst ? [...rows, cleared] : [cleared, ...rows], {
          newCommentIds,
        }),
      ).toEqual([]);
    },
  );
  it.each([true, false])(
    'merges tied newer polls on older snapshots with comment first: %s',
    (commentFirst) => {
      const current = session(pr({ checks: 'passing' }));
      const poll = {
        observedAt: old,
        commentsObservedAt: '2026-12-24T02:00:00Z',
      };
      const comment = session(
        pr({ ...poll, latestComment, checks: 'failing' }),
      );
      const threads = session(
        pr({ ...poll, unresolvedReviewThreads: 2, verification }),
      );
      const rows = commentFirst
        ? [current, comment, threads]
        : [threads, comment, current];
      expect(build(rows, { newCommentIds })).toMatchObject([
        {
          reasons: ['threads', 'comment'],
          pr: {
            activity: {
              observedAt: now,
              checks: 'passing',
              latestComment,
              unresolvedReviewThreads: 2,
            },
          },
        },
      ]);
      const cleared = session(
        pr({ observedAt: old, commentsObservedAt: '2026-12-24T03:00:00Z' }),
      );
      expect(build([...rows, cleared], { newCommentIds })).toEqual([]);
    },
  );
  it('takes only comments and threads from the freshest same-head poll', () => {
    const current = session(pr({ commentsObservedAt: old }));
    const poll = session(
      pr({
        observedAt: old,
        commentsObservedAt: '2026-12-24T02:00:00Z',
        latestComment,
        unresolvedReviewThreads: 2,
        checks: 'failing',
        mergeable: 'conflicting',
        verification,
        reviewDecision: 'changes_requested',
      }),
    );
    const foreign = session(
      pr({
        headSha: other,
        observedAt: old,
        commentsObservedAt: '2026-12-24T03:00:00Z',
      }),
    );
    for (const rows of [
      [current, poll, foreign],
      [foreign, poll, current],
    ]) {
      expect(build(rows, { newCommentIds })).toMatchObject([
        {
          reasons: ['threads', 'comment'],
          pr: {
            activity: {
              observedAt: now,
              unresolvedReviewThreads: 2,
              latestComment,
            },
          },
        },
      ]);
    }
  });
  it('clears absent comment fields on a newer poll without clearing current CI', () => {
    const current = session(
      pr({
        checks: 'failing',
        latestComment,
        unresolvedReviewThreads: 3,
        unresolvedReviewThreadsTruncated: true,
        unresolvedReviewThreadAuthors: [{ login: 'alice', count: 3 }],
        approvedBy: ['alice'],
        changesRequestedBy: ['alice'],
      }),
    );
    const cleared = session(
      pr({
        observedAt: old,
        commentsObservedAt: '2026-12-24T02:00:00Z',
        unresolvedReviewThreads: 2,
        unresolvedReviewThreadAuthors: [{ login: 'bob', count: 2 }],
        approvedBy: [],
      }),
    );
    const invalid = session(
      pr({ observedAt: old, commentsObservedAt: 'invalid', latestComment }),
    );
    const earlier = session(
      pr({ observedAt: old, commentsObservedAt: now, latestComment }),
    );
    const [item] = build([current, cleared, earlier, invalid], {
      newCommentIds,
    });
    expect(item?.reasons).toEqual(['ci', 'threads']);
    expect(
      item?.pr?.activity?.unresolvedReviewThreadsTruncated,
    ).toBeUndefined();
    expect(item?.pr?.activity?.changesRequestedBy).toBeUndefined();
    expect(item?.pr?.activity?.unresolvedReviewThreadAuthors).toEqual([
      { login: 'bob', count: 2 },
    ]);
    expect(item?.pr?.activity?.approvedBy).toEqual([]);
  });
  it('rejects a stale head even with a later comment poll, and respects explicit head selection', () => {
    const rows = [
      session(
        pr({
          observedAt: old,
          commentsObservedAt: '2026-12-24T02:00:00Z',
          checks: 'failing',
        }),
      ),
      session(pr({ headSha: other, verification })),
    ];
    expect(build(rows)).toEqual([]);
    expect(build(rows, { headByPr: new Map([[key, head]]) })).toMatchObject([
      { reasons: ['ci'] },
    ]);
    expect(build([rows[0]!], { headByPr: new Map([[key, other]]) })).toEqual(
      [],
    );
  });
  it('checks full verification and fix heads even when an activity or hint has a shared prefix', () => {
    const prefix = head.slice(0, 7);
    const stale = prefix + other.slice(7);
    for (const [headSha, hint] of [
      [prefix, head],
      [head, prefix],
    ]) {
      const rows = [
        session(
          pr({
            headSha,
            checks: 'failing',
            verification: { ...verification, headSha: stale },
          }),
        ),
      ];
      expect(
        build(rows, {
          headByPr: new Map([[key, hint]]),
          watchIndex: watches({ headSha: stale }),
        }),
      ).toMatchObject([{ state: 'actionable', reasons: ['ci'] }]);
    }
  });
  it.each(['closed', 'merged'] as const)(
    'ignores %s copies even with a live watch',
    (state) => {
      expect(
        build(
          [session(pr({ checks: 'failing' })), session(pr({}, { state }))],
          { watchIndex: watches() },
        ),
      ).toEqual([]);
    },
  );
  it('ignores missing heads for CI, stale checks, stale threads, quiet and archived sessions', () => {
    expect(
      build([
        session(pr({ checks: 'failing', headSha: undefined, verification })),
        { ...session(pr({ checks: 'failing' })), isArchived: true },
      ]),
    ).toEqual([]);
    expect(
      build(
        [
          session(
            pr({
              checks: 'passing',
              failingChecks: ['old'],
              latestComment,
              unresolvedReviewThreads: 2,
              commentsObservedAt: old,
            }),
          ),
        ],
        { newCommentIds },
      ),
    ).toEqual([]);
  });
  it('requires the exact unhandled comment ID, not just a recent timestamp', () => {
    const rows = [session(pr({ latestComment }))];
    expect(build(rows)).toEqual([]);
    expect(build(rows, { newCommentIds: new Map([[key, 'old']]) })).toEqual([]);
    expect(build(rows, { newCommentIds })).toMatchObject([
      { reasons: ['comment'] },
    ]);
  });
  it.each([
    { author: ' Me ' },
    { author: 'ci[bot]' },
    { excerpt: 'Released in v2' },
    {
      excerpt:
        'Sandboxed verification: ✅ passed — merge-ready (agent verdict)',
    },
    {
      excerpt: '🔬 Sandboxed verification is running — watch live progress.',
    },
  ])('filters comment noise %o', (fields) => {
    expect(
      build([session(pr({ latestComment: { ...latestComment, ...fields } }))], {
        newCommentIds,
        viewerLogin: 'me',
      }),
    ).toEqual([]);
  });
  it('reports structured findings once, never as another comment', () => {
    const report = { ...verification, commentId: 'c7' };
    for (const status of ['passed', 'passed_with_findings'] as const) {
      const result = build(
        [session(pr({ latestComment, verification: { ...report, status } }))],
        { newCommentIds },
      );
      expect(result.map((item) => item.reasons)).toEqual(
        status === 'passed' ? [] : [['verify']],
      );
    }
  });
  it('keeps waiting separate from failures including procedural changes requests', () => {
    const pending = pr({
      checks: 'pending',
      pendingChecks: ['Approval gate'],
      reviewDecision: 'review_required',
      verification: { ...verification, status: 'running' },
    });
    expect(build([session(pending)])).toMatchObject([
      {
        state: 'waiting',
        reasons: ['pendingCi', 'pendingReview', 'pendingVerify'],
      },
    ]);
    expect(
      build([
        session(
          pr({
            checks: 'pending',
            reviewDecision: 'changes_requested',
            unresolvedReviewThreads: 0,
          }),
        ),
      ]),
    ).toMatchObject([{ state: 'waiting', reasons: ['pendingCi'] }]);
  });
  it('scopes fixes to a single PR and never hides a live intervention', () => {
    const rows = [
      {
        ...session(
          pr({ checks: 'failing' }),
          pr({ checks: 'failing' }, { url: url.replace('Team', 'Else') }),
        ),
        isWaitingForPermission: true,
      },
    ];
    expect(build(rows, { watchIndex: watches() })).toMatchObject([
      { state: 'actionable', reasons: ['permission'] },
      { state: 'processing', prKey: key, reasons: ['ci'] },
      { state: 'actionable', prKey: 'github.com/else/repo#7', reasons: ['ci'] },
    ]);
    expect(
      build(rows, { watchIndex: watches({ health: 'needs_human' }) })[1],
    ).toMatchObject({ state: 'actionable', reasons: ['needsHuman', 'ci'] });
  });
  it('routes a live fix to its exact watch owner, not an identically named session elsewhere', () => {
    const first = session(pr({ checks: 'failing' }, { source: 'create' }));
    const second = {
      ...session(pr({ checks: 'failing' })),
      workspaceCwd: '/b',
    };
    const watchIndex = watches();
    expect(build([first, second], { watchIndex })[0]?.session).toBe(first);
    const scoped = watches({}, '/b');
    expect(build([first, second], { watchIndex: scoped })[0]?.session).toBe(
      second,
    );
    expect(
      build([first, second], {
        watchIndex: watches({ health: 'needs_human' }, '/b'),
      })[0]?.session,
    ).toBe(second);
    // Equal-ownership ties keep input order.
    const a = { ...session(pr({ checks: 'failing' })), sessionId: 'a' };
    const b = {
      ...session(pr({ checks: 'failing' })),
      sessionId: 'b',
      workspaceCwd: '/b',
    };
    expect(build([a, b])[0]?.session).toBe(a);
    expect(build([b, a])[0]?.session).toBe(b);
  });
  it('enforces watch terminal vetoes, clone head mismatch, head guard and quiet-fixing (R1-26..28)', () => {
    for (const stopped of ['merged', 'closed'] as const) {
      expect(
        build([session(pr({ checks: 'failing' }))], {
          watchIndex: watches({ stopped }),
        }),
      ).toEqual([]);
    }
    const mismatched = indexAutofixPrWatches(
      new Map([
        ['a', { available: true, watches: [watches().get(key)!.watch] }],
        [
          'b',
          {
            available: true,
            watches: [{ ...watches().get(key)!.watch, headSha: other }],
          },
        ],
      ]),
      new Map([
        ['a', '/a'],
        ['b', '/b'],
      ]),
    );
    expect(
      build([session(pr({ checks: 'failing' }))], { watchIndex: mismatched }),
    ).toMatchObject([{ state: 'actionable', reasons: ['ci'] }]);
    expect(
      build([session(pr({ checks: 'pending', headSha: undefined }))], {
        watchIndex: watches(),
      }),
    ).toMatchObject([{ state: 'waiting', reasons: ['pendingCi'] }]);
    expect(
      build([session(pr({ checks: 'passing' }))], { watchIndex: watches() }),
    ).toMatchObject([{ state: 'processing', prKey: key, reasons: ['fixing'] }]);
    expect(
      build([session(pr({ checks: 'passing' }))], {
        watchIndex: watches({ health: 'watching' }),
      }),
    ).toEqual([]);
  });
  it('does not bury new comments under a fix or accept a stale or passive watch', () => {
    expect(
      build([session(pr({ latestComment }))], {
        watchIndex: watches(),
        newCommentIds,
      }),
    ).toMatchObject([{ state: 'actionable', reasons: ['comment'] }]);
    for (const watchIndex of [
      watches({ headSha: other }),
      watches({ health: 'watching' }),
      watches({ health: 'paused' }),
    ]) {
      expect(
        build([session(pr({ checks: 'failing' }))], { watchIndex }),
      ).toMatchObject([{ state: 'actionable', reasons: ['ci'] }]);
    }
  });
  it('uses the workspace and failure generation for child error acknowledgements', () => {
    const child = {
      ...session(),
      parentSessionId: 'p',
      hasTurnError: true,
      updatedAt: old,
    };
    const { id, fingerprint } = sessionErrorInboxKey(
      getSessionIdentity(child),
      'p',
      old,
    );
    const inboxAcks = { [id]: { fingerprint, ackedAt: 1 } };
    expect(
      build([child, { ...child, hasActivePrompt: true, updatedAt: now }], {
        inboxAcks,
      }),
    ).toEqual([]);
    expect(
      build(
        [
          { ...child, workspaceCwd: '/b' },
          { ...child, updatedAt: now },
          { ...child, isWaitingForUserQuestion: true },
        ],
        { inboxAcks },
      ).map((item) => item.reasons),
    ).toEqual([['turnError'], ['turnError'], ['question']]);
    const createdOnly = {
      ...session(),
      hasTurnError: true,
      updatedAt: undefined,
      createdAt: old,
    };
    const createdAck = sessionErrorInboxKey(
      getSessionIdentity(createdOnly),
      undefined,
      old,
    );
    expect(
      build([createdOnly], {
        inboxAcks: {
          [createdAck.id]: { fingerprint: createdAck.fingerprint, ackedAt: 1 },
        },
      }),
    ).toEqual([]);
  });
});
