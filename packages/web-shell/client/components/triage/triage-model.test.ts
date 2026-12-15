/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  DaemonGitWorktree,
  DaemonSessionPrInfo,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import {
  buildAttentionQueue,
  buildPrTriageEntries,
  classifyPrTriageBucket,
  evaluateWorktreeCloseoutSafety,
  resolvePermissionActionOptions,
  sanitizeTriageText,
  summarizeAttentionKinds,
  summarizePrBuckets,
} from './triage-model';

const FRESH_AT = '2026-12-14T10:00:00.000Z';

function makePr(
  number: number,
  overrides: Partial<DaemonSessionPrInfo> = {},
): DaemonSessionPrInfo {
  return {
    number,
    url: `https://github.com/QwenLM/qwen-code/pull/${number}`,
    state: 'open',
    ...overrides,
  };
}

function makeSession(
  sessionId: string,
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId,
    workspaceCwd: '/repo/alpha',
    displayName: `Session ${sessionId}`,
    updatedAt: FRESH_AT,
    ...overrides,
  };
}

const WORKSPACES: DaemonWorkspaceCapability[] = [
  {
    id: 'ws-a',
    cwd: '/repo/alpha',
    displayName: 'Alpha Core',
    primary: true,
    trusted: true,
  },
  {
    id: 'ws-b',
    cwd: '/repo/beta',
    primary: false,
    trusted: true,
  },
];

describe('triage-model PR classification & bucketing', () => {
  it('classifies all six PR delivery buckets accurately', () => {
    const ready = makePr(101, {
      activity: {
        observedAt: FRESH_AT,
        commentsObservedAt: FRESH_AT,
        checks: 'passing',
        mergeable: 'mergeable',
        mergeStateStatus: 'clean',
        reviewDecision: 'approved',
        unresolvedReviewThreads: 0,
      },
    });
    expect(classifyPrTriageBucket(ready, 's-1').bucket).toBe('ready');

    const cr = makePr(102, {
      activity: {
        observedAt: FRESH_AT,
        commentsObservedAt: FRESH_AT,
        checks: 'failing',
        failingChecksTotal: 2,
        mergeable: 'conflicting',
        reviewDecision: 'changes_requested',
        unresolvedReviewThreads: 3,
      },
    });
    const crRes = classifyPrTriageBucket(cr, 's-2');
    expect(crRes.bucket).toBe('needs_review');
    expect(crRes.conflict).toBe(true);
    expect(crRes.attention.hasFailingCi).toBe(true);

    const ciRed = makePr(103, {
      activity: {
        observedAt: FRESH_AT,
        checks: 'failing',
        failingChecksTotal: 1,
        failingChecks: ['unit-shard-1'],
        mergeStateStatus: 'behind',
      },
    });
    expect(classifyPrTriageBucket(ciRed, 's-3').bucket).toBe('ci_failing');

    const dirtyConflict = makePr(104, {
      activity: {
        observedAt: FRESH_AT,
        checks: 'passing',
        mergeable: 'unknown',
        mergeStateStatus: 'dirty',
      },
    });
    const conflictRes = classifyPrTriageBucket(dirtyConflict, 's-4');
    expect(conflictRes.bucket).toBe('behind_or_conflict');
    expect(conflictRes.conflict).toBe(true);

    const behind = makePr(105, {
      activity: {
        observedAt: FRESH_AT,
        checks: 'passing',
        mergeable: 'mergeable',
        mergeStateStatus: 'behind',
      },
    });
    expect(classifyPrTriageBucket(behind, 's-5').bucket).toBe(
      'behind_or_conflict',
    );

    const pending = makePr(106, {
      activity: {
        observedAt: FRESH_AT,
        checks: 'pending',
        pendingChecksTotal: 4,
      },
    });
    expect(classifyPrTriageBucket(pending, 's-6').bucket).toBe(
      'checks_pending',
    );

    const draft = makePr(107, {
      activity: {
        observedAt: FRESH_AT,
        isDraft: true,
      },
    });
    expect(classifyPrTriageBucket(draft, 's-7').bucket).toBe('checks_pending');

    const merged = makePr(108, { state: 'merged' });
    expect(classifyPrTriageBucket(merged, 's-8').bucket).toBe('closeout');

    const closed = makePr(109, { state: 'closed' });
    expect(classifyPrTriageBucket(closed, 's-9').bucket).toBe('closeout');
  });

  it('excludes review-only PRs, deduplicates entries, and sorts deterministically by bucket then recency', () => {
    const sessions: DaemonSessionSummary[] = [
      makeSession('s-closed', {
        workspaceCwd: '/repo/beta',
        updatedAt: '2026-12-14T12:00:00.000Z',
        prs: [
          makePr(200, { state: 'merged', source: 'worktree' }),
          makePr(999, { state: 'open', source: 'review' }),
        ],
      }),
      makeSession('s-ready', {
        workspaceCwd: '/repo/alpha',
        updatedAt: '2026-12-14T09:00:00.000Z',
        prs: [
          makePr(201, {
            activity: {
              observedAt: FRESH_AT,
              commentsObservedAt: FRESH_AT,
              checks: 'passing',
              mergeable: 'mergeable',
              mergeStateStatus: 'clean',
              reviewDecision: 'approved',
              unresolvedReviewThreads: 0,
            },
          }),
        ],
      }),
      // Duplicate older copy of s-ready should be ignored
      makeSession('s-ready', {
        workspaceCwd: '/repo/alpha',
        updatedAt: '2026-12-14T08:00:00.000Z',
        prs: [makePr(201, { state: 'open' })],
      }),
    ];

    const entries = buildPrTriageEntries(sessions, { workspaces: WORKSPACES });
    expect(
      entries.map((e) => [e.pr.number, e.bucket, e.workspaceLabel]),
    ).toEqual([
      [201, 'ready', 'Alpha Core'],
      [200, 'closeout', 'beta'],
    ]);
    expect(summarizePrBuckets(entries)).toEqual({
      ready: 1,
      needs_review: 0,
      ci_failing: 0,
      behind_or_conflict: 0,
      checks_pending: 0,
      closeout: 1,
      total: 2,
    });
  });
});

