/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Message } from '../../protocol/transcript/message.js';
import type { ModelToolUseBlock } from '../../provider/event/modelCompleteEvent.js';
import type { Config } from '../../config/config.js';
import { EVICT_GRACE_MS } from '../../tasks/task-registry.js';
import type { TaskStore } from '../../tasks/task-store.js';
import {
  POWERSHELL_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  SEND_MESSAGE_TOOL_NAME,
  SHELL_TOOL_NAME,
  TASK_MUTATION_TOOL_NAMES,
  TASK_STOP_TOOL_NAME,
} from '../../tools/tool-names.js';
import { BRAND_FIXED_ENV_PREFIX } from '../../config/brand.js';
import {
  BackgroundTaskStatusAttachment,
  TaskReminderAttachment,
  type AttachmentExternalContext,
  type AttachmentToolUseContext,
} from '../types.js';
import { isThinkingOnlyMessage } from './todo-generators.js';

/**
 * Snapshot background tasks visible to the compacting conversation.
 *
 * Running tasks receive a live status reminder so the model does not launch
 * duplicates. Recently finished or unnotified local agents receive a lightweight
 * pointer (output file / SendMessage) rather than inlining result bodies.
 */
export function getBackgroundTaskStatusAttachments(
  config: Config | undefined,
  ctx: AttachmentToolUseContext,
  tools?: AttachmentExternalContext['toolRegistry'],
): BackgroundTaskStatusAttachment[] {
  const registry = config?.taskRegistry;
  if (!registry) return [];

  const sessionId = config.getSessionId();
  const isSubagent = ctx.isMainAgent === false;
  const currentAgentId = isSubagent ? ctx.agentId : undefined;
  if (isSubagent && !currentAgentId) return [];

  const canRead = [
    READ_FILE_TOOL_NAME,
    SHELL_TOOL_NAME,
    POWERSHELL_TOOL_NAME,
  ].some((name) => tools?.hasToolEnabled(name));
  const canMessage = Boolean(tools?.hasToolEnabled(SEND_MESSAGE_TOOL_NAME));
  const canStop = Boolean(tools?.hasToolEnabled(TASK_STOP_TOOL_NAME));
  const now = Date.now();
  const statuses: BackgroundTaskStatusAttachment[] = [];

  for (const task of registry.all()) {
    if (
      (task.type !== 'local_agent' && task.type !== 'local_bash') ||
      task.sessionId !== sessionId ||
      !task.isBackgrounded ||
      task.completionBehavior === 'silent'
    ) {
      continue;
    }

    if (task.type === 'local_bash') {
      if (
        task.status !== 'running' ||
        !task.toolUseId ||
        task.ownerAgentId !== currentAgentId
      ) {
        continue;
      }
      statuses.push(
        new BackgroundTaskStatusAttachment({
          type: 'background_task_status',
          kind: task.kind === 'monitor' ? 'monitor' : 'shell',
          taskId: task.publicId ?? task.id,
          description: clipTaskText(task.description),
          status: 'running',
          command: clipTaskText(task.command),
          outputPath: canRead ? task.outputPath : undefined,
          canStop,
        }),
      );
      continue;
    }

    if (
      task.status === 'pending' ||
      task.status === 'paused' ||
      (currentAgentId !== undefined && task.agentId === currentAgentId) ||
      task.ownerAgentId !== currentAgentId
    ) {
      continue;
    }

    if (task.status === 'running') {
      const activity = task.progress?.recentActivity?.findLast(
        (item) => item.type === 'tool_call',
      );
      const progress = activity?.description || activity?.displayName;
      statuses.push(
        new BackgroundTaskStatusAttachment({
          type: 'background_task_status',
          kind: 'agent',
          taskId: task.agentId,
          description: clipTaskText(task.description),
          status: 'running',
          progress: progress ? clipTaskText(progress) : undefined,
          toolUseCount: task.progress?.toolUseCount,
          outputPath: canRead ? task.outputPath : undefined,
          canMessage,
        }),
      );
      continue;
    }

    // Terminal agents stay visible only while unnotified or within the grace
    // window, so UI-retained tasks from much earlier do not pollute compaction.
    const withinGrace =
      now < (task.endTime ?? task.startTime) + EVICT_GRACE_MS;
    if (task.notified && !withinGrace) continue;

    statuses.push(
      new BackgroundTaskStatusAttachment({
        type: 'background_task_status',
        kind: 'agent',
        taskId: task.agentId,
        description: clipTaskText(task.description),
        status: task.status,
        error: task.error ? clipTaskText(task.error) : undefined,
        outputPath: canRead ? task.outputPath : undefined,
        canMessage,
      }),
    );
  }

  return statuses;
}

function clipTaskText(text: string): string {
  return text.length > 512 ? `${text.slice(0, 511)}…` : text;
}

export const TASK_REMINDER_CONFIG = {
  TURNS_SINCE_UPDATE: 10,
  TURNS_BETWEEN_REMINDERS: 10,
} as const;

export async function getTaskReminderAttachments(
  messages: readonly Message[] | undefined,
  taskStore: Pick<TaskStore, 'listTasks'> | undefined,
  isTaskUpdateToolEnabled: boolean,
): Promise<TaskReminderAttachment[]> {
  if (
    !taskStore ||
    !isTaskUpdateToolEnabled ||
    !messages ||
    messages.length === 0 ||
    process.env[`${BRAND_FIXED_ENV_PREFIX}TASK_REMINDER_MODE`] === 'off'
  ) {
    return [];
  }

  const { turnsSinceLastUpdate, turnsSinceLastReminder } =
    deriveTaskReminderCounts(messages);
  if (
    turnsSinceLastUpdate < TASK_REMINDER_CONFIG.TURNS_SINCE_UPDATE ||
    turnsSinceLastReminder < TASK_REMINDER_CONFIG.TURNS_BETWEEN_REMINDERS
  ) {
    return [];
  }

  const tasks = await taskStore.listTasks();
  if (!tasks.some((task) => task.status !== 'completed')) return [];

  return [
    new TaskReminderAttachment({
      type: 'task_reminder',
      content: tasks,
      itemCount: tasks.length,
    }),
  ];
}

function deriveTaskReminderCounts(messages: readonly Message[]): {
  turnsSinceLastUpdate: number;
  turnsSinceLastReminder: number;
} {
  let turnsSinceLastUpdate = 0;
  let turnsSinceLastReminder = 0;
  let foundUpdate = false;
  let foundReminder = false;

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.type === 'assistant') {
      if (isThinkingOnlyMessage(message.message.content)) continue;
      if (!foundUpdate) {
        const mutation = message.message.content.find(
          (block): block is ModelToolUseBlock =>
            block.type === 'tool_use' &&
            TASK_MUTATION_TOOL_NAMES.has(block.name),
        );
        if (mutation) foundUpdate = true;
        else turnsSinceLastUpdate += 1;
      }
      if (!foundReminder) turnsSinceLastReminder += 1;
    } else if (
      message.type === 'attachment' &&
      message.attachment.type === 'task_reminder'
    ) {
      foundReminder = true;
    }
    if (foundUpdate && foundReminder) break;
  }

  return { turnsSinceLastUpdate, turnsSinceLastReminder };
}
