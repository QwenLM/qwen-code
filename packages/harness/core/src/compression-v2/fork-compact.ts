/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { CustomProviderAccessError } from '../config/custom-provider-access.js';
import { collectErrorChain } from '../utils/errors.js';

/**
 * @fileoverview Fork 摘要压缩：准备请求、处理请求异常、提取摘要并构造候选历史。
 *
 * 阅读顺序：runForkCompact → buildCompactionExecutor →
 * runCompactionRequest → 历史组装与 Token 校验。
 * 本文件不判断自动压缩阈值，不更新自动失败次数，也不执行压缩前后 Hook；
 * 这些职责分别由 auto-compact.ts、cleanup.ts 和 pipeline.ts 承担。
 */
import {
  CompressionStatus,
  type ChatCompressionInfo,
} from '../core/turn-events.js';
import {
  type Message,
  estimateBlocksTokenCount,
  getContentBlocks,
} from './message-types.js';
import { runLogger } from '../utils/runLogger.js';
import type { ModelRequestObserver } from '../model-request/types.js';
import {
  observationMonotonicNow,
  observationElapsedMs,
} from '../model-request/observation.js';
import type {
  CompactionFailureReason,
  CompressionPipelineResult,
  CompressionStageContext,
  PartialCompactOptions,
  SummaryParseTelemetryReason,
} from './types.js';
import { toCompactMetadataTrigger } from './types.js';
import {
  extractAndFormatSummary,
  getOriginalTokenCount,
  buildPostCompactHistory,
  buildPartialCompactHistory,
  buildCompactDirective,
  setBoundaryPostTokens,
  sliceHistoryForPartialCompact,
} from './compact-utils.js';
import { runForkedAgent } from '../core/forkedAgent.js';
import { ensureCompactModelSelected } from './compact-model.js';
import { retainCompactionPrefix } from './compaction-prefix.js';
import {
  canPreserveResponseGroup,
  findUnansweredPrompt,
  splitForCompaction,
} from './response-groups.js';
import { buildForkContextMessagesFromPrefix } from '../utils/forkContextUtils.js';
import { buildModelProjectionOptions } from '../utils/modelProjectionOptions.js';
import { normalizeMessagesForAPI } from '../protocol/provider/request-converter.js';
import { isReplayableUserMessage } from '../protocol/transcript/message-utils.js';
import type { ModelStreamMessage } from '../provider/modelStreamRequest.js';
import { countRequestTokens } from '../utils/request-token-count.js';
import { wrapWithParentToolSchemas } from '../agents/fork-subagent.js';
import {
  hasStructuredMediaTooLargeDetails,
  isPromptTooLongError,
  withPtlRetry,
  type PtlRetryOptions,
} from './ptl-retry.js';
import { coreEvents } from '../utils/events.js';
import { getForkCompletionBillingTelemetry } from '../model-request/credit-telemetry.js';
import { getRequestCredits } from '../services/session-state-usage.js';
import {
  isRecord,
  readString,
  readFiniteNumber,
} from '../protocol/provider/qoder-api-error.js';
import {
  getResultErrorCode,
  isTerminalQuotaResultErrorCode,
  RESULT_ERROR_CODES,
} from '../utils/resultErrorCode.js';
import {
  collectErrorCodes,
  collectErrorMessages,
  isAbortErrorDeep,
  isCancellationError,
} from '../utils/errors.js';
import { getApiErrorDisplayMetadata } from '../utils/errorParsing.js';
import { FETCH_FAILED_MESSAGE } from '../utils/retry.js';
import { stripInlineDataForCompaction } from './strip-inline-data.js';
import { findEmptyAssistantCompletionError } from '../model-request/empty-assistant-completion.js';
import { findModelInferenceError } from '../provider/modelInferenceError.js';
import { QODER_PROVIDER_ID } from '../provider/modelProvider.js';

/** Node/undici socket-level codes that indicate a network failure. */
const NETWORK_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

type CompactionRequestFailureInfo = Pick<
  ChatCompressionInfo,
  | 'failureReason'
  | 'providerStatus'
  | 'errorCode'
  | 'displayErrorCode'
  | 'errorFallbackMessage'
  | 'providerSource'
>;

/**
 * 将摘要请求异常归一化为失败原因及展示元数据，不在此处重试或设置阻断状态。
 * 按取消、媒体、超窗、额度、认证、排队、限流、服务端、网络、本地错误的顺序匹配。
 * cleanup.ts 后续使用 failureReason 决定自动压缩计数或硬阻断。
 * @param error 请求执行阶段抛出的异常。
 * @returns 失败分类、可用的 HTTP 状态和错误码，以及用户展示信息。
 */
