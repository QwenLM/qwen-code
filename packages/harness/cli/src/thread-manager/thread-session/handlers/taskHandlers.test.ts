/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bridgeExecutionLifecycleToRegistry,
  drainSubagentSdkEvents,
  ExecutionLifecycleService,
  TaskRegistry,
  type AgentUnifiedTask,
  type BackgroundTaskStatusAttachment,
} from '@qwen-code/core';
import {
  _resetQueueForTest,
  getCommandQueueSnapshot,
} from '../../../../../core/src/services/messageQueueManager.js';
import type { ThreadSessionInternals } from '../contract/handlerContract.js';
import type { ThreadCallContext } from '../contract/hostContext.js';
import { stopTask } from './taskHandlers.js';

const SESSION_ID = 'task-handlers-stop-session';
let nextExecId = 910_000;

function attachExecution(
  executionId: number,
  options: {
    taskId?: string;
    taskKind?: 'bash' | 'monitor';
    toolUseId?: string;
    label?: string;
  } = {},
): void {
  ExecutionLifecycleService.attachExecution(executionId, {
    sessionId: SESSION_ID,
    ...options,
    executionMethod: 'child_process',
    kill: async () => {
      ExecutionLifecycleService.completeWithResult(executionId, {
        pid: executionId,
        exitCode: 143,
        signal: 15,
        aborted: true,
        error: null,
        output: '',
        rawOutput: Buffer.alloc(0),
        executionMethod: 'child_process',
      });
    },
  });
}

function makeAgent(overrides: Partial<AgentUnifiedTask> = {}): AgentUnifiedTask {
  const executionId = overrides.executionId ?? ++nextExecId;
  return {
    type: 'local_agent',
    id: `a-${executionId}`,
    publicId: `agent-pub-${executionId}`,
    agentId: `agent-${executionId}`,
    taskId: `disk-task-${executionId}`,
    agentName: `researcher-${executionId}`,
    agentType: 'Explore',
    sessionId: SESSION_ID,
    description: 'Inspect auth flow',
    status: 'running',
    isBackgrounded: true,
    startTime: Date.now(),
    executionId,
    notified: false,
    completionBehavior: 'notify',
    prompt: 'Check auth',
    ...overrides,
  };
}

function createHarness(
  registry: TaskRegistry,
  recordImpl: (att: BackgroundTaskStatusAttachment) => Promise<void> = async () => {},
) {
  const recordSilentBackgroundTaskStatus = vi.fn(recordImpl);
  const flushTaskControlEvents = vi.fn();
  const session = {
    sessionId: SESSION_ID,
    taskRegistry: registry,
    requireConfig: () => ({ getSessionId: () => SESSION_ID }),
    peekQueryRunner: () => ({ recordSilentBackgroundTaskStatus }),
    flushTaskControlEvents,
  } as unknown as ThreadSessionInternals;
  const ctx = { signal: new AbortController().signal } as ThreadCallContext;
  return { session, ctx, recordSilentBackgroundTaskStatus, flushTaskControlEvents };
}

