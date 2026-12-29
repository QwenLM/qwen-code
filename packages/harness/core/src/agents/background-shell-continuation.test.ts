/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import {
  createToolResultMessage,
  createUserMessage,
} from '../protocol/transcript/conversions.js';
import { ExecutionLifecycleService } from '../services/executionLifecycleService.js';
import {
  _resetQueueForTest,
  dequeueAllMatching,
  enqueuePendingNotification,
  getCommandQueueSnapshot,
} from '../services/messageQueueManager.js';
import { LOCAL_AGENT_COMPLETION_NOTE } from '../services/taskNotification.js';
import { stopTask } from '../tasks/task-control.js';
import { EVICT_GRACE_MS, TaskRegistry } from '../tasks/task-registry.js';
import type {
  AgentUnifiedTask,
  BashUnifiedTask,
} from '../tasks/unified-task.js';
import { makeFakeConfig } from '../test-utils/config.js';
import {
  MAX_BACKGROUND_WAKE_ATTEMPTS,
  routeBackgroundShellNotifications,
} from './background-agent-wake-router.js';
import {
  BACKGROUND_AGENT_WAITING_NOTE,
  backgroundAgentResult,
  capRetainedAgentMessages,
  hasOwnedBackgroundShell,
} from './background-shell-continuation.js';
import { runLocalAgentInvocation } from './local-agent-runner.js';
import {
  disposeSessionEventQueue,
  drainSubagentSdkEvents,
} from './subagent-sdk-events.js';
import { resumeBackgroundAgentWithMessage } from './teams/agent-message-delivery.js';
import { AgentTerminateMode } from './types.js';

vi.mock('./local-agent-runner.js', () => ({
  runLocalAgentInvocation: vi.fn(),
}));

const SESSION_ID = 'session-bg-shell-test';

function makeAgentTask(
  overrides: Partial<AgentUnifiedTask> = {},
): AgentUnifiedTask {
  return {
    id: 'a-agent-worker',
    publicId: 'task-worker-1',
    sessionId: SESSION_ID,
    type: 'local_agent',
    status: 'completed',
    description: 'run integration checks',
    startTime: Date.now() - 60_000,
    endTime: Date.now() - 40_000,
    notified: true,
    executionId: 2001,
    toolUseId: 'toolu-parent-agent',
    completionBehavior: 'notify',
    agentId: 'agent-worker',
    agentName: 'worker',
    agentType: 'general-purpose',
    resolvedModel: 'qwen4-max',
    prompt: 'Run integration checks in background',
    isBackgrounded: true,
    waitingForBackgroundShell: true,
    taskId: 'task-worker-1',
    outputPath: '/tmp/task-worker-1.output',
    worktreePath: '/tmp/worktree-worker',
    worktreeBranch: 'agent-worker-branch',
    ...overrides,
  };
}

function makeChildBashTask(
  overrides: Partial<BashUnifiedTask> = {},
): BashUnifiedTask {
  return {
    id: 'b-child-1',
    publicId: 'child-bash-1',
    sessionId: SESSION_ID,
    ownerAgentId: 'agent-worker',
    type: 'local_bash',
    kind: 'bash',
    status: 'running',
    description: 'run background suite',
    startTime: Date.now() - 10_000,
    notified: false,
    executionId: 3001,
    toolUseId: 'toolu-child-bash',
    completionBehavior: 'notify',
    command: 'sleep 5 && echo ok',
    isBackgrounded: true,
    output: '',
    ...overrides,
  };
}

function makeContext(
  taskRegistry: TaskRegistry,
  options: { sessionPersistence?: boolean; available?: boolean } = {},
): AgentLoopContext {
  const { sessionPersistence = true, available = true } = options;
  const config = makeFakeConfig({
    sessionId: SESSION_ID,
    sessionPersistence,
    model: 'qwen4-max',
  });
  config.taskRegistry = taskRegistry;
  vi.spyOn(config, 'getAgentRegistry').mockReturnValue({
    getDefinition: () =>
      available
        ? ({
            kind: 'local',
            name: 'general-purpose',
            description: 'General purpose worker',
          } as ReturnType<
            ReturnType<typeof config.getAgentRegistry>['getDefinition']
          >)
        : undefined,
  } as unknown as ReturnType<typeof config.getAgentRegistry>);
  return config;
}

