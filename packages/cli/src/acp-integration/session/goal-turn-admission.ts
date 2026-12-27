/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SubscriptionQuotaDisplay } from '@qwen-code/qwen-code-core/utils/subscription-quota.js';
import type {
  Config,
  GoalContinuationTurn,
  GoalExpectedVersion,
  GoalRuntime,
  GoalTurnPermit,
} from '@qwen-code/qwen-code-core';
import {
  goalRequiresExactPermit,
  sameGoalPermit,
} from '@qwen-code/qwen-code-core/goals/goal-protocol.js';

export interface AcpGoalTurn extends GoalContinuationTurn {
  permit: GoalTurnPermit;
  turnKey: string;
  controller: AbortController;
  origin: 'runtime' | 'user';
  modelStarted: boolean;
  endingToolCallId?: string;
  /** On the shared loop, loop protection stopped the turn: it pauses. */
  loopStopped?: boolean;
  subscriptionQuota?: SubscriptionQuotaDisplay;
}

export async function claimGoalTurn(
  runtime: GoalRuntime,
  turnKey: string,
  signal: AbortSignal,
): Promise<GoalTurnPermit | undefined> {
  // Checked before the immediate path, not only inside the wait: a prompt
  // aborted while its preempted turn settles as a handoff would otherwise
  // claim the permit the handoff just promoted to it, and then take
  // `prompt()`'s aborted early-exit — which releases only when no goal
  // turn was claimed. The permit would be held by nobody, forever.
  if (signal.aborted) return undefined;
  const immediate =
    runtime.permitForTurn(turnKey) ?? runtime.beginTurn(turnKey);
  if (immediate || runtime.getSnapshot().goal?.status !== 'active') {
    return immediate;
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let unsubscribe = () => {};
    const finish = (permit: GoalTurnPermit | undefined, error?: unknown) => {
      if (settled) return;
      settled = true;
      unsubscribe();
      signal.removeEventListener('abort', onAbort);
      if (error !== undefined) reject(error);
      else resolve(permit);
    };
    const inspect = () => {
      try {
        const permit = runtime.permitForTurn(turnKey);
        if (permit || runtime.getSnapshot().goal?.status !== 'active') {
          finish(permit);
        }
      } catch (error) {
        finish(undefined, error);
      }
    };
    const onAbort = () => finish(undefined);

    unsubscribe = runtime.subscribe(inspect);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    else inspect();
  });
}

/**
 * Whether a cron fire or a background result may start its turn now:
 * `undefined` while it waits, otherwise the Goal turn it runs as, if any,
 * taken off `goalQueue` when `take` is set.
 *
 * While a Goal owns the model, the client admits only a request under the
 * Goal's exact turn permit. Such a turn then runs as the Goal's next queued
 * turn, as in the CLI: under that turn's permit, in place of its continuation
 * prompt. The turn is never marked delivered, so the next continuation still
 * announces an objective change the model has not seen. With no queued turn
 * the Goal drain could start, as while the Goal is verifying, restoring or
 * held, the turn waits for one, or for the Goal to stop owning the model.
 */
export function admitAutomaticTurn(
  config: Pick<Config, 'getGoalRuntime'>,
  goalQueue: AcpGoalTurn[],
  heldGoal: GoalExpectedVersion | undefined,
  take = false,
): { goalTurn?: AcpGoalTurn } | undefined {
  let runtime: GoalRuntime;
  try {
    runtime = config.getGoalRuntime();
  } catch {
    return {};
  }
  if (!goalRequiresExactPermit(runtime.getSnapshot())) return {};
  const next = goalQueue[0];
  if (
    !next ||
    next.controller.signal.aborted ||
    (next.permit.goalId === heldGoal?.goalId &&
      next.permit.revision === heldGoal.revision) ||
    !sameGoalPermit(runtime.permitForTurn(next.turnKey), next.permit)
  ) {
    return undefined;
  }
  if (take) goalQueue.shift();
  return { goalTurn: next };
}
