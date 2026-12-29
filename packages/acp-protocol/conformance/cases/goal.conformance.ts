/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import {
  CHILD_NOTIFICATIONS,
  SERVE_CONTROL_EXT_METHODS,
} from '../../src/child/methods.js';
import type {
  GoalControlRequest,
  GoalRecord,
  GoalSnapshotV2,
} from '../../src/child/families/goal.js';
import { conformance } from '../conformance.js';
import type { Daemon } from '../daemon.js';
import { hang, type FakeModel } from '../fake-model.js';

const { sessionGoalClear, sessionGoalControl, sessionGoalGet } =
  SERVE_CONTROL_EXT_METHODS;

const INVALID_PARAMS = { code: -32602 };
const NO_GOAL = { v: 2, goal: null, activity: 'idle' };

/**
 * An objective that the model never finishes a turn for, so that only the case
 * changes the Goal.
 */
const objectiveOf = (model: FakeModel) =>
  `Wait ${model.scriptQuoted(...Array.from({ length: 9 }, () => hang()))}`;

const control = async (
  daemon: Daemon,
  sessionId: string,
  request: GoalControlRequest,
): Promise<GoalSnapshotV2> =>
  (await daemon.request(sessionGoalControl, { sessionId, request }))[
    'snapshot'
  ] as GoalSnapshotV2;

const expected = (goal: GoalRecord) => ({
  expectedGoalId: goal.goalId,
  expectedRevision: goal.revision,
});

conformance.daemonToChildRequest(sessionGoalGet, async ({ daemon, model }) => {
  const sessionId = await daemon.newSession();
  const get = () => daemon.request(sessionGoalGet, { sessionId });
  expect(await get()).toEqual({ snapshot: NO_GOAL, active: null });

  const objective = objectiveOf(model);
  const { goal } = await control(daemon, sessionId, {
    action: 'create',
    objective,
  });
  expect(await get()).toMatchObject({
    snapshot: {
      v: 2,
      goal: {
        goalId: goal!.goalId,
        revision: goal!.revision,
        objective,
        status: 'active',
      },
      activity: expect.stringMatching(/^(idle|running)$/),
    },
    active: {
      condition: objective,
      iterations: 0,
      setAt: goal!.createdAt,
    },
  });

  // A Goal that waits for the user is not an active one.
  await control(daemon, sessionId, { action: 'pause', ...expected(goal!) });
  expect(await get()).toMatchObject({
    snapshot: { goal: { goalId: goal!.goalId, status: 'paused' } },
    active: null,
  });
  await daemon.cancel(sessionId);
  await expect(daemon.request(sessionGoalGet, {})).rejects.toMatchObject(
    INVALID_PARAMS,
  );
});

