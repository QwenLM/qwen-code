/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { withActiveTaskId } from '../utils/active-task-id.js';

export type PlanModeChangeDirection = 'enter' | 'exit';

export type PlanModeChangeTrigger =
  | 'model_tool'
  | 'slash_command'
  | 'startup_flag'
  | 'review_approved'
  | 'permission_mode_conflict'
  | 'unknown';

export type PlanReviewOutcome = 'approved' | 'rejected';

export interface PlanModeChangedReportParams {
  direction: PlanModeChangeDirection;
  trigger: PlanModeChangeTrigger;
  /** Permission mode in effect when the Plan state transitioned. */
  permission_mode?: string;
}

export function buildPlanModeChangedAttributes(
  params: PlanModeChangedReportParams,
): Record<string, unknown> {
  return withActiveTaskId({
    direction: params.direction,
    trigger: params.trigger,
    permission_mode: params.permission_mode,
  });
}

export function buildPlanReviewDecisionAttributes(params: {
  outcome: PlanReviewOutcome;
}): Record<string, unknown> {
  return withActiveTaskId({ outcome: params.outcome });
}
