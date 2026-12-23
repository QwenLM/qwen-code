/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Config } from '../../config/config.js';
import {
  GOAL_STAGES_LIST_PREFIX,
  acknowledgeGoalStagePendingAction,
  extractGoalStageMetadata,
  getGoalStagesListName,
  readGoalStages,
  resolveTaskScope,
  toGoalStageItem,
} from './goal-stages.js';
import { runWithTeammateIdentity } from './identity.js';
import { createTask, updateTask } from './tasks.js';
import type { SwarmTask } from './types.js';

vi.mock('../../config/storage.js', () => {
  let mockDir = '/tmp/test';
  return {
    Storage: {
      getGlobalQwenDir: () => mockDir,
    },
    __setMockGlobalDir: (d: string) => {
      mockDir = d;
    },
  };
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const { __setMockGlobalDir } = (await import('../../config/storage.js')) as any;

let tmpDir: string;

function makeConfig(overrides: {
  teamName?: string | null;
  goalStagesEnabled?: boolean;
  sessionId?: string;
}): Config {
  return {
    getTeamContext: () =>
      overrides.teamName ? { teamName: overrides.teamName } : null,
    isGoalStagesEnabled: () => overrides.goalStagesEnabled ?? false,
    getSessionId: () => overrides.sessionId ?? '',
  } as unknown as Config;
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'goal-stages-test-'));
  __setMockGlobalDir(tmpDir);
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('goal-stages helpers', () => {
  it('builds sanitized goal-stages list names and rejects empty session IDs', () => {
    expect(GOAL_STAGES_LIST_PREFIX).toBe('goal-');
    expect(getGoalStagesListName('Session_ABC/123')).toBe(
      'goal-session-abc-123',
    );
    expect(() => getGoalStagesListName('')).toThrow();
    expect(() => getGoalStagesListName('   ')).toThrow();
    expect(() => getGoalStagesListName('///')).toThrow();
  });

  it('extracts trimmed non-empty metadata fields safely', () => {
    expect(extractGoalStageMetadata(undefined)).toEqual({});
    expect(
      extractGoalStageMetadata({
        summary: '  Finished API schema  ',
        artifactIds: [' art-1 ', '', '   ', 42, null, 'art-2'],
        pendingAction: '  Confirm rollout window  ',
        extra: true,
      }),
    ).toEqual({
      summary: 'Finished API schema',
      artifactIds: ['art-1', 'art-2'],
      pendingAction: 'Confirm rollout window',
    });

    expect(
      extractGoalStageMetadata({
        summary: '   ',
        artifactIds: ['', '  ', 123],
        pendingAction: 99,
      }),
    ).toEqual({});
  });

  it('projects a SwarmTask into a GoalStageItem cleanly', () => {
    const task: SwarmTask = {
      id: '1',
      subject: 'Design schema',
      description: 'Draft the API schema.',
      activeForm: 'Designing schema',
      status: 'completed',
      blocks: ['2'],
      blockedBy: [],
      metadata: {
        summary: 'Schema finalized',
        artifactIds: ['art-schema'],
      },
    };
    expect(toGoalStageItem(task)).toEqual({
      id: '1',
      subject: 'Design schema',
      description: 'Draft the API schema.',
      activeForm: 'Designing schema',
      status: 'completed',
      blocks: ['2'],
      blockedBy: [],
      metadata: {
        summary: 'Schema finalized',
        artifactIds: ['art-schema'],
      },
      summary: 'Schema finalized',
      artifactIds: ['art-schema'],
    });
  });

  it('reads persisted stages from disk and handles missing or invalid sessions', async () => {
    await expect(readGoalStages('')).resolves.toEqual([]);
    await expect(readGoalStages('!!!')).resolves.toEqual([]);
    await expect(readGoalStages('missing-session')).resolves.toEqual([]);

    const listName = getGoalStagesListName('sess_42');
    const first = await createTask(listName, {
      subject: 'Collect baseline',
      description: 'Gather metrics',
      metadata: {
        summary: 'Baseline captured',
        artifactIds: ['art-1'],
      },
    });
    const second = await createTask(listName, {
      subject: 'Deploy change',
      description: 'Roll out after approval',
      metadata: {
        pendingAction: 'Approve production deploy',
      },
    });
    await updateTask(listName, first.id, { status: 'completed' });
    await updateTask(listName, second.id, { addBlockedBy: [first.id] });

    const stages = await readGoalStages('sess_42');
    expect(stages).toHaveLength(2);
    expect(stages[0]).toMatchObject({
      id: first.id,
      subject: 'Collect baseline',
      status: 'completed',
      summary: 'Baseline captured',
      artifactIds: ['art-1'],
    });
    expect(stages[1]).toMatchObject({
      id: second.id,
      subject: 'Deploy change',
      status: 'pending',
      blockedBy: [first.id],
      pendingAction: 'Approve production deploy',
    });
  });

  it('synthesizes bidirectional blocks/blockedBy edges when only one side is persisted', async () => {
    const listName = getGoalStagesListName('sess_dag');
    const stage1 = await createTask(listName, {
      subject: 'Stage 1',
      description: 'First stage',
    });
    const stage2 = await createTask(listName, {
      subject: 'Stage 2',
      description: 'Second stage',
    });
    const stage3 = await createTask(listName, {
      subject: 'Stage 3',
      description: 'Third stage',
    });

    // One-sided `blocks` on stage1 -> stage2 (as left on disk after stage1
    // completes and unblockDependents clears stage2.blockedBy), plus one-sided
    // `blockedBy` on stage3 -> stage2.
    await updateTask(listName, stage1.id, {
      addBlocks: [stage2.id],
      status: 'completed',
    });
    await updateTask(listName, stage3.id, {
      addBlockedBy: [stage2.id, stage2.id],
    });

    const stages = await readGoalStages('sess_dag');
    expect(
      stages.map((s) => ({
        id: s.id,
        blocks: s.blocks,
        blockedBy: s.blockedBy,
      })),
    ).toEqual([
      { id: stage1.id, blocks: [stage2.id], blockedBy: [] },
      { id: stage2.id, blocks: [stage3.id], blockedBy: [stage1.id] },
      { id: stage3.id, blocks: [], blockedBy: [stage2.id] },
    ]);
  });

  it('resolves team scope ahead of goal-stages and enforces opt-in and teammate guards', () => {
    expect(
      resolveTaskScope(
        makeConfig({
          teamName: 'alpha',
          goalStagesEnabled: true,
          sessionId: 'sess-1',
        }),
      ),
    ).toEqual({ listName: 'alpha', kind: 'team' });

    expect(
      resolveTaskScope(
        makeConfig({
          teamName: null,
          goalStagesEnabled: true,
          sessionId: 'Session_1',
        }),
      ),
    ).toEqual({ listName: 'goal-session-1', kind: 'goal-stages' });

    expect(
      resolveTaskScope(
        makeConfig({
          teamName: null,
          goalStagesEnabled: false,
          sessionId: 'Session_1',
        }),
      ),
    ).toBeUndefined();

    expect(
      resolveTaskScope(
        makeConfig({
          teamName: null,
          goalStagesEnabled: true,
          sessionId: '///',
        }),
      ),
    ).toBeUndefined();

    const teammateResult = runWithTeammateIdentity(
      {
        agentId: 'worker@alpha',
        agentName: 'worker',
        teamName: 'alpha',
        isTeamLead: false,
      },
      () =>
        resolveTaskScope(
          makeConfig({
            teamName: null,
            goalStagesEnabled: true,
            sessionId: 'Session_1',
          }),
        ),
    );
    expect(teammateResult).toEqual({ listName: 'alpha', kind: 'team' });

    const teammateNoTeamResult = runWithTeammateIdentity(
      {
        agentId: 'worker@',
        agentName: 'worker',
        teamName: '',
        isTeamLead: false,
      },
      () =>
        resolveTaskScope(
          makeConfig({
            teamName: null,
            goalStagesEnabled: true,
            sessionId: 'Session_1',
          }),
        ),
    );
    expect(teammateNoTeamResult).toBeUndefined();
  });

  describe('acknowledgeGoalStagePendingAction', () => {
    it('returns empty array for empty or missing sessions', async () => {
      await expect(acknowledgeGoalStagePendingAction('')).resolves.toEqual([]);
      await expect(acknowledgeGoalStagePendingAction('///')).resolves.toEqual(
        [],
      );
      await expect(
        acknowledgeGoalStagePendingAction('missing-session'),
      ).resolves.toEqual([]);
    });

    it('clears pendingAction on a single stageId while preserving other stages and metadata', async () => {
      const listName = getGoalStagesListName('sess_ack_single');
      const s1 = await createTask(listName, {
        subject: 'Stage 1',
        description: 'Review plan',
        metadata: {
          summary: 'Plan ready',
          artifactIds: ['art-plan'],
          pendingAction: 'Approve plan.md',
        },
      });
      const s2 = await createTask(listName, {
        subject: 'Stage 2',
        description: 'Deploy',
        metadata: {
          pendingAction: 'Approve deploy',
        },
      });

      const stages = await acknowledgeGoalStagePendingAction(
        'sess_ack_single',
        { stageId: s1.id },
      );

      expect(stages.find((s) => s.id === s1.id)).toMatchObject({
        id: s1.id,
        summary: 'Plan ready',
        artifactIds: ['art-plan'],
      });
      expect(stages.find((s) => s.id === s1.id)?.pendingAction).toBeUndefined();
      expect(stages.find((s) => s.id === s2.id)?.pendingAction).toBe(
        'Approve deploy',
      );
    });

    it('clears all matching pendingAction entries when stageId is omitted', async () => {
      const listName = getGoalStagesListName('sess_ack_all');
      await createTask(listName, {
        subject: 'Stage 1',
        description: 'One',
        metadata: { pendingAction: 'Confirm A' },
      });
      await createTask(listName, {
        subject: 'Stage 2',
        description: 'Two',
        metadata: { pendingAction: 'Confirm B' },
      });

      const stages = await acknowledgeGoalStagePendingAction('sess_ack_all');
      expect(stages).toHaveLength(2);
      expect(stages.every((s) => s.pendingAction === undefined)).toBe(true);
    });

    it('preserves a newer pendingAction when expectedPendingAction does not match', async () => {
      const listName = getGoalStagesListName('sess_ack_guard');
      const s1 = await createTask(listName, {
        subject: 'Stage 1',
        description: 'Review updated plan',
        metadata: { pendingAction: 'Approve plan v2' },
      });

      const afterMismatch = await acknowledgeGoalStagePendingAction(
        'sess_ack_guard',
        {
          stageId: s1.id,
          expectedPendingAction: 'Approve plan v1',
        },
      );
      expect(afterMismatch[0]?.pendingAction).toBe('Approve plan v2');

      const afterMatch = await acknowledgeGoalStagePendingAction(
        'sess_ack_guard',
        {
          stageId: s1.id,
          expectedPendingAction: '  Approve plan v2  ',
        },
      );
      expect(afterMatch[0]?.pendingAction).toBeUndefined();
    });

    it('throws on invalid stageId', async () => {
      await expect(
        acknowledgeGoalStagePendingAction('sess_ack_invalid', {
          stageId: '../escape',
        }),
      ).rejects.toThrow(/Invalid task ID/);
    });
  });
});
