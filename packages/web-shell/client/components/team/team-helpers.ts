/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionTeamMember,
  DaemonSessionTeamTask,
} from '@qwen-code/sdk/daemon';
import type { ACPToolCall, Message } from '../../adapters/types';
import { isSubAgentToolCall } from '../../adapters/toolClassification';
import {
  extractText,
  getSubagentDetailsUnavailableReason,
} from '../messages/toolFormatting';

export interface CreatedTeamInfo {
  teamName: string;
  teamCreatedAt?: number;
  toolCallId: string;
}

export interface TeamTaskSummary {
  total: number;
  completed: number;
  inProgress: number;
  pending: number;
  blocked: number;
  hasVerificationSignals: boolean;
  verifiedPassed: number;
  submittedAwaitingVerification: number;
  verificationFailed: number;
}

function sanitizeTeamName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function positiveFiniteInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

/**
 * Extract the created team identity from a completed `team_create` tool call.
 * Returns undefined for failed/running/cancelled calls or `team_delete` results.
 */
export function extractCreatedTeamInfo(
  tool: ACPToolCall,
): CreatedTeamInfo | undefined {
  if (tool.status !== 'completed' || tool.wasCancelled) {
    return undefined;
  }

  const rawOutput = asRecord(tool.rawOutput);
  if (rawOutput?.['type'] === 'team_result') {
    if (rawOutput['action'] !== 'created') {
      return undefined;
    }
    const teamName =
      typeof rawOutput['teamName'] === 'string'
        ? sanitizeTeamName(rawOutput['teamName'])
        : '';
    if (!teamName) return undefined;
    const teamCreatedAt = positiveFiniteInt(rawOutput['createdAt']);
    return {
      teamName,
      ...(teamCreatedAt !== undefined ? { teamCreatedAt } : {}),
      toolCallId: tool.callId,
    };
  }

  if (tool.toolName.toLowerCase() !== 'team_create') {
    return undefined;
  }

  const argName =
    typeof tool.args?.['team_name'] === 'string'
      ? sanitizeTeamName(tool.args['team_name'])
      : typeof tool.args?.['teamName'] === 'string'
        ? sanitizeTeamName(tool.args['teamName'])
        : '';
  if (argName) {
    return { teamName: argName, toolCallId: tool.callId };
  }

  const text = extractText(tool);
  const match = text ? /Team\s+"([^"]+)"\s+created\./.exec(text) : null;
  const parsedName = match?.[1] ? sanitizeTeamName(match[1]) : '';
  return parsedName
    ? { teamName: parsedName, toolCallId: tool.callId }
    : undefined;
}

/**
 * Build a deterministic session-scoped tab id for one team instance.
 * Repeated clicks on the same team resolve to the same tab id, while a new
 * team created later with the same name carries a distinct `teamCreatedAt`
 * (or `toolCallId`) so stale tab state is never reused.
 */
export function buildTeamTabId(
  sessionId: string,
  teamName: string,
  teamCreatedAt?: number,
  toolCallId?: string,
): string {
  const instanceKey =
    teamCreatedAt !== undefined
      ? `at:${teamCreatedAt}`
      : toolCallId
        ? `call:${toolCallId}`
        : 'latest';
  return `team:${sessionId}:${teamName}:${instanceKey}`;
}

export function getActiveTaskBlockers(
  task: DaemonSessionTeamTask,
  taskById: ReadonlyMap<string, DaemonSessionTeamTask>,
): string[] {
  return task.blockedBy.filter((blockerId) => {
    const blocker = taskById.get(blockerId);
    return !blocker || blocker.status !== 'completed';
  });
}

export function summarizeTeamTasks(
  tasks: readonly DaemonSessionTeamTask[],
): TeamTaskSummary {
  const taskById = new Map(tasks.map((task) => [task.id, task]));
  let completed = 0;
  let inProgress = 0;
  let pending = 0;
  let blocked = 0;
  let hasVerificationSignals = false;
  let verifiedPassed = 0;
  let submittedAwaitingVerification = 0;
  let verificationFailed = 0;

  for (const task of tasks) {
    if (task.status === 'completed') {
      completed++;
    } else if (task.status === 'in_progress') {
      inProgress++;
    } else {
      pending++;
    }

    if (
      task.status !== 'completed' &&
      getActiveTaskBlockers(task, taskById).length > 0
    ) {
      blocked++;
    }

    if (
      task.submissionState !== undefined ||
      task.verificationState !== undefined
    ) {
      hasVerificationSignals = true;
    }

    if (task.verificationState === 'passed') {
      verifiedPassed++;
    } else if (task.verificationState === 'failed') {
      verificationFailed++;
    } else if (task.submissionState === 'submitted') {
      // Never count a worker's submission as a verified pass.
      submittedAwaitingVerification++;
    }
  }

  return {
    total: tasks.length,
    completed,
    inProgress,
    pending,
    blocked,
    hasVerificationSignals,
    verifiedPassed,
    submittedAwaitingVerification,
    verificationFailed,
  };
}

export function countMemberOwnedTasks(
  member: Pick<DaemonSessionTeamMember, 'name' | 'agentId'>,
  tasks: readonly DaemonSessionTeamTask[],
): number {
  const normalizedName = member.name.toLowerCase();
  const normalizedAgentId = member.agentId.toLowerCase();
  let count = 0;
  for (const task of tasks) {
    if (!task.owner) continue;
    const owner = task.owner.toLowerCase();
    if (owner === normalizedName || owner === normalizedAgentId) {
      count++;
    }
  }
  return count;
}

/**
 * Find an openable subagent tool call in the current session's messages that
 * corresponds to a team member. Returns the latest matching openable call.
 */
export function findMemberSubagentTool(
  member: Pick<DaemonSessionTeamMember, 'name' | 'agentId' | 'isLead'>,
  messages: readonly Message[],
): ACPToolCall | undefined {
  if (member.isLead) return undefined;
  const targetName = sanitizeTeamName(member.name);
  const targetAgentId = member.agentId.toLowerCase();
  let matched: ACPToolCall | undefined;

  for (const message of messages) {
    if (message.role !== 'tool_group') continue;
    for (const tool of message.tools) {
      if (!isSubAgentToolCall(tool)) continue;
      if (getSubagentDetailsUnavailableReason(tool)) continue;

      const rawOutput = asRecord(tool.rawOutput);
      const candidates = [
        tool.args?.['name'],
        tool.args?.['agent_name'],
        rawOutput?.['subagentName'],
        rawOutput?.['agentId'],
      ];
      const isMatch = candidates.some((candidate) => {
        if (typeof candidate !== 'string' || !candidate.trim()) return false;
        const lower = candidate.trim().toLowerCase();
        return (
          lower === targetAgentId || sanitizeTeamName(lower) === targetName
        );
      });
      if (isMatch) {
        matched = tool;
      }
    }
  }

  return matched;
}

export function buildTeamActivitySignature(
  messages: readonly Message[],
): string {
  const ids: string[] = [];
  for (const message of messages) {
    if (message.role !== 'tool_group') continue;
    for (const tool of message.tools) {
      const name = tool.toolName.toLowerCase();
      if (
        tool.status === 'completed' &&
        (name === 'team_create' ||
          name === 'team_delete' ||
          name === 'task_create' ||
          name === 'task_update' ||
          name === 'request_shutdown' ||
          isSubAgentToolCall(tool))
      ) {
        ids.push(`${tool.callId}:${tool.status}`);
      }
    }
  }
  return ids.join(',');
}
