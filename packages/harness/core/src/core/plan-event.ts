/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type PlanModeChangeTrigger =
  | 'model_tool'
  | 'slash_command'
  | 'startup_flag'
  | 'review_approved'
  | 'permission_mode_conflict'
  | 'unknown';
