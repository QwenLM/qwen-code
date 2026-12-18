/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { PromptResponse } from '@agentclientprotocol/sdk';
import type {
  CriticalPath,
  ToolCallTiming,
} from '@qwen-code/qwen-code-core/core/turn-critical-path.js';
import {
  beginAcpToolBatchTiming,
  wrapToolAutoReview,
  wrapToolUserWait,
  type AcpToolBatchTimingHelper,
} from '@qwen-code/qwen-code-core/core/turn-timing-tool-hooks.js';
import {
  settleTurnTimingPromise,
  startTurnTiming,
  type TurnTimingStatus,
  type TurnTimingTracker,
} from '@qwen-code/qwen-code-core/core/turn-timing-tracker.js';
import {
  TURN_TIMING_META_KEY,
  TURN_TIMING_REQUEST_META_KEY,
  serializeTurnTimingSnapshot,
} from '@qwen-code/qwen-code-core/telemetry/turn-timing.js';

export { beginAcpToolBatchTiming, type AcpToolBatchTimingHelper };

const acpToolCallTimingContext = new AsyncLocalStorage<
  ToolCallTiming | undefined
>();

export interface HostTurnTimingScope {
  settlePrompt(
    promise: Promise<PromptResponse>,
    promptMetadata?: Record<string, unknown>,
  ): Promise<PromptResponse>;
  settleCron(
    promise: Promise<void>,
    getOutcome: () => TurnTimingStatus,
  ): Promise<void>;
}

export function startHostTurnTiming(promptId: string): HostTurnTimingScope {
  const tracker = startTurnTiming(promptId, { ownerKind: 'host' });
  return {
    settlePrompt: (promise, promptMetadata) =>
      settlePromptTurnTiming(promptId, tracker, promise, promptMetadata),
    settleCron: (promise, getOutcome) =>
      settleCronTurnTiming(promptId, tracker, promise, getOutcome),
  };
}

export function settlePromptTurnTiming(
  promptId: string,
  tracker: TurnTimingTracker | undefined,
  promise: Promise<PromptResponse>,
  promptMetadata?: Record<string, unknown>,
): Promise<PromptResponse> {
  const includeTurnTiming =
    promptMetadata?.[TURN_TIMING_REQUEST_META_KEY] === true;
  return settleTurnTimingPromise(
    promptId,
    tracker,
    promise,
    (result) => (result.stopReason === 'cancelled' ? 'cancelled' : 'ok'),
    includeTurnTiming
      ? (result, snapshot) => {
          const summary = serializeTurnTimingSnapshot(snapshot);
          if (!summary) return result;
          return {
            ...result,
            _meta: {
              ...(result._meta ?? {}),
              [TURN_TIMING_META_KEY]: summary,
            },
          };
        }
      : undefined,
  );
}

export function settleCronTurnTiming(
  promptId: string,
  tracker: TurnTimingTracker | undefined,
  promise: Promise<void>,
  getOutcome: () => TurnTimingStatus,
): Promise<void> {
  return settleTurnTimingPromise(promptId, tracker, promise, getOutcome);
}

export function runCall<T>(
  batch: AcpToolBatchTimingHelper | undefined,
  prefix: CriticalPath | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (!batch) return fn();
  const callTiming = batch.startCall(
    prefix === undefined ? batch.beginSubBatch() : prefix,
  );
  return acpToolCallTimingContext.run(callTiming, () =>
    fn().finally(() => {
      callTiming.finish();
    }),
  );
}

export function wrapAutoReview<T>(fn: () => Promise<T>): Promise<T> {
  return wrapToolAutoReview(acpToolCallTimingContext.getStore(), fn);
}

export function wrapUserWait<T>(fn: () => Promise<T>): Promise<T> {
  return wrapToolUserWait(acpToolCallTimingContext.getStore(), fn);
}

export function markExecutionStart(at?: number): void {
  acpToolCallTimingContext.getStore()?.markExecutionStart(at);
}

export function markCodeModeConcurrency(executingCount: number): void {
  if (executingCount > 1) {
    acpToolCallTimingContext
      .getStore()
      ?.markIncomplete('code_mode_nested_concurrency');
  }
}