describe('triage-model Attention Queue aggregation & ordering', () => {
  it('aggregates blockers across workspaces, skips archived sessions, and orders permission > question > error > pr_decision', () => {
    const sessions: DaemonSessionSummary[] = [
      makeSession('s-pr', {
        workspaceCwd: '/repo/beta',
        updatedAt: '2026-12-14T11:00:00.000Z',
        prs: [
          makePr(301, {
            activity: {
              observedAt: FRESH_AT,
              reviewDecision: 'changes_requested',
              unresolvedReviewThreads: 2,
            },
          }),
          makePr(302, {
            source: 'review',
            activity: {
              observedAt: FRESH_AT,
              reviewDecision: 'changes_requested',
            },
          }),
        ],
      }),
      makeSession('s-err', {
        workspaceCwd: '/repo/alpha',
        updatedAt: '2026-12-14T11:30:00.000Z',
        hasTurnError: true,
        turnError: { message: '\u001b[31mRate limit\u001b[0m' },
      }),
      makeSession('s-q', {
        workspaceCwd: '/repo/alpha',
        updatedAt: '2026-12-14T10:30:00.000Z',
        isWaitingForUserQuestion: true,
      }),
      makeSession('s-perm', {
        workspaceCwd: '/repo/beta',
        updatedAt: '2026-12-14T10:00:00.000Z',
        isWaitingForPermission: true,
        pendingInteractions: [
          {
            kind: 'permission',
            requestId: 'req-1',
            action: { title: 'Bash: npm test', type: 'execute' },
            options: [
              {
                optionId: 'allow_once',
                label: 'Allow once',
                kind: 'allow_once',
              },
              { optionId: 'reject_once', label: 'Deny', kind: 'reject_once' },
            ],
          },
        ],
      }),
      makeSession('s-archived', {
        workspaceCwd: '/repo/alpha',
        isArchived: true,
        isWaitingForPermission: true,
        hasTurnError: true,
      }),
    ];

    const queue = buildAttentionQueue(sessions, { workspaces: WORKSPACES });
    expect(queue.map((item) => [item.kind, item.sessionId])).toEqual([
      ['permission', 's-perm'],
      ['question', 's-q'],
      ['turn_error', 's-err'],
      ['pr_decision', 's-pr'],
    ]);
    expect(summarizeAttentionKinds(queue)).toEqual({
      permission: 1,
      question: 1,
      turn_error: 1,
      pr_decision: 1,
      total: 4,
    });
    expect(sanitizeTriageText('\u001b[31mRate limit\u001b[0m')).toBe(
      'Rate limit',
    );
    expect(sanitizeTriageText('warn\u0007bell')).toBe('warn\\u0007bell');
  });

  it('resolves primary approve, allow_always, and deny options cleanly', () => {
    const resolved = resolvePermissionActionOptions([
      { optionId: 'allow_always', label: 'Always', kind: 'allow_always' },
      { optionId: 'allow_once', label: 'Allow once', kind: 'allow_once' },
      { optionId: 'reject_once', label: 'Reject', kind: 'reject_once' },
    ]);
    expect(resolved.approve?.optionId).toBe('allow_once');
    expect(resolved.allowAlways?.optionId).toBe('allow_always');
    expect(resolved.deny?.optionId).toBe('reject_once');
  });
});

