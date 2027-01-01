/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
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
  type WebSocketMonitorTask,
  type WorkflowRunSnapshot,
  type WorkflowUnifiedTask,
} from '@qwen-code/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createSessionTaskController,
  mapProcessTaskLifecycleStatus,
  mapTaskLifecycleStatus,
  projectAgentTask,
  projectCronTask,
  projectMonitorTask,
  projectShellTask,
  projectVideoTask,
  projectWakeupTask,
  projectWorkflowRunSnapshot,
  projectWorkflowTask,
  readShellTaskRuntime,
  sliceBufferTail,
  stripOutputControlChars,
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
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'qwen-session-tasks-'));
  tempDirs.push(dir);
  return dir;
}

function makeBashTask(
  overrides: Partial<BashUnifiedTask> = {},
): BashUnifiedTask {
  return {
    id: 'b-101',
    publicId: 'shell-1',
    sessionId: SID,
    type: 'local_bash',
    kind: 'bash',
    status: 'running',
    description: 'Run unit tests',
    command: 'npm test',
    startTime: NOW - 5_000,
    notified: false,
    executionId: 101,
    completionBehavior: 'notify',
    isBackgrounded: true,
    output: 'live output chunk',
    outputPath: '/tmp/shell-1.output',
    ...overrides,
  };
}

function makeAgentTask(
  overrides: Partial<AgentUnifiedTask> = {},
): AgentUnifiedTask {
  return {
    id: 'a-explore-1',
    publicId: 'agent-1',
    sessionId: SID,
    type: 'local_agent',
    status: 'running',
    description: 'Inspect auth layer',
    startTime: NOW - 3_000,
    notified: false,
    executionId: 202,
    completionBehavior: 'notify',
    agentId: 'explore-1',
    agentName: 'Auth Explorer',
    agentType: 'explore',
    prompt: 'Find token checks',
    isBackgrounded: true,
    taskId: 'task-explore-1',
    outputPath: '/tmp/agent-1.jsonl',
    ...overrides,
  };
}

function makeWorkflowTask(
  overrides: Partial<WorkflowUnifiedTask> = {},
): WorkflowUnifiedTask {
  return {
    id: 'wf-task-1',
    publicId: 'wf-task-1',
    sessionId: SID,
    type: 'local_workflow',
    status: 'running',
    description: 'Multi-step review',
    startTime: NOW - 8_000,
    notified: false,
    executionId: 303,
    completionBehavior: 'notify',
    workflowRunId: 'wf_run_1',
    workflowName: 'deep-review',
    title: 'Deep Review',
    scriptPath: '/repo/.qwen/workflows/deep-review.js',
    transcriptDir: '/repo/.qwen/sessions/sid/workflows/runs/wf_run_1',
    phases: [{ title: 'Scan', detail: 'Read files' }, { title: 'Verify' }],
    progress: [
      { type: 'workflow_phase', index: 0, title: 'Scan' },
      {
        type: 'workflow_agent',
        index: 0,
        label: 'Reader',
        state: 'done',
      },
      {
        type: 'workflow_agent',
        index: 1,
        label: 'Checker',
        state: 'progress',
      },
    ],
    logs: ['started scan'],
    agentCount: 2,
    totalTokens: 1234,
    totalToolCalls: 4,
    ...overrides,
  };
}

function makeWorkflowSnapshot(
  overrides: Partial<WorkflowRunSnapshot> = {},
): WorkflowRunSnapshot {
  return {
    version: 1,
    sessionId: SID,
    runId: 'wf_hist_1',
    taskId: 'wf-hist-task-1',
    workflowName: 'deep-review',
    title: 'Deep Review',
    summary: 'Previous review run',
    status: 'completed',
    startTime: NOW - 60_000,
    endTime: NOW - 40_000,
    scriptPath: '/repo/.qwen/workflows/deep-review.js',
    transcriptDir: '/repo/.qwen/sessions/sid/workflows/runs/wf_hist_1',
    outputPath: '/repo/.qwen/sessions/sid/workflows/runs/wf_hist_1/output.json',
    phases: [{ title: 'Scan' }],
    progress: [
      { type: 'workflow_phase', index: 0, title: 'Scan' },
      { type: 'workflow_agent', index: 0, label: 'Reader', state: 'done' },
    ],
    agentCount: 1,
    totalTokens: 500,
    totalToolCalls: 2,
    logs: ['finished'],
    ...overrides,
  };
}

