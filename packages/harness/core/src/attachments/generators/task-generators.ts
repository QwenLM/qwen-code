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
import type { UnifiedTask } from '../../tasks/unified-task.js';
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
      (task.type !== 'local_agent' &&
        task.type !== 'local_bash' &&
        task.type !== 'monitor_ws') ||
      task.sessionId !== sessionId ||
      !task.isBackgrounded ||
      task.completionBehavior === 'silent'
    ) {
      continue;
    }

    if (task.type === 'local_bash' || task.type === 'monitor_ws') {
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
          kind:
            task.type === 'monitor_ws' || task.kind === 'monitor'
              ? 'monitor'
              : 'shell',
          taskId: task.publicId ?? task.id,
          description: clipTaskText(task.description),
          status: 'running',
          command:
            task.type === 'local_bash' ? clipTaskText(task.command) : undefined,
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

/**
 * 为外部手动停止（如 TUI `dismissTask` 或 SDK `stop_task`）的主会话后台任务构造 `killed` 状态附件。
 *
 * 只覆盖主会话拥有且对模型可见的后台子 Agent / 队友 / Shell / Monitor / Workflow；
 * 前台任务、静默任务、子 Agent 自有任务以及缺少 `toolUseId` 的非工具后台进程返回 `null`。
 */
export function createStoppedBackgroundTaskAttachment(
  task: UnifiedTask | undefined,
  stoppedBy?: 'user' | 'sdk',
): BackgroundTaskStatusAttachment | null {
  if (
    !task ||
    task.status !== 'killed' ||
    task.completionBehavior === 'silent' ||
    task.ownerAgentId !== undefined
  ) {
    return null;
  }

  if (task.type === 'local_workflow') {
    return new BackgroundTaskStatusAttachment({
      type: 'background_task_status',
      kind: 'workflow',
      taskId: task.publicId ?? task.id,
      description: clipTaskText(task.description),
      status: 'killed',
      ...(stoppedBy ? { stoppedBy } : {}),
    });
  }

  if (
    task.type !== 'local_agent' &&
    task.type !== 'in_process_teammate' &&
    task.type !== 'local_bash' &&
    task.type !== 'monitor_ws'
  ) {
    return null;
  }

  if (!task.isBackgrounded) {
    return null;
  }

  if (task.type === 'local_bash' || task.type === 'monitor_ws') {
    if (!task.toolUseId) return null;
    return new BackgroundTaskStatusAttachment({
      type: 'background_task_status',
      kind:
        task.type === 'monitor_ws' || task.kind === 'monitor'
          ? 'monitor'
          : 'shell',
      taskId: task.publicId ?? task.id,
      description: clipTaskText(task.description),
      status: 'killed',
      ...(stoppedBy ? { stoppedBy } : {}),
    });
  }

  return new BackgroundTaskStatusAttachment({
    type: 'background_task_status',
    kind: 'agent',
    taskId: task.agentId,
    description: clipTaskText(task.description),
    status: 'killed',
    ...(stoppedBy ? { stoppedBy } : {}),
  });
}

/**
 * 排空轮次在途期间暂存的后台任务状态附件。
 */
export function drainPendingBackgroundTaskStatusAttachments(
  ctx: AttachmentToolUseContext,
): BackgroundTaskStatusAttachment[] {
  const pending = ctx.pendingBackgroundTaskStatusAttachments;
  if (!pending || pending.length === 0) return [];
  return pending.splice(0);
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