function classifyCompactionRequestError(
  error: unknown,
  providerSource: string,
): CompactionRequestFailureInfo {
  const errorRecord = isRecord(error) ? error : {};
  const inferenceError = findModelInferenceError(error);
  const providerStatus =
    inferenceError?.status ??
    readFiniteNumber(errorRecord['httpStatus']) ??
    readFiniteNumber(errorRecord['status']);
  const resultErrorCode = getResultErrorCode(error);
  // A third-party business code can collide with a Qoder result code.
  const canInterpretQoderCodes =
    !inferenceError || providerSource === QODER_PROVIDER_ID;
  const qoderResultCode = canInterpretQoderCodes ? resultErrorCode : undefined;
  const transportCode = canInterpretQoderCodes
    ? readString(errorRecord['code'])
    : undefined;
  const displayMetadata = getApiErrorDisplayMetadata(error);
  const displayErrorCode = inferenceError
    ? inferenceError.code
    : (displayMetadata?.displayErrorCode ??
      (resultErrorCode === RESULT_ERROR_CODES.sensitiveContent
        ? RESULT_ERROR_CODES.sensitiveContent
        : undefined));
  const errorFallbackMessage =
    !inferenceError && displayErrorCode !== undefined
      ? displayMetadata?.fallbackMessage.trim() ||
        (error instanceof Error ? error.message.trim() : '')
      : '';
  const errorCode = inferenceError
    ? inferenceError.code
    : ((resultErrorCode !== undefined ? String(resultErrorCode) : undefined) ??
      transportCode ??
      (displayErrorCode !== undefined ? String(displayErrorCode) : undefined));

  const emptyCompletion = findEmptyAssistantCompletionError(error);
  let failureReason: CompactionFailureReason = 'provider_error';
  if (isAbortErrorDeep(error)) {
    failureReason = 'cancelled';
  } else if (emptyCompletion) {
    failureReason =
      emptyCompletion.reason === 'reasoning_only'
        ? 'reasoning_only'
        : 'empty_summary';
  } else if (
    collectErrorChain(error).some(
      (cause) => cause instanceof CustomProviderAccessError,
    )
  ) {
    failureReason = 'provider_access';
  } else if (hasStructuredMediaTooLargeDetails(error)) {
    failureReason = 'media_too_large';
  } else if (
    inferenceError?.kind === 'prompt_too_long' ||
    isPromptTooLongError(error) ||
    qoderResultCode === RESULT_ERROR_CODES.inputContentTooLong
  ) {
    failureReason = 'prompt_too_long';
  } else if (
    inferenceError?.kind === 'quota_exhausted' ||
    isTerminalQuotaResultErrorCode(qoderResultCode) ||
    transportCode === 'quota_exhausted'
  ) {
    failureReason = 'quota_exhausted';
  } else if (
    inferenceError?.kind === 'auth' ||
    qoderResultCode === RESULT_ERROR_CODES.loginExpired ||
    qoderResultCode === RESULT_ERROR_CODES.customModelAuth ||
    providerStatus === 401 ||
    transportCode === 'auth_error'
  ) {
    failureReason = 'auth_error';
  } else if (
    qoderResultCode === RESULT_ERROR_CODES.modelQueued ||
    qoderResultCode === String(RESULT_ERROR_CODES.modelQueued) ||
    transportCode === 'model_queued'
  ) {
    failureReason = 'model_queued';
  } else if (
    inferenceError?.kind === 'rate_limited' ||
    qoderResultCode === RESULT_ERROR_CODES.usageLimitExceeded ||
    providerStatus === 429 ||
    transportCode === 'rate_limit' ||
    transportCode === 'rate_limited'
  ) {
    failureReason = 'rate_limited';
  } else if (
    inferenceError?.kind === 'server' ||
    qoderResultCode === RESULT_ERROR_CODES.serverInternalError ||
    qoderResultCode === RESULT_ERROR_CODES.customModelService ||
    (providerStatus !== undefined && providerStatus >= 500)
  ) {
    failureReason = 'server_error';
  } else if (
    inferenceError?.kind === 'network' ||
    qoderResultCode === RESULT_ERROR_CODES.requestTimeout ||
    qoderResultCode === RESULT_ERROR_CODES.requestError ||
    providerStatus === 408 ||
    collectErrorCodes(error).some((code) =>
      NETWORK_ERROR_CODES.has(code.toUpperCase()),
    ) ||
    collectErrorMessages(error)
      .join(' ')
      .toLowerCase()
      .includes(FETCH_FAILED_MESSAGE)
  ) {
    failureReason = 'network_error';
  } else if (
    providerStatus === undefined &&
    resultErrorCode === undefined &&
    (error instanceof TypeError ||
      error instanceof ReferenceError ||
      error instanceof SyntaxError ||
      error instanceof RangeError)
  ) {
    // Do not hide local programming/configuration defects behind the generic
    // provider-error bucket: retrying the model request cannot repair them.
    failureReason = 'local_error';
  }

  return {
    failureReason,
    ...(providerStatus !== undefined && { providerStatus }),
    ...(errorCode !== undefined && { errorCode }),
    ...(displayErrorCode !== undefined && { displayErrorCode }),
    providerSource,
    ...(errorFallbackMessage && { errorFallbackMessage }),
  };
}

