/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { withActiveTaskId } from '../utils/active-task-id.js';

export interface DoomLoopPromptedReportParams extends Record<string, unknown> {
  task_id?: string;
  /** Tool whose repeated invocation was intercepted. */
  doom_loop_tool_name: string;
  /**
   * Consecutive identical invocations accumulated at interception.
   *
   * DoomLoopGuard counts repeats of the same tool with the same input, not conversation
   * turns, so this is not a turn index.
   */
  doom_loop_repeat_count: number;
  /**
   * The threshold in force. Overridable per environment, so the count above cannot be read
   * as tripped or not without it.
   */
  doom_loop_threshold: number;
  /** proceed_once / proceed_always_for_call / cancel, or unresolved if never answered. */
  doom_loop_decision_option: string;
  /**
   * The permission mode in force when the interception fired.
   *
   * The runtime enum (`bypass`, `accept_edits`), per the field contract: this is a
   * shared registered field and 4.6.1 pins it to the spelling
   * `qwen_task_started` and `from_mode`/`to_mode` use. Callers pass it already
   * normalized.
   */
  permission_mode?: string;
  /** Model, turn and decision latency as one JSON object. */
  doom_loop_context?: string;
}

export function buildDoomLoopPromptedAttributes(
  params: DoomLoopPromptedReportParams,
): Record<string, unknown> | undefined {
  try {
    return withActiveTaskId(params);
  } catch {
    return undefined;
  }
}
