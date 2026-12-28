/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '@qwen-code/acp-protocol/child/methods.js';
import {
  TaskRegistry,
  type AgentUnifiedTask,
  type BashUnifiedTask,
  type CronTask,
  type VideoGenUnifiedTask,
  type WorkflowRunSnapshot,
  type WorkflowUnifiedTask,
} from '@qwen-code/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createSessionTaskController,
  projectAgentTask,
  projectCronTask,
  projectVideoTask,
  projectWorkflowTask,
  readShellTaskRuntime,
  wakeupTaskIdForSession,
  type CronWakeupDetails,
  type SessionCronManagerLike,
  type SessionTasksHost,
} from './session-tasks.js';

const SID = '11111111-1111-4111-8111-11111111111a';
const OTHER_SID = '22222222-2222-4222-8222-22222222222b';
const NOW = 1_700_000_010_000;
const tempDirs: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'qwen-session-tasks-edge-'));
  tempDirs.push(dir);
  return dir;
}

function makeBash(overrides: Partial<BashUnifiedTask> = {}): BashUnifiedTask {
  return {
    id: 'b-1',
    publicId: '777',
    sessionId: SID,
    type: 'local_bash',
    kind: 'bash',
    status: 'running',
    description: 'Run command',
    command: 'echo hi',
    startTime: NOW - 5_000,
    notified: false,
    executionId: 1,
    completionBehavior: 'notify',
    isBackgrounded: true,
    output: 'output\n',
    ...overrides,
  };
}

function makeAgent(
  overrides: Partial<AgentUnifiedTask> = {},
): AgentUnifiedTask {
  return {
    id: 'a-e1',
    publicId: 't-1',
    sessionId: SID,
    type: 'local_agent',
    status: 'running',
    description: 'Inspect auth layer',
    startTime: NOW - 3_000,
    notified: false,
    executionId: 10,
    completionBehavior: 'notify',
    agentId: 'e1',
    agentName: 'explore',
    agentType: 'explore',
    prompt: 'Inspect auth',
    isBackgrounded: true,
    taskId: 't-1',
    ...overrides,
  };
}

function makeWorkflow(
  overrides: Partial<WorkflowUnifiedTask> = {},
): WorkflowUnifiedTask {
  return {
    id: 'wf-task-1',
    publicId: 'wf-task-1',
    sessionId: SID,
    type: 'local_workflow',
    status: 'running',
    description: 'Workflow run',
    startTime: NOW - 8_000,
    notified: false,
    executionId: 20,
    completionBehavior: 'notify',
    workflowRunId: 'wf_run_1',
    workflowName: 'deploy',
    title: 'Deploy',
    scriptPath: '/repo/.qwen/workflows/deploy.js',
    transcriptDir: '/repo/.qwen/sessions/sid/workflows/runs/wf_run_1',
    phases: [{ title: 'Plan' }, { title: 'Verify' }],
    progress: [
      { type: 'workflow_phase', index: 1, title: 'Plan' },
      { type: 'workflow_phase', index: 2, title: 'Verify' },
      {
        type: 'workflow_agent',
        index: 1,
        label: 'Planner',
        phaseTitle: 'Plan',
        state: 'done',
      },
    ],
    logs: [],
    agentCount: 1,
    totalTokens: 100,
    totalToolCalls: 1,
    ...overrides,
  };
}

function makeSnapshot(
  overrides: Partial<WorkflowRunSnapshot> = {},
): WorkflowRunSnapshot {
  return {
    version: 1,
    sessionId: SID,
    runId: 'wf_hist_1',
    taskId: 'wf-hist-1',
    workflowName: 'deploy',
    title: 'Deploy',
    summary: 'Previous deploy',
    status: 'completed',
    startTime: NOW - 60_000,
    endTime: NOW - 40_000,
    scriptPath: '/repo/.qwen/workflows/deploy.js',
    transcriptDir: '/repo/.qwen/sessions/sid/workflows/runs/wf_hist_1',
    phases: [{ title: 'Plan' }],
    progress: [],
    agentCount: 1,
    totalTokens: 200,
    totalToolCalls: 1,
    logs: [],
    ...overrides,
  };
}

