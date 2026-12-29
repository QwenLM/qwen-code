/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { EVENT_NAMES } from '../telemetry/eventNames.js';

import type { Config } from '../config/config.js';
import { publishQueryFact } from './query-facts.js';

import type {
  CancelReportParams,
  CancelOrigin,
  CancelSource,
} from './cancel-event.js';

/**
 * A once-per-task `cancel` latch: whichever cancel path runs first reports, the
 * rest are dropped. Hosts arm it when a task starts and disarm it when that
 * task ends, so a cancel arriving after the task is gone reports nothing.
 *
 * Both the SDK/ACP/headless path (`QueryEngine`) and the interactive TUI need
 * this, and they must dedupe identically or the same user action produces
 * different `qwen_cancel` rows per surface.
 */
export class TaskCancellationScope {
  private active:
    | {
        taskId: string;
        promptId: string;
        reported: boolean;
        config?: Config;
        sessionId?: string;
      }
    | undefined;

  /** Begin a task's cancel scope, replacing any previous one. */
  arm(taskId: string, promptId: string, config?: Config): void {
    // A late cancellation still belongs to the task that armed the scope.
    this.active = {
      taskId,
      promptId,
      reported: false,
      config,
      sessionId: config?.getSessionId(),
    };
  }

  /** Clear the scope, but only if `taskId` still owns it. */
  disarm(taskId: string): void {
    if (this.active?.taskId === taskId) this.active = undefined;
  }

  /**
   * Report the cancel unless this task already reported one. `expectedTaskId`
   * makes a late listener a no-op once a newer task has armed the scope.
   */
  cancel(options: {
    source?: CancelSource;
    origin?: CancelOrigin;
    expectedTaskId?: string;
  }): void {
    const active = this.active;
    if (
      !active ||
      active.reported ||
      (options.expectedTaskId !== undefined &&
        active.taskId !== options.expectedTaskId)
    ) {
      return;
    }
    active.reported = true;
    const attributes = {
      task_id: active.taskId,
      prompt_id: active.promptId,
      cancel_source: options.source ?? 'unknown',
      cancel_origin: options.origin ?? 'programmatic',
    } satisfies CancelReportParams;
    publishQueryFact(
      EVENT_NAMES.CANCEL,
      {
        ...attributes,
        ...(active.sessionId ? { session_id: active.sessionId } : {}),
      },
      active.config,
    );

  }
}
