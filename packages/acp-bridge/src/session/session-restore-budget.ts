/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  BridgeExecutionEngine,
  BridgeTelemetryAttributes,
} from '../bridgeOptions.js';
import type { createChannelHarness } from '../channel/channel-harness.js';
import { writeStderrLine } from '../internal/stderrLine.js';
import { SessionRestoreTimeoutError } from '../status.js';

type PreparationStage =
  | 'engine_selection'
  | 'channel_readiness'
  | 'language_delivery';
type ChannelHarness = ReturnType<typeof createChannelHarness>;

export function createSessionRestoreBudget(
  sessionId: string,
  action: 'load' | 'resume',
  timeoutMs: number,
) {
  const deadline = performance.now() + timeoutMs;
  let stage: PreparationStage | 'dispatch_boundary' | undefined;
  const timeout = () =>
    new SessionRestoreTimeoutError(sessionId, action, timeoutMs, false);

  function remainingMs(): number {
    const remaining = Math.min(timeoutMs, deadline - performance.now());
    if (remaining <= 0) throw timeout();
    return remaining;
  }

  async function waitFor<T>(
    next: PreparationStage,
    operation: () => Promise<T>,
  ): Promise<T> {
    // If the prior stage outlasted its timer, attribute the timeout to it
    // and never start the next operation.
    stage ??= next;
    const remaining = remainingMs();
    stage = next;
    let timer: NodeJS.Timeout | undefined;
    const expiry = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(timeout()), remaining);
      timer.unref();
    });
    try {
      return await Promise.race([operation(), expiry]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function acquireShard(
    harness: ChannelHarness,
    engine?: BridgeExecutionEngine,
  ) {
    let readiness:
      | ReturnType<ChannelHarness['acquireShardForFreshSession']>
      | undefined;
    try {
      return await waitFor('channel_readiness', () => {
        readiness = harness.acquireShardForFreshSession(engine);
        return readiness;
      });
    } catch (error) {
      // Startup can be shared with a retry. Release only this caller's
      // reservation when the shard arrives and honor the configured idle policy.
      void readiness?.then(
        ({ channel, releaseReservation }) => {
          releaseReservation();
          const applyIdlePolicy = harness.configuredChannelIdleTimeoutMs() > 0;
          writeStderrLine(
            `qwen serve: channel ${channel.id} warmed after abandoned session/${action} preparation; decision=${applyIdlePolicy ? 'apply_idle_policy' : 'keep_warm'}`,
          );
          if (applyIdlePolicy) {
            return harness.startIdleTimer(
              channel,
              'abandoned restore preparation',
            );
          }
          return undefined;
        },
        () => undefined,
      );
      throw error;
    }
  }

  function remainingForDispatch(): number {
    stage = 'dispatch_boundary';
    return remainingMs();
  }

  function reportFailure(error: unknown): BridgeTelemetryAttributes {
    if (!(error instanceof SessionRestoreTimeoutError)) {
      return { 'qwen-code.daemon.session_restore.result': 'failure' };
    }
    const result = { 'qwen-code.daemon.session_restore.result': 'timeout' };
    if (error.dispatched || !stage) return result;
    writeStderrLine(
      `qwen serve: session/${action} timed out after ${timeoutMs}ms for ${JSON.stringify(sessionId)}; phase=preparation; stage=${stage}; decision=release_admission`,
    );
    return {
      ...result,
      'qwen-code.daemon.session_restore.preparation_stage': stage,
    };
  }

  return { waitFor, acquireShard, remainingForDispatch, reportFailure };
}
