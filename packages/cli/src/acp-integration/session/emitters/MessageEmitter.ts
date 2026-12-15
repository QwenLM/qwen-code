/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { GenerateContentResponseUsageMetadata } from '@google/genai';
import {
  hasFullSessionContext,
  type SessionEmitterContext,
  type SubagentMeta,
} from '../types.js';
import {
  createTranscriptMessageUpdate,
  createTranscriptUsageUpdate,
} from '@qwen-code/acp-bridge/transcriptReplay';
import type {
  GoalRecord,
  GoalSnapshotV2,
  GoalStateCause,
  ToolArtifact,
  VisionBridgeResult,
} from '@qwen-code/qwen-code-core';
import { apiActivityTracker } from '@qwen-code/qwen-code-core/telemetry/api-activity-tracker.js';
import { projectGoalCard } from '@qwen-code/qwen-code-core/goals/goal-card.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { BaseEmitter } from './base-emitter.js';
import { StreamDeltaCoalescer } from './stream-delta-coalescer.js';
import { backgroundTurnContext } from '@qwen-code/qwen-code-core/utils/background-turn-context.js';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import type { HistoryItemGoalStatus } from '../../../ui/types.js';

const debugLogger = createDebugLogger('ACP_MESSAGE_EMITTER');

export interface MessageEmitterOptions {
  /**
   * Enables bounded micro-batch coalescing for streamed `agent_message_chunk`
   * and `agent_thought_chunk` frames. Enabled by default; pass `false` to send
   * every chunk immediately.
   */
  coalesce?: boolean;
}

/**
 * Build the `goalStatus` card without sending it.
 *
 * Split out of {@link MessageEmitter.emitGoalStatus} so the bulk load-replay
 * path can place the card inside its `LOAD_REPLAY` envelope instead of
 * streaming it. See `Session.renderRecoveredGoalUpdates`.
 */
export function buildGoalStatusUpdate(
  status: Omit<HistoryItemGoalStatus, 'id' | 'type'>,
): SessionUpdate {
  return {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '' },
    _meta: {
      goalStatus: status,
    },
  };
}

/**
 * Build the `goalState` card without sending it.
 *
 * Split out of {@link MessageEmitter.emitGoalState}; see
 * {@link buildGoalStatusUpdate} for why the render/send split exists.
 */
export function buildGoalStateUpdate(
  snapshot: GoalSnapshotV2,
  cause?: GoalStateCause,
  previousGoal: GoalRecord | null = null,
): SessionUpdate {
  const goalStatus = cause
    ? projectGoalCard({ v: 2, cause, snapshot }, previousGoal)
    : undefined;
  return {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '' },
    _meta: {
      goalState: snapshot,
      ...(goalStatus ? { goalStatus } : {}),
    },
  };
}

/**
 * Handles emission of text message chunks (user, agent, thought).
 *
 * This emitter is responsible for sending message content to the ACP client
 * in a consistent format, regardless of whether the message comes from
 * normal flow, history replay, or other sources.
 */
export class MessageEmitter extends BaseEmitter {
  private readonly coalescer: StreamDeltaCoalescer | null;
  private readonly hasCustomDeliver: boolean;

  /**
   * `deliver` is the low-level wire callback invoked by the coalescer. Callers
   * like `Session.sendUpdate` that flush `MessageEmitter` on entry pass a
   * direct sender here to avoid re-entrancy. Defaults to `ctx.sendUpdate`.
   */
  constructor(
    ctx: SessionEmitterContext,
    deliver?: (update: SessionUpdate) => Promise<void>,
    options?: MessageEmitterOptions,
  ) {
    super(ctx);
    this.hasCustomDeliver = deliver !== undefined;
    if (options?.coalesce === false) {
      this.coalescer = null;
    } else {
      this.coalescer = new StreamDeltaCoalescer(
        deliver ?? ((update) => this.sendUpdate(update)),
      );
    }
  }

  /**
   * Executes a non-coalesced delivery strictly after any buffered or in-flight
   * chunks, keeping later chunks queued behind it until it settles.
   */
  runNonCoalesced(fn: () => Promise<void>): Promise<void> {
    return this.coalescer ? this.coalescer.runAfterFlush(fn) : fn();
  }