function makeEnv(overrides: Partial<SessionTasksHost> = {}) {
  const registry = new TaskRegistry();
  const afterResponseSent = vi.fn();
  const stopTask = vi.fn(async (_sid: string, targetId: string) => {
    const task = registry.getByPublicId(targetId) ?? registry.get(targetId);
    const parkedAgent =
      task?.type === 'local_agent' &&
      registry.isWaitingForBackgroundShell(task);
    if (task && (task.status === 'running' || parkedAgent)) {
      registry.update(task.id, { status: 'killed', endTime: NOW });
    }
    return { afterResponseSent };
  });
  let wakeup: CronWakeupDetails | null = null;
  let sessionCron: CronTask[] = [];
  const cronManager: SessionCronManagerLike = {
    getSessionTasks: () => [...sessionCron],
    getWakeupDetails: () => wakeup,
    removeTasks: vi.fn(async (ids: string[]) => {
      sessionCron = sessionCron.filter((t) => !ids.includes(t.id));
    }),
    cancelWakeup: vi.fn(() => {
      if (!wakeup) return false;
      wakeup = null;
      return true;
    }),
    listTasks: vi.fn(async () => []),
  };
  const controller = createSessionTaskController({
    isLive: (id) => id === SID,
    getTaskRegistry: (id) => (id === SID ? registry : undefined),
    getCronManager: (id) => (id === SID ? cronManager : undefined),
    getWorkspaceCwd: () => '/repo',
    getProjectRoot: () => '/repo',
    isTrusted: () => true,
    isWorkflowsEnabled: () => true,
    listWorkflowRunSnapshots: async () => [],
    stopTask,
    now: () => NOW,
    ...overrides,
  });
  const map = new Map(controller.handlers());
  return {
    controller,
    registry,
    cronManager,
    stopTask,
    afterResponseSent,
    setWakeup: (next: CronWakeupDetails | null) => {
      wakeup = next;
    },
    setSessionCron: (next: CronTask[]) => {
      sessionCron = next;
    },
    callTasks: (params: Record<string, unknown>) =>
      map.get(SERVE_STATUS_EXT_METHODS.sessionTasks)!(params),
    callRuntime: (params: Record<string, unknown>) =>
      map.get(SERVE_STATUS_EXT_METHODS.sessionTaskRuntime)!(params),
    callCancel: (params: Record<string, unknown>) =>
      map.get(SERVE_CONTROL_EXT_METHODS.sessionTaskCancel)!(params),
  };
}

describe('agent wire identity, labels, and lineage (R1-2, R1-26, R1-27)', () => {
  it('emits agentId as wire id so nested subagents match parentAgentId and carry parentName/depth', async () => {
    const env = makeEnv();
    env.registry.register(
      makeAgent({
        id: 'a-e1',
        publicId: 't-1',
        agentId: 'e1',
        agentName: 'explore',
        agentType: 'explore',
        description: 'Find auth files',
        startTime: NOW - 5_000,
      }),
    );
    env.registry.register(
      makeAgent({
        id: 'a-e2',
        publicId: 't-2',
        agentId: 'e2',
        agentName: 'explore',
        agentType: 'explore',
        ownerAgentId: 'e1',
        description: 'Check token parser',
        startTime: NOW - 4_000,
      }),
    );
    env.registry.register(
      makeAgent({
        id: 'a-e3',
        publicId: 't-3',
        agentId: 'e3',
        agentName: 'Deep Reviewer',
        agentType: 'reviewer',
        ownerAgentId: 'e2',
        description: 'Audit JWT',
        startTime: NOW - 3_000,
      }),
    );

    const res = await env.callTasks({ sessionId: SID });
    const tasks = res['tasks'] as Array<Record<string, unknown>>;
    expect(tasks).toHaveLength(3);
    const [parent, child, grandchild] = tasks as [
      Record<string, unknown>,
      Record<string, unknown>,
      Record<string, unknown>,
    ];

    expect(parent['id']).toBe('e1');
    expect(parent['label']).toBe('explore: Find auth files');
    expect('depth' in parent).toBe(false);

    expect(child['id']).toBe('e2');
    expect(child['parentAgentId']).toBe(parent['id']);
    expect(child['parentName']).toBe('explore');
    expect(child['depth']).toBe(1);
    expect(child['label']).toBe('explore: Check token parser');

    expect(grandchild['id']).toBe('e3');
    expect(grandchild['parentAgentId']).toBe(child['id']);
    expect(grandchild['parentName']).toBe('explore');
    expect(grandchild['depth']).toBe(2);
    expect(grandchild['label']).toBe('Deep Reviewer');
  });

  it('keeps explicit projectAgentTask lineage parameters when provided directly', () => {
    const projected = projectAgentTask(
      makeAgent({ ownerAgentId: 'e1', description: 'Scan billing' }),
      NOW,
      { parentName: 'explore', depth: 1 },
    );
    expect(projected).toMatchObject({
      id: 'e1',
      label: 'explore: Scan billing',
      parentAgentId: 'e1',
      parentName: 'explore',
      depth: 1,
    });
  });
});

