/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionTaskWithWorkflowStatus } from '@qwen-code/sdk/daemon';
import { formatRuntime } from './formatRuntime';

export type TaskTranslator = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

export const DEFAULT_VISIBLE_SETTLED_LIMIT = 3;

function collapseWhitespaceOutsideQuotes(value: string): string {
  let result = '';
  let quote: "'" | '"' | 'ansi' | null = null;
  let pendingSpace = false;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    if (quote === "'") {
      result += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"' || quote === 'ansi') {
      if (ch === '\\' && i + 1 < value.length) {
        result += ch + value[i + 1];
        i += 1;
        continue;
      }
      result += ch;
      if (ch === (quote === 'ansi' ? "'" : '"')) quote = null;
      continue;
    }
    if (ch === '$' && value[i + 1] === "'") {
      if (pendingSpace) result += ' ';
      pendingSpace = false;
      quote = 'ansi';
      result += "$'";
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      if (pendingSpace) result += ' ';
      pendingSpace = false;
      quote = ch;
      result += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < value.length) {
      if (pendingSpace) result += ' ';
      pendingSpace = false;
      result += ch + value[i + 1];
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      pendingSpace = result.length > 0;
      continue;
    }
    if (pendingSpace) result += ' ';
    pendingSpace = false;
    result += ch;
  }
  return result;
}

/**
 * Returns the first physical command line of a shell command (skipping
 * leading blank and comment lines), collapsing whitespace runs only outside
 * quoted spans.
 *
 * It deliberately performs no shell lexing: continuation lines are never
 * joined, and quotes, backslashes, trailing continuation backslashes,
 * `$(...)` substitutions, subshells, and `;`/`&&` chains stay verbatim, so a
 * label can never reveal a rewritten command. The full raw command is always
 * available in the row tooltip.
 */
export function firstShellLine(command: string): string {
  const lines = command.split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    return collapseWhitespaceOutsideQuotes(line);
  }
  return collapseWhitespaceOutsideQuotes((lines[0] ?? command).trim());
}

export function formatTaskDisplayLabel(
  task: DaemonSessionTaskWithWorkflowStatus,
): string {
  switch (task.kind) {
    case 'shell': {
      const description = task.description?.trim() ?? '';
      const command = task.command?.trim() ?? '';
      if (description && description !== command) {
        return description;
      }
      if (command) {
        return firstShellLine(command);
      }
      return task.label?.trim() || task.id;
    }
    case 'monitor': {
      const description = task.description?.trim() ?? '';
      if (description) return description;
      const label = task.label?.trim() ?? '';
      if (label) return label;
      const command = task.command?.trim() ?? '';
      return command ? firstShellLine(command) : task.id;
    }
    case 'workflow':
      return task.label?.trim() || task.description?.trim() || task.id;
    case 'agent':
      return task.label?.trim() || task.description?.trim() || task.id;
  }
}

export function formatTaskTooltip(
  task: DaemonSessionTaskWithWorkflowStatus,
  displayLabel: string,
): string {
  if (task.kind === 'shell' || task.kind === 'monitor') {
    const command = task.command?.trim();
    if (!command) return displayLabel;
    if (command === displayLabel) return command;
    if (displayLabel === firstShellLine(command)) return command;
    return `${displayLabel}\n${command}`;
  }
  return displayLabel;
}

export interface PartitionedPanelTasks<T> {
  primary: T[];
  settled: T[];
  runningCount: number;
  totalCount: number;
  defaultSettledCollapsed: boolean;
}

function statusPriority(status: string): number {
  switch (status) {
    case 'running':
    case 'pausing':
      return 0;
    case 'failed':
      return 1;
    case 'paused':
      return 2;
    case 'completed':
    case 'cancelled':
      return 3;
    default:
      return 2;
  }
}

export function isRunningTaskStatus(status: string): boolean {
  return status === 'running' || status === 'pausing';
}

export function isSettledTaskStatus(status: string): boolean {
  return status === 'completed' || status === 'cancelled';
}

export function partitionAndSortPanelTasks<
  T extends { status: string; startTime?: number },
