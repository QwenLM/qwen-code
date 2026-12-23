/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AgentLoopContext } from '../config/agent-loop-context.js';
import {
  getCommandQueue,
  isChildBackgroundShellNotification,
  remove,
  subscribeToCommandQueue,
} from '../services/messageQueueManager.js';
import type { TaskRegistry } from '../tasks/task-registry.js';
import { runLogger } from '../utils/runLogger.js';
import { hasOwnedBackgroundShell } from './background-shell-continuation.js';
import { resumeBackgroundAgentWithMessage } from './teams/agent-message-delivery.js';

export const MAX_BACKGROUND_WAKE_ATTEMPTS = 3;
const INITIAL_WAKE_BACKOFF_MS = 50;
const MAX_WAKE_BACKOFF_MS = 1_000;

export interface RouteBackgroundShellNotificationsOptions {
  signal?: AbortSignal;
}

/**
 * Watches the session command queue and TaskRegistry so background subagents
 * parked on their own background Bash/Monitor tasks automatically resume when
 * those child tasks emit or complete with a `<task-notification>`.
 */
export function routeBackgroundShellNotifications(
  context: AgentLoopContext,
  registry: TaskRegistry,
  options: RouteBackgroundShellNotificationsOptions = {},
): () => void {
  const sessionId = context.config.getSessionId();
  const starting = new Set<string>();
  const failureCounts = new Map<string, number>();
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let scheduledAt = Infinity;

  const schedule = (delayMs = 0) => {
    if (disposed || options.signal?.aborted) return;
    const dueAt = Date.now() + delayMs;
    if (timer !== undefined) {
      if (dueAt >= scheduledAt) return;
      clearTimeout(timer);
      timer = undefined;
    }
    scheduledAt = dueAt;
    timer = setTimeout(drain, delayMs);
    timer.unref?.();
  };

  const drain = () => {
    timer = undefined;
    scheduledAt = Infinity;
    if (disposed || options.signal?.aborted) return;

    const queue = getCommandQueue();
    const targetIds = new Set<string>();
    for (const cmd of queue) {
      if (
        isChildBackgroundShellNotification(cmd, sessionId) &&
        cmd.targetAgentId
      ) {
        targetIds.add(cmd.targetAgentId);
      }
    }

    for (const id of targetIds) {
      if (starting.has(id)) continue;
      const agent = registry.get(`a-${id}`);
      if (
        !agent ||
        agent.type !== 'local_agent' ||
        !agent.isBackgrounded
      ) {
        continue;
      }

      const notices = queue.filter(
        (cmd) =>
          cmd.commandMode === 'task-notification' &&
          cmd.sessionId === sessionId &&
          cmd.targetAgentId === id,
      );
      if (notices.length === 0) continue;

      // Never auto-wake an agent that terminated due to MAX_TURNS, failure, or stop.
      // Purge any residual child notifications addressed to it so they do not linger.
      if (
        agent.status === 'killed' ||
        agent.status === 'failed' ||
        (agent.status === 'completed' &&
          agent.waitingForBackgroundShell === false)
      ) {
        failureCounts.delete(id);
        remove(notices);
        continue;
      }

      if (
        agent.status !== 'completed' ||
        !agent.notified ||
        !hasOwnedBackgroundShell(registry, sessionId, id)
      ) {
        continue;
      }

      const first = notices[0]!;
      if (options.signal?.aborted) {
        continue;
      }
      const wakeController = new AbortController();
      const effectiveSignal = options.signal
        ? AbortSignal.any([wakeController.signal, options.signal])
        : wakeController.signal;
      const unregisterWake = registry.registerPendingAgentWake(
        id,
        wakeController,
      );
      let committed = false;
      let nextDelayMs = 0;

      starting.add(id);
      void resumeBackgroundAgentWithMessage({
        context,
        recipient: agent,
        message: notices.map((cmd) => String(cmd.prompt)).join('\n'),
        origin: first.origin ?? {
          kind: 'task-notification',
          taskType: 'local_bash',
        },
        parentToolUseId: agent.toolUseId,
        customContext: first.customContext,
        reuseTaskId: true,
        signal: effectiveSignal,
        onDeliveryCommitted: () => {
          committed = true;
          failureCounts.delete(id);
          remove(notices);
        },
      })
        .catch((error: unknown) => {
          if (disposed || effectiveSignal.aborted) {
            failureCounts.delete(id);
            return;
          }
          if (!committed) {
            const attempts = (failureCounts.get(id) ?? 0) + 1;
            if (attempts >= MAX_BACKGROUND_WAKE_ATTEMPTS) {
              failureCounts.delete(id);
              remove(notices);
              if (!hasOwnedBackgroundShell(registry, sessionId, id)) {
                registry.update(agent.id, {
                  waitingForBackgroundShell: false,
                  retainedMessages: undefined,
                });
              }
              runLogger.warn(
                `[BackgroundAgentWakeRouter] Dropping child background notifications for agent ${id} after ${attempts} failed wake attempts:`,
                error,
              );
              return;
            }
            failureCounts.set(id, attempts);
            nextDelayMs = Math.min(
              MAX_WAKE_BACKOFF_MS,
              INITIAL_WAKE_BACKOFF_MS * 2 ** (attempts - 1),
            );
          }
          runLogger.warn(
            `[BackgroundAgentWakeRouter] Failed to resume agent ${id}:`,
            error,
          );
        })
        .finally(() => {
          unregisterWake();
          starting.delete(id);
          if (!disposed && !options.signal?.aborted) {
            schedule(nextDelayMs);
          }
        });
    }
  };

  const onAbort = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
      scheduledAt = Infinity;
    }
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  const unsubscribeQueue = subscribeToCommandQueue(() => schedule(0));
  const onTaskUpdated = () => schedule(0);
  registry.on('task_updated', onTaskUpdated);
  schedule(0);

  return () => {
    disposed = true;
    options.signal?.removeEventListener('abort', onAbort);
    onAbort();
    unsubscribeQueue();
    registry.off('task_updated', onTaskUpdated);
  };
}
