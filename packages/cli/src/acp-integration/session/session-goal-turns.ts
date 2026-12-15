/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PromptResponse } from '@agentclientprotocol/sdk';
import {
  INTERRUPTED_PROMPT_ABORT_REASON,
  USER_CANCEL_ABORT_REASON,
} from '@qwen-code/acp-bridge/bridgeTypes';
import type {
  Config,
  GoalContinuationTurn,
  GoalRecord,
  GoalRuntime,
  GoalSnapshotV2,
  GoalTurnPermit,
  SendMessageOptions,
} from '@qwen-code/qwen-code-core';
import { USER_MESSAGE_INTERRUPT_ABORT_REASON } from '@qwen-code/qwen-code-core/core/coreToolScheduler.js';
import {
  GOAL_PAUSE_REASON_MANAGED_SESSION_BLOCKED,
  GOAL_PAUSE_REASON_SESSION_DISPOSED,
  GOAL_PAUSE_REASON_SESSION_TOKEN_LIMIT,
  GOAL_PAUSE_REASON_STOP_HOOK_CAP,
  GOAL_PAUSE_REASON_USER_INTERRUPT,
  goalPauseReasonForFailure,
  goalRequiresExactPermit,
} from '@qwen-code/qwen-code-core/goals/goal-protocol.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';

const debugLogger = createDebugLogger('ACP_SESSION');

export const NEW_PROMPT_ABORT_REASON = 'qwen:new-prompt';
export const SESSION_DISPOSE_ABORT_REASON = 'qwen:session-dispose';
export const MID_TURN_SEND_NOW_ABORT_REASON =
  USER_MESSAGE_INTERRUPT_ABORT_REASON;
const GOAL_LOOP_STOP_FAILURE = 'loop detected';

export interface AcpGoalTurn extends GoalContinuationTurn {
  permit: GoalTurnPermit;
  turnKey: string;
  controller: AbortController;
  origin: 'runtime' | 'user';
  modelStarted: boolean;
  endingToolCallId?: string;
  /** On the shared loop, loop protection stopped the turn: it pauses. */
  loopStopped?: boolean;
}

export type HeldGoalProposal = Pick<GoalRecord, 'goalId' | 'revision'>;

export interface AutomaticGoalTurnLease {
  readonly turn: AcpGoalTurn;
  settle(
    result: PromptResponse | undefined,
    failureMessage: string | undefined,
  ): Promise<void>;
}

export type AutomaticGoalTurnAcquisition =
  | { status: 'none' }
  | { status: 'unavailable' }
  | { status: 'acquired'; lease: AutomaticGoalTurnLease };