describe('taskHandlers.stopTask', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
    drainSubagentSdkEvents(SESSION_ID, () => true);
    _resetQueueForTest();
  });

  it('records killed status for background agent without wake-up and defers UI flush', async () => {
    const registry = new TaskRegistry();
    const task = makeAgent({
      publicId: 'pub-agent-1',
      agentId: 'agent-real-id',
      agentName: 'code-auditor',
      description: 'Audit payment state machine',
    });
    attachExecution(task.executionId);
    registry.register(task);

    const { session, ctx, recordSilentBackgroundTaskStatus, flushTaskControlEvents } =
      createHarness(registry);

    const result = await stopTask(session, ctx, 'code-auditor');

    expect(result.payload).toBeUndefined();
    expect(flushTaskControlEvents).not.toHaveBeenCalled();
    expect(registry.get(task.id)?.status).toBe('killed');
    expect(recordSilentBackgroundTaskStatus).toHaveBeenCalledOnce();
    expect(recordSilentBackgroundTaskStatus.mock.calls[0]![0]).toMatchObject({
      type: 'background_task_status',
      kind: 'agent',
      taskId: 'agent-real-id',
      description: 'Audit payment state machine',
      status: 'killed',
      stoppedBy: 'sdk',
    });
    expect(
      getCommandQueueSnapshot().filter((c) => c.sessionId === SESSION_ID),
    ).toHaveLength(0);

    result.afterResponseSent();
    expect(flushTaskControlEvents).toHaveBeenCalledOnce();
  });

  it('records killed status for background shell and monitor tasks without wake-up', async () => {
    const registry = new TaskRegistry();
    cleanups.push(
      bridgeExecutionLifecycleToRegistry(registry, { sessionId: SESSION_ID }),
    );
    const shellExecId = ++nextExecId;
    attachExecution(shellExecId, {
      taskId: 'bshell-1',
      taskKind: 'bash',
      toolUseId: 'tool-shell-1',
      label: 'npm run watch',
    });
    ExecutionLifecycleService.background(shellExecId);

    const monitorExecId = ++nextExecId;
    attachExecution(monitorExecId, {
      taskId: 'bmon-1',
      taskKind: 'monitor',
      toolUseId: 'tool-mon-1',
      label: 'Watch CI status',
    });
    ExecutionLifecycleService.background(monitorExecId);

    const { session, ctx, recordSilentBackgroundTaskStatus } = createHarness(registry);
    await stopTask(session, ctx, 'bshell-1');
    await stopTask(session, ctx, 'bmon-1');

    expect(recordSilentBackgroundTaskStatus.mock.calls.map(([a]) => a)).toMatchObject([
      {
        kind: 'shell',
        taskId: 'bshell-1',
        description: 'npm run watch',
        status: 'killed',
        stoppedBy: 'sdk',
      },
      {
        kind: 'monitor',
        taskId: 'bmon-1',
        description: 'Watch CI status',
        status: 'killed',
        stoppedBy: 'sdk',
      },
    ]);
    expect(
      getCommandQueueSnapshot().filter((c) => c.sessionId === SESSION_ID),
    ).toHaveLength(0);
  });

  it('is idempotent on stopped/missing tasks and skips foreground, silent, or subagent-owned tasks', async () => {
    const registry = new TaskRegistry();
    const skippedTasks = [
      makeAgent({ agentId: 'fg-agent', isBackgrounded: false }),
      makeAgent({ agentId: 'silent-agent', completionBehavior: 'silent' }),
      makeAgent({ agentId: 'nested-agent', ownerAgentId: 'parent-subagent' }),
    ];
    const normalTask = makeAgent({ agentId: 'agent-once' });
    for (const t of [...skippedTasks, normalTask]) {
      attachExecution(t.executionId);
      registry.register(t);
    }

    const { session, ctx, recordSilentBackgroundTaskStatus, flushTaskControlEvents } =
      createHarness(registry);

    for (const t of skippedTasks) await stopTask(session, ctx, t.agentId);
    expect(recordSilentBackgroundTaskStatus).not.toHaveBeenCalled();

    await stopTask(session, ctx, normalTask.agentId);
    const repeat = await stopTask(session, ctx, normalTask.agentId);
    const missing = await stopTask(session, ctx, 'non-existent');
    repeat.afterResponseSent();
    missing.afterResponseSent();

    expect(recordSilentBackgroundTaskStatus).toHaveBeenCalledOnce();
    expect(flushTaskControlEvents).not.toHaveBeenCalled();
  });

  it('still succeeds and flushes UI events when silent recording rejects', async () => {
    const registry = new TaskRegistry();
    const task = makeAgent({ agentId: 'agent-write-fail' });
    attachExecution(task.executionId);
    registry.register(task);

    const { session, ctx, flushTaskControlEvents } = createHarness(
      registry,
      async () => {
        throw new Error('disk full');
      },
    );

    const result = await stopTask(session, ctx, task.agentId);
    expect(result.payload).toBeUndefined();
    expect(registry.get(task.id)?.status).toBe('killed');
    result.afterResponseSent();
    expect(flushTaskControlEvents).toHaveBeenCalledOnce();
  });
});
