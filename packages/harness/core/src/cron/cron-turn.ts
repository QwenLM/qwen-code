/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { runLogger } from '../utils/runLogger.js';
import type {
  TurnRunStartInput,
  TurnHookModule,
  TurnRunEndInput,
} from '../core/turn-hooks.js';
import type { TaskTrigger } from '../input/prompt-event.js';

import type { PendingCronFire } from './cron-fire-registry.js';
import type { CronManager } from './cronManager.js';

type CronTurnManager = Pick<
  CronManager,
  | 'claimPendingFires'
  | 'markUserActivity'
  | 'markModelRequest'
  | 'addTaskCredits'
  | 'addWakeupCredits'
>;

/** 每次 query 独立持有领取记录，通过同步生命周期 hook 接入 Cron 业务。 */
export class CronTurn {
  private claimedFires: readonly PendingCronFire[] = [];

  readonly turnHookModule: TurnHookModule = {
    id: 'cron',
    register: (on) => {
      on('turn.run.start', (_context, input, next) => {
        const trigger = this.prepare(input);
        return { ...next(), trigger };
      });
      on('turn.step.result', (_context, _input, next) => {
        this.modelRequestReturned();
        return next();
      });
      on('turn.run.end', (_context, input, next) => {
        this.finish(input);
        return next();
      });
    },
  };

  constructor(
    private readonly getCronManager: () => CronTurnManager | undefined,
  ) {}

  /** Stamp only a returned model result, including an interrupted snapshot. */
  private modelRequestReturned(): void {
    try {
      this.getCronManager()?.markModelRequest(this.claimedFires.length > 0);
    } catch (error) {
      runLogger.warn('[CronTurn] Failed to update Cron request clock', error);
    }
  }

  /** Called after execution setup, before task_started, for main and child turns. */
  private prepare(input: TurnRunStartInput): TaskTrigger {
    this.claimedFires =
      this.getCronManager()?.claimPendingFires(input.promptText) ?? [];
    const scheduled = this.claimedFires.length > 0;
    const trigger = input.isSubagent
      ? 'subagent'
      : input.isWorkflow
        ? 'workflow'
        : scheduled
          ? 'scheduled'
          : (input.trigger ?? 'unknown');
    // Source labels do not prove human presence; workflow turns can be human too.
    if (!scheduled && !input.isSubagent && !input.isRemoteWorker) {
      this.getCronManager()?.markUserActivity();
    }
    return trigger;
  }

  /** Called once after task_ended, before turn-finished logging and final hooks. */
  private finish(params: TurnRunEndInput): void {
    const { statistics } = params;
    const claimedCronFires = this.claimedFires;
    // Resolve only for a claimed fire, at the same boundary as credit accounting.
    const cronManager =
      claimedCronFires.length > 0 ? this.getCronManager() : undefined;
    if (claimedCronFires.length === 0) return;
    try {
      // The turn's cost, split across the fires that shared it. Telemetry keeps the
      // whole figure and the batch size so a query can decide; a task's own history
      // has no second chance to divide, so it stores the share.
      const creditsPerFire =
        statistics.totalCredits > 0
          ? statistics.totalCredits / claimedCronFires.length
          : undefined;
      for (const claimed of claimedCronFires) {

        // Charge the run against whichever allowance governs it. A dynamic wakeup
        // is not a CronTask - it lives in the session's cron manager - so it has
        // its own track, but both are charged from this one place so the two
        // cannot drift apart. Both tracks are per session: charging through
        // anything shared would let one session's turn spend another's budget.
        const taskId = claimed.meta.cron_task_id;
        if (creditsPerFire !== undefined && cronManager) {
          if (claimed.meta.cron_task_kind === 'dynamic_wakeup') {
            cronManager.addWakeupCredits(creditsPerFire);
          } else if (taskId !== undefined) {
            void cronManager
              .addTaskCredits(taskId, creditsPerFire)
              .catch(() => {
                // Suppress - accounting the user reads must not fail a turn.
              });
          }
        }
      }
    } catch {
      // Suppress — observability must not affect the turn's terminal path.
    }
  }
}