  /**
   * Propagating flush: drains buffered chunks, waits for in-flight deliveries,
   * resets the stream boundary so the next chunk emits at 0ms TTFT, and rethrows
   * any delivery failure. Callers that can surface the error use this; lifecycle
   * boundaries that must not abort turn cleanup use {@link flushBestEffort}.
   */
  flush(): Promise<void> {
    return this.coalescer ? this.coalescer.flush() : Promise.resolve();
  }

  /**
   * Best-effort flush for lifecycle boundaries (`finally`, cancel, close) where
   * a transport error must not abort turn cleanup. The failure is logged at
   * `warn` so a lost merged frame is still observable.
   */
  async flushBestEffort(): Promise<void> {
    if (!this.coalescer) return;
    try {
      await this.coalescer.flush();
    } catch (error) {
      debugLogger.warn('Failed to flush buffered message chunks:', error);
    }
  }

  dispose(): void {
    // dispose() delivers the batch it drains even with a delivery in flight;
    // chunks queued before disposal stay suppressed.
    const flushed = this.coalescer?.dispose();
    if (flushed) {
      void flushed.catch((error) => {
        debugLogger.warn(
          'Failed to flush buffered message chunks on dispose:',
          error,
        );
      });
    }
    // A background timer flush may have latched a failure that no lifecycle
    // flush surfaced before teardown; log it instead of dropping it silently.
    const latched = this.coalescer?.consumeDeferredError();
    if (latched) {
      debugLogger.warn(
        'Failed to flush buffered message chunks (latched before dispose):',
        latched.error,
      );
    }
  }

  private sendNonCoalescedUpdate(update: SessionUpdate): Promise<void> {
    return this.hasCustomDeliver || !this.coalescer
      ? this.sendUpdate(update)
      : this.coalescer.runAfterFlush(() => this.sendUpdate(update));
  }

  private emitCoalescedChunk(
    thought: boolean,
    text: string,
    timestamp?: string | number,
    subagentMeta?: SubagentMeta,
  ): Promise<void> {
    const execution = this.coalescer && backgroundTurnContext.getStore();
    const contextMeta =
      execution?.sessionId === this.sessionId && execution.active
        ? { backgroundTurn: { ...execution.turn } }
        : undefined;
    const extra =
      contextMeta || subagentMeta
        ? { ...contextMeta, ...subagentMeta }
        : undefined;
    const update = createTranscriptMessageUpdate({
      role: 'assistant',
      ...(thought ? { thought: true } : {}),
      text,
      timestamp,
      ...(extra ? { extra } : {}),
    });
    return this.coalescer
      ? this.coalescer.enqueue(update)
      : this.sendUpdate(update);
  }

