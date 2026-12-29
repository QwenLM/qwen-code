/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
  ACTIVE_WORK_HEARTBEAT_MAX_INTERVAL_MS,
  ACTIVE_WORK_HEARTBEAT_MIN_INTERVAL_MS,
  ACTIVE_WORK_HEARTBEAT_VERSION,
  ACTIVE_WORK_HOLD_CATEGORIES,
  ACTIVE_WORK_LEGACY_HOLD_CATEGORIES,
  ACTIVE_WORK_MAX_SNAPSHOT_SESSIONS,
  type ActiveWorkSnapshotV1,
} from '@qwen-code/acp-protocol/child/families/lifecycle.js';
import { ACTIVE_WORK_NOTIFICATION_METHOD } from '@qwen-code/acp-protocol/child/methods.js';
import {
  IN_PROCESS_TEAMMATE_TASK_TYPE,
  type AgentUnifiedTask,
  type BashUnifiedTask,
  type CronTask,
  type InternalAgentUnifiedTask,
  type QueuedCommand,
  type VideoGenUnifiedTask,
  type WebSocketMonitorTask,
  type WorkflowUnifiedTask,
} from '@qwen-code/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ActiveWorkReporter,
  evaluateSessionActiveWork,
  negotiateActiveWorkHeartbeat,
  type ActiveWorkSource,
} from './active-work-reporter.js';

const SESSION_ID = '11111111-1111-4111-8111-11111111111a';

function makeAgentTask(
  overrides: Partial<AgentUnifiedTask> = {},
): AgentUnifiedTask {
  return {
    id: 'a-1',
    type: 'local_agent',
    status: 'running',
    description: 'Agent work',
    startTime: 1000,
    notified: false,
    executionId: 1,
    completionBehavior: 'notify',
    agentId: 'agent-1',
    agentName: 'worker',
    agentType: 'general-purpose',
    prompt: 'do work',
    isBackgrounded: true,
    taskId: 'task-1',
    ...overrides,
  };
}

function makeBashTask(
  overrides: Partial<BashUnifiedTask> = {},
): BashUnifiedTask {
  return {
    id: 'b-1',
    publicId: 'shell-1',
    type: 'local_bash',
    kind: 'bash',
    command: 'sleep 10',
    status: 'running',
    description: 'sleep 10',
    startTime: 1000,
    notified: false,
    executionId: 2,
    completionBehavior: 'notify',
    isBackgrounded: true,
    output: '',
    ...overrides,
  };
}