/**
 * 将请求失败包装为流水线结果：无候选历史，Token 数保持原值。
 * 不代表已经消费或保存结果；外层流水线还会合并预算替换、cleanup 和上报。
 */
function createModelRequestFailureResult(
  originalTokenCount: number,
  failure: CompactionRequestFailureInfo,
): CompressionPipelineResult {
  return {
    newHistory: null,
    info: {
      originalTokenCount,
      newTokenCount: originalTokenCount,
      compressionStatus: CompressionStatus.COMPRESSION_FAILED_MODEL_REQUEST,
      ...failure,
    },
  };
}

type CompactionExecution = { text: string; includedTail: boolean };

/** Classify this request's failure without observing unrelated UI notifications. */
async function runCompactionRequest(
  input: CompressionStageContext['input'],
  originalTokenCount: number,
  execute: (signal: AbortSignal) => Promise<CompactionExecution>,
  logPrefix: string,
): Promise<
  | {
      snapshot: string;
      summaryParseReason: SummaryParseTelemetryReason;
      includedTail: boolean;
    }
  | CompressionPipelineResult
> {
  const parentSignal = input.abortSignal;
  const signal = parentSignal ?? new AbortController().signal;
  let execResult: CompactionExecution;
  try {
    execResult = await execute(signal);
  } catch (error) {
    /** 保护步骤 2：保留取消语义；其他最终异常分类后返回 MODEL_REQUEST 失败。 */
    if (isCancellationError(error, parentSignal)) {
      throw error;
    }

    const failure = classifyCompactionRequestError(
      error,
      input.modelResolution.model.source,
    );
    if (failure.failureReason === 'cancelled') {
      runLogger.debug(`[${logPrefix}] fork cancelled`);
    } else {
      runLogger.error(`[${logPrefix}] fork threw:`, error);
    }
    return createModelRequestFailureResult(originalTokenCount, failure);
  }

  /** 保护步骤 4：校验原始文本非空，再格式化摘要；不对清洗后的正文二次判空。 */
  const parsed = extractAndFormatSummary(execResult.text);

  if (parsed.summary === null) {
    runLogger.debug(
      `[${logPrefix}] FAILED: no summary text in response, preview:`,
      execResult.text.slice(0, 3000),
    );
    return {
      newHistory: null,
      info: {
        originalTokenCount,
        newTokenCount: originalTokenCount,
        compressionStatus: CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY,
        failureReason: 'empty_summary',
      },
    };
  }

  return {
    snapshot: parsed.summary,
    summaryParseReason: `summary_parse_${parsed.mode}`,
    includedTail: execResult.includedTail,
  };
}

const SMALL_TAIL_SUMMARY_MAX_TOKENS = 8_000;
const EMPTY_SUMMARY_RETRY_SUFFIX =
  '\n\nFor this reply only: write what the instructions above ask for, with the summary inside <summary></summary> tags. Every message before those instructions is conversation to summarize: do not answer it, and do not do the work that it asks for.';

function hasInlineDataForCompaction(
  projected: readonly ModelStreamMessage[],
): boolean {
  return stripInlineDataForCompaction(projected).some(
    (message, index) => message !== projected[index],
  );
}