function makeController(overrides: Partial<SessionTasksHost> = {}) {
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
  let sessionCronTasks: CronTask[] = [];
  let durableCronTasks: CronTask[] = [];
  let wakeup: CronWakeupDetails | null = null;
  const cronManager: SessionCronManagerLike = {
    getSessionTasks: () => [...sessionCronTasks],
    getWakeupDetails: () => wakeup,
    removeTasks: vi.fn(async (ids: string[]) => {
      sessionCronTasks = sessionCronTasks.filter((t) => !ids.includes(t.id));
    }),
    cancelWakeup: vi.fn(() => {
      if (!wakeup) return false;
      wakeup = null;
      return true;
    }),
    listTasks: vi.fn(async () => [
      ...durableCronTasks,
      ...sessionCronTasks.map((t) => ({ ...t, durable: false as const })),
    ]),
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
    setSessionCronTasks: (tasks: CronTask[]) => {
      sessionCronTasks = tasks;
    },
    setDurableCronTasks: (tasks: CronTask[]) => {
      durableCronTasks = tasks;
    },
    setWakeup: (next: CronWakeupDetails | null) => {
      wakeup = next;
    },
    callTasks: (params: Record<string, unknown>) =>
      map.get(SERVE_STATUS_EXT_METHODS.sessionTasks)!(params),
    callRuntime: (params: Record<string, unknown>) =>
      map.get(SERVE_STATUS_EXT_METHODS.sessionTaskRuntime)!(params),
    callCancel: (params: Record<string, unknown>) =>
      map.get(SERVE_CONTROL_EXT_METHODS.sessionTaskCancel)!(params),
  };
}

