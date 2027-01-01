/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import supertest from 'supertest';
import type {
  ServeSessionStatsStatus,
  ServeSessionTasksStatus,
} from '@qwen-code/acp-bridge/status';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import {
  computeSessionStatsEtag,
  computeSessionTasksEtag,
} from './session-status-etag.js';
import { createServeApp } from '../server.js';
import { getServeAppLifecycle } from '../serve-app-lifecycle.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import type { DaemonWorkspaceService } from '../workspace-service/index.js';
import type {
  OutgoingSubSessionTask,
  SubSessionLauncher,
} from '../create-sub-session.js';
import { DeviceFlowRegistry } from '../auth/device-flow.js';

function makeStats(
  overrides: Partial<ServeSessionStatsStatus> = {},
): ServeSessionStatsStatus {
  return {
    v: 1,
    sessionId: 'sess-1',
    workspaceCwd: '/work/demo',
    sessionStartTimeMs: 1_700_000_000_000,
    durationMs: 1_000,
    promptCount: 2,
    models: {
      'qwen-max': {
        api: { totalRequests: 2, totalErrors: 0, totalLatencyMs: 800 },
        tokens: {
          prompt: 400,
          candidates: 120,
          total: 520,
          cached: 100,
          thoughts: 0,
        },
      },
    },
    sources: [],
    tools: {
      totalCalls: 1,
      totalSuccess: 1,
      totalFail: 0,
      totalDurationMs: 50,
      byName: {},
    },
    files: { totalLinesAdded: 10, totalLinesRemoved: 2 },
    skills: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
    ...overrides,
  };
}

function makeTasks(
  overrides: Partial<ServeSessionTasksStatus> = {},
): ServeSessionTasksStatus {
  return {
    v: 1,
    sessionId: 'sess-1',
    now: 1_700_000_005_000,
    tasks: [
      {
        kind: 'shell',
        id: 'shell-1',
        label: 'npm run dev',
        description: 'dev server',
        status: 'running',
        startTime: 1_700_000_000_000,
        runtimeMs: 5_000,
        command: 'npm run dev',
        cwd: '/work/demo',
      },
      {
        kind: 'shell',
        id: 'shell-done',
        label: 'echo ok',
        description: 'completed cmd',
        status: 'completed',
        startTime: 1_700_000_000_000,
        endTime: 1_700_000_002_000,
        runtimeMs: 2_000,
        command: 'echo ok',
        cwd: '/work/demo',
      },
    ],
    scheduledTasks: [],
    ...overrides,
  };
}