function shouldIncludePreservedTailInSummary(
  preservedMessages: readonly Message[],
  input: CompressionStageContext['input'],
): boolean {
  if (preservedMessages.length === 0) return false;
  const projectionOptions = buildModelProjectionOptions(
    input.config,
    input.modelResolution.model.key,
    input.modelResolution,
  );
  let projected;
  try {
    projected = normalizeMessagesForAPI(preservedMessages, projectionOptions);
  } catch {
    // Oversized inline images or unprojectable attachments in the tail must not
    // enter the summary request.
    return false;
  }
  if (projected.length === 0) return false;
  if (hasInlineDataForCompaction(projected)) return false;
  // Pass messages=[] so countRequestTokens measures only the projected tail
  // rather than reusing a full-session server usage anchor on the assistant turn.
  const { tokens } = countRequestTokens({
    model: input.modelResolution.model.key,
    messages: [],
    normalizedMessages: projected,
    projectionOptions,
  });
  return tokens <= SMALL_TAIL_SUMMARY_MAX_TOKENS;
}

/**
 * 构建可取消的摘要执行器；构建时不发送模型请求。
 * 执行器保留父提示词和工具 schema，限制工具执行，调用单轮 Fork 生成摘要。
 * 尾轮/媒体降级、空摘要补救与 PTL 裁头重试都在该执行器内，独立于宿主主请求的 reactive 恢复。
 * @param input 模型、提示词、工具、身份及宿主回调等阶段入参。
 * @param originalTokenCount PTL 重试使用的原始 Token 基数。
 * @param baseMessages 本次必须总结的历史；局部压缩仅传入待总结切片。
 * @param forkLabel 摘要 Fork 的用途标签。
 * @param tailMessages 可选的小保留尾轮，超窗时优先丢弃。
 * @returns 接收 AbortSignal、返回模型原始文本及是否包含尾轮的异步函数。
 */
