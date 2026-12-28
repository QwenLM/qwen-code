/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CHILD_NOTIFICATIONS,
  SERVE_CONTROL_EXT_METHODS,
} from '@qwen-code/acp-protocol/child/methods.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  disposeCreatedQwenAcpServers,
  setupQwenAcpServer,
} from './qwen-acp-server.test-helpers.js';

const { spawnForkSubtaskMock, isAgentSessionsEnabledMock, isInForkChildMock } =
  vi.hoisted(() => ({
    spawnForkSubtaskMock: vi.fn(async () => ({
      name: 'audit-branch',
      agentId: 'agent-42',
    })),
    isAgentSessionsEnabledMock: vi.fn(() => true),
    isInForkChildMock: vi.fn(() => false),
  }));

vi.mock('@qwen-code/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@qwen-code/core')>();
  return {
    ...actual,
    spawnForkSubtask: spawnForkSubtaskMock,
    isAgentSessionsEnabled: isAgentSessionsEnabledMock,
    isInForkChild: isInForkChildMock,
  };
});

afterEach(async () => {
  vi.clearAllMocks();
  isAgentSessionsEnabledMock.mockReturnValue(true);
  isInForkChildMock.mockReturnValue(false);
  await disposeCreatedQwenAcpServers();
});

function setupW3aServer(options?: {
  parentCapability?: string;
  trusted?: boolean;
}) {
  const h = setupQwenAcpServer({
    parentCapability: options?.parentCapability,
  });
  vi.spyOn(
    h.server as unknown as { getCallContext(id: string): unknown },
    'getCallContext',
  ).mockReturnValue({ signal: new AbortController().signal });
  const sid = 'sess-w3a';
  h.live.add(sid);

  let currentGoal: Record<string, unknown> | null = null;
  const messages = [
    {
      type: 'user',
      uuid: 'prompt-1',
      timestamp: '2026-12-27T00:00:00.000Z',
      message: { role: 'user', content: 'Fix auth retry race' },
    },
    {
      type: 'assistant',
      uuid: 'asst-1',
      timestamp: '2026-12-27T00:00:01.000Z',
      message: {
        id: 'm-1',
        type: 'message',
        role: 'assistant',
        model: 'qwen3-coder',
        stop_reason: 'end_turn',
        stop_sequence: null,
        content: [{ type: 'text', text: 'Found the race in timer cleanup.' }],
        container: null,
        context_management: null,
      },
    },
  ];

  const inference = vi.fn(async () => ({
    completed: Promise.resolve({
      blocks: [
        {
          type: 'text',
          text: '<recap>Fixing auth retry race. Next: add timer test.</recap>',
        },
      ],
    }),
  }));
  const select = vi.fn(async () => ({
    model: 'qwen3-coder',
    config: { context: { maxOutputTokens: 4096 } },
  }));

  const config = {
    getSessionId: () => sid,
    getModel: () => 'qwen3-coder',
    getLanguage: () => 'en',
    isTrustedFolder: () => options?.trusted ?? true,
    getSystemPrompt: () => [{ text: 'system prompt' }],
    getConversationMessages: () => messages,
    getFileHistoryManager: () => ({
      getSnapshots: () => [{ messageId: 'prompt-1' }],
    }),
    getModelProviderManager: () => ({
      select,
      inference,
    }),
  };

  const session = {
    isTurnRunning: () => false,
    persistSessionCheckpoint: h.persistSessionCheckpoint,
    peekQueryRunner: () => ({ getMessages: () => messages }),
    requireConfig: () => config,
  };

  h.manager['get'] = (id: string) => (id === sid ? session : undefined);
  h.manager['requireSession'] = (id: string) => {
    if (id !== sid) throw new Error(`Unknown session ${id}`);
    return session;
  };
  h.manager['rewind'] = vi.fn(async () => ({
    status: 'success',
    filesChanged: ['src/auth.ts'],
    failedFiles: [],
  }));
  h.manager['getGoal'] = vi.fn(async () => ({ goal: currentGoal }));
  h.manager['setGoal'] = vi.fn(
    async (
      _ctx: unknown,
      _id: string,
      goal: { objective?: string; status?: string },
    ) => {
      currentGoal = {
        id: (currentGoal?.['id'] as string | undefined) ?? 'goal-1',
        objective:
          goal.objective ?? (currentGoal?.['objective'] as string) ?? '',
        status: goal.status ?? 'active',
        turns_used: 0,
        time_used_seconds: 0,
        created_at: 1000,
        updated_at: 2000,
      };
      return { goal: currentGoal };
    },
  );
  h.manager['resumeGoal'] = vi.fn(async () => {
    if (currentGoal) currentGoal = { ...currentGoal, status: 'active' };
    return { goal: currentGoal };
  });
  h.manager['clearGoal'] = vi.fn(async () => {
    const had = currentGoal !== null;
    currentGoal = null;
    return { cleared: had };
  });
  h.manager['setGoalMaxTurns'] = vi.fn(async () => ({ goalMaxTurns: 200 }));
  h.manager['sideQuestion'] = vi.fn(async () => ({
    response: 'It is a retry timer bug.',
    synthetic: false,
  }));

  return { ...h, sid, config, inference, select };
}

