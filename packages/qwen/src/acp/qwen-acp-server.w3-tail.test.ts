/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PromptRequest, PromptResponse } from '@agentclientprotocol/sdk';
import {
  ACTIVE_WORK_HOLD_CATEGORIES,
  type ActiveWorkSnapshotV1,
} from '@qwen-code/acp-protocol/child/families/lifecycle.js';
import { ACTIVE_WORK_HEARTBEAT_META_KEY as META_KEY } from '@qwen-code/acp-protocol/child/meta-keys.js';
import {
  ACTIVE_WORK_NOTIFICATION_METHOD as NOTIFY_METHOD,
  SERVE_CONTROL_EXT_METHODS as CONTROL_METHODS,
  SERVE_STATUS_EXT_METHODS as STATUS_METHODS,
} from '@qwen-code/acp-protocol/child/methods.js';
import { AcpServer } from '@qwen-code/cli/acp';
import {
  clearInFlightDrainBatch,
  deriveSessionTeamName,
  IN_PROCESS_TEAMMATE_TASK_TYPE,
  setInFlightDrainBatch,
  TaskRegistry,
  type AgentUnifiedTask,
} from '@qwen-code/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  disposeCreatedQwenAcpServers,
  setupQwenAcpServer,
} from './qwen-acp-server.test-helpers.js';

const SESSION_A = '11111111-1111-4111-8111-11111111111a';
const SESSION_B = '22222222-2222-4222-8222-22222222222b';

function makeAgentTask(
  overrides: Partial<AgentUnifiedTask> = {},
): AgentUnifiedTask {
  return {
    id: 'a-worker',
    sessionId: SESSION_A,
    type: 'local_agent',
    status: 'running',
    description: 'background agent',
    startTime: 1_700_000_000_000,
    notified: false,
    executionId: 1,
    completionBehavior: 'notify',
    agentId: 'worker-1',
    agentName: 'worker',
    agentType: 'Explore',
    prompt: 'check files',
    isBackgrounded: true,
    taskId: 't-1',
    ...overrides,
  };
}

function activeWorkNotifications(
  extNotification: ReturnType<typeof vi.fn>,
): ActiveWorkSnapshotV1[] {
  return extNotification.mock.calls
    .filter(([method]) => method === NOTIFY_METHOD)
    .map(([, params]) => params as ActiveWorkSnapshotV1);
}

afterEach(async () => {
  clearInFlightDrainBatch();
  await disposeCreatedQwenAcpServers();
  vi.restoreAllMocks();
});

