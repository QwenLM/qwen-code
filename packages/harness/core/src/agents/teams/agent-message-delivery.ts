/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AgentLoopContext } from '../../config/agent-loop-context.js';
import type { MessageOrigin } from '../../input/types.js';
import { wrapTextByOrigin } from '../../input/origin-content-wrapping.js';
import { enqueue } from '../../services/messageQueueManager.js';
import {
  LOCAL_AGENT_COMPLETION_NOTE,
  type TaskNotificationParams,
} from '../../services/taskNotification.js';
import { backgroundContinuationRegistry } from '../../tasks/background-continuation-registry.js';
import type { AgentUnifiedTask } from '../../tasks/unified-task.js';
import { runLogger } from '../../utils/runLogger.js';
import {
  backgroundAgentResult,
  hasOwnedBackgroundShell,
} from '../background-shell-continuation.js';
import { runLocalAgentInvocation, type LocalAgentRegistration } from '../local-agent-runner.js';
import { publishBackgroundAgentResult } from '../subagent-sdk-events.js';
import { snapshotCustomContext } from '../../utils/sessionIdContext.js';
import {
  AgentTerminateMode,
  formatMaxTurnsReachedNotice,
  isCompletedAgentTerminateMode,
  resolveMaxTurnsModelResultContent,
} from '../types.js';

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
  reuseTaskId?: boolean;
  signal?: AbortSignal;
  onDeliveryCommitted?: () => void;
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
  if (params.signal?.aborted) {
    throw new DOMException('Agent wake aborted', 'AbortError');
  }
  const pending = wakes.get(recipient.agentId);
  if (pending) {
    // runLocalAgentInvocation reads this query after registration, including
    // messages that arrived while the transcript and task were being opened.
    pending.agentArgs.query += '\n\n' + wrapTextByOrigin(params.message, params.origin);
    const { agentId, taskId, outputPath } = await pending.registration;
    params.onDeliveryCommitted?.();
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
    params.onDeliveryCommitted?.();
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
  const explicitName =
    params.recipient.agentName &&
    params.recipient.agentName !== params.recipient.agentType
      ? params.recipient.agentName
      : undefined;
  const labelName =
    explicitName ||
    params.recipient.description ||
    params.recipient.agentName ||
    params.recipient.agentType;
  const invocationAbortController = new AbortController();
  const onCallerAbort = () =>
    invocationAbortController.abort(params.signal?.reason ?? 'wake-aborted');
  if (params.signal) {
    if (params.signal.aborted) {
      wakes.delete(recipient.agentId);
      throw new DOMException('Agent wake aborted', 'AbortError');
    }
    params.signal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const resumed = runLocalAgentInvocation({
    definition,
    context: params.context,
    agentArgs,
    signal: invocationAbortController.signal,
    description: params.recipient.description,
    invocationName: explicitName,
    cwdOverride: params.recipient.worktreePath,
    modelOverride: params.recipient.resolvedModel,
    parentToolUseId: params.parentToolUseId ?? params.recipient.toolUseId,
    parentBusinessInfo: params.recipient.parentBusinessInfo,
    ownerAgentId: params.recipient.ownerAgentId,
    customContext: params.customContext,
    completionBehavior: 'notify',
    terminationBarrier,
    emitSdkSideEvents: true,
    emitSdkTaskNotification: false,
    agentId: params.recipient.agentId,
    taskId: params.reuseTaskId ? params.recipient.taskId : undefined,
    resumeFromTranscript: true,
    taskType: 'local_agent',
    onTaskRegistered: (task) => {
      if (params.signal?.aborted) {
        wakes.delete(recipient.agentId);
        invocationAbortController.abort(
          params.signal.reason ?? 'wake-aborted',
        );
        rejectRegistered(new DOMException('Agent wake aborted', 'AbortError'));
        return;
      }
      registered = task;
      params.context.taskRegistry?.update(`a-${task.agentId}`, {
        prompt: agentArgs.query,
        isBackgrounded: true,
        waitingForBackgroundShell: false,
      } as Partial<AgentUnifiedTask>, task.executionId);
      wakes.delete(recipient.agentId);
      params.onDeliveryCommitted?.();
      resolveRegistered(task);
    },
  });

  // The queued notification feeds both the SDK projection and the parent turn.
  const sessionId = params.context.config.getSessionId();
  const backgroundWakeBusinessId = params.recipient.parentBusinessInfo?.id;
  const deliver = (
    task: LocalAgentRegistration,
    details: Pick<
      TaskNotificationParams,
      | 'status'
      | 'summary'
      | 'note'
      | 'result'
      | 'usage'
      | 'worktreePath'
      | 'worktreeBranch'
    >,
  ) => {
    const continuationId = backgroundWakeBusinessId
      ? backgroundContinuationRegistry.register(
          sessionId,
          backgroundWakeBusinessId,
          params.context.config.getBuiltinSessionContext(),
        )
      : undefined;
    publishBackgroundAgentResult(
      {
        taskId: task.taskId,
        agentId: task.agentId,
        outputPath: task.outputPath,
        toolUseId: params.parentToolUseId ?? params.recipient.toolUseId,
        note: LOCAL_AGENT_COMPLETION_NOTE,
        ...details,
      },
      {
        sessionId,
        targetAgentId: params.recipient.ownerAgentId,
        backgroundWakeBusinessId,
        continuationId,
        ...(params.customContext !== undefined
          ? { customContext: snapshotCustomContext(params.customContext) }
          : {}),
      },
    );
    params.context.taskRegistry?.markNotified(`a-${task.agentId}`, task.executionId);
  };
  const label = `Agent "${labelName}"`;
  void resumed.then(
    (outcome) => {
      if (!registered) return;
      const completed = isCompletedAgentTerminateMode(outcome.terminateReason);
      const maxTurns = outcome.terminationDetails?.maxTurns;
      const isMaxTurns =
        outcome.terminateReason === AgentTerminateMode.MAX_TURNS &&
        maxTurns !== undefined;
      const waiting =
        outcome.terminateReason === AgentTerminateMode.GOAL &&
        Boolean(
          params.context.taskRegistry &&
            hasOwnedBackgroundShell(
              params.context.taskRegistry,
              sessionId,
              registered.agentId,
            ),
        );
      params.context.taskRegistry?.update(
        `a-${registered.agentId}`,
        {
          waitingForBackgroundShell: waiting,
          ...(!waiting && !params.context.config.getSessionPersistence()
            ? { retainedMessages: undefined }
            : {}),
        } as Partial<AgentUnifiedTask>,
        registered.executionId,
      );
      const completion = backgroundAgentResult(labelName, waiting);
      const fallbackWorktreePath = params.recipient.worktreeOwnership
        ? undefined
        : params.recipient.worktreePath;
      const effectiveWorktreePath =
        outcome.worktreePath ?? fallbackWorktreePath;
      const effectiveWorktreeBranch =
        outcome.worktreeBranch ??
        (effectiveWorktreePath ? params.recipient.worktreeBranch : undefined);
      deliver(registered, {
        status: completed ? 'completed' : 'failed',
        summary: isMaxTurns
          ? `${label}: ${formatMaxTurnsReachedNotice(maxTurns)}`
          : completed
            ? completion.summary
            : `${label} failed`,
        note:
          completed && !isMaxTurns
            ? completion.note
            : LOCAL_AGENT_COMPLETION_NOTE,
        result: isMaxTurns
          ? resolveMaxTurnsModelResultContent(outcome)
          : outcome.finalResult,
        worktreePath: effectiveWorktreePath,
        worktreeBranch: effectiveWorktreeBranch,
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
  ).finally(() => {
    params.signal?.removeEventListener('abort', onCallerAbort);
    finishDelivery();
  }).catch((error: unknown) => {
    runLogger.warn(`[AgentMessageDelivery] Could not queue notification for ${registered?.taskId}`, error);
  });

  const { agentId, taskId, outputPath } = await taskRegistered;
  return { agentId, taskId, outputPath, delivery: 'resumed' };
}