describe('session task projection helpers', () => {
  it('maps task lifecycle statuses accurately', () => {
    expect(mapTaskLifecycleStatus('pending')).toBe('running');
    expect(mapTaskLifecycleStatus('running')).toBe('running');
    expect(mapTaskLifecycleStatus('paused')).toBe('paused');
    expect(mapTaskLifecycleStatus('completed')).toBe('completed');
    expect(mapTaskLifecycleStatus('failed')).toBe('failed');
    expect(mapTaskLifecycleStatus('killed')).toBe('cancelled');

    expect(mapProcessTaskLifecycleStatus('pending')).toBe('running');
    expect(mapProcessTaskLifecycleStatus('paused')).toBe('running');
    expect(mapProcessTaskLifecycleStatus('killed')).toBe('cancelled');
  });

  it('projects shell tasks without leaking live output buffers or pid', () => {
    const projected = projectShellTask(
      makeBashTask({ exitCode: 0, status: 'completed', endTime: NOW - 1_000 }),
      '/repo',
      NOW,
    );
    expect(projected).toEqual({
      kind: 'shell',
      isBackgrounded: true,
      id: 'b-101',
      label: 'Run unit tests',
      description: 'Run unit tests',
      status: 'completed',
      startTime: NOW - 5_000,
      endTime: NOW - 1_000,
      runtimeMs: 4_000,
      outputFile: '/tmp/shell-1.output',
      command: 'npm test',
      cwd: '/repo',
      exitCode: 0,
    });
    expect('output' in projected).toBe(false);
    expect('pid' in projected).toBe(false);
  });

  it('projects bash monitor and websocket monitor tasks', () => {
    const bashMonitor = makeBashTask({
      kind: 'monitor',
      publicId: 'mon-1',
      command: 'tail -f app.log',
      description: 'Watch logs',
    }) as BashUnifiedTask & { kind: 'monitor' };
    expect(projectMonitorTask(bashMonitor, '/repo', NOW)).toMatchObject({
      kind: 'monitor',
      id: 'b-101',
      command: 'tail -f app.log',
      cwd: '/repo',
      eventCount: 0,
      droppedLines: 0,
    });

    const wsMonitor: WebSocketMonitorTask = {
      id: 'ws-1',
      publicId: 'ws-1',
      sessionId: SID,
      type: 'monitor_ws',
      status: 'running',
      description: 'PR events',
      startTime: NOW - 2_000,
      notified: false,
      executionId: 404,
      completionBehavior: 'notify',
      isBackgrounded: true,
    };
    const projectedWs = projectMonitorTask(wsMonitor, '/repo', NOW);
    expect(projectedWs).toMatchObject({
      kind: 'monitor',
      id: 'ws-1',
      command: 'PR events',
      status: 'running',
    });
    expect('cwd' in projectedWs).toBe(false);
  });

  it('projects agent tasks without liveMessages or abortController', () => {
    const projected = projectAgentTask(
      makeAgentTask({
        ownerAgentId: 'parent-1',
        toolUseId: 'tool-1',
        abortController: new AbortController(),
        progress: {
          isSubagentProgress: true,
          agentName: 'Auth Explorer',
          toolUseCount: 3,
          recentActivity: [
            {
              id: 'act-1',
              type: 'tool_call',
              displayName: 'ReadFile',
              description: 'Read auth.ts',
              content: 'auth.ts',
              status: 'completed',
            },
          ],
        },
      }),
      NOW,
    );
    expect(projected).toMatchObject({
      kind: 'agent',
      isIdle: false,
      id: 'explore-1',
      label: 'Auth Explorer',
      subagentType: 'explore',
      parentAgentId: 'parent-1',
      toolUseId: 'tool-1',
      stats: { totalTokens: 0, toolUses: 3, durationMs: 3_000 },
      recentActivities: [
        { name: 'ReadFile', description: 'Read auth.ts', at: NOW - 3_000 },
      ],
    });
    expect('liveMessages' in projected).toBe(false);
    expect('abortController' in projected).toBe(false);
  });

  it('projects workflow tasks and historical snapshots with Web Shell compatible defaults', () => {
    const live = projectWorkflowTask(makeWorkflowTask(), SID, NOW);
    expect(live).toMatchObject({
      kind: 'workflow',
      id: 'wf_run_1',
      workflowName: 'deep-review',
      label: 'Deep Review',
      status: 'running',
      currentPhase: 'Scan',
      plannedPhases: [
        { title: 'Scan', detail: 'Read files' },
        { title: 'Verify' },
      ],
      phaseVisits: [],
      dispatches: [],
      agentsDispatched: 2,
      agentsCompleted: 1,
      tokensSpent: 1234,
      tokenBudgetTotal: null,
      recentLogs: ['started scan'],
      pendingApprovalCount: 0,
    });
    expect('pendingApprovals' in live).toBe(false);
    expect('sourceRef' in live).toBe(false);
    expect('abortController' in live).toBe(false);

    const hist = projectWorkflowRunSnapshot(
      makeWorkflowSnapshot({ status: 'killed' }),
      SID,
    );
    expect(hist).toMatchObject({
      kind: 'workflow',
      id: 'wf_hist_1',
      isHistorical: true,
      argsUnavailable: true,
      status: 'cancelled',
      runtimeMs: 20_000,
      phaseVisits: [],
      dispatches: [],
      tokenBudgetTotal: null,
    });
  });

  it('projects cron, wakeup, and video tasks', () => {
    const cron = projectCronTask(
      {
        id: 'cron-1',
        cron: '*/5 * * * *',
        prompt: 'Check status',
        createdAt: NOW - 10_000,
        recurring: true,
      },
      NOW,
    );
    expect(cron).toMatchObject({
      id: 'cron-1',
      source: 'cron',
      cronExpr: '*/5 * * * *',
      recurring: true,
      expiresAt: null,
      lastFiredAt: null,
      enabled: true,
    });
    expect(typeof cron['nextRunAt']).toBe('number');

    expect(
      projectWakeupTask(SID, { scheduledAt: NOW + 5_000, prompt: 'Ping' }, NOW),
    ).toEqual({
      id: wakeupTaskIdForSession(SID),
      source: 'wakeup',
      cronExpr: '@wakeup',
      prompt: 'Ping',
      recurring: false,
      createdAt: NOW,
      expiresAt: null,
      lastFiredAt: null,
      nextRunAt: NOW + 5_000,
      enabled: true,
    });

    const video: VideoGenUnifiedTask = {
      id: 'vid-1',
      publicId: 'video-1',
      sessionId: SID,
      type: 'local_video_gen',
      status: 'completed',
      description: 'Render intro',
      startTime: NOW - 20_000,
      notified: true,
      executionId: 505,
      completionBehavior: 'notify',
      videoId: 'video_01',
      prompt: 'Render intro',
      filePath: '/repo/out.mp4',
      isBackgrounded: true,
    };
    expect(projectVideoTask(video, SID)).toMatchObject({
      taskId: 'vid-1',
      phase: 'completed',
      active: false,
      outputs: [
        { role: 'video', state: 'saved', workspacePath: '/repo/out.mp4' },
      ],
    });
  });

  it('strips unsafe control characters and aligns truncated UTF-8 tails', () => {
    expect(stripOutputControlChars('hi\x00\x07\x1b\u202e\tworld\n')).toBe(
      'hi\tworld\n',
    );
    // 3-byte CJK chars: slicing mid-character skips leading continuation bytes.
    const buf = Buffer.from('你好世界', 'utf8');
    const tail = sliceBufferTail(buf, 5);
    expect(tail).toEqual({ text: '界', truncated: true });
  });
});