  /**
   * Emits a StopHookLoop event when Stop hooks create a loop.
   * This informs the client that Stop hooks have been executed multiple times.
   *
   * @param iterationCount - The current iteration count
   * @param reasons - Array of reasons from each Stop hook execution
   * @param stopHookCount - Number of Stop hooks that were executed
   */
  async emitStopHookLoop(
    iterationCount: number,
    reasons: string[],
    stopHookCount: number,
  ): Promise<void> {
    await this.sendNonCoalescedUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        stopHookLoop: {
          iterationCount,
          reasons,
          stopHookCount,
        },
      },
    });
  }

  async emitStopHookNotice(stopReason: string): Promise<void> {
    // ACP clients concatenate agent content into the model's answer.
    await this.sendNonCoalescedUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        source: 'stop_hook_notice',
        qwenDiscreteMessage: true,
        stopReason,
      },
    });
  }

  async emitGoalStatus(
    status: Omit<HistoryItemGoalStatus, 'id' | 'type'>,
    goalState?: unknown,
  ): Promise<void> {
    const update = buildGoalStatusUpdate(status);
    if (goalState) {
      update._meta = { ...update._meta, goalState };
    }
    await this.sendNonCoalescedUpdate(update);
  }

  async emitGoalState(
    snapshot: GoalSnapshotV2,
    cause?: GoalStateCause,
    previousGoal: GoalRecord | null = null,
  ): Promise<void> {
    await this.sendNonCoalescedUpdate(
      buildGoalStateUpdate(snapshot, cause, previousGoal),
    );
  }

  /**
   * Emits a user message chunk.
   *
   * @param text - The user message text content
   * @param timestamp - Optional server-side timestamp (ISO string or ms) for message ordering
   */
  async emitUserMessage(
    text: string,
    timestamp?: string | number,
    options: { source?: string } = {},
  ): Promise<void> {
    await this.sendNonCoalescedUpdate(
      createTranscriptMessageUpdate({
        role: 'user',
        text,
        timestamp,
        ...(options.source ? { extra: { source: options.source } } : {}),
      }),
    );
  }

  /**
   * Emits an agent thought chunk.
   *
   * @param text - The thought text content
   * @param timestamp - Optional server-side timestamp (ISO string or ms) for message ordering
   */
  emitAgentThought(
    text: string,
    timestamp?: string | number,
    subagentMeta?: SubagentMeta,
  ): Promise<void> {
    return this.emitCoalescedChunk(true, text, timestamp, subagentMeta);
  }

  /**
   * Emits an agent message chunk.
   *
   * @param text - The agent message text content
   * @param timestamp - Optional server-side timestamp (ISO string or ms) for message ordering
   */
  emitAgentMessage(
    text: string,
    timestamp?: string | number,
    subagentMeta?: SubagentMeta,
  ): Promise<void> {
    return this.emitCoalescedChunk(false, text, timestamp, subagentMeta);
  }

  emitNotice(text: string): Promise<void> {
    return this.sendNonCoalescedUpdate(
      createTranscriptMessageUpdate({ role: 'assistant', text }),
    );
  }

  // Discrete, so channel and SDK clients keep hook diagnostics out of replies.
  emitHookNotice(text: string): Promise<void> {
    return this.sendNonCoalescedUpdate(
      createTranscriptMessageUpdate({
        role: 'assistant',
        text,
        extra: { source: 'hook_system_message', qwenDiscreteMessage: true },
      }),
    );
  }

  async emitVisionBridgeNotice(
    text: string,
    result: VisionBridgeResult,
  ): Promise<void> {
    await this.sendNonCoalescedUpdate(
      createTranscriptMessageUpdate({
        role: 'assistant',
        text,
        extra: {
          source: 'vision_bridge_notice',
          qwenDiscreteMessage: true,
          visionBridgeNotice: {
            status: result.status,
            convertedCount: result.convertedCount,
            omittedCount: result.omittedCount,
            ...(result.modelId
              ? { modelName: result.modelId.replace(/^[^:]+:/, '') }
              : {}),
            ...(result.modelEndpoint
              ? { modelEndpoint: result.modelEndpoint }
              : {}),
            egressOccurred: result.egressOccurred === true,
          },
        },
      }),
    );
  }

  async emitSlashCommandOutput(
    text: string,
    timestamp?: string | number,
    artifacts?: readonly ToolArtifact[],
    /**
     * Extra `_meta` keys for clients that render slash-command output
     * themselves. Spread first, so a payload can never displace `source`, the
     * typed `sessionArtifacts`, nor the `timestamp` this emitter adds when the
     * caller supplied one.
     */
    extra?: Record<string, unknown>,
  ): Promise<void> {
    const epochMs = BaseEmitter.toEpochMs(timestamp);
    await this.sendNonCoalescedUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text },
      _meta: {
        ...extra,
        source: 'slash_command',
        // Deliberately not `artifacts`: the bridge's sanitizer strips that key
        // from every published frame and only ingests it on tool_call_update
        // frames, so a slash-command payload under that name would be dropped.
        ...(artifacts?.length ? { sessionArtifacts: artifacts } : {}),
        ...(epochMs != null ? { timestamp: epochMs } : {}),
      },
    });
  }

  /**
   * Emits usage metadata.
   */
  async emitUsageMetadata(
    usageMetadata: GenerateContentResponseUsageMetadata,
    text: string = '',
    durationMs?: number,
    subagentMeta?: SubagentMeta,
  ): Promise<void> {
    // ORDERING INVARIANT: this runs before PlanEmitter.emitPlan within a turn —
    // usage advances the cumulative accumulator, then the plan update snapshots
    // it. Reordering or batching emissions so a plan is sent before its turn's
    // usage would zero out that task's per-task stats.
    //
    // Only fold in finite values: a NaN/Infinity from a provider (or a NaN that
    // slips through `?? 0`, since `NaN ?? 0 === NaN`) would poison the running
    // total forever (`NaN + x === NaN`), so every later snapshot would fail
    // extractTodoStats's Number.isFinite check and silently show "not captured"
    // for the rest of the session. apiTimeMs only advances on the live path
    // (a per-turn duration is present), keeping API time live-only on replay.
    const cumulative = this.ctx.cumulativeUsage;
    if (cumulative) {
      const addFinite = (
        total: number,
        value: number | null | undefined,
      ): number =>
        typeof value === 'number' && Number.isFinite(value)
          ? total + value
          : total;
      cumulative.promptTokens = addFinite(
        cumulative.promptTokens,
        usageMetadata.promptTokenCount,
      );
      cumulative.candidateTokens = addFinite(
        cumulative.candidateTokens,
        usageMetadata.candidatesTokenCount,
      );
      cumulative.cachedTokens = addFinite(
        cumulative.cachedTokens,
        usageMetadata.cachedContentTokenCount,
      );
      cumulative.apiTimeMs = addFinite(cumulative.apiTimeMs, durationMs);
    }

    // A live model round is discriminated by a present `durationMs` (replay
    // frames omit it). Only then do we drain the model-API-error / auto-retry
    // counters onto this frame's `_meta`, so the daemon host's metrics ring
    // windows the increments alongside token burn and LLM latency. Draining on
    // a replayed frame would consume real pending counts the bridge ignores for
    // replay, silently dropping them — hence the `durationMs` guard. Absent /
    // zero keys keep no-error frames byte-identical to before.
    let activityMeta: Record<string, unknown> = {};
    if (typeof durationMs === 'number') {
      const activity = apiActivityTracker.drain();
      activityMeta = {
        ...(activity.errors > 0 ? { apiErrors: activity.errors } : {}),
        ...(activity.retries > 0 ? { apiRetries: activity.retries } : {}),
      };
    }

    await this.sendNonCoalescedUpdate(
      createTranscriptUsageUpdate(usageMetadata, {
        text,
        extra: {
          ...(typeof durationMs === 'number' ? { durationMs } : {}),
          ...activityMeta,
          ...subagentMeta,
        },
      }),
    );

    // ACP clients such as JetBrains render context occupancy from the
    // standard usage_update frame rather than Qwen's private `_meta.usage`.
    // Emit it only for a live main-session model round: replay frames do not
    // have a duration, and subagent usage describes a separate context window
    // that must not replace the parent session's indicator.
    if (
      !Number.isFinite(durationMs) ||
      subagentMeta ||
      !hasFullSessionContext(this.ctx)
    ) {
      return;
    }

    const used =
      usageMetadata.promptTokenCount ?? usageMetadata.totalTokenCount;
    const size = this.ctx.config.getContentGeneratorConfig()?.contextWindowSize;
    if (
      typeof used !== 'number' ||
      !Number.isSafeInteger(used) ||
      used < 0 ||
      typeof size !== 'number' ||
      !Number.isSafeInteger(size) ||
      size <= 0
    ) {
      return;
    }

    await this.sendNonCoalescedUpdate({
      sessionUpdate: 'usage_update',
      used,
      size,
    });
  }

  /**
   * Emits a message chunk based on role and thought flag.
   * This is the unified method that handles all message types.
   *
   * @param text - The message text content
   * @param role - Whether this is a user or assistant message
   * @param isThought - Whether this is an assistant thought (only applies to assistant role)
   * @param timestamp - Optional server-side timestamp (ISO string or ms) for message ordering
   */
  emitMessage(
    text: string,
    role: 'user' | 'assistant',
    isThought: boolean = false,
    timestamp?: string | number,
    subagentMeta?: SubagentMeta,
  ): Promise<void> {
    if (role === 'user') {
      return this.emitUserMessage(text, timestamp);
    }
    return isThought
      ? this.emitAgentThought(text, timestamp, subagentMeta)
      : this.emitAgentMessage(text, timestamp, subagentMeta);
  }
}
