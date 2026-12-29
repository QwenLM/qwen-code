/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Builds XML `<task-notification>` messages for background task completions
 * and stall notifications.
 */

import {
  TASK_NOTIFICATION_TAG,
  TASK_ID_TAG,
  AGENT_ID_TAG,
  TOOL_USE_ID_TAG,
  OUTPUT_FILE_TAG,
  STATUS_TAG,
  SUMMARY_TAG,
  BACKGROUND_BASH_SUMMARY_PREFIX,
  escapeXml,
  unescapeXml,
} from '../constants/xmlTags.js';

/**
 * Extract the text content of the first `<tag>...</tag>` in `text`.
 * Returns `null` when the tag is absent.
 */
export function extractXmlTagContent(
  text: string,
  tag: string,
): string | null {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = text.match(
    new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)</${escaped}>`),
  );
  return match?.[1] !== undefined ? unescapeXml(match[1].trim()) : null;
}

export type TaskNotificationStatus = 'completed' | 'failed' | 'killed' | 'stopped';

export const BACKGROUND_BASH_DEADLINE_NOTE =
  'If the work in progress still needs it, start it again with `run_in_background` and a longer `timeout`. If it already had the longest `timeout` allowed, do not restart it. Either way, report that it was stopped.';

export const LOCAL_AGENT_COMPLETION_NOTE =
  'A task-notification fires each time this agent stops with no live background children of its own. The agent-id identifies this agent across runs. Resuming a completed agent starts a new run with its own task-id.';

export interface TaskNotificationParams {
  taskId: string | number;
  /** Stable SendMessage address across runs of a local agent. */
  agentId?: string;
  outputPath: string;
  /** Omit to produce a statusless notification (e.g. stall pings). */
  status?: TaskNotificationStatus;
  summary: string;
  toolUseId?: string;
  /** Final buffered Monitor output delivered with its terminal status. */
  event?: string;
  /** Optional final result snippet for agent-style task notifications. */
  result?: string;
  note?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  usage?: {
    totalTokens: number;
    toolUses: number;
    durationMs: number;
  };
}

export interface ParsedTaskNotification {
  taskId: string;
  agentId?: string;
  toolUseId?: string;
  outputFile: string;
  status?: TaskNotificationStatus;
  summary: string;
  usage?: {
    total_tokens: number;
    tool_uses: number;
    duration_ms: number;
  };
}

/** Build the model-visible notification for one Monitor stdout event. */
export function buildMonitorEventNotificationXml(params: {
  description: string;
  event: string;
  taskId: string;
}): string {
  return `<${TASK_NOTIFICATION_TAG}>
<${TASK_ID_TAG}>${escapeXml(params.taskId)}</${TASK_ID_TAG}>
<${SUMMARY_TAG}>Monitor event: "${escapeXml(params.description)}"</${SUMMARY_TAG}>
<event>${escapeXml(params.event)}</event>
</${TASK_NOTIFICATION_TAG}>`;
}

/**
 * Build a `<task-notification>` XML string.
 *
 * Example output:
 * ```xml
 * <task-notification>
 * <task-id>12345</task-id>
 * <output-file>/tmp/tasks/task-12345.output</output-file>
 * <status>completed</status>
 * <summary>Background command "ls -la" completed (exit code 0)</summary>
 * </task-notification>
 * ```
 */
export function buildTaskNotificationXml(
  params: TaskNotificationParams,
): string {
  const agentIdLine = params.agentId
    ? `\n<${AGENT_ID_TAG}>${escapeXml(params.agentId)}</${AGENT_ID_TAG}>`
    : '';

  const toolUseIdLine = params.toolUseId
    ? `\n<${TOOL_USE_ID_TAG}>${params.toolUseId}</${TOOL_USE_ID_TAG}>`
    : '';

  const outputFileLine = params.outputPath
    ? `\n<${OUTPUT_FILE_TAG}>${escapeXml(params.outputPath)}</${OUTPUT_FILE_TAG}>`
    : '';

  const statusLine = params.status
    ? `\n<${STATUS_TAG}>${params.status}</${STATUS_TAG}>`
    : '';

  const eventLine = params.event
    ? `\n<event>${escapeXml(params.event)}</event>`
    : '';

  const noteLine = params.note ? `\n<note>${escapeXml(params.note)}</note>` : '';

  const resultLine = params.result
    ? `\n<result>${escapeXml(params.result)}</result>`
    : '';

  const usageLine = params.usage
    ? `\n<usage><subagent_tokens>${params.usage.totalTokens}</subagent_tokens><tool_uses>${params.usage.toolUses}</tool_uses><duration_ms>${params.usage.durationMs}</duration_ms></usage>`
    : '';

  const worktreeLine = params.worktreePath
    ? `\n<worktree><worktreePath>${escapeXml(params.worktreePath)}</worktreePath>${params.worktreeBranch ? `<worktreeBranch>${escapeXml(params.worktreeBranch)}</worktreeBranch>` : ''}</worktree>`
    : '';

  return `<${TASK_NOTIFICATION_TAG}>
<${TASK_ID_TAG}>${escapeXml(String(params.taskId))}</${TASK_ID_TAG}>${agentIdLine}${toolUseIdLine}${outputFileLine}${statusLine}
<${SUMMARY_TAG}>${escapeXml(params.summary)}</${SUMMARY_TAG}>${eventLine}${noteLine}${resultLine}${usageLine}${worktreeLine}
</${TASK_NOTIFICATION_TAG}>`;
}

export function parseTaskNotificationXml(
  input: string,
): ParsedTaskNotification | null {
  if (
    !input.includes(`<${TASK_NOTIFICATION_TAG}>`) ||
    !input.includes(`</${TASK_NOTIFICATION_TAG}>`)
  ) {
    return null;
  }

  const readTag = (tag: string): string | undefined => {
    const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = input.match(
      new RegExp(`<${escaped}>([\\s\\S]*?)</${escaped}>`),
    );
    return match ? unescapeXml((match[1] ?? '').trim()) : undefined;
  };

  const taskId = readTag(TASK_ID_TAG);
  const outputFile = readTag(OUTPUT_FILE_TAG) ?? '';
  const summary = readTag(SUMMARY_TAG);
  if (!taskId || summary === undefined) {
    return null;
  }

  const statusText = readTag(STATUS_TAG);
  const status =
    statusText === 'completed' ||
    statusText === 'failed' ||
    statusText === 'killed' ||
    statusText === 'stopped'
      ? statusText
      : undefined;
  const totalTokens = Number(readTag('subagent_tokens'));
  const toolUses = Number(readTag('tool_uses'));
  const durationMs = Number(readTag('duration_ms'));
  const usage =
    Number.isFinite(totalTokens) &&
    Number.isFinite(toolUses) &&
    Number.isFinite(durationMs)
      ? {
          total_tokens: totalTokens,
          tool_uses: toolUses,
          duration_ms: durationMs,
        }
      : undefined;

  const agentId = readTag(AGENT_ID_TAG);

  return {
    taskId,
    ...(agentId ? { agentId } : {}),
    toolUseId: readTag(TOOL_USE_ID_TAG),
    outputFile,
    status,
    summary,
    ...(usage ? { usage } : {}),
  };
}

/**
 * Build a completion summary string.
 *
 * @param description - The command description (e.g. "npm test")
 * @param status - The terminal status
 * @param exitCode - The process exit code (optional)
 */
export function buildCompletionSummary(
  description: string,
  status: TaskNotificationStatus,
  exitCode?: number,
  exitNote?: string,
): string {
  switch (status) {
    case 'completed': {
      const outcome = exitNote ? `${exitCode}: ${exitNote}` : exitCode;
      const code = exitCode !== undefined ? ` (exit code ${outcome})` : '';
      return `${BACKGROUND_BASH_SUMMARY_PREFIX}"${description}" completed${code}`;
    }
    case 'failed':
      return `${BACKGROUND_BASH_SUMMARY_PREFIX}"${description}" failed${exitCode !== undefined ? ` with exit code ${exitCode}` : ''}`;
    case 'killed':
      return `${BACKGROUND_BASH_SUMMARY_PREFIX}"${description}" was stopped`;
    default:
      return `${BACKGROUND_BASH_SUMMARY_PREFIX}"${description}" ${status}`;
  }
}

/** Build the terminal summary used by Monitor tasks. */
export function buildMonitorCompletionSummary(
  description: string,
  status: TaskNotificationStatus,
  exitCode?: number,
  hasOutput?: boolean,
): string {
  const code = exitCode !== undefined ? ` (exit ${exitCode})` : '';
  switch (status) {
    case 'completed':
      return hasOutput === false
        ? `Monitor "${description}" ended without producing output${code}`
        : `Monitor "${description}" stream ended`;
    case 'failed':
      return `Monitor "${description}" script failed${code}`;
    case 'killed':
    case 'stopped':
      return `Monitor "${description}" stopped`;
    default:
      return `Monitor "${description}" stream ended`;
  }
}