>(tasks: readonly T[]): PartitionedPanelTasks<T> {
  const indexed = tasks.map((task, index) => ({ task, index }));
  indexed.sort((left, right) => {
    const priorityDiff =
      statusPriority(left.task.status) - statusPriority(right.task.status);
    if (priorityDiff !== 0) return priorityDiff;
    const leftStart =
      typeof left.task.startTime === 'number' &&
      Number.isFinite(left.task.startTime)
        ? left.task.startTime
        : 0;
    const rightStart =
      typeof right.task.startTime === 'number' &&
      Number.isFinite(right.task.startTime)
        ? right.task.startTime
        : 0;
    if (rightStart !== leftStart) return rightStart - leftStart;
    return left.index - right.index;
  });

  const primary: T[] = [];
  const settled: T[] = [];
  let runningCount = 0;

  for (const { task } of indexed) {
    if (isRunningTaskStatus(task.status)) {
      runningCount += 1;
    }
    if (isSettledTaskStatus(task.status)) {
      settled.push(task);
    } else {
      primary.push(task);
    }
  }

  const defaultSettledCollapsed =
    settled.length > 0 &&
    (primary.length > 0 || settled.length > DEFAULT_VISIBLE_SETTLED_LIMIT);

  return {
    primary,
    settled,
    runningCount,
    totalCount: tasks.length,
    defaultSettledCollapsed,
  };
}

function formatTaskRuntimePart(runtimeMs: number | undefined): string | null {
  if (typeof runtimeMs !== 'number' || !Number.isFinite(runtimeMs)) {
    return null;
  }
  if (runtimeMs < 0) return null;
  return formatRuntime(runtimeMs);
}

/**
 * Formats compact secondary metrics for a task row in `EnvironmentPanel`:
 * - Shell: runtime + exit code (when present on non-running tasks)
 * - Monitor: runtime + event count + dropped line count (when > 0)
 * - Subagent: runtime + latest `recentActivities` entry (or tool use count)
 * - Workflow: runtime + current phase / dispatched progress
 */
export function formatTaskSecondaryMeta(
  task: DaemonSessionTaskWithWorkflowStatus,
  t: TaskTranslator,
): string | undefined {
  const parts: string[] = [];
  const runtime = formatTaskRuntimePart(task.runtimeMs);
  if (runtime) {
    parts.push(runtime);
  }

  switch (task.kind) {
    case 'shell': {
      if (
        !isRunningTaskStatus(task.status) &&
        typeof task.exitCode === 'number' &&
        Number.isFinite(task.exitCode)
      ) {
        parts.push(t('environment.taskMeta.exitCode', { code: task.exitCode }));
      }
      break;
    }
    case 'monitor': {
      if (typeof task.eventCount === 'number' && task.eventCount >= 0) {
        parts.push(
          t('environment.taskMeta.events', { count: task.eventCount }),
        );
      }
      if (typeof task.droppedLines === 'number' && task.droppedLines > 0) {
        parts.push(
          t('environment.taskMeta.dropped', { count: task.droppedLines }),
        );
      }
      break;
    }
    case 'agent': {
      const latestActivity = [...(task.recentActivities ?? [])]
        .reverse()
        .map((entry) => entry.description.trim() || entry.name.trim())
        .find((entry) => entry.length > 0);
      if (latestActivity) {
        parts.push(latestActivity);
      } else if (
        typeof task.stats?.toolUses === 'number' &&
        task.stats.toolUses > 0
      ) {
        parts.push(
          t('environment.taskMeta.tools', { count: task.stats.toolUses }),
        );
      }
      break;
    }
    case 'workflow': {
      const phase = task.currentPhase?.trim();
      if (phase) {
        parts.push(phase);
      } else if (
        typeof task.agentsDispatched === 'number' &&
        task.agentsDispatched > 0
      ) {
        parts.push(`${task.agentsCompleted}/${task.agentsDispatched}`);
      }
      break;
    }
  }

  return parts.length > 0 ? parts.join(' · ') : undefined;
}
