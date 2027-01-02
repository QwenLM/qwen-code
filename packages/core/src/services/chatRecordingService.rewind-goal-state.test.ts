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
import {
  buildGoalVerifierEvidenceWindow,
  type GoalEvidenceRecord,
} from '../goals/goal-evidence.js';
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

  async function loadSession() {
    const loaded = await new SessionService(root, {
      runtimeBaseDir,
    }).loadSession(SESSION_ID);
    expect(loaded).toBeDefined();
    return loaded!;
  }

  async function coldRestoreGoal() {
    return recoverGoalFromRecords((await loadSession()).conversation.messages);
  }

  function goalStateRecords(
    messages: ReadonlyArray<{ subtype?: string }>,
  ): number {
    return messages.filter((record) => record.subtype === 'goal_state').length;
  }

  function expectCursorResolves(
    messages: readonly GoalEvidenceRecord[],
    recovery: Awaited<ReturnType<typeof coldRestoreGoal>>,
  ): void {
    expect(recovery.kind).toBe('v2');
    if (recovery.kind !== 'v2' || !recovery.payload.snapshot.goal) {
      throw new Error('expected a restored Goal');
    }
    const goal = recovery.payload.snapshot.goal;
    const cursorId = goal.evidenceCursor.recordId;
    expect(cursorId).toEqual(expect.any(String));
    expect(messages.some((record) => record.uuid === cursorId)).toBe(true);
    expect(() =>
      buildGoalVerifierEvidenceWindow(
        {
          records: messages,
          goal,
          permit: {
            goalId: goal.goalId,
            revision: goal.revision,
            turnId: 'verify-turn',
          },
        },
        { budgetBytes: 256_000 },
      ),
    ).not.toThrow();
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

    const loaded = await loadSession();
    const recovery = recoverGoalFromRecords(loaded.conversation.messages);
    expect(recovery).toEqual({
      kind: 'v2',
      payload: expect.objectContaining({
        snapshot: expect.objectContaining({
          goal: expect.objectContaining({ objective: 'keep the live goal' }),
        }),
      }),
    });
    expectCursorResolves(
      loaded.conversation.messages as GoalEvidenceRecord[],
      recovery,
    );
  });

  it('does not duplicate a goal_state record that survived the rewind', async () => {
    const recorder = new ChatRecordingService(makeConfig(), undefined, false);
    recorder.recordUserMessage([{ text: 'first prompt' }]);
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: 'first answer' }],
    });
    await recorder.recordGoalState(
      'goal-create',
      goalPayload('set before the target', 'goal-create'),
    );
    recorder.recordUserMessage([{ text: 'second prompt' }]);
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: 'second answer' }],
    });

    recorder.rewindRecording(1, { truncatedCount: 1 });
    await recorder.flush();

    const loaded = await loadSession();
    expect(goalStateRecords(loaded.conversation.messages)).toBe(1);
    expect(await coldRestoreGoal()).toEqual({
      kind: 'v2',
      payload: expect.objectContaining({
        snapshot: expect.objectContaining({
          goal: expect.objectContaining({
            objective: 'set before the target',
          }),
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

    const loaded = await loadSession();
    expect(goalStateRecords(loaded.conversation.messages)).toBe(0);
    expect(await coldRestoreGoal()).toEqual({ kind: 'none' });
  });

  it('preserves a goal set after a restored tool-call anchor', async () => {
    const recorder = new ChatRecordingService(makeConfig(), undefined, false);
    const args = { path: 'a.ts' };
    recorder.recordUserMessage([{ text: 'first prompt' }]);
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [
        {
          functionCall: { id: 'call-1', name: 'read_file', args },
        },
      ],
    });
    recorder.recordToolResult(
      [
        {
          functionResponse: {
            id: 'call-1',
            name: 'read_file',
            response: { output: 'ok' },
          },
        },
      ],
      { callId: 'call-1', status: 'success' },
    );
    await recorder.recordGoalState(
      'goal-create',
      goalPayload('keep the tool-branch goal', 'goal-create'),
    );
    recorder.recordUserMessage([{ text: 'later prompt' }]);
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: 'later answer' }],
    });
    await recorder.flush();

    await expect(
      recorder.restoreToolBranch({
        sessionId: SESSION_ID,
        originalCallId: 'call-1',
        name: 'read_file',
        args,
        execution: { callId: 'call-1', name: 'read_file', args },
        responseParts: [
          {
            functionResponse: {
              id: 'call-1',
              name: 'read_file',
              response: { output: 'restored' },
            },
          },
        ],
        toolCallResult: { callId: 'call-1', status: 'success' },
        truncatedCount: 1,
        survivingFileHistorySnapshots: [],
        isCurrent: () => true,
      }),
    ).resolves.toBe(true);
    await recorder.flush();

    const loaded = await loadSession();
    const recovery = recoverGoalFromRecords(loaded.conversation.messages);
    expect(recovery).toEqual({
      kind: 'v2',
      payload: expect.objectContaining({
        snapshot: expect.objectContaining({
          goal: expect.objectContaining({
            objective: 'keep the tool-branch goal',
          }),
        }),
      }),
    });
    expectCursorResolves(
      loaded.conversation.messages as GoalEvidenceRecord[],
      recovery,
    );
  });

  it('reseeds goal state from a restore projection and keeps it across rewind', async () => {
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
      goalPayload('resume then rewind', 'goal-create'),
    );
    recorder.recordUserMessage([{ text: 'third prompt' }]);
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: 'third answer' }],
    });
    await recorder.flush();

    const projection = await new SessionService(root, {
      runtimeBaseDir,
    }).readRestoreProjection(SESSION_ID, { replay: { kind: 'none' } });
    expect(projection?.runtime.recording.goalState).toEqual(
      expect.objectContaining({
        snapshot: expect.objectContaining({
          goal: expect.objectContaining({ objective: 'resume then rewind' }),
        }),
      }),
    );

    const resumed = new ChatRecordingService(
      makeConfig(),
      undefined,
      false,
      projection!.runtime.recording,
    );
    resumed.rewindRecording(1, { truncatedCount: 2 });
    await resumed.flush();

    const loaded = await loadSession();
    const recovery = recoverGoalFromRecords(loaded.conversation.messages);
    expect(recovery).toEqual({
      kind: 'v2',
      payload: expect.objectContaining({
        snapshot: expect.objectContaining({
          goal: expect.objectContaining({ objective: 'resume then rewind' }),
        }),
      }),
    });
    expectCursorResolves(
      loaded.conversation.messages as GoalEvidenceRecord[],
      recovery,
    );
  });

  it('does not duplicate a surviving goal after a projection resume', async () => {
    const recorder = new ChatRecordingService(makeConfig(), undefined, false);
    recorder.recordUserMessage([{ text: 'first prompt' }]);
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: 'first answer' }],
    });
    await recorder.recordGoalState(
      'goal-create',
      goalPayload('keep across projection', 'goal-create'),
    );
    recorder.recordUserMessage([{ text: 'second prompt' }]);
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: 'second answer' }],
    });
    await recorder.flush();

    const projection = await new SessionService(root, {
      runtimeBaseDir,
    }).readRestoreProjection(SESSION_ID, { replay: { kind: 'none' } });
    const resumed = new ChatRecordingService(
      makeConfig(),
      undefined,
      false,
      projection!.runtime.recording,
    );
    resumed.rewindRecording(1, { truncatedCount: 1 });
    await resumed.flush();

    const loaded = await loadSession();
    expect(goalStateRecords(loaded.conversation.messages)).toBe(1);
    const recovery = recoverGoalFromRecords(loaded.conversation.messages);
    expect(recovery.kind).toBe('v2');
    if (recovery.kind === 'v2') {
      expect(recovery.payload.snapshot.goal?.evidenceCursor.recordId).toBe(
        'goal-create',
      );
    }
  });

  it('does not duplicate a surviving goal after idle branch release', async () => {
    const recorder = new ChatRecordingService(makeConfig(), undefined, false);
    recorder.recordUserMessage([{ text: 'first prompt' }]);
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: 'first answer' }],
    });
    await recorder.recordGoalState(
      'goal-create',
      goalPayload('keep across idle release', 'goal-create'),
    );
    recorder.recordUserMessage([{ text: 'second prompt' }]);
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: 'second answer' }],
    });
    await recorder.flush();

    expect(recorder.releaseIdleBranchRecords()).toBeGreaterThan(0);
    recorder.recordUserMessage([{ text: 'third prompt' }]);
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: 'third answer' }],
    });
    recorder.rewindRecording(2, { truncatedCount: 1 });
    await recorder.flush();

    const loaded = await loadSession();
    expect(goalStateRecords(loaded.conversation.messages)).toBe(1);
    const recovery = recoverGoalFromRecords(loaded.conversation.messages);
    expect(recovery.kind).toBe('v2');
    if (recovery.kind === 'v2') {
      expect(recovery.payload.snapshot.goal?.evidenceCursor.recordId).toBe(
        'goal-create',
      );
    }
  });

  it('reseeds goal state from a full replay resume and keeps it across rewind', async () => {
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
      goalPayload('keep me across resume', 'goal-create'),
    );
    recorder.recordUserMessage([{ text: 'third prompt' }]);
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: 'third answer' }],
    });
    await recorder.flush();

    const loadedBefore = await loadSession();
    const resumedConfig = {
      ...makeConfig(),
      getResumedSessionData: () => loadedBefore,
    } as unknown as Config;
    const resumed = new ChatRecordingService(resumedConfig, undefined, false);
    resumed.rewindRecording(1, { truncatedCount: 2 });
    await resumed.flush();

    const loaded = await loadSession();
    const recovery = recoverGoalFromRecords(loaded.conversation.messages);
    expect(recovery).toEqual({
      kind: 'v2',
      payload: expect.objectContaining({
        snapshot: expect.objectContaining({
          goal: expect.objectContaining({
            objective: 'keep me across resume',
          }),
        }),
      }),
    });
    expectCursorResolves(
      loaded.conversation.messages as GoalEvidenceRecord[],
      recovery,
    );
  });

  it('re-anchors a stale cursor on the next goal_state write after rewind', async () => {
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
      goalPayload('reanchor after turn', 'goal-create'),
    );
    recorder.recordUserMessage([{ text: 'third prompt' }]);
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: 'third answer' }],
    });

    recorder.rewindRecording(1, { truncatedCount: 2 });
    const finished = goalPayload('reanchor after turn', 'goal-create');
    finished.cause = 'turn_finished';
    await recorder.recordGoalState('goal-turn', finished);
    await recorder.flush();

    const loaded = await loadSession();
    const recovery = recoverGoalFromRecords(loaded.conversation.messages);
    expectCursorResolves(
      loaded.conversation.messages as GoalEvidenceRecord[],
      recovery,
    );
  });

  async function projectionRecorder() {
    const projection = await new SessionService(root, {
      runtimeBaseDir,
    }).readRestoreProjection(SESSION_ID, { replay: { kind: 'none' } });
    return new ChatRecordingService(
      makeConfig(),
      undefined,
      false,
      projection!.runtime.recording,
    );
  }

  it('re-anchors a stale cursor after a projection resume and rewind', async () => {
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
      goalPayload('projection stale cursor', 'goal-create'),
    );
    recorder.recordUserMessage([{ text: 'third prompt' }]);
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: 'third answer' }],
    });
    await recorder.flush();

    const resumed = await projectionRecorder();
    resumed.rewindRecording(1, { truncatedCount: 2 });
    const finished = goalPayload('projection stale cursor', 'goal-create');
    finished.cause = 'turn_finished';
    await resumed.recordGoalState('goal-turn', finished);
    await resumed.flush();

    const loaded = await loadSession();
    expectCursorResolves(
      loaded.conversation.messages as GoalEvidenceRecord[],
      recoverGoalFromRecords(loaded.conversation.messages),
    );
  });

  it('keeps a surviving evidence cursor when a projection rewind re-appends the goal', async () => {
    const recorder = new ChatRecordingService(makeConfig(), undefined, false);
    recorder.recordUserMessage([{ text: 'first prompt' }]);
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: 'evidence turn' }],
    });
    await recorder.flush();
    const beforeGoal = await loadSession();
    const evidenceUuid = beforeGoal.conversation.messages.find(
      (record) => record.type === 'assistant',
    )!.uuid;
    recorder.recordUserMessage([{ text: 'second prompt' }]);
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: 'second answer' }],
    });
    const paused = goalPayload('keep surviving cursor', 'goal-create');
    paused.cause = 'pause';
    paused.snapshot.goal!.evidenceCursor = { recordId: evidenceUuid };
    paused.snapshot.goal!.status = 'paused';
    await recorder.recordGoalState('goal-pause', paused);
    recorder.recordUserMessage([{ text: 'third prompt' }]);
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: 'third answer' }],
    });
    await recorder.flush();

    const resumed = await projectionRecorder();
    resumed.rewindRecording(1, { truncatedCount: 2 });
    await resumed.flush();

    const loaded = await loadSession();
    const recovery = recoverGoalFromRecords(loaded.conversation.messages);
    expect(recovery.kind).toBe('v2');
    if (recovery.kind === 'v2') {
      expect(recovery.payload.snapshot.goal?.evidenceCursor.recordId).toBe(
        evidenceUuid,
      );
    }
    expect(
      loaded.conversation.messages.some(
        (record) => record.uuid === evidenceUuid,
      ),
    ).toBe(true);
  });

  it('preserves a goal after restoreToolBranch on a projection resume', async () => {
    const recorder = new ChatRecordingService(makeConfig(), undefined, false);
    const args = { path: 'a.ts' };
    recorder.recordUserMessage([{ text: 'first prompt' }]);
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ functionCall: { id: 'call-1', name: 'read_file', args } }],
    });
    recorder.recordToolResult(
      [
        {
          functionResponse: {
            id: 'call-1',
            name: 'read_file',
            response: { output: 'ok' },
          },
        },
      ],
      { callId: 'call-1', status: 'success' },
    );
    await recorder.recordGoalState(
      'goal-create',
      goalPayload('projection tool branch', 'goal-create'),
    );
    recorder.recordUserMessage([{ text: 'later prompt' }]);
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: 'later answer' }],
    });
    await recorder.flush();

    const loadedBefore = await loadSession();
    const resumed = await projectionRecorder();
    resumed.rebuildTurnBoundaries(loadedBefore.conversation.messages);
    await expect(
      resumed.restoreToolBranch({
        sessionId: SESSION_ID,
        originalCallId: 'call-1',
        name: 'read_file',
        args,
        execution: { callId: 'call-1', name: 'read_file', args },
        responseParts: [
          {
            functionResponse: {
              id: 'call-1',
              name: 'read_file',
              response: { output: 'restored' },
            },
          },
        ],
        toolCallResult: { callId: 'call-1', status: 'success' },
        truncatedCount: 1,
        survivingFileHistorySnapshots: [],
        isCurrent: () => true,
      }),
    ).resolves.toBe(true);
    await resumed.flush();

    expect(await coldRestoreGoal()).toEqual({
      kind: 'v2',
      payload: expect.objectContaining({
        snapshot: expect.objectContaining({
          goal: expect.objectContaining({
            objective: 'projection tool branch',
          }),
        }),
      }),
    });
  });

  it('re-anchors a cursor written after a projection resume', async () => {
    const recorder = new ChatRecordingService(makeConfig(), undefined, false);
    recorder.recordUserMessage([{ text: 'first prompt' }]);
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: 'first answer' }],
    });
    await recorder.recordGoalState(
      'goal-create',
      goalPayload('resumed cursor', 'goal-create'),
    );
    await recorder.flush();

    const resumed = await projectionRecorder();
    resumed.recordUserMessage([{ text: 'resumed prompt' }]);
    resumed.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: 'resumed answer' }],
    });
    const cursorId = resumed.getTranscriptCursor().recordId;
    expect(cursorId).toEqual(expect.any(String));
    const finished = goalPayload('resumed cursor', cursorId!);
    finished.cause = 'turn_finished';
    await resumed.recordGoalState('goal-turn', finished);
    resumed.rewindRecording(1, { truncatedCount: 1 });
    await resumed.flush();

    const loaded = await loadSession();
    expect(
      loaded.conversation.messages.some((record) => record.uuid === cursorId),
    ).toBe(false);
    expectCursorResolves(
      loaded.conversation.messages as GoalEvidenceRecord[],
      recoverGoalFromRecords(loaded.conversation.messages),
    );
  });
});
