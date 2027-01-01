/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createStoppedBackgroundTaskAttachment,
  ExecutionLifecycleService,
  isAgentTask,
  isActiveStatus,
  isInternalAgentTask,
  isTerminalStatus,
  isWorkflowTask,
  stopTask,
  type BackgroundTaskStatusAttachment,
  type TaskRegistry,
  type UnifiedTask,
} from '@qwen-code/core';

function recordStoppedTaskAttachment(
  registry: TaskRegistry | null,
  task: UnifiedTask,
  onRecordStoppedTask?: (attachment: BackgroundTaskStatusAttachment) => void,
): void {
  const stoppedTask =
    registry?.get(task.id) ?? ({ ...task, status: 'killed' } as UnifiedTask);
  const attachment = createStoppedBackgroundTaskAttachment(stoppedTask, 'user');
  if (!attachment) return;
  if (onRecordStoppedTask) {
    onRecordStoppedTask(attachment);
  } else {
    registry?.recordSilentTaskStatus(attachment);
  }
}

/**
 * Shared dismiss/kill logic for the unified task panel.
 *
 * - Terminal tasks (killed/completed/failed): removed from registry.
 * - Active tasks: killed via ExecutionLifecycleService, registry updated
 *   to 'killed', silent BackgroundTaskStatusAttachment recorded for the next
 *   user turn, and an info message emitted for agent tasks.
 * - Paused workflows: transitioned to 'killed' without restarting execution.
 */
export function dismissTask(
  registry: TaskRegistry | null,
  task: UnifiedTask,
  addInfoMessage?: (text: string) => void,
  onRecordStoppedTask?: (attachment: BackgroundTaskStatusAttachment) => void,
): void {
  if (registry?.isWaitingForBackgroundShell(task)) {
    void stopTask({
      registry,
      sessionId: task.sessionId,
      taskId: task.publicId ?? task.id,
      source: 'user',
    })
      .then(() => {
        recordStoppedTaskAttachment(registry, task, onRecordStoppedTask);
        addInfoMessage?.(`Agent "${task.description}" was stopped`);
      })
      .catch((error: unknown) => {
        addInfoMessage?.(`Could not stop task: ${String(error)}`);
      });
    return;
  }
  if (isTerminalStatus(task.status)) {
    registry?.remove(task.id);
  } else if (isInternalAgentTask(task) && task.killable === false) {
    addInfoMessage?.(
      `${task.agentName} is managed by the background service.`,
    );
  } else if (task.status === 'paused' && isWorkflowTask(task)) {
    registry?.update(task.id, {
      status: 'killed',
      endTime: Date.now(),
      notified: true,
    });
    recordStoppedTaskAttachment(registry, task, onRecordStoppedTask);
  } else if (isActiveStatus(task.status)) {
    if (task.type === 'local_bash' || task.type === 'monitor_ws') {
      // The lifecycle owns the terminal transition. A failed stop must remain
      // visible and retryable instead of being dismissed as already killed.
      const stopping =
        task.type === 'monitor_ws'
          ? ExecutionLifecycleService.kill(task.executionId, 'task_stop')
          : ExecutionLifecycleService.stopShellForUser(task.executionId);
      void stopping.then(
        () => {
          recordStoppedTaskAttachment(registry, task, onRecordStoppedTask);
        },
        (error: unknown) => {
          addInfoMessage?.(`Could not stop task: ${String(error)}`);
        },
      );
      return;
    }
    if (isWorkflowTask(task)) {
      registry?.kill(task.id, 'user_stop');
    }
    void ExecutionLifecycleService.kill(
      task.executionId,
      isWorkflowTask(task) ? 'user_stop' : undefined,
    );
    registry?.update(task.id, {
      status: 'killed',
      endTime: Date.now(),
      notified: true,
    });
    recordStoppedTaskAttachment(registry, task, onRecordStoppedTask);
    if (isAgentTask(task)) {
      addInfoMessage?.(`Agent "${task.description}" was stopped`);
    }
  }
}
