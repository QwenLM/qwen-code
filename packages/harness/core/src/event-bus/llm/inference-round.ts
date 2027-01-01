/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { captureMcpToolIdentity } from '../../mcp/tools/mcp-tool-history.js';
import { withConversationMetering } from '../../usage/conversation-metering.js';
import { mergeModelRequestProgress } from '../../model-request/request-scope.js';
import {
  createRetryMessage,
  getRetrySession,
  type RetryDelay,
  waitForRetry,
} from '../../utils/delay.js';
import { classifyStopFailureError } from '../../core/stream-errors.js';
import type { ModelRequestOutcome } from '../../model-request/types.js';
import { createAssistantMessage } from '../../protocol/transcript/conversions.js';
import type { AssistantMessage } from '../../protocol/transcript/message.js';
import type { ModelToolUseBlock } from '../../provider/event/modelCompleteEvent.js';
import { applyBusinessSubTask } from '../../qoder/business-info.js';
import { runLogger } from '../../utils/runLogger.js';
import { projectModelUsage } from '../../core/model-response-to-query-event.js';
import { logToolRequested } from '../../core/query-diagnostics.js';
import { resolveSubagentBusinessSubTask } from '../../core/subagent-business-subtask.js';
import type {
  LlmRoundContext,
  AssembledRequest,
} from './request-preparation.js';
import {
  buildModelPrompt,
  streamProviderRequest,
  taskIdForQuerySource,
} from '../../core/model-request-execution.js';
import { uiTelemetryService } from '../../services/uiTelemetry.js';
import {
  runModelWithTurnHooks,
  withSubagentBusinessSubTask,
} from './inference.js';
import { createEventLoopYieldBudget } from '../handler-support.js';
import { reportOutputLimitRecoveryStarted } from '../output-limit-telemetry.js';
import { raceWithAbortSignal } from '../../utils/abort-race.js';
import {
  hasImageBlocks,
  prepareImageFallbackMessages,
} from './request-preparation-image.js';

export interface InferenceResult {
  outcome:
    | {
        kind: 'complete';
        value: Extract<ModelRequestOutcome, { kind: 'complete' }>;
      }
    | {
        kind: 'interrupted';
        value: Extract<ModelRequestOutcome, { kind: 'interrupted' }>;
      }
    | { kind: 'error'; error: unknown };
  dispatchedToolUseBlocks: ModelToolUseBlock[];
  /** Assistant parts of the dispatched tools, for failures that keep them. */
  dispatchedAssistantMessages: AssistantMessage[];
  assistantBlockUuids: ReadonlyMap<number, string>;
  iterationHadThought: boolean;
}

export interface ToolUseDispatcher {
  (
    block: ModelToolUseBlock,
    responseId: string,
    assistantMessageUuid?: string,
  ): void;
}

