/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AgentLoopContext } from '../../config/agent-loop-context.js';
import type { MessageOrigin } from '../../input/types.js';
import { wrapTextByOrigin } from '../../input/origin-content-wrapping.js';
import { enqueue, enqueuePendingNotification } from '../../services/messageQueueManager.js';
import { buildTaskNotificationXml, type TaskNotificationParams } from '../../services/taskNotification.js';
import type { AgentUnifiedTask } from '../../tasks/unified-task.js';
import { runLogger } from '../../utils/runLogger.js';
import { runLocalAgentInvocation, type LocalAgentRegistration } from '../local-agent-runner.js';
import { snapshotCustomContext } from '../../utils/sessionIdContext.js';
import { AgentTerminateMode } from '../types.js';

interface PendingWake {
  registration: Promise<LocalAgentRegistration>;
  agentArgs: { query: string };
}

// A recipient lookup can precede another sender's asynchronous startup.
const startingWakes = new WeakMap<AgentLoopContext['config'], Map<string, PendingWake>>();

export async function resumeBackgroundAgentWithMessage(params: {
  context: AgentLoopContext;
  recipient: AgentUnifiedTask;
  message: string;
  origin: MessageOrigin;
  parentToolUseId?: string;
  customContext?: Readonly<Record<string, string>>;
}): Promise<{
  agentId: string;
  taskId: string;
  outputPath?: string;
  delivery: 'resumed' | 'joined' | 'queued';
}> {
  const { context, recipient } = params;
  let wakes = startingWakes.get(context.config);
  if (!wakes) {
    wakes = new Map();
    startingWakes.set(context.config, wakes);
  }
  const pending = wakes.get(recipient.agentId);
  if (pending) {
    // runLocalAgentInvocation reads this query after registration, including
    // messages that arrived while the transcript and task were being opened.
    pending.agentArgs.query += '\n\n' + wrapTextByOrigin(params.message, params.origin);
    const { agentId, taskId, outputPath } = await pending.registration;
    return { agentId, taskId, outputPath, delivery: 'joined' };
  }
  const current = context.taskRegistry?.get(recipient.id) ?? recipient;
  if (current.type === 'local_agent' && current.status === 'running') {
    enqueue({
      prompt: params.message,
      commandMode: 'prompt',
      priority: 'next',
      isMeta: true,
      sessionId: context.config.getSessionId(),
      targetAgentId: current.agentId,
      origin: params.origin,
    });
    return { agentId: current.agentId, taskId: current.taskId, outputPath: current.outputPath, delivery: 'queued' };
  }
  if (current.status === 'killed') throw new Error('Agent was stopped.');
  const definition = params.context.config
    .getAgentRegistry()
    .getDefinition(params.recipient.agentType);
  if (!definition || definition.kind !== 'local') {
    throw new Error(
      `Agent type "${params.recipient.agentType}" is not available for local resume.`,
    );
  }

  let registered: LocalAgentRegistration | undefined;
  let resolveRegistered!: (task: LocalAgentRegistration) => void;
  let rejectRegistered!: (error: unknown) => void;
  const taskRegistered = new Promise<LocalAgentRegistration>((resolve, reject) => {
    resolveRegistered = resolve;
    rejectRegistered = reject;
  });
  const agentArgs = { query: wrapTextByOrigin(params.message, params.origin) };
  wakes.set(recipient.agentId, { registration: taskRegistered, agentArgs });
  let finishDelivery!: () => void;
  // A stop is confirmed only after its final notification has an owner.
  const terminationBarrier = new Promise<void>((resolve) => {
    finishDelivery = resolve;
  });
  const resumed = runLocalAgentInvocation({
    definition,
    context: params.context,
    agentArgs,
    signal: new AbortController().signal,
    description: params.recipient.description,
    invocationName: params.recipient.agentName,
    cwdOverride: params.recipient.worktreePath,
    modelOverride: params.recipient.resolvedModel,
    parentToolUseId: params.parentToolUseId,
    customContext: params.customContext,
    completionBehavior: 'notify',
    terminationBarrier,
    emitSdkSideEvents: true,
    emitSdkTaskNotification: false,
    agentId: params.recipient.agentId,
    resumeFromTranscript: true,
    taskType: 'local_agent',
    onTaskRegistered: (task) => {
      registered = task;
      params.context.taskRegistry?.update(`a-${task.agentId}`, {
        prompt: agentArgs.query,
        isBackgrounded: true,
      } as Partial<AgentUnifiedTask>, task.executionId);
      wakes.delete(recipient.agentId);
      resolveRegistered(task);
    },
  });

  // The queued notification feeds both the SDK projection and the parent turn.
  const deliver = (
    task: LocalAgentRegistration,
    details: Pick<TaskNotificationParams, 'status' | 'summary' | 'result' | 'usage'>,
  ) => {
    enqueuePendingNotification({
      prompt: buildTaskNotificationXml({
        taskId: task.taskId,
        agentId: task.agentId,
        outputPath: task.outputPath,
        toolUseId: params.parentToolUseId,
        ...details,
      }),
      commandMode: 'task-notification',
      priority: 'next',
      sessionId: params.context.config.getSessionId(),
      targetAgentId: params.recipient.ownerAgentId,
      ...(params.customContext !== undefined
        ? { customContext: snapshotCustomContext(params.customContext) }
        : {}),
    });
    params.context.taskRegistry?.markNotified(`a-${task.agentId}`, task.executionId);
  };
  const label = `Agent "${params.recipient.agentName}"`;
  void resumed.then(
    (outcome) => {
      if (!registered) return;
      const completed = outcome.terminateReason === AgentTerminateMode.GOAL;
      deliver(registered, {
        status: completed ? 'completed' : 'failed',
        summary: completed ? `${label} finished` : `${label} failed`,
        result: outcome.finalResult,
        usage: {
          totalTokens: outcome.totalTokens ?? 0,
          toolUses: outcome.toolCalls ?? 0,
          durationMs: outcome.durationMs ?? 0,
        },
      });
    },
    (error: unknown) => {
      if (!registered) {
        wakes.delete(recipient.agentId);
        rejectRegistered(error);
        return;
      }
      const id = `a-${registered.agentId}`;
      const message = error instanceof Error ? error.message : String(error);
      const stopped =
        (error instanceof Error && error.name === 'AbortError') || message.includes('Aborted');
      const registry = params.context.taskRegistry;
      if (stopped && registry && !registry.claimAgentStoppedNotification(id, registered.executionId)) {
        registry.markNotified(id, registered.executionId);
        return;
      }
      deliver(registered, {
        status: stopped ? 'stopped' : 'failed',
        summary: stopped ? `${label} was stopped` : `${label} failed`,
        result: message,
      });
      if (!stopped) runLogger.warn(`[AgentMessageDelivery] ${label} failed after resume:`, error);
    },
  ).finally(finishDelivery).catch((error: unknown) => {
    runLogger.warn(`[AgentMessageDelivery] Could not queue notification for ${registered?.taskId}`, error);
  });

  const { agentId, taskId, outputPath } = await taskRegistered;
  return { agentId, taskId, outputPath, delivery: 'resumed' };
}
