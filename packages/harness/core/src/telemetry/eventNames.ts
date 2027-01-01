/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BRAND_EVENT_PREFIX } from '../config/brand.js';

export const EVENT_NAMES = {
  TASK_ENDED: `${BRAND_EVENT_PREFIX}task_ended`,
  CANCEL: `${BRAND_EVENT_PREFIX}cancel`,
  TOOL_INVOKED: `${BRAND_EVENT_PREFIX}tool_invoked`,
  TURN_STARTED: `${BRAND_EVENT_PREFIX}turn_started`,
  TURN_FINISHED: `${BRAND_EVENT_PREFIX}turn_finished`,
  COMPACTION_EVENT: `${BRAND_EVENT_PREFIX}compaction_event`,
  COMPACTION_RETRY: `${BRAND_EVENT_PREFIX}compaction_retry`,
  CONTEXT_WINDOW_EXCEEDED: `${BRAND_EVENT_PREFIX}context_window_exceeded`,
  PLAN_MODE_CHANGED: `${BRAND_EVENT_PREFIX}plan_mode_changed`,
  PLAN_REVIEW_DECISION: `${BRAND_EVENT_PREFIX}plan_review_decision`,
  DOOM_LOOP_PROMPTED: `${BRAND_EVENT_PREFIX}doom_loop_prompted`,
  PERMISSION_DECISION: `${BRAND_EVENT_PREFIX}permission_decision`,
} as const;