describe('qwen/status/session/tasks', () => {
  it('identifies foreground shells and idle teammates', async () => {
    const env = makeController();
    env.registry.register(makeBashTask({ isBackgrounded: false }));
    env.registry.register(
      makeAgentTask({ type: 'in_process_teammate', isIdle: true }),
    );
    expect(await env.callTasks({ sessionId: SID })).toMatchObject({
      tasks: [
        { id: 'b-101', isBackgrounded: false },
        { id: 'explore-1', status: 'running', isIdle: true },
      ],
    });
  });

  it('assembles tasks, deduplicated workflow history, and scheduled tasks', async () => {
    const histRunningDup = makeWorkflowSnapshot({ runId: 'wf_run_1' });
    const histOld = makeWorkflowSnapshot({ runId: 'wf_hist_1' });
    const env = makeController({
      listWorkflowRunSnapshots: async () => [histRunningDup, histOld],
    });
    env.registry.register(makeBashTask());
    env.registry.register(makeAgentTask());
    env.registry.register(makeWorkflowTask());
    env.registry.register(
      makeBashTask({
        id: 'b-other',
        publicId: 'other-shell',
        sessionId: OTHER_SID,
      }),
    );
    env.setSessionCronTasks([
      {
        id: 'cron-1',
        cron: '0 * * * *',
        prompt: 'Hourly check',
        createdAt: NOW - 1_000,
        recurring: true,
      },
    ]);
    env.setWakeup({ scheduledAt: NOW + 30_000, prompt: 'Continue loop' });

    const res = await env.callTasks({
      sessionId: SID.toUpperCase(),
      includeWorkflows: true,
      includeWorkflowHistory: false,
    });
    expect(res['v']).toBe(1);
    expect(res['sessionId']).toBe(SID);
    expect('workflowHistoryAnchor' in res).toBe(false);

    const tasks = res['tasks'] as Array<Record<string, unknown>>;
    expect(tasks.map((t) => `${t['kind']}:${t['id']}`)).toEqual([
      'workflow:wf_hist_1',
      'workflow:wf_run_1',
      'shell:b-101',
      'agent:explore-1',
    ]);
    // Purely JSON-serializable without live handles
    expect(() => JSON.stringify(res)).not.toThrow();

    const scheduled = res['scheduledTasks'] as Array<Record<string, unknown>>;
    expect(scheduled.map((s) => `${s['source']}:${s['id']}`)).toEqual([
      'cron:cron-1',
      `wakeup:${wakeupTaskIdForSession(SID)}`,
    ]);
  });

  it('keeps wakeup createdAt stable across polls and clears on cleanupSession', async () => {
    let clock = NOW;
    const env = makeController({ now: () => clock });
    env.setWakeup({ scheduledAt: NOW + 60_000, prompt: 'Poll me' });

    const first = (await env.callTasks({ sessionId: SID }))[
      'scheduledTasks'
    ] as Array<Record<string, unknown>>;
    clock += 5_000;
    const second = (await env.callTasks({ sessionId: SID }))[
      'scheduledTasks'
    ] as Array<Record<string, unknown>>;
    expect(first[0]!['createdAt']).toBe(NOW);
    expect(second[0]!['createdAt']).toBe(NOW);

    env.controller.cleanupSession(SID);
    const third = (await env.callTasks({ sessionId: SID }))[
      'scheduledTasks'
    ] as Array<Record<string, unknown>>;
    expect(third[0]!['createdAt']).toBe(NOW + 5_000);
  });

  it('omits workflow tasks when includeWorkflows is false or workspace/projectRoot is untrusted', async () => {
    const listWorkflowRunSnapshots = vi.fn(async () => [
      makeWorkflowSnapshot(),
    ]);
    const env = makeController({
      getWorkspaceCwd: () => '/repo/worktree',
      getProjectRoot: () => '/repo',
      isTrusted: (dir) => dir === '/repo/worktree',
      listWorkflowRunSnapshots,
    });
    env.registry.register(makeWorkflowTask());

    const res = await env.callTasks({
      sessionId: SID,
      includeWorkflows: true,
    });
    expect(res['tasks']).toEqual([]);
    expect(listWorkflowRunSnapshots).not.toHaveBeenCalled();
  });

  it('rejects missing or unknown sessionId', async () => {
    const env = makeController();
    await expect(env.callTasks({})).rejects.toMatchObject({ code: -32602 });
    await expect(env.callTasks({ sessionId: OTHER_SID })).rejects.toMatchObject(
      { code: -32602 },
    );
  });
});

