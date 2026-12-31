/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { GoalStateRecordPayloadV2 } from '../goals/goal-protocol.js';
import type { ChatRecord } from './chatRecordingService.js';
import {
  emptyGoalStateBranch,
  seedGoalStateBranch,
} from './goal-state-rewind.js';

const payload: GoalStateRecordPayloadV2 = {
  v: 2,
  cause: 'create',
  snapshot: {
    v: 2,
    activity: 'idle',
    goal: {
      goalId: 'goal-1',
      revision: 1,
      objective: 'ship it',
      status: 'active',
      evidenceCursor: { recordId: 'state-1' },
      turnCount: 0,
      activeTimeMs: 0,
      tokensUsed: 0,
      createdAt: 1,
      updatedAt: 1,
    },
  },
};

describe('seedGoalStateBranch', () => {
  it('ignores a goal_state payload stored on a non-system record', () => {
    const record = {
      uuid: 'state-1',
      parentUuid: null,
      sessionId: 'session',
      timestamp: '2026-01-01T00:00:00.000Z',
      type: 'user',
      subtype: 'goal_state',
      systemPayload: payload,
    } as ChatRecord;

    const seeded = seedGoalStateBranch(
      emptyGoalStateBranch(),
      [record],
      'session',
    );
    expect(seeded.payload).toBeUndefined();
    expect(seeded.recordUuid).toBeUndefined();
  });
});
