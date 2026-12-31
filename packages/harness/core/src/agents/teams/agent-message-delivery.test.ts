/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentLoopContext } from '../../config/agent-loop-context.js';
import type { Config } from '../../config/config.js';
import { wrapTextByOrigin } from '../../input/origin-content-wrapping.js';
import { dequeueAllMatching } from '../../services/messageQueueManager.js';
import { parseTaskNotificationXml } from '../../services/taskNotification.js';
import { TaskRegistry } from '../../tasks/task-registry.js';
import type { AgentUnifiedTask } from '../../tasks/unified-task.js';
import { resumeBackgroundAgentWithMessage } from './agent-message-delivery.js';
import { runLocalAgentInvocation } from '../local-agent-runner.js';
import { AgentTerminateMode } from '../types.js';

vi.mock('../local-agent-runner.js', () => ({
  runLocalAgentInvocation: vi.fn(),
}));

function makeRecipient(): AgentUnifiedTask {
  return {
    id: 'a-agent-reviewer',
    type: 'local_agent',
    status: 'completed',
    description: 'Review the implementation',
    startTime: Date.now(),
    notified: true,
    executionId: 1001,
    completionBehavior: 'notify',
    agentId: 'agent-reviewer',
    agentName: 'reviewer',
    agentType: 'Reviewer',
    resolvedModel: 'auto',
    prompt: 'Review the implementation',
    isBackgrounded: true,
    taskId: 'agent-reviewer',
    outputPath: '/tmp/agent-reviewer.output',
    worktreePath: '/tmp/reviewer-worktree',
  };
}

function makeContext(taskRegistry: TaskRegistry): AgentLoopContext {
  const config = {
    getSessionId: () => 'session-root',
    getAgentRegistry: () => ({
      getDefinition: () => ({
        kind: 'local',
        name: 'Reviewer',
      }),
    }),
    getActiveModel: () => 'ultimate',
    getModel: () => 'ultimate',
  } as unknown as Config;
  return {
    config,
    taskRegistry,
  } as AgentLoopContext;
}

describe('resumeBackgroundAgentWithMessage', () => {
  beforeEach(() => {
    vi.mocked(runLocalAgentInvocation).mockReset();
    vi.mocked(runLocalAgentInvocation).mockImplementation(async (params) => {
      params.onTaskRegistered?.({
        executionId: 1002,
        agentId: 'agent-reviewer',
        taskId: 'agent-reviewer',
        outputPath: '/tmp/agent-reviewer.output',
        transcriptPath: '/tmp/agent-reviewer.jsonl',
      });
      return new Promise(() => {});
    });
  });

  it('resumes the same transcript, worktree, and saved model after the parent switches', async () => {
    const taskRegistry = new TaskRegistry();
    const context = makeContext(taskRegistry);

    await resumeBackgroundAgentWithMessage({
      context,
      recipient: makeRecipient(),
      message: 'Review the latest changes.',
      origin: { kind: 'coordinator' },
      parentToolUseId: 'toolu-send-message',
      customContext: { tenant: 'resume' },
    });

    expect(runLocalAgentInvocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        agentId: 'agent-reviewer',
        resumeFromTranscript: true,
        emitSdkSideEvents: true,
        emitSdkTaskNotification: false,
        cwdOverride: '/tmp/reviewer-worktree',
        modelOverride: 'auto',
        agentArgs: {
          query: wrapTextByOrigin('Review the latest changes.', {
            kind: 'coordinator',
          }),
        },
        customContext: { tenant: 'resume' },
      }),
    );
  });
  it.each([
    { aborted: false, claimed: false, expected: ['failed'] },
    { aborted: true, claimed: false, expected: ['stopped'] },
    { aborted: true, claimed: true, expected: [] },
  ])('delivers once using the wake task ID, including a concurrent stop: %o', async ({ aborted, claimed, expected }) => {
    const registry = new TaskRegistry();
    const recipient = makeRecipient();
    const wake = { ...recipient, taskId: 'new-task', executionId: 1002, notified: false };
    let delivered: Promise<void> | undefined;
    vi.mocked(runLocalAgentInvocation).mockImplementationOnce(async (params) => {
      delivered = params.terminationBarrier;
      registry.register({ ...wake, status: 'running' });
      params.onTaskRegistered?.({ ...wake, outputPath: '/new.output', transcriptPath: '' });
      if (claimed) expect(registry.claimAgentStoppedNotification(wake.id, wake.executionId)).toBe(true);
      registry.update(wake.id, { status: aborted ? 'killed' : 'failed' });
      throw aborted ? new DOMException('cancelled', 'AbortError') : new Error('provider failed');
    });

    const result = await resumeBackgroundAgentWithMessage({
      context: makeContext(registry), recipient, message: 'continue', origin: { kind: 'coordinator' },
    });
    expect(result.taskId).toBe(wake.taskId);
    await delivered;
    const queue = dequeueAllMatching((item) => item.sessionId === 'session-root');
    const notifications = queue.map((item) => parseTaskNotificationXml(String(item.prompt)));
    expect(notifications.map((item) => item?.status)).toEqual(expected);
    for (const item of notifications) expect(item?.taskId).toBe(wake.taskId);
    expect(registry.get(wake.id)?.notified).toBe(true);
  });

  it('reports a pre-registration failure to SendMessage without notifying the previous task', async () => {
    vi.mocked(runLocalAgentInvocation).mockRejectedValueOnce(new Error('startup failed'));
    await expect(resumeBackgroundAgentWithMessage({
      context: makeContext(new TaskRegistry()), recipient: makeRecipient(),
      message: 'continue', origin: { kind: 'coordinator' },
    })).rejects.toThrow('startup failed');
    expect(dequeueAllMatching((item) => item.sessionId === 'session-root')).toEqual([]);
  });

  it('delivers completed status and model guidance when a resumed agent hits maxTurns', async () => {
    const registry = new TaskRegistry();
    const recipient = makeRecipient();
    const wake = {
      ...recipient,
      taskId: 'wake-max-turns',
      executionId: 1003,
      notified: false,
    };
    let delivered: Promise<void> | undefined;
    vi.mocked(runLocalAgentInvocation).mockImplementationOnce(async (params) => {
      delivered = params.terminationBarrier;
      registry.register({ ...wake, status: 'running' });
      params.onTaskRegistered?.({
        ...wake,
        outputPath: '/wake.output',
        transcriptPath: '',
      });
      return {
        taskId: wake.taskId,
        agentId: wake.agentId,
        finalResult: 'interim findings',
        terminateReason: AgentTerminateMode.MAX_TURNS,
        terminationDetails: { maxTurns: 300 },
        toolResult: {
          llmContent: [{ text: 'interim findings' }],
          returnDisplay: 'interim findings',
        },
      };
    });

    await resumeBackgroundAgentWithMessage({
      context: makeContext(registry),
      recipient,
      message: 'continue',
      origin: { kind: 'coordinator' },
    });
    await delivered;

    const queue = dequeueAllMatching((item) => item.sessionId === 'session-root');
    expect(queue).toHaveLength(1);
    const notification = parseTaskNotificationXml(String(queue[0]?.prompt));
    expect(notification).toMatchObject({
      taskId: 'wake-max-turns',
      status: 'completed',
      summary:
        'Agent "reviewer": Reached the maximum turn limit (300); partial progress returned.',
    });
    expect(String(queue[0]?.prompt)).toContain('Partial result:\ninterim findings');
  });

});