export async function runInference(
  ctx: LlmRoundContext,
  assembled: AssembledRequest,
  dispatchToolUse: ToolUseDispatcher,
): Promise<InferenceResult> {
  const { state, signal } = ctx;
  const { input } = state;
  const options = input.params;
  const lifecycle = state.lifecycle!;
  const sid = input.sessionId;
  const promptId = options.promptId;
  const { model, conversation, modelRequestId, responseGroupId } = assembled;
  const isSubagent = options.isSubagent;
  const requestIndex = ctx.round.requestIndex;
  const dispatchedToolUseBlocks: ModelToolUseBlock[] = [];
  const dispatchedAssistantMessages: AssistantMessage[] = [];
  const assistantBlockUuids = new Map<number, string>();
  let iterationHadThought = false;
  let clearOutputLimitEscalation: (() => void) | undefined;
  let declaredMcpLatchCommitted = false;
  const commitDeclaredMcpLatch = () => {
    if (declaredMcpLatchCommitted) return;
    declaredMcpLatchCommitted = true;
    assembled.commitDeclaredMcpLatch?.();
  };

  try {
    const requestPolicyLabels = withSubagentBusinessSubTask(
      model.policyLabels,
      isSubagent
        ? resolveSubagentBusinessSubTask(options.agentType)
        : undefined,
    );
    let requestBusiness = lifecycle.businessInfo
      ? applyBusinessSubTask(
          lifecycle.businessInfo,
          options.querySource,
          requestPolicyLabels?.subTask,
        )
      : undefined;
    if (!isSubagent && requestBusiness?.type === 'sec_scan') {
      requestBusiness = { ...requestBusiness, sub_task: 'sec_scan' };
    }
    const taskId =
      taskIdForQuerySource(options.querySource) ??
      (requestBusiness?.type === 'sec_scan' ? requestBusiness.type : undefined);
    const patches =
      isSubagent === true ? undefined : options.modelRequestPatches;
    const workdirs = input.selectInput.workdirs;
    const resolvedModel = model.resolution.model;
    let supportsVisionWithFallback = false;
    let messages = conversation.messages;
    // 主模型看不了图且消息里有图片时，先查有没有其他模型可以识图。
    // 如果有，就在构建 prompt 前找出会话目录里的图片文件，缺失时用消息里的图片数据保存一份。
    // 构建 prompt 时会把这些文件的路径写进占位文本。
    if (!resolvedModel.capabilities.vision && hasImageBlocks(messages)) {
      try {
        signal.throwIfAborted();
        supportsVisionWithFallback = await raceWithAbortSignal(
          input.config.getModelProviderManager()
            .isVisionSupportedWithFallback(resolvedModel),
          signal,
        );
      } catch (error) {
        // 用户取消时终止请求。查询出错时，继续使用原来不带 URL 或路径的占位文本。
        signal.throwIfAborted();
        runLogger.warn('Image fallback capability lookup failed', error);
      }
      signal.throwIfAborted();
      if (supportsVisionWithFallback) {
        messages = await prepareImageFallbackMessages(
          messages,
          input.config.storage.getSessionImagesDir(sid),
          signal,
        );
      }
    }
    const retrySession = getRetrySession(input);
    // Provider 在原请求内重试时，外层对话还在等结果。
    // 在这里把倒计时发给界面，让用户能在等待期间选择“立即重试”。
    const retryDelay: RetryDelay = (retry, requestSignal) => {
      ctx.emit(
        createRetryMessage(sid, retry, classifyStopFailureError(retry.error)),
      );
      return waitForRetry(retry.delayMs, requestSignal, retrySession);
    };
    // 单轮请求在这里完成装配，之后原样交给 Provider。
    const request = {
      resolution: model.resolution,
      prompt: buildModelPrompt(model.resolution, {
        system: model.systemPrompt,
        messages,
        tools: assembled.toolSchemas,
        toolChoice: options.toolChoice,
        skipCacheWrite: options.skipCacheWrite,
        supportsVisionWithFallback,
      }),
      control: retrySession ? { signal, retryDelay } : { signal },
      qoder: {
        identity: {
          sessionId: sid,
          sourceSessionId: options.sourceSessionId,
          requestSetId: lifecycle.requestSetId,
          requestId: modelRequestId,
        },
        ...(workdirs ? { workdirs } : {}),
        taskRouting: {
          taskId,
          policyTaskId: requestPolicyLabels?.taskId,
          ...(options.querySource === 'prompt_suggestion'
            ? { internalAuxiliary: true }
            : {}),
        },
        ...(options.customContext !== undefined
          ? { customContext: options.customContext }
          : {}),
        ...(assembled.extraHeaders !== undefined
          ? { extraHeaders: assembled.extraHeaders }
          : {}),
        ...(patches && Object.keys(patches).length > 0 ? { patches } : {}),
        ...(requestBusiness !== undefined ? { business: requestBusiness } : {}),
      },
    };
    if (assembled.parentTurn) {
      assembled.parentTurn.taskRouting = { ...request.qoder.taskRouting };
      assembled.parentTurn.businessInfo = requestBusiness;
    }
    const promptResult = model.promptResult;
    const diagnostic = {
      loopId: assembled.loopId,
      requestIndex,
      requestMessageCount: conversation.messages.length,
      toolSchemaCount: assembled.toolSchemas.length,
      taskId: lifecycle.requestSetId,
      isSubagent: isSubagent === true,
      promptTelemetry: promptResult
        ? {
            systemPromptSource: promptResult.source,
            systemPromptBundle: promptResult.bundle,
            memoryPromptVersion: promptResult.memoryPromptVersion,
          }
        : undefined,
      userMessageTiming:
        !isSubagent && options.userMessageSubmittedAtMs !== undefined
          ? {
              submittedAtMs: options.userMessageSubmittedAtMs,
              preparation: options.requestPreparationTiming,
              extra: options.extra,
            }
          : undefined,
      turnTiming: !isSubagent
        ? options.requestPreparationTiming?.turn
        : undefined,
      onCompleted: options.onModelRequestCompleted,
      onFinished: options.onModelRequestFinished,
      onObservation: options.onModelRequestObservation,
      workflowTelemetry: options.workflowTelemetry,
    };
    const gen = mergeModelRequestProgress(
      {
        sessionId: sid,
        requestSetId: lifecycle.requestSetId,
        requestId: modelRequestId,
      },
      runModelWithTurnHooks(
        input.turn,
        request,
        sid,
        diagnostic.requestMessageCount,
        () =>
          withConversationMetering(
            {
              owner: input.config.getBuiltinSessionContext(),
              sessionId: sid,
              businessId: lifecycle.businessInfo?.id,
              role: (
                isSubagent
                  ? input.selectInput.purpose === 'task'
                  : input.selectInput.purpose === 'main' &&
                    options.preProjectedMessages === undefined
              )
                ? isSubagent
                  ? 'subagent'
                  : 'main'
                : undefined,
            },
            () => {
              clearOutputLimitEscalation = reportOutputLimitRecoveryStarted(
                state,
                ctx.round,
                assembled,
              );
              return streamProviderRequest(input.config, request, {
                diagnostic,
                onEnterInference: commitDeclaredMcpLatch,
                // Only the foreground conversation owns the session context meter.
                onMainPromptTokenCount:
                  !diagnostic.isSubagent &&
                  options.querySource !== 'side_question'
                    ? (count) =>
                        uiTelemetryService.setLastPromptTokenCount(count)
                    : undefined,
              });
            },
          ),
      ),
    );

    let requestStreamDone = false;
    const yieldIfNeeded = createEventLoopYieldBudget();
    try {
      for (;;) {
        const iterResult = await gen.next();
        if (iterResult.done) {
          requestStreamDone = true;
          const outcome = iterResult.value;
          return {
            outcome:
              outcome.kind === 'interrupted'
                ? { kind: 'interrupted', value: outcome }
                : { kind: 'complete', value: outcome },
            dispatchedToolUseBlocks,
            dispatchedAssistantMessages,
            assistantBlockUuids,
            iterationHadThought,
          };
        }
        const event = iterResult.value;
        if (
          event.type === 'stream_event' &&
          event.event.type === 'message_start'
        ) {
          // Provider retries restart block indexes within the same request.
          assistantBlockUuids.clear();
        } else if (event.type === 'assistant_block') {
          assistantBlockUuids.set(event.index, event.uuid);
        }
        const toolBlock =
          event.type === 'assistant_block' &&
          event.message.blocks[0]?.type === 'tool_use'
            ? event.message.blocks[0]
            : undefined;
        if (event.type === 'assistant_block' && toolBlock) {
          const identity = captureMcpToolIdentity(
            toolBlock,
            input.config,
            assembled.capturedMcpIdentities,
          );
          if (identity) event.mcpToolIdentities = { [toolBlock.id]: identity };
        }
        ctx.emit(event);
        if (
          event.type === 'stream_event' &&
          event.event.type === 'content_block_delta' &&
          event.event.delta.type === 'thinking_delta'
        ) {
          iterationHadThought = true;
        }
        if (event.type === 'assistant_block' && toolBlock) {
          logToolRequested({
            sessionId: sid,
            promptId,
            loopId: assembled.loopId,
            block: toolBlock,
          });
          // The block is delivered first; execution then overlaps the rest
          // of the model stream.
          if (options.toolExecutor) {
            const blockRequestId = event.requestId ?? modelRequestId;
            const streamedAssistant = createAssistantMessage(
              { ...event.message, stopReason: undefined },
              event.requestId,
              event.mcpToolIdentities,
              projectModelUsage(event.message.usage, blockRequestId),
              responseGroupId,
              event.uuid,
            );
            dispatchToolUse(toolBlock, blockRequestId, streamedAssistant.uuid);
            runLogger.log(
              `[AgentLoop] Streaming: dispatched tool_use block "${toolBlock.name}" (id=${toolBlock.id})`,
            );
            dispatchedToolUseBlocks.push(toolBlock);
            dispatchedAssistantMessages.push(streamedAssistant);
          }
        }
        const pause = yieldIfNeeded();
        if (pause) await pause;
      }
    } finally {
      if (!requestStreamDone) {
        try {
          await gen.return(undefined as never);
        } catch (error) {
          runLogger.debug('[AgentLoop] Failed to close model request:', error);
        }
      }
    }
  } catch (error) {
    return {
      outcome: { kind: 'error', error },
      dispatchedToolUseBlocks,
      dispatchedAssistantMessages,
      assistantBlockUuids,
      iterationHadThought,
    };
  } finally {
    if (!declaredMcpLatchCommitted) {
      assembled.cancelDeclaredMcpLatch?.();
    }
    clearOutputLimitEscalation?.();
  }
}