export function sameGoalPermit(
  left: GoalTurnPermit | undefined,
  right: GoalTurnPermit,
): boolean {
  return (
    left?.goalId === right.goalId &&
    left.revision === right.revision &&
    left.turnId === right.turnId
  );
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

export function goalFailurePauseReason(
  config: Config,
  failure: string,
): string {
  return config.getManagedSessionBlock?.()
    ? GOAL_PAUSE_REASON_MANAGED_SESSION_BLOCKED
    : goalPauseReasonForFailure(failure);
}

export function buildSharedGoalRoundOptions(
  config: Config,
  turn: AcpGoalTurn,
  roundSignal: AbortSignal,
): Partial<SendMessageOptions> {
  return {
    goalPermit: turn.permit,
    goalTurnKey: turn.turnKey,
    goalSignal: roundSignal,
    goalOrigin: turn.origin,
    getInterruptedGoalPauseReason: (interruption) =>
      interruption?.cause === 'stop-hook-cap'
        ? GOAL_PAUSE_REASON_STOP_HOOK_CAP
        : goalFailurePauseReason(
            config,
            interruption?.failure ?? 'the turn was interrupted',
          ),
  };
}

export async function settleAcpGoalTurn(params: {
  config: Config;
  turn: AcpGoalTurn;
  result: PromptResponse | undefined;
  failureMessage: string | undefined;
  recordCompletedToolCallId: (toolCallId: string) => void;
}): Promise<void> {
  const { config, turn, result, failureMessage, recordCompletedToolCallId } =
    params;
  try {
    const runtime = await config.getGoalRuntimeReady();
    if (!sameGoalPermit(runtime.permitForTurn(turn.turnKey), turn.permit)) {
      return;
    }
    if (!turn.modelStarted) {
      // A blocked Managed session refuses every turn before the model, so
      // a continuation would be refused again at once, without end.
      const managedSessionBlock = config.getManagedSessionBlock?.();
      const pauseReason =
        turn.controller.signal.reason === SESSION_DISPOSE_ABORT_REASON
          ? GOAL_PAUSE_REASON_SESSION_DISPOSED
          : turn.controller.signal.reason === USER_CANCEL_ABORT_REASON ||
              turn.controller.signal.reason === INTERRUPTED_PROMPT_ABORT_REASON
            ? GOAL_PAUSE_REASON_USER_INTERRUPT
            : failureMessage !== undefined
              ? goalFailurePauseReason(config, failureMessage)
              : managedSessionBlock
                ? GOAL_PAUSE_REASON_MANAGED_SESSION_BLOCKED
                : undefined;
      if (pauseReason !== undefined) {
        if (runtime.getSnapshot().goal?.status === 'active') {
          try {
            await runtime.dispatch({
              action: 'pause',
              expectedGoalId: turn.permit.goalId,
              expectedRevision: turn.permit.revision,
              reason: pauseReason,
            });
            if (failureMessage !== undefined && !managedSessionBlock) {
              // The runtime's pause already clears currentPermit; this keeps
              // the pre-model failure settlement releasing the turn key for
              // runtimes/hosts that hold the permit until releaseTurn.
              await runtime.releaseTurn(turn.turnKey);
            }
          } catch (error) {
            debugLogger.warn(
              `Failed to record pre-model ACP Goal turn settlement: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
            await runtime.releaseTurn(turn.turnKey, { requeue: false });
          }
        } else {
          await runtime.releaseTurn(turn.turnKey, { requeue: false });
        }
      } else {
        await runtime.releaseTurn(turn.turnKey);
      }
      return;
    }

    // Settling has to survive a failed flush. `ChatRecordingService`
    // latches a write failure permanently (a taken-over transcript lease,
    // for one), so from then on every `flush()` re-throws it — and an
    // exception here would skip finishTurn/pause/releaseTurn and strand
    // the runtime's current permit, hanging every later goal turn.
    try {
      await config.getChatRecordingService()?.flush();
    } catch (error) {
      debugLogger.warn(
        `Failed to flush ACP Goal turn: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    const cancelledTurn =
      result?.stopReason === 'cancelled' &&
      (turn.controller.signal.reason === USER_CANCEL_ABORT_REASON ||
        turn.controller.signal.reason === INTERRUPTED_PROMPT_ABORT_REASON);
    const interruptedForUserInput =
      turn.controller.signal.reason === MID_TURN_SEND_NOW_ABORT_REASON;
    const supersededByNewPrompt =
      turn.controller.signal.reason === NEW_PROMPT_ABORT_REASON ||
      interruptedForUserInput;
    const pauseReason = supersededByNewPrompt
      ? undefined
      : cancelledTurn
        ? GOAL_PAUSE_REASON_USER_INTERRUPT
        : result?.stopReason === 'max_tokens'
          ? GOAL_PAUSE_REASON_SESSION_TOKEN_LIMIT
          : turn.controller.signal.reason === SESSION_DISPOSE_ABORT_REASON
            ? GOAL_PAUSE_REASON_SESSION_DISPOSED
            : failureMessage !== undefined
              ? goalFailurePauseReason(config, failureMessage)
              : turn.loopStopped
                ? goalFailurePauseReason(config, GOAL_LOOP_STOP_FAILURE)
                : undefined;
    try {
      if (
        pauseReason !== undefined &&
        runtime.getSnapshot().goal?.status === 'active'
      ) {
        await runtime.dispatch({
          action: 'pause',
          expectedGoalId: turn.permit.goalId,
          expectedRevision: turn.permit.revision,
          reason: pauseReason,
        });
        return;
      }
      if (interruptedForUserInput) {
        await runtime.finishTurn(turn.permit, { interruptedForUserInput });
      } else {
        await runtime.finishTurn(turn.permit);
      }
    } catch (error) {
      debugLogger.warn(
        `Failed to record ACP Goal turn settlement: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      if (pauseReason !== undefined) {
        await runtime.releaseTurn(turn.turnKey, { requeue: false });
      } else {
        await runtime.releaseTurn(turn.turnKey);
      }
    }
    if (
      turn.endingToolCallId &&
      result?.stopReason === 'end_turn' &&
      failureMessage === undefined &&
      !turn.controller.signal.aborted
    ) {
      const recorder = config.getChatRecordingService();
      if (recorder) {
        try {
          await recorder.recordGoalTurnEnd(turn.endingToolCallId, turn.permit);
          recordCompletedToolCallId(turn.endingToolCallId);
        } catch (error) {
          debugLogger.warn('Failed to record ACP Goal turn end:', error);
        }
      }
    }
  } catch (error) {
    debugLogger.warn(
      `Failed to settle ACP Goal turn: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

export function isGoalTurnHeld(
  heldGoalProposal: HeldGoalProposal | undefined,
  turn: AcpGoalTurn | undefined,
): boolean {
  return Boolean(
    heldGoalProposal &&
      turn &&
      turn.permit.goalId === heldGoalProposal.goalId &&
      turn.permit.revision === heldGoalProposal.revision,
  );
}

export function shouldWakeAutomaticQueuesForGoalSnapshot(
  snapshot: GoalSnapshotV2,
  heldCleared: boolean,
  hasQueuedGoal: boolean,
): boolean {
  return !goalRequiresExactPermit(snapshot) || (heldCleared && hasQueuedGoal);
}

function goalOwnsModel(config: Config): boolean {
  try {
    return goalRequiresExactPermit(config.getGoalRuntime().getSnapshot());
  } catch {
    return false;
  }
}

export function requiresGoalPermitForAutomaticTurn(config: Config): boolean {
  return (
    config.isUnifiedAgentLoopEnabled?.('acp') === true && goalOwnsModel(config)
  );
}

function peekClaimableGoalTurn(
  goalQueue: readonly AcpGoalTurn[],
  heldGoalProposal: HeldGoalProposal | undefined,
): AcpGoalTurn | undefined {
  const next = goalQueue[0];
  return next && !isGoalTurnHeld(heldGoalProposal, next) ? next : undefined;
}

export function canStartAutomaticTurnUnderGoal(
  config: Config,
  goalQueue: readonly AcpGoalTurn[],
  heldGoalProposal: HeldGoalProposal | undefined,
): boolean {
  return (
    !requiresGoalPermitForAutomaticTurn(config) ||
    peekClaimableGoalTurn(goalQueue, heldGoalProposal) !== undefined
  );
}

export function acquireAutomaticGoalTurnLease(params: {
  config: Config;
  goalQueue: AcpGoalTurn[];
  heldGoalProposal: HeldGoalProposal | undefined;
  automaticAbort: AbortController;
  onBindActive: (turn: AcpGoalTurn) => void;
  onUnbindActive: (turn: AcpGoalTurn) => void;
  settleGoalTurn: (
    turn: AcpGoalTurn,
    result: PromptResponse | undefined,
    failureMessage: string | undefined,
  ) => Promise<void>;
}): AutomaticGoalTurnAcquisition {
  if (!requiresGoalPermitForAutomaticTurn(params.config)) {
    return { status: 'none' };
  }
  if (!peekClaimableGoalTurn(params.goalQueue, params.heldGoalProposal)) {
    return { status: 'unavailable' };
  }
  const turn = params.goalQueue.shift();
  if (!turn) return { status: 'unavailable' };

  const { automaticAbort } = params;
  params.onBindActive(turn);
  const onAutomaticAbort = () => {
    turn.controller.abort(automaticAbort.signal.reason);
  };
  const onGoalAbort = () => {
    automaticAbort.abort(turn.controller.signal.reason);
  };
  if (automaticAbort.signal.aborted) {
    onAutomaticAbort();
  } else {
    automaticAbort.signal.addEventListener('abort', onAutomaticAbort, {
      once: true,
    });
  }
  if (turn.controller.signal.aborted) {
    onGoalAbort();
  } else {
    turn.controller.signal.addEventListener('abort', onGoalAbort, {
      once: true,
    });
  }

  let settled = false;
  return {
    status: 'acquired',
    lease: {
      turn,
      settle: async (result, failureMessage) => {
        if (settled) return;
        settled = true;
        try {
          await params.settleGoalTurn(
            turn,
            automaticAbort.signal.aborted
              ? { stopReason: 'cancelled' }
              : result,
            automaticAbort.signal.aborted ? undefined : failureMessage,
          );
        } finally {
          automaticAbort.signal.removeEventListener('abort', onAutomaticAbort);
          turn.controller.signal.removeEventListener('abort', onGoalAbort);
          params.onUnbindActive(turn);
        }
      },
    },
  };
}
