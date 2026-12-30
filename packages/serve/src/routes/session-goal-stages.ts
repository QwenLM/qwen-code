/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Request, Response } from 'express';
import { z } from 'zod';
import {
  acknowledgeGoalStagePendingAction,
  readGoalStages,
  type GoalStageItem,
} from '@qwen-code/qwen-code-core/agents/team/goal-stages.js';
import { assertValidTaskId } from '@qwen-code/qwen-code-core/agents/team/tasks.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';

const goalStageAckBodySchema = z
  .object({
    stageId: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(/^[A-Za-z0-9_-]+$/)
      .optional(),
    pendingAction: z.string().trim().min(1).max(2000).optional(),
  })
  .strict();

export function serializeGoalStages(stages: readonly GoalStageItem[]) {
  return stages.map((s) => ({
    id: s.id,
    subject: s.subject,
    description: s.description,
    ...(s.activeForm !== undefined ? { activeForm: s.activeForm } : {}),
    status: s.status,
    blocks: s.blocks,
    blockedBy: s.blockedBy,
    ...(s.summary !== undefined ? { summary: s.summary } : {}),
    ...(s.artifactIds !== undefined ? { artifactIds: s.artifactIds } : {}),
    ...(s.pendingAction !== undefined
      ? { pendingAction: s.pendingAction }
      : {}),
  }));
}

export async function handleGetSessionGoalStages(
  _req: Request,
  res: Response,
  sessionId: string,
  runtime: WorkspaceRuntime,
): Promise<void> {
  runtime.bridge.getSessionSummary(sessionId);
  const stages = await readGoalStages(sessionId);
  res.status(200).json({ stages: serializeGoalStages(stages) });
}

export async function handleAckSessionGoalStage(
  req: Request,
  res: Response,
  sessionId: string,
  runtime: WorkspaceRuntime,
): Promise<void> {
  const rawBody: unknown = req.body === undefined ? {} : req.body;
  const parsed = goalStageAckBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    res.status(400).json({
      error: 'Invalid goal stage acknowledgement request',
      code: 'invalid_goal_stage_ack_request',
    });
    return;
  }

  const { stageId, pendingAction } = parsed.data;
  if (stageId !== undefined) {
    try {
      assertValidTaskId(stageId);
    } catch {
      res.status(400).json({
        error: 'Invalid goal stage acknowledgement request',
        code: 'invalid_goal_stage_ack_request',
      });
      return;
    }
  }

  runtime.bridge.getSessionSummary(sessionId);
  const stages = await acknowledgeGoalStagePendingAction(sessionId, {
    ...(stageId !== undefined ? { stageId } : {}),
    ...(pendingAction !== undefined
      ? { expectedPendingAction: pendingAction }
      : {}),
  });
  res.status(200).json({ stages: serializeGoalStages(stages) });
}