conformance.daemonToChildRequest(
  sessionGoalControl,
  async ({ daemon, model }) => {
    const sessionId = await daemon.newSession();
    const change = (request: GoalControlRequest) =>
      control(daemon, sessionId, request);
    const objective = objectiveOf(model);

    const created = await change({ action: 'create', objective });
    expect(created).toMatchObject({
      v: 2,
      goal: {
        goalId: expect.stringMatching(/./),
        revision: expect.any(Number),
        objective,
        status: 'active',
        turnCount: 0,
        tokensUsed: 0,
        activeTimeMs: expect.any(Number),
        createdAt: expect.any(Number),
        updatedAt: expect.any(Number),
        evidenceCursor: expect.toSatisfy(
          ({ recordId }) => recordId === null || typeof recordId === 'string',
        ),
      },
    });
    const goal = created.goal!;
    const reason = 'Lunch';
    expect(
      await change({ action: 'pause', ...expected(goal), reason }),
    ).toMatchObject({
      goal: { ...expectedRecord(goal), status: 'paused', lastReason: reason },
    });
    const resumed = await change({ action: 'resume', ...expected(goal) });
    expect(resumed).toMatchObject({
      goal: { ...expectedRecord(goal), status: 'active' },
    });
    expect(resumed.goal).not.toHaveProperty('lastReason');

    // Each refusal says what the Goal is now.
    const current = { goal: { ...expectedRecord(goal), status: 'active' } };
    for (const [errorKind, request] of [
      ['goal_conflict', { action: 'create', objective }],
      [
        'goal_conflict',
        { action: 'pause', ...expected(goal), expectedGoalId: randomUUID() },
      ],
      [
        'goal_conflict',
        {
          action: 'clear',
          ...expected(goal),
          expectedRevision: goal.revision + 1,
        },
      ],
      ['goal_invalid_transition', { action: 'resume', ...expected(goal) }],
    ] as const) {
      await expect(change(request), request.action).rejects.toMatchObject({
        code: -32009,
        data: { errorKind, current },
      });
    }

    // A changed objective is another revision or another Goal.
    const edited = await change({
      action: 'edit',
      ...expected(goal),
      objective: `${objective} longer`,
    });
    expect(edited.goal).toMatchObject({ objective: `${objective} longer` });
    expect(expected(edited.goal!)).not.toEqual(expected(goal));
    const replaced = await change({
      action: 'replace',
      ...expected(edited.goal!),
      objective,
    });
    expect(replaced.goal).toMatchObject({ objective, status: 'active' });
    expect(replaced.goal!.goalId).not.toBe(edited.goal!.goalId);

    const { goalId, revision } = replaced.goal!;
    expect(
      await change({ action: 'clear', ...expected(replaced.goal!) }),
    ).toMatchObject({
      ...NO_GOAL,
      activity: expect.any(String),
      clearedGoal: { goalId, revision, updatedAt: expect.any(Number) },
    });
    await daemon.cancel(sessionId);

    for (const refused of [
      undefined,
      { action: 'create' },
      { action: 'create', objective, unknown: true },
      { action: 'pause', expectedGoalId: goalId },
      { action: 'pause', ...expected(goal), reason: 'x'.repeat(501) },
      { action: 'unknown', ...expected(goal) },
    ]) {
      await expect(
        daemon.request(sessionGoalControl, { sessionId, request: refused }),
        JSON.stringify(refused),
      ).rejects.toMatchObject(INVALID_PARAMS);
    }
  },
);

const expectedRecord = ({ goalId, revision, objective }: GoalRecord) => ({
  goalId,
  revision,
  objective,
});

conformance.daemonToChildRequest(
  sessionGoalClear,
  async ({ daemon, model }) => {
    const sessionId = await daemon.newSession();
    const clear = () => daemon.request(sessionGoalClear, { sessionId });
    expect(await clear()).toEqual({ cleared: false, snapshot: NO_GOAL });

    const objective = objectiveOf(model);
    const { goal } = await control(daemon, sessionId, {
      action: 'create',
      objective,
    });
    expect(await clear()).toMatchObject({
      cleared: true,
      condition: objective,
      snapshot: {
        goal: null,
        clearedGoal: { goalId: goal!.goalId, revision: goal!.revision },
      },
    });
    expect(await clear()).toMatchObject({ cleared: false });
    await daemon.cancel(sessionId);
    await expect(daemon.request(sessionGoalClear, {})).rejects.toMatchObject(
      INVALID_PARAMS,
    );
  },
);

conformance.childToDaemonNotification(
  CHILD_NOTIFICATIONS.goalChanged,
  async ({ daemon, model }) => {
    const sessionId = await daemon.newSession();
    // A child without this request has no Goal that could change.
    const request = { action: 'create', objective: objectiveOf(model) };
    await daemon
      .request(sessionGoalControl, { sessionId, request })
      .catch(() => {});
    expect(
      await daemon.nextNotification(
        CHILD_NOTIFICATIONS.goalChanged,
        (params) => params['sessionId'] === sessionId,
      ),
    ).toEqual({ v: 1, sessionId });
    await daemon.cancel(sessionId);
  },
);
