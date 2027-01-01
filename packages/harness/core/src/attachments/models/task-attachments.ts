/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BaseAttachment } from './base-attachment.js';
import type { AttachmentData } from '../types.js';
import type { ModelStreamUserMessage } from '../../provider/modelStreamRequest.js';
import {
  SEND_MESSAGE_TOOL_NAME,
  TASK_CREATE_TOOL_NAME,
  TASK_STOP_TOOL_NAME,
  TASK_UPDATE_TOOL_NAME,
  WRITE_TODOS_TOOL_NAME,
} from '../../tools/tool-names.js';
import { systemReminder } from '../message-helpers.js';

/** Point-in-time snapshot of a background task captured from the live registry at compaction. */
export class BackgroundTaskStatusAttachment extends BaseAttachment {
  readonly type = 'background_task_status' as const;
  declare kind: 'agent' | 'shell' | 'monitor' | 'workflow';
  declare taskId: string;
  declare description: string;
  declare status?: 'running' | 'completed' | 'failed' | 'killed';
  declare stoppedBy?: 'user' | 'sdk';
  declare command?: string;
  declare progress?: string;
  declare error?: string;
  declare toolUseCount?: number;
  declare outputPath?: string;
  declare canMessage?: boolean;
  declare canStop?: boolean;

  constructor(data: AttachmentData<BackgroundTaskStatusAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    if (this.status === 'killed') {
      const actor =
        this.stoppedBy === 'user'
          ? ' by the user'
          : this.stoppedBy === 'sdk'
            ? ' by the user or by the app connected to this session'
            : '';
      const guidance = this.stoppedBy
        ? this.kind === 'workflow'
          ? ' No result will follow unless the user has it resumed.'
          : ' Do not start it again unless the user asks.'
        : '';
      return [
        systemReminder(
          `Background ${this.kind} ${quoteTaskField(this.taskId)} (${quoteTaskField(this.description)}) was stopped${actor}.${guidance}`,
        ),
      ];
    }
    if (this.status === 'completed' || this.status === 'failed') {
      const lines = [
        `Background ${this.kind} ${quoteTaskField(this.taskId)} (${quoteTaskField(this.description)}) has ${this.status}.`,
      ];
      if (this.error) lines.push(`Error: ${quoteTaskField(this.error)}.`);
      if (this.outputPath) {
        const followUpHint =
          this.kind === 'agent' &&
          this.status === 'completed' &&
          this.canMessage
            ? ` (if you cannot read it and do not already have its result, ask agent ${quoteTaskField(this.taskId)} with ${SEND_MESSAGE_TOOL_NAME})`
            : '';
        lines.push(
          `Read the output file to retrieve the result: ${sanitizeTaskPath(this.outputPath)}${followUpHint}.`,
        );
      } else if (this.kind === 'agent' && this.canMessage) {
        lines.push(
          `Use ${SEND_MESSAGE_TOOL_NAME} with the agent ID if you do not already have its result.`,
        );
      }
      return [systemReminder(lines.join(' '))];
    }
    const lines = [
      `Background ${this.kind} ${quoteTaskField(this.taskId)} (${quoteTaskField(this.description)}) was still running at compaction. Do not start it again.`,
    ];
    if (this.command) lines.push(`Command: ${quoteTaskField(this.command)}.`);
    if (this.canStop)
      lines.push(`To restart it, stop it with ${TASK_STOP_TOOL_NAME} first.`);
    if (this.progress)
      lines.push(`Progress: ${quoteTaskField(this.progress)}.`);
    if (this.kind === 'agent')
      lines.push('You will be notified when it finishes.');
    if (this.toolUseCount)
      lines.push(`Tool calls so far: ${this.toolUseCount}.`);
    if (this.outputPath)
      lines.push(`Output: ${sanitizeTaskPath(this.outputPath)}.`);
    if (this.canMessage)
      lines.push(
        `Use ${SEND_MESSAGE_TOOL_NAME} with the agent ID to follow up.`,
      );
    return [systemReminder(lines.join(' '))];
  }
}

function quoteTaskField(value: string): string {
  return JSON.stringify(value).replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function sanitizeTaskPath(value: string): string {
  return value.replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/**
 * Periodic reminder of current task list (TodoV2 mode).
 * Throttle: every 10 turns after 10 consecutive turns without TaskCreate or TaskUpdate.
 */
export class TaskReminderAttachment extends BaseAttachment {
  readonly type = 'task_reminder' as const;
  declare content: Array<import('../../tasks/task-list-types.js').TaskListItem>;
  declare itemCount: number;

  constructor(data: AttachmentData<TaskReminderAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    const taskItems = this.content
      .map((task) => `#${task.id}. [${task.status}] ${task.subject}`)
      .join('\n');
    let reminder =
      `The task tools haven't been used recently. If you're working on tasks that would benefit from tracking progress, ` +
      `consider using ${TASK_CREATE_TOOL_NAME} to add new tasks and ${TASK_UPDATE_TOOL_NAME} to update task status ` +
      `(set to in_progress when starting, completed when done). Also consider cleaning up the task list if it has become stale. ` +
      `Only use these if relevant to the current work. This is just a gentle reminder - ignore if not applicable.\n`;
    if (taskItems.length > 0) {
      reminder += `\n\nHere are the existing tasks:\n\n${taskItems}`;
    }
    return [systemReminder(reminder)];
  }
}

/**
 * Periodic reminder of current todo list.
 * Throttle: same as task_reminder.
 */
export class TodoReminderAttachment extends BaseAttachment {
  readonly type = 'todo_reminder' as const;
  declare content: Array<import('../../tools/tools.js').Todo>;
  declare itemCount: number;

  constructor(data: AttachmentData<TodoReminderAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    const todos = this.content;
    const todoItems = todos
      .map(
        (todo, i) =>
          `${i + 1}. [${todo.status ?? 'pending'}] ${todo.description ?? ''}`,
      )
      .join('\n');

    let message =
      `The ${WRITE_TODOS_TOOL_NAME} tool hasn't been used recently. ` +
      `If you're working on tasks that would benefit from todo tracking, ` +
      `consider using the ${WRITE_TODOS_TOOL_NAME} tool. ` +
      `Also consider cleaning up the todo list if it has become stale and no ` +
      `longer matches what you are working on. Only use it if it's relevant to ` +
      `the current work. This is just a gentle reminder - ignore if not ` +
      `applicable. Make sure that you NEVER mention this reminder to the user`;

    if (todoItems) {
      message += `\n\nHere are the existing contents of your todo list:\n\n[${todoItems}]`;
    }

    return [systemReminder(message)];
  }
}