describe('session-status-etag digest stability', () => {
  it('keeps stats ETag stable across durationMs ticks and invalidates on semantic changes', () => {
    const t1 = computeSessionStatsEtag(makeStats({ durationMs: 1_000 }));
    const t2 = computeSessionStatsEtag(makeStats({ durationMs: 95_000 }));
    expect(t1).toMatch(/^W\/"ss-[A-Za-z0-9_-]{22}"$/);
    expect(t2).toBe(t1);

    const changedPrompt = computeSessionStatsEtag(
      makeStats({ durationMs: 95_000, promptCount: 3 }),
    );
    expect(changedPrompt).not.toBe(t1);

    const changedFiles = computeSessionStatsEtag(
      makeStats({ files: { totalLinesAdded: 11, totalLinesRemoved: 2 } }),
    );
    expect(changedFiles).not.toBe(t1);
  });

  it('keeps tasks ETag stable across now ticks while invalidating on running runtimeMs, state or settled runtime changes', () => {
    const base = makeTasks({ now: 1_700_000_005_000 });
    const subSessions = [
      { endTime: undefined, runtimeMs: 5_000 },
      { endTime: 1_700_000_003_000, runtimeMs: 3_000 },
    ];
    const etagBase = computeSessionTasksEtag({
      ...base,
      subSessions,
    });
    expect(etagBase).toMatch(/^W\/"st-[A-Za-z0-9_-]{22}"$/);

    // Wall-clock now and a running sub-session's runtime tick stay stable.
    expect(
      computeSessionTasksEtag({
        ...base,
        now: 1_700_000_025_000,
        subSessions: [
          { endTime: undefined, runtimeMs: 25_000 },
          { endTime: 1_700_000_003_000, runtimeMs: 3_000 },
        ],
      }),
    ).toBe(etagBase);

    // A running task's runtimeMs advance invalidates ETag so a remount cannot
    // anchor cached elapsed-time state to a stale 304 replay.
    const runningAdvanced = makeTasks({
      now: 1_700_000_025_000,
      tasks: [{ ...base.tasks[0]!, runtimeMs: 25_000 }, base.tasks[1]!],
    });
    expect(
      computeSessionTasksEtag({
        ...runningAdvanced,
        subSessions,
      }),
    ).not.toBe(etagBase);

    // Completing the running task (status + endTime) immediately invalidates ETag,
    // with identical subSessions so only the task transition differs.
    const completed = makeTasks({
      now: 1_700_000_025_000,
      tasks: [
        {
          ...base.tasks[0]!,
          status: 'completed',
          endTime: 1_700_000_025_000,
          runtimeMs: 25_000,
        },
        base.tasks[1]!,
      ],
    });
    expect(
      computeSessionTasksEtag({
        ...completed,
        subSessions,
      }),
    ).not.toBe(etagBase);

    // Varying only sub-session state (running -> settled) invalidates ETag.
    expect(
      computeSessionTasksEtag({
        ...base,
        subSessions: [
          { endTime: 1_700_000_025_000, runtimeMs: 25_000 },
          { endTime: 1_700_000_003_000, runtimeMs: 3_000 },
        ],
      }),
    ).not.toBe(etagBase);

    // Changing a settled task's runtimeMs invalidates ETag.
    const changedSettled = makeTasks({
      tasks: [base.tasks[0]!, { ...base.tasks[1]!, runtimeMs: 2_500 }],
    });
    expect(
      computeSessionTasksEtag({
        ...changedSettled,
        subSessions,
      }),
    ).not.toBe(etagBase);
  });
});

