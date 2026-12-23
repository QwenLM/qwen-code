/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  outputLimitRecoverySkipReason,
  type OutputLimitScene,
} from '../core/query-recovery.js';
import type { AssembledRequest } from './llm/request-preparation.js';
import {
  isAbortedResult,
  type ModelResult,
  type QueryRound,
  type QueryState,
} from './state.js';

interface OutputLimitEscalation {
  previousLimit?: number;
  limit?: number;
  scene?: OutputLimitScene;
}

const escalatedRequests = new Map<string, OutputLimitEscalation>();

export function getOutputLimitEscalationRequest(
  requestId: string | undefined,
): Readonly<OutputLimitEscalation> | undefined {
  return requestId === undefined ? undefined : escalatedRequests.get(requestId);
}

export function reportOutputLimitRecoveryStarted(
  state: QueryState,
  round: QueryRound,
  request: AssembledRequest,
): (() => void) | undefined {
  if (round.reason !== 'escalation' || state.control.abort.signal.aborted)
    return;
  const stats = state.input.taskTelemetry;
  stats.outputLimitRecoveryAttemptCount++;
  stats.outputLimitEscalationAttemptCount++;
  const requestId = request.modelRequestId;
  const escalation = state.runtime.outputTokenEscalation;
  escalatedRequests.set(requestId, {
    previousLimit: escalation?.previousLimit,
    limit: request.model.resolution.config.context?.maxOutputTokens,
    scene: escalation?.scene,
  });
  return () => {
    escalatedRequests.delete(requestId);
  };
}

export function reportOutputLimitResult(
  state: QueryState,
  round: QueryRound,
  result: ModelResult,
): void {
  const stats = state.input.taskTelemetry;
  const stopReason = result.modelMessage?.stopReason;
  if (stopReason === 'max_tokens') {
    stats.outputLimitHitCount++;
    stats.outputLimitSkipReason = outputLimitRecoverySkipReason(
      state.input.selectInput.overrideSelection?.config?.context
        ?.maxOutputTokens ?? state.input.config.getCliMaxOutputTokens(),
      state.runtime.outputTokenEscalation !== undefined,
      result.prepared.model?.resolution.config.context?.maxOutputTokens,
    );
  } else if (
    round.reason === 'escalation' &&
    result.outcome === 'complete' &&
    !result.interrupted &&
    stopReason !== 'refusal' &&
    !result.malformedToolUse &&
    !isAbortedResult(result, state.control.abort.signal)
  ) {
    stats.outputLimitRecoverySuccessCount++;
  }
}