function buildCompactionExecutor(
  input: CompressionStageContext['input'],
  originalTokenCount: number,
  baseMessages: readonly Message[],
  forkLabel: string,
  tailMessages: readonly Message[] = [],
): (signal: AbortSignal) => Promise<CompactionExecution> {
  /** 请求步骤 1：准备父工具 schema、历史构造器并检测内联媒体。 */
  const parentToolSchemas =
    input.tools ?? input.config.getParentToolSchemas?.();
  const toolRegistry = wrapWithParentToolSchemas(
    parentToolSchemas,
    input.config,
  );
  const buildMessages = (withTail: boolean): Message[] =>
    withTail ? [...baseMessages, ...tailMessages] : [...baseMessages];
  const projectRuleRoots = input.config
    .getMemoryContextManager?.()
    ?.getProjectRuleRoots?.();
  const hasInlineData = hasInlineDataForCompaction(
    buildForkContextMessagesFromPrefix(
      buildMessages(tailMessages.length > 0),
      input.requestPrefixMessages,
      {},
      projectRuleRoots,
    ),
  );

  return async (signal) => {
    let forkIndex = 0;
    let pendingMediaRecovery: CompactionRequestFailureInfo | undefined;
    let requestTrace: CompressionStageContext['input']['requestTrace'];
    try {
      requestTrace = input.requestTrace;
    } catch {
      // Optional observation access cannot change summary execution.
    }
    const recordRecovery = (data: () => Record<string, unknown>) => {
      try {
        if (!requestTrace) return;
        const result = requestTrace.recordRecovery(data()) as unknown;
        if (result instanceof Promise) void result.catch(() => {});
      } catch {
        // Recovery observations never own the recovery decision.
      }
    };
    const ptlOptions: PtlRetryOptions = {
      config: input.config,
      rootSessionId: input.rootSessionId,
      beforeTokenCount: originalTokenCount,
      onRecovery: requestTrace
        ? (observation) => {
            recordRecovery(() => {
              const failure = classifyCompactionRequestError(
                observation.error,
                input.modelResolution.model.source,
              );
              return {
                recovery_type: 'ptl',
                action: 'truncate_head',
                outcome:
                  failure.failureReason === 'cancelled'
                    ? 'aborted'
                    : observation.outcome,
                will_retry: observation.outcome === 'ready',
                stop_reason: observation.stopReason,
                from_fork_index: forkIndex,
                ...(observation.outcome === 'ready'
                  ? { next_fork_index: forkIndex + 1 }
                  : {}),
                attempt: observation.attempt,
                failure_reason: failure.failureReason,
                error_code: failure.errorCode,
                status_code: failure.providerStatus,
                before_messages: observation.beforeMessages,
                remaining_messages: observation.remainingMessages,
                dropped_messages: observation.droppedMessages,
                action_duration_ms: observation.actionDurationMs,
                planned_delay_ms: 0,
                delay_source: 'none',
              };
            });
          }
        : undefined,
    };
    /**
     * 请求步骤 2：单次 Fork 摘要请求。
     * skipCacheWrite 禁止本次写缓存；保留父前缀仍可尝试读取已有缓存。
     */
    const runSingleForkAttempt = async (
      messagesToSummarize: Message[],
      stripInlineData: boolean,
      formatRetry = false,
    ): Promise<string> => {
      const resolution = await ensureCompactModelSelected(input);
      const directive =
        buildCompactDirective(
          input.config,
          input.customInstructions,
          resolution.model,
        ) + (formatRetry ? EMPTY_SUMMARY_RETRY_SUFFIX : '');
      const { model } = resolution;
      const forkContext = buildForkContextMessagesFromPrefix(
        messagesToSummarize,
        input.requestPrefixMessages,
        buildModelProjectionOptions(input.config, model.key, resolution),
        projectRuleRoots,
      );
      const mediaActionStartedAt =
        requestTrace && pendingMediaRecovery
          ? observationMonotonicNow()
          : undefined;
      const forkContextMessages = stripInlineData
        ? stripInlineDataForCompaction(forkContext)
        : forkContext;
      if (pendingMediaRecovery) {
        const failure = pendingMediaRecovery;
        recordRecovery(() => ({
          recovery_type: 'media',
          action: 'strip_inline_media',
          outcome: 'ready',
          will_retry: true,
          from_fork_index: forkIndex,
          next_fork_index: forkIndex + 1,
          failure_reason: failure.failureReason,
          error_code: failure.errorCode,
          status_code: failure.providerStatus,
          from_mode: 'inline_media',
          to_mode: 'inline_media_removed',
          action_duration_ms: observationElapsedMs(mediaActionStartedAt),
          planned_delay_ms: 0,
          delay_source: 'none',
        }));
        pendingMediaRecovery = undefined;
      }
      forkIndex++;
      let onObservation: ModelRequestObserver | undefined;
      try {
        const fork = requestTrace?.beginFork();
        if (fork) {
          forkIndex = fork.index;
          onObservation = fork.onObservation;
        }
      } catch {
        // Tracing cannot prevent a summary request from being sent.
      }
      const result = await runForkedAgent({
        config: input.config,
        compactSelection: resolution,
        policyLabels: input.policyLabels,
        prompt: directive,
        model: model.key,
        promptId: input.promptId,
        systemPrompt: input.systemPrompt,
        forkContextMessages,
        forkLabel,
        maxTurns: 1,
        signal,
        skipCacheWrite: true,
        ...(input.customContext !== undefined
          ? { customContext: input.customContext }
          : {}),
        toolRegistry,
        toolExecutor: input.config.getToolExecutor(),
        executionDisabled: true,
        // Omit toolChoice on the primary attempt across all protocols so the
        // parent prompt-cache prefix stays intact; executionDisabled rejects
        // any tool call and a single empty-summary retry sets toolChoice='none'.
        ...(formatRetry ? { toolChoice: 'none' as const } : {}),
        parentRequestSetId: input.parentRequestSetId,
        parentBusinessInfo: input.parentBusinessInfo,
        workdirs: input.config.getWorkspaceContext?.().getDirectories() ?? [],
        sessionId: input.rootSessionId,
        sessionScopeId: input.sessionScopeId,
        onObservation,
        onCompleted: (completion) => {
          input.onCompactRequestCompleted?.({
            ...completion,
            model: model.key,
          });
          // Provider-neutral usage omits billing. Read the wire metering by
          // request ID, including failed requests, without session-total deltas.
          const charges = [...new Set(completion.modelRequestIds)]
            .map((id) => getRequestCredits(input.rootSessionId, id))
            .filter((value): value is number => value !== undefined);
          const credits =
            charges.length > 0
              ? charges.reduce((total, value) => total + value, 0)
              : getForkCompletionBillingTelemetry(completion).credits;
          // Request-level metadata cannot describe a multi-request fork.
          const {
            credits: _credits,
            original_credits: _originalCredits,
            billable: _billable,
            request_id: _requestId,
            ...usage
          } = completion.totalUsage;
          input.onCompactUsage?.({
            sessionId: input.rootSessionId,
            ...(input.agentId ? { agentId: input.agentId } : {}),
            modelRequestIds: completion.modelRequestIds,
            usage: { ...usage, ...(credits !== undefined ? { credits } : {}) },
          });
        },
      });
      return result.textContent || '';
    };

    /**
     * 主请求仅在返回空文本（含仅调用工具）时做一次兜底补救：
     * 启用 toolChoice='none' 并附加格式纠正后缀；首答为完整纯文本（plain）时直接接受以保留前缀缓存。
     * 重试阶段抛出的 API/取消异常直接透传，避免掩盖配额、认证或超窗错误。
     */
    const generateWithFormatRecovery = async (
      messagesToSummarize: Message[],
      stripInlineData: boolean,
    ): Promise<string> => {
      const primaryText = await runSingleForkAttempt(
        messagesToSummarize,
        stripInlineData,
      );
      const parsed = extractAndFormatSummary(primaryText);
      if (parsed.mode !== 'empty') {
        return primaryText;
      }
      recordRecovery(() => ({
        recovery_type: 'summary_format',
        action: 'retry_with_format_directive',
        outcome: 'ready',
        will_retry: true,
        from_fork_index: forkIndex,
        next_fork_index: forkIndex + 1,
        failure_reason: 'empty_summary',
        action_duration_ms: 0,
        planned_delay_ms: 0,
        delay_source: 'none',
      }));
      runLogger.debug(
        '[CompressionV2] Compact fork returned empty summary; retrying once with toolChoice=none and summary tag reminder',
      );
      const retryText = await runSingleForkAttempt(
        messagesToSummarize,
        stripInlineData,
        true,
      );
      const retryParsed = extractAndFormatSummary(retryText);
      return retryParsed.summary !== null ? retryText : primaryText;
    };

    /**
     * 请求步骤 3：按 (includeTail, stripMedia) 单调降级。
     * 遇 PTL 先丢弃可选小尾轮，再去内联媒体；降级完毕后交给 withPtlRetry 裁头，不重复发同一状态。
     */
    let includeTail = tailMessages.length > 0;
    let stripMedia = false;

    while (includeTail || (hasInlineData && !stripMedia)) {
      try {
        return {
          text: await generateWithFormatRecovery(
            buildMessages(includeTail),
            stripMedia,
          ),
          includedTail: includeTail,
        };
      } catch (error) {
        const failure = classifyCompactionRequestError(
          error,
          input.modelResolution.model.source,
        );
        const reason = failure.failureReason;
        if (reason === 'prompt_too_long' && includeTail) {
          includeTail = false;
          recordRecovery(() => ({
            recovery_type: 'ptl',
            action: 'drop_preserved_tail',
            outcome: 'ready',
            will_retry: true,
            from_fork_index: forkIndex,
            next_fork_index: forkIndex + 1,
            failure_reason: reason,
            error_code: failure.errorCode,
            status_code: failure.providerStatus,
            before_messages: baseMessages.length + tailMessages.length,
            remaining_messages: baseMessages.length,
            dropped_messages: tailMessages.length,
            action_duration_ms: 0,
            planned_delay_ms: 0,
            delay_source: 'none',
          }));
          runLogger.debug(
            '[CompressionV2] Compact request with small preserved tail hit PTL; retrying without tail',
          );
          continue;
        }
        if (!hasInlineData || stripMedia) throw error;
        if (reason !== 'media_too_large' && reason !== 'prompt_too_long') {
          recordRecovery(() => ({
            recovery_type: 'media',
            action: 'strip_inline_media',
            outcome: reason === 'cancelled' ? 'aborted' : 'stopped',
            will_retry: false,
            stop_reason: 'non_recoverable_media_error',
            from_fork_index: forkIndex,
            failure_reason: reason,
            error_code: failure.errorCode,
            status_code: failure.providerStatus,
            action_duration_ms: 0,
            planned_delay_ms: 0,
            delay_source: 'none',
          }));
          throw error;
        }
        pendingMediaRecovery = failure;
        stripMedia = true;
        runLogger.debug(
          `[CompressionV2] Compact request failed with ${reason}; retrying without inline media`,
        );
      }
    }

    /**
     * 请求步骤 4：进入摘要请求的 PTL 包装；有媒体时使用去媒体后的请求。
     * 走到这里时尾轮已丢弃或本就没有；PTL 可裁旧轮次后最多重试 3 次，不可再裁或次数耗尽时抛给额度保护层。
     */
    return {
      text: await withPtlRetry(
        (messagesToSummarize) =>
          generateWithFormatRecovery(messagesToSummarize, stripMedia),
        buildMessages(false),
        ptlOptions,
      ),
      includedTail: false,
    };
  };
}