describe('PID collision isolation for shell tasks (R1-3)', () => {
  it('emits distinct task.id wire ids when two bash tasks share a reused publicId and targets the older task accurately', async () => {
    const env = makeEnv();
    env.registry.register(
      makeBash({
        id: 'b-777',
        publicId: '777',
        status: 'completed',
        endTime: NOW - 3_000,
        command: 'echo old',
        output: 'OLD-OUTPUT\n',
        startTime: NOW - 6_000,
      }),
    );
    env.registry.register(
      makeBash({
        id: 'b-777-telemetry-2',
        publicId: '777',
        status: 'running',
        command: 'echo new',
        output: 'NEW-OUTPUT\n',
        startTime: NOW - 2_000,
      }),
    );

    const tasksRes = await env.callTasks({ sessionId: SID });
    const tasks = tasksRes['tasks'] as Array<Record<string, unknown>>;
    expect(tasks.map((t) => `${t['id']}:${t['command']}`)).toEqual([
      'b-777:echo old',
      'b-777-telemetry-2:echo new',
    ]);

    const oldRuntime = await env.callRuntime({
      sessionId: SID,
      taskId: 'b-777',
    });
    expect(oldRuntime['runtime']).toMatchObject({ outputTail: 'OLD-OUTPUT' });

    const cancelOld = await env.callCancel({
      sessionId: SID,
      taskId: 'b-777',
      taskKind: 'shell',
    });
    expect(cancelOld).toEqual({
      cancelled: false,
      reason: 'not_running',
      status: 'completed',
    });
    expect(env.stopTask).not.toHaveBeenCalled();
    expect(env.registry.get('b-777-telemetry-2')?.status).toBe('running');
  });
});