describe('QwenAcpServer W3 tail: active-work heartbeat & conditional close', () => {
  it('negotiates active-work heartbeat, publishes on session/task transitions, and flushes before prompt return', async () => {
    const { server, live, manager, extNotification, emitManagerEvent } =
      setupQwenAcpServer();
    const registry = new TaskRegistry();
    const sessions = new Map<string, Record<string, unknown>>([
      [
        SESSION_A,
        {
          taskRegistry: registry,
          isTurnRunning: () => false,
          persistSessionCheckpoint: vi.fn(async () => {}),
        },
      ],
    ]);
    manager['getActiveSessionIds'] = () => [...live];
    manager['get'] = (id: string) => sessions.get(id);

    const initResponse = await server.initialize({
      protocolVersion: 1,
      _meta: {
        [META_KEY]: {
          v: 1,
          intervalMs: 15_000,
          categories: [...ACTIVE_WORK_HOLD_CATEGORIES],
        },
      },
    });
    expect(initResponse._meta?.[META_KEY]).toEqual({
      v: 1,
      intervalMs: 15_000,
      categories: [...ACTIVE_WORK_HOLD_CATEGORIES],
    });

    await vi.waitFor(() => {
      expect(activeWorkNotifications(extNotification)).toHaveLength(1);
    });
    expect(activeWorkNotifications(extNotification)[0]).toEqual({
      v: 1,
      seq: 1,
      sessions: [],
    });

    live.add(SESSION_A);
    emitManagerEvent({ type: 'sessionOpened', sessionId: SESSION_A });
    await vi.waitFor(() => {
      expect(activeWorkNotifications(extNotification).at(-1)?.seq).toBe(2);
    });
    expect(activeWorkNotifications(extNotification).at(-1)).toEqual({
      v: 1,
      seq: 2,
      sessions: [
        {
          sessionId: SESSION_A,
          hasRunningBackgroundTasks: false,
          holds: [],
        },
      ],
    });

    // Registering a background task triggers an active-work snapshot automatically.
    registry.register(makeAgentTask());
    await vi.waitFor(() => {
      expect(activeWorkNotifications(extNotification).at(-1)?.seq).toBe(3);
    });
    expect(activeWorkNotifications(extNotification).at(-1)).toEqual({
      v: 1,
      seq: 3,
      sessions: [
        {
          sessionId: SESSION_A,
          hasRunningBackgroundTasks: true,
          holds: [{ category: 'agent', id: 'worker-1' }],
        },
      ],
    });

    // Conditional close refuses while the background agent hold is active.
    expect(
      await server.extMethod(CONTROL_METHODS.sessionClose, {
        sessionId: SESSION_A,
        onlyIfUnheld: true,
      }),
    ).toEqual({
      sessionId: SESSION_A,
      closed: false,
      holds: [{ category: 'agent', id: 'worker-1' }],
    });
    expect(manager['close']).not.toHaveBeenCalled();

    // Prompt completion flushes the post-prompt snapshot before returning.
    registry.update('a-worker', { status: 'completed', notified: true });
    vi.spyOn(AcpServer.prototype, 'prompt').mockImplementation(async () => {
      registry.register(
        makeAgentTask({
          id: 'a-spawned',
          agentId: 'spawned-during-prompt',
        }),
      );
      return { stopReason: 'end_turn' } satisfies PromptResponse;
    });
    const promptRequest: PromptRequest = {
      sessionId: SESSION_A,
      prompt: [{ type: 'text', text: 'start background work' }],
    };
    await server.prompt(promptRequest);
    const afterPrompt = activeWorkNotifications(extNotification).at(-1);
    expect(afterPrompt?.sessions).toEqual([
      {
        sessionId: SESSION_A,
        hasRunningBackgroundTasks: true,
        holds: [{ category: 'agent', id: 'spawned-during-prompt' }],
      },
    ]);

    // Clearing all holds allows onlyIfUnheld close to succeed and updates the snapshot.
    registry.update('a-spawned', { status: 'completed', notified: true });
    expect(
      await server.extMethod(CONTROL_METHODS.sessionClose, {
        sessionId: SESSION_A,
        onlyIfUnheld: true,
      }),
    ).toEqual({ sessionId: SESSION_A, closed: true });
    emitManagerEvent({ type: 'sessionClosed', sessionId: SESSION_A });
    await vi.waitFor(() => {
      expect(activeWorkNotifications(extNotification).at(-1)?.sessions).toEqual(
        [],
      );
    });
  });

  it('refuses onlyIfUnheld close when a session has an active turn or non-durable cron task', async () => {
    const { server, live, manager } = setupQwenAcpServer();
    let turnRunning = true;
    const sessionTasks: Array<Record<string, unknown>> = [];
    live.add(SESSION_B);
    manager['get'] = (id: string) =>
      id === SESSION_B
        ? {
            isTurnRunning: () => turnRunning,
            requireConfig: () => ({
              getSessionId: () => SESSION_B,
              getCronManager: () => ({
                getLoopStatus: () => ({
                  pendingWakeup: false,
                  nextFireMs: null,
                }),
                getSessionTasks: () => sessionTasks,
              }),
            }),
          }
        : undefined;

    expect(
      await server.extMethod(CONTROL_METHODS.sessionClose, {
        sessionId: SESSION_B,
        onlyIfUnheld: true,
      }),
    ).toEqual({
      sessionId: SESSION_B,
      closed: false,
      holds: [{ category: 'session', id: 'session:active-turn' }],
    });

    turnRunning = false;
    sessionTasks.push({ id: 'cron-1' });
    expect(
      await server.extMethod(CONTROL_METHODS.sessionClose, {
        sessionId: SESSION_B,
        onlyIfUnheld: true,
      }),
    ).toEqual({
      sessionId: SESSION_B,
      closed: false,
      holds: [{ category: 'session', id: 'scheduled-tasks' }],
    });

    sessionTasks.length = 0;
    expect(
      await server.extMethod(CONTROL_METHODS.sessionClose, {
        sessionId: SESSION_B,
        onlyIfUnheld: true,
      }),
    ).toEqual({ sessionId: SESSION_B, closed: true });
  });

  it('tolerates throwing taskRegistry getters and holds in-flight drained notifications', async () => {
    const { server, live, manager, extNotification, emitManagerEvent } =
      setupQwenAcpServer();
    live.add(SESSION_A);
    manager['getActiveSessionIds'] = () => [...live];
    manager['get'] = (id: string) =>
      id === SESSION_A
        ? {
            get taskRegistry() {
              throw new Error('Thread session is not started');
            },
            isTurnRunning: () => false,
          }
        : undefined;

    await server.initialize({
      protocolVersion: 1,
      _meta: {
        [META_KEY]: {
          v: 1,
          intervalMs: 15_000,
          categories: [...ACTIVE_WORK_HOLD_CATEGORIES],
        },
      },
    });
    emitManagerEvent({ type: 'sessionOpened', sessionId: SESSION_A });

    setInFlightDrainBatch([
      {
        value: 'task finished',
        mode: 'prompt',
        priority: 'later',
        uuid: 'inflight-notif-1',
        sessionId: SESSION_A,
        commandMode: 'task-notification',
      },
    ]);

    expect(
      await server.extMethod(CONTROL_METHODS.sessionClose, {
        sessionId: SESSION_A,
        onlyIfUnheld: true,
      }),
    ).toEqual({
      sessionId: SESSION_A,
      closed: false,
      holds: [{ category: 'notification', id: 'inflight-notif-1' }],
    });

    expect(
      await server.extMethod(STATUS_METHODS.sessionTeam, {
        sessionId: SESSION_A,
      }),
    ).toEqual({
      v: 1,
      sessionId: SESSION_A,
      state: 'not_found',
      team: null,
    });

    await vi.waitFor(() => {
      expect(activeWorkNotifications(extNotification).at(-1)?.sessions).toEqual(
        [
          {
            sessionId: SESSION_A,
            hasRunningBackgroundTasks: false,
            holds: [{ category: 'notification', id: 'inflight-notif-1' }],
          },
        ],
      );
    });

    clearInFlightDrainBatch();
    expect(
      await server.extMethod(CONTROL_METHODS.sessionClose, {
        sessionId: SESSION_A,
        onlyIfUnheld: true,
      }),
    ).toEqual({ sessionId: SESSION_A, closed: true });
  });
});