/**
 * 对工作历史执行完整 Fork 摘要压缩，底层复用主 Agent 的 query 执行机制。
 * @param context 当前可压缩历史、阶段入参和流水线状态。
 * @returns 成功时返回 newHistory、前后 Token 数和 compactSummary；失败时返回状态。
 * 候选历史由宿主消费；本函数不持久化历史，也不调用 PostCompact / SessionStart。
 */
export async function runForkCompact(
  context: CompressionStageContext,
): Promise<CompressionPipelineResult> {
  const { input } = context;

  /** 完整压缩步骤 1：取得压缩前 Token 数，发送 summarizing 进度事件。 */
  const originalTokenCount = getOriginalTokenCount(context);

  coreEvents.emitCompressionProgress({
    stage: 'summarizing',
    trigger: input.trigger,
    sessionId: input.rootSessionId,
    sessionScopeId: input.sessionScopeId,
    target: input.target,
    agentId: input.agentId,
    tokensBeforeCompact: originalTokenCount,
  });

  /** 完整压缩步骤 2：在额度保护下执行摘要请求；请求或空摘要失败直接返回。 */
  // A processed user prompt may already be in the transcript. Preserve its
  // UUIDs along with the last response, but never send it to the summarizer.
  const history = context.workingHistory;
  const cut =
    input.trigger === 'manual' || input.newUserPromptFollows
      ? history.length
      : findUnansweredPrompt(history);
  const completed = history.slice(0, cut);
  const unanswered = history.slice(cut);
  const split = splitForCompaction(completed);
  // With no older response to summarize, retain the existing full-summary
  // recovery path rather than making a long opening turn impossible to compact.
  const segmented =
    split.summaryHistory.length > 0 &&
    canPreserveResponseGroup(
      split.preservedMessages,
      new Set(context.state.seenFunctionResponseIds),
    );
  const summaryHistory = segmented ? split.summaryHistory : completed;
  const tail = segmented ? split.preservedMessages : [];
  // The parent request already overflowed. Keep the latest group verbatim
  // without spending the summary request's remaining space on it again.
  const includeSmallTail =
    input.trigger !== 'reactive' &&
    shouldIncludePreservedTailInSummary(tail, input);
  const callResult = await runCompactionRequest(
    input,
    originalTokenCount,
    buildCompactionExecutor(
      input,
      originalTokenCount,
      summaryHistory,
      'compact',
      includeSmallTail ? tail : [],
    ),
    'fork-compact',
  );
  if (!('snapshot' in callResult)) return callResult;
  const { snapshot, summaryParseReason, includedTail } = callResult;

  /** 完整压缩步骤 3：摘要有效后发送 post_processing，组装边界、摘要和必要尾部。 */
  // Emit 'post_processing' — LLM returned a valid summary; now assembling
  // the new compressed history.
  coreEvents.emitCompressionProgress({
    stage: 'post_processing',
    trigger: input.trigger,
    sessionId: input.rootSessionId,
    sessionScopeId: input.sessionScopeId,
    target: input.target,
    agentId: input.agentId,
    tokensBeforeCompact: originalTokenCount,
  });

  const newHistory = buildPostCompactHistory(
    snapshot,
    segmented ? [] : completed,
    new Set(context.state.seenFunctionResponseIds),
    {
      trigger: toCompactMetadataTrigger(input.trigger),
      preTokens: originalTokenCount,
      messagesSummarized:
        summaryHistory.length + (includedTail ? tail.length : 0),
    },
    {
      transcriptPath: input.transcriptPath,
      isAutoCompact: input.trigger === 'auto',
      // Queued messages stay outside the summary but belong to the current
      // turn. Only a new user turn should suppress the resume instruction.
      newUserPromptFollows:
        input.newUserPromptFollows || unanswered.some(isReplayableUserMessage),
      hasPreservedMessages: tail.length > 0,
      preservedMessagesIncludedInSummary: includedTail,
    },
  );

  const preserved = [...tail, ...unanswered];
  if (preserved.length > 0) {
    retainCompactionPrefix(context.fullHistory, newHistory, preserved);
    newHistory.push(...preserved);
  }

  /** 完整压缩步骤 4：估算新历史；未减少 Token 就返回膨胀失败，不在此重生成摘要。 */
  try {
    const newTokenCount = estimateBlocksTokenCount(
      newHistory.flatMap((msg) => getContentBlocks(msg)),
    );

    if (newTokenCount >= originalTokenCount) {
      return {
        newHistory: null,
        info: {
          originalTokenCount,
          newTokenCount,
          compressionStatus:
            CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,
        },
      };
    }

    /** 完整压缩步骤 5：补齐边界 Token 元数据，返回 COMPRESSED 候选结果。 */
    setBoundaryPostTokens(newHistory, newTokenCount);

    return {
      newHistory,
      info: {
        originalTokenCount,
        newTokenCount,
        compressionStatus: CompressionStatus.COMPRESSED,
      },
      compactSummary: snapshot,
      summaryParseReason,
    };
  } catch {
    /** 完整压缩步骤 6：上述后处理抛错时返回 TOKEN_COUNT_ERROR，交给外层收尾。 */
    return {
      newHistory: null,
      info: {
        originalTokenCount,
        newTokenCount: originalTokenCount,
        compressionStatus:
          CompressionStatus.COMPRESSION_FAILED_TOKEN_COUNT_ERROR,
      },
    };
  }
}