describe('qwen/status/session/task_runtime', () => {
  it('reads outputPath tail from disk, supports tailBytes truncation, and omits memoryBytes', async () => {
    const dir = await makeTempDir();
    const outPath = join(dir, 'shell.output');
    await writeFile(outPath, 'line 1\nline 2\nline 3\n', 'utf8');

    const env = makeController();
    env.registry.register(makeBashTask({ outputPath: outPath, output: '' }));

    const full = await env.callRuntime({ sessionId: SID, taskId: 'shell-1' });
    expect(full['v']).toBe(1);
    expect(full['taskId']).toBe('shell-1');
    const runtime = full['runtime'] as Record<string, unknown>;
    expect(runtime['outputTail']).toBe('line 1\nline 2\nline 3');
    expect(runtime['outputBytes']).toBe(21);
    expect(runtime['outputTailTruncated']).toBeUndefined();
    expect('memoryBytes' in runtime).toBe(false);

    const truncated = await env.callRuntime({
      sessionId: SID,
      taskId: 'shell-1',
      tailBytes: 7,
    });
    expect(truncated['runtime']).toMatchObject({
      outputTail: 'line 3',
      outputTailTruncated: true,
    });
  });

  it('falls back to in-memory BashUnifiedTask.output when outputPath is missing or ENOENT', async () => {
    const task = makeBashTask({
      outputPath: '/nonexistent/path/shell-1.output',
      output: 'buffered stdout\n',
    });
    const runtime = await readShellTaskRuntime(task, NOW, { tailBytes: 100 });
    expect(runtime).toEqual({
      outputBytes: Buffer.byteLength('buffered stdout\n', 'utf8'),
      outputTail: 'buffered stdout',
    });
    expect('outputError' in runtime).toBe(false);

    // 0-byte disk file with non-empty in-memory buffer reports the buffer size.
    const dir = await makeTempDir();
    const emptyFile = join(dir, 'empty.output');
    await writeFile(emptyFile, '', 'utf8');
    const bufferedRuntime = await readShellTaskRuntime(
      makeBashTask({ outputPath: emptyFile, output: 'in-memory\n' }),
      NOW,
    );
    expect(bufferedRuntime).toMatchObject({
      outputBytes: Buffer.byteLength('in-memory\n', 'utf8'),
      outputTail: 'in-memory',
    });

    // Non-empty disk file with only stripped control chars does not fall back to stale memory.
    const ctrlFile = join(dir, 'ctrl.output');
    await writeFile(ctrlFile, '\x07\x00\n', 'utf8');
    const ctrlRuntime = await readShellTaskRuntime(
      makeBashTask({ outputPath: ctrlFile, output: 'stale memory' }),
      NOW,
    );
    expect(ctrlRuntime['outputBytes']).toBe(3);
    expect(ctrlRuntime['outputTail']).toBeUndefined();
  });

  it('refuses symlinked outputPath and falls back safely', async () => {
    const dir = await makeTempDir();
    const secret = join(dir, 'secret.txt');
    const link = join(dir, 'link.output');
    await writeFile(secret, 'top secret', 'utf8');
    await symlink(secret, link);

    const runtime = await readShellTaskRuntime(
      makeBashTask({ outputPath: link, output: '' }),
      NOW,
    );
    expect(runtime['outputTail']).toBeUndefined();
  });

  it('returns runtime: null for unknown or non-shell tasks and validates tailBytes', async () => {
    const env = makeController();
    env.registry.register(makeAgentTask());

    expect(
      await env.callRuntime({ sessionId: SID, taskId: 'missing' }),
    ).toEqual({ v: 1, sessionId: SID, taskId: 'missing', runtime: null });

    expect(
      await env.callRuntime({ sessionId: SID, taskId: 'agent-1' }),
    ).toEqual({ v: 1, sessionId: SID, taskId: 'agent-1', runtime: null });

    await expect(
      env.callRuntime({ sessionId: SID, taskId: 'shell-1', tailBytes: 0 }),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      env.callRuntime({ sessionId: SID, taskId: 'shell-1', tailBytes: 1.5 }),
    ).rejects.toMatchObject({ code: -32602 });
  });
});

