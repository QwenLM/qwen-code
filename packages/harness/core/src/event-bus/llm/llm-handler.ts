/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isPromptTooLongError } from '../../compression-v2/ptl-retry.js';
import { annotateContextUsageRatio } from '../../protocol/provider/usage-converter.js';
import { attachRequestUsageBilling } from '../../services/session-state-usage.js';
import { getErrorStatus } from '../../utils/httpErrors.js';
import {
  getDeliveredModelMessage,
  projectModelUsage,
} from '../../core/model-response-to-query-event.js';
import { MaxOutputTokensError } from '../../core/max-output-tokens.js';
import { runLogger } from '../../utils/runLogger.js';
import { reportOutputLimitResult } from '../output-limit-telemetry.js';
import { TOOL_STREAM_RECOVERY_LIMIT } from '../../core/tool-stream-settlement.js';
import type { QueryEventBus } from '../bus.js';
import type { EventHandler } from '../event-handler.js';
import type { AnyBusEvent, LlmFailureKind } from '../events.js';
import { emitOutput, publishFor } from '../handler-support.js';
import type { AnyHandleResult } from '../results.js';
import { runInference, type InferenceResult } from './inference-round.js';
import {
  prepareRequest,
  servesCustomProvider,
  type AssembledRequest,
  type LlmRoundContext,
} from './request-preparation.js';
import {
  extractToolUseBlocks,
  splitAssistantMessage,
  attributeSessionRoute,
} from './result-assembly.js';
import {
  currentRound,
  isAbortedResult,
  type ModelResult,
  type PreparedRequest,
  type QueryRound,
  type QueryState,
  type QueryStateStore,
} from '../state.js';

const NO_RESULT: AnyHandleResult = { source: 'llm', result: undefined };

/**
 * Prepares and runs one model request per llm.request. Writes only
 * round.modelResult and reports failures without recovering from them.
 */
export class LlmHandler implements EventHandler {
  constructor(
    private readonly bus: QueryEventBus,
    private readonly store: QueryStateStore,
  ) {}

  register(): () => void {
    return this.bus.subscribe('llm', ['llm.request'], (event) =>
      this.handle(event),
    );
  }

  // Callbacks only start work; cancellation reaches inference through the state's signal.
  handle(event: AnyBusEvent): AnyHandleResult {
    const state = this.store.get(event.queryId);
    if (!state || event.type !== 'llm.request') return NO_RESULT;
    const round = currentRound(state, event.roundId);
    if (!round) return NO_RESULT;
    state.input.runInContext(() => {
      void this.runRound(state, round).catch((error: unknown) => {
        this.bus.reportFailure('llm', event, error);
      });
    });
    return NO_RESULT;
  }

  private async runRound(state: QueryState, round: QueryRound): Promise<void> {
    const ctx: LlmRoundContext = {
      state,
      round,
      signal: state.control.abort.signal,
      emit: (output) => emitOutput(this.bus, state, output),
    };
    const preparation = await prepareRequest(ctx);
    if (preparation.kind === 'stopped') {
      this.settle(state, round, {
        ...emptyResult(preparation.prepared),
        outcome: 'failed',
        failure: preparation.failure,
        error: preparation.error,
      });
      return;
    }
    const inference = await runInference(
      ctx,
      preparation.request,
      (block, responseId, assistantMessageUuid) =>
        publishFor(
          this.bus,
          state,
          'llm.tool_use',
          { block, responseId, assistantMessageUuid },
          round.roundId,
        ),
    );
    this.settle(
      state,
      round,
      assembleModelResult(
        ctx,
        preparation.prepared,
        preparation.request,
        inference,
      ),
    );
  }

  private settle(state: QueryState, round: QueryRound, result: ModelResult) {
    if (this.store.get(state.input.queryId) !== state) return;
    if (state.round !== round || round.modelResult) return;
    reportOutputLimitResult(state, round, result);
    result = preserveOutputLimitFailure(result, state.control.abort.signal);
    round.modelResult = result;
    const assistantMessageUuid = result.assistantMessages.at(-1)?.uuid;
    publishFor(
      this.bus,
      state,
      'llm.settled',
      {
        outcome: result.outcome,
        ...(result.failure ? { failure: result.failure } : {}),
        ...(result.modelMessage?.stopReason
          ? { stopReason: result.modelMessage.stopReason }
          : {}),
        ...(assistantMessageUuid ? { assistantMessageUuid } : {}),
        toolUseIds: result.toolUseBlocks.map((block) => block.id),
        dispatchedToolUseIds: result.dispatchedToolUseBlocks.map(
          (block) => block.id,
        ),
        terminalInterruption: result.terminalInterruption,
        requestSent: result.prepared.requestSent,
      },
      round.roundId,
    );
  }
}

function preserveOutputLimitFailure(
  result: ModelResult,
  signal: AbortSignal,
): ModelResult {
  if (
    result.prepared.runtime.transition?.reason !==
      'max_output_tokens_escalate' ||
    isAbortedResult(result, signal) ||
    (result.outcome !== 'failed' && !result.interrupted)
  )
    return result;

  runLogger.warn('[AgentLoop] Output token escalation failed', {
    ...result.prepared.runtime.outputTokenEscalation,
    error: result.interrupted?.failure.error ?? result.error,
  });
  // 原始错误留在诊断日志，避免其状态码覆盖对外的输出超限分类。
  const error = new MaxOutputTokensError();
  if (result.interrupted) {
    result.interrupted.failure = {
      ...result.interrupted.failure,
      kind: 'terminal',
      error,
    };
    result.terminalInterruption = true;
    return result;
  }
  return { ...result, failure: 'max_output_tokens', error };
}