describe('GET /session/:id/stats and GET /session/:id/tasks conditional ETag HTTP routes', () => {
  function mountApp(
    getStats: (sessionId: string) => Promise<ServeSessionStatsStatus>,
    getTasks: (sessionId: string) => Promise<ServeSessionTasksStatus>,
  ) {
    const bridge = {
      hasSession: (id: string) => id === 'sess-1',
      getSessionOwner: (id: string) =>
        id === 'sess-1' ? '/work/demo' : undefined,
      getSessionStatsStatus: getStats,
      getSessionTasksStatus: getTasks,
      getDaemonStatusSnapshot: () => ({
        limits: {
          maxSessions: 128,
          maxPendingPromptsPerSession: 5,
          eventRingSize: 8000,
          eventRingMaxBytes: 8 * 1024 * 1024,
          compactedReplayMaxBytes: 4 * 1024 * 1024,
          maxJournalEvents: 10_000,
          maxJournalBytes: 8 * 1024 * 1024,
          journalGrowth: null,
          channelIdleTimeoutMs: 0,
          sessionIdleTimeoutMs: 1_800_000,
        },
        sessionCount: 1,
        pendingPermissionCount: 0,
        channelLive: true,
        permissionPolicy: 'first-responder' as const,
        sessions: [],
      }),
      isChannelLive: () => true,
      lastActivityAt: null,
      shutdown: async () => {},
    } as unknown as AcpSessionBridge;

    const workspace = {
      workspaceCwd: '/work/demo',
    } as unknown as DaemonWorkspaceService;

    const deviceFlowRegistry = new DeviceFlowRegistry({
      events: { publish: () => {} },
      resolveProvider: () => undefined,
      scheduleInterval: () =>
        ({ ref: () => {}, unref: () => {} }) as unknown as ReturnType<
          typeof setInterval
        >,
      clearScheduledInterval: () => {},
    });

    return createServeApp(
      {
        hostname: '127.0.0.1',
        port: 4170,
        mode: 'http-bridge',
        workspace: '/work/demo',
        maxRegisteredWorkspaces: 1,
        eventRingMaxBytes: 8 * 1024 * 1024,
      },
      undefined,
      { bridge, workspace, deviceFlowRegistry },
    );
  }

  it('returns 200 -> 304 -> 200 for /session/:id/stats and omits ETag on 404', async () => {
    let stats = makeStats({ durationMs: 1_000, promptCount: 2 });
    const app = mountApp(
      async (sessionId) => {
        if (sessionId !== 'sess-1') throw new SessionNotFoundError(sessionId);
        return stats;
      },
      async () => makeTasks(),
    );
    const host = '127.0.0.1:4170';

    try {
      const first = await supertest(app)
        .get('/session/sess-1/stats')
        .set('Host', host);
      expect(first.status).toBe(200);
      expect(first.headers['etag']).toMatch(/^W\/"ss-/);
      expect(first.headers['cache-control']).toBe('private, no-cache');
      expect(first.body.promptCount).toBe(2);

      // Wall-clock durationMs advances, semantic stats unchanged -> 304.
      stats = makeStats({ durationMs: 42_000, promptCount: 2 });
      const second = await supertest(app)
        .get('/session/sess-1/stats')
        .set('Host', host)
        .set('If-None-Match', first.headers['etag']);
      expect(second.status).toBe(304);
      expect(second.text).toBe('');
      expect(second.headers['etag']).toBe(first.headers['etag']);
      expect(second.headers['cache-control']).toBe('private, no-cache');

      // Semantic stats change -> 200 with new ETag.
      stats = makeStats({ durationMs: 46_000, promptCount: 3 });
      const third = await supertest(app)
        .get('/session/sess-1/stats')
        .set('Host', host)
        .set('If-None-Match', first.headers['etag']);
      expect(third.status).toBe(200);
      expect(third.body.promptCount).toBe(3);
      expect(third.headers['etag']).not.toBe(first.headers['etag']);

      // Missing session stays 404 without our stats ETag or private, no-cache.
      const missing = await supertest(app)
        .get('/session/unknown/stats')
        .set('Host', host);
      expect(missing.status).toBe(404);
      expect(missing.headers['etag'] ?? '').not.toMatch(/^W\/"ss-/);
      expect(missing.headers['cache-control']).not.toBe('private, no-cache');
    } finally {
      await getServeAppLifecycle(app).close();
    }
  });

  it('returns a fresh snapshot when only the video output changes', async () => {
    const tasks = makeTasks({
      tasks: [],
      videoTasks: [
        {
          sessionId: 'sess-1',
          taskId: 'vid_1',
          toolCallId: 'call',
          createdAt: 1000,
          operation: 'frames',
          phase: 'downloading',
          active: true,
          canRetry: false,
          outputs: [
            { role: 'video', state: 'pending' },
            { role: 'lastFrame', state: 'pending' },
          ],
        },
      ],
    });
    const app = mountApp(
      async () => makeStats(),
      async () => tasks,
    );
    const host = '127.0.0.1:4170';
    const read = () =>
      supertest(app).get('/session/sess-1/tasks').set('Host', host);
    try {
      const first = await read().expect(200);
      expect(first.body.videoTasks).toEqual(tasks.videoTasks);
      await read().set('If-None-Match', first.headers['etag']).expect(304);
      tasks.videoTasks![0]!.outputs[0] = {
        role: 'video',
        state: 'registered',
        workspacePath: 'generated-videos/vid_1.mp4',
      };
      const updated = await read()
        .set('If-None-Match', first.headers['etag'])
        .expect(200);
      expect(updated.body.videoTasks).toEqual(tasks.videoTasks);
    } finally {
      await getServeAppLifecycle(app).close();
    }
  });

  it('returns 200 -> 304 -> 200 for /session/:id/tasks across wall-clock ticks and state transitions', async () => {
    let tasks = makeTasks({ now: 1_700_000_005_000 });
    let outgoing: OutgoingSubSessionTask[] = [
      {
        id: 'kid',
        sessionId: 'kid',
        workspaceCwd: '/work/demo',
        label: 'child launch',
        status: 'running',
        startTime: 1_700_000_000_000,
        byPerson: false,
        waitingForInput: false,
      },
    ];
    const app = mountApp(
      async () => makeStats(),
      async () => tasks,
    );
    (
      app.locals as {
        subSessionLauncherFor?: () => Partial<SubSessionLauncher> | undefined;
      }
    ).subSessionLauncherFor = () => ({
      listOutgoing: () => outgoing,
    });
    const host = '127.0.0.1:4170';

    try {
      const first = await supertest(app)
        .get('/session/sess-1/tasks?includeSubSessions=true')
        .set('Host', host);
      expect(first.status).toBe(200);
      expect(first.headers['etag']).toMatch(/^W\/"st-/);
      expect(first.headers['cache-control']).toBe('private, no-cache');
      expect(first.body.subSessions[0].status).toBe('running');

      // Wall-clock now and running sub-session runtimeMs advance -> 304.
      tasks = makeTasks({ now: 1_700_000_020_000 });
      const second = await supertest(app)
        .get('/session/sess-1/tasks?includeSubSessions=true')
        .set('Host', host)
        .set('If-None-Match', first.headers['etag']);
      expect(second.status).toBe(304);
      expect(second.text).toBe('');
      expect(second.headers['etag']).toBe(first.headers['etag']);

      // A running task's runtimeMs advance -> fresh 200 with the new baseline.
      tasks = makeTasks({
        now: 1_700_000_020_500,
        tasks: [{ ...tasks.tasks[0]!, runtimeMs: 20_000 }, tasks.tasks[1]!],
      });
      const advanced = await supertest(app)
        .get('/session/sess-1/tasks?includeSubSessions=true')
        .set('Host', host)
        .set('If-None-Match', first.headers['etag']);
      expect(advanced.status).toBe(200);
      expect(advanced.body.tasks[0].runtimeMs).toBe(20_000);
      expect(advanced.headers['etag']).not.toBe(first.headers['etag']);

      // Task transitions to completed -> 200 with updated ETag.
      tasks = makeTasks({
        now: 1_700_000_025_000,
        tasks: [
          {
            ...tasks.tasks[0]!,
            status: 'completed',
            endTime: 1_700_000_025_000,
            runtimeMs: 25_000,
          },
          tasks.tasks[1]!,
        ],
      });
      const third = await supertest(app)
        .get('/session/sess-1/tasks?includeSubSessions=true')
        .set('Host', host)
        .set('If-None-Match', advanced.headers['etag']);
      expect(third.status).toBe(200);
      expect(third.body.tasks[0].status).toBe('completed');
      expect(third.headers['etag']).not.toBe(advanced.headers['etag']);

      // Sub-session state change alone (running -> completed) -> 200 with new ETag.
      outgoing = [
        {
          ...outgoing[0]!,
          status: 'completed',
          endTime: 1_700_000_030_000,
        },
      ];
      const fourth = await supertest(app)
        .get('/session/sess-1/tasks?includeSubSessions=true')
        .set('Host', host)
        .set('If-None-Match', third.headers['etag']);
      expect(fourth.status).toBe(200);
      expect(fourth.body.subSessions[0].status).toBe('completed');
      expect(fourth.headers['etag']).not.toBe(third.headers['etag']);
    } finally {
      await getServeAppLifecycle(app).close();
    }
  });
});