// ---------------------------------------------------------------------------
// Partial compact — summarize only a slice of the working history
// ---------------------------------------------------------------------------

/**
 * 局部压缩实现：只总结 toSummarize 切片，再与原样保留的 toKeep 拼接。
 * 由 pipeline 的 partialOptions 分支调用；当前未发现标准生产入口传入该选项，
 * 不能据此认定 CLI 已支持带方向和锚点参数的 /compact 命令。
 * @param context 标准阶段上下文。
 * @param partialOptions 控制切片方向和分界位置。
 * @returns 空切片返回 NOOP；否则返回候选历史或失败状态。
 */
export async function runPartialForkCompact(
  context: CompressionStageContext,
  partialOptions: PartialCompactOptions,
): Promise<CompressionPipelineResult> {
  const { input } = context;

  const originalTokenCount = getOriginalTokenCount(context);

  /** 局部步骤 1：按方向和锚点切分历史；待总结部分为空时直接 NOOP。 */
  const { toSummarize, toKeep } = sliceHistoryForPartialCompact(
    context.workingHistory,
    partialOptions,
  );

  if (toSummarize.length === 0) {
    runLogger.debug(
      '[partial-fork-compact] nothing to summarize at the given pivot — NOOP',
    );
    return {
      newHistory: null,
      info: {
        originalTokenCount,
        newTokenCount: originalTokenCount,
        compressionStatus: CompressionStatus.NOOP,
      },
    };
  }

  /** 局部步骤 2：复用同一请求执行器与额度保护，仅向模型提供待总结切片。 */
  coreEvents.emitCompressionProgress({
    stage: 'summarizing',
    trigger: 'manual',
    sessionId: input.rootSessionId,
    sessionScopeId: input.sessionScopeId,
    target: input.target,
    agentId: input.agentId,
    tokensBeforeCompact: originalTokenCount,
  });

  const callResult = await runCompactionRequest(
    input,
    originalTokenCount,
    buildCompactionExecutor(
      input,
      originalTokenCount,
      toSummarize,
      'partial-compact',
    ),
    'partial-fork-compact',
  );
  if (!('snapshot' in callResult)) return callResult;
  const { snapshot, summaryParseReason } = callResult;

  coreEvents.emitCompressionProgress({
    stage: 'post_processing',
    trigger: 'manual',
    sessionId: input.rootSessionId,
    sessionScopeId: input.sessionScopeId,
    target: input.target,
    agentId: input.agentId,
    tokensBeforeCompact: originalTokenCount,
  });

  /** 局部步骤 3：根据方向把摘要与保留原文拼接，生成带压缩边界的新历史。 */
  const newHistory = buildPartialCompactHistory(
    snapshot,
    partialOptions.direction,
    toKeep,
    {
      trigger: 'manual',
      preTokens: originalTokenCount,
      messagesSummarized: toSummarize.length,
    },
    { transcriptPath: input.transcriptPath },
  );

  try {
    const newTokenCount = estimateBlocksTokenCount(
      newHistory.flatMap((msg) => getContentBlocks(msg)),
    );

    setBoundaryPostTokens(newHistory, newTokenCount);

    /**
     * 局部步骤 4：返回新 Token 数和压缩后的候选历史。
     * 与完整压缩不同，此分支没有 newTokenCount >= originalTokenCount 的拒绝判断。
     */
    return {
      newHistory,
      info: {
        originalTokenCount,
        newTokenCount,
        compressionStatus: CompressionStatus.COMPRESSED,
      },
      compactSummary: snapshot,
      summaryParseReason,
    };
  } catch {
    /** 局部步骤 5：该 try 块后处理异常返回 TOKEN_COUNT_ERROR，交给外层收尾。 */
    return {
      newHistory: null,
      info: {
        originalTokenCount,
        newTokenCount: originalTokenCount,
        compressionStatus:
          CompressionStatus.COMPRESSION_FAILED_TOKEN_COUNT_ERROR,
      },
    };
  }
}