describe('QwenAcpServer W3-A wiring', () => {
  it('routes session/rewind through ThreadManager.rewind', async () => {
    const h = setupW3aServer();
    const res = await h.server.extMethod(
      SERVE_CONTROL_EXT_METHODS.sessionRewind,
      { sessionId: h.sid, promptId: 'prompt-1', rewindFiles: true },
    );

    expect(h.manager['rewind']).toHaveBeenCalledWith(expect.anything(), h.sid, {
      userMessageId: 'prompt-1',
      scope: 'both',
    });
    expect(res).toEqual({
      success: true,
      targetTurnIndex: 0,
      filesChanged: ['src/auth.ts'],
      filesFailed: [],
    });
  });

  it('routes goal/get, goal/control, goal/clear and emits goal-changed notification', async () => {
    const h = setupW3aServer({ parentCapability: 'secret-cap' });

    const created = (await h.server.extMethod(
      SERVE_CONTROL_EXT_METHODS.sessionGoalControl,
      {
        sessionId: h.sid,
        request: { action: 'create', objective: 'Finish W3-A' },
      },
    )) as { snapshot: { goal: { goalId: string; revision: number } } };
    expect(created.snapshot.goal).toMatchObject({
      goalId: 'goal-1',
      revision: 1,
    });

    const fetched = (await h.server.extMethod(
      SERVE_CONTROL_EXT_METHODS.sessionGoalGet,
      { sessionId: h.sid },
    )) as { active: { condition: string } | null };
    expect(fetched.active?.condition).toBe('Finish W3-A');

    // Emit goalChanged thread event -> triggers qwen/notify/session/goal-changed
    (
      h.server as unknown as {
        onThreadEvent: (sid: string, event: unknown) => void;
      }
    ).onThreadEvent(h.sid, {
      notice: {
        kind: 'goalChanged',
        goal: {
          id: 'goal-1',
          objective: 'Finish W3-A',
          status: 'active',
          turns_used: 1,
          time_used_seconds: 3,
          created_at: 1000,
          updated_at: 3000,
        },
      },
    });
    expect(h.extNotification).toHaveBeenCalledWith(
      CHILD_NOTIFICATIONS.goalChanged,
      { v: 1, sessionId: h.sid },
    );

    const cleared = (await h.server.extMethod(
      SERVE_CONTROL_EXT_METHODS.sessionGoalClear,
      { sessionId: h.sid },
    )) as { cleared: boolean; condition?: string };
    expect(cleared.cleared).toBe(true);
    expect(cleared.condition).toBe('Finish W3-A');
  });

  it('routes session/btw, session/recap, and session/fork_agent', async () => {
    const h = setupW3aServer();

    const btw = await h.server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionBtw, {
      sessionId: h.sid,
      question: 'What is broken?',
    });
    expect(btw).toEqual({
      sessionId: h.sid,
      answer: 'It is a retry timer bug.',
    });

    const recap = await h.server.extMethod(
      SERVE_CONTROL_EXT_METHODS.sessionRecap,
      { sessionId: h.sid },
    );
    expect(h.select).toHaveBeenCalledWith({ purpose: 'summary' });
    expect(h.inference).toHaveBeenCalledTimes(1);
    expect(recap).toMatchObject({
      sessionId: h.sid,
      recap: 'Fixing auth retry race. Next: add timer test.',
      outcome: 'success',
    });

    const fork = await h.server.extMethod(
      SERVE_CONTROL_EXT_METHODS.sessionForkAgent,
      { sessionId: h.sid, directive: 'Audit the retry branch' },
    );
    expect(spawnForkSubtaskMock).toHaveBeenCalledWith(
      h.config,
      'Audit the retry branch',
    );
    expect(fork).toEqual({
      sessionId: h.sid,
      description: 'Audit the retry branch',
      launched: true,
    });
  });

  it('cleans up per-session state when sessionClosed fires', async () => {
    const h = setupW3aServer();
    await h.server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionBtw, {
      sessionId: h.sid,
      question: 'Remember me',
    });
    h.live.delete(h.sid);
    h.emitManagerEvent({ type: 'sessionClosed', sessionId: h.sid });

    h.live.add(h.sid);
    await h.server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionBtw, {
      sessionId: h.sid,
      question: 'Second question',
    });
    expect(h.manager['sideQuestion']).toHaveBeenLastCalledWith(
      expect.anything(),
      h.sid,
      { question: 'Second question' },
    );
  });

  it('truncates turnLedger and clears btw history after successful rewind', async () => {
    const h = setupW3aServer();
    const turnLedger = (
      h.server as unknown as {
        turnLedger: {
          record(sid: string, entry: Record<string, unknown>): void;
        };
      }
    ).turnLedger;
    turnLedger.record(h.sid, {
      promptId: 'prompt-0',
      state: 'completed',
      endedAt: 1000,
    });
    turnLedger.record(h.sid, {
      promptId: 'prompt-1',
      state: 'completed',
      endedAt: 2000,
    });
    await h.server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionBtw, {
      sessionId: h.sid,
      question: 'Before rewind',
    });

    await h.server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionRewind, {
      sessionId: h.sid,
      promptId: 'prompt-1',
    });

    const latestTurn = await h.server.extMethod(
      SERVE_CONTROL_EXT_METHODS.sessionTurnStatus,
      { sessionId: h.sid },
    );
    expect(latestTurn).toMatchObject({
      turnResult: { promptId: 'prompt-0' },
    });

    await h.server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionBtw, {
      sessionId: h.sid,
      question: 'After rewind',
    });
    expect(h.manager['sideQuestion']).toHaveBeenLastCalledWith(
      expect.anything(),
      h.sid,
      { question: 'After rewind' },
    );
  });
});
