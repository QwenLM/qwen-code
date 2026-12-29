/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../../config/config.js';
import { isTeammate, resolveActiveTeamName } from './identity.js';
import { assertValidTaskId, listTasks, updateTask } from './tasks.js';
import { sanitizeName } from './teamHelpers.js';
import type { SwarmTask, SwarmTaskStatus } from './types.js';

export const GOAL_STAGES_LIST_PREFIX = 'goal-';

export interface GoalStageMetadata {
  summary?: string;
  artifactIds?: string[];
  pendingAction?: string;
}

export interface GoalStageItem {
  id: string;
  subject: string;
  description: string;
  activeForm?: string;
  status: SwarmTaskStatus;
  blocks: string[];
  blockedBy: string[];
  metadata?: Record<string, unknown>;
  summary?: string;
  artifactIds?: string[];
  pendingAction?: string;
}

export interface ResolvedTaskScope {
  listName: string;
  kind: 'team' | 'goal-stages';
}

export interface AcknowledgeGoalStageOptions {
  stageId?: string;
  expectedPendingAction?: string;
}

export function getGoalStagesListName(sessionId: string): string {
  const sanitized = sanitizeName(sessionId);
  if (!sanitized) {
    throw new Error(
      `Invalid goal stages session ID "${sessionId}": must include at least one alphanumeric character.`,
    );
  }
  return `${GOAL_STAGES_LIST_PREFIX}${sanitized}`;
}

export function extractGoalStageMetadata(
  metadata: Record<string, unknown> | undefined,
): GoalStageMetadata {
  if (!metadata || typeof metadata !== 'object') {
    return {};
  }

  const result: GoalStageMetadata = {};

  if (typeof metadata['summary'] === 'string') {
    const trimmed = metadata['summary'].trim();
    if (trimmed) {
      result.summary = trimmed;
    }
  }

  if (Array.isArray(metadata['artifactIds'])) {
    const artifactIds: string[] = [];
    for (const entry of metadata['artifactIds']) {
      if (typeof entry === 'string') {
        const trimmed = entry.trim();
        if (trimmed) {
          artifactIds.push(trimmed);
        }
      }
    }
    if (artifactIds.length > 0) {
      result.artifactIds = artifactIds;
    }
  }

  if (typeof metadata['pendingAction'] === 'string') {
    const trimmed = metadata['pendingAction'].trim();
    if (trimmed) {
      result.pendingAction = trimmed;
    }
  }

  return result;
}

export function toGoalStageItem(task: SwarmTask): GoalStageItem {
  const extracted = extractGoalStageMetadata(task.metadata);
  return {
    id: task.id,
    subject: task.subject,
    description: task.description,
    ...(task.activeForm !== undefined ? { activeForm: task.activeForm } : {}),
    status: task.status,
    blocks: task.blocks,
    blockedBy: task.blockedBy,
    ...(task.metadata !== undefined ? { metadata: task.metadata } : {}),
    ...(extracted.summary !== undefined ? { summary: extracted.summary } : {}),
    ...(extracted.artifactIds !== undefined
      ? { artifactIds: extracted.artifactIds }
      : {}),
    ...(extracted.pendingAction !== undefined
      ? { pendingAction: extracted.pendingAction }
      : {}),
  };
}

function normalizeStageDependencies(stages: GoalStageItem[]): GoalStageItem[] {
  if (stages.length === 0) {
    return stages;
  }

  const validIds = new Set(stages.map((stage) => stage.id));
  const blocksById = new Map<string, Set<string>>();
  const blockedById = new Map<string, Set<string>>();

  for (const stage of stages) {
    const blocks = new Set<string>();
    for (const id of stage.blocks) {
      if (id !== stage.id) {
        blocks.add(id);
      }
    }
    blocksById.set(stage.id, blocks);

    const blockedBy = new Set<string>();
    for (const id of stage.blockedBy) {
      if (id !== stage.id) {
        blockedBy.add(id);
      }
    }
    blockedById.set(stage.id, blockedBy);
  }

  for (const stage of stages) {
    for (const downstreamId of blocksById.get(stage.id) ?? []) {
      if (validIds.has(downstreamId)) {
        blockedById.get(downstreamId)?.add(stage.id);
      }
    }
    for (const upstreamId of blockedById.get(stage.id) ?? []) {
      if (validIds.has(upstreamId)) {
        blocksById.get(upstreamId)?.add(stage.id);
      }
    }
  }

  return stages.map((stage) => ({
    ...stage,
    blocks: Array.from(blocksById.get(stage.id) ?? []),
    blockedBy: Array.from(blockedById.get(stage.id) ?? []),
  }));
}

export async function readGoalStages(
  sessionId: string,
): Promise<GoalStageItem[]> {
  if (!sanitizeName(sessionId)) {
    return [];
  }
  const tasks = await listTasks(getGoalStagesListName(sessionId));
  return normalizeStageDependencies(tasks.map(toGoalStageItem));
}

export async function acknowledgeGoalStagePendingAction(
  sessionId: string,
  options?: AcknowledgeGoalStageOptions,
): Promise<GoalStageItem[]> {
  if (!sanitizeName(sessionId)) {
    return [];
  }

  const listName = getGoalStagesListName(sessionId);
  const expected = options?.expectedPendingAction?.trim() || undefined;

  if (options?.stageId !== undefined) {
    assertValidTaskId(options.stageId);
    const tasks = await listTasks(listName);
    const match = tasks.find((task) => task.id === options.stageId);
    if (match) {
      const pendingAction = extractGoalStageMetadata(
        match.metadata,
      ).pendingAction;
      if (pendingAction && (!expected || pendingAction === expected)) {
        await updateTask(listName, match.id, {
          metadata: { pendingAction: null },
        });
      }
    }
    return readGoalStages(sessionId);
  }

  const tasks = await listTasks(listName);
  for (const task of tasks) {
    const pendingAction = extractGoalStageMetadata(task.metadata).pendingAction;
    if (pendingAction && (!expected || pendingAction === expected)) {
      await updateTask(listName, task.id, {
        metadata: { pendingAction: null },
      });
    }
  }

  return readGoalStages(sessionId);
}

export function resolveTaskScope(
  config: Config,
): ResolvedTaskScope | undefined {
  const teamName = resolveActiveTeamName(config.getTeamContext?.()?.teamName);
  if (teamName) {
    return { listName: teamName, kind: 'team' };
  }

  if (config.isGoalStagesEnabled?.() === true && !isTeammate()) {
    const sessionId = config.getSessionId?.();
    if (sessionId && sanitizeName(sessionId)) {
      return {
        listName: getGoalStagesListName(sessionId),
        kind: 'goal-stages',
      };
    }
  }

  return undefined;
}