function makeWorkflowTask(
  overrides: Partial<WorkflowUnifiedTask> = {},
): WorkflowUnifiedTask {
  return {
    id: 'w-1',
    type: 'local_workflow',
    workflowRunId: 'wf-run-1',
    workflowName: 'review',
    scriptPath: '/tmp/review.py',
    transcriptDir: '/tmp/wf',
    progress: [],
    logs: [],
    agentCount: 0,
    totalTokens: 0,
    totalToolCalls: 0,
    status: 'running',
    description: 'review',
    startTime: 1000,
    notified: false,
    executionId: 3,
    completionBehavior: 'notify',
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('negotiateActiveWorkHeartbeat', () => {
  it('returns undefined when absent, non-object, or wrong version', () => {
    expect(negotiateActiveWorkHeartbeat(undefined)).toBeUndefined();
    expect(negotiateActiveWorkHeartbeat(null)).toBeUndefined();
    expect(negotiateActiveWorkHeartbeat([])).toBeUndefined();
    expect(negotiateActiveWorkHeartbeat({ v: 2 })).toBeUndefined();
  });

  it('clamps intervalMs and intersects requested categories with supported ones', () => {
    expect(
      negotiateActiveWorkHeartbeat({
        v: ACTIVE_WORK_HEARTBEAT_VERSION,
        intervalMs: 100,
        categories: ['agent', 'shell', 'unknown-future-category'],
      }),
    ).toEqual({
      v: ACTIVE_WORK_HEARTBEAT_VERSION,
      intervalMs: ACTIVE_WORK_HEARTBEAT_MIN_INTERVAL_MS,
      categories: ['agent', 'shell'],
    });

    expect(
      negotiateActiveWorkHeartbeat({
        v: ACTIVE_WORK_HEARTBEAT_VERSION,
        intervalMs: 999_999,
        categories: [...ACTIVE_WORK_HOLD_CATEGORIES],
      }),
    ).toEqual({
      v: ACTIVE_WORK_HEARTBEAT_VERSION,
      intervalMs: ACTIVE_WORK_HEARTBEAT_MAX_INTERVAL_MS,
      categories: [...ACTIVE_WORK_HOLD_CATEGORIES],
    });
  });

  it('uses legacy categories and default interval when omitted', () => {
    expect(
      negotiateActiveWorkHeartbeat({ v: ACTIVE_WORK_HEARTBEAT_VERSION }),
    ).toEqual({
      v: ACTIVE_WORK_HEARTBEAT_VERSION,
      intervalMs: ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
      categories: [...ACTIVE_WORK_LEGACY_HOLD_CATEGORIES],
    });
  });
});

describe('evaluateSessionActiveWork', () => {
  it('reports no holds and no running background tasks for an idle session', () => {
    expect(
      evaluateSessionActiveWork({
        sessionId: SESSION_ID,
        hasActivePrompt: false,
        isTurnRunning: false,
        tasks: [],
      }),
    ).toEqual({
      holds: [],
      hasRunningBackgroundTasks: false,
    });
  });

  it('collects holds across active turns, tasks, notifications, and cron wakeups', () => {
    const monitorTask: WebSocketMonitorTask = {
      id: 'm-1',
      publicId: 'ws-mon-1',
      type: 'monitor_ws',
      status: 'running',
      description: 'ws watch',
      startTime: 1000,
      notified: false,
      executionId: 4,
      completionBehavior: 'notify',
      isBackgrounded: true,
    };
    const bashMonitor = makeBashTask({
      id: 'b-mon',
      publicId: 'bash-mon-1',
      kind: 'monitor',
    });
    const unnotifiedBash = makeBashTask({
      id: 'b-done',
      publicId: 'shell-done',
      status: 'completed',
      notified: false,
    });
    const pausedWorkflow = makeWorkflowTask({
      id: 'w-paused',
      workflowRunId: 'wf-paused',
      status: 'paused',
      notified: true,
    });
    const internalAgent: InternalAgentUnifiedTask = {
      id: 'i-1',
      type: 'internal_agent',
      agentName: 'memory',
      agentType: 'memory',
      prompt: 'extract',
      status: 'running',
      description: 'extract memory',
      startTime: 1000,
      notified: false,
      executionId: 5,
      completionBehavior: 'silent',
      isBackgrounded: true,
      killable: false,
    };
    const videoTask: VideoGenUnifiedTask = {
      id: 'v-1',
      type: 'local_video_gen',
      videoId: 'vid-1',
      prompt: 'clip',
      status: 'running',
      description: 'video',
      startTime: 1000,
      notified: false,
      executionId: 6,
      completionBehavior: 'notify',
      isBackgrounded: true,
    };
    const queuedCommands: QueuedCommand[] = [
      {
        value: 'done',
        mode: 'prompt',
        priority: 'later',
        uuid: 'notif-1',
        commandMode: 'task-notification',
      },
    ];
    const sessionCronTask: CronTask = {
      id: 'cron-1',
      cron: '*/5 * * * *',
      prompt: 'check',
      recurring: true,
      durable: false,
      createdAt: 1000,
    };

    const result = evaluateSessionActiveWork(
      {
        sessionId: SESSION_ID,
        hasActivePrompt: true,
        isTurnRunning: false,
        tasks: [
          makeAgentTask(),
          makeBashTask(),
          bashMonitor,
          unnotifiedBash,
          monitorTask,
          makeWorkflowTask(),
          pausedWorkflow,
          internalAgent,
          videoTask,
        ],
        supersededNotifications: [
          makeAgentTask({
            id: 'a-sup',
            agentId: 'sup-agent',
            status: 'completed',
            notified: false,
          }),
        ],
        queuedCommands,
        cronManager: {
          getLoopStatus: () => ({ pendingWakeup: true, nextFireMs: 5000 }),
          getSessionTasks: () => [sessionCronTask],
        },
      },
      { includeScheduledTasks: true },
    );

    expect(result.hasRunningBackgroundTasks).toBe(true);
    expect(result.holds).toEqual([
      { category: 'session', id: 'session:active-turn' },
      { category: 'agent', id: 'agent-1' },
      { category: 'shell', id: 'shell-1' },
      { category: 'monitor', id: 'bash-mon-1' },
      { category: 'notification', id: 'shell-done' },
      { category: 'monitor', id: 'ws-mon-1' },
      { category: 'workflow', id: 'wf-run-1' },
      { category: 'agent', id: 'i-1' },
      { category: 'session', id: 'video:vid-1' },
      { category: 'notification', id: 'sup-agent' },
      { category: 'notification', id: 'notif-1' },
      { category: 'session', id: 'loop-wakeup' },
      { category: 'session', id: 'scheduled-tasks' },
    ]);
  });

  it('omits scheduled-tasks unless includeScheduledTasks is requested', () => {
    const result = evaluateSessionActiveWork({
      sessionId: SESSION_ID,
      hasActivePrompt: false,
      isTurnRunning: false,
      tasks: [],
      cronManager: {
        getLoopStatus: () => ({ pendingWakeup: false, nextFireMs: null }),
        getSessionTasks: () => [
          {
            id: 'cron-1',
            cron: '*/5 * * * *',
            prompt: 'check',
            recurring: true,
            durable: false,
            createdAt: 1000,
          },
        ],
      },
    });
    expect(result.holds).toEqual([]);
  });

  it('retains a completed agent that is still waiting for a background shell', () => {
    const parkedAgent = makeAgentTask({
      status: 'completed',
      notified: true,
      waitingForBackgroundShell: true,
    });
    const result = evaluateSessionActiveWork({
      sessionId: SESSION_ID,
      hasActivePrompt: false,
      isTurnRunning: false,
      tasks: [parkedAgent],
      isWaitingForBackgroundShell: (task) => task === parkedAgent,
    });
    expect(result.holds).toEqual([{ category: 'agent', id: 'agent-1' }]);
    expect(result.hasRunningBackgroundTasks).toBe(false);
  });

  it('does not hold or mark background running for an idle in-process teammate', () => {
    const idleTeammate = makeAgentTask({
      type: IN_PROCESS_TEAMMATE_TASK_TYPE,
      status: 'running',
      isIdle: true,
      isBackgrounded: true,
    });
    const activeTeammate = makeAgentTask({
      id: 'a-2',
      agentId: 'agent-2',
      type: IN_PROCESS_TEAMMATE_TASK_TYPE,
      status: 'running',
      isIdle: false,
      isBackgrounded: true,
    });

    expect(
      evaluateSessionActiveWork({
        sessionId: SESSION_ID,
        hasActivePrompt: false,
        isTurnRunning: false,
        tasks: [idleTeammate],
      }),
    ).toEqual({ holds: [], hasRunningBackgroundTasks: false });

    expect(
      evaluateSessionActiveWork({
        sessionId: SESSION_ID,
        hasActivePrompt: false,
        isTurnRunning: false,
        tasks: [idleTeammate, activeTeammate],
      }),
    ).toEqual({
      holds: [{ category: 'agent', id: 'agent-2' }],
      hasRunningBackgroundTasks: true,
    });
  });
});

describe('ActiveWorkReporter', () => {
  it('publishes immediately, coalesces change bursts, filters categories, and ticks periodically', async () => {
    vi.useFakeTimers();
    const sent: ActiveWorkSnapshotV1[] = [];
    const send = vi.fn(
      async (method: string, params: Record<string, unknown>) => {
        expect(method).toBe(ACTIVE_WORK_NOTIFICATION_METHOD);
        sent.push(params as unknown as ActiveWorkSnapshotV1);
      },
    );

    let sources: ActiveWorkSource[] = [
      {
        sessionId: SESSION_ID,
        evaluate: () => ({
          hasRunningBackgroundTasks: true,
          holds: [
            { category: 'agent', id: 'a1' },
            { category: 'shell', id: 's1' },
          ],
        }),
      },
    ];

    const reporter = new ActiveWorkReporter(send, () => sources, 5_000, [
      'agent',
    ]);
    await Promise.resolve();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({
      v: 1,
      seq: 1,
      sessions: [
        {
          sessionId: SESSION_ID,
          hasRunningBackgroundTasks: true,
          holds: [{ category: 'agent', id: 'a1' }],
        },
      ],
    });

    sources = [];
    reporter.notifyChanged();
    reporter.notifyChanged();
    reporter.notifyChanged();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual({ v: 1, seq: 2, sessions: [] });

    await vi.advanceTimersByTimeAsync(5_000);
    expect(sent).toHaveLength(3);
    expect(sent[2].seq).toBe(3);

    await reporter.flush();
    expect(sent).toHaveLength(4);
    expect(sent[3].seq).toBe(4);

    reporter.dispose();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent).toHaveLength(4);
  });

  it('skips publishing when source collection throws instead of sending partial state', async () => {
    const send = vi.fn(async () => {});
    const reporter = new ActiveWorkReporter(
      send,
      () => {
        throw new Error('transient failure');
      },
      5_000,
      ACTIVE_WORK_HOLD_CATEGORIES,
    );
    await reporter.flush();
    expect(send).not.toHaveBeenCalled();
    reporter.dispose();
  });

  it('abandons the snapshot instead of truncating when live sessions exceed the cap', async () => {
    const send = vi.fn(async () => {});
    const oversizedSources: ActiveWorkSource[] = Array.from(
      { length: ACTIVE_WORK_MAX_SNAPSHOT_SESSIONS + 1 },
      (_, index) => ({
        sessionId: `session-${index}`,
        evaluate: () => ({ holds: [], hasRunningBackgroundTasks: false }),
      }),
    );
    const reporter = new ActiveWorkReporter(
      send,
      () => oversizedSources,
      5_000,
      ACTIVE_WORK_HOLD_CATEGORIES,
    );
    await reporter.flush();
    expect(send).not.toHaveBeenCalled();
    reporter.dispose();
  });
});
