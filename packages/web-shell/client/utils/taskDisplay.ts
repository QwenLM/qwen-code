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

const EXPORT_CLAUSE_RE =
  /^export(?:\s+-[a-zA-Z]+)*\s+[A-Za-z_][A-Za-z0-9_]*(?:=.*)?$/;
const SET_CLAUSE_RE = /^set(?:\s+(?:[-+][a-zA-Z]*o\s+\S+|[-+][a-zA-Z]+))+$/;
const UNSET_CLAUSE_RE =
  /^unset(?:\s+-[fv])*\s+[A-Za-z_][A-Za-z0-9_]*(?:\s+[A-Za-z_][A-Za-z0-9_]*)*$/;
const SHOPT_CLAUSE_RE = /^shopt\s+-[suq]+\s+\S+(?:\s+\S+)*$/;

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function isShellBoilerplateClause(clause: string): boolean {
  const trimmed = clause.trim();
  if (!trimmed) return true;
  return (
    EXPORT_CLAUSE_RE.test(trimmed) ||
    SET_CLAUSE_RE.test(trimmed) ||
    UNSET_CLAUSE_RE.test(trimmed) ||
    SHOPT_CLAUSE_RE.test(trimmed)
  );
}

/**
 * Splits a single shell line on top-level `&&` and `;` operators while
 * preserving quoted segments so semicolons or `&&` inside quotes stay intact.
 */
function splitTopLevelShellClauses(line: string): string[] {
  const clauses: string[] = [];
  let start = 0;
  let quote: '"' | "'" | null = null;
  let escaped = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ';') {
      clauses.push(line.slice(start, i));
      start = i + 1;
      continue;
    }
    if (ch === '&' && line[i + 1] === '&') {
      clauses.push(line.slice(start, i));
      start = i + 2;
      i += 1;
    }
  }
  clauses.push(line.slice(start));
  return clauses;
}

function stripLeadingBoilerplateClauses(line: string): string {
  const clauses = splitTopLevelShellClauses(line);
  let index = 0;
  while (index < clauses.length && isShellBoilerplateClause(clauses[index]!)) {
    index += 1;
  }
  if (index >= clauses.length) return '';
  return collapseWhitespace(clauses[index]!);
}

/**
 * Strips leading pure shell environment boilerplate lines and chained leading
 * clauses (`export ...`, `set -e` / `set -o ...`, `unset ...`, `shopt ...`)
 * and returns the first substantive command. Falls back to the raw first
 * non-empty line if every clause is boilerplate.
 */
export function stripShellBoilerplate(command: string): string {
  const lines = command
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));

  for (const line of lines) {
    const substantive = stripLeadingBoilerplateClauses(line);
    if (substantive) return substantive;
  }

  const fallbackLine = lines[0] ?? command.trim();
  return collapseWhitespace(fallbackLine);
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
        return stripShellBoilerplate(command);
      }
      return task.label?.trim() || task.id;
    }
    case 'monitor': {
      const description = task.description?.trim() ?? '';
      if (description) return description;
      const label = task.label?.trim() ?? '';
      if (label) return label;
      const command = task.command?.trim() ?? '';
      return command ? stripShellBoilerplate(command) : task.id;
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
  if (task.kind === 'shell') {
    const command = task.command?.trim();
    if (command && command !== displayLabel) {
      return `${displayLabel}\n${command}`;
    }
    return command || displayLabel;
  }
  if (task.kind === 'monitor') {
    const command = task.command?.trim();
    if (command && command !== displayLabel) {
      return `${displayLabel}\n${command}`;
    }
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