describe('QwenAcpServer W3 tail: qwen/status/session/team', () => {
  it('wires qwen/status/session/team through TaskRegistry and Config TaskStore', async () => {
    const { server, live, manager } = setupQwenAcpServer();
    const registry = new TaskRegistry();
    const teamName = deriveSessionTeamName(SESSION_A);
    registry.register(
      makeAgentTask({
        id: 'a-teammate',
        type: IN_PROCESS_TEAMMATE_TASK_TYPE,
        agentId: `designer@${teamName}`,
        agentName: 'designer',
        agentType: 'Explore',
        teamName,
        isIdle: false,
      }),
    );

    live.add(SESSION_A);
    manager['get'] = (id: string) =>
      id === SESSION_A
        ? {
            taskRegistry: registry,
            isTurnRunning: () => true,
            requireConfig: () => ({
              getSessionId: () => SESSION_A,
              getTaskStore: () => ({
                listTasks: async () => [
                  {
                    id: '1',
                    subject: 'Design API',
                    description: 'Draft endpoints',
                    owner: 'designer',
                    status: 'in_progress',
                    blocks: [],
                    blockedBy: [],
                  },
                ],
              }),
            }),
          }
        : undefined;

    const result = await server.extMethod(STATUS_METHODS.sessionTeam, {
      sessionId: SESSION_A,
    });
    expect(result).toMatchObject({
      v: 1,
      sessionId: SESSION_A,
      state: 'live',
      team: {
        name: teamName,
        leadAgentId: SESSION_A,
        leadSessionId: SESSION_A,
        members: [
          expect.objectContaining({
            name: 'team-lead',
            isLead: true,
            status: 'running',
          }),
          expect.objectContaining({
            name: 'designer',
            isLead: false,
            status: 'running',
            currentActivity: 'Design API',
          }),
        ],
        tasks: [
          expect.objectContaining({
            id: '1',
            subject: 'Design API',
            owner: 'designer',
            status: 'in_progress',
          }),
        ],
      },
    });
  });
});