describe('background-shell-continuation & wake router', () => {
  beforeEach(() => {
    _resetQueueForTest();
    disposeSessionEventQueue(SESSION_ID);
    vi.mocked(runLocalAgentInvocation).mockReset();
  });

  afterEach(async () => {
    _resetQueueForTest();
    disposeSessionEventQueue(SESSION_ID);
    await ExecutionLifecycleService.stopShellsForAgent(
      SESSION_ID,
      'agent-worker',
    );
  });

  it('produces interim waiting summary/note vs final finished summary/note', () => {
    expect(backgroundAgentResult('worker', true)).toEqual({
      summary: 'Agent "worker" is waiting on its own background work',
      note: BACKGROUND_AGENT_WAITING_NOTE,
    });
    expect(backgroundAgentResult('worker', false)).toEqual({
      summary: 'Agent "worker" finished',
      note: LOCAL_AGENT_COMPLETION_NOTE,
    });
  });

  it('blocks terminal eviction while the background subagent owns a running shell or queued notice', () => {
    const registry = new TaskRegistry();
    const expiredEnd = Date.now() - EVICT_GRACE_MS - 5_000;
    const agent = makeAgentTask({ endTime: expiredEnd });
    const child = makeChildBashTask();
    registry.register(agent);
    registry.register(child);

    expect(hasOwnedBackgroundShell(registry, SESSION_ID, agent.agentId)).toBe(
      true,
    );
    expect(registry.isWaitingForBackgroundShell(agent)).toBe(true);
    expect(registry.evictTerminal(agent.id)).toBe(false);

    // Child exits and queues its completion notice before wake router consumes it.
    registry.update(child.id, { status: 'completed', notified: true });
    enqueuePendingNotification({
      prompt:
        '<task-notification><task-id>child-bash-1</task-id><status>completed</status><summary>done</summary></task-notification>',
      commandMode: 'task-notification',
      origin: {
        kind: 'task-notification',
        taskType: 'local_bash',
        producer: 'session-task',
      },
      sessionId: SESSION_ID,
      targetAgentId: agent.agentId,
    });
    expect(registry.isWaitingForBackgroundShell(agent)).toBe(true);
    expect(registry.evictTerminal(agent.id)).toBe(false);

    // Once the queued notice is consumed and no child shell remains, eviction succeeds.
    dequeueAllMatching(() => true);
    expect(registry.isWaitingForBackgroundShell(agent)).toBe(false);
    expect(registry.evictTerminal(agent.id)).toBe(true);
  });

  it('automatically wakes a parked background subagent on child Bash notification and preserves the same taskId and worktree', async () => {
    const registry = new TaskRegistry();
    const context = makeContext(registry);
    // Start with notified=false (simulating output flush window before interim notice settles).
    const agent = makeAgentTask({ notified: false });
    const child = makeChildBashTask({ status: 'completed', notified: true });
    registry.register(agent);
    registry.register(child);

    let resolveWakeTurn!: (
      value: Awaited<ReturnType<typeof runLocalAgentInvocation>>,
    ) => void;
    let deliveryBarrier: Promise<void> | undefined;
    vi.mocked(runLocalAgentInvocation).mockImplementationOnce(
      async (params) => {
        deliveryBarrier = params.terminationBarrier;
        const taskId = params.taskId ?? 'unexpected-new-id';
        registry.register({
          ...agent,
          taskId,
          publicId: taskId,
          executionId: 2002,
          status: 'running',
          notified: false,
          waitingForBackgroundShell: false,
        });
        params.onTaskRegistered?.({
          executionId: 2002,
          agentId: agent.agentId,
          taskId,
          outputPath: agent.outputPath!,
          transcriptPath: '/tmp/worker.jsonl',
        });
        return new Promise((resolve) => {
          resolveWakeTurn = resolve;
        });
      },
    );

    const stopRouting = routeBackgroundShellNotifications(context, registry);
    try {
      enqueuePendingNotification({
        prompt:
          '<task-notification><task-id>child-bash-1</task-id><status>completed</status><summary>Background command "suite" completed (exit code 0)</summary></task-notification>',
        commandMode: 'task-notification',
        origin: {
          kind: 'task-notification',
          taskType: 'local_bash',
          producer: 'session-task',
        },
        priority: 'next',
        sessionId: SESSION_ID,
        targetAgentId: agent.agentId,
      });

      await new Promise((r) => setTimeout(r, 20));
      // Not woken yet because Turn 1 interim notification has not been marked notified.
      expect(runLocalAgentInvocation).not.toHaveBeenCalled();

      // Mark Turn 1 notified -> task_updated immediately triggers wake router!
      registry.markNotified(agent.id, agent.executionId);
      await vi.waitFor(() => {
        expect(runLocalAgentInvocation).toHaveBeenCalledTimes(1);
      });

      expect(runLocalAgentInvocation).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: agent.agentId,
          taskId: 'task-worker-1',
          cwdOverride: '/tmp/worktree-worker',
          resumeFromTranscript: true,
        }),
      );
      // Child notice was removed from command queue upon wake registration.
      expect(
        dequeueAllMatching((c) => c.targetAgentId === agent.agentId),
      ).toHaveLength(0);

      // Settle the resumed subagent turn with no remaining child shells.
      registry.update(
        agent.id,
        { status: 'completed', endTime: Date.now() },
        2002,
      );
      resolveWakeTurn({
        taskId: 'task-worker-1',
        agentId: agent.agentId,
        finalResult: 'All checks passed.',
        terminateReason: AgentTerminateMode.GOAL,
        outputPath: agent.outputPath,
        totalTokens: 120,
        toolCalls: 2,
        durationMs: 500,
        toolResult: {
          llmContent: 'All checks passed.',
          returnDisplay: 'All checks passed.',
        },
      });
      await deliveryBarrier;

      const mainNotices = dequeueAllMatching(
        (c) => c.sessionId === SESSION_ID && c.targetAgentId === undefined,
      );
      expect(mainNotices).toHaveLength(1);
      expect(mainNotices[0]!.prompt).toContain(
        '<task-id>task-worker-1</task-id>',
      );
      expect(mainNotices[0]!.prompt).toContain(
        '<summary>Agent "worker" finished</summary>',
      );
      expect(mainNotices[0]!.prompt).toContain(
        '<worktreePath>/tmp/worktree-worker</worktreePath>',
      );
      expect(mainNotices[0]!.prompt).toContain(
        '<worktreeBranch>agent-worker-branch</worktreeBranch>',
      );

      const sdkEvents = drainSubagentSdkEvents(SESSION_ID, () => true);
      expect(sdkEvents).toContainEqual(
        expect.objectContaining({
          type: 'system',
          subtype: 'task_notification',
          task_id: 'task-worker-1',
          status: 'completed',
          summary: 'Agent "worker" finished',
        }),
      );
    } finally {
      stopRouting();
    }
  });

  it('never auto-wakes a MAX_TURNS terminal subagent (waitingForBackgroundShell=false) and purges residual child notices', async () => {
    const registry = new TaskRegistry();
    const context = makeContext(registry);
    const maxTurnsAgent = makeAgentTask({
      waitingForBackgroundShell: false,
    });
    const child = makeChildBashTask();
    registry.register(maxTurnsAgent);
    registry.register(child);

    expect(registry.isWaitingForBackgroundShell(maxTurnsAgent)).toBe(false);

    const stopRouting = routeBackgroundShellNotifications(context, registry);
    try {
      enqueuePendingNotification({
        prompt:
          '<task-notification><task-id>child-bash-1</task-id><status>completed</status><summary>done</summary></task-notification>',
        commandMode: 'task-notification',
        origin: {
          kind: 'task-notification',
          taskType: 'local_bash',
          producer: 'session-task',
        },
        sessionId: SESSION_ID,
        targetAgentId: maxTurnsAgent.agentId,
      });

      await vi.waitFor(() => {
        expect(
          getCommandQueueSnapshot().filter(
            (c) => c.targetAgentId === maxTurnsAgent.agentId,
          ),
        ).toHaveLength(0);
      });
      expect(runLocalAgentInvocation).not.toHaveBeenCalled();
    } finally {
      stopRouting();
    }
  });

  it('bounds retries with backoff and drops stuck child notifications after MAX_BACKGROUND_WAKE_ATTEMPTS failures', async () => {
    const registry = new TaskRegistry();
    // Agent definition unavailable -> resumeBackgroundAgentWithMessage rejects before onDeliveryCommitted!
    const context = makeContext(registry, { available: false });
    const agent = makeAgentTask();
    registry.register(agent);

    const stopRouting = routeBackgroundShellNotifications(context, registry);
    try {
      enqueuePendingNotification({
        prompt:
          '<task-notification><task-id>child-bash-1</task-id><status>completed</status><summary>done</summary></task-notification>',
        commandMode: 'task-notification',
        origin: {
          kind: 'task-notification',
          taskType: 'local_bash',
          producer: 'session-task',
        },
        sessionId: SESSION_ID,
        targetAgentId: agent.agentId,
      });

      await vi.waitFor(
        () => {
          expect(
            getCommandQueueSnapshot().filter(
              (c) => c.targetAgentId === agent.agentId,
            ),
          ).toHaveLength(0);
        },
        { timeout: 1_500 },
      );

      expect(MAX_BACKGROUND_WAKE_ATTEMPTS).toBe(3);
      expect(registry.get(agent.id)).toMatchObject({
        waitingForBackgroundShell: false,
      });
      expect(runLocalAgentInvocation).not.toHaveBeenCalled();
    } finally {
      stopRouting();
    }
  });

  it('uses explicit reuseTaskId flag: wake router reuses taskId while direct SendMessage resume allocates a fresh taskId', async () => {
    const registry = new TaskRegistry();
    const context = makeContext(registry);
    const agent = makeAgentTask({ waitingForBackgroundShell: false });
    registry.register(agent);

    vi.mocked(runLocalAgentInvocation).mockImplementationOnce(
      async (params) => {
        expect(params.taskId).toBeUndefined();
        params.onTaskRegistered?.({
          executionId: 2010,
          agentId: agent.agentId,
          taskId: 'fresh-send-message-task-id',
          outputPath: '/tmp/fresh.output',
          transcriptPath: '/tmp/worker.jsonl',
        });
        return new Promise(() => {});
      },
    );

    const resumed = await resumeBackgroundAgentWithMessage({
      context,
      recipient: agent,
      message: 'Follow up question',
      origin: { kind: 'peer', from: 'main' },
      onDeliveryCommitted: () => {},
    });
    expect(resumed.taskId).toBe('fresh-send-message-task-id');
  });

  it('wakes the parked owning subagent when main session stops its child Bash via stopTask', async () => {
    const registry = new TaskRegistry();
    const context = makeContext(registry);
    const agent = makeAgentTask();
    const childPid = 2_102_000_001;
    const child = makeChildBashTask({ executionId: childPid });
    registry.register(agent);
    registry.register(child);

    ExecutionLifecycleService.attachExecution(childPid, {
      executionMethod: 'child_process',
      taskId: child.publicId,
      taskKind: 'bash',
      label: child.description,
      sessionId: SESSION_ID,
      ownerAgentId: agent.agentId,
      completionBehavior: 'notify',
      kill: async () => {},
    });
    ExecutionLifecycleService.background(childPid, 'model');

    vi.mocked(runLocalAgentInvocation).mockImplementationOnce(
      async (params) => {
        params.onTaskRegistered?.({
          executionId: 2003,
          agentId: agent.agentId,
          taskId: agent.taskId,
          outputPath: agent.outputPath!,
          transcriptPath: '/tmp/worker.jsonl',
        });
        return new Promise(() => {});
      },
    );

    const stopRouting = routeBackgroundShellNotifications(context, registry);
    try {
      await stopTask({
        registry,
        sessionId: SESSION_ID,
        taskId: child.publicId!,
      });
      registry.update(child.id, { status: 'killed', notified: true });

      await vi.waitFor(() => {
        expect(runLocalAgentInvocation).toHaveBeenCalledTimes(1);
      });
      const callArgs = vi.mocked(runLocalAgentInvocation).mock.calls[0]![0];
      expect(String(callArgs.agentArgs['query'])).toContain(
        'was stopped by main session',
      );
    } finally {
      stopRouting();
    }
  });

  it('stops child shells, aborts in-flight wakes, and purges residual notices when stopTask targets a parked subagent', async () => {
    const registry = new TaskRegistry();
    const context = makeContext(registry);
    const agent = makeAgentTask();
    const childPid = 2_102_000_002;
    const killChild = vi.fn(async () => {});
    const child = makeChildBashTask({ executionId: childPid });
    registry.register(agent);
    registry.register(child);

    ExecutionLifecycleService.attachExecution(childPid, {
      executionMethod: 'child_process',
      taskId: child.publicId,
      taskKind: 'bash',
      label: child.description,
      sessionId: SESSION_ID,
      ownerAgentId: agent.agentId,
      completionBehavior: 'notify',
      kill: killChild,
    });
    ExecutionLifecycleService.background(childPid, 'model');

    enqueuePendingNotification({
      prompt:
        '<task-notification><task-id>child-bash-1</task-id><summary>stall</summary></task-notification>',
      commandMode: 'task-notification',
      origin: {
        kind: 'task-notification',
        taskType: 'local_bash',
        producer: 'session-task',
      },
      sessionId: SESSION_ID,
      targetAgentId: agent.agentId,
    });

    let capturedWakeSignal: AbortSignal | undefined;
    vi.mocked(runLocalAgentInvocation).mockImplementation(async (params) => {
      capturedWakeSignal = params.signal;
      return new Promise(() => {});
    });

    const stopRouting = routeBackgroundShellNotifications(context, registry);
    try {
      await vi.waitFor(() => {
        expect(runLocalAgentInvocation).toHaveBeenCalledTimes(1);
      });
      const stopped = await stopTask({
        registry,
        sessionId: SESSION_ID,
        taskId: agent.taskId,
      });
      expect(stopped).toMatchObject({
        taskId: agent.taskId,
        taskType: 'local_agent',
      });
      expect(capturedWakeSignal?.aborted).toBe(true);
      expect(killChild).toHaveBeenCalledOnce();
      expect(registry.get(agent.id)).toMatchObject({
        status: 'killed',
        notified: true,
        waitingForBackgroundShell: false,
      });
      expect(
        getCommandQueueSnapshot().filter(
          (c) => c.targetAgentId === agent.agentId,
        ),
      ).toHaveLength(0);
    } finally {
      stopRouting();
    }
  });

  it('stops child shells of parked background agents on TaskRegistry.clear() and forwards parent shutdown signal on wake', async () => {
    const registry = new TaskRegistry();
    const context = makeContext(registry);
    const agent = makeAgentTask();
    const childPid = 2_102_000_003;
    const killChild = vi.fn(async () => {});
    const child = makeChildBashTask({ executionId: childPid });
    registry.register(agent);
    registry.register(child);

    ExecutionLifecycleService.attachExecution(childPid, {
      executionMethod: 'child_process',
      taskId: child.publicId,
      taskKind: 'bash',
      label: child.description,
      sessionId: SESSION_ID,
      ownerAgentId: agent.agentId,
      completionBehavior: 'notify',
      kill: killChild,
    });
    ExecutionLifecycleService.background(childPid, 'model');

    registry.clear();
    await vi.waitFor(() => {
      expect(killChild).toHaveBeenCalledOnce();
    });

    // Also verify parent signal aborts woken background turn on session shutdown.
    const shutdownController = new AbortController();
    const agent2 = makeAgentTask({
      id: 'a-agent-worker-2',
      agentId: 'agent-worker-2',
      taskId: 'task-worker-2',
      publicId: 'task-worker-2',
    });
    registry.register(agent2);
    let wokenSignal: AbortSignal | undefined;
    vi.mocked(runLocalAgentInvocation).mockImplementationOnce(
      async (params) => {
        wokenSignal = params.signal;
        params.onTaskRegistered?.({
          executionId: 2020,
          agentId: agent2.agentId,
          taskId: agent2.taskId,
          outputPath: '/tmp/w2.output',
          transcriptPath: '/tmp/w2.jsonl',
        });
        return new Promise(() => {});
      },
    );

    const stopRouting = routeBackgroundShellNotifications(context, registry, {
      signal: shutdownController.signal,
    });
    try {
      enqueuePendingNotification({
        prompt:
          '<task-notification><task-id>c2</task-id><status>completed</status><summary>done</summary></task-notification>',
        commandMode: 'task-notification',
        origin: {
          kind: 'task-notification',
          taskType: 'local_bash',
          producer: 'session-task',
        },
        sessionId: SESSION_ID,
        targetAgentId: agent2.agentId,
      });
      await vi.waitFor(() => {
        expect(wokenSignal).toBeDefined();
      });
      expect(wokenSignal!.aborted).toBe(false);
      shutdownController.abort('session_shutdown');
      expect(wokenSignal!.aborted).toBe(true);
    } finally {
      stopRouting();
    }
  });

  it('caps retainedMessages count/size and avoids starting on an orphaned tool_result message', () => {
    const u1 = createUserMessage('step 1');
    const tr = createToolResultMessage(
      [
        {
          type: 'tool_result',
          tool_use_id: 'tu-1',
          content: 'ok',
          is_error: false,
        },
      ],
      u1.uuid,
    );
    const u2 = createUserMessage('step 2');

    // Window of 2 would start on `tr` (a tool_result user message) and must skip past it to `u2`.
    const capped = capRetainedAgentMessages([u1, tr, u2], 2, 100_000);
    expect(capped).toEqual([u2]);
  });
});
