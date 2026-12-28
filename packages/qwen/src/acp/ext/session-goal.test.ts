/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import { describe, expect, it, vi } from 'vitest';
import {
  createSessionGoalController,
  type HarnessGoalSnapshot,
  type SessionGoalHost,
} from './session-goal.js';

function createFakeGoalHost(options?: {
  trusted?: boolean;
  turnRunning?: boolean;
  initialGoal?: HarnessGoalSnapshot | null;
}) {
  let goal: HarnessGoalSnapshot | null = options?.initialGoal ?? null;
  let idSeq = 1;
  let clock = 1_700_000_000_000;
  const setGoalMaxTurns = vi.fn(
    async (_sid: string, maxTurns: number | null) => ({
      goalMaxTurns: maxTurns ?? 200,
    }),
  );

  const host: SessionGoalHost = {
    isLive: (sid) => sid === 'sess-1',
    isTurnRunning: () => options?.turnRunning ?? false,
    isTrusted: () => options?.trusted ?? true,
    now: () => ++clock,
    getGoal: vi.fn(async () => ({ goal: goal ? { ...goal } : null })),
    setGoal: vi.fn(async (_sid, params) => {
      const now = ++clock;
      if (!goal || (params.objective && params.objective !== goal.objective)) {
        goal = {
          id: `goal-${idSeq++}`,
          objective: params.objective ?? goal?.objective ?? '',
          status: params.status ?? 'active',
          turns_used: 0,
          time_used_seconds: 0,
          created_at: now,
          updated_at: now,
        };
      } else {
        goal = {
          ...goal,
          ...(params.status ? { status: params.status } : {}),
          updated_at: now,
        };
      }
      return { goal: { ...goal } };
    }),
    resumeGoal: vi.fn(async () => {
      if (!goal) throw new Error('No goal to resume');
      goal = { ...goal, status: 'active', updated_at: ++clock };
      return { goal: { ...goal } };
    }),
    clearGoal: vi.fn(async () => {
      const had = goal !== null;
      goal = null;
      return { cleared: had };
    }),
    setGoalMaxTurns,
  };

  const controller = createSessionGoalController(host);
  const handlers = new Map(controller.handlers());

  return {
    host,
    controller,
    setGoalMaxTurns,
    setRawGoal: (next: HarnessGoalSnapshot | null) => {
      goal = next;
    },
    get: handlers.get(SERVE_CONTROL_EXT_METHODS.sessionGoalGet)!,
    clear: handlers.get(SERVE_CONTROL_EXT_METHODS.sessionGoalClear)!,
    control: handlers.get(SERVE_CONTROL_EXT_METHODS.sessionGoalControl)!,
  };
}