describe('triage-model worktree closeout safety evaluation', () => {
  const baseWorktree = {
    path: '/repo/.qwen/worktrees/feat-a',
    branch: 'feat/a',
  };
  const listedEntry: DaemonGitWorktree = {
    path: '/repo/.qwen/worktrees/feat-a',
    branch: 'feat/a',
    detached: false,
    bare: false,
    isMain: false,
    isWorkspace: false,
  };

  it('marks clean non-protected unlocked worktree as removable_clean', () => {
    const result = evaluateWorktreeCloseoutSafety(baseWorktree, [listedEntry], {
      available: true,
      staged: 0,
      unstaged: 0,
      untracked: 0,
      conflicted: 0,
    });
    expect(result).toEqual({
      state: 'removable_clean',
      path: '/repo/.qwen/worktrees/feat-a',
      branch: 'feat/a',
    });
  });

  it('strictly skips dirty, locked, protected, unknown-status, and already-removed worktrees', () => {
    expect(
      evaluateWorktreeCloseoutSafety(baseWorktree, [listedEntry], {
        available: true,
        staged: 1,
        unstaged: 2,
        untracked: 1,
        conflicted: 0,
      }),
    ).toEqual({
      state: 'skipped_dirty',
      path: '/repo/.qwen/worktrees/feat-a',
      dirtyCount: 4,
    });

    expect(
      evaluateWorktreeCloseoutSafety(
        baseWorktree,
        [{ ...listedEntry, locked: 'in use' }],
        {
          available: true,
          staged: 0,
          unstaged: 0,
          untracked: 0,
          conflicted: 0,
        },
      ),
    ).toEqual({
      state: 'skipped_locked',
      path: '/repo/.qwen/worktrees/feat-a',
    });

    expect(
      evaluateWorktreeCloseoutSafety(
        baseWorktree,
        [{ ...listedEntry, isMain: true }],
        {
          available: true,
          staged: 0,
          unstaged: 0,
          untracked: 0,
          conflicted: 0,
        },
      ),
    ).toEqual({
      state: 'skipped_protected',
      path: '/repo/.qwen/worktrees/feat-a',
    });

    expect(
      evaluateWorktreeCloseoutSafety(baseWorktree, [listedEntry], {
        available: false,
      }),
    ).toEqual({
      state: 'skipped_status_unknown',
      path: '/repo/.qwen/worktrees/feat-a',
    });

    expect(evaluateWorktreeCloseoutSafety(baseWorktree, [], undefined)).toEqual(
      {
        state: 'already_removed',
        path: '/repo/.qwen/worktrees/feat-a',
      },
    );

    expect(
      evaluateWorktreeCloseoutSafety(
        { ...baseWorktree, worktreeRemoved: { archiveKey: 'k1' } },
        [listedEntry],
        {
          available: true,
          staged: 0,
          unstaged: 0,
          untracked: 0,
          conflicted: 0,
        },
      ),
    ).toEqual({ state: 'no_worktree' });
  });
});