function emptyResult(prepared: PreparedRequest): ModelResult {
  return {
    outcome: 'failed',
    prepared,
    terminalInterruption: false,
    toolUseBlocks: [],
    dispatchedToolUseBlocks: [],
    responseText: '',
    malformedToolUse: false,
    assistantMessages: [],
    iterationHadThought: false,
  };
}

function classifyRequestFailure(
  error: unknown,
  signal: AbortSignal,
): LlmFailureKind {
  if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
    return 'aborted';
  }
  if (isPromptTooLongError(error)) return 'ptl';
  if (getErrorStatus(error) === 406) return 'refusal_406';
  return 'transport';
}

/** Classifies the response and splits it for history; writes nothing. */
function assembleModelResult(
  ctx: LlmRoundContext,
  prepared: PreparedRequest,
  assembled: AssembledRequest,
  inference: InferenceResult,
): ModelResult {
  const { state, signal } = ctx;
  const { config } = state.input;
  const { model, modelRequestId, responseGroupId, capturedMcpIdentities } =
    assembled;
  const base: ModelResult = {
    ...emptyResult(prepared),
    dispatchedToolUseBlocks: inference.dispatchedToolUseBlocks,
    iterationHadThought: inference.iterationHadThought,
  };
  const { outcome } = inference;
  if (outcome.kind === 'error') {
    return {
      ...base,
      outcome: 'failed',
      failure: classifyRequestFailure(outcome.error, signal),
      error: outcome.error,
      toolUseBlocks: inference.dispatchedToolUseBlocks,
      assistantMessages: inference.dispatchedAssistantMessages,
    };
  }

  const interrupted =
    outcome.kind === 'interrupted' ? outcome.value : undefined;
  const modelMessage = interrupted
    ? getDeliveredModelMessage(interrupted.message, interrupted.delivery)
    : outcome.value.message;
  const terminalInterruption = interrupted
    ? interrupted.failure.kind !== 'transport' ||
      state.toolStreamRecoveryCount >= TOOL_STREAM_RECOVERY_LIMIT ||
      signal.aborted
    : false;

  // 旧用量格式只在统计、Hook 与历史边界使用。
  const usage = projectModelUsage(modelMessage.usage, modelRequestId);
  attachRequestUsageBilling(usage, state.input.sessionId, modelRequestId);
  if (!interrupted) {
    annotateContextUsageRatio(
      usage,
      model.resolution.config.context?.contextWindow ??
        model.resolution.model.limits.maxContextTokens,
    );
  }
  const toolUseBlocks = extractToolUseBlocks(
    modelMessage,
    config,
    capturedMcpIdentities,
  );
  let responseText = '';
  for (const block of modelMessage.blocks) {
    // Interrupted snapshots keep sparse block indexes.
    if (
      block !== null &&
      typeof block === 'object' &&
      'type' in block &&
      block.type === 'text' &&
      'text' in block &&
      typeof block.text === 'string'
    ) {
      responseText += block.text;
    }
  }
  // 复用已筛选的工具数量，停止原因直接读取标准模型结果。
  const malformedToolUse =
    !interrupted &&
    modelMessage.stopReason === 'tool_use' &&
    toolUseBlocks.length === 0;
  const result: ModelResult = {
    ...base,
    outcome: interrupted ? 'interrupted' : 'complete',
    modelMessage,
    interrupted,
    terminalInterruption,
    usage,
    toolUseBlocks,
    responseText,
    malformedToolUse,
  };

  const assistantMessages = splitAssistantMessage(modelMessage, {
    requestId: modelRequestId,
    responseGroupId,
    usage,
    config,
    capturedMcpIdentities,
    interrupted: !!interrupted,
    assistantBlockUuids: inference.assistantBlockUuids,
    // Accepted empty completions still carry the final stop reason and usage to hosts.
    includeEmpty:
      malformedToolUse || (!interrupted && modelMessage.stopReason === 'end_turn'),
    streamedToolAssistantMessages: new Map(
      inference.dispatchedToolUseBlocks.map((block, index) => [
        block.id,
        inference.dispatchedAssistantMessages[index]!,
      ]),
    ),
  });
  // Attribute the actual session route, independently of another session's catalog projection.
  for (const assistantMessage of assistantMessages) {
    attributeSessionRoute(
      assistantMessage,
      servesCustomProvider(model),
      assembled.projectionOptions,
    );
  }
  if (signal.aborted && modelMessage.stopReason === undefined) {
    for (const assistantMessage of assistantMessages) {
      assistantMessage.aborted = true;
    }
  }
  const requestTokenAnchor = assembled.completeRequestTokenAnchor(
    assistantMessages.flatMap((assistant) => assistant.message.content),
    modelRequestId,
  );
  for (const assistantMessage of assistantMessages) {
    assistantMessage.requestTokenAnchor = requestTokenAnchor;
  }
  return { ...result, assistantMessages };
}
