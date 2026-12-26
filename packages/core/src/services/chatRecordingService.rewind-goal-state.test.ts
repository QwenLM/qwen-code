/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { ApprovalMode } from '../config/approval-mode.js';
import { recoverGoalFromRecords } from '../goals/goal-persistence.js';
import type { GoalStateRecordPayloadV2 } from '../goals/goal-protocol.js';
import { ChatRecordingService } from './chatRecordingService.js';
import { SessionService } from './sessionService.js';

const SESSION_ID = '550e8400-e29b-41d4-a716-446655440201';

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
        status: 'paused',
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

function clearedPayload(): GoalStateRecordPayloadV2 {
  return {
    v: 2,
    cause: 'clear',
    snapshot: { v: 2, activity: 'idle', goal: null },
  };
}

describe('rewindRecording goal_state cold restore', () => {
  let root: string;
  let runtimeBaseDir: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-rewind-goal-'));
    runtimeBaseDir = path.join(root, '.qwen');
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function makeConfig(): Config {
    const storage = new Storage(root, runtimeBaseDir);
    return {
      getSessionId: () => SESSION_ID,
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
      getSessionService: () => new SessionService(root, { runtimeBaseDir }),
    } as unknown as Config;
  }

  async function coldRestoreGoal() {
    const loaded = await new SessionService(root, {
      runtimeBaseDir,
    }).loadSession(SESSION_ID);
    expect(loaded).toBeDefined();
    return recoverGoalFromRecords(loaded!.conversation.messages);
  }

  it('does not resurrect a goal cleared after the rewind target', async () => {
    const recorder = new ChatRecordingService(makeConfig(), undefined, false);
    recorder.recordUserMessage([{ text: 'first prompt' }]);
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: 'first answer' }],
    });
    await recorder.recordGoalState(
      'goal-create',
      goalPayload('make the tests pass', 'goal-create'),
    );
    recorder.recordUserMessage([{ text: 'second prompt' }]);
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: 'second answer' }],
    });
    await recorder.recordGoalState('goal-clear', clearedPayload());
    recorder.recordUserMessage([{ text: 'third prompt' }]);
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: 'third answer' }],
    });

    recorder.rewindRecording(1, { truncatedCount: 2 });
    await recorder.flush();

    expect(await coldRestoreGoal()).toEqual({
      kind: 'v2',
      payload: expect.objectContaining({
        snapshot: expect.objectContaining({ goal: null }),
      }),
    });
  });

  it('preserves a goal set after the rewind target', async () => {
    const recorder = new ChatRecordingService(makeConfig(), undefined, false);
    recorder.recordUserMessage([{ text: 'first prompt' }]);
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: 'first answer' }],
    });
    recorder.recordUserMessage([{ text: 'second prompt' }]);
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: 'second answer' }],
    });
    await recorder.recordGoalState(
      'goal-create',
      goalPayload('keep the live goal', 'goal-create'),
    );
    recorder.recordUserMessage([{ text: 'third prompt' }]);
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: 'third answer' }],
    });

    recorder.rewindRecording(1, { truncatedCount: 2 });
    await recorder.flush();

    expect(await coldRestoreGoal()).toEqual({
      kind: 'v2',
      payload: expect.objectContaining({
        snapshot: expect.objectContaining({
          goal: expect.objectContaining({ objective: 'keep the live goal' }),
        }),
      }),
    });
  });

  it('does not emit a goal_state record when no goal was ever set', async () => {
    const recorder = new ChatRecordingService(makeConfig(), undefined, false);
    recorder.recordUserMessage([{ text: 'first prompt' }]);
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: 'first answer' }],
    });
    recorder.recordUserMessage([{ text: 'second prompt' }]);
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: 'second answer' }],
    });

    recorder.rewindRecording(1, { truncatedCount: 1 });
    await recorder.flush();

    const loaded = await new SessionService(root, {
      runtimeBaseDir,
    }).loadSession(SESSION_ID);
    expect(
      loaded!.conversation.messages.some(
        (record) => record.subtype === 'goal_state',
      ),
    ).toBe(false);
    expect(await coldRestoreGoal()).toEqual({ kind: 'none' });
  });
});