describe('session-goal ext handlers', () => {
  it('returns empty GoalSnapshotV2 and active:null when no goal exists', async () => {
    const h = createFakeGoalHost();
    const res = await h.get({ sessionId: 'sess-1' });
    expect(res).toEqual({
      snapshot: { v: 2, goal: null, activity: 'idle' },
      active: null,
    });
  });

  it('projects an active goal to GoalSnapshotV2 with active compatibility field', async () => {
    const h = createFakeGoalHost({
      turnRunning: true,
      initialGoal: {
        id: 'g-1',
        objective: 'Ship W3-A',
        status: 'active',
        max_turns: 25,
        turns_used: 3,
        time_used_seconds: 12.5,
        created_at: 1000,
        updated_at: 2000,
      },
    });

    const res = await h.get({ sessionId: 'sess-1' });
    expect(res).toEqual({
      snapshot: {
        v: 2,
        activity: 'running',
        goal: {
          goalId: 'g-1',
          revision: 1,
          objective: 'Ship W3-A',
          status: 'active',
          evidenceCursor: { recordId: null },
          turnCount: 3,
          activeTimeMs: 12_500,
          tokensUsed: 0,
          turnBudget: 25,
          createdAt: 1000,
          updatedAt: 2000,
        },
      },
      active: {
        condition: 'Ship W3-A',
        iterations: 3,
        setAt: 1000,
      },
    });
  });

  it('maps budget_limited to usage_limited with limitKind=token_budget', async () => {
    const h = createFakeGoalHost({
      initialGoal: {
        id: 'g-1',
        objective: 'Run tests',
        status: 'budget_limited',
        turns_used: 1,
        time_used_seconds: 5,
        created_at: 1000,
        updated_at: 2000,
      },
    });

    const res = (await h.get({ sessionId: 'sess-1' })) as {
      snapshot: { goal: { status: string; limitKind?: string } };
      active: unknown;
    };
    expect(res.snapshot.goal.status).toBe('usage_limited');
    expect(res.snapshot.goal.limitKind).toBe('token_budget');
    expect(res.active).toBeNull();
  });

  it('supports full lifecycle: create -> pause -> edit -> resume -> replace -> clear', async () => {
    const h = createFakeGoalHost();

    // create
    const created = (await h.control({
      sessionId: 'sess-1',
      request: { action: 'create', objective: 'Pass all tests', maxTurns: 15 },
    })) as {
      snapshot: { goal: { goalId: string; revision: number; status: string } };
    };
    expect(h.setGoalMaxTurns).toHaveBeenCalledWith('sess-1', 15);
    expect(created.snapshot.goal.revision).toBe(1);
    expect(created.snapshot.goal.status).toBe('active');

    // pause with reason
    const paused = (await h.control({
      sessionId: 'sess-1',
      request: {
        action: 'pause',
        expectedGoalId: created.snapshot.goal.goalId,
        expectedRevision: 1,
        reason: 'Taking a break',
      },
    })) as {
      snapshot: {
        goal: {
          goalId: string;
          revision: number;
          status: string;
          lastReason?: string;
        };
      };
    };
    expect(paused.snapshot.goal.status).toBe('paused');
    expect(paused.snapshot.goal.revision).toBe(1);
    expect(paused.snapshot.goal.lastReason).toBe('Taking a break');

    // edit (degraded to replace, preserves paused status)
    const edited = (await h.control({
      sessionId: 'sess-1',
      request: {
        action: 'edit',
        objective: 'Pass unit and e2e tests',
        expectedGoalId: paused.snapshot.goal.goalId,
        expectedRevision: 1,
      },
    })) as {
      snapshot: {
        goal: {
          goalId: string;
          revision: number;
          status: string;
          objective: string;
        };
      };
    };
    expect(edited.snapshot.goal.objective).toBe('Pass unit and e2e tests');
    expect(edited.snapshot.goal.status).toBe('paused');

    // resume (preserves revision per canonical GoalReducer)
    const resumed = (await h.control({
      sessionId: 'sess-1',
      request: {
        action: 'resume',
        expectedGoalId: edited.snapshot.goal.goalId,
        expectedRevision: edited.snapshot.goal.revision,
      },
    })) as {
      snapshot: {
        goal: { goalId: string; revision: number; status: string };
      };
    };
    expect(resumed.snapshot.goal.status).toBe('active');
    expect(resumed.snapshot.goal.revision).toBe(edited.snapshot.goal.revision);

    // replace
    const replaced = (await h.control({
      sessionId: 'sess-1',
      request: {
        action: 'replace',
        objective: 'New objective',
        expectedGoalId: resumed.snapshot.goal.goalId,
        expectedRevision: resumed.snapshot.goal.revision,
      },
    })) as {
      snapshot: {
        goal: { goalId: string; revision: number; objective: string };
      };
    };
    expect(replaced.snapshot.goal.objective).toBe('New objective');
    expect(replaced.snapshot.goal.goalId).not.toBe(
      resumed.snapshot.goal.goalId,
    );

    // clear via goal/control
    const cleared = (await h.control({
      sessionId: 'sess-1',
      request: {
        action: 'clear',
        expectedGoalId: replaced.snapshot.goal.goalId,
        expectedRevision: replaced.snapshot.goal.revision,
      },
    })) as {
      snapshot: {
        goal: null;
        clearedGoal?: { goalId: string; revision: number };
      };
    };
    expect(cleared.snapshot.goal).toBeNull();
    expect(cleared.snapshot.clearedGoal?.goalId).toBe(
      replaced.snapshot.goal.goalId,
    );
  });

  it('captures before/after in goal/clear and returns condition + clearedGoal snapshot', async () => {
    const h = createFakeGoalHost({
      initialGoal: {
        id: 'g-clear',
        objective: 'Clean up',
        status: 'active',
        turns_used: 2,
        time_used_seconds: 10,
        created_at: 1000,
        updated_at: 2000,
      },
    });

    const res = (await h.clear({ sessionId: 'sess-1' })) as {
      cleared: boolean;
      condition?: string;
      snapshot: {
        goal: null;
        clearedGoal?: { goalId: string; revision: number };
      };
    };
    expect(res.cleared).toBe(true);
    expect(res.condition).toBe('Clean up');
    expect(res.snapshot.goal).toBeNull();
    expect(res.snapshot.clearedGoal).toMatchObject({
      goalId: 'g-clear',
      revision: 1,
    });

    const second = (await h.clear({ sessionId: 'sess-1' })) as {
      cleared: boolean;
      condition?: string;
    };
    expect(second.cleared).toBe(false);
    expect(second.condition).toBeUndefined();
  });

  it('enforces workspace trust gate on create/replace/edit/resume but allows pause/clear', async () => {
    const h = createFakeGoalHost({
      trusted: false,
      initialGoal: {
        id: 'g-1',
        objective: 'Existing',
        status: 'active',
        turns_used: 0,
        time_used_seconds: 0,
        created_at: 1000,
        updated_at: 1000,
      },
    });

    for (const request of [
      { action: 'create', objective: 'New' },
      {
        action: 'replace',
        objective: 'New',
        expectedGoalId: 'g-1',
        expectedRevision: 1,
      },
      {
        action: 'edit',
        objective: 'Edited',
        expectedGoalId: 'g-1',
        expectedRevision: 1,
      },
      { action: 'resume', expectedGoalId: 'g-1', expectedRevision: 1 },
    ]) {
      await expect(
        h.control({ sessionId: 'sess-1', request }),
      ).rejects.toMatchObject({
        code: -32003,
        data: { errorKind: 'untrusted_workspace', httpStatus: 403 },
      });
    }

    // pause and clear remain allowed even in untrusted workspace
    await expect(
      h.control({
        sessionId: 'sess-1',
        request: {
          action: 'pause',
          expectedGoalId: 'g-1',
          expectedRevision: 1,
        },
      }),
    ).resolves.toMatchObject({
      snapshot: { goal: { status: 'paused' } },
    });
  });

  it('rejects stale revision with goal_conflict and invalid state transitions with goal_invalid_transition', async () => {
    const h = createFakeGoalHost({
      initialGoal: {
        id: 'g-1',
        objective: 'Work',
        status: 'active',
        turns_used: 0,
        time_used_seconds: 0,
        created_at: 1000,
        updated_at: 1000,
      },
    });

    // create when a goal already exists -> goal_conflict
    await expect(
      h.control({
        sessionId: 'sess-1',
        request: { action: 'create', objective: 'Another' },
      }),
    ).rejects.toMatchObject({
      code: -32009,
      data: { errorKind: 'goal_conflict' },
    });

    // wrong revision -> goal_conflict with current snapshot
    await expect(
      h.control({
        sessionId: 'sess-1',
        request: {
          action: 'pause',
          expectedGoalId: 'g-1',
          expectedRevision: 99,
        },
      }),
    ).rejects.toMatchObject({
      code: -32009,
      data: {
        errorKind: 'goal_conflict',
        current: { v: 2, goal: { goalId: 'g-1', revision: 1 } },
      },
    });

    // resume an already active goal -> goal_invalid_transition
    await expect(
      h.control({
        sessionId: 'sess-1',
        request: {
          action: 'resume',
          expectedGoalId: 'g-1',
          expectedRevision: 1,
        },
      }),
    ).rejects.toMatchObject({
      code: -32009,
      data: { errorKind: 'goal_invalid_transition' },
    });
  });

  it('preserves revision on status/turn goalChanged notices and records clearedGoal on goalCleared', async () => {
    const h = createFakeGoalHost({
      initialGoal: {
        id: 'g-1',
        objective: 'Loop',
        status: 'active',
        turns_used: 0,
        time_used_seconds: 0,
        created_at: 1000,
        updated_at: 1000,
      },
    });
    await h.get({ sessionId: 'sess-1' });

    const updatedGoal: HarnessGoalSnapshot = {
      id: 'g-1',
      objective: 'Loop',
      status: 'blocked',
      turns_used: 2,
      time_used_seconds: 8,
      created_at: 1000,
      updated_at: 3000,
    };
    h.setRawGoal(updatedGoal);
    expect(
      h.controller.onThreadEvent('sess-1', {
        notice: {
          kind: 'goalChanged',
          goal: updatedGoal,
          reason: 'Need credentials',
        },
      }),
    ).toBe(true);

    const afterUpdate = (await h.get({ sessionId: 'sess-1' })) as {
      snapshot: {
        goal: { revision: number; status: string; lastReason?: string };
      };
    };
    expect(afterUpdate.snapshot.goal.revision).toBe(1);
    expect(afterUpdate.snapshot.goal.status).toBe('blocked');
    expect(afterUpdate.snapshot.goal.lastReason).toBe('Need credentials');

    // Objective edit on same goalId advances revision
    const editedNoticeGoal: HarnessGoalSnapshot = {
      ...updatedGoal,
      objective: 'Loop v2',
      updated_at: 4000,
    };
    h.setRawGoal(editedNoticeGoal);
    h.controller.onThreadEvent('sess-1', {
      notice: { kind: 'goalChanged', goal: editedNoticeGoal },
    });
    const afterObjectiveEdit = (await h.get({ sessionId: 'sess-1' })) as {
      snapshot: { goal: { revision: number; objective: string } };
    };
    expect(afterObjectiveEdit.snapshot.goal.revision).toBe(2);
    expect(afterObjectiveEdit.snapshot.goal.objective).toBe('Loop v2');

    h.setRawGoal(null);
    expect(
      h.controller.onThreadEvent('sess-1', {
        notice: { kind: 'goalCleared', goalId: 'g-1' },
      }),
    ).toBe(true);
    const afterClear = (await h.get({ sessionId: 'sess-1' })) as {
      snapshot: {
        goal: null;
        clearedGoal?: { goalId: string; revision: number };
      };
    };
    expect(afterClear.snapshot.goal).toBeNull();
    expect(afterClear.snapshot.clearedGoal).toMatchObject({
      goalId: 'g-1',
      revision: 2,
    });
  });

  it('does not double-bump revision when goalChanged notice fires synchronously during edit', async () => {
    const h = createFakeGoalHost({
      initialGoal: {
        id: 'g-1',
        objective: 'Initial',
        status: 'active',
        turns_used: 0,
        time_used_seconds: 0,
        created_at: 1000,
        updated_at: 1000,
      },
    });
    const baseSetGoal = h.host.setGoal;
    h.host.setGoal = vi.fn(async (sid, params) => {
      const result = await baseSetGoal(sid, params);
      // Simulate GoalManager synchronously broadcasting GoalUpdated before returning
      h.controller.onThreadEvent(sid, {
        notice: { kind: 'goalChanged', goal: result.goal },
      });
      return result;
    });

    await h.get({ sessionId: 'sess-1' });
    const edited = (await h.control({
      sessionId: 'sess-1',
      request: {
        action: 'edit',
        objective: 'Updated objective',
        expectedGoalId: 'g-1',
        expectedRevision: 1,
      },
    })) as { snapshot: { goal: { goalId: string; revision: number } } };
    // Degraded edit creates a new goalId starting at revision 1 (not 2)
    expect(edited.snapshot.goal.goalId).not.toBe('g-1');
    expect(edited.snapshot.goal.revision).toBe(1);
  });

  it('serializes concurrent create calls so the second sees goal_conflict', async () => {
    const h = createFakeGoalHost();
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const baseSetGoal = h.host.setGoal;
    let firstCall = true;
    h.host.setGoal = vi.fn(async (sid, params) => {
      if (firstCall) {
        firstCall = false;
        await gate;
      }
      return baseSetGoal(sid, params);
    });

    const p1 = h.control({
      sessionId: 'sess-1',
      request: { action: 'create', objective: 'First' },
    });
    const p2 = h.control({
      sessionId: 'sess-1',
      request: { action: 'create', objective: 'Second' },
    });
    await Promise.resolve();
    releaseFirst();

    await expect(p1).resolves.toMatchObject({
      snapshot: { goal: { objective: 'First' } },
    });
    await expect(p2).rejects.toMatchObject({
      code: -32009,
      data: { errorKind: 'goal_conflict' },
    });
  });

  it('wraps setGoalMaxTurns errors as goal_persist_failed and refreshes snapshot after partial replace failure', async () => {
    const h = createFakeGoalHost();
    h.setGoalMaxTurns.mockRejectedValueOnce(new Error('invalid maxTurns'));

    await expect(
      h.control({
        sessionId: 'sess-1',
        request: { action: 'create', objective: 'Work', maxTurns: 10 },
      }),
    ).rejects.toMatchObject({
      code: -32603,
      data: {
        errorKind: 'goal_persist_failed',
        current: { v: 2, goal: null },
      },
    });

    await h.control({
      sessionId: 'sess-1',
      request: { action: 'create', objective: 'Same' },
    });
    const current = (await h.get({ sessionId: 'sess-1' })) as {
      snapshot: { goal: { goalId: string; revision: number } };
    };
    h.host.setGoal = vi.fn(async () => {
      throw new Error('disk full');
    });

    await expect(
      h.control({
        sessionId: 'sess-1',
        request: {
          action: 'replace',
          objective: 'Same',
          expectedGoalId: current.snapshot.goal.goalId,
          expectedRevision: current.snapshot.goal.revision,
        },
      }),
    ).rejects.toMatchObject({
      code: -32603,
      data: {
        errorKind: 'goal_persist_failed',
        current: { v: 2, goal: null },
      },
    });
  });
});
