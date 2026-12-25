/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  hasSessionOngoingWork,
  isSessionWorking,
  isSessionWorkingFoldExempt,
  partitionWorkingEntries,
  partitionWorkingSessions,
} from './working-fold';

function session(
  id: string,
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: id,
    workspaceCwd: '/repo/app',
    displayName: `Session ${id}`,
    createdAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
    clientCount: 0,
    hasActivePrompt: false,
    isArchived: false,
    ...overrides,
  };
}

describe('working-fold classification', () => {
  it('recognizes all autonomous ongoing work signals', () => {
    expect(hasSessionOngoingWork(session('idle'))).toBe(false);
    expect(
      hasSessionOngoingWork(session('prompt', { hasActivePrompt: true })),
    ).toBe(true);
    expect(
      hasSessionOngoingWork(
        session('active-state', { activeWorkState: 'active' }),
      ),
    ).toBe(true);
    expect(
      hasSessionOngoingWork(
        session('bg-tasks', { hasRunningBackgroundTasks: true }),
      ),
    ).toBe(true);
    expect(
      hasSessionOngoingWork(session('queued', { pendingPromptCount: 2 })),
    ).toBe(true);
    expect(
      hasSessionOngoingWork(
        session('bg-turn', {
          backgroundTurn: {
            turnId: 'turn-1',
            taskId: 'task-1',
            kind: 'agent',
            startedAt: Date.now(),
          },
        }),
      ),
    ).toBe(true);
    // Auto-retrying prompt with no error still counts as ongoing autonomous work.
    expect(
      isSessionWorking(
        session('retrying', {
          hasActivePrompt: true,
          retryStatus: {
            attempt: 2,
            maxAttempts: 5,
            nextRetryAt: Date.now() + 5_000,
          },
        }),
      ),
    ).toBe(true);
  });

  it('exempts every human-attention and active-UX condition', () => {
    const running = { hasActivePrompt: true };

    expect(
      isSessionWorkingFoldExempt(
        session('perm', { ...running, isWaitingForPermission: true }),
      ),
    ).toBe(true);
    expect(
      isSessionWorkingFoldExempt(
        session('question', { ...running, isWaitingForUserQuestion: true }),
      ),
    ).toBe(true);
    expect(
      isSessionWorkingFoldExempt(
        session('pending-count', { ...running, pendingInteractionCount: 1 }),
      ),
    ).toBe(true);
    expect(
      isSessionWorkingFoldExempt(
        session('pending-list', {
          ...running,
          pendingInteractions: [
            {
              kind: 'approval',
              requestId: 'req-1',
              toolName: 'run_shell_command',
            },
          ],
        }),
      ),
    ).toBe(true);
    expect(
      isSessionWorkingFoldExempt(
        session('turn-error-flag', {
          hasRunningBackgroundTasks: true,
          hasTurnError: true,
        }),
      ),
    ).toBe(true);
    expect(
      isSessionWorkingFoldExempt(
        session('turn-error-text', {
          hasRunningBackgroundTasks: true,
          turnError: 'rate limited',
        }),
      ),
    ).toBe(true);
    expect(
      isSessionWorkingFoldExempt(
        session('continuation', {
          hasRunningBackgroundTasks: true,
          needsContinuation: true,
        }),
      ),
    ).toBe(true);
    expect(
      isSessionWorkingFoldExempt(
        session('pinned-prop', { ...running, isPinned: true }),
      ),
    ).toBe(true);
    expect(
      isSessionWorkingFoldExempt(session('pinned-cb', running), {
        isPinnedSession: (s) => s.sessionId === 'pinned-cb',
      }),
    ).toBe(true);
    expect(
      isSessionWorkingFoldExempt(session('current', running), {
        isCurrentSession: (s) => s.sessionId === 'current',
      }),
    ).toBe(true);
    expect(
      isSessionWorkingFoldExempt(
        session('unread', { hasRunningBackgroundTasks: true }),
        { isSessionUnread: (s) => s.sessionId === 'unread' },
      ),
    ).toBe(true);
    expect(
      isSessionWorkingFoldExempt(session('editing', running), {
        isEditingSession: (s) => s.sessionId === 'editing',
      }),
    ).toBe(true);

    expect(isSessionWorking(session('clean-running', running))).toBe(true);
  });

  it('returns all sessions in active order when disabled', () => {
    const items = [
      session('w1', { hasActivePrompt: true }),
      session('idle-1'),
      session('w2', { hasRunningBackgroundTasks: true }),
    ];
    const result = partitionWorkingSessions(items, { enabled: false });
    expect(result.active.map((s) => s.sessionId)).toEqual([
      'w1',
      'idle-1',
      'w2',
    ]);
    expect(result.working).toEqual([]);
    expect(result.workingRootCount).toBe(0);
  });

  it('keeps relative ordering while partitioning active and working sessions', () => {
    const items = [
      session('a1'),
      session('w1', { hasActivePrompt: true }),
      session('perm', { hasActivePrompt: true, isWaitingForPermission: true }),
      session('w2', { hasRunningBackgroundTasks: true }),
      session('current', { hasActivePrompt: true }),
      session('w3', { activeWorkState: 'active' }),
    ];
    const result = partitionWorkingSessions(items, {
      enabled: true,
      isCurrentSession: (s) => s.sessionId === 'current',
    });
    expect(result.active.map((s) => s.sessionId)).toEqual([
      'a1',
      'perm',
      'current',
    ]);
    expect(result.working.map((s) => s.sessionId)).toEqual(['w1', 'w2', 'w3']);
    expect(result.workingRootCount).toBe(3);
  });

  it('wakes a working session immediately on completion, error, approval, or question', () => {
    const base = session('job', { hasActivePrompt: true });
    expect(
      partitionWorkingSessions([base], { enabled: true }).working,
    ).toHaveLength(1);

    // Completed (no longer running)
    expect(
      partitionWorkingSessions([{ ...base, hasActivePrompt: false }], {
        enabled: true,
      }).active.map((s) => s.sessionId),
    ).toEqual(['job']);

    // Completed unread while a background task still runs
    expect(
      partitionWorkingSessions(
        [
          {
            ...base,
            hasActivePrompt: false,
            hasRunningBackgroundTasks: true,
          },
        ],
        {
          enabled: true,
          isSessionUnread: (s) => s.sessionId === 'job',
        },
      ).active.map((s) => s.sessionId),
    ).toEqual(['job']);

    // Turn error
    expect(
      partitionWorkingSessions(
        [{ ...base, hasActivePrompt: false, hasTurnError: true }],
        { enabled: true },
      ).active.map((s) => s.sessionId),
    ).toEqual(['job']);

    // Permission approval needed
    expect(
      partitionWorkingSessions([{ ...base, isWaitingForPermission: true }], {
        enabled: true,
      }).active.map((s) => s.sessionId),
    ).toEqual(['job']);

    // User question needed
    expect(
      partitionWorkingSessions([{ ...base, isWaitingForUserQuestion: true }], {
        enabled: true,
      }).active.map((s) => s.sessionId),
    ).toEqual(['job']);
  });

  describe('parent-child tree atomicity', () => {
    it('folds an idle parent waiting on running children as one working root', () => {
      const items = [
        session('parent'),
        session('child-1', {
          parentSessionId: 'parent',
          hasActivePrompt: true,
        }),
        session('child-2', { parentSessionId: 'parent' }),
      ];
      const result = partitionWorkingSessions(items, { enabled: true });
      expect(result.active).toEqual([]);
      expect(result.working.map((s) => s.sessionId)).toEqual([
        'parent',
        'child-1',
        'child-2',
      ]);
      expect(result.workingRootCount).toBe(1);
    });

    const exemptChildScenarios: Array<{
      name: string;
      child: DaemonSessionSummary;
      options?: Parameters<typeof partitionWorkingSessions>[1];
    }> = [
      {
        name: 'child waiting for permission',
        child: session('c', {
          parentSessionId: 'p',
          isWaitingForPermission: true,
        }),
      },
      {
        name: 'child waiting for user question',
        child: session('c', {
          parentSessionId: 'p',
          isWaitingForUserQuestion: true,
        }),
      },
      {
        name: 'child with turn error',
        child: session('c', { parentSessionId: 'p', hasTurnError: true }),
      },
      {
        name: 'child unread completion',
        child: session('c', { parentSessionId: 'p' }),
        options: { isSessionUnread: (s) => s.sessionId === 'c' },
      },
      {
        name: 'child currently selected',
        child: session('c', { parentSessionId: 'p', hasActivePrompt: true }),
        options: { isCurrentSession: (s) => s.sessionId === 'c' },
      },
      {
        name: 'child pinned',
        child: session('c', { parentSessionId: 'p', isPinned: true }),
      },
      {
        name: 'child being renamed',
        child: session('c', { parentSessionId: 'p' }),
        options: { isEditingSession: (s) => s.sessionId === 'c' },
      },
    ];

    it.each(exemptChildScenarios)(
      'keeps the entire family in active when $name',
      (scenario) => {
        const result = partitionWorkingSessions(
          [
            session('p', { hasActivePrompt: true }),
            scenario.child,
            session('sibling', { parentSessionId: 'p', hasActivePrompt: true }),
          ],
          { enabled: true, ...scenario.options },
        );
        expect(result.active.map((s) => s.sessionId)).toEqual([
          'p',
          'c',
          'sibling',
        ]);
        expect(result.working).toEqual([]);
        expect(result.workingRootCount).toBe(0);
      },
    );

    it('treats orphan children whose parent is absent as standalone units', () => {
      const items = [
        session('orphan-running', {
          parentSessionId: 'missing-parent',
          hasActivePrompt: true,
        }),
        session('orphan-idle', { parentSessionId: 'missing-parent' }),
      ];
      const result = partitionWorkingSessions(items, { enabled: true });
      expect(result.active.map((s) => s.sessionId)).toEqual(['orphan-idle']);
      expect(result.working.map((s) => s.sessionId)).toEqual([
        'orphan-running',
      ]);
      expect(result.workingRootCount).toBe(1);
    });

    it('scopes parent-child matching by workspaceCwd so cross-workspace ids never collide', () => {
      const items = [
        session('shared', {
          workspaceCwd: '/repo/a',
          hasActivePrompt: true,
        }),
        session('shared', {
          workspaceCwd: '/repo/b',
          hasActivePrompt: true,
        }),
        session('child-in-b', {
          workspaceCwd: '/repo/b',
          parentSessionId: 'shared',
          isWaitingForPermission: true,
        }),
      ];
      const result = partitionWorkingSessions(items, { enabled: true });
      expect(
        result.working.map((s) => `${s.workspaceCwd}:${s.sessionId}`),
      ).toEqual(['/repo/a:shared']);
      expect(
        result.active.map((s) => `${s.workspaceCwd}:${s.sessionId}`),
      ).toEqual(['/repo/b:shared', '/repo/b:child-in-b']);
      expect(result.workingRootCount).toBe(1);
    });

    it('incorporates out-of-list family children via getExtraFamilyMembers for flat views', () => {
      const entries = [
        { session: session('waiting-on-child') },
        { session: session('child-needs-approval', { hasActivePrompt: true }) },
      ];
      const childrenByParent = new Map<string, DaemonSessionSummary[]>([
        [
          'waiting-on-child',
          [
            session('hidden-running-child', {
              parentSessionId: 'waiting-on-child',
              hasActivePrompt: true,
            }),
          ],
        ],
        [
          'child-needs-approval',
          [
            session('hidden-approval-child', {
              parentSessionId: 'child-needs-approval',
              isWaitingForPermission: true,
            }),
          ],
        ],
      ]);

      const result = partitionWorkingEntries(entries, (e) => e.session, {
        enabled: true,
        getExtraFamilyMembers: (e) => childrenByParent.get(e.session.sessionId),
      });
      expect(result.working.map((e) => e.session.sessionId)).toEqual([
        'waiting-on-child',
      ]);
      expect(result.active.map((e) => e.session.sessionId)).toEqual([
        'child-needs-approval',
      ]);
      expect(result.workingRootCount).toBe(1);
    });
  });
});
