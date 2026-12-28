/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ExecutionLifecycleService,
  TaskRegistry,
  type WorkflowUnifiedTask,
  type BashUnifiedTask,
} from '@qwen-code/core';
import { dismissTask } from './taskActions.js';

describe('dismissTask', () => {
  afterEach(() => vi.restoreAllMocks());

  it('keeps a bash task running when termination fails', async () => {
    const registry = new TaskRegistry();
    const task: BashUnifiedTask = {
      id: 'b-test',
      type: 'local_bash',
      status: 'running',
      description: 'test command',
      startTime: Date.now(),
      notified: false,
      executionId: 1234,
      completionBehavior: 'notify',
      command: 'sleep 5',
      isBackgrounded: true,
      output: '',
    };
    registry.register(task);
    vi.spyOn(ExecutionLifecycleService, 'kill').mockRejectedValue(
      new Error('Access is denied'),
    );
    const addInfo = vi.fn();
    dismissTask(registry, task, addInfo);
    await Promise.resolve();
    expect(registry.get(task.id)?.status).toBe('running');
    expect(addInfo).toHaveBeenCalledWith(
      expect.stringContaining('Could not stop task'),
    );
  });

  it('records user_stop before cleaning up a running Workflow execution', () => {
    const registry = new TaskRegistry();
    const abortController = new AbortController();
    const task: WorkflowUnifiedTask = {
      id: 'wf-task',
      type: 'local_workflow',
      status: 'running',
      description: 'Audit repository',
      startTime: Date.now(),
      notified: false,
      executionId: 2_000_000_001,
      completionBehavior: 'notify',
      workflowRunId: 'wf_run',
      workflowName: 'audit',
      scriptPath: '/tmp/audit.js',
      transcriptDir: '/tmp/transcripts',
      progress: [],
      logs: [],
      agentCount: 0,
      totalTokens: 0,
      totalToolCalls: 0,
      abortController,
      agentControllers: {},
    };
    registry.register(task);
    const kill = vi
      .spyOn(ExecutionLifecycleService, 'kill')
      .mockResolvedValue(undefined);

    dismissTask(registry, task);

    expect(abortController.signal.reason).toBe('user_stop');
    expect(registry.get(task.id)).toMatchObject({
      status: 'killed',
      notified: true,
      abortController: undefined,
      agentControllers: undefined,
    });
    expect(kill).toHaveBeenCalledWith(task.executionId, 'user_stop');
  });

  it('routes active monitor dismissal through stopShellForUser to suppress terminal notifications', () => {
    const registry = new TaskRegistry();
    const task: BashUnifiedTask = {
      id: 'b-mon1',
      type: 'local_bash',
      kind: 'monitor',
      status: 'running',
      description: 'watch logs',
      startTime: Date.now(),
      notified: false,
      executionId: 4321,
      completionBehavior: 'notify',
      command: 'tail -F /tmp/app.log',
      isBackgrounded: true,
      output: '',
    };
    registry.register(task);
    const stopForUser = vi
      .spyOn(ExecutionLifecycleService, 'stopShellForUser')
      .mockResolvedValue(undefined);

    dismissTask(registry, task);

    expect(stopForUser).toHaveBeenCalledWith(4321);
  });

  it('records silent BackgroundTaskStatusAttachment with stoppedBy=user via TaskRegistry sink when stopping active tasks', async () => {
    const registry = new TaskRegistry();
    const recorded: unknown[] = [];
    registry.setSilentTaskStatusSink((attachment) => {
      recorded.push(attachment);
    });

    const bashTask: BashUnifiedTask = {
      id: 'b-user-stop',
      publicId: 'bash-pub-1',
      toolUseId: 'tu-bash-1',
      type: 'local_bash',
      kind: 'bash',
      status: 'running',
      description: 'run dev server',
      startTime: Date.now(),
      notified: false,
      executionId: 7777,
      completionBehavior: 'notify',
      command: 'npm run dev',
      isBackgrounded: true,
      output: '',
    };
    registry.register(bashTask);
    vi.spyOn(ExecutionLifecycleService, 'stopShellForUser').mockImplementation(
      async () => {
        registry.update(bashTask.id, { status: 'killed', notified: true });
      },
    );

    dismissTask(registry, bashTask);
    await Promise.resolve();

    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      type: 'background_task_status',
      kind: 'shell',
      taskId: 'bash-pub-1',
      description: 'run dev server',
      status: 'killed',
      stoppedBy: 'user',
    });

    const wfTask: WorkflowUnifiedTask = {
      id: 'wf-paused',
      publicId: 'wf-pub-2',
      type: 'local_workflow',
      status: 'paused',
      description: 'Nightly audit',
      startTime: Date.now(),
      notified: true,
      executionId: 7778,
      completionBehavior: 'notify',
      workflowRunId: 'wf_2',
      workflowName: 'audit',
      scriptPath: '/tmp/audit.py',
      transcriptDir: '/tmp/wf2',
      progress: [],
      logs: [],
      agentCount: 0,
      totalTokens: 0,
      totalToolCalls: 0,
    };
    registry.register(wfTask);
    dismissTask(registry, wfTask);

    expect(recorded).toHaveLength(2);
    expect(recorded[1]).toMatchObject({
      type: 'background_task_status',
      kind: 'workflow',
      taskId: 'wf-pub-2',
      description: 'Nightly audit',
      status: 'killed',
      stoppedBy: 'user',
    });
  });
});