describe('workflow progress, error terminal counting, history cap, and gates (R1-4, R1-5, R1-7, R1-14, R1-15, R1-17, R1-18, R1-28)', () => {
  it('derives currentPhase from active workflow_agent instead of last pre-seeded phase and counts error agents as completed', () => {
    const runningInPlan = projectWorkflowTask(makeWorkflow(), SID, NOW);
    expect(runningInPlan['currentPhase']).toBe('Plan');

    const seededOnly = projectWorkflowTask(
      makeWorkflow({
        progress: [
          { type: 'workflow_phase', index: 1, title: 'Plan' },
          { type: 'workflow_phase', index: 2, title: 'Verify' },
        ],
        agentCount: 0,
      }),
      SID,
      NOW,
    );
    expect(seededOnly['currentPhase']).toBeNull();

    const withErrorAgent = projectWorkflowTask(
      makeWorkflow({
        progress: [
          {
            type: 'workflow_agent',
            index: 1,
            label: 'A1',
            phaseTitle: 'Plan',
            state: 'done',
          },
          {
            type: 'workflow_agent',
            index: 2,
            label: 'A2',
            phaseTitle: 'Verify',
            state: 'error',
            error: 'timeout',
          },
        ],
        agentCount: 2,
      }),
      SID,
      NOW,
    );
    expect(withErrorAgent['currentPhase']).toBe('Verify');
    expect(withErrorAgent['agentsDispatched']).toBe(2);
    expect(withErrorAgent['agentsCompleted']).toBe(2);
  });

  it('caps retained historical workflow snapshots at 30 newest entries', async () => {
    const manySnapshots = Array.from({ length: 40 }, (_, i) =>
      makeSnapshot({
        runId: `wf_hist_${i + 1}`,
        startTime: NOW - (50 - i) * 1_000,
        endTime: NOW - (50 - i) * 1_000 + 500,
      }),
    );
    const env = makeEnv({
      listWorkflowRunSnapshots: async () => manySnapshots,
    });
    const res = await env.callTasks({ sessionId: SID, includeWorkflows: true });
    const tasks = res['tasks'] as Array<Record<string, unknown>>;
    expect(tasks).toHaveLength(30);
    // Newest 30 retained (wf_hist_11 .. wf_hist_40), sorted ascending by startTime
    expect(tasks[0]!['id']).toBe('wf_hist_11');
    expect(tasks[29]!['id']).toBe('wf_hist_40');
  });

  it('reads real on-disk snapshots via default listWorkflowRunSnapshots fallback and swallows read rejections', async () => {
    const projectRoot = await makeTempDir();
    const runDir = join(
      projectRoot,
      '.qwen',
      'sessions',
      SID,
      'workflows',
      'runs',
      'wf_disk_1',
    );
    await mkdir(runDir, { recursive: true });
    await writeFile(
      join(runDir, 'snapshot.json'),
      JSON.stringify(
        makeSnapshot({
          runId: 'wf_disk_1',
          transcriptDir: runDir,
        }),
      ),
      'utf8',
    );

    const diskEnv = makeEnv({
      getWorkspaceCwd: () => projectRoot,
      getProjectRoot: () => projectRoot,
      getLiveTranscriptPath: () => undefined,
      listWorkflowRunSnapshots: undefined,
    });
    const diskRes = await diskEnv.callTasks({
      sessionId: SID,
      includeWorkflows: true,
    });
    expect(
      (diskRes['tasks'] as Array<Record<string, unknown>>).map((t) => t['id']),
    ).toEqual(['wf_disk_1']);

    const rejectEnv = makeEnv({
      listWorkflowRunSnapshots: async () => {
        throw new Error('EACCES');
      },
    });
    rejectEnv.registry.register(makeBash({ id: 'b-live' }));
    const rejectRes = await rejectEnv.callTasks({
      sessionId: SID,
      includeWorkflows: true,
    });
    expect(
      (rejectRes['tasks'] as Array<Record<string, unknown>>).map(
        (t) => t['id'],
      ),
    ).toEqual(['b-live']);
  });

  it('enforces includeWorkflows default-off, trust, env kill switch, and isWorkflowToolAvailable gates', async () => {
    const listSpy = vi.fn(async () => [makeSnapshot()]);
    const env = makeEnv({ listWorkflowRunSnapshots: listSpy });
    env.registry.register(makeWorkflow());

    expect((await env.callTasks({ sessionId: SID }))['tasks']).toEqual([]);
    expect(
      (await env.callTasks({ sessionId: SID, includeWorkflows: false }))[
        'tasks'
      ],
    ).toEqual([]);
    expect(listSpy).not.toHaveBeenCalled();

    const disabledEnv = makeEnv({
      isWorkflowsEnabled: () => false,
      listWorkflowRunSnapshots: listSpy,
    });
    disabledEnv.registry.register(makeWorkflow());
    expect(
      (await disabledEnv.callTasks({ sessionId: SID, includeWorkflows: true }))[
        'tasks'
      ],
    ).toEqual([]);
    expect(
      await disabledEnv.callCancel({
        sessionId: SID,
        taskId: 'wf_run_1',
        taskKind: 'workflow',
      }),
    ).toEqual({ cancelled: false, reason: 'disabled' });

    const toolUnavailableEnv = makeEnv({
      isWorkflowToolAvailable: () => false,
      listWorkflowRunSnapshots: listSpy,
    });
    toolUnavailableEnv.registry.register(makeWorkflow());
    expect(
      (
        await toolUnavailableEnv.callTasks({
          sessionId: SID,
          includeWorkflows: true,
        })
      )['tasks'],
    ).toEqual([]);
    expect(
      await toolUnavailableEnv.callCancel({
        sessionId: SID,
        taskId: 'wf_run_1',
        taskKind: 'workflow',
      }),
    ).toEqual({ cancelled: false, reason: 'disabled' });

    vi.stubEnv('QWEN_CODE_DISABLE_WORKFLOWS', '1');
    const envDisabled = makeEnv({
      isWorkflowsEnabled: undefined,
      listWorkflowRunSnapshots: listSpy,
    });
    envDisabled.registry.register(makeWorkflow());
    expect(
      (await envDisabled.callTasks({ sessionId: SID, includeWorkflows: true }))[
        'tasks'
      ],
    ).toEqual([]);
    vi.unstubAllEnvs();

    // Worktree accept path: projectRoot !== cwd and both are trusted
    const worktreeListSpy = vi.fn(async () => [makeSnapshot()]);
    const worktreeEnv = makeEnv({
      getWorkspaceCwd: () => '/repo/worktree',
      getProjectRoot: () => '/repo',
      isTrusted: (dir) => dir === '/repo/worktree' || dir === '/repo',
      listWorkflowRunSnapshots: worktreeListSpy,
    });
    worktreeEnv.registry.register(makeWorkflow());
    const wtTasks = await worktreeEnv.callTasks({
      sessionId: SID,
      includeWorkflows: true,
    });
    expect(
      (wtTasks['tasks'] as Array<Record<string, unknown>>).map((t) => t['id']),
    ).toEqual(['wf_hist_1', 'wf_run_1']);
    expect(worktreeListSpy).toHaveBeenCalledTimes(1);
    expect(
      await worktreeEnv.callCancel({
        sessionId: SID,
        taskId: 'wf_run_1',
        taskKind: 'workflow',
      }),
    ).toEqual({ cancelled: true, status: 'cancelled' });
  });
});