describe('qwen/control/session/task/cancel', () => {
  it('inspects taskRegistry before stopping running shell, monitor, agent, and workflow tasks', async () => {
    const env = makeController();
    env.registry.register(makeBashTask());
    env.registry.register(
      makeBashTask({
        id: 'b-mon',
        publicId: 'mon-1',
        kind: 'monitor',
        status: 'running',
      }),
    );
    env.registry.register(makeAgentTask());
    env.registry.register(makeWorkflowTask());

    expect(
      await env.callCancel({
        sessionId: SID,
        taskId: 'b-101',
        taskKind: 'shell',
      }),
    ).toEqual({ cancelled: true, status: 'cancelled' });
    expect(env.stopTask).toHaveBeenCalledWith(SID, 'shell-1');
    expect(env.afterResponseSent).toHaveBeenCalledTimes(1);

    // Second cancel sees terminal status in taskRegistry and skips stopTask
    env.stopTask.mockClear();
    env.afterResponseSent.mockClear();
    expect(
      await env.callCancel({
        sessionId: SID,
        taskId: 'b-101',
        taskKind: 'shell',
      }),
    ).toEqual({ cancelled: false, reason: 'not_running', status: 'cancelled' });
    expect(env.stopTask).not.toHaveBeenCalled();
    expect(env.afterResponseSent).not.toHaveBeenCalled();

    expect(
      await env.callCancel({
        sessionId: SID,
        taskId: 'b-mon',
        taskKind: 'monitor',
      }),
    ).toEqual({ cancelled: true, status: 'cancelled' });
    expect(env.afterResponseSent).toHaveBeenCalledTimes(1);

    expect(
      await env.callCancel({
        sessionId: SID,
        taskId: 'explore-1',
        taskKind: 'agent',
      }),
    ).toEqual({ cancelled: true, status: 'cancelled' });
    expect(env.afterResponseSent).toHaveBeenCalledTimes(2);

    expect(
      await env.callCancel({
        sessionId: SID,
        taskId: 'wf_run_1',
        taskKind: 'workflow',
      }),
    ).toEqual({ cancelled: true, status: 'cancelled' });
    expect(env.stopTask).toHaveBeenCalledWith(SID, 'wf-task-1');
    expect(env.afterResponseSent).toHaveBeenCalledTimes(3);
  });

  it('returns not_found for missing or mismatched taskKind and disabled for untrusted workflow cancel', async () => {
    const env = makeController({ isTrusted: () => false });
    env.registry.register(makeBashTask());

    expect(
      await env.callCancel({
        sessionId: SID,
        taskId: 'shell-1',
        taskKind: 'agent',
      }),
    ).toEqual({ cancelled: false, reason: 'not_found' });

    expect(
      await env.callCancel({
        sessionId: SID,
        taskId: 'wf_run_1',
        taskKind: 'workflow',
      }),
    ).toEqual({ cancelled: false, reason: 'disabled' });
    expect(env.stopTask).not.toHaveBeenCalled();
  });

  it('returns not_running for paused agents since kernel stopTask cannot abandon paused agents', async () => {
    const env = makeController();
    env.registry.register(makeAgentTask({ status: 'paused' }));

    expect(
      await env.callCancel({
        sessionId: SID,
        taskId: 'agent-1',
        taskKind: 'agent',
      }),
    ).toEqual({ cancelled: false, reason: 'not_running', status: 'paused' });
    expect(env.stopTask).not.toHaveBeenCalled();
  });

  it('reports not_running if a task completes concurrently before stopTask runs', async () => {
    const env = makeController({
      stopTask: async (_sid, targetId) => {
        const task =
          env.registry.getByPublicId(targetId) ?? env.registry.get(targetId);
        if (task) {
          env.registry.update(task.id, { status: 'completed', endTime: NOW });
        }
      },
    });
    env.registry.register(makeBashTask());

    expect(
      await env.callCancel({
        sessionId: SID,
        taskId: 'shell-1',
        taskKind: 'shell',
      }),
    ).toEqual({ cancelled: false, reason: 'not_running', status: 'completed' });
  });

  it('prefers newest matching task on repeated agentName and uses unique task.id on publicId collision', async () => {
    const env = makeController();
    env.registry.register(
      makeAgentTask({
        id: 'a-old',
        publicId: 'agent-old',
        agentId: 'old',
        agentName: 'Worker',
        status: 'completed',
      }),
    );
    env.registry.register(
      makeAgentTask({
        id: 'a-new',
        publicId: 'agent-new',
        agentId: 'new',
        agentName: 'Worker',
        status: 'running',
      }),
    );
    expect(
      await env.callCancel({
        sessionId: SID,
        taskId: 'Worker',
        taskKind: 'agent',
      }),
    ).toEqual({ cancelled: true, status: 'cancelled' });
    expect(env.stopTask).toHaveBeenCalledWith(SID, 'agent-new');

    env.stopTask.mockClear();
    env.registry.register(
      makeBashTask({
        id: 'b-pid-1',
        publicId: 'pid-42',
        kind: 'bash',
        status: 'running',
      }),
    );
    env.registry.register(
      makeBashTask({
        id: 'b-pid-2',
        publicId: 'pid-42',
        kind: 'monitor',
        status: 'running',
      }),
    );
    expect(
      await env.callCancel({
        sessionId: SID,
        taskId: 'pid-42',
        taskKind: 'shell',
      }),
    ).toEqual({ cancelled: true, status: 'cancelled' });
    expect(env.stopTask).toHaveBeenCalledWith(SID, 'b-pid-1');
  });

  it('uses atomic session cron store removal when tasks store is exposed', async () => {
    const removeMock = vi.fn(() => 0);
    const removeTasksMock = vi.fn(async () => {});
    const env = makeController({
      getCronManager: () => ({
        tasks: { remove: removeMock },
        getSessionTasks: () => [
          {
            id: 'oneshot-1',
            cron: '*/5 * * * *',
            prompt: 'Once',
            createdAt: NOW,
            recurring: false,
          },
        ],
        getWakeupDetails: () => null,
        removeTasks: removeTasksMock,
        cancelWakeup: () => false,
      }),
    });

    expect(
      await env.callCancel({
        sessionId: SID,
        taskId: 'oneshot-1',
        taskKind: 'cron',
        source: 'cron',
      }),
    ).toEqual({ cancelled: false, reason: 'not_found' });
    expect(removeMock).toHaveBeenCalledWith(['oneshot-1']);
    expect(removeTasksMock).not.toHaveBeenCalled();
  });

  it('cancels session cron and wakeup tasks via CronManager and refuses durable tasks', async () => {
    const env = makeController();
    env.setSessionCronTasks([
      {
        id: 'cron-1',
        cron: '*/5 * * * *',
        prompt: 'Check',
        createdAt: NOW,
        recurring: true,
      },
    ]);
    env.setDurableCronTasks([
      {
        id: 'durable-1',
        cron: '0 9 * * *',
        prompt: 'Daily',
        createdAt: NOW,
        durable: true,
      },
    ]);
    env.setWakeup({ scheduledAt: NOW + 10_000, prompt: 'Wake' });

    expect(
      await env.callCancel({
        sessionId: SID,
        taskId: 'cron-1',
        taskKind: 'cron',
        source: 'cron',
      }),
    ).toEqual({ cancelled: true });
    expect(env.cronManager.removeTasks).toHaveBeenCalledWith(['cron-1']);

    expect(
      await env.callCancel({
        sessionId: SID,
        taskId: 'durable-1',
        taskKind: 'cron',
        source: 'cron',
      }),
    ).toEqual({ cancelled: false, reason: 'not_session_scoped' });

    expect(
      await env.callCancel({
        sessionId: SID,
        taskId: 'wrong-wakeup-id',
        taskKind: 'cron',
        source: 'wakeup',
      }),
    ).toEqual({ cancelled: false, reason: 'not_found' });
    expect(env.cronManager.cancelWakeup).not.toHaveBeenCalled();

    expect(
      await env.callCancel({
        sessionId: SID,
        taskId: wakeupTaskIdForSession(SID),
        taskKind: 'cron',
        source: 'wakeup',
      }),
    ).toEqual({ cancelled: true });
    expect(env.cronManager.cancelWakeup).toHaveBeenCalledTimes(1);

    expect(
      await env.callCancel({
        sessionId: SID,
        taskId: wakeupTaskIdForSession(SID),
        taskKind: 'cron',
        source: 'wakeup',
      }),
    ).toEqual({ cancelled: false, reason: 'not_found' });
  });
});
