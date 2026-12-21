/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { batchOptions, runToolBatch } from '../core/agent-loop.js';
import type { ToolCallRequestInfo } from '../core/turn.js';
import { findPlanModeEntryBatchBoundaryIndex } from '../core/plan-mode-entry-policy.js';
import type { LoopEventBus } from './bus.js';
import type { AnyBusEvent } from './events.js';
import { publishFor } from './handler-support.js';
import {
  currentRound,
  type LoopRunState,
  type RunStateStore,
} from './state.js';

/**
 * Runs one tool batch per `tool.request`, wrapping the unchanged
 * `runToolBatch`. When `experimental.streamingToolDispatch` is active, also
 * handles `llm.tool_call` (launching eligible leading read-only calls early)
 * and `tool.cancel` (aborting abandoned attempts), then binds the winning
 * attempt's results at the batch launch boundary.
 */
export class ToolHandler {
  constructor(
    private readonly bus: LoopEventBus,
    private readonly store: RunStateStore<LoopRunState>,
  ) {}

  register(): () => void {
    return this.bus.subscribe(
      'tool',
      ['llm.tool_call', 'tool.cancel', 'tool.request'],
      (event) => this.handle(event),
    );
  }

  private handle(event: AnyBusEvent): void {
    const state = this.store.get(event.runId);
    if (!state) return;
    if (event.type === 'tool.cancel') {
      state.streamingDispatch?.cancelAttempt(
        event.data.round,
        event.data.attempt,
        event.data.reason,
      );
      return;
    }
    if (event.type === 'llm.tool_call') {
      const round = currentRound(state, event.round);
      if (round === undefined || state.finished) return;
      state.streamingDispatch?.onToolCall(
        round,
        event.data.attempt,
        event.data.call,
      );
      return;
    }
    if (event.type !== 'tool.request') return;
    const round = currentRound(state, event.round);
    if (round === undefined) return;
    void this.run(state, event.data.calls, round).catch((error: unknown) => {
      this.bus.reportFailure('tool', event, error);
    });
  }

  private async run(
    state: LoopRunState,
    calls: ToolCallRequestInfo[],
    round: number,
  ): Promise<void> {
    state.batch = 'running';
    const isFinished = () =>
      state.finished !== undefined || this.store.get(state.runId) !== state;
    const streamingDispatch = state.streamingDispatch;
    const attempt = state.model?.attempt ?? 0;
    const runExecutorWithContext = streamingDispatch
      ? <T>(
          toRun: readonly ToolCallRequestInfo[],
          run: () => Promise<T>,
        ): Promise<T> => {
          const planModeEntry = findPlanModeEntryBatchBoundaryIndex(
            toRun.map(({ name }) => name),
          );
          const accepted = new Set(
            planModeEntry === undefined
              ? toRun.map(({ callId }) => callId)
              : [toRun[planModeEntry].callId],
          );
          return streamingDispatch.runBatchWithAttempt(
            round,
            attempt,
            accepted,
            run,
          );
        }
      : undefined;
    try {
      const batch = await runToolBatch(calls, {
        ...batchOptions(state.input, state.duplicates, state.executor),
        isFinished,
        ...(runExecutorWithContext && { runExecutorWithContext }),
      });
      if (isFinished() || state.round !== round) return;
      state.batch = batch;
      publishFor(this.bus, state, 'tool.settled', { round }, round);
    } finally {
      streamingDispatch?.cancelAttempt(round, undefined, 'batch_settled');
    }
  }
}