describe('runtime freshness, large-buffer tail, video tasks, cron/wakeup, and validation (R1-16, R1-19, R1-21..25, R1-30..32, R1-34)', () => {
  it('computes outputModifiedAt and clamps outputAgeMs for past and future mtimes', async () => {
    const dir = await makeTempDir();
    const pastFile = join(dir, 'past.output');
    const futureFile = join(dir, 'future.output');
    await writeFile(pastFile, 'hello\n', 'utf8');
    await writeFile(futureFile, 'world\n', 'utf8');

    const pastTime = new Date(NOW - 5_000);
    const futureTime = new Date(NOW + 5_000);
    await utimes(pastFile, pastTime, pastTime);
    await utimes(futureFile, futureTime, futureTime);

    const pastRuntime = await readShellTaskRuntime(
      makeBash({ outputPath: pastFile, output: '' }),
      NOW,
    );
    expect(pastRuntime['outputModifiedAt']).toBe(NOW - 5_000);
    expect(pastRuntime['outputAgeMs']).toBe(5_000);

    const futureRuntime = await readShellTaskRuntime(
      makeBash({ outputPath: futureFile, output: '' }),
      NOW,
    );
    expect(futureRuntime['outputModifiedAt']).toBe(NOW + 5_000);
    expect(futureRuntime['outputAgeMs']).toBe(0);
  });

  it('slices large in-memory output suffix without allocating a full-output Buffer', async () => {
    const largeOutput = 'a'.repeat(200_000) + 'TAIL-END';
    const runtime = await readShellTaskRuntime(
      makeBash({ outputPath: undefined, output: largeOutput }),
      NOW,
      { tailBytes: 16 },
    );
    expect(runtime['outputBytes']).toBe(Buffer.byteLength(largeOutput, 'utf8'));
    expect(runtime['outputTail']).toBe('aaaaaaaaTAIL-END');
    expect(runtime['outputTailTruncated']).toBe(true);
  });

  it('surfaces VideoGenUnifiedTask in videoTasks (not tasks) and maps all video phases', async () => {
    const env = makeEnv();
    const videoBase: VideoGenUnifiedTask = {
      id: 'vid-1',
      publicId: 'video-1',
      sessionId: SID,
      type: 'local_video_gen',
      status: 'running',
      serverStatus: 'queued',
      description: 'Render clip',
      startTime: NOW - 1_000,
      notified: false,
      executionId: 77,
      completionBehavior: 'notify',
      videoId: 'v-1',
      prompt: 'Render clip',
      isBackgrounded: true,
    };
    env.registry.register(videoBase);

    const res = await env.callTasks({ sessionId: SID });
    expect(res['tasks']).toEqual([]);
    expect(res['videoTasks']).toEqual([
      expect.objectContaining({
        taskId: 'vid-1',
        phase: 'queued',
        active: true,
        outputs: [],
      }),
    ]);

    expect(
      projectVideoTask({ ...videoBase, serverStatus: 'in_progress' }, SID),
    ).toMatchObject({ phase: 'running', active: true });
    expect(
      projectVideoTask({ ...videoBase, status: 'failed', error: 'quota' }, SID),
    ).toMatchObject({ phase: 'failed', active: false, error: 'quota' });
    expect(
      projectVideoTask({ ...videoBase, status: 'killed' }, SID),
    ).toMatchObject({ phase: 'failed', active: false });
  });

  it('anchors cron nextRunAt at lastFiredAt/createdAt to preserve overdue fires and invalidates wakeup createdAt on reschedule/prompt change/uppercase cleanup', async () => {
    const overdueCron = projectCronTask(
      {
        id: 'cron-overdue',
        cron: '*/5 * * * *',
        prompt: 'Check',
        createdAt: NOW - 15 * 60_000,
        lastFiredAt: NOW - 10 * 60_000,
        recurring: true,
      },
      NOW,
    );
    expect(overdueCron['nextRunAt'] as number).toBeLessThanOrEqual(NOW);

    let clock = NOW;
    const env = makeEnv({ now: () => clock });
    env.setWakeup({ scheduledAt: NOW + 60_000, prompt: 'Poll 1' });
    const first = (await env.callTasks({ sessionId: SID }))[
      'scheduledTasks'
    ] as Array<Record<string, unknown>>;
    expect(first[0]!['createdAt']).toBe(NOW);

    clock += 5_000;
    env.setWakeup({ scheduledAt: NOW + 120_000, prompt: 'Poll 1' });
    const rescheduled = (await env.callTasks({ sessionId: SID }))[
      'scheduledTasks'
    ] as Array<Record<string, unknown>>;
    expect(rescheduled[0]!['createdAt']).toBe(NOW + 5_000);

    clock += 5_000;
    env.setWakeup({ scheduledAt: NOW + 120_000, prompt: 'Poll 2' });
    const reprompted = (await env.callTasks({ sessionId: SID }))[
      'scheduledTasks'
    ] as Array<Record<string, unknown>>;
    expect(reprompted[0]!['createdAt']).toBe(NOW + 10_000);

    clock += 5_000;
    env.controller.cleanupSession(SID.toUpperCase());
    const afterCleanup = (await env.callTasks({ sessionId: SID }))[
      'scheduledTasks'
    ] as Array<Record<string, unknown>>;
    expect(afterCleanup[0]!['createdAt']).toBe(NOW + 15_000);
  });

  it('handles atomic cron removal success, missing CronManager, listTasks rejection, and wakeup cancel without source', async () => {
    const removeMock = vi.fn(() => 1);
    const removeTasksMock = vi.fn(async () => {});
    const atomicEnv = makeEnv({
      getCronManager: () => ({
        tasks: { remove: removeMock },
        getSessionTasks: () => [
          {
            id: 'cron-a',
            cron: '*/5 * * * *',
            prompt: 'Run',
            createdAt: NOW,
            recurring: true,
          },
        ],
        getWakeupDetails: () => null,
        removeTasks: removeTasksMock,
        cancelWakeup: () => false,
      }),
    });
    expect(
      await atomicEnv.callCancel({
        sessionId: SID,
        taskId: 'cron-a',
        taskKind: 'cron',
        source: 'cron',
      }),
    ).toEqual({ cancelled: true });
    expect(removeMock).toHaveBeenCalledWith(['cron-a']);
    expect(removeTasksMock).not.toHaveBeenCalled();

    const noCronEnv = makeEnv({ getCronManager: () => undefined });
    expect(
      await noCronEnv.callCancel({
        sessionId: SID,
        taskId: 'cron-a',
        taskKind: 'cron',
      }),
    ).toEqual({ cancelled: false, reason: 'disabled' });

    const listFailEnv = makeEnv({
      getCronManager: () => ({
        getSessionTasks: () => [],
        getWakeupDetails: () => null,
        removeTasks: vi.fn(async () => {}),
        cancelWakeup: () => false,
        listTasks: async () => {
          throw new Error('EACCES');
        },
      }),
    });
    expect(
      await listFailEnv.callCancel({
        sessionId: SID,
        taskId: 'missing',
        taskKind: 'cron',
        source: 'cron',
      }),
    ).toEqual({ cancelled: false, reason: 'not_found' });

    const wakeupEnv = makeEnv();
    wakeupEnv.setWakeup({ scheduledAt: NOW + 10_000, prompt: 'Wake' });
    expect(
      await wakeupEnv.callCancel({
        sessionId: SID,
        taskId: wakeupTaskIdForSession(SID),
        taskKind: 'cron',
      }),
    ).toEqual({ cancelled: true });
    expect(wakeupEnv.cronManager.cancelWakeup).toHaveBeenCalledTimes(1);
  });

  it('validates required params, session liveness, and sessionId normalization in task_runtime and cancel', async () => {
    const env = makeEnv();
    env.registry.register(makeBash({ id: 'b-1' }));

    await expect(env.callRuntime({})).rejects.toMatchObject({ code: -32602 });
    await expect(env.callRuntime({ sessionId: SID })).rejects.toMatchObject({
      code: -32602,
    });
    await expect(
      env.callRuntime({ sessionId: OTHER_SID, taskId: 'b-1' }),
    ).rejects.toMatchObject({
      code: -32602,
      message: expect.stringContaining('Session not found'),
    });
    const normRuntime = await env.callRuntime({
      sessionId: SID.toUpperCase(),
      taskId: 'b-1',
    });
    expect(normRuntime['sessionId']).toBe(SID);

    await expect(env.callCancel({})).rejects.toMatchObject({ code: -32602 });
    await expect(env.callCancel({ sessionId: SID })).rejects.toMatchObject({
      code: -32602,
    });
    await expect(
      env.callCancel({ sessionId: OTHER_SID, taskId: 'x', taskKind: 'shell' }),
    ).rejects.toMatchObject({
      code: -32602,
      message: expect.stringContaining('Session not found'),
    });
    await expect(
      env.callCancel({ sessionId: SID, taskId: 'x', taskKind: 'invalid' }),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      env.callCancel({
        sessionId: SID,
        taskId: 'x',
        taskKind: 'shell',
        source: 'cron',
      }),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      env.callCancel({
        sessionId: SID,
        taskId: 'x',
        taskKind: 'cron',
        source: 'other',
      }),
    ).rejects.toMatchObject({ code: -32602 });
  });
});
