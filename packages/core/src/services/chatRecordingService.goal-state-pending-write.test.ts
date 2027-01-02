/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { ApprovalMode } from '../config/approval-mode.js';
import type { GoalStateRecordPayloadV2 } from '../goals/goal-protocol.js';
import * as jsonl from '../utils/jsonl-utils.js';
import {
  ChatRecordingService,
  type ChatRecord,
} from './chatRecordingService.js';

vi.mock('../utils/jsonl-utils.js');

function goalPayload(
  objective: string,
  recordId: string,
): GoalStateRecordPayloadV2 {
  return {
    v: 2,
    cause: 'create',
    snapshot: {
      v: 2,
      activity: 'idle',
      goal: {
        goalId: 'goal-1',
        revision: 1,
        objective,
        status: 'active',
        evidenceCursor: { recordId },
        turnCount: 0,
        activeTimeMs: 0,
        tokensUsed: 0,
        createdAt: 1,
        updatedAt: 1,
      },
    },
  };
}

describe('recordGoalState pending-write window', () => {
  let svc: ChatRecordingService;
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-goal-pending-'));
    vi.mocked(jsonl.writeLine).mockReset();
    vi.mocked(jsonl.writeLine).mockResolvedValue(undefined);
    const storage = new Storage(root, path.join(root, '.qwen'));
    const mockConfig = {
      getSessionId: () => '550e8400-e29b-41d4-a716-446655440202',
      getProjectRoot: () => root,
      getCliVersion: () => '1.0.0',
      storage,
      getModel: () => 'qwen3-coder-plus',
      getAuthType: () => undefined,
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getFastModel: () => undefined,
      isInteractive: () => false,
      getDebugMode: () => false,
      getToolRegistry: () => ({ getTool: () => undefined }),
      getResumedSessionData: () => undefined,
    } as unknown as Config;
    svc = new ChatRecordingService(mockConfig, undefined, false);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function holdNext() {
    const held: { resolve?: () => void; reject?: (error: Error) => void } = {};
    vi.mocked(jsonl.writeLine).mockImplementationOnce(
      () =>
        new Promise<void>((resolve, reject) => {
          Object.assign(held, { resolve, reject });
        }),
    );
    return held;
  }

  const writes = () =>
    vi.mocked(jsonl.writeLine).mock.calls.map((call) => call[1] as ChatRecord);

  function goalWrites() {
    return writes().filter((record) => record.subtype === 'goal_state');
  }

  async function seedTurns() {
    svc.recordUserMessage([{ text: 'first' }]);
    svc.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: 'first answer' }],
    });
    await svc.recordGoalState(
      'goal-before',
      goalPayload('before rewind', 'goal-before'),
    );
    svc.recordUserMessage([{ text: 'second' }]);
    svc.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: 'second answer' }],
    });
    await svc.flush();
    vi.mocked(jsonl.writeLine).mockClear();
  }

  it('re-appends the pending snapshot when rewind lands before the write resolves', async () => {
    await seedTurns();
    const held = holdNext();
    const pending = svc.recordGoalState(
      'goal-after',
      goalPayload('after pending write', 'goal-after'),
    );
    await vi.waitFor(() => expect(jsonl.writeLine).toHaveBeenCalledOnce());

    svc.rewindRecording(1, { truncatedCount: 1 });
    held.resolve?.();
    await pending;
    await svc.flush();

    const goals = goalWrites();
    expect(goals).toHaveLength(2);
    expect(goals.at(-1)?.uuid).not.toBe('goal-after');
    expect(goals.at(-1)?.systemPayload).toEqual(
      expect.objectContaining({
        snapshot: expect.objectContaining({
          goal: expect.objectContaining({
            objective: 'after pending write',
            evidenceCursor: { recordId: goals.at(-1)?.uuid },
          }),
        }),
      }),
    );
  });

  it('rolls the snapshot back when the pending write is rejected', async () => {
    await seedTurns();
    const held = holdNext();
    const pending = svc.recordGoalState(
      'goal-after',
      goalPayload('rejected snapshot', 'goal-after'),
    );
    const failure = pending.catch((error: unknown) => error);
    await vi.waitFor(() => expect(jsonl.writeLine).toHaveBeenCalledOnce());

    svc.rewindRecording(1, { truncatedCount: 1 });
    const writeError = new Error('disk full');
    held.reject?.(writeError);
    expect(await failure).toBe(writeError);
    await expect(svc.flush()).rejects.toBe(writeError);
    expect(jsonl.writeLine).toHaveBeenCalledOnce();
    expect(
      (
        svc as unknown as {
          goalBranch: { state: { payload?: GoalStateRecordPayloadV2 } };
        }
      ).goalBranch.state.payload?.snapshot.goal?.objective,
    ).toBe('before rewind');
  });
});
